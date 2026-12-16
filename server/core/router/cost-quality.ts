import {
  DEFAULT_ADAPTIVE_ROUTING_SETTINGS,
  type FlashDatabase,
  type SystemSettings,
} from '../../db/sqlite.js';
import type { RuntimeState } from '../runtime-state.js';
import { DAY_MS, getBeijingDayStartMs } from '../time.js';

/**
 * v0.18 M4 · 智能路由 v2 性价比打分。
 *
 * 同 Tier 健康候选中按性价比分排序：
 *   score = α·quality − β·normCost − γ·p95penalty
 *
 * - quality 取渠道成功率 (0..1)。
 * - normCost = log1p(avgCost) / maxLogCost，同批候选内归一化；
 *   maxLogCost 为 0（全部零成本）时直接取 0，避免 NaN。
 * - p95penalty = min(1, p95 / 5000)，p95 缺失时按 0 处理。
 * - α/β/γ 来自 settings.adaptiveRouting，缺失时用默认 1.0/0.6/0.4，
 *   非法值在 settings 解析层已钳制到 0..2。
 *
 * 成本口径：渠道单次请求均摊成本，调用方用
 * pricing.ts:computeSampleCost(...).estimatedPaygCostCny 派生
 *（trends byChannel.estimatedPaygCostCny / requests，或
 * hourly_stats.cost_cny / requests）。
 */

export interface CostQualityChannelStat {
  /** 成功率 0..1 */
  successRate: number;
  /** P50 TTFT（ms），缺失为 null */
  p50: number | null;
  /** P95 TTFT（ms），缺失为 null */
  p95: number | null;
  /** 单次请求均摊成本（CNY），必须 >= 0 */
  avgCost: number;
}

export interface CostQualityWeights {
  enabled: boolean;
  alpha: number;
  beta: number;
  gamma: number;
}

export interface CostQualityScoreInput {
  estimatedPaygCostCny: number;
  successRate: number;
  p50: number | null;
  p95: number | null;
}

// NOTE: must stay lazy — this module sits inside the
// settings-types → pricing → router → scoring → cost-quality import cycle,
// so dereferencing DEFAULT_* at module top level crashes (or corrupts defaults)
// depending on entry order. Read the constants at call time instead.
function defaultCostQualityWeights(): CostQualityWeights {
  return {
    enabled: DEFAULT_ADAPTIVE_ROUTING_SETTINGS.costQualityEnabled,
    alpha: DEFAULT_ADAPTIVE_ROUTING_SETTINGS.costQualityAlpha,
    beta: DEFAULT_ADAPTIVE_ROUTING_SETTINGS.costQualityBeta,
    gamma: DEFAULT_ADAPTIVE_ROUTING_SETTINGS.costQualityGamma,
  };
}

function clampWeight(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.min(2, Math.round(raw * 100) / 100));
}

/** 解析性价比权重；settings 缺失/非法时回退默认，保证可灰度。 */
export function resolveCostQualityWeights(
  settings?: SystemSettings | null,
): CostQualityWeights {
  const fallback = defaultCostQualityWeights();
  const adaptive = settings?.adaptiveRouting;
  if (!adaptive) return { ...fallback };
  return {
    enabled:
      typeof adaptive.costQualityEnabled === 'boolean'
        ? adaptive.costQualityEnabled
        : fallback.enabled,
    alpha: clampWeight(adaptive.costQualityAlpha, fallback.alpha),
    beta: clampWeight(adaptive.costQualityBeta, fallback.beta),
    gamma: clampWeight(adaptive.costQualityGamma, fallback.gamma),
  };
}

/** P95 惩罚项：min(1, p95 / 5000)，缺失/非法 p95 按 0 处理。 */
export function computeP95Penalty(p95: number | null | undefined): number {
  if (typeof p95 !== 'number' || !Number.isFinite(p95) || p95 <= 0) return 0;
  return Math.min(1, p95 / 5000);
}

/**
 * 同批候选归一化分母：max(log1p(cost))。输入为原始成本数组，
 * 非法/负值按 0 处理。
 */
export function computeCostQualityMaxLogCost(costs: number[]): number {
  let max = 0;
  for (const raw of costs) {
    const cost =
      typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, raw) : 0;
    const log = Math.log1p(cost);
    if (log > max) max = log;
  }
  return max;
}

/**
 * 单通道性价比分。
 *
 * @param maxLogCost 同批候选的 computeCostQualityMaxLogCost；为 0 时
 *   normCost 直接取 0（不产生 NaN）。
 */
export function computeCostQualityScore(
  input: CostQualityScoreInput,
  maxLogCost: number,
  weights: CostQualityWeights = defaultCostQualityWeights(),
): number {
  const { alpha, beta, gamma } = weights;
  const quality =
    typeof input.successRate === 'number' &&
    Number.isFinite(input.successRate)
      ? Math.max(0, Math.min(1, input.successRate))
      : 0;
  const cost =
    typeof input.estimatedPaygCostCny === 'number' &&
    Number.isFinite(input.estimatedPaygCostCny)
      ? Math.max(0, input.estimatedPaygCostCny)
      : 0;
  const denom =
    typeof maxLogCost === 'number' && Number.isFinite(maxLogCost) && maxLogCost > 0
      ? maxLogCost
      : 0;
  const normCost = denom > 0 ? Math.log1p(cost) / denom : 0;
  const p95penalty = computeP95Penalty(input.p95);
  return alpha * quality - beta * normCost - gamma * p95penalty;
}

