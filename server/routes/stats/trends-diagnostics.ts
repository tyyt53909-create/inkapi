import {
  queryHourlyBucketRowsSince,
  resolveRepresentativeTimestamp,
} from '../../core/hourly-stats.js';
import {
  computeSampleCost,
  roundCny,
  type ModelPricingRule,
  type SampleCostResult,
  type SavingsBreakdown,
} from '../../core/pricing.js';
import {
  DAY_MS,
  getBeijingDateKey,
  getBeijingDayStartMs,
} from '../../core/time.js';
import { toPlainArray, type FlashDatabase } from '../../db/sqlite.js';
import {
  computeLatencyPercentiles,
  createSavingsAccumulator,
  isBillableLogRow,
  type TrendLogRawRow,
} from './helpers.js';

export interface DailyTrendPoint {
  date: string;
  requests: number;
  successRequests: number;
  errorRequests: number;
  failoverRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  successRate: number;
  avgTtftMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  p99TtftMs: number | null;
  baselineCostCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
}

export interface ChannelTrendRow {
  channelId: string;
  channelName: string;
  tier: number | null;
  requests: number;
  successRate: number;
  errorRequests: number;
  totalTokens: number;
  cacheHitRate: number;
  avgTtftMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  p99TtftMs: number | null;
  baselineCostCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
  /** 单次请求均摊成本（CNY）：estimatedPaygCostCny / requests，无请求为 0 */
  avgCostCny: number;
}

export interface ApiKeyTrendRow {
  apiKeyId: string;
  apiKeyName: string;
  requests: number;
  totalTokens: number;
  cacheHitRate: number;
  baselineCostCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
}

export interface TrendsPayload {
  days: number;
  rangeStartDate: string;
  rangeEndDate: string;
  /**
   * True Beijing-calendar month-to-date settled cost from `hourly_stats`.
   * Present on DB-backed trends responses; the window's `daily` sum is not a
   * substitute when the selected range is shorter than the elapsed month.
   */
  monthToDateCostCny?: number;
  daily: DailyTrendPoint[];
  byChannel: ChannelTrendRow[];
  byApiKey: ApiKeyTrendRow[];
  byModel: SavingsBreakdown['byModel'];
  totals: {
    requests: number;
    successRate: number;
    totalTokens: number;
    cacheHitRate: number;
    p50TtftMs: number | null;
    p95TtftMs: number | null;
    p99TtftMs: number | null;
    baselineCostCny: number;
    estimatedPaygCostCny: number;
    totalSavedCny: number;
  };
}

