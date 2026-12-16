export type QuotaWindowType = 'short' | 'weekly' | 'monthly' | 'balance';

export type QuotaEstimateState =
  | 'upstream_reported'
  | 'estimated'
  | 'insufficient_samples'
  | 'stale';

export type QuotaKeySharingMode =
  | 'shared_account'
  | 'independent_keys'
  | 'unknown';

export type QuotaSampleOrigin = 'natural' | 'calibration';

export type QuotaIntervalExclusionReason =
  | 'period_reset'
  | 'unexplained_refill'
  | 'anomalous_jump'
  | 'sync_failed'
  | 'zero_traffic_jump'
  | 'mixed_unattributable';

export interface RawQuotaObservationInput {
  observedAt?: number;
  channelId: string;
  poolKey?: string;
  sharedGroupKnown?: boolean;
  keyFingerprint?: string;
  source: string;
  windowType: QuotaWindowType;
  valueKind?: 'used_pct' | 'remaining_pct' | 'used_amount' | 'remaining_amount';
  rawUsedPct?: number | null;
  rawRemainingPct?: number | null;
  rawUsedAmount?: number | null;
  rawLimitAmount?: number | null;
  rawUnit?: string;
  precisionDecimals?: number;
  periodKey?: string;
  resetsAt?: number | null;
  lastSuccessAt?: number | null;
  syncOk?: boolean;
  errorSummary?: string;
  sampleOrigin?: QuotaSampleOrigin;
  meta?: Record<string, unknown>;
}

export interface RawQuotaObservationRecord {
  id: string;
  observedAt: number;
  channelId: string;
  poolKey: string;
  sharedGroupKnown: boolean;
  keyFingerprint: string;
  source: string;
  windowType: QuotaWindowType;
  valueKind: 'used_pct' | 'remaining_pct' | 'used_amount' | 'remaining_amount';
  rawUsedPct: number | null;
  rawRemainingPct: number | null;
  rawUsedAmount: number | null;
  rawLimitAmount: number | null;
  rawUnit: string;
  precisionDecimals: number;
  periodKey: string;
  resetsAt: number | null;
  lastSuccessAt: number | null;
  syncOk: boolean;
  errorSummary: string;
  sampleOrigin: QuotaSampleOrigin;
  meta: Record<string, unknown>;
}

export interface NormalizedTokenBreakdown {
  /** Total tokens = normalizedInputTokens + outputTokens (cache read is a subset of input, never double-counted). */
  totalTokens: number;
  normalizedInputTokens: number;
  cacheReadTokens: number;
  otherInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** `cacheReadTokens / normalizedInputTokens`, or null when cache reporting is unavailable / zero input. */
  cacheHitRate: number | null;
  cacheReported: boolean;
}

export interface ComparableIntervalSample {
  windowType: QuotaWindowType;
  startMs: number;
  endMs: number;
  deltaUsedPct: number;
  requests: number;
  breakdown: NormalizedTokenBreakdown;
  models: string[];
  pureModel: string | null;
  precisionDecimals: number;
  origin: QuotaSampleOrigin;
}

export interface ExcludedIntervalEvidence {
  windowType: QuotaWindowType;
  startMs: number;
  endMs: number;
  reason: QuotaIntervalExclusionReason;
  detail: string;
}

export interface WindowEstimateDetail {
  windowType: 'short' | 'weekly' | 'monthly';
  state: QuotaEstimateState;
  rawUsedPct: number | null;
  rawRemainingPct: number | null;
  precisionDecimals: number;
  resetsAt: number | null;
  lastSuccessAt: number | null;
  tokensPerPct: number | null;
  requestsPerPct: number | null;
  estimatedRemainingTokens: number | null;
  estimatedRemainingRequests: number | null;
  sampleBatches: number;
  sampleRequests: number;
  cumulativeDeltaPct: number;
  confidence: 'high' | 'medium' | 'low' | 'none';
}

export interface ScenarioRemainingEstimate {
  scenarioId: string;
  label: string;
  kind: 'combined' | 'single_model';
  model: string | null;
  state: QuotaEstimateState;
  limitingWindow: 'short' | 'weekly' | 'monthly' | null;
  estimatedRemainingTokens: number | null;
  estimatedRemainingRequests: number | null;
  projectedBreakdown: NormalizedTokenBreakdown | null;
  sampleBatches: number;
  sampleRequests: number;
  cumulativeDeltaPct: number;
  windowEstimates: WindowEstimateDetail[];
  /** P1: Populated ONLY when >= 3 comparable history batches exist; otherwise null. */
  backtestErrorPct: number | null;
  empiricalRangeTokens: { low: number; high: number } | null;
  etaExhaustAtMs: number | null;
  resetComparison:
    | 'may_exhaust_before_reset'
    | 'likely_unused_at_reset'
    | 'insufficient_history';
}

export interface ChannelQuotaEstimateReport {
  channelId: string;
  channelName: string;
  poolKey: string;
  keySharingMode: QuotaKeySharingMode;
  sharedGroupKnown: boolean;
  aggregationNote: string;
  state: QuotaEstimateState;
  limitingWindow: 'short' | 'weekly' | 'monthly' | null;
  lastSuccessAt: number | null;
  generatedAt: number;
  /** Scenarios share the same quota pool and MUST NEVER be summed together. */
  scenariosAreMutuallyExclusive: true;
  /** Strictly informational — never used by billing or auto-failover. */
  usedForBillingOrFailover: false;
  windows: WindowEstimateDetail[];
  combined: ScenarioRemainingEstimate;
  modelScenarios: ScenarioRemainingEstimate[];
  evidence: {
    comparableIntervals: ComparableIntervalSample[];
    excludedIntervals: ExcludedIntervalEvidence[];
    observedRequestCount: number;
    observedTotalTokens: number;
  };
}
