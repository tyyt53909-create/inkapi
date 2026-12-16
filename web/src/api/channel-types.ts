export type ChannelProtocol =
  | 'openai-chat'
  | 'openai-responses'
  | 'anthropic'
  | 'gemini'
  | 'openai-embeddings'
  | 'openai-rerank'
  | 'openai-images'
  | 'openai-audio-speech'
  | 'openai-audio-transcriptions';

export type AuthType = 'bearer' | 'x-api-key' | 'custom-header' | 'none';

export type ProviderPresetId =
  | 'opencode-go'
  | 'opendesign-go'
  | 'sub2api-relay'
  | 'new-api-relay'
  | 'deepseek-official'
  | 'gemini-official'
  | 'openrouter'
  | 'siliconflow'
  | 'openai-relay'
  | 'magpie-plugin'
  | 'magpie-local'
  | 'vllm'
  | 'sglang'
  | 'ollama'
  | 'llamacpp'
  | 'claude-sub-relay'
  | 'codex-sub-relay'
  | 'custom';

export type SelfHostedEngineType =
  | 'auto'
  | 'vllm'
  | 'sglang'
  | 'ollama'
  | 'llamacpp'
  | 'openai-compatible'
  | 'cloud';

export type ConcurrencyMode = 'manual' | 'auto';
export type ChannelHealthStatus = 'healthy' | 'quarantined';
export type PromptCacheInjectMode = 'off' | 'auto_inject';
export type ProtectionPreset =
  | 'conservative'
  | 'balanced'
  | 'aggressive'
  | 'custom';

export interface SubscriptionProtectionWindows {
  rolling5hMaxRequests: number | null;
  rolling5hMaxTokens: number | null;
  dailyMaxRequests: number | null;
  weeklyMaxCostCny: number | null;
}

export interface SubscriptionProtectionPolicy {
  preset: ProtectionPreset;
  maxActiveSessions: number;
  sessionIdleReleaseSec: number;
  minIntervalMs: number;
  jitterMs: number;
  maxInlineWaitMs: number;
  windows: SubscriptionProtectionWindows;
  guardPercent: number;
  quietHoursBeijing: string | null;
  stripGatewayUserAgent: boolean;
}

export interface SelfHostedTelemetrySnapshot {
  engineType: Exclude<SelfHostedEngineType, 'auto' | 'cloud'>;
  engineVersion: string | null;
  metricsSupported: boolean;
  runningReqs: number | null;
  waitingReqs: number | null;
  kvCacheUsageRatio: number | null;
  engineCacheHitRate: number | null;
  preemptionsTotal: number | null;
  totalSlots: number | null;
  modelLoaded: boolean | null;
  loadedModels?: string[];
  vramRatio: number | null;
  effectiveMaxConcurrency: number;
  loadFactor: number;
  loadSaturated: boolean;
  fetchedAt: number;
  error: string;
}

export interface SubscriptionProtectionRuntime {
  activeSessions: number;
  maxActiveSessions: number;
  pacingRemainingMs: number;
  inQuietHours: boolean;
  window5hRequests: number;
  window5hTokens: number;
  windowDailyRequests: number;
  windowWeeklyCostCny: number;
  highestWindowPercent: number | null;
  guardedForNewSession: boolean;
  guardReason: string;
}

export type QuotaProbeType =
  | 'auto'
  | 'new-api'
  | 'sub2api'
  | 'openai-billing'
  | 'deepseek-balance'
  | 'opencode-go'
  | 'none';

export type QuotaSnapshotSource =
  | 'opencode-go'
  | 'new-api'
  | 'sub2api'
  | 'openai-billing'
  | 'deepseek-balance';

export interface EndpointOverrides {
  'openai-chat'?: string;
  'openai-responses'?: string;
  anthropic?: string;
  gemini?: string;
  'openai-embeddings'?: string;
  'openai-rerank'?: string;
  'openai-images'?: string;
  'openai-audio-speech'?: string;
  'openai-audio-transcriptions'?: string;
  models?: string;
}

export interface ChannelPreset {
  id: ProviderPresetId;
  name: string;
  providerLabel: string;
  description: string;
  defaultBaseUrl: string;
  defaultModel: string;
  defaultProtocols: ChannelProtocol[];
  defaultTier: number;
  defaultWeight: number;
  defaultMaxConcurrency: number;
  defaultRpmLimit: number | null;
  defaultQuotaGuardPercent: number | null;
  defaultAuthType: AuthType;
  defaultQuotaProbeType?: QuotaProbeType;
  defaultChannelGroup?: string;
  defaultSourceType?: ChannelSourceType;
  defaultEngineType?: SelfHostedEngineType;
  defaultConcurrencyMode?: ConcurrencyMode;
  defaultMinConcurrency?: number;
  defaultKeepWarm?: boolean;
  defaultProtectionPreset?: ProtectionPreset;
  defaultEndpointOverrides: EndpointOverrides;
  defaultExtraHeaders: Record<string, string>;
}

