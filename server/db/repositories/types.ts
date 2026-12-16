import type {
  ProtectionPreset,
  SubscriptionProtectionPolicy,
  SubscriptionProtectionWindows,
} from '../../core/account-protector.js';
import type {
  AuthType,
  ChannelProtocol,
  EndpointOverrides,
  ProviderPresetId,
  QuotaProbeType,
} from '../../core/presets.js';
import type { ChannelRuntimeSnapshot } from '../../core/runtime-state.js';
import type { FlashErrorGuide } from '../../core/proxy/error-guide.js';
import type { UsageAuditStatus } from '../../core/usage-auditor.js';
import type { FlashDatabase } from '../sqlite.js';

export type ChannelVisibility = 'public' | 'invite' | 'team' | 'private';
export type ChannelSourceType =
  | 'official_payg'
  | 'subscription_relay'
  | 'self_hosted';
export type ChannelVerificationStatus =
  | 'unverified'
  | 'verified'
  | 'suspect'
  | 'failed';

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
export type {
  ProtectionPreset,
  SubscriptionProtectionWindows,
  SubscriptionProtectionPolicy,
};

export type PartialSubscriptionProtectionPolicy = Partial<
  Omit<SubscriptionProtectionPolicy, 'windows'>
> & {
  windows?: Partial<SubscriptionProtectionWindows>;
};

export interface SubscriptionHydrationLogRow {
  channelId: string;
  createdAt: number;
  tokens: number;
  costCny: number;
}

export const VALID_CHANNEL_VISIBILITIES = new Set<ChannelVisibility>([
  'public',
  'invite',
  'team',
  'private',
]);

export const VALID_CHANNEL_SOURCE_TYPES = new Set<ChannelSourceType>([
  'official_payg',
  'subscription_relay',
  'self_hosted',
]);

export const VALID_SELF_HOSTED_ENGINE_TYPES = new Set<SelfHostedEngineType>([
  'auto',
  'vllm',
  'sglang',
  'ollama',
  'llamacpp',
  'openai-compatible',
  'cloud',
]);

export const VALID_CONCURRENCY_MODES = new Set<ConcurrencyMode>([
  'manual',
  'auto',
]);

export const VALID_CHANNEL_HEALTH_STATUSES = new Set<ChannelHealthStatus>([
  'healthy',
  'quarantined',
]);

export const VALID_PROTECTION_PRESETS = new Set<ProtectionPreset>([
  'conservative',
  'balanced',
  'aggressive',
  'custom',
]);

export const VALID_PROMPT_CACHE_INJECT_MODES = new Set<PromptCacheInjectMode>([
  'off',
  'auto_inject',
]);

export class InvalidChannelFieldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidChannelFieldError';
  }
}

export interface ChannelRecord {
  id: string;
  name: string;
  providerPreset: ProviderPresetId;
  providerLabel: string;
  baseUrl: string;
  apiKey: string;
  apiKeys?: string[];
  /** Read-only keys kept solely to finish polling in-flight async media tasks (never used for new outbound requests). */
  retiringApiKeys?: string[];
  authType: AuthType;
  authHeaderName: string;
  upstreamModel: string;
  modelPatterns: string[];
  protocols: ChannelProtocol[];
  endpointOverrides: EndpointOverrides;
  extraHeaders: Record<string, string>;
  channelGroup: string;
  modelMap: Record<string, string>;
  quotaProbeType: QuotaProbeType;
  lowBalanceGuardCny: number | null;
  tier: number;
  weight: number;
  maxConcurrency: number;
  rpmLimit: number | null;
  quotaGuardPercent: number | null;
  healthProbePath: string;
  healthProbeExpectedStatus: string;
  enabled: boolean;
  notes: string;
  ownerMerchantId: string;
  visibility: ChannelVisibility;
  sourceType: ChannelSourceType;
  merchantMultiplier: number;
  reputationScore: number;
  verificationStatus: ChannelVerificationStatus;
  lastProbedAt: number | null;
  engineType: SelfHostedEngineType;
  maxContextTokens: number | null;
  concurrencyMode: ConcurrencyMode;
  minConcurrency: number;
  maxActiveUsers?: number | null;
  activeUserIdleSec?: number;
  allowedPlanCodes?: string[];
  allowPaygAccess?: boolean;
  speedTier?: 'standard' | 'ultra_fast';
  keepWarm: boolean;
  protectionPolicy: SubscriptionProtectionPolicy;
  healthStatus: ChannelHealthStatus;
  quarantineReason: string;
  quarantinedAt: number | null;
  allowResale: boolean;
  allowPrivateTarget: boolean;
  upstreamChannelId: string | null;
  riskAcknowledgedAt: number | null;
  removeParams?: string[];
  promptCacheInjectMode?: PromptCacheInjectMode;
  createdAt: number;
  updatedAt: number;
}

