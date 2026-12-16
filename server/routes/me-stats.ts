import { Hono } from 'hono';
import { roundMicroCny } from '../core/billing-chain.js';
import { computeCacheHitRate, parseCacheDays } from '../core/cache-stats.js';
import {
  HOUR_MS,
  resolveRepresentativeTimestamp,
} from '../core/hourly-stats.js';
import {
  OFF_PEAK_DISCOUNT_FACTOR,
  computeSampleCost,
  resolvePricingRule,
} from '../core/pricing.js';
import {
  DAY_MS,
  getBeijingDateKey,
  getBeijingDayStartMs,
  isBeijingOffPeak,
} from '../core/time.js';
import type { FlashRepository } from '../db/repositories.js';
import {
  toPlainArray,
  type CreditsSettings,
  type FlashDatabase,
} from '../db/sqlite.js';
import { requireAuth } from './auth.js';

export interface MeDailyUsagePoint {
  date: string;
  requests: number;
  successRequests: number;
  errorRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  spentCny: number;
  spentCredits: number;
  avgTtftMs: number | null;
}

export interface MeHourlyUsagePoint {
  timestamp: number;
  requests: number;
  successRequests: number;
  errorRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  spentCny: number;
  spentCredits: number;
  avgTtftMs: number | null;
}

export interface MeModelUsageItem {
  model: string;
  requests: number;
  successRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
  outputTokens: number;
  totalTokens: number;
  spentCny: number;
  spentCredits: number;
  shareRatio: number;
}

export interface MeKeyUsageItem {
  keyId: string;
  keyName: string;
  keyPrefix: string;
  enabled: boolean;
  requests: number;
  successRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
  totalTokens: number;
  spentCny: number;
  spentCredits: number;
  shareRatio: number;
}

export interface MeUsageSavings {
  cacheSavedCny: number;
  bpeSavedTokens: number;
  bpeSavedCny: number;
  bpeClampedCount: number;
  offPeakSavedCny: number;
}

export interface MeUsageStatsResponse {
  days: 7 | 30;
  credits: CreditsSettings;
  totals: {
    requests: number;
    successRequests: number;
    errorRequests: number;
    successRate: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheHitRate: number;
    outputTokens: number;
    totalTokens: number;
    spentCny: number;
    spentCredits: number;
  };
  daily: MeDailyUsagePoint[];
  hourly24h: MeHourlyUsagePoint[];
  byModel: MeModelUsageItem[];
  byKey: MeKeyUsageItem[];
  savings: MeUsageSavings;
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) || n === 0 ? 0 : n;
}

