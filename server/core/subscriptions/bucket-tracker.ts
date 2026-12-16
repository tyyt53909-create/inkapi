import { toPlainArray, type FlashDatabase } from '../../db/sqlite.js';
import { DAY_MS, getBeijingDayStartMs } from '../time.js';

export const PLAN_BUCKET_MS = 5 * 60_000; // 5-minute buckets (300,000 ms)
export const PLAN_WINDOW_5H_BUCKETS = 60;
export const PLAN_WINDOW_5H_MS = PLAN_WINDOW_5H_BUCKETS * PLAN_BUCKET_MS; // 5 hours
export const DEFAULT_BILLING_CYCLE_MS = 30 * DAY_MS;
const MAX_CACHED_SUBSCRIPTIONS = 2_000;
const CACHE_TTL_MS = 10 * 60_000;

export interface UsageBucketEntry {
  spentMicroCny: number;
  requestCount: number;
  tokens: number;
}

export interface SubscriptionWindowUsageSnapshot {
  subscriptionId: string;
  asOfMs: number;
  window5hSpentMicroCny: number;
  window5hRequests: number;
  window5hTokens: number;
  dailySpentMicroCny: number;
  dailyRequests: number;
  dailyTokens: number;
  monthlySpentMicroCny: number;
  monthlyRequests: number;
  monthlyTokens: number;
  active5hBucketCount: number;
  nextWindow5hReleaseAtMs: number | null;
}

export interface RecordBucketUsageInput {
  subscriptionId: string;
  spentMicroCny: number;
  requestCount?: number;
  tokens?: number;
  now?: number;
  /** Optional authorization timestamp so long-running async tasks attribute to their original budget bucket. */
  bucketTimestampMs?: number;
  inTransaction?: boolean;
}

export interface RefundBucketUsageInput {
  subscriptionId: string;
  refundMicroCny: number;
  bucketTimestampMs: number;
  requestCount?: number;
  tokens?: number;
  inTransaction?: boolean;
}

interface CachedSubEntry {
  loadedFromMs: number;
  loadedAtMs: number;
  buckets: Map<number, UsageBucketEntry>;
}

interface BucketRow extends Record<string, unknown> {
  bucket_start_ms: number;
  spent_micro_cny: number;
  request_count: number;
  tokens: number;
}

type PreparedStmt = ReturnType<FlashDatabase['raw']['prepare']>;

export function alignBucketStartMs(timestampMs: number): number {
  const safe = Number.isFinite(timestampMs) ? Math.floor(timestampMs) : 0;
  return Math.floor(safe / PLAN_BUCKET_MS) * PLAN_BUCKET_MS;
}

export function getWindow5hMinBucketStartMs(nowMs: number): number {
  return (
    alignBucketStartMs(nowMs) - (PLAN_WINDOW_5H_BUCKETS - 1) * PLAN_BUCKET_MS
  );
}

/**
 * 5-minute bucketed usage tracker with bounded in-memory hot cache.
 * Strictly reads/writes `subscription_usage_buckets` — NEVER scans `request_logs`.
 */
export class SubscriptionBucketTracker {
  private readonly cache = new Map<string, CachedSubEntry>();
  private stmtUpsertBucket: PreparedStmt | null = null;
  private stmtRefundBucket: PreparedStmt | null = null;
  private stmtSelectBuckets: PreparedStmt | null = null;
  private stmtPruneBuckets: PreparedStmt | null = null;
  private cacheHits = 0;
  private cacheMisses = 0;

  constructor(private readonly db: FlashDatabase) {
    this.db.registerGroupCommitRollbackHandler(() => {
      this.clearCache();
    });
  }

  private getUpsertStmt(): PreparedStmt {
    if (!this.stmtUpsertBucket) {
      this.stmtUpsertBucket = this.db.raw.prepare(`
        INSERT INTO subscription_usage_buckets (
          subscription_id, bucket_start_ms, spent_micro_cny, request_count, tokens
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(subscription_id, bucket_start_ms) DO UPDATE SET
          spent_micro_cny = spent_micro_cny + excluded.spent_micro_cny,
          request_count = request_count + excluded.request_count,
          tokens = tokens + excluded.tokens
      `);
    }
    return this.stmtUpsertBucket;
  }