export interface ChannelWindowUsage {
  requests5h: number;
  tokens5h: number;
  cacheReadTokens5h: number;
  errors5h: number;
}

export interface PublicChannelView {
  id: string;
  name: string;
  providerPreset: ProviderPresetId;
  providerLabel: string;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  apiKeyCount: number;
  maskedApiKeys: string[];
  retiringApiKeyCount?: number;
  authType: AuthType;
  authHeaderName: string;
  upstreamModel: string;
  modelPatterns: string[];
  protocols: ChannelProtocol[];
  endpointOverrides: EndpointOverrides;
  extraHeaders: Record<string, string>;
  channelGroup: string;
  modelMap: Record<string, string>;
  quotaProbeType: QuotaProbeType;
  lowBalanceGuardCny: number | null;
  tier: number;
  weight: number;
  maxConcurrency: number;
  rpmLimit: number | null;
  quotaGuardPercent: number | null;
  healthProbePath: string;
  healthProbeExpectedStatus: string;
  enabled: boolean;
  notes: string;
  ownerMerchantId: string;
  visibility: ChannelVisibility;
  sourceType: ChannelSourceType;
  merchantMultiplier: number;
  reputationScore: number;
  verificationStatus: ChannelVerificationStatus;
  lastProbedAt: number | null;
  engineType: SelfHostedEngineType;
  maxContextTokens: number | null;
  concurrencyMode: ConcurrencyMode;
  minConcurrency: number;
  maxActiveUsers?: number | null;
  activeUserIdleSec?: number;
  allowedPlanCodes?: string[];
  allowPaygAccess?: boolean;
  speedTier?: 'standard' | 'ultra_fast';
  keepWarm: boolean;
  protectionPolicy: SubscriptionProtectionPolicy;
  healthStatus: ChannelHealthStatus;
  quarantineReason: string;
  quarantinedAt: number | null;
  allowResale: boolean;
  allowPrivateTarget: boolean;
  upstreamChannelId: string | null;
  riskAcknowledgedAt: number | null;
  removeParams?: string[];
  promptCacheInjectMode?: PromptCacheInjectMode;
  isResale: boolean;
  hopDepth?: number;
  resaleDepth?: number;
  createdAt: number;
  updatedAt: number;
  runtime?: ChannelRuntimeSnapshot;
  window5h?: ChannelWindowUsage;
}

export interface CreateChannelInput {
  name: string;
  providerPreset: ProviderPresetId;
  providerLabel?: string;
  baseUrl: string;
  apiKey?: string;
  apiKeys?: string[];
  authType?: AuthType;
  authHeaderName?: string;
  upstreamModel?: string;
  modelPatterns?: string[];
  protocols: ChannelProtocol[];
  endpointOverrides?: EndpointOverrides;
  extraHeaders?: Record<string, string>;
  channelGroup?: string;
  modelMap?: Record<string, string>;
  quotaProbeType?: QuotaProbeType;
  lowBalanceGuardCny?: number | null;
  tier?: number;
  weight?: number;
  maxConcurrency?: number;
  rpmLimit?: number | null;
  quotaGuardPercent?: number | null;
  healthProbePath?: string;
  healthProbeExpectedStatus?: string;
  enabled?: boolean;
  notes?: string;
  ownerMerchantId?: string;
  visibility?: ChannelVisibility;
  sourceType?: ChannelSourceType;
  merchantMultiplier?: number;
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
  protectionPolicy?: PartialSubscriptionProtectionPolicy;
  allowResale?: boolean;
  allowPrivateTarget?: boolean;
  upstreamChannelId?: string | null;
  riskAcknowledgedAt?: number | null;
  removeParams?: string[];
  promptCacheInjectMode?: PromptCacheInjectMode;
}