export interface UsageWindowMeter {
  status: string;
  percent: number;
  resetsAt: string | null;
}

export interface BalanceMeter {
  currency: 'USD' | 'CNY';
  total: number | null;
  used: number | null;
  remaining: number | null;
  unlimited: boolean;
  expiresAt?: number | null;
  planName?: string | null;
}

export interface KeyBalanceEntry {
  keyIndex: number;
  maskedKey: string;
  currency: 'USD' | 'CNY';
  total: number | null;
  used: number | null;
  remaining: number | null;
  unlimited: boolean;
  expiresAt?: number | null;
  planName?: string | null;
  depleted: boolean;
  error: string;
}

export interface ChannelQuotaSnapshot {
  source: QuotaSnapshotSource;
  rolling: UsageWindowMeter | null;
  weekly: UsageWindowMeter | null;
  monthly: UsageWindowMeter | null;
  balance: BalanceMeter | null;
  keyBalances?: KeyBalanceEntry[];
  fetchedAt: number;
  error: string;
}

export interface ProbeQuotaResponse {
  ok: boolean;
  latencyMs: number;
  quota: ChannelQuotaSnapshot | null;
  error: string;
}

export interface ChannelProbeStatus {
  lastProbeAt: number;
  lastProbeOk: boolean;
  lastProbeLatencyMs: number | null;
  lastProbeMessage: string;
  autoRecoveredAt: number | null;
}

export interface ChannelRecentLatency {
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
  adaptiveFactor: number;
}

export interface ChannelRuntimeSnapshot {
  activeConcurrency: number;
  rpmCurrent: number;
  inCooldown: boolean;
  cooldownRemainingSec: number;
  cooldownUntil: number | null;
  consecutiveFailures: number;
  lastError: string;
  lastStatusCode: number | null;
  quota: ChannelQuotaSnapshot | null;
  quotaGuarded: boolean;
  quotaGuardReason: string;
  probe?: ChannelProbeStatus | null;
  recentLatency?: ChannelRecentLatency;
  selfHosted?: SelfHostedTelemetrySnapshot | null;
  subscriptionProtection?: SubscriptionProtectionRuntime | null;
  keyPool?: {
    totalKeys: number;
    healthyKeys: number;
    cooledKeys: number;
    depletedKeys?: number;
  };
}

export type ChannelRuntime = ChannelRuntimeSnapshot;

export interface ChannelWindowUsage {
  requests5h: number;
  tokens5h: number;
  cacheReadTokens5h: number;
  errors5h: number;
  p50TtftMs?: number | null;
  p95TtftMs?: number | null;
  p99TtftMs?: number | null;
}

export type ChannelVisibility = 'public' | 'invite' | 'team' | 'private';

export type RegistrationMode = 'closed' | 'invite' | 'open';

export type MerchantOnboardingMode = 'closed' | 'approval' | 'open';

export interface FeatureFlagsSettings {
  multiHopResale: boolean;
  merchantSelfService: boolean;
  fraudArbitration3x: boolean;
  publicMarket: boolean;
}

export type RedeemCodeKind = 'credits' | 'invite';

export type ChannelSourceType =
  | 'official_payg'
  | 'subscription_relay'
  | 'self_hosted';

export type ChannelVerificationStatus =
  | 'unverified'
  | 'verified'
  | 'suspect'
  | 'failed';

export type UsageAuditStatus =
  | 'verified_ok'
  | 'platform_fallback'
  | 'clamped_drift'
  | 'inflation_flagged';

