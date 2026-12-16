import fs from 'node:fs';
import {
  monitorEventLoopDelay,
  performance,
  type IntervalHistogram,
} from 'node:perf_hooks';
import path from 'node:path';
import type { FlashDatabase } from '../db/sqlite.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_DEAD_LETTER_FILENAME = 'dead-letter-logs.ndjson';

function resolveDeadLetterFilePath(dataDir?: string): string {
  const dir = dataDir?.trim() || process.env.DATA_DIR?.trim() || './data';
  return path.resolve(dir, DEFAULT_DEAD_LETTER_FILENAME);
}

export class PrometheusHistogram {
  private readonly buckets: readonly number[];
  private readonly counts: number[];
  private totalCount = 0;
  private totalSum = 0;

  constructor(buckets: readonly number[]) {
    this.buckets = [...buckets].sort((a, b) => a - b);
    this.counts = new Array<number>(this.buckets.length).fill(0);
  }

  public observe(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.totalCount += 1;
    this.totalSum += value;
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (value <= this.buckets[i]!) {
        this.counts[i] = (this.counts[i] ?? 0) + 1;
      }
    }
  }

  public reset(): void {
    this.counts.fill(0);
    this.totalCount = 0;
    this.totalSum = 0;
  }

  public snapshot(): {
    buckets: Array<{ le: number; count: number }>;
    count: number;
    sum: number;
  } {
    return {
      buckets: this.buckets.map((le, idx) => ({
        le,
        count: this.counts[idx] ?? 0,
      })),
      count: this.totalCount,
      sum: Math.round(this.totalSum * 1000) / 1000,
    };
  }

  public render(name: string, help: string): string[] {
    const snap = this.snapshot();
    const lines: string[] = [
      `# HELP ${name} ${help}`,
      `# TYPE ${name} histogram`,
    ];
    for (const b of snap.buckets) {
      lines.push(`${name}_bucket{le="${b.le}"} ${b.count}`);
    }
    lines.push(`${name}_bucket{le="+Inf"} ${snap.count}`);
    lines.push(`${name}_sum ${snap.sum}`);
    lines.push(`${name}_count ${snap.count}`);
    return lines;
  }
}

interface RollingRequestHourBucket {
  hourStartMs: number;
  counts: Map<string, number>;
}

interface LedgerZeroSumCacheEntry {
  ok: boolean;
  checkedAtSec: number;
  expiresAtMs: number;
}

interface DeadLetterStatCache {
  filePath: string;
  mtimeMs: number;
  size: number;
  lineCount: number;
}

const TTFT_BUCKETS_MS = [50, 100, 250, 500, 1000, 2000, 5000, 10000, 30000];
const TPOT_BUCKETS_MS = [5, 10, 20, 40, 80, 150, 300, 500, 1000];
const SQLITE_WRITE_BUCKETS_MS = [0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500];
const LEDGER_ZERO_SUM_TTL_MS = 60_000;

class GatewayMetricsCollector {
  public readonly ttftHistogram = new PrometheusHistogram(TTFT_BUCKETS_MS);
  public readonly tpotHistogram = new PrometheusHistogram(TPOT_BUCKETS_MS);
  public readonly sqliteWriteHistogram = new PrometheusHistogram(
    SQLITE_WRITE_BUCKETS_MS,
  );

  private sqliteBusyRetriesTotal = 0;
  private budgetReserveAttemptsTotal = 0;
  private budgetReserveFailuresTotal = 0;

  private eventLoopMonitor: IntervalHistogram | null = null;
  private eventLoopEnabled = false;

  private readonly rollingRequestsByDb = new WeakMap<
    FlashDatabase,
    Map<number, RollingRequestHourBucket>
  >();
  private readonly ledgerZeroSumCacheByDb = new WeakMap<
    FlashDatabase,
    LedgerZeroSumCacheEntry
  >();
  private deadLetterCache: DeadLetterStatCache | null = null;

  public startEventLoopMonitor(): void {
    if (this.eventLoopEnabled) return;
    if (!this.eventLoopMonitor) {
      this.eventLoopMonitor = monitorEventLoopDelay({ resolution: 10 });
    }
    this.eventLoopMonitor.enable();
    this.eventLoopEnabled = true;
  }