export interface UpdateChannelInput {
  name?: string;
  providerPreset?: ProviderPresetId;
  providerLabel?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeys?: string[];
  clearApiKey?: boolean;
  /** Emergency revoke: immediately drop removed keys instead of preserving them in `retiringApiKeys` for in-flight media polling. */
  forceRevokeRemovedKeys?: boolean;
  authType?: AuthType;
  authHeaderName?: string;
  upstreamModel?: string;
  modelPatterns?: string[];
  protocols?: ChannelProtocol[];
  endpointOverrides?: EndpointOverrides;
  extraHeaders?: Record<string, string>;
  channelGroup?: string;
  modelMap?: Record<string, string>;
  quotaProbeType?: QuotaProbeType;
  lowBalanceGuardCny?: number | null;
  tier?: number;
  weight?: number;
  maxConcurrency?: number;
  rpmLimit?: number | null;
  quotaGuardPercent?: number | null;
  healthProbePath?: string;
  healthProbeExpectedStatus?: string;
  enabled?: boolean;
  notes?: string;
  ownerMerchantId?: string;
  visibility?: ChannelVisibility;
  sourceType?: ChannelSourceType;
  merchantMultiplier?: number;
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
  protectionPolicy?: PartialSubscriptionProtectionPolicy;
  allowResale?: boolean;
  allowPrivateTarget?: boolean;
  upstreamChannelId?: string | null;
  riskAcknowledgedAt?: number | null;
  removeParams?: string[];
  promptCacheInjectMode?: PromptCacheInjectMode;
}

export interface ChannelRow extends Record<string, unknown> {
  id: string;
  name: string;
  provider_preset: string;
  provider_label: string;
  base_url: string;
  api_key_enc: string;
  api_keys_enc_json?: string;
  retiring_api_keys_enc_json?: string;
  auth_type: string;
  auth_header_name: string;
  upstream_model: string;
  model_patterns_json?: string;
  protocols_json: string;
  endpoint_overrides_json: string;
  extra_headers_json: string;
  channel_group?: string;
  model_map_json?: string;
  quota_probe_type?: string;
  low_balance_guard_cny?: number | null;
  tier: number;
  weight: number;
  max_concurrency: number;
  rpm_limit: number | null;
  quota_guard_percent: number | null;
  health_probe_path?: string | null;
  health_probe_expected_status?: string | null;
  enabled: number;
  notes: string;
  owner_merchant_id?: string | null;
  visibility?: string | null;
  source_type?: string | null;
  merchant_multiplier?: number | null;
  reputation_score?: number | null;
  verification_status?: string | null;
  last_probed_at?: number | null;
  engine_type?: string | null;
  max_context_tokens?: number | null;
  concurrency_mode?: string | null;
  min_concurrency?: number | null;
  max_active_users?: number | null;
  active_user_idle_sec?: number | null;
  allowed_plan_codes_json?: string | null;
  allow_payg_access?: number | null;
  speed_tier?: string | null;
  keep_warm?: number | null;
  protection_policy_json?: string | null;
  health_status?: string | null;
  quarantine_reason?: string | null;
  quarantined_at?: number | null;
  allow_resale?: number | null;
  allow_private_target?: number | null;
  upstream_channel_id?: string | null;
  risk_acknowledged_at?: number | null;
  remove_params_json?: string | null;
  prompt_cache_inject_mode?: string | null;
  created_at: number;
  updated_at: number;
}