/**
 * v0.18 M4 / R1-F1 统计构造：为性价比打分构造 `costQualityStats`。
 *
 * - 7 天成功率与均摊成本完全由预聚合表 `hourly_stats` 按 `channel_id` 聚合，
 *   严禁在路由热路径扫描 `request_logs`；
 * - 延迟指标（P50 / P95）优先取 `runtime` 内存实时滑动窗口，缺样本时回退
 *   `hourly_stats` 预聚合平均 TTFT（无样本则为 null）。
 *
 * 任何异常（空库/表缺失）都返回 undefined，调用方回退旧排序。
 * 注意：仅做读聚合，不写库、不污染 trace。
 */
const STATS_CACHE_TTL_MS = 45_000;
interface CostQualityStatsCacheEntry {
  at: number;
  stats: Map<string, CostQualityChannelStat> | undefined;
}
// Per-database so parallel test databases never share stale aggregates.
const statsCacheByDb = new WeakMap<FlashDatabase, CostQualityStatsCacheEntry>();

export interface BuildCostQualityStatsOptions {
  bypassCache?: boolean;
  runtime?: Pick<RuntimeState, 'getChannelRecentLatency'> | null;
}

/**
 * Cached `hourly_stats`-backed channel stats merged with live in-memory
 * `runtime` latency percentiles. Never scans `request_logs`.
 */
export function buildCostQualityStats(
  db: FlashDatabase,
  now: number,
  options?: BuildCostQualityStatsOptions,
): Map<string, CostQualityChannelStat> | undefined {
  let baseStats: Map<string, CostQualityChannelStat> | undefined;
  let cacheHit = false;
  if (!options?.bypassCache) {
    const cached = statsCacheByDb.get(db);
    if (cached && now - cached.at >= 0 && now - cached.at < STATS_CACHE_TTL_MS) {
      baseStats = cached.stats;
      cacheHit = true;
    }
  }
  if (!cacheHit) {
    baseStats = computeCostQualityStatsFromHourly(db, now);
    statsCacheByDb.set(db, { at: now, stats: baseStats });
  }
  if (!baseStats || baseStats.size === 0) return undefined;
  const runtime = options?.runtime;
  if (!runtime) return baseStats;

  const merged = new Map<string, CostQualityChannelStat>();
  for (const [channelId, stat] of baseStats) {
    const live = runtime.getChannelRecentLatency(channelId, undefined, now);
    if (live.samples > 0 && (live.p50Ms !== null || live.p95Ms !== null)) {
      merged.set(channelId, {
        ...stat,
        p50: live.p50Ms ?? stat.p50,
        p95: live.p95Ms ?? stat.p95,
      });
    } else {
      merged.set(channelId, stat);
    }
  }
  return merged;
}

function computeCostQualityStatsFromHourly(
  db: FlashDatabase,
  now: number,
): Map<string, CostQualityChannelStat> | undefined {
  try {
    const rangeStartMs = getBeijingDayStartMs(now) - 6 * DAY_MS;
    const rows = db.raw
      .prepare(
        `SELECT channel_id AS channelId,
                COALESCE(SUM(requests), 0) AS reqs,
                COALESCE(SUM(success_requests), 0) AS okReqs,
                COALESCE(SUM(cost_cny), 0) AS cost,
                COALESCE(SUM(ttft_sum_ms), 0) AS ttftSumMs,
                COALESCE(SUM(ttft_count), 0) AS ttftCount
           FROM hourly_stats
          WHERE hour_start_ms >= ?
            AND channel_id != ''
          GROUP BY channel_id`,
      )
      .all(rangeStartMs) as Array<{
      channelId: string | null;
      reqs: number;
      okReqs: number;
      cost: number;
      ttftSumMs: number;
      ttftCount: number;
    }>;

    const stats = new Map<string, CostQualityChannelStat>();
    for (const row of rows) {
      const channelId = row.channelId?.trim();
      if (!channelId || channelId === '__unrouted__') continue;
      const reqs = Math.max(0, Number(row.reqs) || 0);
      if (reqs <= 0) continue;
      const okReqs = Math.max(0, Number(row.okReqs) || 0);
      const cost = Math.max(0, Number(row.cost) || 0);
      const ttftCount = Math.max(0, Number(row.ttftCount) || 0);
      const ttftSumMs = Math.max(0, Number(row.ttftSumMs) || 0);
      const avgTtft = ttftCount > 0 ? Math.round(ttftSumMs / ttftCount) : null;
      stats.set(channelId, {
        successRate: Math.max(0, Math.min(1, okReqs / reqs)),
        p50: avgTtft,
        p95: avgTtft,
        avgCost: cost / reqs,
      });
    }
    return stats.size > 0 ? stats : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 批量打分：先求同批 maxLogCost，再逐项打分。返回 channelId → score。
 * stats 缺失的通道不打分（调用方回退旧 score 排序）。
 */
export function scoreCostQualityBatch(
  entries: Array<{ channelId: string; stat: CostQualityChannelStat }>,
  weights: CostQualityWeights = defaultCostQualityWeights(),
): Map<string, number> {
  const maxLogCost = computeCostQualityMaxLogCost(
    entries.map((e) => e.stat.avgCost),
  );
  const out = new Map<string, number>();
  for (const { channelId, stat } of entries) {
    out.set(
      channelId,
      computeCostQualityScore(
        {
          estimatedPaygCostCny: stat.avgCost,
          successRate: stat.successRate,
          p50: stat.p50,
          p95: stat.p95,
        },
        maxLogCost,
        weights,
      ),
    );
  }
  return out;
}