export function computeTrendsData(
  db: FlashDatabase,
  daysInput: number,
  now = Date.now(),
): TrendsPayload {
  const days = Math.min(30, Math.max(1, Math.round(daysInput || 7)));
  const todayStartMs = getBeijingDayStartMs(now);
  const rangeStartMs = todayStartMs - (days - 1) * DAY_MS;
  const settings = db.getSystemSettings();
  const rules = settings.modelPricing;

  const bucketRows = queryHourlyBucketRowsSince(db, rangeStartMs);

  const dayBuckets = new Map<
    string,
    {
      date: string;
      requests: number;
      successRequests: number;
      errorRequests: number;
      failoverRequests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      ttftSum: number;
      ttftCount: number;
      ttftSamples: number[];
      baselineCostCny: number;
      estimatedPaygCostCny: number;
    }
  >();

  const orderedDates: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const dayMs = todayStartMs - i * DAY_MS;
    const key = getBeijingDateKey(dayMs);
    orderedDates.push(key);
    dayBuckets.set(key, {
      date: key,
      requests: 0,
      successRequests: 0,
      errorRequests: 0,
      failoverRequests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      ttftSum: 0,
      ttftCount: 0,
      ttftSamples: [],
      baselineCostCny: 0,
      estimatedPaygCostCny: 0,
    });
  }

  const channelMap = new Map<
    string,
    {
      channelId: string;
      channelName: string;
      tier: number | null;
      requests: number;
      successRequests: number;
      errorRequests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      ttftSum: number;
      ttftCount: number;
      ttftSamples: number[];
      baselineCostCny: number;
      estimatedPaygCostCny: number;
    }
  >();

  const keyMap = new Map<
    string,
    {
      apiKeyId: string;
      apiKeyName: string;
      requests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      baselineCostCny: number;
      estimatedPaygCostCny: number;
    }
  >();

  const savingsAcc = createSavingsAccumulator();
  let totalRequests = 0;
  let totalSuccess = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;

  for (const r of bucketRows) {
    const dateKey = r.date_key;
    const bucket = dayBuckets.get(dateKey);
    if (!bucket) continue;

    const reqs = Math.max(0, Number(r.requests || 0));
    const succReqs = Math.max(0, Number(r.success_requests || 0));
    const errReqs = Math.max(0, Number(r.error_requests || 0));
    const failReqs = Math.max(0, Number(r.failover_requests || 0));
    const input = Math.max(0, Number(r.input_tokens || 0));
    const cacheRead = Math.min(
      input,
      Math.max(0, Number(r.cache_read_tokens || 0)),
    );
    const output = Math.max(0, Number(r.output_tokens || 0));
    const ttftSum = Math.max(0, Number(r.ttft_sum_ms || 0));
    const ttftCount = Math.max(0, Number(r.ttft_count || 0));

    totalRequests += reqs;
    totalSuccess += succReqs;
    totalInput += input;
    totalCacheRead += cacheRead;
    totalOutput += output;

    const tier =
      r.channel_tier !== null && r.channel_tier !== undefined
        ? Number(r.channel_tier)
        : Number(r.snap_channel_tier) >= 0
          ? Number(r.snap_channel_tier)
          : null;
    const sourceType =
      (typeof r.channel_source_type === 'string' && r.channel_source_type) ||
      (typeof r.snap_channel_source_type === 'string' &&
        r.snap_channel_source_type) ||
      null;

    let cost: SampleCostResult | null = null;
    const billableReqs = Math.max(0, Number(r.billable_requests || 0));
    if (billableReqs > 0) {
      const billIn = Math.max(0, Number(r.billable_input_tokens || 0));
      const billCr = Math.min(
        billIn,
        Math.max(0, Number(r.billable_cache_read_tokens || 0)),
      );
      const billCw = Math.max(0, Number(r.billable_cache_write_tokens || 0));
      const billOut = Math.max(0, Number(r.billable_output_tokens || 0));
      const billUnits = Math.max(0, Number(r.billable_request_units || 0));
      cost = computeSampleCost(
        {
          createdAt: resolveRepresentativeTimestamp(
            Number(r.hour_start_ms),
            Number(r.is_off_peak) === 1,
          ),
          inputTokens: billIn,
          cacheReadTokens: billCr,
          cacheWriteTokens: billCw,
          outputTokens: billOut,
          requestUnits: billUnits,
          tier,
          sourceType,
          requestModel: r.request_model,
          upstreamModel: r.upstream_model,
        },
        rules,
      );
      savingsAcc.add(
        billIn,
        billCr,
        billOut,
        r.request_model,
        r.upstream_model,
        cost,
        billableReqs,
      );
    }

    bucket.requests += reqs;
    bucket.successRequests += succReqs;
    bucket.errorRequests += errReqs;
    bucket.failoverRequests += failReqs;
    bucket.inputTokens += input;
    bucket.cacheReadTokens += cacheRead;
    bucket.outputTokens += output;
    bucket.ttftSum += ttftSum;
    bucket.ttftCount += ttftCount;
    if (cost) {
      bucket.baselineCostCny += cost.baselineCostCny;
      bucket.estimatedPaygCostCny += cost.estimatedPaygCostCny;
    }

    const chId = r.channel_id || '__unrouted__';
    const chName = r.channel_name || (r.channel_id ? r.channel_id : '未路由');
    const chAgg = channelMap.get(chId) ?? {
      channelId: chId,
      channelName: chName,
      tier,
      requests: 0,
      successRequests: 0,
      errorRequests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      ttftSum: 0,
      ttftCount: 0,
      ttftSamples: [],
      baselineCostCny: 0,
      estimatedPaygCostCny: 0,
    };
    chAgg.requests += reqs;
    chAgg.successRequests += succReqs;
    chAgg.errorRequests += errReqs;
    chAgg.inputTokens += input;
    chAgg.cacheReadTokens += cacheRead;
    chAgg.outputTokens += output;
    chAgg.ttftSum += ttftSum;
    chAgg.ttftCount += ttftCount;
    if (cost) {
      chAgg.baselineCostCny += cost.baselineCostCny;
      chAgg.estimatedPaygCostCny += cost.estimatedPaygCostCny;
    }
    channelMap.set(chId, chAgg);

    if (r.api_key_id) {
      const kId = r.api_key_id;
      const kName = r.api_key_name || r.api_key_id;
      const kAgg = keyMap.get(kId) ?? {
        apiKeyId: kId,
        apiKeyName: kName,
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        baselineCostCny: 0,
        estimatedPaygCostCny: 0,
      };
      kAgg.requests += reqs;
      kAgg.inputTokens += input;
      kAgg.cacheReadTokens += cacheRead;
      kAgg.outputTokens += output;
      if (cost) {
        kAgg.baselineCostCny += cost.baselineCostCny;
        kAgg.estimatedPaygCostCny += cost.estimatedPaygCostCny;
      }
      keyMap.set(kId, kAgg);
    }
  }

  // Attach exact TTFT percentiles from retained raw request_logs (bounded at 50k samples)
  const ttftRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT created_at, channel_id, ttft_ms
         FROM request_logs
         WHERE created_at >= ?
           AND created_at < ?
           AND ttft_ms IS NOT NULL
           AND outcome IN ('success', 'failover_success')
         ORDER BY created_at DESC
         LIMIT 50000`,
      )
      .all(rangeStartMs, todayStartMs + DAY_MS) as Array<{
      created_at: number;
      channel_id: string | null;
      ttft_ms: number;
    }>,
  );
  const allTtftSamples: number[] = [];
  for (const tr of ttftRows) {
    const val = Number(tr.ttft_ms);
    if (!Number.isFinite(val)) continue;
    const dKey = getBeijingDateKey(Number(tr.created_at));
    const b = dayBuckets.get(dKey);
    if (!b) continue;
    b.ttftSamples.push(val);
    allTtftSamples.push(val);
    const chId = tr.channel_id || '__unrouted__';
    channelMap.get(chId)?.ttftSamples.push(val);
  }

  const savingsAgg = savingsAcc.finalize();
  const totalPct = computeLatencyPercentiles(allTtftSamples);

  const daily: DailyTrendPoint[] = orderedDates.map((date) => {
    const b = dayBuckets.get(date)!;
    const totalSaved = Math.max(0, b.baselineCostCny - b.estimatedPaygCostCny);
    const pct = computeLatencyPercentiles(b.ttftSamples);
    return {
      date,
      requests: b.requests,
      successRequests: b.successRequests,
      errorRequests: b.errorRequests,
      failoverRequests: b.failoverRequests,
      inputTokens: b.inputTokens,
      cacheReadTokens: b.cacheReadTokens,
      outputTokens: b.outputTokens,
      totalTokens: b.inputTokens + b.outputTokens,
      cacheHitRate:
        b.inputTokens > 0 ? Math.min(1, b.cacheReadTokens / b.inputTokens) : 0,
      successRate: b.requests > 0 ? b.successRequests / b.requests : 1,
      avgTtftMs: b.ttftCount > 0 ? Math.round(b.ttftSum / b.ttftCount) : null,
      p50TtftMs: pct.p50,
      p95TtftMs: pct.p95,
      p99TtftMs: pct.p99,
      baselineCostCny: roundCny(b.baselineCostCny),
      estimatedPaygCostCny: roundCny(b.estimatedPaygCostCny),
      totalSavedCny: roundCny(totalSaved),
    };
  });

  const byChannel: ChannelTrendRow[] = Array.from(channelMap.values())
    .map((c) => {
      const pct = computeLatencyPercentiles(c.ttftSamples);
      return {
        channelId: c.channelId,
        channelName: c.channelName,
        tier: c.tier,
        requests: c.requests,
        successRate: c.requests > 0 ? c.successRequests / c.requests : 1,
        errorRequests: c.errorRequests,
        totalTokens: c.inputTokens + c.outputTokens,
        cacheHitRate:
          c.inputTokens > 0 ? Math.min(1, c.cacheReadTokens / c.inputTokens) : 0,
        avgTtftMs: c.ttftCount > 0 ? Math.round(c.ttftSum / c.ttftCount) : null,
        p50TtftMs: pct.p50,
        p95TtftMs: pct.p95,
        p99TtftMs: pct.p99,
        baselineCostCny: roundCny(c.baselineCostCny),
        estimatedPaygCostCny: roundCny(c.estimatedPaygCostCny),
        totalSavedCny: roundCny(
          Math.max(0, c.baselineCostCny - c.estimatedPaygCostCny),
        ),
        avgCostCny:
          c.requests > 0 ? roundCny(c.estimatedPaygCostCny / c.requests) : 0,
      };
    })
    .sort((a, b) => b.requests - a.requests || b.totalTokens - a.totalTokens);

  const byApiKey: ApiKeyTrendRow[] = Array.from(keyMap.values())
    .map((k) => ({
      apiKeyId: k.apiKeyId,
      apiKeyName: k.apiKeyName,
      requests: k.requests,
      totalTokens: k.inputTokens + k.outputTokens,
      cacheHitRate:
        k.inputTokens > 0 ? Math.min(1, k.cacheReadTokens / k.inputTokens) : 0,
      baselineCostCny: roundCny(k.baselineCostCny),
      estimatedPaygCostCny: roundCny(k.estimatedPaygCostCny),
      totalSavedCny: roundCny(
        Math.max(0, k.baselineCostCny - k.estimatedPaygCostCny),
      ),
    }))
    .sort((a, b) => b.requests - a.requests || b.totalTokens - a.totalTokens);

  // Month-to-date is intentionally a separate query: `daily` only spans the
  // selected window (7 days by default), so summing it cannot represent a
  // full Beijing calendar month.
  const monthStartDateKey = `${getBeijingDateKey(now).slice(0, 7)}-01`;
  const monthRow = db.raw
    .prepare(
      `SELECT COALESCE(SUM(cost_cny), 0) AS cost
       FROM hourly_stats WHERE date_key >= ?`,
    )
    .get(monthStartDateKey) as { cost?: number } | undefined;
  const monthToDateCostCny = roundCny(
    Math.max(0, Number(monthRow?.cost ?? 0)),
  );

  return {
    days,
    rangeStartDate: orderedDates[0] ?? getBeijingDateKey(rangeStartMs),
    rangeEndDate:
      orderedDates[orderedDates.length - 1] ?? getBeijingDateKey(now),
    monthToDateCostCny,
    daily,
    byChannel,
    byApiKey,
    byModel: savingsAgg.byModel,
    totals: {
      requests: totalRequests,
      successRate: totalRequests > 0 ? totalSuccess / totalRequests : 1,
      totalTokens: totalInput + totalOutput,
      cacheHitRate:
        totalInput > 0 ? Math.min(1, totalCacheRead / totalInput) : 0,
      p50TtftMs: totalPct.p50,
      p95TtftMs: totalPct.p95,
      p99TtftMs: totalPct.p99,
      baselineCostCny: savingsAgg.baselineCostCny,
      estimatedPaygCostCny: savingsAgg.estimatedPaygCostCny,
      totalSavedCny: savingsAgg.totalSavedCny,
    },
  };
}

export function computeTrendsDataFromRows(
  rows: TrendLogRawRow[],
  days: number,
  rules: ModelPricingRule[],
  now: number,
  precomputedCosts?: Array<SampleCostResult | null>,
): TrendsPayload {
  const todayStartMs = getBeijingDayStartMs(now);

  // Pre-seed every Beijing date in [rangeStart, today]
  const dayBuckets = new Map<
    string,
    {
      date: string;
      requests: number;
      successRequests: number;
      errorRequests: number;
      failoverRequests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      ttftSum: number;
      ttftCount: number;
      ttftSamples: number[];
      baselineCostCny: number;
      estimatedPaygCostCny: number;
    }
  >();

  const orderedDates: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const dayMs = todayStartMs - i * DAY_MS;
    const key = getBeijingDateKey(dayMs);
    orderedDates.push(key);
    dayBuckets.set(key, {
      date: key,
      requests: 0,
      successRequests: 0,
      errorRequests: 0,
      failoverRequests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      ttftSum: 0,
      ttftCount: 0,
      ttftSamples: [],
      baselineCostCny: 0,
      estimatedPaygCostCny: 0,
    });
  }

  const channelMap = new Map<
    string,
    {
      channelId: string;
      channelName: string;
      tier: number | null;
      requests: number;
      successRequests: number;
      errorRequests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      ttftSum: number;
      ttftCount: number;
      ttftSamples: number[];
      baselineCostCny: number;
      estimatedPaygCostCny: number;
    }
  >();

  const keyMap = new Map<
    string,
    {
      apiKeyId: string;
      apiKeyName: string;
      requests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      baselineCostCny: number;
      estimatedPaygCostCny: number;
    }
  >();

  const savingsAcc = createSavingsAccumulator();
  const allTtftSamples: number[] = [];
  let totalRequests = 0;
  let totalSuccess = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const dateKey = getBeijingDateKey(Number(r.created_at));
    const bucket = dayBuckets.get(dateKey);
    const isSuccess =
      r.outcome === 'success' || r.outcome === 'failover_success';
    const isFailover = r.outcome === 'failover_success';
    const isError =
      r.outcome === 'error' || r.outcome === 'stream_interrupted';
    const input = Math.max(0, Number(r.input_tokens || 0));
    const cacheRead = Math.min(
      input,
      Math.max(0, Number(r.cache_read_tokens || 0)),
    );
    const cacheWrite = Math.max(0, Number(r.cache_write_tokens || 0));
    const output = Math.max(0, Number(r.output_tokens || 0));
    const ttft =
      r.ttft_ms !== null && r.ttft_ms !== undefined && isSuccess
        ? Number(r.ttft_ms)
        : null;

    totalRequests += 1;
    if (isSuccess) totalSuccess += 1;
    totalInput += input;
    totalCacheRead += cacheRead;
    totalOutput += output;
    if (ttft !== null) {
      allTtftSamples.push(ttft);
    }

    let cost: SampleCostResult | null = null;
    if (precomputedCosts !== undefined) {
      cost = precomputedCosts[i] ?? null;
    } else if (isBillableLogRow(r.outcome, r.cost_cny)) {
      cost = computeSampleCost(
        {
          createdAt: Number(r.created_at),
          inputTokens: input,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          outputTokens: output,
          tier:
            r.channel_tier !== null && r.channel_tier !== undefined
              ? Number(r.channel_tier)
              : null,
          sourceType: r.channel_source_type ?? null,
          requestModel: r.request_model,
          upstreamModel: r.upstream_model,
        },
        rules,
      );
    }

    if (cost) {
      savingsAcc.add(
        input,
        cacheRead,
        output,
        r.request_model,
        r.upstream_model,
        cost,
      );
    }

    if (bucket) {
      bucket.requests += 1;
      if (isSuccess) bucket.successRequests += 1;
      if (isError) bucket.errorRequests += 1;
      if (isFailover) bucket.failoverRequests += 1;
      bucket.inputTokens += input;
      bucket.cacheReadTokens += cacheRead;
      bucket.outputTokens += output;
      if (ttft !== null) {
        bucket.ttftSum += ttft;
        bucket.ttftCount += 1;
        bucket.ttftSamples.push(ttft);
      }
      if (cost) {
        bucket.baselineCostCny += cost.baselineCostCny;
        bucket.estimatedPaygCostCny += cost.estimatedPaygCostCny;
      }
    }

    const chId = r.channel_id || '__unrouted__';
    const chName = r.channel_name || (r.channel_id ? r.channel_id : '未路由');
    const chAgg = channelMap.get(chId) ?? {
      channelId: chId,
      channelName: chName,
      tier:
        r.channel_tier !== null && r.channel_tier !== undefined
          ? Number(r.channel_tier)
          : null,
      requests: 0,
      successRequests: 0,
      errorRequests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      ttftSum: 0,
      ttftCount: 0,
      ttftSamples: [],
      baselineCostCny: 0,
      estimatedPaygCostCny: 0,
    };
    chAgg.requests += 1;
    if (isSuccess) chAgg.successRequests += 1;
    if (isError) chAgg.errorRequests += 1;
    chAgg.inputTokens += input;
    chAgg.cacheReadTokens += cacheRead;
    chAgg.outputTokens += output;
    if (ttft !== null) {
      chAgg.ttftSum += ttft;
      chAgg.ttftCount += 1;
      chAgg.ttftSamples.push(ttft);
    }
    if (cost) {
      chAgg.baselineCostCny += cost.baselineCostCny;
      chAgg.estimatedPaygCostCny += cost.estimatedPaygCostCny;
    }
    channelMap.set(chId, chAgg);

    if (r.api_key_id) {
      const kId = r.api_key_id;
      const kName = r.api_key_name || r.api_key_id;
      const kAgg = keyMap.get(kId) ?? {
        apiKeyId: kId,
        apiKeyName: kName,
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        baselineCostCny: 0,
        estimatedPaygCostCny: 0,
      };
      kAgg.requests += 1;
      kAgg.inputTokens += input;
      kAgg.cacheReadTokens += cacheRead;
      kAgg.outputTokens += output;
      if (cost) {
        kAgg.baselineCostCny += cost.baselineCostCny;
        kAgg.estimatedPaygCostCny += cost.estimatedPaygCostCny;
      }
      keyMap.set(kId, kAgg);
    }
  }

  const savingsAgg = savingsAcc.finalize();
  const totalPct = computeLatencyPercentiles(allTtftSamples);

  const daily: DailyTrendPoint[] = orderedDates.map((date) => {
    const b = dayBuckets.get(date)!;
    const totalSaved = Math.max(0, b.baselineCostCny - b.estimatedPaygCostCny);
    const pct = computeLatencyPercentiles(b.ttftSamples);
    return {
      date,
      requests: b.requests,
      successRequests: b.successRequests,
      errorRequests: b.errorRequests,
      failoverRequests: b.failoverRequests,
      inputTokens: b.inputTokens,
      cacheReadTokens: b.cacheReadTokens,
      outputTokens: b.outputTokens,
      totalTokens: b.inputTokens + b.outputTokens,
      cacheHitRate:
        b.inputTokens > 0 ? Math.min(1, b.cacheReadTokens / b.inputTokens) : 0,
      successRate: b.requests > 0 ? b.successRequests / b.requests : 1,
      avgTtftMs: b.ttftCount > 0 ? Math.round(b.ttftSum / b.ttftCount) : null,
      p50TtftMs: pct.p50,
      p95TtftMs: pct.p95,
      p99TtftMs: pct.p99,
      baselineCostCny: roundCny(b.baselineCostCny),
      estimatedPaygCostCny: roundCny(b.estimatedPaygCostCny),
      totalSavedCny: roundCny(totalSaved),
    };
  });

  const byChannel: ChannelTrendRow[] = Array.from(channelMap.values())
    .map((c) => {
      const pct = computeLatencyPercentiles(c.ttftSamples);
      return {
        channelId: c.channelId,
        channelName: c.channelName,
        tier: c.tier,
        requests: c.requests,
        successRate: c.requests > 0 ? c.successRequests / c.requests : 1,
        errorRequests: c.errorRequests,
        totalTokens: c.inputTokens + c.outputTokens,
        cacheHitRate:
          c.inputTokens > 0 ? Math.min(1, c.cacheReadTokens / c.inputTokens) : 0,
        avgTtftMs: c.ttftCount > 0 ? Math.round(c.ttftSum / c.ttftCount) : null,
        p50TtftMs: pct.p50,
        p95TtftMs: pct.p95,
        p99TtftMs: pct.p99,
        baselineCostCny: roundCny(c.baselineCostCny),
        estimatedPaygCostCny: roundCny(c.estimatedPaygCostCny),
        totalSavedCny: roundCny(
          Math.max(0, c.baselineCostCny - c.estimatedPaygCostCny),
        ),
        avgCostCny:
          c.requests > 0 ? roundCny(c.estimatedPaygCostCny / c.requests) : 0,
      };
    })
    .sort((a, b) => b.requests - a.requests || b.totalTokens - a.totalTokens);

  const byApiKey: ApiKeyTrendRow[] = Array.from(keyMap.values())
    .map((k) => ({
      apiKeyId: k.apiKeyId,
      apiKeyName: k.apiKeyName,
      requests: k.requests,
      totalTokens: k.inputTokens + k.outputTokens,
      cacheHitRate:
        k.inputTokens > 0 ? Math.min(1, k.cacheReadTokens / k.inputTokens) : 0,
      baselineCostCny: roundCny(k.baselineCostCny),
      estimatedPaygCostCny: roundCny(k.estimatedPaygCostCny),
      totalSavedCny: roundCny(
        Math.max(0, k.baselineCostCny - k.estimatedPaygCostCny),
      ),
    }))
    .sort((a, b) => b.requests - a.requests || b.totalTokens - a.totalTokens);

  return {
    days,
    rangeStartDate: orderedDates[0] ?? getBeijingDateKey(now),
    rangeEndDate: orderedDates[orderedDates.length - 1] ?? getBeijingDateKey(now),
    daily,
    byChannel,
    byApiKey,
    byModel: savingsAgg.byModel,
    totals: {
      requests: totalRequests,
      successRate: totalRequests > 0 ? totalSuccess / totalRequests : 1,
      totalTokens: totalInput + totalOutput,
      cacheHitRate:
        totalInput > 0 ? Math.min(1, totalCacheRead / totalInput) : 0,
      p50TtftMs: totalPct.p50,
      p95TtftMs: totalPct.p95,
      p99TtftMs: totalPct.p99,
      baselineCostCny: savingsAgg.baselineCostCny,
      estimatedPaygCostCny: savingsAgg.estimatedPaygCostCny,
      totalSavedCny: savingsAgg.totalSavedCny,
    },
  };
}

export type ErrorCategoryId =
  | 'rate_limit'
  | 'auth_quota'
  | 'timeout'
  | 'upstream_5xx'
  | 'stream_interrupted'
  | 'client_4xx'
  | 'other';

export interface ErrorCategoryRow {
  category: ErrorCategoryId;
  label: string;
  count: number;
  ratio: number;
  topChannels: Array<{ channelName: string; count: number }>;
  sampleError: string;
  lastOccurredAt: number;
}

export interface SlowChannelSummary {
  channelId: string;
  channelName: string;
  tier: number | null;
  slowCount: number;
  maxTtftMs: number;
  p95TtftMs: number | null;
}

export interface SlowRequestSample {
  id: string;
  createdAt: number;
  channelName: string;
  requestModel: string;
  ttftMs: number;
  durationMs: number;
  outcome: string;
  stream: boolean;
}

export interface DiagnosticsPayload {
  days: number;
  rangeStartDate: string;
  rangeEndDate: string;
  totalRequests: number;
  totalErrors: number;
  errorRate: number;
  errorCategories: ErrorCategoryRow[];
  statusCodes: Array<{ statusCode: number; count: number }>;
  slowRequests: {
    thresholdMs: number;
    totalCount: number;
    ratio: number;
    byChannel: SlowChannelSummary[];
    topSlow: SlowRequestSample[];
  };
}

export function classifyErrorCategory(
  outcome: string,
  statusCode: number,
  errorSummary: string,
): { category: ErrorCategoryId; label: string } {
  if (outcome === 'stream_interrupted') {
    return { category: 'stream_interrupted', label: '流式输出中断' };
  }
  const summary = errorSummary || '';
  if (
    statusCode === 429 ||
    /rate.?limit|quota|限流|并发|budget|预算|daily .*limit|429/i.test(summary)
  ) {
    return { category: 'rate_limit', label: '限流 / 配额拦截' };
  }
  if (
    statusCode === 401 ||
    statusCode === 402 ||
    statusCode === 403 ||
    /unauthori|forbidden|api.?key|balance|余额|鉴权|not permitted/i.test(summary)
  ) {
    return { category: 'auth_quota', label: '鉴权 / 余额不足' };
  }
  if (
    statusCode === 504 ||
    statusCode === 408 ||
    /timeout|timed.?out|超时|first.?byte|abort/i.test(summary)
  ) {
    return { category: 'timeout', label: '上游超时 / 首字超时' };
  }
  if (
    statusCode >= 500 ||
    /\b50[0234]\b|bad gateway|service unavailable|upstream error/i.test(summary)
  ) {
    return { category: 'upstream_5xx', label: '上游 5xx 故障' };
  }
  if (statusCode >= 400 && statusCode < 500) {
    return { category: 'client_4xx', label: '请求 / 模型参数错误' };
  }
  return { category: 'other', label: '网络 / 其他异常' };
}

export type DiagnosticsLogRawRow = {
  id: string;
  created_at: number;
  channel_id: string | null;
  channel_name: string | null;
  channel_tier: number | null;
  request_model: string;
  stream: number;
  status_code: number;
  outcome: string;
  ttft_ms: number | null;
  duration_ms: number;
  error_summary: string;
};

export function computeDiagnosticsData(
  db: FlashDatabase,
  daysInput = 7,
  slowThresholdMsInput = 5000,
  now = Date.now(),
): DiagnosticsPayload {
  const days = Math.min(30, Math.max(1, Math.round(daysInput || 7)));
  const slowThresholdMs = Math.min(
    60_000,
    Math.max(500, Math.round(slowThresholdMsInput || 5000)),
  );
  const todayStartMs = getBeijingDayStartMs(now);
  const rangeStartMs = todayStartMs - (days - 1) * DAY_MS;

  const totalsRow = db.raw
    .prepare(
      `SELECT
        COUNT(*) AS total_requests,
        COALESCE(SUM(CASE WHEN outcome IN ('error', 'stream_interrupted') THEN 1 ELSE 0 END), 0) AS error_count,
        COALESCE(SUM(CASE WHEN outcome IN ('success', 'failover_success') AND ttft_ms IS NOT NULL AND ttft_ms >= 0 THEN 1 ELSE 0 END), 0) AS success_with_ttft,
        COALESCE(SUM(CASE WHEN outcome IN ('success', 'failover_success') AND ttft_ms IS NOT NULL AND ttft_ms >= ? THEN 1 ELSE 0 END), 0) AS slow_count
       FROM request_logs
       WHERE created_at >= ?`,
    )
    .get(slowThresholdMs, rangeStartMs) as
    | {
        total_requests: number;
        error_count: number;
        success_with_ttft: number;
        slow_count: number;
      }
    | undefined;

  const totalRequests = Number(totalsRow?.total_requests ?? 0);
  const totalSuccessWithTtft = Number(totalsRow?.success_with_ttft ?? 0);
  const hasRelevantRows =
    Number(totalsRow?.error_count ?? 0) > 0 ||
    Number(totalsRow?.slow_count ?? 0) > 0;

  const rows = hasRelevantRows
    ? toPlainArray(
        db.raw
          .prepare(
            `SELECT
              l.id,
              l.created_at,
              l.channel_id,
              c.name AS channel_name,
              c.tier AS channel_tier,
              l.request_model,
              l.stream,
              l.status_code,
              l.outcome,
              l.ttft_ms,
              l.duration_ms,
              l.error_summary
             FROM request_logs l
             LEFT JOIN channels c ON c.id = l.channel_id
             WHERE l.created_at >= ?
               AND (
                 l.outcome IN ('error', 'stream_interrupted')
                 OR l.status_code >= 400
                 OR (l.ttft_ms IS NOT NULL AND l.ttft_ms >= ?)
               )`,
          )
          .all(rangeStartMs, slowThresholdMs) as DiagnosticsLogRawRow[],
      )
    : [];

  return computeDiagnosticsDataFromRows(rows, days, slowThresholdMs, now, {
    totalRequests,
    totalSuccessWithTtft,
  });
}

export function computeDiagnosticsDataFromRows(
  rows: DiagnosticsLogRawRow[],
  days: number,
  slowThresholdMs: number,
  now: number,
  countsOverride?: {
    totalRequests: number;
    totalSuccessWithTtft: number;
  },
): DiagnosticsPayload {
  const todayStartMs = getBeijingDayStartMs(now);
  const rangeStartMs = todayStartMs - (days - 1) * DAY_MS;

  let totalRequests = countsOverride?.totalRequests ?? 0;
  let totalErrors = 0;
  let totalSuccessWithTtft = countsOverride?.totalSuccessWithTtft ?? 0;

  const catMap = new Map<
    ErrorCategoryId,
    {
      category: ErrorCategoryId;
      label: string;
      count: number;
      channelCounts: Map<string, number>;
      sampleError: string;
      lastOccurredAt: number;
    }
  >();
  const statusMap = new Map<number, number>();

  const slowChannelMap = new Map<
    string,
    {
      channelId: string;
      channelName: string;
      tier: number | null;
      slowCount: number;
      maxTtftMs: number;
      ttftSamples: number[];
    }
  >();
  const slowSamples: SlowRequestSample[] = [];

  for (const r of rows) {
    if (!countsOverride) {
      totalRequests += 1;
    }
    const isError =
      r.outcome === 'error' || r.outcome === 'stream_interrupted';
    const isSuccess =
      r.outcome === 'success' || r.outcome === 'failover_success';
    const chId = r.channel_id || '__unrouted__';
    const chName = r.channel_name || (r.channel_id ? r.channel_id : '未路由');
    const createdAt = Number(r.created_at);

    if (isError) {
      totalErrors += 1;
      const status = Number(r.status_code || 0);
      statusMap.set(status, (statusMap.get(status) ?? 0) + 1);
      const { category, label } = classifyErrorCategory(
        r.outcome,
        status,
        r.error_summary || '',
      );
      const agg = catMap.get(category) ?? {
        category,
        label,
        count: 0,
        channelCounts: new Map<string, number>(),
        sampleError: '',
        lastOccurredAt: 0,
      };
      agg.count += 1;
      agg.channelCounts.set(chName, (agg.channelCounts.get(chName) ?? 0) + 1);
      if (createdAt >= agg.lastOccurredAt) {
        agg.lastOccurredAt = createdAt;
        if (r.error_summary) {
          agg.sampleError = r.error_summary.slice(0, 160);
        }
      }
      catMap.set(category, agg);
    }

    if (isSuccess && r.ttft_ms !== null && r.ttft_ms !== undefined) {
      const ttft = Number(r.ttft_ms);
      if (Number.isFinite(ttft) && ttft >= 0) {
        if (!countsOverride) {
          totalSuccessWithTtft += 1;
        }
        if (ttft >= slowThresholdMs) {
          const sAgg = slowChannelMap.get(chId) ?? {
            channelId: chId,
            channelName: chName,
            tier:
              r.channel_tier !== null && r.channel_tier !== undefined
                ? Number(r.channel_tier)
                : null,
            slowCount: 0,
            maxTtftMs: 0,
            ttftSamples: [],
          };
          sAgg.slowCount += 1;
          sAgg.maxTtftMs = Math.max(sAgg.maxTtftMs, Math.round(ttft));
          sAgg.ttftSamples.push(ttft);
          slowChannelMap.set(chId, sAgg);

          slowSamples.push({
            id: r.id,
            createdAt,
            channelName: chName,
            requestModel: r.request_model,
            ttftMs: Math.round(ttft),
            durationMs: Math.round(Number(r.duration_ms || 0)),
            outcome: r.outcome,
            stream: Number(r.stream || 0) === 1,
          });
        }
      }
    }
  }

  const errorCategories: ErrorCategoryRow[] = Array.from(catMap.values())
    .map((c) => ({
      category: c.category,
      label: c.label,
      count: c.count,
      ratio: totalErrors > 0 ? c.count / totalErrors : 0,
      topChannels: Array.from(c.channelCounts.entries())
        .map(([channelName, count]) => ({ channelName, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 3),
      sampleError: c.sampleError,
      lastOccurredAt: c.lastOccurredAt,
    }))
    .sort((a, b) => b.count - a.count);

  const statusCodes = Array.from(statusMap.entries())
    .map(([statusCode, count]) => ({ statusCode, count }))
    .sort((a, b) => b.count - a.count);

  const byChannel: SlowChannelSummary[] = Array.from(slowChannelMap.values())
    .map((c) => ({
      channelId: c.channelId,
      channelName: c.channelName,
      tier: c.tier,
      slowCount: c.slowCount,
      maxTtftMs: c.maxTtftMs,
      p95TtftMs: computeLatencyPercentiles(c.ttftSamples).p95,
    }))
    .sort((a, b) => b.slowCount - a.slowCount || b.maxTtftMs - a.maxTtftMs);

  const topSlow = slowSamples
    .sort((a, b) => b.ttftMs - a.ttftMs || b.createdAt - a.createdAt)
    .slice(0, 10);

  return {
    days,
    rangeStartDate: getBeijingDateKey(rangeStartMs),
    rangeEndDate: getBeijingDateKey(todayStartMs),
    totalRequests,
    totalErrors,
    errorRate: totalRequests > 0 ? totalErrors / totalRequests : 0,
    errorCategories,
    statusCodes,
    slowRequests: {
      thresholdMs: slowThresholdMs,
      totalCount: slowSamples.length,
      ratio:
        totalSuccessWithTtft > 0
          ? slowSamples.length / totalSuccessWithTtft
          : 0,
      byChannel,
      topSlow,
    },
  };
}

// ---------------------------------------------------------------------------
// v0.18 M5: daily cost surge (today vs yesterday, Beijing calendar days)
// ---------------------------------------------------------------------------

/**
 * Ignore "yesterday ¥0 → today tiny amount" noise: a new-spend day only
 * counts as a surge once it clears a minimal absolute amount.
 */
export const DAILY_COST_SURGE_MIN_NEW_COST_CNY = 1;

export interface DailyCostSurge {
  todayDate: string;
  yesterdayDate: string;
  todayCostCny: number;
  yesterdayCostCny: number;
  /** Null when flat/quiet; 'new' when yesterday is 0 and today > 0 (no division). */
  surgePct: number | 'new' | null;
  thresholdPct: number;
  breached: boolean;
}

/**
 * Reuses computeTrendsData().daily: (today−yesterday)/yesterday, no request_logs scan.
 * Cost basis is estimatedPaygCostCny (same M4-calibre口径 as the trends board).
 */
export function computeDailyCostSurge(
  db: FlashDatabase,
  now = Date.now(),
): DailyCostSurge {
  const trends = computeTrendsData(db, 2, now);
  const [yesterday, today] = trends.daily;
  const todayCostCny = Number(today?.estimatedPaygCostCny ?? 0);
  const yesterdayCostCny = Number(yesterday?.estimatedPaygCostCny ?? 0);
  const thresholdPct = Math.max(
    1,
    Number(db.getSystemSettings().alertThresholds.dailyCostSurgePct) || 50,
  );
  let surgePct: DailyCostSurge['surgePct'] = null;
  if (todayCostCny > 0 && yesterdayCostCny <= 0) {
    surgePct = 'new';
  } else if (todayCostCny > 0 && yesterdayCostCny > 0) {
    surgePct = Math.round(((todayCostCny - yesterdayCostCny) / yesterdayCostCny) * 1000) / 10;
  }
  const breached =
    (surgePct === 'new' &&
      todayCostCny >= DAILY_COST_SURGE_MIN_NEW_COST_CNY) ||
    (typeof surgePct === 'number' && surgePct >= thresholdPct);
  return {
    todayDate: today?.date ?? getBeijingDateKey(now),
    yesterdayDate: yesterday?.date ?? getBeijingDateKey(now - DAY_MS),
    todayCostCny: Math.round(todayCostCny * 100) / 100,
    yesterdayCostCny: Math.round(yesterdayCostCny * 100) / 100,
    surgePct,
    thresholdPct,
    breached,
  };
}

/** One-line copy shared by the daily report message and the webhook alert. */
export function formatDailyCostSurgeText(surge: DailyCostSurge): string {
  if (surge.surgePct === 'new') {
    return `日环比: 新增支出 ¥${surge.todayCostCny.toFixed(2)}（昨日 ¥${surge.yesterdayCostCny.toFixed(2)}，记为 new 未做除法）`;
  }
  if (typeof surge.surgePct === 'number') {
    const sign = surge.surgePct >= 0 ? '+' : '';
    return `日环比: ${sign}${surge.surgePct.toFixed(1)}%（今日 ¥${surge.todayCostCny.toFixed(2)} / 昨日 ¥${surge.yesterdayCostCny.toFixed(2)}，阈值 ${surge.thresholdPct}%）`;
  }
  return `日环比: 平稳（今日 ¥${surge.todayCostCny.toFixed(2)} / 昨日 ¥${surge.yesterdayCostCny.toFixed(2)}）`;
}