  public stopEventLoopMonitor(): void {
    if (this.eventLoopMonitor && this.eventLoopEnabled) {
      this.eventLoopMonitor.disable();
      this.eventLoopEnabled = false;
    }
  }

  public getEventLoopLagStatsMs(): {
    p50: number;
    p95: number;
    p99: number;
    max: number;
  } {
    if (!this.eventLoopEnabled) {
      this.startEventLoopMonitor();
    }
    const monitor = this.eventLoopMonitor;
    if (!monitor || monitor.count === 0) {
      return { p50: 0, p95: 0, p99: 0, max: 0 };
    }
    const toMs = (ns: number): number => {
      if (!Number.isFinite(ns) || ns <= 0) return 0;
      return Math.round((ns / 1_000_000) * 1000) / 1000;
    };
    return {
      p50: toMs(monitor.percentile(50)),
      p95: toMs(monitor.percentile(95)),
      p99: toMs(monitor.percentile(99)),
      max: toMs(monitor.max),
    };
  }

  public recordRequestObservation(params: {
    db: FlashDatabase;
    createdAt?: number;
    outcome: string;
    clientProtocol: string;
    ttftMs?: number | null;
    durationMs?: number;
    outputTokens?: number;
  }): void {
    const now = params.createdAt ?? Date.now();
    const hourStartMs = Math.floor(now / HOUR_MS) * HOUR_MS;

    let hourMap = this.rollingRequestsByDb.get(params.db);
    if (!hourMap) {
      hourMap = new Map();
      this.rollingRequestsByDb.set(params.db, hourMap);
    }
    let bucket = hourMap.get(hourStartMs);
    if (!bucket) {
      bucket = { hourStartMs, counts: new Map() };
      hourMap.set(hourStartMs, bucket);
      const minKeepHour = hourStartMs - DAY_MS;
      for (const h of hourMap.keys()) {
        if (h < minKeepHour) {
          hourMap.delete(h);
        }
      }
    }
    const key = `${params.outcome}\u0000${params.clientProtocol}`;
    bucket.counts.set(key, (bucket.counts.get(key) ?? 0) + 1);

    if (
      typeof params.ttftMs === 'number' &&
      Number.isFinite(params.ttftMs) &&
      params.ttftMs >= 0 &&
      (params.outcome === 'success' || params.outcome === 'failover_success')
    ) {
      this.ttftHistogram.observe(params.ttftMs);
    }

    const outTokens = Math.max(0, Number(params.outputTokens ?? 0));
    const durMs = Math.max(0, Number(params.durationMs ?? 0));
    if (
      outTokens > 0 &&
      durMs > 0 &&
      (params.outcome === 'success' || params.outcome === 'failover_success')
    ) {
      const ttft =
        typeof params.ttftMs === 'number' &&
        Number.isFinite(params.ttftMs) &&
        params.ttftMs >= 0
          ? Math.min(durMs, params.ttftMs)
          : 0;
      const genMs = Math.max(0, durMs - ttft);
      const tpotMs = genMs / Math.max(1, outTokens);
      this.tpotHistogram.observe(tpotMs);
    }
  }

  public getRolling24hRequestCounts(
    db: FlashDatabase,
    now = Date.now(),
  ): Array<{ outcome: string; clientProtocol: string; count: number }> {
    const hourMap = this.rollingRequestsByDb.get(db);
    if (!hourMap || hourMap.size === 0) return [];
    const cutoffHour = Math.floor((now - DAY_MS) / HOUR_MS) * HOUR_MS;
    const totals = new Map<string, number>();
    for (const [h, bucket] of hourMap.entries()) {
      if (h < cutoffHour) {
        hourMap.delete(h);
        continue;
      }
      for (const [key, cnt] of bucket.counts.entries()) {
        totals.set(key, (totals.get(key) ?? 0) + cnt);
      }
    }
    return Array.from(totals.entries())
      .map(([key, count]) => {
        const sep = key.indexOf('\u0000');
        return {
          outcome: sep >= 0 ? key.slice(0, sep) : key,
          clientProtocol: sep >= 0 ? key.slice(sep + 1) : '',
          count,
        };
      })
      .sort((a, b) =>
        a.outcome !== b.outcome
          ? a.outcome.localeCompare(b.outcome)
          : a.clientProtocol.localeCompare(b.clientProtocol),
      );
  }

