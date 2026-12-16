import {
  DEFAULT_SALE_CREDITS_PER_CNY,
  DEFAULT_UPSTREAM_USD_TO_CNY_RATE,
  cnyMicroToCreditsMicroWithTail,
  creditsMicroToCredits,
  creditsPerCnyToMicro,
  creditsToCreditsMicro,
  type CreditRoundingMode,
} from '../credits/units.js';
import { wildcardMatch } from '../pricing.js';
import { upstreamRequest } from '../upstream-fetch.js';
import type {
  ChannelBillingSource,
  ChannelCostBillingConfig,
  ChannelCostCapabilityDetectionResult,
  ChannelCostState,
  ChannelIndependentPriceEntry,
  ChannelModelPriceEntry,
  NormalizedChannelCostConfig,
} from './types.js';

export const COST_SOURCE_PRIORITY: readonly ChannelBillingSource[] = [
  'response_actual',
  'async_generation_lookup',
  'synced_price_table',
  'manual_base_multiplier',
  'independent_price',
];

export function multiplierFromTargetMargin(targetGrossMarginPct: number): number {
  if (
    typeof targetGrossMarginPct !== 'number' ||
    !Number.isFinite(targetGrossMarginPct)
  ) {
    return 1;
  }
  const clamped = Math.max(0, Math.min(99, targetGrossMarginPct));
  const raw = 1 / (1 - clamped / 100);
  return Math.round(raw * 10_000) / 10_000;
}

export function targetMarginFromMultiplier(multiplier: number): number {
  if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier <= 0) {
    return 0;
  }
  const margin = ((multiplier - 1) / multiplier) * 100;
  return Math.round(margin * 100) / 100;
}

export function normalizeChannelCostConfig(
  raw?: ChannelCostBillingConfig | null,
  defaultUsdToCnyRate = DEFAULT_UPSTREAM_USD_TO_CNY_RATE,
): NormalizedChannelCostConfig {
  const cfg = raw ?? {};
  const purchaseUnitName =
    typeof cfg.purchaseUnitName === 'string' && cfg.purchaseUnitName.trim()
      ? cfg.purchaseUnitName.trim().toUpperCase()
      : 'USD';

  const purchaseCnyAmount =
    typeof cfg.purchaseCnyAmount === 'number' &&
    Number.isFinite(cfg.purchaseCnyAmount) &&
    cfg.purchaseCnyAmount > 0
      ? cfg.purchaseCnyAmount
      : null;
  const purchaseUpstreamUnits =
    typeof cfg.purchaseUpstreamUnits === 'number' &&
    Number.isFinite(cfg.purchaseUpstreamUnits) &&
    cfg.purchaseUpstreamUnits > 0
      ? cfg.purchaseUpstreamUnits
      : null;

  let purchaseFxCnyPerUnit: number;
  if (purchaseCnyAmount !== null && purchaseUpstreamUnits !== null) {
    purchaseFxCnyPerUnit = purchaseCnyAmount / purchaseUpstreamUnits;
  } else if (
    typeof cfg.purchaseFxCnyPerUnit === 'number' &&
    Number.isFinite(cfg.purchaseFxCnyPerUnit) &&
    cfg.purchaseFxCnyPerUnit > 0
  ) {
    purchaseFxCnyPerUnit = cfg.purchaseFxCnyPerUnit;
  } else if (purchaseUnitName === 'CNY') {
    purchaseFxCnyPerUnit = 1;
  } else {
    purchaseFxCnyPerUnit =
      Number.isFinite(defaultUsdToCnyRate) && defaultUsdToCnyRate > 0
        ? defaultUsdToCnyRate
        : DEFAULT_UPSTREAM_USD_TO_CNY_RATE;
  }

  const targetGrossMarginPct =
    typeof cfg.targetGrossMarginPct === 'number' &&
    Number.isFinite(cfg.targetGrossMarginPct) &&
    cfg.targetGrossMarginPct >= 0 &&
    cfg.targetGrossMarginPct < 100
      ? cfg.targetGrossMarginPct
      : null;

  let saleMultiplier =
    typeof cfg.saleMultiplier === 'number' &&
    Number.isFinite(cfg.saleMultiplier) &&
    cfg.saleMultiplier > 0
      ? cfg.saleMultiplier
      : targetGrossMarginPct !== null
        ? multiplierFromTargetMargin(targetGrossMarginPct)
        : 1;

  if (cfg.independentPricing) {
    // Independent pricing channels NEVER stack saleMultiplier again.
    saleMultiplier = 1;
  }

  const detectedCapabilities = Array.isArray(cfg.detectedCapabilities)
    ? Array.from(new Set(cfg.detectedCapabilities))
    : [];

  return {
    preferredSource: cfg.preferredSource ?? null,
    manualOverride: Boolean(cfg.manualOverride),
    detectedCapabilities,
    detectedAt:
      typeof cfg.detectedAt === 'number' && Number.isFinite(cfg.detectedAt)
        ? Math.floor(cfg.detectedAt)
        : null,
    purchaseCnyAmount,
    purchaseUpstreamUnits,
    purchaseUnitName,
    purchaseFxCnyPerUnit,
    saleMultiplier,
    targetGrossMarginPct,
    independentPricing: Boolean(cfg.independentPricing),
    independentPrices: Array.isArray(cfg.independentPrices)
      ? cfg.independentPrices
      : [],
    syncedPriceTable: Array.isArray(cfg.syncedPriceTable)
      ? cfg.syncedPriceTable
      : [],
    manualBasePrices: Array.isArray(cfg.manualBasePrices)
      ? cfg.manualBasePrices
      : [],
    asyncLookupPath:
      typeof cfg.asyncLookupPath === 'string' ? cfg.asyncLookupPath.trim() : '',
    priceVersion:
      typeof cfg.priceVersion === 'number' &&
      Number.isInteger(cfg.priceVersion) &&
      cfg.priceVersion >= 1
        ? cfg.priceVersion
        : 1,
    fixedMonthlyCostCny:
      typeof cfg.fixedMonthlyCostCny === 'number' &&
      Number.isFinite(cfg.fixedMonthlyCostCny) &&
      cfg.fixedMonthlyCostCny >= 0
        ? cfg.fixedMonthlyCostCny
        : null,
    anomalyWarnPct:
      typeof cfg.anomalyWarnPct === 'number' && cfg.anomalyWarnPct > 0
        ? cfg.anomalyWarnPct
        : 30,
    anomalyThrottlePct:
      typeof cfg.anomalyThrottlePct === 'number' && cfg.anomalyThrottlePct > 0
        ? cfg.anomalyThrottlePct
        : 60,
    anomalyPausePct:
      typeof cfg.anomalyPausePct === 'number' && cfg.anomalyPausePct > 0
        ? cfg.anomalyPausePct
        : 100,
  };
}