export interface MemberRecord {
  id: string;
  name: string;
  enabled: boolean;
  dailyCostLimitCny: number | null;
  totalCostLimitCny: number | null;
  monthlyCostLimitCny: number | null;
  enforceDailyCostLimit: boolean;
  enforceTotalCostLimit: boolean;
  enforceMonthlyCostLimit: boolean;
  rpmLimit: number | null;
  tpmLimit: number | null;
  usedCostCny: number;
  usedTokens: number;
  usedRequests: number;
  earnedCny: number;
  lockedCny: number;
  promoCreditCny: number;
  promoUsedCny: number;
  withdrawableEarnedCny: number;
  withdrawalLockedCny: number;
  allowedGroups: string[];
  allowedModels: string[];
  allowedSourceTypes: ChannelSourceType[];
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export interface MerchantLookupInfo {
  id: string;
  name: string;
  ownerUserId: string;
  ownerWalletId: string | null;
  status: 'active' | 'suspended';
  commissionRate: number | null;
  reputationScore: number;
  depositBalanceCny: number;
  requiredDepositCny: number;
  pendingEarningCny: number;
  settlementDelayDays: number;
  settlementFrozen: boolean;
}

export interface ChannelBillingHopSnapshot {
  channelId: string;
  merchantId: string;
  ownerWalletId: string | null;
  multiplier: number;
  commissionRate: number | null;
  settlementDelayDays: number;
}

export interface BillingHopLogRecord {
  hop: number;
  channelId: string | null;
  merchantId: string;
  grossCny: number;
  costCny: number;
  merchantEarningCny: number;
  platformCommissionCny: number;
}

export interface ChannelBillingSnapshot {
  channelId: string;
  ownerMerchantId: string;
  merchantMultiplier: number;
  commissionRate: number | null;
  ownerWalletId: string | null;
  settlementDelayDays?: number;
  sourceType: ChannelSourceType;
  tier?: number;
  servedChannelId?: string;
  underlyingMerchantId?: string;
  hops?: ChannelBillingHopSnapshot[];
}

export interface PublicMemberView extends MemberRecord {
  spendableCny: number | null;
  keyCount: number;
  todayTokens: number;
  todayRequests: number;
  todayEstimatedCostCny: number;
  todayInputTokens: number;
  todayCacheReadTokens: number;
  todayCacheHitRate: number;
  inputTokens7d: number;
  cacheReadTokens7d: number;
  cacheHitRate7d: number;
  cacheHitSpark7d: number[];
}

export interface CreateMemberInput {
  name: string;
  enabled?: boolean;
  dailyCostLimitCny?: number | null;
  totalCostLimitCny?: number | null;
  monthlyCostLimitCny?: number | null;
  enforceDailyCostLimit?: boolean;
  enforceTotalCostLimit?: boolean;
  enforceMonthlyCostLimit?: boolean;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  allowedGroups?: string[];
  allowedModels?: string[];
  allowedSourceTypes?: ChannelSourceType[];
  notes?: string;
}

export interface UpdateMemberInput {
  name?: string;
  enabled?: boolean;
  dailyCostLimitCny?: number | null;
  totalCostLimitCny?: number | null;
  monthlyCostLimitCny?: number | null;
  enforceDailyCostLimit?: boolean;
  enforceTotalCostLimit?: boolean;
  enforceMonthlyCostLimit?: boolean;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  allowedGroups?: string[];
  allowedModels?: string[];
  allowedSourceTypes?: ChannelSourceType[];
  notes?: string;
}

export type QuotaAdjustmentTargetType = 'api_key' | 'member';

export type QuotaAdjustmentAction = 'adjust' | 'reset_used' | 'limit_change';

export interface QuotaAdjustmentRecord {
  id: string;
  createdAt: number;
  targetType: QuotaAdjustmentTargetType;
  targetId: string;
  targetName: string;
  action: QuotaAdjustmentAction;
  deltaTotalLimitCny: number | null;
  deltaUsedCostCny: number | null;
  beforeTotalLimitCny: number | null;
  afterTotalLimitCny: number | null;
  beforeUsedCostCny: number;
  afterUsedCostCny: number;
  actorUserId: string | null;
  note: string;
}

export interface ListQuotaAdjustmentsOptions {
  targetType?: QuotaAdjustmentTargetType;
  targetId?: string;
  limit?: number;
}

export interface QuotaAdjustmentRow extends Record<string, unknown> {
  id: string;
  created_at: number;
  target_type: string;
  target_id: string;
  target_name: string;
  action: string;
  delta_total_limit_cny: number | null;
  delta_used_cost_cny: number | null;
  before_total_limit_cny: number | null;
  after_total_limit_cny: number | null;
  before_used_cost_cny: number;
  after_used_cost_cny: number;
  actor_user_id?: string | null;
  note: string;
}

export interface AdjustUsageInput {
  addTotalLimitCny?: number;
  setUsedCostCny?: number;
  addUsedCostCny?: number;
  resetUsed?: boolean;
  actorUserId?: string | null;
  note?: string;
}

export class InvalidUsageAdjustmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidUsageAdjustmentError';
  }
}