  private getRefundStmt(): PreparedStmt {
    if (!this.stmtRefundBucket) {
      this.stmtRefundBucket = this.db.raw.prepare(`
        UPDATE subscription_usage_buckets
        SET spent_micro_cny = MAX(0, spent_micro_cny - ?),
            request_count = MAX(0, request_count - ?),
            tokens = MAX(0, tokens - ?)
        WHERE subscription_id = ? AND bucket_start_ms = ?
      `);
    }
    return this.stmtRefundBucket;
  }

  private getSelectStmt(): PreparedStmt {
    if (!this.stmtSelectBuckets) {
      this.stmtSelectBuckets = this.db.raw.prepare(`
        SELECT bucket_start_ms, spent_micro_cny, request_count, tokens
        FROM subscription_usage_buckets
        WHERE subscription_id = ? AND bucket_start_ms >= ?
        ORDER BY bucket_start_ms ASC
      `);
    }
    return this.stmtSelectBuckets;
  }

  private getPruneStmt(): PreparedStmt {
    if (!this.stmtPruneBuckets) {
      this.stmtPruneBuckets = this.db.raw.prepare(
        'DELETE FROM subscription_usage_buckets WHERE bucket_start_ms < ?',
      );
    }
    return this.stmtPruneBuckets;
  }

