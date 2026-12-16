import { computeHourlyStatsSeries } from '../../core/hourly-stats.js';
import type { QuotaProbeType } from '../../core/presets.js';
import {
  computeSampleCost,
  computeSavingsBreakdown,
  type SavingsBreakdown,
} from '../../core/pricing.js';
import type { RuntimeState } from '../../core/runtime-state.js';
import {
  DAY_MS,
  formatBeijingDateTime,
  getBeijingDateKey,
  getBeijingDayStartMs,
  getCurrentPeriodStatus,
} from '../../core/time.js';
import type {
  ChannelRecord,
  FlashRepository,
  RequestLogView,
} from '../../db/repositories.js';
import { toPlainArray, type FlashDatabase } from '../../db/sqlite.js';
import {
  computeLatencyPercentiles,
  createSavingsAccumulator,
  formatPricingSummaryNote,
  formatTokensCompact,
  type SavingsQueryRow,
} from './helpers.js';
import { computeDailyCostSurge, formatDailyCostSurgeText } from './trends-diagnostics.js';

export interface DailyReportSummary {
  reportDate: string;
  windowLabel: string;
  title: string;
  message: string;
  metrics: {
    requests: number;
    successRate: number;
    errorRequests: number;
    failoverRequests: number;
    totalTokens: number;
    cacheHitRate: number;
    totalSavedCny: number;
    estimatedPaygCostCny: number;
    enabledChannels: number;
    coolingChannels: number;
    quarantinedChannels: number;
  };
}

/**
 * Builds a concise Beijing-time daily health & usage digest.
 * By default covers the previous 24 hours (or yesterday if called in morning),
 * giving clear visibility into requests, cache hit rate, savings, and channel health.
 */