export interface MemberRow extends Record<string, unknown> {
  id: string;
  name: string;
  enabled: number;
  daily_cost_limit_cny: number | null;
  total_cost_limit_cny: number | null;
  monthly_cost_limit_cny?: number | null;
  enforce_daily_cost_limit: number;
  enforce_total_cost_limit: number;
  enforce_monthly_cost_limit?: number;
  rpm_limit?: number | null;
  tpm_limit?: number | null;
  used_cost_cny: number;
  used_tokens: number;
  used_requests: number;
  earned_cny?: number;
  locked_cny?: number;
  promo_credit_cny?: number;
  promo_used_cny?: number;
  withdrawable_earned_cny?: number;
  withdrawal_locked_cny?: number;
  allowed_groups_json: string;
  allowed_models_json: string;
  allowed_source_types_json?: string;
  notes: string;
  created_at: number;
  updated_at: number;
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  enabled: boolean;
  memberId: string | null;
  ownerUserId: string | null;
  orgId?: string | null;
  orgProjectId?: string | null;
  dailyTokenSoftLimit: number | null;
  dailyCostSoftLimitCny: number | null;
  totalCostLimitCny: number | null;
  monthlyCostLimitCny: number | null;
  enforceDailyTokenLimit: boolean;
  enforceDailyCostLimit: boolean;
  enforceTotalCostLimit: boolean;
  enforceMonthlyCostLimit: boolean;
  scopes: string[];
  usedCostCny: number;
  usedTokens: number;
  usedRequests: number;
  priceMultiplier: number;
  expiresAt: number | null;
  maxConcurrency: number | null;
  rpmLimit: number | null;
  tpmLimit: number | null;
  allowedModels: string[];
  allowedGroups: string[];
  allowedSourceTypes: ChannelSourceType[];
  allowedIps: string[];
  modelAliases: Record<string, string>;
  exposeUpstreamQuota: boolean;
  lastUsedAt: number | null;
  createdAt: number;
}

export interface CreateApiKeyInput {
  name: string;
  memberId?: string | null;
  ownerUserId?: string | null;
  orgId?: string | null;
  orgProjectId?: string | null;
  dailyTokenSoftLimit?: number | null;
  dailyCostSoftLimitCny?: number | null;
  totalCostLimitCny?: number | null;
  monthlyCostLimitCny?: number | null;
  enforceDailyTokenLimit?: boolean;
  enforceDailyCostLimit?: boolean;
  enforceTotalCostLimit?: boolean;
  enforceMonthlyCostLimit?: boolean;
  scopes?: string[];
  priceMultiplier?: number;
  expiresAt?: number | null;
  maxConcurrency?: number | null;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  allowedModels?: string[];
  allowedGroups?: string[];
  allowedSourceTypes?: ChannelSourceType[];
  allowedIps?: string[];
  modelAliases?: Record<string, string>;
  exposeUpstreamQuota?: boolean;
}

export interface UpdateApiKeyInput {
  name?: string;
  enabled?: boolean;
  memberId?: string | null;
  ownerUserId?: string | null;
  orgId?: string | null;
  orgProjectId?: string | null;
  dailyTokenSoftLimit?: number | null;
  dailyCostSoftLimitCny?: number | null;
  totalCostLimitCny?: number | null;
  monthlyCostLimitCny?: number | null;
  enforceDailyTokenLimit?: boolean;
  enforceDailyCostLimit?: boolean;
  enforceTotalCostLimit?: boolean;
  enforceMonthlyCostLimit?: boolean;
  scopes?: string[];
  priceMultiplier?: number;
  expiresAt?: number | null;
  maxConcurrency?: number | null;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  allowedModels?: string[];
  allowedGroups?: string[];
  allowedSourceTypes?: ChannelSourceType[];
  allowedIps?: string[];
  modelAliases?: Record<string, string>;
  exposeUpstreamQuota?: boolean;
}

