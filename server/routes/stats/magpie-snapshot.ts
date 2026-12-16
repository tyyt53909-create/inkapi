import fs from 'node:fs';
import path from 'node:path';
import {
  computeSampleCost,
  type SampleCostResult,
} from '../../core/pricing.js';
import type { RuntimeState } from '../../core/runtime-state.js';
import {
  DAY_MS,
  formatBeijingDateTime,
  getBeijingDayStartMs,
  getCurrentPeriodStatus,
} from '../../core/time.js';
import type { FlashRepository } from '../../db/repositories.js';
import { toPlainArray, type FlashDatabase } from '../../db/sqlite.js';
import { APP_VERSION } from '../../version.js';
import {
  computeLatencyPercentiles,
  createSavingsAccumulator,
  formatPricingSummaryNote,
  isBillableLogRow,
  type TrendLogRawRow,
} from './helpers.js';
import {
  computeDiagnosticsDataFromRows,
  computeTrendsDataFromRows,
  type DiagnosticsLogRawRow,
} from './trends-diagnostics.js';

type SnapshotLogRow = TrendLogRawRow &
  DiagnosticsLogRawRow & {
    sticky_hit: number;
    cache_write_tokens: number;
  };

export function buildMagpieSnapshotPayload(
  db: FlashDatabase,
  repo: FlashRepository,
  runtime: RuntimeState,
  now = Date.now(),
) {
  const settings = db.getSystemSettings();
  const todayMs = getBeijingDayStartMs(now);
  const last7dMs = now - 7 * DAY_MS;
  const last5hMs = now - 5 * 60 * 60 * 1000;
  const trendsRangeStartMs = todayMs - 6 * DAY_MS;
  const scanSinceMs = Math.min(last7dMs, trendsRangeStartMs);

  // Single indexed scan across request_logs for today, 7d, 5h, trends & diagnostics
  const allRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          l.id,
          l.created_at,
          l.channel_id,
          c.name AS channel_name,
          c.tier AS channel_tier,
          c.source_type AS channel_source_type,
          l.api_key_id,
          k.name AS api_key_name,
          l.request_model,
          l.upstream_model,
          l.stream,
          l.status_code,
          l.outcome,
          l.sticky_hit,
          l.ttft_ms,
          l.duration_ms,
          l.input_tokens,
          l.cache_read_tokens,
          l.cache_write_tokens,
          l.output_tokens,
          COALESCE(l.request_units, 1) AS request_units,
          l.cost_cny,
          l.error_summary
         FROM request_logs l
         LEFT JOIN channels c ON c.id = l.channel_id
         LEFT JOIN api_keys k ON k.id = l.api_key_id
         WHERE l.created_at >= ?`,
      )
      .all(scanSinceMs) as unknown as SnapshotLogRow[],
  );

  let todayTotalReqs = 0;
  let todaySuccessReqs = 0;
  let todayFailoverReqs = 0;
  let todayStickyHits = 0;
  let todayInputTokens = 0;
  let todayCacheReadTokens = 0;
  let todayCacheWriteTokens = 0;
  let todayOutputTokens = 0;
  let todayTtftSum = 0;
  const todayTtftSamples: number[] = [];

  let weekTotalReqs = 0;
  let weekTotalTokens = 0;
  let weekCacheReadTokens = 0;
  let weekInputTokens = 0;

  const todaySavingsAcc = createSavingsAccumulator();
  const last7dSavingsAcc = createSavingsAccumulator();
  const trendsRows: SnapshotLogRow[] = [];
  const trendsCosts: Array<SampleCostResult | null> = [];

  const channel5hMap = new Map<
    string,
    {
      requests5h: number;
      tokens5h: number;
      errors5h: number;
      ttftSamples: number[];
    }
  >();

  for (const r of allRows) {
    const createdAt = Number(r.created_at);
    const isSuccess =
      r.outcome === 'success' || r.outcome === 'failover_success';
    const isFailover = r.outcome === 'failover_success';
    const isError =
      r.outcome === 'error' || r.outcome === 'stream_interrupted';
    const rawInput = Number(r.input_tokens || 0);
    const rawCacheRead = Number(r.cache_read_tokens || 0);
    const rawCacheWrite = Number(r.cache_write_tokens || 0);
    const rawOutput = Number(r.output_tokens || 0);
    const ttft =
      r.ttft_ms !== null && r.ttft_ms !== undefined ? Number(r.ttft_ms) : null;

    const inTrends = createdAt >= trendsRangeStartMs;
    const inLast7d = createdAt >= last7dMs;
    const inToday = createdAt >= todayMs;

    let cost: SampleCostResult | null = null;
    if ((inTrends || inLast7d) && isBillableLogRow(r.outcome, r.cost_cny)) {
      cost = computeSampleCost(
        {
          createdAt,
          inputTokens: rawInput,
          cacheReadTokens: rawCacheRead,
          cacheWriteTokens: rawCacheWrite,
          outputTokens: rawOutput,
          requestUnits:
            r.request_units !== undefined && r.request_units !== null
              ? Number(r.request_units)
              : 1,
          tier:
            r.channel_tier !== null && r.channel_tier !== undefined
              ? Number(r.channel_tier)
              : null,
          sourceType: r.channel_source_type ?? null,
          requestModel: r.request_model,
          upstreamModel: r.upstream_model,
        },
        settings.modelPricing,
      );
    }

    if (inTrends) {
      trendsRows.push(r);
      trendsCosts.push(cost);
    }

    if (inToday) {
      todayTotalReqs += 1;
      if (isSuccess) todaySuccessReqs += 1;
      if (isFailover) todayFailoverReqs += 1;
      if (Number(r.sticky_hit) === 1) todayStickyHits += 1;
      todayInputTokens += rawInput;
      todayCacheReadTokens += rawCacheRead;
      todayCacheWriteTokens += rawCacheWrite;
      todayOutputTokens += rawOutput;
      if (ttft !== null && isSuccess) {
        todayTtftSum += ttft;
        todayTtftSamples.push(ttft);
      }
    }

    if (inLast7d) {
      weekTotalReqs += 1;
      weekTotalTokens += rawInput + rawOutput;
      weekCacheReadTokens += rawCacheRead;
      weekInputTokens += rawInput;

      if (cost) {
        last7dSavingsAcc.add(
          rawInput,
          rawCacheRead,
          rawOutput,
          r.request_model,
          r.upstream_model,
          cost,
        );
        if (inToday) {
          todaySavingsAcc.add(
            rawInput,
            rawCacheRead,
            rawOutput,
            r.request_model,
            r.upstream_model,
            cost,
          );
        }
      }
    }

    if (createdAt >= last5hMs && r.channel_id) {
      let chAgg = channel5hMap.get(r.channel_id);
      if (!chAgg) {
        chAgg = {
          requests5h: 0,
          tokens5h: 0,
          errors5h: 0,
          ttftSamples: [],
        };
        channel5hMap.set(r.channel_id, chAgg);
      }
      chAgg.requests5h += 1;
      chAgg.tokens5h += rawInput + rawOutput;
      if (isError) chAgg.errors5h += 1;
      if (isSuccess && ttft !== null) {
        chAgg.ttftSamples.push(ttft);
      }
    }
  }

  const todayPct = computeLatencyPercentiles(todayTtftSamples);
  const savingsToday = todaySavingsAcc.finalize();
  const savings7d = last7dSavingsAcc.finalize();
  const periodStatus = getCurrentPeriodStatus(now);
  const trends7d = computeTrendsDataFromRows(
    trendsRows,
    7,
    settings.modelPricing,
    now,
    trendsCosts,
  );
  const diagnostics7d = computeDiagnosticsDataFromRows(
    trendsRows,
    7,
    5000,
    now,
  );

  const channels = repo.listChannels();
  const channelHealth = channels.map((ch) => {
    const runtimeSnap = runtime.getChannelSnapshot(
      ch.id,
      now,
      ch.quotaGuardPercent,
      settings.adaptiveRouting,
      ch.lowBalanceGuardCny,
      settings.relayQuota.usdToCnyRate,
      ch,
    );
    const ch5h = channel5hMap.get(ch.id);
    const chPct = computeLatencyPercentiles(ch5h?.ttftSamples ?? []);
    return {
      name: ch.name,
      providerLabel: ch.providerLabel || ch.providerPreset,
      tier: ch.tier,
      enabled: ch.enabled,
      maxConcurrency: ch.maxConcurrency,
      activeConcurrency: runtimeSnap.activeConcurrency,
      inCooldown: runtimeSnap.inCooldown,
      cooldownRemainingSec: runtimeSnap.cooldownRemainingSec,
      quotaGuarded: runtimeSnap.quotaGuarded,
      quotaPercent: runtimeSnap.quota?.rolling?.percent ?? null,
      adaptiveFactor: runtimeSnap.recentLatency?.adaptiveFactor ?? 1,
      requests5h: ch5h?.requests5h ?? 0,
      tokens5h: ch5h?.tokens5h ?? 0,
      errors5h: ch5h?.errors5h ?? 0,
      p95TtftMs5h: chPct.p95,
    };
  });

  const todayCacheHitRate =
    todayInputTokens > 0
      ? Math.min(1, todayCacheReadTokens / todayInputTokens)
      : 0;

  return {
    schemaVersion: 3,
    service: 'flash-studio',
    version: APP_VERSION,
    generatedAt: new Date(now).toISOString(),
    generatedAtBeijing: formatBeijingDateTime(now),
    redacted: true,
    publicModelId: settings.publicModelId,
    period: periodStatus,
    pricingNote: formatPricingSummaryNote(settings.modelPricing),
    today: {
      requests: todayTotalReqs,
      successRequests: todaySuccessReqs,
      successRate:
        todayTotalReqs > 0 ? todaySuccessReqs / todayTotalReqs : 1,
      failoverRequests: todayFailoverReqs,
      stickyHits: todayStickyHits,
      inputTokens: todayInputTokens,
      cacheReadTokens: todayCacheReadTokens,
      cacheWriteTokens: todayCacheWriteTokens,
      outputTokens: todayOutputTokens,
      totalTokens: todayInputTokens + todayOutputTokens,
      cacheHitRate: todayCacheHitRate,
      avgTtftMs:
        todayTtftSamples.length > 0
          ? Math.round(todayTtftSum / todayTtftSamples.length)
          : null,
      p50TtftMs: todayPct.p50,
      p95TtftMs: todayPct.p95,
      p99TtftMs: todayPct.p99,
    },
    last7d: {
      requests: weekTotalReqs,
      totalTokens: weekTotalTokens,
      cacheHitRate:
        weekInputTokens > 0
          ? Math.min(1, weekCacheReadTokens / weekInputTokens)
          : 0,
    },
    totals7d: trends7d.totals,
    savings: {
      today: savingsToday,
      last7d: savings7d,
    },
    runtime: {
      activeStickySessions: runtime.getStickyCount(now),
      enabledChannels: channels.filter((ch) => ch.enabled).length,
      totalChannels: channels.length,
      coolingChannels: channelHealth.filter(
        (ch) => ch.enabled && ch.inCooldown,
      ).length,
    },
    daily7d: trends7d.daily,
    byChannel7d: trends7d.byChannel.slice(0, 12),
    byApiKey7d: trends7d.byApiKey.slice(0, 12).map((k) => ({
      name: k.apiKeyName,
      requests: k.requests,
      totalTokens: k.totalTokens,
      cacheHitRate: k.cacheHitRate,
      estimatedPaygCostCny: k.estimatedPaygCostCny,
      totalSavedCny: k.totalSavedCny,
    })),
    byModel7d: trends7d.byModel.slice(0, 12),
    diagnostics7d: {
      totalErrors: diagnostics7d.totalErrors,
      errorRate: diagnostics7d.errorRate,
      slowThresholdMs: diagnostics7d.slowRequests.thresholdMs,
      slowCount: diagnostics7d.slowRequests.totalCount,
      errorCategories: diagnostics7d.errorCategories.slice(0, 6).map((c) => ({
        category: c.category,
        label: c.label,
        count: c.count,
        ratio: c.ratio,
      })),
    },
    channels: channelHealth,
  };
}

export interface MagpieSnapshotSyncResult {
  ok: true;
  filePath: string;
  relativePath: string;
  generatedAt: string;
  generatedAtBeijing: string;
  bytes: number;
  syncedAt: number;
  snapshot: ReturnType<typeof buildMagpieSnapshotPayload>;
}

export async function syncMagpieSnapshotToDisk(
  db: FlashDatabase,
  repo: FlashRepository,
  runtime: RuntimeState,
  dataDir: string,
  now = Date.now(),
): Promise<MagpieSnapshotSyncResult> {
  const payload = buildMagpieSnapshotPayload(db, repo, runtime, now);
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  await fs.promises.mkdir(dataDir, { recursive: true });
  const filePath = path.join(dataDir, 'magpie-snapshot.json');
  const tmpPath = `${filePath}.${process.pid}.${now}.tmp`;
  await fs.promises.writeFile(tmpPath, serialized, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.promises.rename(tmpPath, filePath);

  try {
    const current = db.getSystemSettings().magpieSync;
    db.updateSystemSettings({
      magpieSync: {
        ...current,
        lastSyncedAt: now,
      },
    });
  } catch {
    // Ignore if DB was closed concurrently during shutdown/tests
  }

  const rel = path.relative(process.cwd(), filePath);
  const relativePath =
    rel && !rel.startsWith('..') && !path.isAbsolute(rel)
      ? rel.split(path.sep).join('/')
      : 'data/magpie-snapshot.json';

  return {
    ok: true,
    filePath,
    relativePath,
    generatedAt: payload.generatedAt,
    generatedAtBeijing: payload.generatedAtBeijing,
    bytes: Buffer.byteLength(serialized, 'utf8'),
    syncedAt: now,
    snapshot: payload,
  };
}