  public recordSqliteWriteDuration(durationMs: number): void {
    this.sqliteWriteHistogram.observe(durationMs);
  }

  public measureSqliteWrite<T>(fn: () => T): T {
    const start = performance.now();
    try {
      return fn();
    } finally {
      this.sqliteWriteHistogram.observe(Math.max(0, performance.now() - start));
    }
  }

  public recordSqliteBusyRetry(count = 1): void {
    this.sqliteBusyRetriesTotal += Math.max(0, count);
  }

  public getSqliteBusyRetriesTotal(): number {
    return this.sqliteBusyRetriesTotal;
  }

  public recordBudgetReserveAttempt(succeeded: boolean): void {
    this.budgetReserveAttemptsTotal += 1;
    if (!succeeded) {
      this.budgetReserveFailuresTotal += 1;
    }
  }

  public getBudgetReserveCounters(): { attempts: number; failures: number } {
    return {
      attempts: this.budgetReserveAttemptsTotal,
      failures: this.budgetReserveFailuresTotal,
    };
  }

  public getDeadLetterQueueSize(dataDir?: string): number {
    const filePath = resolveDeadLetterFilePath(dataDir);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      this.deadLetterCache = null;
      return 0;
    }
    if (
      this.deadLetterCache &&
      this.deadLetterCache.filePath === filePath &&
      this.deadLetterCache.mtimeMs === stat.mtimeMs &&
      this.deadLetterCache.size === stat.size
    ) {
      return this.deadLetterCache.lineCount;
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      let count = 0;
      for (const line of raw.split(/\r?\n/)) {
        if (line.trim().length > 0) count += 1;
      }
      this.deadLetterCache = {
        filePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        lineCount: count,
      };
      return count;
    } catch {
      return 0;
    }
  }

  public getLedgerZeroSumStatus(
    db: FlashDatabase,
    now = Date.now(),
    opts?: { force?: boolean },
  ): { ok: boolean; checkedAtSec: number } {
    const cached = this.ledgerZeroSumCacheByDb.get(db);
    if (!opts?.force && cached && now < cached.expiresAtMs) {
      return { ok: cached.ok, checkedAtSec: cached.checkedAtSec };
    }
    let ok = true;
    try {
      const row = db.raw
        .prepare(
          'SELECT ROUND(COALESCE(SUM(amount_cny), 0), 6) AS net_sum FROM ledger_entries',
        )
        .get() as { net_sum?: number } | undefined;
      const netSum = Number(row?.net_sum ?? 0);
      ok = Number.isFinite(netSum) && Math.abs(netSum) < 1e-5;
    } catch {
      ok = false;
    }
    const checkedAtSec = Math.floor(now / 1000);
    this.ledgerZeroSumCacheByDb.set(db, {
      ok,
      checkedAtSec,
      expiresAtMs: now + LEDGER_ZERO_SUM_TTL_MS,
    });
    return { ok, checkedAtSec };
  }

  public invalidateLedgerZeroSumCache(db: FlashDatabase): void {
    this.ledgerZeroSumCacheByDb.delete(db);
  }

  public reset(): void {
    this.ttftHistogram.reset();
    this.tpotHistogram.reset();
    this.sqliteWriteHistogram.reset();
    this.sqliteBusyRetriesTotal = 0;
    this.budgetReserveAttemptsTotal = 0;
    this.budgetReserveFailuresTotal = 0;
    this.deadLetterCache = null;
    if (this.eventLoopMonitor) {
      this.eventLoopMonitor.reset();
    }
  }
}

export const metricsCollector = new GatewayMetricsCollector();

export function resetMetricsCollector(): void {
  metricsCollector.reset();
}