export interface PublicApiKeyView {
  id: string;
  name: string;
  keyPrefix: string;
  enabled: boolean;
  memberId: string | null;
  memberName: string | null;
  ownerUserId: string | null;
  orgId?: string | null;
  orgProjectId?: string | null;
  dailyTokenSoftLimit: number | null;
  dailyCostSoftLimitCny: number | null;
  totalCostLimitCny: number | null;
  monthlyCostLimitCny: number | null;
  enforceDailyTokenLimit: boolean;
  enforceDailyCostLimit: boolean;
  enforceTotalCostLimit: boolean;
  enforceMonthlyCostLimit: boolean;
  scopes: string[];
  usedCostCny: number;
  usedTokens: number;
  usedRequests: number;
  totalEstimatedCostCny: number;
  priceMultiplier: number;
  expiresAt: number | null;
  maxConcurrency: number | null;
  rpmLimit: number | null;
  tpmLimit: number | null;
  allowedModels: string[];
  allowedGroups: string[];
  allowedSourceTypes: ChannelSourceType[];
  allowedIps: string[];
  modelAliases: Record<string, string>;
  exposeUpstreamQuota: boolean;
  activeConcurrency?: number;
  rpmCurrent?: number;
  lastUsedAt: number | null;
  createdAt: number;
  todayTokens: number;
  todayRequests: number;
  todayEstimatedCostCny: number;
  todayPaygCostCny: number;
  totalTokens: number;
  totalRequests: number;
  todayInputTokens: number;
  todayCacheReadTokens: number;
  todayCacheHitRate: number;
  inputTokens7d: number;
  cacheReadTokens7d: number;
  cacheHitRate7d: number;
  cacheHitSpark7d: number[];
}

export interface ApiKeyRow extends Record<string, unknown> {
  id: string;
  name: string;
  key_hash: string;
  key_prefix: string;
  enabled: number;
  member_id?: string | null;
  owner_user_id?: string | null;
  org_id?: string | null;
  org_project_id?: string | null;
  daily_token_soft_limit: number | null;
  daily_cost_soft_limit_cny?: number | null;
  total_cost_limit_cny?: number | null;
  monthly_cost_limit_cny?: number | null;
  enforce_daily_token_limit: number;
  enforce_daily_cost_limit?: number;
  enforce_total_cost_limit?: number;
  enforce_monthly_cost_limit?: number;
  scopes_json?: string;
  used_cost_cny?: number;
  used_tokens?: number;
  used_requests?: number;
  price_multiplier?: number;
  expires_at?: number | null;
  max_concurrency: number | null;
  rpm_limit: number | null;
  tpm_limit?: number | null;
  allowed_models_json?: string;
  allowed_groups_json?: string;
  allowed_source_types_json?: string;
  allowed_ips_json?: string;
  model_aliases_json?: string;
  expose_upstream_quota?: number;
  last_used_at: number | null;
  created_at: number;
}

export type RequestOutcome =
  | 'success'
  | 'failover_success'
  | 'error'
  | 'client_aborted'
  | 'stream_interrupted';

export interface AttemptTraceItem {
  attempt: number;
  channelId: string;
  channelName: string;
  upstreamProtocol: string;
  upstreamModel?: string;
  statusCode: number;
  latencyMs: number;
  ok: boolean;
  error: string;
}

export interface RequestLogInput {
  id?: string;
  apiKeyId: string | null;
  channelId: string | null;
  orgId?: string | null;
  orgProjectId?: string | null;
  ownerUserId?: string | null;
  walletMemberId?: string | null;
  priceMultiplier?: number | null;
  byokChannelId?: string | null;
  clientProtocol: ChannelProtocol;
  upstreamProtocol: string;
  translated: boolean;
  requestModel: string;
  upstreamModel: string;
  stream: boolean;
  statusCode: number;
  outcome: RequestOutcome;
  attempts: number;
  stickyHit: boolean;
  ttftMs: number | null;
  durationMs: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  requestUnits?: number;
  platformInputTokens?: number;
  platformOutputTokens?: number;
  usageAuditStatus?: UsageAuditStatus;
  costCny?: number;
  merchantId?: string | null;
  merchantEarningCny?: number;
  platformCommissionCny?: number;
  servedChannelId?: string | null;
  underlyingMerchantId?: string | null;
  channelSnapshot?: ChannelBillingSnapshot | null;
  errorSummary?: string;
  attemptTrace?: AttemptTraceItem[];
}