export function buildBuyerUsageStats(params: {
  db: FlashDatabase;
  ownerUserId: string;
  days: 7 | 30;
  now?: number;
}): MeUsageStatsResponse {
  const now = params.now ?? Date.now();
  const settings = params.db.getSystemSettings();
  const credits = settings.credits;
  const perCny = credits.perCny > 0 ? credits.perCny : 100;

  const todayStartMs = getBeijingDayStartMs(now);
  const startDayMs = todayStartMs - (params.days - 1) * DAY_MS;
  const startDateKey = getBeijingDateKey(startDayMs);

  const orderedDates: string[] = [];
  const dailyMap = new Map<
    string,
    {
      date: string;
      requests: number;
      successRequests: number;
      errorRequests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      spentCny: number;
      ttftSum: number;
      ttftCount: number;
    }
  >();

  for (let i = 0; i < params.days; i += 1) {
    const dayMs = startDayMs + i * DAY_MS;
    const dateKey = getBeijingDateKey(dayMs);
    orderedDates.push(dateKey);
    dailyMap.set(dateKey, {
      date: dateKey,
      requests: 0,
      successRequests: 0,
      errorRequests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      spentCny: 0,
      ttftSum: 0,
      ttftCount: 0,
    });
  }

  // Strictly scoped by k.owner_user_id = ? so shared-wallet teammates never see
  // each other's models or sub-keys, and zero channel/merchant fields are touched.
  const rows = toPlainArray(
    params.db.raw
      .prepare(
        `SELECT
          h.date_key,
          h.api_key_id,
          k.name AS api_key_name,
          k.key_prefix AS api_key_prefix,
          k.enabled AS api_key_enabled,
          h.request_model,
          COALESCE(SUM(h.requests), 0) AS requests,
          COALESCE(SUM(h.success_requests), 0) AS success_requests,
          COALESCE(SUM(h.error_requests), 0) AS error_requests,
          COALESCE(SUM(h.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(h.cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(h.output_tokens), 0) AS output_tokens,
          COALESCE(SUM(h.cost_cny), 0) AS cost_cny,
          COALESCE(SUM(h.ttft_sum_ms), 0) AS ttft_sum_ms,
          COALESCE(SUM(h.ttft_count), 0) AS ttft_count
         FROM hourly_stats h
         INNER JOIN api_keys k ON k.id = h.api_key_id
         WHERE k.owner_user_id = ?
           AND k.org_id IS NULL
           AND h.channel_id NOT LIKE 'byok_%'
           AND h.date_key >= ?
           AND h.hour_start_ms >= ?
         GROUP BY h.date_key, h.api_key_id, h.request_model`,
      )
      .all(
        params.ownerUserId.trim(),
        startDateKey,
        startDayMs,
      ) as Array<{
      date_key: string;
      api_key_id: string;
      api_key_name: string;
      api_key_prefix: string;
      api_key_enabled: number;
      request_model: string;
      requests: number;
      success_requests: number;
      error_requests: number;
      input_tokens: number;
      cache_read_tokens: number;
      output_tokens: number;
      cost_cny: number;
      ttft_sum_ms: number;
      ttft_count: number;
    }>,
  );

  const modelMap = new Map<
    string,
    {
      model: string;
      requests: number;
      successRequests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      spentCny: number;
    }
  >();

  const keyMap = new Map<
    string,
    {
      keyId: string;
      keyName: string;
      keyPrefix: string;
      enabled: boolean;
      requests: number;
      successRequests: number;
      inputTokens: number;
      cacheReadTokens: number;
      totalTokens: number;
      spentCny: number;
    }
  >();

  let totalRequests = 0;
  let totalSuccessRequests = 0;
  let totalErrorRequests = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let totalSpentCny = 0;

  for (const r of rows) {
    const dayEntry = dailyMap.get(String(r.date_key));
    if (!dayEntry) continue;

    const reqs = Math.max(0, Number(r.requests || 0));
    const succReqs = Math.max(0, Number(r.success_requests || 0));
    const errReqs = Math.max(0, Number(r.error_requests || 0));
    const inTok = Math.max(0, Number(r.input_tokens || 0));
    const cacheTok = Math.max(0, Number(r.cache_read_tokens || 0));
    const outTok = Math.max(0, Number(r.output_tokens || 0));
    const cost = Math.max(0, Number(r.cost_cny || 0));
    const ttftSum = Math.max(0, Number(r.ttft_sum_ms || 0));
    const ttftCount = Math.max(0, Number(r.ttft_count || 0));

    dayEntry.requests += reqs;
    dayEntry.successRequests += succReqs;
    dayEntry.errorRequests += errReqs;
    dayEntry.inputTokens += inTok;
    dayEntry.cacheReadTokens += cacheTok;
    dayEntry.outputTokens += outTok;
    dayEntry.spentCny += cost;
    dayEntry.ttftSum += ttftSum;
    dayEntry.ttftCount += ttftCount;

    totalRequests += reqs;
    totalSuccessRequests += succReqs;
    totalErrorRequests += errReqs;
    totalInputTokens += inTok;
    totalCacheReadTokens += cacheTok;
    totalOutputTokens += outTok;
    totalSpentCny += cost;

    const modelName = String(r.request_model || '').trim() || 'unknown';
    const existingModel = modelMap.get(modelName);
    if (existingModel) {
      existingModel.requests += reqs;
      existingModel.successRequests += succReqs;
      existingModel.inputTokens += inTok;
      existingModel.cacheReadTokens += cacheTok;
      existingModel.outputTokens += outTok;
      existingModel.spentCny += cost;
    } else {
      modelMap.set(modelName, {
        model: modelName,
        requests: reqs,
        successRequests: succReqs,
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        outputTokens: outTok,
        spentCny: cost,
      });
    }

    const keyId = String(r.api_key_id);
    const existingKey = keyMap.get(keyId);
    if (existingKey) {
      existingKey.requests += reqs;
      existingKey.successRequests += succReqs;
      existingKey.inputTokens += inTok;
      existingKey.cacheReadTokens += cacheTok;
      existingKey.totalTokens += inTok + outTok;
      existingKey.spentCny += cost;
    } else {
      keyMap.set(keyId, {
        keyId,
        keyName: String(r.api_key_name || keyId),
        keyPrefix: String(r.api_key_prefix || ''),
        enabled: Number(r.api_key_enabled) === 1,
        requests: reqs,
        successRequests: succReqs,
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        totalTokens: inTok + outTok,
        spentCny: cost,
      });
    }
  }

  const roundedTotalSpentCny = normalizeZero(roundMicroCny(totalSpentCny));
  const roundedTotalSpentCredits = normalizeZero(
    roundMicroCny(roundedTotalSpentCny * perCny),
  );

  const daily: MeDailyUsagePoint[] = orderedDates.map((dateKey) => {
    const d = dailyMap.get(dateKey)!;
    const spentCny = normalizeZero(roundMicroCny(d.spentCny));
    return {
      date: d.date,
      requests: d.requests,
      successRequests: d.successRequests,
      errorRequests: d.errorRequests,
      inputTokens: d.inputTokens,
      cacheReadTokens: d.cacheReadTokens,
      outputTokens: d.outputTokens,
      totalTokens: d.inputTokens + d.outputTokens,
      spentCny,
      spentCredits: normalizeZero(roundMicroCny(spentCny * perCny)),
      avgTtftMs: d.ttftCount > 0 ? Math.round(d.ttftSum / d.ttftCount) : null,
    };
  });

  // 24h hourly buckets strictly scoped to owner_user_id (zero channel/merchant internals)
  const currentHourMs = Math.floor(now / HOUR_MS) * HOUR_MS;
  const startHourMs = currentHourMs - 23 * HOUR_MS;
  const hourlyMap = new Map<
    number,
    {
      requests: number;
      successRequests: number;
      errorRequests: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      spentCny: number;
      ttftSum: number;
      ttftCount: number;
    }
  >();
  const orderedHours: number[] = [];
  for (let i = 0; i < 24; i += 1) {
    const hMs = startHourMs + i * HOUR_MS;
    orderedHours.push(hMs);
    hourlyMap.set(hMs, {
      requests: 0,
      successRequests: 0,
      errorRequests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      spentCny: 0,
      ttftSum: 0,
      ttftCount: 0,
    });
  }

  const hourlyRows = toPlainArray(
    params.db.raw
      .prepare(
        `SELECT
          h.hour_start_ms,
          COALESCE(SUM(h.requests), 0) AS requests,
          COALESCE(SUM(h.success_requests), 0) AS success_requests,
          COALESCE(SUM(h.error_requests), 0) AS error_requests,
          COALESCE(SUM(h.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(h.cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(h.output_tokens), 0) AS output_tokens,
          COALESCE(SUM(h.cost_cny), 0) AS cost_cny,
          COALESCE(SUM(h.ttft_sum_ms), 0) AS ttft_sum_ms,
          COALESCE(SUM(h.ttft_count), 0) AS ttft_count
         FROM hourly_stats h
         INNER JOIN api_keys k ON k.id = h.api_key_id
         WHERE k.owner_user_id = ?
           AND k.org_id IS NULL
           AND h.channel_id NOT LIKE 'byok_%'
           AND h.hour_start_ms >= ?
         GROUP BY h.hour_start_ms`,
      )
      .all(params.ownerUserId.trim(), startHourMs) as Array<{
      hour_start_ms: number;
      requests: number;
      success_requests: number;
      error_requests: number;
      input_tokens: number;
      cache_read_tokens: number;
      output_tokens: number;
      cost_cny: number;
      ttft_sum_ms: number;
      ttft_count: number;
    }>,
  );

  for (const hr of hourlyRows) {
    const entry = hourlyMap.get(Number(hr.hour_start_ms));
    if (!entry) continue;
    entry.requests += Math.max(0, Number(hr.requests || 0));
    entry.successRequests += Math.max(0, Number(hr.success_requests || 0));
    entry.errorRequests += Math.max(0, Number(hr.error_requests || 0));
    entry.inputTokens += Math.max(0, Number(hr.input_tokens || 0));
    entry.cacheReadTokens += Math.max(0, Number(hr.cache_read_tokens || 0));
    entry.outputTokens += Math.max(0, Number(hr.output_tokens || 0));
    entry.spentCny += Math.max(0, Number(hr.cost_cny || 0));
    entry.ttftSum += Math.max(0, Number(hr.ttft_sum_ms || 0));
    entry.ttftCount += Math.max(0, Number(hr.ttft_count || 0));
  }

  const hourly24h: MeHourlyUsagePoint[] = orderedHours.map((hMs) => {
    const h = hourlyMap.get(hMs)!;
    const spentCny = normalizeZero(roundMicroCny(h.spentCny));
    return {
      timestamp: hMs,
      requests: h.requests,
      successRequests: h.successRequests,
      errorRequests: h.errorRequests,
      inputTokens: h.inputTokens,
      cacheReadTokens: h.cacheReadTokens,
      outputTokens: h.outputTokens,
      totalTokens: h.inputTokens + h.outputTokens,
      spentCny,
      spentCredits: normalizeZero(roundMicroCny(spentCny * perCny)),
      avgTtftMs: h.ttftCount > 0 ? Math.round(h.ttftSum / h.ttftCount) : null,
    };
  });

  // M5: no top-N truncation — byModel spentCny must sum to totals.spentCny
  // (callers slice for display). SQL already groups by date_key + request_model.
  const byModel: MeModelUsageItem[] = Array.from(modelMap.values())
    .sort((a, b) => b.spentCny - a.spentCny || b.requests - a.requests)
    .map((m) => {
      const spentCny = normalizeZero(roundMicroCny(m.spentCny));
      const shareRatio =
        roundedTotalSpentCny > 0
          ? Math.min(1, Math.round((spentCny / roundedTotalSpentCny) * 10_000) / 10_000)
          : totalRequests > 0
            ? Math.min(1, Math.round((m.requests / totalRequests) * 10_000) / 10_000)
            : 0;
      return {
        model: m.model,
        requests: m.requests,
        successRequests: m.successRequests,
        inputTokens: m.inputTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheHitRate: computeCacheHitRate(
          m.cacheReadTokens,
          m.inputTokens,
        ),
        outputTokens: m.outputTokens,
        totalTokens: m.inputTokens + m.outputTokens,
        spentCny,
        spentCredits: normalizeZero(roundMicroCny(spentCny * perCny)),
        shareRatio,
      };
    });

  const byKey: MeKeyUsageItem[] = Array.from(keyMap.values())
    .sort((a, b) => b.spentCny - a.spentCny || b.requests - a.requests)
    .slice(0, 12)
    .map((k) => {
      const spentCny = normalizeZero(roundMicroCny(k.spentCny));
      const shareRatio =
        roundedTotalSpentCny > 0
          ? Math.min(1, Math.round((spentCny / roundedTotalSpentCny) * 10_000) / 10_000)
          : totalRequests > 0
            ? Math.min(1, Math.round((k.requests / totalRequests) * 10_000) / 10_000)
            : 0;
      return {
        keyId: k.keyId,
        keyName: k.keyName,
        keyPrefix: k.keyPrefix,
        enabled: k.enabled,
        requests: k.requests,
        successRequests: k.successRequests,
        inputTokens: k.inputTokens,
        cacheReadTokens: k.cacheReadTokens,
        cacheHitRate: computeCacheHitRate(
          k.cacheReadTokens,
          k.inputTokens,
        ),
        totalTokens: k.totalTokens,
        spentCny,
        spentCredits: normalizeZero(roundMicroCny(spentCny * perCny)),
        shareRatio,
      };
    });

  // Strictly scoped by k.owner_user_id = ? for transparent savings & BPE anti-inflation stats.
  let cacheSavedCnyRaw = 0;
  let offPeakSavedCnyRaw = 0;
  const savingsRows = toPlainArray(
    params.db.raw
      .prepare(
        `SELECT
          h.hour_start_ms,
          h.is_off_peak,
          h.request_model,
          h.upstream_model,
          k.price_multiplier,
          COALESCE(SUM(h.billable_input_tokens), 0) AS billable_input_tokens,
          COALESCE(SUM(h.billable_cache_read_tokens), 0) AS billable_cache_read_tokens,
          COALESCE(SUM(h.billable_cache_write_tokens), 0) AS billable_cache_write_tokens,
          COALESCE(SUM(h.billable_output_tokens), 0) AS billable_output_tokens,
          COALESCE(SUM(h.billable_request_units), 0) AS billable_request_units
         FROM hourly_stats h
         INNER JOIN api_keys k ON k.id = h.api_key_id
         WHERE k.owner_user_id = ?
           AND k.org_id IS NULL
           AND h.channel_id NOT LIKE 'byok_%'
           AND h.date_key >= ?
           AND h.hour_start_ms >= ?
           AND h.billable_requests > 0
         GROUP BY h.hour_start_ms, h.is_off_peak, h.request_model, h.upstream_model, k.price_multiplier`,
      )
      .all(
        params.ownerUserId.trim(),
        startDateKey,
        startDayMs,
      ) as Array<{
      hour_start_ms: number;
      is_off_peak: number;
      request_model: string;
      upstream_model: string;
      price_multiplier: number;
      billable_input_tokens: number;
      billable_cache_read_tokens: number;
      billable_cache_write_tokens: number;
      billable_output_tokens: number;
      billable_request_units: number;
    }>,
  );

  for (const sr of savingsRows) {
    const sample = computeSampleCost(
      {
        createdAt: resolveRepresentativeTimestamp(
          Number(sr.hour_start_ms),
          Number(sr.is_off_peak) === 1,
        ),
        inputTokens: Math.max(0, Number(sr.billable_input_tokens || 0)),
        cacheReadTokens: Math.max(0, Number(sr.billable_cache_read_tokens || 0)),
        cacheWriteTokens: Math.max(
          0,
          Number(sr.billable_cache_write_tokens || 0),
        ),
        outputTokens: Math.max(0, Number(sr.billable_output_tokens || 0)),
        requestUnits: Math.max(0, Number(sr.billable_request_units || 0)),
        tier: null,
        requestModel: String(sr.request_model || ''),
        upstreamModel: String(sr.upstream_model || ''),
      },
      settings.modelPricing,
    );
    const keyMult =
      typeof sr.price_multiplier === 'number' &&
      Number.isFinite(sr.price_multiplier) &&
      sr.price_multiplier > 0
        ? sr.price_multiplier
        : 1;
    cacheSavedCnyRaw += sample.cacheSavedCny * keyMult;
    offPeakSavedCnyRaw += sample.offPeakSavedCny * keyMult;
  }

  let bpeSavedTokens = 0;
  let bpeSavedCnyRaw = 0;
  let bpeClampedCount = 0;
  const bpeRows = toPlainArray(
    params.db.raw
      .prepare(
        `SELECT
          l.created_at,
          l.request_model,
          l.upstream_model,
          l.input_tokens,
          l.output_tokens,
          l.platform_input_tokens,
          l.platform_output_tokens,
          l.usage_audit_status,
          k.price_multiplier
         FROM request_logs l
         INNER JOIN api_keys k ON k.id = l.api_key_id
         WHERE k.owner_user_id = ?
           AND k.org_id IS NULL
           AND l.org_id IS NULL
           AND l.byok_channel_id IS NULL
           AND l.created_at >= ?
           AND l.usage_audit_status IN ('clamped_drift', 'inflation_flagged')`,
      )
      .all(params.ownerUserId.trim(), startDayMs) as Array<{
      created_at: number;
      request_model: string;
      upstream_model: string;
      input_tokens: number;
      output_tokens: number;
      platform_input_tokens: number;
      platform_output_tokens: number;
      usage_audit_status: string;
      price_multiplier: number;
    }>,
  );

  const driftPct =
    Math.max(1, Number(settings.verification.inflationDriftThresholdPct || 12)) /
    100;
  const fraudPct =
    Math.max(1, Number(settings.verification.inflationFraudThresholdPct || 30)) /
    100;
  const fraudMinDelta = Math.max(
    1,
    Math.round(Number(settings.verification.inflationFraudMinDeltaTokens || 100)),
  );

  for (const br of bpeRows) {
    bpeClampedCount += 1;
    const settledIn = Math.max(0, Number(br.input_tokens || 0));
    const settledOut = Math.max(0, Number(br.output_tokens || 0));
    const platIn = Math.max(0, Number(br.platform_input_tokens || 0));
    const platOut = Math.max(0, Number(br.platform_output_tokens || 0));

    // `input_tokens` / `output_tokens` record post-audit settled tokens rather than
    // pre-clamp raw upstream totals. When a side has `settled > plat` (e.g. hidden
    // reasoning models such as o1/o3/o4/gpt-5 where legitimate reasoning tokens make
    // `settledOut > platOut`), that side was not clamped down to platform measurement
    // and must not be counted as BPE savings.
    const inEligible = !(platIn > 0 && settledIn > platIn);
    const outEligible = !(platOut > 0 && settledOut > platOut);
    const baseIn = inEligible ? (settledIn > 0 ? settledIn : platIn) : 0;
    const baseOut = outEligible ? (settledOut > 0 ? settledOut : platOut) : 0;
    const baseTotal = baseIn + baseOut;

    let savedIn = 0;
    let savedOut = 0;
    if (baseTotal > 0) {
      const isFraud = br.usage_audit_status === 'inflation_flagged';
      const minSaved = isFraud
        ? Math.max(fraudMinDelta, Math.round(baseTotal * fraudPct))
        : Math.max(25, Math.round(baseTotal * driftPct));
      savedIn = Math.round((minSaved * baseIn) / baseTotal);
      savedOut = Math.max(0, minSaved - savedIn);
    }

    const rowSavedTokens = savedIn + savedOut;
    bpeSavedTokens += rowSavedTokens;
    if (rowSavedTokens > 0) {
      const rule = resolvePricingRule(
        String(br.request_model || ''),
        String(br.upstream_model || ''),
        settings.modelPricing,
      );
      const rawSavedBase =
        (savedIn * rule.inputPerM + savedOut * rule.outputPerM) / 1_000_000;
      const offPeakAdjusted =
        isBeijingOffPeak(Number(br.created_at)) && rule.offPeakDiscount
          ? rawSavedBase * OFF_PEAK_DISCOUNT_FACTOR
          : rawSavedBase;
      const keyMult =
        typeof br.price_multiplier === 'number' &&
        Number.isFinite(br.price_multiplier) &&
        br.price_multiplier > 0
          ? br.price_multiplier
          : 1;
      bpeSavedCnyRaw += offPeakAdjusted * keyMult;
    }
  }

  return {
    days: params.days,
    credits,
    totals: {
      requests: totalRequests,
      successRequests: totalSuccessRequests,
      errorRequests: totalErrorRequests,
      successRate:
        totalRequests > 0
          ? Math.round((totalSuccessRequests / totalRequests) * 10_000) / 10_000
          : 1,
      inputTokens: totalInputTokens,
      cacheReadTokens: totalCacheReadTokens,
      cacheHitRate: computeCacheHitRate(
        totalCacheReadTokens,
        totalInputTokens,
      ),
      outputTokens: totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      spentCny: roundedTotalSpentCny,
      spentCredits: roundedTotalSpentCredits,
    },
    daily,
    hourly24h,
    byModel,
    byKey,
    savings: {
      cacheSavedCny: normalizeZero(roundMicroCny(cacheSavedCnyRaw)),
      bpeSavedTokens: Math.max(0, Math.round(bpeSavedTokens)),
      bpeSavedCny: normalizeZero(roundMicroCny(bpeSavedCnyRaw)),
      bpeClampedCount,
      offPeakSavedCny: normalizeZero(roundMicroCny(offPeakSavedCnyRaw)),
    },
  };
}

export function createMeStatsRoutes(deps: {
  db: FlashDatabase;
  repo: FlashRepository;
}): Hono {
  const router = new Hono();
  router.use('*', requireAuth());

  router.get('/', (c) => {
    const user = c.get('user')!;
    const days = parseCacheDays(c.req.query('days'));
    if (!days) {
      return c.json(
        {
          error: 'invalid_request',
          message: 'days 参数仅支持 7 或 30',
        },
        400,
      );
    }

    return c.json(
      buildBuyerUsageStats({
        db: deps.db,
        ownerUserId: user.id,
        days,
      }),
    );
  });

  return router;
}
