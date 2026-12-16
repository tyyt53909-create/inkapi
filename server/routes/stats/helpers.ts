import {
  roundCny,
  type ModelCostBreakdown,
  type ModelPricingRule,
  type SampleCostResult,
  type SavingsBreakdown,
} from '../../core/pricing.js';
import type { RuntimeState } from '../../core/runtime-state.js';
import type { FlashRepository } from '../../db/repositories.js';
import type { FlashDatabase } from '../../db/sqlite.js';

export interface LatencyPercentiles {
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

/**
 * Computes P50 / P95 / P99 latency percentiles (in integer ms) using linear
 * interpolation on sorted finite non-negative samples.
 */
export function computeLatencyPercentiles(values: number[]): LatencyPercentiles {
  const valid = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) {
    return { p50: null, p95: null, p99: null };
  }
  const pick = (q: number): number => {
    if (valid.length === 1) return Math.round(valid[0]!);
    const pos = (valid.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return Math.round(valid[lo]!);
    const weight = pos - lo;
    return Math.round(valid[lo]! + (valid[hi]! - valid[lo]!) * weight);
  };
  return {
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
  };
}

export interface StatsRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  runtime: RuntimeState;
  dataDir?: string;
}

export type TrendLogRawRow = {
  created_at: number;
  channel_id: string | null;
  channel_name: string | null;
  channel_tier: number | null;
  channel_source_type?: string | null;
  api_key_id: string | null;
  api_key_name: string | null;
  request_model: string;
  upstream_model: string;
  outcome: string;
  ttft_ms: number | null;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens?: number;
  output_tokens: number;
  request_units?: number;
  cost_cny?: number | null;
};

export type SavingsQueryRow = {
  createdAt: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  requestUnits?: number;
  requestModel: string | null;
  upstreamModel: string | null;
  tier: number | null;
  sourceType?: string | null;
};

export function isBillableLogRow(
  outcome: string,
  costCny: number | null | undefined,
): boolean {
  if (outcome === 'success' || outcome === 'failover_success') return true;
  if (outcome === 'client_aborted' || outcome === 'stream_interrupted') {
    return Number(costCny ?? 0) > 0;
  }
  return false;
}

export interface SavingsAccumulator {
  add(
    inputTokens: number,
    cacheReadTokens: number,
    outputTokens: number,
    requestModel: string | null | undefined,
    upstreamModel: string | null | undefined,
    cost: SampleCostResult,
    requestCount?: number,
  ): void;
  finalize(): SavingsBreakdown;
}

export function createSavingsAccumulator(): SavingsAccumulator {
  let baselineCostCny = 0;
  let cacheSavedCny = 0;
  let offPeakSavedCny = 0;
  let monthlySavedCny = 0;
  let estimatedPaygCostCny = 0;
  let offPeakRequests = 0;
  let totalRequests = 0;

  const modelAgg = new Map<
    string,
    {
      model: string;
      pricingLabel: string;
      requests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      baselineCostCny: number;
      estimatedPaygCostCny: number;
    }
  >();

  return {
    add(
      inputTokens,
      cacheReadTokens,
      outputTokens,
      requestModel,
      upstreamModel,
      cost,
      requestCount = 1,
    ) {
      const count = Math.max(1, Math.floor(requestCount));
      totalRequests += count;
      if (cost.offPeak) offPeakRequests += count;

      baselineCostCny += cost.baselineCostCny;
      cacheSavedCny += cost.cacheSavedCny;
      offPeakSavedCny += cost.offPeakSavedCny;
      monthlySavedCny += cost.monthlySavedCny;
      estimatedPaygCostCny += cost.estimatedPaygCostCny;

      const modelKey =
        requestModel?.trim() || upstreamModel?.trim() || 'unknown';
      const input = Math.max(0, Number(inputTokens || 0));
      const cacheRead = Math.min(
        input,
        Math.max(0, Number(cacheReadTokens || 0)),
      );
      const output = Math.max(0, Number(outputTokens || 0));

      const existing = modelAgg.get(modelKey);
      if (existing) {
        existing.requests += count;
        existing.inputTokens += input;
        existing.cacheReadTokens += cacheRead;
        existing.outputTokens += output;
        existing.baselineCostCny += cost.baselineCostCny;
        existing.estimatedPaygCostCny += cost.estimatedPaygCostCny;
      } else {
        modelAgg.set(modelKey, {
          model: modelKey,
          pricingLabel: cost.rule.label,
          requests: count,
          inputTokens: input,
          cacheReadTokens: cacheRead,
          outputTokens: output,
          baselineCostCny: cost.baselineCostCny,
          estimatedPaygCostCny: cost.estimatedPaygCostCny,
        });
      }
    },
    finalize(): SavingsBreakdown {
      const totalSavedCny = Math.max(0, baselineCostCny - estimatedPaygCostCny);
      const byModel: ModelCostBreakdown[] = Array.from(modelAgg.values())
        .map((m) => ({
          model: m.model,
          pricingLabel: m.pricingLabel,
          requests: m.requests,
          inputTokens: m.inputTokens,
          cacheReadTokens: m.cacheReadTokens,
          outputTokens: m.outputTokens,
          cacheHitRate:
            m.inputTokens > 0
              ? Math.min(1, m.cacheReadTokens / m.inputTokens)
              : 0,
          baselineCostCny: roundCny(m.baselineCostCny),
          estimatedPaygCostCny: roundCny(m.estimatedPaygCostCny),
          totalSavedCny: roundCny(
            Math.max(0, m.baselineCostCny - m.estimatedPaygCostCny),
          ),
        }))
        .sort(
          (a, b) =>
            b.baselineCostCny - a.baselineCostCny || b.requests - a.requests,
        );

      return {
        baselineCostCny: roundCny(baselineCostCny),
        cacheSavedCny: roundCny(cacheSavedCny),
        offPeakSavedCny: roundCny(offPeakSavedCny),
        monthlySavedCny: roundCny(monthlySavedCny),
        estimatedPaygCostCny: roundCny(estimatedPaygCostCny),
        totalSavedCny: roundCny(totalSavedCny),
        offPeakRequests,
        totalRequests,
        offPeakRequestRatio:
          totalRequests > 0 ? offPeakRequests / totalRequests : 0,
        byModel,
      };
    },
  };
}

export function formatPricingSummaryNote(rules: ModelPricingRule[]): string {
  if (!rules.length) {
    return '参考官方标准按量：未命中 ¥1/M · 缓存命中 ¥0.02/M · 输出 ¥4/M · 谷时 5 折';
  }
  const head = rules
    .slice(0, 2)
    .map(
      (r) =>
        `${r.label || r.pattern}(入¥${r.inputPerM}/缓¥${r.cacheReadPerM}/出¥${r.outputPerM})`,
    )
    .join(' · ');
  return `多模型参考价：${head}${rules.length > 2 ? ` 等 ${rules.length} 条规则` : ''} · 谷时 5 折`;
}

export function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}