export function resolveChannelEffectiveBillingSource(
  config: NormalizedChannelCostConfig,
  opts?: { sourceType?: string; hasResponseCost?: boolean; hasUpstreamRequestId?: boolean },
): { source: ChannelBillingSource; canAutoSell: boolean } {
  if (config.manualOverride && config.preferredSource) {
    return {
      source: config.preferredSource,
      canAutoSell: config.preferredSource !== 'unpriced',
    };
  }
  if (config.independentPricing && config.independentPrices.length > 0) {
    return { source: 'independent_price', canAutoSell: true };
  }
  if (
    config.preferredSource &&
    config.preferredSource !== 'unpriced'
  ) {
    return { source: config.preferredSource, canAutoSell: true };
  }

  const avail = new Set<ChannelBillingSource>(config.detectedCapabilities);
  if (opts?.hasResponseCost) avail.add('response_actual');
  if (opts?.hasUpstreamRequestId && config.asyncLookupPath) {
    avail.add('async_generation_lookup');
  }
  if (config.syncedPriceTable.length > 0) avail.add('synced_price_table');
  if (config.manualBasePrices.length > 0) avail.add('manual_base_multiplier');
  if (config.independentPrices.length > 0) avail.add('independent_price');

  for (const candidate of COST_SOURCE_PRIORITY) {
    if (avail.has(candidate)) {
      return { source: candidate, canAutoSell: true };
    }
  }

  if (
    opts?.sourceType === 'self_hosted' ||
    opts?.sourceType === 'subscription_relay'
  ) {
    if (config.fixedMonthlyCostCny !== null) {
      return { source: 'fixed_cost', canAutoSell: true };
    }
  }

  // No reliable pricing source -> explicitly unpriced, block auto-sell!
  return { source: 'unpriced', canAutoSell: false };
}