export function buildDailyReportSummary(
  db: FlashDatabase,
  repo: FlashRepository,
  runtime: RuntimeState,
  now = Date.now(),
): DailyReportSummary {
  const sinceMs = now - DAY_MS;
  const settings = db.getSystemSettings();
  const reportDate = getBeijingDateKey(now);

  const agg = db.raw
    .prepare(
      `SELECT
        COUNT(*) AS total_requests,
        COALESCE(SUM(CASE WHEN outcome IN ('success', 'failover_success') THEN 1 ELSE 0 END), 0) AS success_requests,
        COALESCE(SUM(CASE WHEN outcome = 'failover_success' THEN 1 ELSE 0 END), 0) AS failover_requests,
        COALESCE(SUM(CASE WHEN outcome IN ('error', 'stream_interrupted') THEN 1 ELSE 0 END), 0) AS error_requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens
       FROM request_logs
       WHERE created_at >= ?`,
    )
    .get(sinceMs) as Record<string, number | null>;

  const totalRequests = Number(agg?.total_requests ?? 0);
  const successRequests = Number(agg?.success_requests ?? 0);
  const failoverRequests = Number(agg?.failover_requests ?? 0);
  const errorRequests = Number(agg?.error_requests ?? 0);
  const inputTokens = Number(agg?.input_tokens ?? 0);
  const cacheReadTokens = Number(agg?.cache_read_tokens ?? 0);
  const outputTokens = Number(agg?.output_tokens ?? 0);
  const totalTokens = inputTokens + outputTokens;
  const successRate = totalRequests > 0 ? successRequests / totalRequests : 1;
  const cacheHitRate =
    inputTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : 0;

  const savingsRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT
          l.created_at AS createdAt,
          l.input_tokens AS inputTokens,
          l.cache_read_tokens AS cacheReadTokens,
          l.cache_write_tokens AS cacheWriteTokens,
          l.output_tokens AS outputTokens,
          COALESCE(l.request_units, 1) AS requestUnits,
          l.request_model AS requestModel,
          l.upstream_model AS upstreamModel,
          c.tier AS tier,
          c.source_type AS sourceType
         FROM request_logs l
         LEFT JOIN channels c ON c.id = l.channel_id
         WHERE l.created_at >= ?
           AND COALESCE(l.channel_id, '') NOT LIKE 'byok_%'
           AND COALESCE(l.served_channel_id, '') NOT LIKE 'byok_%'
           AND (
             l.outcome IN ('success', 'failover_success')
             OR (l.outcome IN ('client_aborted', 'stream_interrupted') AND l.cost_cny > 0)
           )`,
      )
      .all(sinceMs) as unknown as SavingsQueryRow[],
  );
  const savings = computeSavingsBreakdown(savingsRows, settings.modelPricing);

  const channels = repo.listChannels();
  const enabledChannels = channels.filter((ch) => ch.enabled);
  const unhealthyNames: string[] = [];
  let quarantinedChannels = 0;
  for (const ch of enabledChannels) {
    if (ch.healthStatus === 'quarantined') {
      quarantinedChannels += 1;
      const reason = ch.quarantineReason ? `：${ch.quarantineReason}` : '';
      unhealthyNames.push(`${ch.name}(已隔离${reason})`);
      continue;
    }
    const snap = runtime.getChannelSnapshot(
      ch.id,
      now,
      ch.quotaGuardPercent,
      settings.adaptiveRouting,
      ch.lowBalanceGuardCny,
      settings.relayQuota.usdToCnyRate,
      ch,
    );
    if (snap.inCooldown) {
      unhealthyNames.push(`${ch.name}(冷却中 ${snap.cooldownRemainingSec}s)`);
    } else if (snap.quotaGuarded) {
      unhealthyNames.push(`${ch.name}(水位/余额保护)`);
    }
  }

  const lines = [
    `统计窗口: 近 24 小时（截至 ${formatBeijingDateTime(now)} 北京时间）`,
    `请求概况: ${totalRequests} 次 · 成功率 ${Math.round(successRate * 100)}%${failoverRequests > 0 ? ` · 无感切源 ${failoverRequests} 次` : ''}${errorRequests > 0 ? ` · 异常 ${errorRequests} 次` : ''}`,
    `Token 与缓存: 总量 ${formatTokensCompact(totalTokens)} · 缓存命中率 ${Math.round(cacheHitRate * 100)}%（读 ${formatTokensCompact(cacheReadTokens)}）`,
    `成本与节省: 估算节省 ¥${savings.totalSavedCny.toFixed(2)}（原价 ¥${savings.baselineCostCny.toFixed(2)} / 按量实付 ¥${savings.estimatedPaygCostCny.toFixed(2)}）`,
    `渠道健康: ${enabledChannels.length}/${channels.length} 启用${unhealthyNames.length > 0 ? ` · 需关注: ${unhealthyNames.join('、')}` : ' · 全部健康'}`,
  ];

  if (savings.byModel.length > 1) {
    const topModels = savings.byModel
      .slice(0, 3)
      .map((m) => `${m.model}(${m.requests}次/省¥${m.totalSavedCny.toFixed(2)})`)
      .join('、');
    lines.push(`热门模型: ${topModels}`);
  }

  // M5: 日环比成本，阈值见 settings.alertThresholds.dailyCostSurgePct
  try {
    lines.push(formatDailyCostSurgeText(computeDailyCostSurge(db, now)));
  } catch {
    // Best-effort: trends query must never break the daily digest
  }

  return {
    reportDate,
    windowLabel: '近 24 小时',
    title: `每日健康巡检日报（${reportDate}）`,
    message: lines.join('\n'),
    metrics: {
      requests: totalRequests,
      successRate,
      errorRequests,
      failoverRequests,
      totalTokens,
      cacheHitRate,
      totalSavedCny: savings.totalSavedCny,
      estimatedPaygCostCny: savings.estimatedPaygCostCny,
      enabledChannels: enabledChannels.length,
      coolingChannels: unhealthyNames.length,
      quarantinedChannels,
    },
  };
}

const OVERVIEW_CACHE_TTL_MS = 3_000;

interface OverviewSqlCache {
  cachedAt: number;
  beijingDayStartMs: number;
  currentHourBucket: number;
  logRevision: number;
  settingsVersion: number;
  today: {
    requests: number;
    successRequests: number;
    successRate: number;
    failoverRequests: number;
    stickyHits: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    totalTokens: number;
    cacheHitRate: number;
    avgTtftMs: number | null;
    p50TtftMs: number | null;
    p95TtftMs: number | null;
    p99TtftMs: number | null;
  };
  last7d: {
    requests: number;
    totalTokens: number;
    cacheHitRate: number;
  };
  savings: {
    pricingNote: string;
    today: SavingsBreakdown;
    last7d: SavingsBreakdown;
  };
  hourly24h: Array<{
    timestamp: number;
    requests: number;
    tokens: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheHitRate: number;
    avgTtftMs: number | null;
    errors: number;
    costCny: number;
    estimatedPaygCostCny: number;
  }>;
  channelBase: Array<{
    channelRecord: ChannelRecord;
    id: string;
    name: string;
    providerPreset: ChannelRecord['providerPreset'];
    providerLabel: string;
    channelGroup: string;
    quotaProbeType: QuotaProbeType;
    tier: number;
    enabled: boolean;
    sourceType: ChannelRecord['sourceType'];
    engineType: ChannelRecord['engineType'];
    concurrencyMode: ChannelRecord['concurrencyMode'];
    maxConcurrency: number;
    minConcurrency: number;
    rpmLimit: number | null;
    quotaGuardPercent: number | null;
    lowBalanceGuardCny: number | null;
    healthStatus: ChannelRecord['healthStatus'];
    quarantineReason: string | null;
    quarantinedAt: number | null;
    window5h: {
      requests5h: number;
      tokens5h: number;
      cacheReadTokens5h: number;
      errors5h: number;
      p50TtftMs: number | null;
      p95TtftMs: number | null;
      p99TtftMs: number | null;
    };
  }>;
  recentErrors: RequestLogView[];
}

const overviewSqlCacheByDb = new WeakMap<FlashDatabase, OverviewSqlCache>();

export function buildOverviewPayload(
  db: FlashDatabase,
  repo: FlashRepository,
  runtime: RuntimeState,
  now = Date.now(),
) {
  const todayMs = getBeijingDayStartMs(now);
  const currentBucket = Math.floor(now / 3_600_000);
  const settings = db.getSystemSettings();
  const settingsVersion = db.getSettingsVersion();
  const logRevision = repo.getLogRevision();

  let cached = overviewSqlCacheByDb.get(db);
  const cacheHit =
    cached !== undefined &&
    Math.abs(now - cached.cachedAt) < OVERVIEW_CACHE_TTL_MS &&
    cached.beijingDayStartMs === todayMs &&
    cached.currentHourBucket === currentBucket &&
    cached.logRevision === logRevision &&
    cached.settingsVersion === settingsVersion;

  if (!cacheHit || !cached) {
    const last5hMs = now - 5 * 60 * 60 * 1000;
    const last7dMs = now - 7 * DAY_MS;

    const summaryRow = db.raw
      .prepare(
        `SELECT
          COUNT(*) AS total_requests,
          COALESCE(SUM(CASE WHEN outcome IN ('success', 'failover_success') THEN 1 ELSE 0 END), 0) AS success_requests,
          COALESCE(SUM(CASE WHEN outcome = 'failover_success' THEN 1 ELSE 0 END), 0) AS failover_requests,
          COALESCE(SUM(CASE WHEN sticky_hit = 1 THEN 1 ELSE 0 END), 0) AS sticky_hits,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          AVG(CASE WHEN ttft_ms IS NOT NULL AND outcome IN ('success', 'failover_success') THEN ttft_ms END) AS avg_ttft_ms
         FROM request_logs
         WHERE created_at >= ?`,
      )
      .get(todayMs) as Record<string, number | null>;

    // Today TTFT percentiles
    const todayTtftRows = toPlainArray(
      db.raw
        .prepare(
          `SELECT ttft_ms
           FROM request_logs
           WHERE created_at >= ?
             AND ttft_ms IS NOT NULL
             AND outcome IN ('success', 'failover_success')`,
        )
        .all(todayMs) as Array<{ ttft_ms: number }>,
    );
    const todayPct = computeLatencyPercentiles(
      todayTtftRows.map((r) => Number(r.ttft_ms)),
    );

    // 5h per-channel TTFT samples for quick slow-tail detection
    const channel5hTtftRows = toPlainArray(
      db.raw
        .prepare(
          `SELECT channel_id, ttft_ms
           FROM request_logs
           WHERE created_at >= ?
             AND channel_id IS NOT NULL
             AND ttft_ms IS NOT NULL
             AND outcome IN ('success', 'failover_success')`,
        )
        .all(last5hMs) as Array<{ channel_id: string; ttft_ms: number }>,
    );
    const channel5hTtftMap = new Map<string, number[]>();
    for (const r of channel5hTtftRows) {
      const arr = channel5hTtftMap.get(r.channel_id);
      if (arr) {
        arr.push(Number(r.ttft_ms));
      } else {
        channel5hTtftMap.set(r.channel_id, [Number(r.ttft_ms)]);
      }
    }

    const weekRow = db.raw
      .prepare(
        `SELECT
          COUNT(*) AS total_requests,
          COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(input_tokens), 0) AS input_tokens
         FROM request_logs
         WHERE created_at >= ?`,
      )
      .get(last7dMs) as Record<string, number | null>;

    const todayTotalReqs = Number(summaryRow?.total_requests ?? 0);
    const todaySuccessReqs = Number(summaryRow?.success_requests ?? 0);
    const todayInputTokens = Number(summaryRow?.input_tokens ?? 0);
    const todayCacheReadTokens = Number(summaryRow?.cache_read_tokens ?? 0);
    const todayCacheWriteTokens = Number(summaryRow?.cache_write_tokens ?? 0);
    const todayOutputTokens = Number(summaryRow?.output_tokens ?? 0);

    const cacheHitRate =
      todayInputTokens > 0
        ? Math.min(1, todayCacheReadTokens / todayInputTokens)
        : 0;

    // 7-day savings rows (single indexed scan, single computeSampleCost pass split into today + 7d)
    const savingsRows = toPlainArray(
      db.raw
        .prepare(
          `SELECT
            l.created_at AS createdAt,
            l.input_tokens AS inputTokens,
            l.cache_read_tokens AS cacheReadTokens,
            l.cache_write_tokens AS cacheWriteTokens,
            l.output_tokens AS outputTokens,
            COALESCE(l.request_units, 1) AS requestUnits,
            l.request_model AS requestModel,
            l.upstream_model AS upstreamModel,
            c.tier AS tier,
            c.source_type AS sourceType
           FROM request_logs l
           LEFT JOIN channels c ON c.id = l.channel_id
           WHERE l.created_at >= ?
             AND COALESCE(l.channel_id, '') NOT LIKE 'byok_%'
             AND COALESCE(l.served_channel_id, '') NOT LIKE 'byok_%'
             AND (
               l.outcome IN ('success', 'failover_success')
               OR (l.outcome IN ('client_aborted', 'stream_interrupted') AND l.cost_cny > 0)
             )`,
        )
        .all(last7dMs) as unknown as SavingsQueryRow[],
    );

    const savingsTodayAcc = createSavingsAccumulator();
    const savings7dAcc = createSavingsAccumulator();
    for (const r of savingsRows) {
      const createdAt = Number(r.createdAt);
      const cost = computeSampleCost(r, settings.modelPricing);
      savings7dAcc.add(
        r.inputTokens,
        r.cacheReadTokens,
        r.outputTokens,
        r.requestModel,
        r.upstreamModel,
        cost,
      );
      if (createdAt >= todayMs) {
        savingsTodayAcc.add(
          r.inputTokens,
          r.cacheReadTokens,
          r.outputTokens,
          r.requestModel,
          r.upstreamModel,
          cost,
        );
      }
    }
    const savingsToday = savingsTodayAcc.finalize();
    const savings7d = savings7dAcc.finalize();

    // 24h hourly buckets powered by pre-aggregated hourly_stats (survives request_logs pruning)
    const hourlySeries = computeHourlyStatsSeries(db, 24, now);
    const hourly24h = hourlySeries.points.map((pt) => ({
      timestamp: pt.hourStartMs,
      requests: pt.requests,
      tokens: pt.totalTokens,
      inputTokens: pt.inputTokens,
      outputTokens: pt.outputTokens,
      cacheReadTokens: pt.cacheReadTokens,
      cacheHitRate:
        pt.inputTokens > 0
          ? Math.min(
              1,
              Math.round((pt.cacheReadTokens / pt.inputTokens) * 10_000) /
                10_000,
            )
          : 0,
      avgTtftMs: pt.avgTtftMs,
      errors: pt.errorRequests,
      costCny: pt.costCny > 0 ? pt.costCny : pt.estimatedPaygCostCny,
      estimatedPaygCostCny: pt.estimatedPaygCostCny,
    }));

    const channels = repo.listChannels();
    const usage5hMap = repo.getChannelWindowUsageMap(
      5 * 60 * 60 * 1000,
      now,
    );
    const channelBase = channels.map((ch) => {
      const usage = usage5hMap.get(ch.id) ?? {
        requests5h: 0,
        tokens5h: 0,
        cacheReadTokens5h: 0,
        errors5h: 0,
      };
      const chPct = computeLatencyPercentiles(
        channel5hTtftMap.get(ch.id) ?? [],
      );
      return {
        channelRecord: ch,
        id: ch.id,
        name: ch.name,
        providerPreset: ch.providerPreset,
        providerLabel: ch.providerLabel || ch.providerPreset,
        channelGroup: ch.channelGroup,
        quotaProbeType: ch.quotaProbeType,
        tier: ch.tier,
        enabled: ch.enabled,
        sourceType: ch.sourceType,
        engineType: ch.engineType,
        concurrencyMode: ch.concurrencyMode,
        maxConcurrency: ch.maxConcurrency,
        minConcurrency: ch.minConcurrency,
        rpmLimit: ch.rpmLimit,
        quotaGuardPercent: ch.quotaGuardPercent,
        lowBalanceGuardCny: ch.lowBalanceGuardCny,
        healthStatus: ch.healthStatus,
        quarantineReason: ch.quarantineReason,
        quarantinedAt: ch.quarantinedAt,
        window5h: {
          ...usage,
          p50TtftMs: chPct.p50,
          p95TtftMs: chPct.p95,
          p99TtftMs: chPct.p99,
        },
      };
    });

    const recentErrors = repo.listRecentErrorLogs(5);

    cached = {
      cachedAt: now,
      beijingDayStartMs: todayMs,
      currentHourBucket: currentBucket,
      logRevision,
      settingsVersion,
      today: {
        requests: todayTotalReqs,
        successRequests: todaySuccessReqs,
        successRate:
          todayTotalReqs > 0 ? todaySuccessReqs / todayTotalReqs : 1,
        failoverRequests: Number(summaryRow?.failover_requests ?? 0),
        stickyHits: Number(summaryRow?.sticky_hits ?? 0),
        inputTokens: todayInputTokens,
        cacheReadTokens: todayCacheReadTokens,
        cacheWriteTokens: todayCacheWriteTokens,
        outputTokens: todayOutputTokens,
        totalTokens: todayInputTokens + todayOutputTokens,
        cacheHitRate,
        avgTtftMs:
          summaryRow?.avg_ttft_ms !== null &&
          summaryRow?.avg_ttft_ms !== undefined
            ? Math.round(Number(summaryRow.avg_ttft_ms))
            : null,
        p50TtftMs: todayPct.p50,
        p95TtftMs: todayPct.p95,
        p99TtftMs: todayPct.p99,
      },
      last7d: {
        requests: Number(weekRow?.total_requests ?? 0),
        totalTokens: Number(weekRow?.total_tokens ?? 0),
        cacheHitRate:
          Number(weekRow?.input_tokens ?? 0) > 0
            ? Math.min(
                1,
                Number(weekRow?.cache_read_tokens ?? 0) /
                  Number(weekRow?.input_tokens ?? 0),
              )
            : 0,
      },
      savings: {
        pricingNote: formatPricingSummaryNote(settings.modelPricing),
        today: savingsToday,
        last7d: savings7d,
      },
      hourly24h,
      channelBase,
      recentErrors,
    };

    overviewSqlCacheByDb.set(db, cached);
  }

  // Always attach fresh real-time runtime snapshots & period status on top of cached SQL aggregates
  const periodStatus = getCurrentPeriodStatus(now);
  const channelHealth = cached.channelBase.map((ch) => {
    const runtimeSnap = runtime.getChannelSnapshot(
      ch.id,
      now,
      ch.quotaGuardPercent,
      settings.adaptiveRouting,
      ch.lowBalanceGuardCny,
      settings.relayQuota.usdToCnyRate,
      ch.channelRecord,
    );
    return {
      id: ch.id,
      name: ch.name,
      providerPreset: ch.providerPreset,
      providerLabel: ch.providerLabel,
      channelGroup: ch.channelGroup,
      quotaProbeType: ch.quotaProbeType,
      tier: ch.tier,
      enabled: ch.enabled,
      sourceType: ch.sourceType,
      engineType: ch.engineType,
      concurrencyMode: ch.concurrencyMode,
      maxConcurrency: ch.maxConcurrency,
      minConcurrency: ch.minConcurrency,
      rpmLimit: ch.rpmLimit,
      quotaGuardPercent: ch.quotaGuardPercent,
      healthStatus: ch.healthStatus,
      quarantineReason: ch.quarantineReason,
      quarantinedAt: ch.quarantinedAt,
      runtime: runtimeSnap,
      window5h: ch.window5h,
    };
  });

  return {
    today: cached.today,
    last7d: cached.last7d,
    savings: {
      period: periodStatus,
      pricingNote: cached.savings.pricingNote,
      today: cached.savings.today,
      last7d: cached.savings.last7d,
    },
    runtime: {
      activeStickySessions: runtime.getStickyCount(now),
      enabledChannels: channelHealth.filter((ch) => ch.enabled).length,
      totalChannels: channelHealth.length,
      coolingChannels: channelHealth.filter(
        (ch) => ch.enabled && ch.runtime.inCooldown,
      ).length,
      quarantinedChannels: channelHealth.filter(
        (ch) => ch.enabled && ch.healthStatus === 'quarantined',
      ).length,
    },
    hourly24h: cached.hourly24h,
    channels: channelHealth,
    recentErrors: cached.recentErrors,
  };
}
