export type ChannelBillingSource =
  | 'response_actual'
  | 'async_generation_lookup'
  | 'synced_price_table'
  | 'manual_base_multiplier'
  | 'independent_price'
  | 'fixed_cost'
  | 'unpriced';

export type ChannelCostState =
  | 'confirmed'
  | 'confirmed_zero'
  | 'pending_lookup'
  | 'undetermined'
  | 'unpriced';

export type ChannelCostBillingStatus =
  | 'unconfigured'
  | 'priced'
  | 'unpriced'
  | 'throttled'
  | 'paused_anomaly';

export type ChannelCostAnomalyAction = 'warn' | 'throttle' | 'pause';

export interface ChannelModelPriceEntry {
  pattern: string;
  inputPerM: number; // in upstream unit (e.g. USD or QUOTA_UNIT) per 1M input tokens
  cacheReadPerM: number;
  cacheWritePerM?: number;
  outputPerM: number;
  perRequest?: number;
  unit?: string;
}

export interface ChannelIndependentPriceEntry {
  pattern: string;
  /** Independent selling credits per 1M tokens (does NOT stack saleMultiplier!). */
  inputCreditsPerM: number;
  cacheReadCreditsPerM: number;
  cacheWriteCreditsPerM?: number;
  outputCreditsPerM: number;
  perRequestCredits?: number;
}

export interface ChannelCostBillingConfig {
  /** Manual override source; when null/undefined, adapter selects by capability priority. */
  preferredSource?: ChannelBillingSource | null;
  manualOverride?: boolean;
  /** Detected available billing sources in priority order. */
  detectedCapabilities?: ChannelBillingSource[];
  detectedAt?: number | null;
  /** Purchase conversion: e.g. 100 CNY buys 10,000 upstream quota units => 0.01 CNY/unit. */
  purchaseCnyAmount?: number | null;
  purchaseUpstreamUnits?: number | null;
  purchaseUnitName?: string; // e.g. 'USD' | 'CNY' | 'QUOTA_UNIT'
  /** Direct CNY per 1 upstream unit (derived from purchaseCnyAmount/purchaseUpstreamUnits or explicit FX). */
  purchaseFxCnyPerUnit?: number | null;
  /** Auto-mode selling multiplier (ignored for independent_price channels). */
  saleMultiplier?: number;
  /** Optional target gross margin % (0..99); auto-computes multiplier = 1 / (1 - m/100). */
  targetGrossMarginPct?: number | null;
  /** Independent selling price mode (explicitly does NOT stack saleMultiplier). */
  independentPricing?: boolean;
  independentPrices?: ChannelIndependentPriceEntry[];
  /** Synced upstream per-model price table (used by synced_price_table source). */
  syncedPriceTable?: ChannelModelPriceEntry[];
  /** Manual base pricing rules (used by manual_base_multiplier source). */
  manualBasePrices?: ChannelModelPriceEntry[];
  /** Async bill lookup URL template (e.g. '/api/v1/generation?id={id}' or '/api/log/self?keyword={id}'). */
  asyncLookupPath?: string;
  /** Version number incremented whenever channel pricing config changes. */
  priceVersion?: number;
  /** Fixed monthly cost in CNY for self_hosted / subscription_relay channels (aggregated separately). */
  fixedMonthlyCostCny?: number | null;
  /** Cost anomaly thresholds (% jump vs baseline unit cost). */
  anomalyWarnPct?: number;
  anomalyThrottlePct?: number;
  anomalyPausePct?: number;
}

export interface NormalizedChannelCostConfig {
  preferredSource: ChannelBillingSource | null;
  manualOverride: boolean;
  detectedCapabilities: ChannelBillingSource[];
  detectedAt: number | null;
  purchaseCnyAmount: number | null;
  purchaseUpstreamUnits: number | null;
  purchaseUnitName: string;
  purchaseFxCnyPerUnit: number;
  saleMultiplier: number;
  targetGrossMarginPct: number | null;
  independentPricing: boolean;
  independentPrices: ChannelIndependentPriceEntry[];
  syncedPriceTable: ChannelModelPriceEntry[];
  manualBasePrices: ChannelModelPriceEntry[];
  asyncLookupPath: string;
  priceVersion: number;
  fixedMonthlyCostCny: number | null;
  anomalyWarnPct: number;
  anomalyThrottlePct: number;
  anomalyPausePct: number;
}

export interface ChannelCostRecord {
  id: string;
  createdAt: number;
  updatedAt: number;
  requestId: string;
  attemptNo: number;
  channelId: string;
  requestModel: string;
  upstreamModel: string;
  stream: boolean;
  upstreamRequestId: string | null;
  billingSource: ChannelBillingSource;
  costState: ChannelCostState;
  priceVersion: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  upstreamUnit: string;
  upstreamRawCost: number | null;
  purchaseFxCnyPerUnit: number;
  standardizedCostMicroCny: number | null;
  saleMultiplier: number;
  saleCreditsPerCny: number;
  shadowSaleCreditsMicro: number | null;
  shadowSaleCredits: number | null;
  legacyBilledMicroCny: number;
  reconciledOnce: boolean;
  lookupAttempts: number;
  nextLookupAt: number | null;
  anomalyFlag: ChannelCostAnomalyAction | null;
  anomalyReason: string;
  meta: Record<string, unknown>;
}

export interface ChannelCostAnomalyRecord {
  id: string;
  createdAt: number;
  channelId: string;
  requestId: string | null;
  upstreamModel: string;
  baselineUnitCostMicroCny: number;
  observedUnitCostMicroCny: number;
  changePct: number;
  action: ChannelCostAnomalyAction;
  reason: string;
}

export interface ChannelCostCapabilityDetectionResult {
  providerKind: 'openrouter' | 'new_api' | 'price_table' | 'manual' | 'unknown';
  supportedSources: ChannelBillingSource[];
  recommendedSource: ChannelBillingSource;
  canAutoSell: boolean;
  purchaseUnitName: string;
  suggestedPurchaseFxCnyPerUnit: number;
  asyncLookupPath: string;
  syncedPriceTable: ChannelModelPriceEntry[];
  balanceDeltaAuditOnly: boolean;
  notes: string[];
}