export interface RequestLogView {
  id: string;
  createdAt: number;
  apiKeyId: string | null;
  apiKeyName: string | null;
  channelId: string | null;
  channelName: string | null;
  servedChannelId?: string | null;
  underlyingMerchantId?: string | null;
  billingHops?: BillingHopLogRecord[];
  clientProtocol: string;
  upstreamProtocol: string;
  translated: boolean;
  requestModel: string;
  upstreamModel: string;
  stream: boolean;
  statusCode: number;
  outcome: string;
  attempts: number;
  stickyHit: boolean;
  ttftMs: number | null;
  durationMs: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  platformInputTokens: number;
  platformOutputTokens: number;
  usageAuditStatus: UsageAuditStatus;
  costCny: number;
  merchantId: string | null;
  merchantEarningCny: number;
  platformCommissionCny: number;
  errorSummary: string;
  errorGuide?: FlashErrorGuide | null;
  attemptTrace: AttemptTraceItem[];
}

export interface DesensitizedUserLogView {
  id: string;
  createdAt: number;
  apiKeyId: string | null;
  apiKeyName: string | null;
  sourceType: ChannelSourceType | null;
  clientProtocol: string;
  requestModel: string;
  stream: boolean;
  statusCode: number;
  outcome: string;
  attempts: number;
  stickyHit: boolean;
  ttftMs: number | null;
  durationMs: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  platformInputTokens: number;
  platformOutputTokens: number;
  usageAuditStatus: UsageAuditStatus;
  costCny: number;
  isResale: boolean;
  resolvedModel?: string | null;
  offPeakApplied?: boolean;
  priceMultiplier?: number;
  errorSummary: string;
  errorGuide?: FlashErrorGuide | null;
}

export interface UserConsumptionBucket {
  paygCostCny: number;
  paidCostCny: number;
  generalPromoCostCny: number;
  planCostCny: number;
  couponCostCny: number;
  totalCostCny: number;
}

export interface UserConsumptionBreakdown {
  today: UserConsumptionBucket;
  total: UserConsumptionBucket;
}

export interface UserUsageSummary {
  todayRequests: number;
  todayTokens: number;
  todayCostCny: number;
  totalRequests: number;
  totalTokens: number;
  totalCostCny: number;
  avgTtftMs24h: number | null;
  breakdown?: UserConsumptionBreakdown;
}

export interface TodayKeyUsageCacheEntry {
  dayStartMs: number;
  settingsVersion: number;
  tokens: number;
  rawEstimatedCostCny: number;
  rawPaygCostCny: number;
}

export interface TodayMemberUsageCacheEntry {
  dayStartMs: number;
  settingsVersion: number;
  tokens: number;
  requests: number;
  rawEstimatedCostCny: number;
  rawPaygCostCny: number;
}

export type PreparedStmt = ReturnType<FlashDatabase['raw']['prepare']>;

export interface AdminKeyRecord {
  id: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  scopes: string[];
  expiresAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
  createdByUserId: string | null;
  enabled: boolean;
}

export interface AdminKeyRow extends Record<string, unknown> {
  id: string;
  name: string;
  key_hash: string;
  key_prefix: string;
  scopes_json?: string;
  expires_at?: number | null;
  last_used_at?: number | null;
  created_at: number;
  created_by_user_id?: string | null;
  enabled: number;
}

export interface CreateAdminKeyInput {
  name: string;
  scopes?: string[];
  expiresAt?: number | null;
  createdByUserId?: string | null;
}

export interface PublicAdminKeyView {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  expiresAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
  createdByUserId: string | null;
  enabled: boolean;
}