  private touchLru(subscriptionId: string, entry: CachedSubEntry): void {
    if (this.cache.has(subscriptionId)) {
      this.cache.delete(subscriptionId);
    }
    this.cache.set(subscriptionId, entry);
    while (this.cache.size > MAX_CACHED_SUBSCRIPTIONS) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  private ensureBucketsLoaded(
    subscriptionId: string,
    neededFromMs: number,
    nowMs: number,
  ): Map<number, UsageBucketEntry> {
    const existing = this.cache.get(subscriptionId);
    if (
      existing &&
      existing.loadedFromMs <= neededFromMs &&
      nowMs - existing.loadedAtMs < CACHE_TTL_MS
    ) {
      this.cacheHits += 1;
      this.touchLru(subscriptionId, existing);
      return existing.buckets;
    }

    this.cacheMisses += 1;
    const rows = toPlainArray(
      this.getSelectStmt().all(subscriptionId, neededFromMs) as BucketRow[],
    );
    const buckets = new Map<number, UsageBucketEntry>();
    for (const row of rows) {
      const bucketStartMs = Math.round(Number(row.bucket_start_ms));
      buckets.set(bucketStartMs, {
        spentMicroCny: Math.max(0, Math.round(Number(row.spent_micro_cny ?? 0))),
        requestCount: Math.max(0, Math.round(Number(row.request_count ?? 0))),
        tokens: Math.max(0, Math.round(Number(row.tokens ?? 0))),
      });
    }

    const entry: CachedSubEntry = {
      loadedFromMs: neededFromMs,
      loadedAtMs: nowMs,
      buckets,
    };
    this.touchLru(subscriptionId, entry);
    return buckets;
  }

  public recordUsage(input: RecordBucketUsageInput): {
    bucketStartMs: number;
    spentMicroCny: number;
    requestCount: number;
    tokens: number;
  } {
    const nowMs =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const bucketSourceMs =
      typeof input.bucketTimestampMs === 'number' &&
      Number.isFinite(input.bucketTimestampMs)
        ? Math.floor(input.bucketTimestampMs)
        : nowMs;
    const bucketStartMs = alignBucketStartMs(bucketSourceMs);
    const spentMicroCny = Math.max(0, Math.round(Number(input.spentMicroCny || 0)));
    const requestCount = Math.max(
      0,
      Math.round(Number(input.requestCount ?? 1)),
    );
    const tokens = Math.max(0, Math.round(Number(input.tokens ?? 0)));

    const runUpsert = (): void => {
      this.getUpsertStmt().run(
        input.subscriptionId,
        bucketStartMs,
        spentMicroCny,
        requestCount,
        tokens,
      );
    };

    if (input.inTransaction) {
      runUpsert();
    } else {
      this.db.withSavepoint('sp_sub_bucket_upsert', runUpsert);
    }

    // Update hot cache in place if already loaded; invalidate if historical bucket precedes cache floor
    const cached = this.cache.get(input.subscriptionId);
    if (cached) {
      if (bucketStartMs >= cached.loadedFromMs) {
        const prev = cached.buckets.get(bucketStartMs);
        if (prev) {
          prev.spentMicroCny += spentMicroCny;
          prev.requestCount += requestCount;
          prev.tokens += tokens;
        } else {
          cached.buckets.set(bucketStartMs, {
            spentMicroCny,
            requestCount,
            tokens,
          });
        }
        cached.loadedAtMs = nowMs;
        this.touchLru(input.subscriptionId, cached);
      } else {
        this.cache.delete(input.subscriptionId);
      }
    }

    return { bucketStartMs, spentMicroCny, requestCount, tokens };
  }

  /**
   * Reverses previously recorded bucket usage (e.g. upheld complaint refund),
   * clamping all counters at >= 0 and invalidating the in-memory hot cache.
   */
  public refundUsage(input: RefundBucketUsageInput): {
    bucketStartMs: number;
    updated: boolean;
  } {
    const subscriptionId = input.subscriptionId?.trim();
    const bucketStartMs = alignBucketStartMs(input.bucketTimestampMs);
    const refundMicroCny = Math.max(
      0,
      Math.round(Number(input.refundMicroCny || 0)),
    );
    const requestCount = Math.max(
      0,
      Math.round(Number(input.requestCount ?? 0)),
    );
    const tokens = Math.max(0, Math.round(Number(input.tokens ?? 0)));

    if (
      !subscriptionId ||
      (refundMicroCny <= 0 && requestCount <= 0 && tokens <= 0)
    ) {
      return { bucketStartMs, updated: false };
    }

    const runRefund = (): number => {
      const res = this.getRefundStmt().run(
        refundMicroCny,
        requestCount,
        tokens,
        subscriptionId,
        bucketStartMs,
      );
      return Number(res.changes ?? 0);
    };

    const changes = input.inTransaction
      ? runRefund()
      : this.db.withSavepoint('sp_sub_bucket_refund', runRefund);

    this.invalidate(subscriptionId);
    return { bucketStartMs, updated: changes > 0 };
  }

  public getWindowUsage(
    subscriptionId: string,
    cycleStartedAtMs: number,
    nowMs = Date.now(),
    cycleDurationMs = DEFAULT_BILLING_CYCLE_MS,
  ): SubscriptionWindowUsageSnapshot {
    const safeNow = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    const currentBucketStart = alignBucketStartMs(safeNow);
    const min5hBucketStart = getWindow5hMinBucketStartMs(safeNow);
    const dayStartMs = getBeijingDayStartMs(safeNow);
    const safeStartedAt = Number.isFinite(cycleStartedAtMs)
      ? Math.floor(cycleStartedAtMs)
      : safeNow;
    const safeCycleDurationMs =
      Number.isFinite(cycleDurationMs) && cycleDurationMs >= PLAN_BUCKET_MS
        ? Math.floor(cycleDurationMs)
        : DEFAULT_BILLING_CYCLE_MS;
    const elapsedCycles = Math.floor(
      Math.max(0, safeNow - safeStartedAt) / safeCycleDurationMs,
    );
    const currentCycleStartMs =
      safeStartedAt + elapsedCycles * safeCycleDurationMs;
    const boundedCycleStart = alignBucketStartMs(currentCycleStartMs);
    const neededFromMs = Math.min(
      min5hBucketStart,
      dayStartMs,
      boundedCycleStart,
    );

    const buckets = this.ensureBucketsLoaded(
      subscriptionId,
      neededFromMs,
      safeNow,
    );

    let window5hSpentMicroCny = 0;
    let window5hRequests = 0;
    let window5hTokens = 0;
    let dailySpentMicroCny = 0;
    let dailyRequests = 0;
    let dailyTokens = 0;
    let monthlySpentMicroCny = 0;
    let monthlyRequests = 0;
    let monthlyTokens = 0;
    let active5hBucketCount = 0;
    let oldestActive5hBucket: number | null = null;

    for (const [bucketStartMs, bucket] of buckets.entries()) {
      if (bucketStartMs < neededFromMs) {
        buckets.delete(bucketStartMs);
        continue;
      }
      if (bucketStartMs > currentBucketStart) {
        continue;
      }

      if (bucketStartMs >= min5hBucketStart) {
        window5hSpentMicroCny += bucket.spentMicroCny;
        window5hRequests += bucket.requestCount;
        window5hTokens += bucket.tokens;
        if (bucket.spentMicroCny > 0 || bucket.requestCount > 0) {
          active5hBucketCount += 1;
          if (
            bucket.spentMicroCny > 0 &&
            (oldestActive5hBucket === null || bucketStartMs < oldestActive5hBucket)
          ) {
            oldestActive5hBucket = bucketStartMs;
          }
        }
      }

      if (bucketStartMs >= dayStartMs) {
        dailySpentMicroCny += bucket.spentMicroCny;
        dailyRequests += bucket.requestCount;
        dailyTokens += bucket.tokens;
      }

      if (bucketStartMs >= boundedCycleStart) {
        monthlySpentMicroCny += bucket.spentMicroCny;
        monthlyRequests += bucket.requestCount;
        monthlyTokens += bucket.tokens;
      }
    }

    return {
      subscriptionId,
      asOfMs: safeNow,
      window5hSpentMicroCny,
      window5hRequests,
      window5hTokens,
      dailySpentMicroCny,
      dailyRequests,
      dailyTokens,
      monthlySpentMicroCny,
      monthlyRequests,
      monthlyTokens,
      active5hBucketCount,
      nextWindow5hReleaseAtMs:
        oldestActive5hBucket !== null
          ? oldestActive5hBucket + PLAN_WINDOW_5H_MS
          : null,
    };
  }

  public copyBucketsToSubscription(
    fromSubscriptionId: string,
    toSubscriptionId: string,
    sinceBucketStartMs: number,
    inTransaction = false,
  ): number {
    const runCopy = (): number => {
      const result = this.db.raw
        .prepare(
          `INSERT INTO subscription_usage_buckets (
            subscription_id, bucket_start_ms, spent_micro_cny, request_count, tokens
          )
          SELECT ?, bucket_start_ms, spent_micro_cny, request_count, tokens
          FROM subscription_usage_buckets
          WHERE subscription_id = ? AND bucket_start_ms >= ?
          ON CONFLICT(subscription_id, bucket_start_ms) DO UPDATE SET
            spent_micro_cny = spent_micro_cny + excluded.spent_micro_cny,
            request_count = request_count + excluded.request_count,
            tokens = tokens + excluded.tokens`,
        )
        .run(toSubscriptionId, fromSubscriptionId, sinceBucketStartMs);
      return Number(result.changes ?? 0);
    };
    const copied = inTransaction
      ? runCopy()
      : this.db.withSavepoint('sp_sub_bucket_copy', runCopy);
    this.invalidate(toSubscriptionId);
    return copied;
  }

  public pruneOlderThan(cutoffMs: number): number {
    const alignedCutoff = alignBucketStartMs(cutoffMs);
    const result = this.getPruneStmt().run(alignedCutoff);
    const deleted = Number(result.changes ?? 0);
    if (deleted > 0) {
      for (const entry of this.cache.values()) {
        for (const bucketStartMs of entry.buckets.keys()) {
          if (bucketStartMs < alignedCutoff) {
            entry.buckets.delete(bucketStartMs);
          }
        }
      }
    }
    return deleted;
  }

  public invalidate(subscriptionId: string): void {
    this.cache.delete(subscriptionId);
  }

  public clearCache(): void {
    this.cache.clear();
  }

  public getCacheStats(): {
    hits: number;
    misses: number;
    cachedSubscriptions: number;
  } {
    return {
      hits: this.cacheHits,
      misses: this.cacheMisses,
      cachedSubscriptions: this.cache.size,
    };
  }
}

const trackerRegistry = new WeakMap<FlashDatabase, SubscriptionBucketTracker>();

export function getSubscriptionBucketTracker(
  db: FlashDatabase,
): SubscriptionBucketTracker {
  let tracker = trackerRegistry.get(db);
  if (!tracker) {
    tracker = new SubscriptionBucketTracker(db);
    trackerRegistry.set(db, tracker);
  }
  return tracker;
}