export interface ExtractedUpstreamCostSignal {
  upstreamRequestId: string | null;
  hasExplicitCost: boolean;
  upstreamRawCost: number | null;
  upstreamUnit: string | null;
}

function readHeaderCI(
  headers: Headers | Record<string, string | undefined> | null | undefined,
  names: string[],
): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === 'function') {
    const h = headers as Headers;
    for (const n of names) {
      const v = h.get(n);
      if (v && v.trim()) return v.trim();
    }
    return null;
  }
  const rec = headers as Record<string, string | undefined>;
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'string' && v.trim()) {
      lowerMap.set(k.toLowerCase(), v.trim());
    }
  }
  for (const n of names) {
    const v = lowerMap.get(n.toLowerCase());
    if (v) return v;
  }
  return null;
}

function parseFiniteNonNeg(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

/**
 * Extracts direct per-request cost & upstream request/generation ID from
 * OpenRouter, New-API/One-API, or standard OpenAI/Anthropic payloads & headers.
 */
export function extractUpstreamCostFromResponse(params: {
  responseHeaders?: Headers | Record<string, string | undefined> | null;
  responseBody?: Record<string, unknown> | null;
  defaultUnit?: string;
}): ExtractedUpstreamCostSignal {
  const { responseHeaders, responseBody, defaultUnit = 'USD' } = params;
  const usage =
    responseBody?.usage &&
    typeof responseBody.usage === 'object' &&
    !Array.isArray(responseBody.usage)
      ? (responseBody.usage as Record<string, unknown>)
      : null;

  const headerReqId = readHeaderCI(responseHeaders, [
    'x-openrouter-generation-id',
    'x-oneapi-request-id',
    'x-newapi-request-id',
    'x-request-id',
    'request-id',
  ]);
  const bodyId =
    typeof responseBody?.id === 'string' && responseBody.id.trim()
      ? responseBody.id.trim()
      : null;
  const upstreamRequestId = headerReqId || bodyId;

  // 1. Direct cost in response body (OpenRouter `usage.cost`, New-API `usage.cost_quota` / `usage.quota`, custom `usage.total_cost_usd` / `usage.total_cost_cny`)
  const orCost = parseFiniteNonNeg(usage?.cost);
  if (orCost !== null) {
    return {
      upstreamRequestId,
      hasExplicitCost: true,
      upstreamRawCost: orCost,
      upstreamUnit:
        typeof usage?.cost_unit === 'string' && usage.cost_unit.trim()
          ? usage.cost_unit.trim().toUpperCase()
          : defaultUnit,
    };
  }
  const quotaCost = parseFiniteNonNeg(usage?.cost_quota ?? usage?.quota);
  if (quotaCost !== null) {
    return {
      upstreamRequestId,
      hasExplicitCost: true,
      upstreamRawCost: quotaCost,
      upstreamUnit: 'QUOTA_UNIT',
    };
  }
  const usdCost = parseFiniteNonNeg(usage?.total_cost_usd);
  if (usdCost !== null) {
    return {
      upstreamRequestId,
      hasExplicitCost: true,
      upstreamRawCost: usdCost,
      upstreamUnit: 'USD',
    };
  }
  const cnyCost = parseFiniteNonNeg(usage?.total_cost_cny);
  if (cnyCost !== null) {
    return {
      upstreamRequestId,
      hasExplicitCost: true,
      upstreamRawCost: cnyCost,
      upstreamUnit: 'CNY',
    };
  }

  // 2. Direct cost in response headers
  const headerOrCost = parseFiniteNonNeg(
    readHeaderCI(responseHeaders, ['x-openrouter-cost', 'x-upstream-cost-usd']),
  );
  if (headerOrCost !== null) {
    return {
      upstreamRequestId,
      hasExplicitCost: true,
      upstreamRawCost: headerOrCost,
      upstreamUnit: 'USD',
    };
  }
  const headerQuota = parseFiniteNonNeg(
    readHeaderCI(responseHeaders, [
      'x-newapi-quota-used',
      'x-oneapi-cost',
      'x-upstream-quota-used',
    ]),
  );
  if (headerQuota !== null) {
    return {
      upstreamRequestId,
      hasExplicitCost: true,
      upstreamRawCost: headerQuota,
      upstreamUnit: 'QUOTA_UNIT',
    };
  }

  return {
    upstreamRequestId,
    hasExplicitCost: false,
    upstreamRawCost: null,
    upstreamUnit: null,
  };
}

export interface ShadowCostCalculationInput {
  config: NormalizedChannelCostConfig;
  sourceType?: string;
  requestModel: string;
  upstreamModel: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  signal: ExtractedUpstreamCostSignal;
  saleCreditsPerCny?: number;
  roundingMode?: CreditRoundingMode;
  streamInterruptedWithoutUsage?: boolean;
}

export interface ShadowCostCalculationResult {
  billingSource: ChannelBillingSource;
  costState: ChannelCostState;
  canAutoSell: boolean;
  upstreamUnit: string;
  upstreamRawCost: number | null;
  purchaseFxCnyPerUnit: number;
  standardizedCostMicroCny: number | null;
  saleMultiplier: number;
  saleCreditsPerCny: number;
  shadowSaleCreditsMicro: number | null;
  shadowSaleCredits: number | null;
}

function matchPriceEntry<T extends { pattern: string }>(
  entries: readonly T[],
  upstreamModel: string,
  requestModel: string,
): T | null {
  for (const e of entries) {
    if (!e || typeof e.pattern !== 'string' || !e.pattern.trim()) continue;
    if (
      wildcardMatch(e.pattern, upstreamModel) ||
      wildcardMatch(e.pattern, requestModel)
    ) {
      return e;
    }
  }
  return null;
}

function computeTokenPriceRaw(
  entry: ChannelModelPriceEntry,
  inputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  outputTokens: number,
): number {
  const safeIn = Math.max(0, Math.trunc(inputTokens));
  const safeCacheRead = Math.min(safeIn, Math.max(0, Math.trunc(cacheReadTokens)));
  const safeCacheWrite = Math.min(
    safeIn - safeCacheRead,
    Math.max(0, Math.trunc(cacheWriteTokens)),
  );
  const uncachedIn = Math.max(0, safeIn - safeCacheRead - safeCacheWrite);
  const safeOut = Math.max(0, Math.trunc(outputTokens));
  const cacheWriteRate = entry.cacheWritePerM ?? entry.inputPerM;

  return (
    (uncachedIn * entry.inputPerM +
      safeCacheRead * entry.cacheReadPerM +
      safeCacheWrite * cacheWriteRate +
      safeOut * entry.outputPerM) /
      1_000_000 +
    (entry.perRequest ?? 0)
  );
}

/**
 * Pure shadow-billing calculator: computes standardized purchase cost in
 * integer micro-CNY and shadow selling price in fixed-precision integer
 * credit-micros using the locked independent `saleCreditsPerCny`.
 */
export function computeShadowChannelCost(
  input: ShadowCostCalculationInput,
): ShadowCostCalculationResult {
  const { config, signal } = input;
  const saleCreditsPerCny =
    typeof input.saleCreditsPerCny === 'number' &&
    Number.isFinite(input.saleCreditsPerCny) &&
    input.saleCreditsPerCny > 0
      ? input.saleCreditsPerCny
      : DEFAULT_SALE_CREDITS_PER_CNY;
  const roundingMode = input.roundingMode ?? 'half_up';

  const resolved = resolveChannelEffectiveBillingSource(config, {
    sourceType: input.sourceType,
    hasResponseCost: signal.hasExplicitCost,
    hasUpstreamRequestId: Boolean(signal.upstreamRequestId),
  });

  // Independent pricing: selling price is configured directly in credits; NEVER stacks saleMultiplier!
  if (resolved.source === 'independent_price') {
    const entry = matchPriceEntry(
      config.independentPrices,
      input.upstreamModel,
      input.requestModel,
    );
    if (!entry) {
      return {
        billingSource: 'unpriced',
        costState: 'unpriced',
        canAutoSell: false,
        upstreamUnit: config.purchaseUnitName,
        upstreamRawCost: null,
        purchaseFxCnyPerUnit: config.purchaseFxCnyPerUnit,
        standardizedCostMicroCny: null,
        saleMultiplier: 1,
        saleCreditsPerCny,
        shadowSaleCreditsMicro: null,
        shadowSaleCredits: null,
      };
    }
    const safeIn = Math.max(0, Math.trunc(input.inputTokens));
    const safeCacheRead = Math.min(
      safeIn,
      Math.max(0, Math.trunc(input.cacheReadTokens)),
    );
    const safeCacheWrite = Math.min(
      safeIn - safeCacheRead,
      Math.max(0, Math.trunc(input.cacheWriteTokens)),
    );
    const uncachedIn = Math.max(0, safeIn - safeCacheRead - safeCacheWrite);
    const safeOut = Math.max(0, Math.trunc(input.outputTokens));
    const cacheWriteCredits = entry.cacheWriteCreditsPerM ?? entry.inputCreditsPerM;
    const totalCredits =
      (uncachedIn * entry.inputCreditsPerM +
        safeCacheRead * entry.cacheReadCreditsPerM +
        safeCacheWrite * cacheWriteCredits +
        safeOut * entry.outputCreditsPerM) /
        1_000_000 +
      (entry.perRequestCredits ?? 0);
    const shadowCreditsMicro = creditsToCreditsMicro(totalCredits);
    const rawPurchaseCost = signal.hasExplicitCost ? signal.upstreamRawCost : null;
    const standardizedMicro =
      rawPurchaseCost !== null
        ? Math.round(rawPurchaseCost * config.purchaseFxCnyPerUnit * 1_000_000)
        : null;
    return {
      billingSource: 'independent_price',
      costState: shadowCreditsMicro === 0 ? 'confirmed_zero' : 'confirmed',
      canAutoSell: true,
      upstreamUnit: signal.upstreamUnit ?? config.purchaseUnitName,
      upstreamRawCost: rawPurchaseCost,
      purchaseFxCnyPerUnit: config.purchaseFxCnyPerUnit,
      standardizedCostMicroCny: standardizedMicro,
      saleMultiplier: 1, // Strictly 1: independent pricing never stacks multiplier!
      saleCreditsPerCny,
      shadowSaleCreditsMicro: shadowCreditsMicro,
      shadowSaleCredits: creditsMicroToCredits(shadowCreditsMicro),
    };
  }

  // Helper to convert raw upstream cost -> standardized micro-CNY -> shadow sale credits
  const finalizeFromRawCost = (
    source: ChannelBillingSource,
    rawCost: number,
    unit: string,
  ): ShadowCostCalculationResult => {
    const fx = unit === 'CNY' ? 1 : config.purchaseFxCnyPerUnit;
    const standardizedCostMicroCny = Math.max(
      0,
      Math.round(rawCost * fx * 1_000_000),
    );
    const markedUpMicroCny = Math.max(
      0,
      Math.round(standardizedCostMicroCny * config.saleMultiplier),
    );
    const saleConv = cnyMicroToCreditsMicroWithTail(
      markedUpMicroCny,
      creditsPerCnyToMicro(saleCreditsPerCny),
      roundingMode,
    );
    const costState: ChannelCostState =
      rawCost === 0 ? 'confirmed_zero' : 'confirmed';
    return {
      billingSource: source,
      costState,
      canAutoSell: true,
      upstreamUnit: unit,
      upstreamRawCost: rawCost,
      purchaseFxCnyPerUnit: fx,
      standardizedCostMicroCny,
      saleMultiplier: config.saleMultiplier,
      saleCreditsPerCny,
      shadowSaleCreditsMicro: saleConv.creditsMicro,
      shadowSaleCredits: saleConv.credits,
    };
  };

  // Priority 1: response_actual (direct cost returned in response body/headers)
  if (resolved.source === 'response_actual') {
    if (signal.hasExplicitCost && signal.upstreamRawCost !== null) {
      return finalizeFromRawCost(
        'response_actual',
        signal.upstreamRawCost,
        signal.upstreamUnit ?? config.purchaseUnitName,
      );
    }
    // Stream disconnected or response omitted cost -> fallback to async lookup if configured, else undetermined!
    if (config.asyncLookupPath && signal.upstreamRequestId) {
      return {
        billingSource: 'async_generation_lookup',
        costState: 'pending_lookup',
        canAutoSell: true,
        upstreamUnit: config.purchaseUnitName,
        upstreamRawCost: null,
        purchaseFxCnyPerUnit: config.purchaseFxCnyPerUnit,
        standardizedCostMicroCny: null,
        saleMultiplier: config.saleMultiplier,
        saleCreditsPerCny,
        shadowSaleCreditsMicro: null,
        shadowSaleCredits: null,
      };
    }
    return {
      billingSource: 'response_actual',
      costState: 'undetermined',
      canAutoSell: true,
      upstreamUnit: config.purchaseUnitName,
      upstreamRawCost: null,
      purchaseFxCnyPerUnit: config.purchaseFxCnyPerUnit,
      standardizedCostMicroCny: null,
      saleMultiplier: config.saleMultiplier,
      saleCreditsPerCny,
      shadowSaleCreditsMicro: null,
      shadowSaleCredits: null,
    };
  }

  // Priority 2: async_generation_lookup
  if (resolved.source === 'async_generation_lookup') {
    if (signal.hasExplicitCost && signal.upstreamRawCost !== null) {
      return finalizeFromRawCost(
        'response_actual',
        signal.upstreamRawCost,
        signal.upstreamUnit ?? config.purchaseUnitName,
      );
    }
    return {
      billingSource: 'async_generation_lookup',
      costState: signal.upstreamRequestId ? 'pending_lookup' : 'undetermined',
      canAutoSell: true,
      upstreamUnit: config.purchaseUnitName,
      upstreamRawCost: null,
      purchaseFxCnyPerUnit: config.purchaseFxCnyPerUnit,
      standardizedCostMicroCny: null,
      saleMultiplier: config.saleMultiplier,
      saleCreditsPerCny,
      shadowSaleCreditsMicro: null,
      shadowSaleCredits: null,
    };
  }

  // Stream interrupted with zero reported usage -> undetermined (not confirmed_zero!)
  if (
    input.streamInterruptedWithoutUsage &&
    input.inputTokens <= 0 &&
    input.outputTokens <= 0
  ) {
    return {
      billingSource: resolved.source,
      costState: 'undetermined',
      canAutoSell: resolved.canAutoSell,
      upstreamUnit: config.purchaseUnitName,
      upstreamRawCost: null,
      purchaseFxCnyPerUnit: config.purchaseFxCnyPerUnit,
      standardizedCostMicroCny: null,
      saleMultiplier: config.saleMultiplier,
      saleCreditsPerCny,
      shadowSaleCreditsMicro: null,
      shadowSaleCredits: null,
    };
  }

  // Priority 3: synced_price_table
  if (resolved.source === 'synced_price_table') {
    const entry = matchPriceEntry(
      config.syncedPriceTable,
      input.upstreamModel,
      input.requestModel,
    );
    if (entry) {
      const raw = computeTokenPriceRaw(
        entry,
        input.inputTokens,
        input.cacheReadTokens,
        input.cacheWriteTokens,
        input.outputTokens,
      );
      return finalizeFromRawCost(
        'synced_price_table',
        raw,
        entry.unit ?? config.purchaseUnitName,
      );
    }
  }

  // Priority 4: manual_base_multiplier
  if (resolved.source === 'manual_base_multiplier') {
    const entry = matchPriceEntry(
      config.manualBasePrices,
      input.upstreamModel,
      input.requestModel,
    );
    if (entry) {
      const raw = computeTokenPriceRaw(
        entry,
        input.inputTokens,
        input.cacheReadTokens,
        input.cacheWriteTokens,
        input.outputTokens,
      );
      return finalizeFromRawCost(
        'manual_base_multiplier',
        raw,
        entry.unit ?? config.purchaseUnitName,
      );
    }
  }

  // Fixed cost channel (self-hosted GPU or fixed subscription)
  if (resolved.source === 'fixed_cost') {
    return {
      billingSource: 'fixed_cost',
      costState: 'confirmed_zero',
      canAutoSell: true,
      upstreamUnit: 'CNY',
      upstreamRawCost: 0,
      purchaseFxCnyPerUnit: 1,
      standardizedCostMicroCny: 0,
      saleMultiplier: config.saleMultiplier,
      saleCreditsPerCny,
      shadowSaleCreditsMicro: 0,
      shadowSaleCredits: 0,
    };
  }

  // Unpriced: no reliable source -> explicitly mark unpriced & prohibit auto-sell
  return {
    billingSource: 'unpriced',
    costState: 'unpriced',
    canAutoSell: false,
    upstreamUnit: config.purchaseUnitName,
    upstreamRawCost: null,
    purchaseFxCnyPerUnit: config.purchaseFxCnyPerUnit,
    standardizedCostMicroCny: null,
    saleMultiplier: config.saleMultiplier,
    saleCreditsPerCny,
    shadowSaleCreditsMicro: null,
    shadowSaleCredits: null,
  };
}

/**
 * Probes an upstream channel's read-only metadata/pricing endpoints (NEVER sends
 * inference requests) to discover supported cost-billing capabilities.
 */
export async function detectChannelCostCapabilities(params: {
  baseUrl: string;
  apiKey: string;
  providerPreset?: string;
  defaultUsdToCnyRate?: number;
  allowPrivateNetwork?: boolean;
  fetchImpl?: (
    url: string,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    },
  ) => Promise<Response>;
}): Promise<ChannelCostCapabilityDetectionResult> {
  const customTransport = params.fetchImpl;
  const cleanBase = params.baseUrl.replace(/\/+$/, '');
  const rootBase = cleanBase.replace(/\/v1$/i, '');
  const usdRate = params.defaultUsdToCnyRate ?? DEFAULT_UPSTREAM_USD_TO_CNY_RATE;
  const presetLower = (params.providerPreset ?? '').trim().toLowerCase();
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(params.apiKey.trim() ? { Authorization: `Bearer ${params.apiKey.trim()}` } : {}),
  };

  const supported: ChannelBillingSource[] = [];
  const syncedPriceTable: ChannelModelPriceEntry[] = [];
  const notes: string[] = [];

  const safeGetJson = async (url: string): Promise<Record<string, unknown> | null> => {
    try {
      const resp = customTransport
        ? await customTransport(url, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(5_000),
          })
        : await upstreamRequest(url, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(5_000),
            allowPrivateNetwork: params.allowPrivateNetwork === true,
          });
      if (!resp.ok) return null;
      const json = (await resp.json()) as unknown;
      return json && typeof json === 'object' && !Array.isArray(json)
        ? (json as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  // 1. OpenRouter detection: `/api/v1/models` with `pricing.prompt` & `pricing.completion`
  const isOpenRouterHint =
    presetLower.includes('openrouter') ||
    cleanBase.toLowerCase().includes('openrouter.ai');
  const orModelsUrl = cleanBase.endsWith('/api/v1')
    ? `${cleanBase}/models`
    : `${rootBase}/api/v1/models`;
  const orModelsJson = await safeGetJson(orModelsUrl);
  if (orModelsJson && Array.isArray(orModelsJson.data)) {
    const models = orModelsJson.data as Array<Record<string, unknown>>;
    let foundOrPricing = false;
    for (const m of models) {
      const id = typeof m.id === 'string' ? m.id.trim() : '';
      const pricing =
        m.pricing && typeof m.pricing === 'object'
          ? (m.pricing as Record<string, unknown>)
          : null;
      if (!id || !pricing) continue;
      const pPrompt = parseFiniteNonNeg(pricing.prompt);
      const pComp = parseFiniteNonNeg(pricing.completion);
      if (pPrompt === null && pComp === null) continue;
      foundOrPricing = true;
      const inputPerM = (pPrompt ?? 0) * 1_000_000;
      const outputPerM = (pComp ?? 0) * 1_000_000;
      const pCacheRead = parseFiniteNonNeg(pricing.input_cache_read);
      const pCacheWrite = parseFiniteNonNeg(pricing.input_cache_write);
      syncedPriceTable.push({
        pattern: id,
        inputPerM,
        cacheReadPerM:
          pCacheRead !== null ? pCacheRead * 1_000_000 : inputPerM * 0.1,
        cacheWritePerM:
          pCacheWrite !== null ? pCacheWrite * 1_000_000 : inputPerM,
        outputPerM,
        unit: 'USD',
      });
    }
    if (foundOrPricing || isOpenRouterHint) {
      supported.push('response_actual', 'async_generation_lookup');
      if (syncedPriceTable.length > 0) supported.push('synced_price_table');
      notes.push(
        `检测到 OpenRouter 兼容价表（${syncedPriceTable.length} 个模型），支持响应实扣与 /api/v1/generation 异步回查`,
      );
      return {
        providerKind: 'openrouter',
        supportedSources: supported,
        recommendedSource: 'response_actual',
        canAutoSell: true,
        purchaseUnitName: 'USD',
        suggestedPurchaseFxCnyPerUnit: usdRate,
        asyncLookupPath: '/api/v1/generation?id={id}',
        syncedPriceTable,
        balanceDeltaAuditOnly: true,
        notes,
      };
    }
  }

  // 2. New-API / One-API detection: `/api/log/self` (per-request log lookup) + `/api/pricing`
  const newApiLogJson = await safeGetJson(`${rootBase}/api/log/self?p=0&page_size=1`);
  const hasNewApiPerRequestLog = Boolean(
    newApiLogJson &&
      (newApiLogJson.success === true || Array.isArray(newApiLogJson.data)),
  );
  const newApiPricingJson = await safeGetJson(`${rootBase}/api/pricing`);
  if (newApiPricingJson && Array.isArray(newApiPricingJson.data)) {
    const items = newApiPricingJson.data as Array<Record<string, unknown>>;
    for (const item of items) {
      const name = typeof item.model_name === 'string' ? item.model_name.trim() : '';
      if (!name) continue;
      // New-API model_ratio: 1 ratio = $2 / 1M prompt tokens = 1,000,000 quota units (500,000 quota = $1)
      const modelRatio = parseFiniteNonNeg(item.model_ratio);
      const compRatio = parseFiniteNonNeg(item.completion_ratio) ?? 1;
      const cacheRatio = parseFiniteNonNeg(item.cache_ratio) ?? 0.1;
      const fixedQuota = parseFiniteNonNeg(item.model_price);
      if (modelRatio !== null) {
        const inputUsdPerM = modelRatio * 2;
        const outputUsdPerM = inputUsdPerM * compRatio;
        syncedPriceTable.push({
          pattern: name,
          inputPerM: inputUsdPerM,
          cacheReadPerM: inputUsdPerM * cacheRatio,
          cacheWritePerM: inputUsdPerM,
          outputPerM: outputUsdPerM,
          unit: 'USD',
        });
      } else if (fixedQuota !== null) {
        syncedPriceTable.push({
          pattern: name,
          inputPerM: 0,
          cacheReadPerM: 0,
          outputPerM: 0,
          perRequest: fixedQuota,
          unit: 'USD',
        });
      }
    }
  }

  if (hasNewApiPerRequestLog || syncedPriceTable.length > 0) {
    if (hasNewApiPerRequestLog) {
      supported.push('async_generation_lookup');
      notes.push('检测到 New-API /api/log/self 逐笔查账权限，支持按请求 ID 异步核对');
    }
    if (syncedPriceTable.length > 0) {
      supported.push('synced_price_table');
      notes.push(`检测到价表接口（${syncedPriceTable.length} 个模型），支持按量试算`);
    }
    const recommended: ChannelBillingSource = hasNewApiPerRequestLog
      ? 'async_generation_lookup'
      : 'synced_price_table';
    return {
      providerKind: hasNewApiPerRequestLog ? 'new_api' : 'price_table',
      supportedSources: supported,
      recommendedSource: recommended,
      canAutoSell: true,
      purchaseUnitName: hasNewApiPerRequestLog ? 'QUOTA_UNIT' : 'USD',
      suggestedPurchaseFxCnyPerUnit: hasNewApiPerRequestLog ? 0.01 : usdRate,
      asyncLookupPath: hasNewApiPerRequestLog
        ? '/api/log/self?keyword={id}'
        : '',
      syncedPriceTable,
      balanceDeltaAuditOnly: true,
      notes,
    };
  }

  // 3. Fallback: no reliable upstream billing endpoint detected -> unpriced until manual config!
  notes.push('未检测到可靠的响应实扣、逐笔查账或价表接口；已标记为「未定价」，需人工配置基础价/独立价后方可自动售卖（余额差值仅作总额核对）');
  return {
    providerKind: 'unknown',
    supportedSources: ['manual_base_multiplier', 'independent_price'],
    recommendedSource: 'unpriced',
    canAutoSell: false,
    purchaseUnitName: 'USD',
    suggestedPurchaseFxCnyPerUnit: usdRate,
    asyncLookupPath: '',
    syncedPriceTable: [],
    balanceDeltaAuditOnly: true,
    notes,
  };
}