export interface ChannelView {
  id: string;
  name: string;
  providerPreset: ProviderPresetId;
  providerLabel: string;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  apiKeyCount?: number;
  maskedApiKeys?: string[];
  authType: AuthType;
  authHeaderName: string;
  upstreamModel: string;
  modelPatterns?: string[];
  protocols: ChannelProtocol[];
  endpointOverrides: EndpointOverrides;
  extraHeaders: Record<string, string>;
  healthProbePath?: string;
  healthProbeExpectedStatus?: string;
  channelGroup: string;
  modelMap: Record<string, string>;
  quotaProbeType: QuotaProbeType;
  lowBalanceGuardCny: number | null;
  tier: number;
  weight: number;
  maxConcurrency: number;
  rpmLimit: number | null;
  quotaGuardPercent: number | null;
  enabled: boolean;
  notes: string;
  ownerMerchantId?: string;
  visibility?: ChannelVisibility;
  sourceType?: ChannelSourceType;
  merchantMultiplier?: number;
  allowResale?: boolean;
  allowPrivateTarget?: boolean;
  upstreamChannelId?: string | null;
  isResale?: boolean;
  hopDepth?: number;
  compoundUpstreamMultiplier?: number;
  upstreamChannelName?: string | null;
  upstreamMerchantName?: string | null;
  riskAcknowledged?: boolean;
  riskAcknowledgedAt?: number | null;
  reputationScore?: number;
  verificationStatus?: ChannelVerificationStatus;
  lastProbedAt?: number | null;
  engineType?: SelfHostedEngineType;
  maxContextTokens?: number | null;
  concurrencyMode?: ConcurrencyMode;
  minConcurrency?: number;
  maxActiveUsers?: number | null;
  activeUserIdleSec?: number;
  allowedPlanCodes?: string[];
  allowPaygAccess?: boolean;
  speedTier?: 'standard' | 'ultra_fast';
  keepWarm?: boolean;
  protectionPolicy?: Partial<SubscriptionProtectionPolicy>;
  healthStatus?: ChannelHealthStatus;
  quarantineReason?: string;
  quarantinedAt?: number | null;
  removeParams?: string[];
  promptCacheInjectMode?: PromptCacheInjectMode;
  createdAt: number;
  updatedAt: number;
  runtime?: ChannelRuntimeSnapshot;
  window5h?: ChannelWindowUsage;
  magpiePluginAccount?: {
    id: string;
    mode: 'native' | 'bridge';
    pluginId: string;
    providerId: string;
    accountLabel: string;
    authType: 'oauth' | 'api' | 'bridge';
    hasCredentials: boolean;
    expiresAt: number | null;
    channelId: string | null;
  } | null;
}

export interface ChannelPayload {
  name?: string;
  providerPreset?: ProviderPresetId;
  providerLabel?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeys?: string[];
  clearApiKey?: boolean;
  authType?: AuthType;
  authHeaderName?: string;
  upstreamModel?: string;
  modelPatterns?: string[];
  protocols?: ChannelProtocol[];
  endpointOverrides?: EndpointOverrides;
  extraHeaders?: Record<string, string>;
  healthProbePath?: string;
  healthProbeExpectedStatus?: string;
  channelGroup?: string;
  modelMap?: Record<string, string>;
  quotaProbeType?: QuotaProbeType;
  lowBalanceGuardCny?: number | null;
  tier?: number;
  weight?: number;
  maxConcurrency?: number;
  rpmLimit?: number | null;
  quotaGuardPercent?: number | null;
  enabled?: boolean;
  notes?: string;
  ownerMerchantId?: string;
  visibility?: ChannelVisibility;
  sourceType?: ChannelSourceType;
  merchantMultiplier?: number;
  allowResale?: boolean;
  allowPrivateTarget?: boolean;
  upstreamChannelId?: string | null;
  isResale?: boolean;
  riskAcknowledged?: boolean;
  riskAcknowledgedAt?: number | null;
  engineType?: SelfHostedEngineType;
  maxContextTokens?: number | null;
  concurrencyMode?: ConcurrencyMode;
  minConcurrency?: number;
  maxActiveUsers?: number | null;
  activeUserIdleSec?: number;
  allowedPlanCodes?: string[];
  allowPaygAccess?: boolean;
  speedTier?: 'standard' | 'ultra_fast';
  keepWarm?: boolean;
  protectionPolicy?: Partial<SubscriptionProtectionPolicy>;
  healthStatus?: ChannelHealthStatus;
  quarantineReason?: string;
  quarantinedAt?: number | null;
  removeParams?: string[];
  promptCacheInjectMode?: PromptCacheInjectMode;
  magpiePluginAccountId?: string | null;
  [key: string]: unknown;
}

export interface DetectEnginePayload {
  channelId?: string;
  baseUrl: string;
  apiKey?: string;
  authType?: AuthType;
  authHeaderName?: string;
  allowPrivateTarget?: boolean;
  extraHeaders?: Record<string, string>;
}

export interface DetectEngineResponse {
  ok: boolean;
  engineType: SelfHostedEngineType;
  engineVersion: string | null;
  metricsSupported: boolean;
  latencyMs: number;
  totalSlots: number | null;
  recommendedMinConcurrency: number;
  recommendedMaxConcurrency: number;
  recommendedConcurrencyMode: ConcurrencyMode;
  recommendedProtocols: ChannelProtocol[];
  models: string[];
  modelDetails: Array<{
    id: string;
    maxContextTokens: number | null;
    quantization: string | null;
    parameterSize: string | null;
    loadedInVram: boolean | null;
  }>;
  telemetrySample: {
    runningReqs: number | null;
    waitingReqs: number | null;
    kvCacheUsageRatio: number | null;
  } | null;
  error: string;
}

export interface UnquarantineResponse {
  ok: boolean;
  channel: ChannelView;
  statusCode?: number;
  latencyMs?: number;
  preview?: string;
  testResult?: {
    ok: boolean;
    statusCode?: number;
    latencyMs?: number;
    preview?: string;
    error?: string;
  };
  error: string;
}
