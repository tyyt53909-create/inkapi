import type {
  ActiveAnnouncementView,
  AnnouncementHistoryItem,
  SystemAnnouncementSettings,
  UserAlertSettingsView,
  UserAnnouncementItem,
} from './v015-types';
import type {
  BalanceMeter,
  ChannelHealthStatus,
  ChannelPayload,
  ChannelRuntimeSnapshot,
  ChannelSourceType,
  ChannelView,
  ChannelWindowUsage,
  ConcurrencyMode,
  FeatureFlagsSettings,
  MerchantOnboardingMode,
  ProviderPresetId,
  QuotaProbeType,
  RedeemCodeKind,
  RegistrationMode,
  SelfHostedEngineType,
  UsageAuditStatus,
} from './channel-types';

export interface MemberView {
  id: string;
  name: string;
  enabled: boolean;
  dailyCostLimitCny: number | null;
  totalCostLimitCny: number | null;
  monthlyCostLimitCny: number | null;
  enforceDailyCostLimit: boolean;
  enforceTotalCostLimit: boolean;
  enforceMonthlyCostLimit: boolean;
  usedCostCny: number;
  earnedCny?: number;
  spendableCny?: number | null;
  usedTokens: number;
  usedRequests: number;
  allowedGroups: string[];
  allowedModels: string[];
  allowedSourceTypes?: ChannelSourceType[];
  notes: string;
  createdAt: number;
  updatedAt: number;
  keyCount: number;
  todayTokens: number;
  todayRequests: number;
  todayEstimatedCostCny: number;
  todayInputTokens?: number;
  todayCacheReadTokens?: number;
  todayCacheHitRate?: number;
  inputTokens7d?: number;
  cacheReadTokens7d?: number;
  cacheHitRate7d?: number;
  cacheHitSpark7d?: number[];
}

export interface CreateMemberPayload {
  name: string;
  enabled?: boolean;
  dailyCostLimitCny?: number | null;
  totalCostLimitCny?: number | null;
  monthlyCostLimitCny?: number | null;
  enforceDailyCostLimit?: boolean;
  enforceTotalCostLimit?: boolean;
  enforceMonthlyCostLimit?: boolean;
  allowedGroups?: string[];
  allowedModels?: string[];
  allowedSourceTypes?: ChannelSourceType[];
  notes?: string;
}

export type UpdateMemberPayload = Partial<CreateMemberPayload>;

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
  note: string;
}

export interface AdjustUsagePayload {
  addTotalLimitCny?: number;
  setUsedCostCny?: number;
  addUsedCostCny?: number;
  resetUsed?: boolean;
  note?: string;
}

export interface ApiKeyView {
  id: string;
  name: string;
  keyPrefix: string;
  enabled: boolean;
  memberId: string | null;
  memberName: string | null;
  dailyTokenSoftLimit: number | null;
  dailyCostSoftLimitCny?: number | null;
  totalCostLimitCny: number | null;
  enforceDailyTokenLimit: boolean;
  enforceDailyCostLimit?: boolean;
  enforceTotalCostLimit: boolean;
  monthlyCostLimitCny?: number | null;
  enforceMonthlyCostLimit?: boolean;
  scopes?: string[];
  usedCostCny: number;
  usedTokens: number;
  usedRequests: number;
  totalEstimatedCostCny: number;
  priceMultiplier: number;
  expiresAt: number | null;
  maxConcurrency: number | null;
  rpmLimit: number | null;
  tpmLimit?: number | null;
  allowedModels?: string[];
  allowedGroups: string[];
  allowedSourceTypes?: ChannelSourceType[];
  allowedIps?: string[];
  modelAliases?: Record<string, string>;
  exposeUpstreamQuota: boolean;
  activeConcurrency?: number;
  rpmCurrent?: number;
  lastUsedAt: number | null;
  createdAt: number;
  todayTokens: number;
  todayRequests: number;
  todayEstimatedCostCny?: number;
  todayPaygCostCny?: number;
  todayInputTokens?: number;
  todayCacheReadTokens?: number;
  todayCacheHitRate?: number;
  inputTokens7d?: number;
  cacheReadTokens7d?: number;
  cacheHitRate7d?: number;
  cacheHitSpark7d?: number[];
  totalTokens: number;
  totalRequests: number;
}

export type BillingMode =
  | 'key_total'
  | 'member_total'
  | 'key_daily'
  | 'member_daily'
  | 'upstream_pool'
  | 'unlimited';

export interface DesensitizedUpstreamChannelQuota {
  id: string;
  name: string;
  providerLabel: string;
  channelGroup: string;
  tier: number;
  status: 'healthy' | 'cooldown' | 'quota_guarded';
  balance: BalanceMeter | null;
  rollingPercent: number | null;
  weeklyPercent: number | null;
  monthlyPercent: number | null;
  fetchedAt: number | null;
}

export interface UpstreamPoolQuotaSummary {
  totalUsd: number;
  usedUsd: number;
  remainingUsd: number;
  remainingCny: number;
  knownCount: number;
  finiteCount: number;
  unlimitedCount: number;
  totalChannels: number;
}

export interface EffectiveUsdSummary {
  hardLimitUsd: number;
  usedUsd: number;
  remainingUsd: number | null;
  unlimited: boolean;
  usdToCnyRate: number;
}

export interface KeyQuotaMemberSummary {
  id: string;
  name: string;
  enabled: boolean;
  dailyCostLimitCny: number | null;
  totalCostLimitCny: number | null;
  enforceDailyCostLimit: boolean;
  enforceTotalCostLimit: boolean;
  usedCostCny: number;
  earnedCny?: number;
  spendableCny?: number | null;
  usedTokens: number;
  usedRequests: number;
  todayTokens: number;
  todayRequests: number;
  todayCostCny: number;
  allowedGroups: string[];
  allowedModels: string[];
  isSharedWallet?: boolean;
  boundUserCount?: number;
}

export interface KeyQuotaReport {
  key: {
    id: string;
    name: string;
    keyPrefix: string;
    enabled: boolean;
    memberId: string | null;
    priceMultiplier: number;
    expiresAt: number | null;
    exposeUpstreamQuota: boolean;
    createdAt: number;
    lastUsedAt: number | null;
  };
  member: KeyQuotaMemberSummary | null;
  usage: {
    todayTokens: number;
    todayRequests: number;
    todayCostCny: number;
    totalTokens: number;
    totalRequests: number;
    totalCostCny: number;
  };
  limits: {
    dailyTokenLimit: number | null;
    enforceDailyTokenLimit: boolean;
    dailyCostLimitCny: number | null;
    enforceDailyCostLimit: boolean;
    totalCostLimitCny: number | null;
    enforceTotalCostLimit: boolean;
    remainingDailyCostCny: number | null;
    remainingTotalCostCny: number | null;
    memberDailyCostLimitCny: number | null;
    memberTotalCostLimitCny: number | null;
    memberRemainingDailyCostCny: number | null;
    memberRemainingTotalCostCny: number | null;
    expiresAt: number | null;
    allowedGroups: string[];
    effectiveGroups: string[];
    exposedModels: string[];
  };
  billingMode: BillingMode;
  effectiveUsd: EffectiveUsdSummary;
  upstreamPool: {
    exposed: boolean;
    summary: UpstreamPoolQuotaSummary | null;
    channels: DesensitizedUpstreamChannelQuota[];
  };
  generatedAt: number;
}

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

export interface RequestLogView {
  id: string;
  createdAt: number;
  apiKeyId: string | null;
  apiKeyName: string | null;
  channelId: string | null;
  channelName: string | null;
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
  platformInputTokens?: number;
  platformOutputTokens?: number;
  usageAuditStatus?: UsageAuditStatus;
  costCny?: number;
  merchantId?: string | null;
  merchantEarningCny?: number;
  platformCommissionCny?: number;
  errorSummary: string;
  attemptTrace?: AttemptTraceItem[];
}

export type WebhookProvider =
  | 'generic'
  | 'feishu'
  | 'dingtalk'
  | 'telegram'
  | 'discord';

export interface WebhookSettings {
  enabled: boolean;
  provider: WebhookProvider;
  url: string;
  telegramChatId: string;
  minIntervalSec: number;
  events: {
    allUnavailable: boolean;
    fallbackTier: boolean;
    channelCooldown: boolean;
    quotaGuard: boolean;
    budgetAlert?: boolean;
    channelErrorRate?: boolean;
    channelQuarantined?: boolean;
    channelRiskWarning?: boolean;
  };
}

export interface ModelPricingRule {
  pattern: string;
  label: string;
  inputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM?: number;
  outputPerM: number;
  perRequestCny?: number;
  offPeakDiscount: boolean;
}

export interface DailyReportSettings {
  enabled: boolean;
  timeHHMM: string;
  lastSentDate: string;
}

export interface AlertThresholdSettings {
  keyDailyCostCny: number | null;
  channelErrorRatePercent: number;
  channelErrorWindowMin: number;
  channelErrorMinSamples: number;
  dailyCostSurgePct: number;
}

export interface MagpieSyncSettings {
  enabled: boolean;
  intervalMin: number;
  lastSyncedAt: number | null;
}

export interface AdaptiveRoutingSettings {
  enabled: boolean;
  slowP95Ms: number;
  minSamples: number;
  minWeightFactor: number;
}

export interface RelayQuotaSettings {
  usdToCnyRate: number;
  publicQuotaPageEnabled: boolean;
  exposeUpstreamPoolByDefault: boolean;
}

export interface WebhookDeliveryRecord {
  at: number;
  event: string;
  title: string;
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  error: string;
}

export interface CreditsSettings {
  unitName: string;
  perCny: number;
  rechargeCreditsPerCny?: number;
  saleCreditsPerCny?: number;
  upstreamUsdToCnyRate?: number;
  rateVersion?: number;
  roundingMode?: 'half_up' | 'floor' | 'ceil';
}

export interface VerificationSettings {
  enabled: boolean;
  tokenAuditEnabled: boolean;
  dailyBudgetCny: number;
  defaultDepositCny: number;
  defaultSettlementDelayDays: number;
  maxSingleCompensationCny: number;
  maxDailyUserMerchantCompensationCny: number;
  inflationDriftThresholdPct: number;
  inflationCapMultiplier: number;
  inflationFraudThresholdPct: number;
  inflationFraudMinDeltaTokens: number;
  inflationHourlyStrikeLimit: number;
}

export interface ObservabilitySettings {
  metricsEnabled: boolean;
  metricsBearerToken: string;
}

export interface PrivacyRedactionSettings {
  enabled: boolean;
  restoreInResponse: boolean;
  skipSelfHosted: boolean;
  redactApiKeys: boolean;
  redactPrivateKeys: boolean;
  redactSecretsAndUrls: boolean;
  redactEmails: boolean;
  redactPhones: boolean;
  redactPrivateIps: boolean;
  customKeywords: string[];
}

export interface PrivacyRedactionMatchPreview {
  category:
    | 'PRIVKEY'
    | 'APIKEY'
    | 'SECRET'
    | 'EMAIL'
    | 'PHONE'
    | 'IP'
    | 'CUSTOM';
  placeholder: string;
  maskedPreview: string;
  occurrences: number;
}

export interface PrivacyRedactionTestResponse {
  redactedText: string;
  restoredText: string;
  redactedCount: number;
  uniqueSecretCount: number;
  matches: PrivacyRedactionMatchPreview[];
}

export type RoutingGroupStrategy =
  | 'ordered_fallback'
  | 'cost_first'
  | 'length_split';

export interface RoutingGroupRule {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  strategy: RoutingGroupStrategy;
  models: string[];
  shortPromptMaxChars: number;
  shortModel: string;
}

export interface MediaGatewaySettings {
  asyncTasksEnabled: boolean;
  syncProfileRoutingEnabled: boolean;
  nativeAsyncEnabled: boolean;
  videoEnabled: boolean;
  workerClaimingEnabled: boolean;
  requireVerifiedProfiles: boolean;
  publicBaseUrl: string;
  maxActiveImageTasksPerPrincipal: number;
  maxActiveVideoTasksPerPrincipal: number;
  maxGlobalOutboundSlots: number;
  maxPerChannelOutboundSlots: number;
}

export interface SystemSettings {
  publicModelId: string;
  modelAliases: string[];
  mapClaudeModels: boolean;
  stickyTtlSeconds: number;
  firstByteTimeoutMs: number;
  streamTimeoutMs: number;
  maxFailoverAttempts: number;
  logRetentionDays: number;
  platformCommissionRate?: number;
  registrationMode?: RegistrationMode;
  merchantOnboarding?: MerchantOnboardingMode;
  featureFlags?: Partial<FeatureFlagsSettings>;
  rechargeNotice?: string;
  credits?: CreditsSettings;
  verification?: VerificationSettings;
  observability?: ObservabilitySettings;
  announcement?: Partial<SystemAnnouncementSettings>;
  announcementHistory?: AnnouncementHistoryItem[];
  privacyRedaction?: PrivacyRedactionSettings;
  routingGroups?: RoutingGroupRule[];
  webhook?: WebhookSettings;
  modelPricing?: ModelPricingRule[];
  dailyReport?: DailyReportSettings;
  alertThresholds?: AlertThresholdSettings;
  magpieSync?: MagpieSyncSettings;
  adaptiveRouting?: AdaptiveRoutingSettings;
  relayQuota?: RelayQuotaSettings;
  media?: Partial<MediaGatewaySettings>;
}

export type MagpieSnapshotPayload = Record<string, unknown>;

export interface MagpieSnapshotSyncResult {
  ok: boolean;
  filePath: string;
  relativePath: string;
  generatedAt: string;
  generatedAtBeijing: string;
  bytes: number;
  syncedAt: number;
  snapshot?: MagpieSnapshotPayload;
}

export interface PlaygroundRunResult {
  ok: boolean;
  statusCode: number;
  channelName?: string;
  requestModel?: string;
  upstreamModel?: string;
  clientProtocol?: string;
  upstreamProtocol?: string;
  translated?: boolean;
  stickyHit?: boolean;
  ttftMs?: number;
  durationMs?: number;
  attempts?: number;
  attemptTrace: AttemptTraceItem[];
  replyPreview?: string;
  error?: string;
}

export type UserRole = 'operator' | 'user';
export type UserStatus = 'active' | 'disabled';
export type MerchantStatus = 'active' | 'suspended';

export interface LoginResponse {
  ok?: boolean;
  need2fa?: boolean;
  challengeId?: string;
  user?: AuthSessionUser;
}

export interface AuthSessionUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  walletMemberId: string | null;
  allowedSourceTypes?: ChannelSourceType[];
  merchantIds: string[];
  mustChangePassword: boolean;
  hasPassword?: boolean;
  email?: string | null;
  emailVerified?: boolean;
}

export interface AuthStatus {
  authenticated: boolean;
  passwordConfigured: boolean;
  passwordSource: 'env' | 'db' | 'none';
  loopbackBypass: boolean;
  isLoopback: boolean;
  publicQuotaPageEnabled?: boolean;
  registrationMode?: RegistrationMode;
  merchantOnboarding?: MerchantOnboardingMode;
  featureFlags?: FeatureFlagsSettings;
  user?: AuthSessionUser | null;
  credits?: CreditsSettings;
}

export interface UserView {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  walletMemberId: string | null;
  walletName?: string | null;
  mustChangePassword: boolean;
  createdAt: number;
  lastLoginAt: number | null;
}

export type CreateUserWalletPayload =
  | { mode: 'new'; name?: string; totalCostLimitCny?: number | null }
  | { mode: 'existing'; memberId: string };

export interface CreateUserPayload {
  username: string;
  displayName?: string;
  password: string;
  role: UserRole;
  wallet: CreateUserWalletPayload;
}

export interface UpdateUserPayload {
  displayName?: string;
  role?: UserRole;
  status?: UserStatus;
  walletMemberId?: string | null;
}

export interface MerchantView {
  id: string;
  ownerUserId: string;
  ownerUsername?: string;
  name: string;
  status: MerchantStatus;
  commissionRate: number | null;
  earnedTotalCny: number;
  reputationScore?: number;
  depositBalanceCny?: number;
  requiredDepositCny?: number;
  pendingEarningCny?: number;
  settlementDelayDays?: number;
  settlementFrozen?: boolean;
  notes: string;
  createdAt: number;
}

export interface CreateMerchantPayload {
  ownerUserId: string;
  name: string;
  commissionRate?: number | null;
  requiredDepositCny?: number;
  settlementDelayDays?: number;
  notes?: string;
}

export interface UpdateMerchantPayload {
  name?: string;
  status?: MerchantStatus;
  commissionRate?: number | null;
  requiredDepositCny?: number;
  settlementDelayDays?: number;
  settlementFrozen?: boolean;
  notes?: string;
}

export type ProbeVerdict = 'pass' | 'borderline' | 'fail' | 'network_error';

export interface VerificationProbeView {
  id: string;
  createdAt: number;
  channelId: string;
  channelName: string | null;
  merchantId: string;
  merchantName: string | null;
  triggerType: string;
  suiteMask: string;
  targetModel: string;
  verdict: ProbeVerdict;
  score: number;
  ttftMs: number | null;
  tpotMs: number | null;
  inputTokens: number;
  outputTokens: number;
  probeCostCny: number;
  evidence: {
    promptSummary?: string;
    expectedSummary?: string;
    outputPreview?: string;
    subScores?: Record<string, number>;
    notes?: string[];
    error?: string;
  };
}

export interface ReputationEventView {
  id: string;
  createdAt: number;
  merchantId: string;
  merchantName: string | null;
  channelId: string | null;
  channelName: string | null;
  eventType: string;
  penaltyPoints: number;
  refId: string | null;
  summary: string;
}

export interface VerificationProbesResponse {
  items: VerificationProbeView[];
  total: number;
  summary: {
    passRate7d: number | null;
    probeTotal7d: number;
    probeFailed7d: number;
    clampedRequests7d: number;
    openComplaints: number;
    todayBudgetSpentCny: number;
    dailyBudgetLimitCny: number;
    channelStatusCounts: Record<string, number>;
  };
  recentEvents: ReputationEventView[];
}

export interface MarketReputationItem {
  merchantId: string;
  merchantName: string;
  reputationScore: number;
  routeFactor: number;
  activeChannelCount: number;
  verifiedChannelCount: number;
  sourceTypes: ChannelSourceType[];
  probePassRate7d: number | null;
  probeCount7d: number;
  avgTtftMs7d: number | null;
  upheldComplaintCount30d: number;
  depositProtected: boolean;
}

export type ComplaintReasonCode =
  | 'suspected_fake_model'
  | 'garbled_or_truncated'
  | 'tool_call_broken'
  | 'billing_dispute';

export type ComplaintStatus =
  | 'open'
  | 'rejected'
  | 'upheld_refund_1x'
  | 'upheld_fraud_4x';

export interface ComplaintView {
  id: string;
  createdAt: number;
  requestId: string;
  complainantUserId: string;
  complainantUsername?: string;
  complainantWalletId: string;
  merchantId: string;
  merchantName?: string | null;
  channelId: string;
  channelName?: string | null;
  reasonCode: ComplaintReasonCode;
  userEvidence: string;
  requestSnapshot: {
    createdAt: number;
    requestModel: string;
    inputTokens: number;
    outputTokens: number;
    platformInputTokens: number;
    platformOutputTokens: number;
    usageAuditStatus: string;
    ttftMs: number | null;
    durationMs: number;
    outcome: string;
    costCny: number;
    merchantEarningCny: number;
    platformCommissionCny: number;
  };
  followupProbeId: string | null;
  followupProbe?: VerificationProbeView | null;
  channel24hReporterCount?: number;
  status: ComplaintStatus;
  resolvedByUserId: string | null;
  resolvedAt: number | null;
  resolutionNote: string;
  refundCny: number;
  compensationCny: number;
}

export interface MerchantSettlementSummary {
  merchantId: string;
  merchantName: string;
  ownerUserId: string;
  ownerWalletId: string | null;
  walletSpendableCny: number | null;
  walletLockedCny: number;
  pendingEarningCny: number;
  frozenEarningCny: number;
  depositBalanceCny: number;
  requiredDepositCny: number;
  settlementDelayDays: number;
  settlementFrozen: boolean;
  reputationScore: number;
  enabledPublicChannelCount: number;
  openComplaintCount: number;
  upcomingCalendar: Array<{
    date: string;
    holdCount: number;
    amountCny: number;
  }>;
}

export interface MeWalletSummary {
  id: string;
  name: string;
  enabled?: boolean;
  dailyCostLimitCny?: number | null;
  totalCostLimitCny: number | null;
  enforceDailyCostLimit?: boolean;
  enforceTotalCostLimit?: boolean;
  usedCostCny: number;
  earnedCny: number;
  spendableCny: number | null;
  spendableCredits?: number | null;
  spendableCreditsMicro?: number | null;
  paidCredits?: number | null;
  paidCreditsMicro?: number | null;
  promoCredits?: number | null;
  promoCreditsMicro?: number | null;
  migrationStatus?: string;
  todayCostCny?: number;
  todayTokens?: number;
  todayRequests?: number;
  allowedGroups?: string[];
  allowedModels?: string[];
  allowedSourceTypes?: ChannelSourceType[];
}

export interface MeConsumptionBucket {
  paygCostCny: number;
  paidCostCny: number;
  generalPromoCostCny: number;
  planCostCny: number;
  couponCostCny: number;
  totalCostCny: number;
}

export interface MeConsumptionBreakdown {
  today: MeConsumptionBucket;
  total: MeConsumptionBucket;
}

export interface MeUsageSummary {
  todayRequests: number;
  todayTokens: number;
  todayCostCny: number;
  totalRequests: number;
  totalTokens: number;
  totalCostCny: number;
  avgTtftMs24h: number | null;
  breakdown?: MeConsumptionBreakdown;
}

export type MerchantApplicationStatus = 'pending' | 'approved' | 'rejected';

export interface MerchantApplicationView {
  id: string;
  userId: string;
  proposedName: string;
  intro: string;
  plannedSourceTypes: ChannelSourceType[];
  riskAcknowledged: boolean;
  status: MerchantApplicationStatus;
  reviewNote: string;
  createdMerchantId: string | null;
  createdAt: number;
  reviewedAt: number | null;
}

export interface AdminMerchantApplicationView extends MerchantApplicationView {
  applicantUsername?: string;
  reviewedByUsername?: string | null;
}

export interface MeMerchantSummary {
  id: string;
  name: string;
  status: MerchantStatus;
  reputationScore: number;
  ownerUserId?: string;
  ownerUsername?: string;
  commissionRate?: number | null;
  earnedTotalCny?: number;
  depositBalanceCny?: number;
  requiredDepositCny?: number;
  pendingEarningCny?: number;
  settlementDelayDays?: number;
  settlementFrozen?: boolean;
  notes?: string;
  createdAt?: number;
}

export interface MeEntitlementsSummary {
  permanentCredits: number | null;
  permanentCreditsMicro: number | null;
  paidCredits: number | null;
  promoCredits: number | null;
  monthlyPlan: {
    subscriptionId: string;
    planCode: string;
    planName: string;
    planVersion: number;
    resourceTier: string;
    remainingCredits: number;
    monthlyLimitCredits: number;
    window5hCredits: number;
    dailyLimitCredits: number;
    expiresAt: number;
    autoFallbackWallet: boolean;
  } | null;
  coupons: {
    activeCount: number;
    totalRemainingCredits: number;
    items: Array<{
      id: string;
      label: string;
      remainingMicroCny: number;
      allowedModels: string[];
      allowedChannelGroups: string[];
      expiresAt: number | null;
      status: string;
    }>;
  };
}

export interface MeResponse {
  user: AuthSessionUser;
  wallet: MeWalletSummary | null;
  entitlements?: MeEntitlementsSummary;
  usageSummary?: MeUsageSummary;
  merchants?: MeMerchantSummary[];
  merchantApplication?: MerchantApplicationView | null;
  merchantOnboarding?: MerchantOnboardingMode;
  featureFlags?: FeatureFlagsSettings;
  exposedModels?: string[];
  publicModelId?: string;
  rechargeNotice?: string;
  credits?: CreditsSettings;
  privacyRedactionEnabled?: boolean;
  announcement?: ActiveAnnouncementView | null;
  announcements?: UserAnnouncementItem[];
  alerts?: UserAlertSettingsView;
}

export interface DesensitizedUserLogView {
  id: string;
  createdAt: number;
  apiKeyId: string | null;
  apiKeyName: string | null;
  sourceType: ChannelSourceType | null;
  isResale?: boolean;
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
  platformInputTokens?: number;
  platformOutputTokens?: number;
  usageAuditStatus?: UsageAuditStatus;
  costCny: number;
  errorSummary: string;
  resolvedModel?: string | null;
  priceMultiplier?: number | null;
  offPeakApplied?: boolean;
  cacheSavedCny?: number;
  bpeSavedTokens?: number;
  bpeSavedCny?: number;
  errorGuide?: {
    code?: string;
    title: string;
    explanation: string;
    actions: string[];
  } | null;
}

export interface UserLedgerItemView {
  id: string;
  createdAt: number;
  requestId: string | null;
  requestModel: string | null;
  accountType: LedgerAccountType | string;
  kind: LedgerEntryKind | string;
  amountCny: number;
  merchantId: string | null;
  merchantName: string | null;
  note: string;
}

export interface CreateSelfKeyPayload {
  name: string;
  dailyTokenSoftLimit?: number | null;
  dailyCostSoftLimitCny?: number | null;
  totalCostLimitCny?: number | null;
  enforceDailyTokenLimit?: boolean;
  enforceDailyCostLimit?: boolean;
  enforceTotalCostLimit?: boolean;
  expiresAt?: number | null;
  maxConcurrency?: number | null;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  allowedModels?: string[];
  allowedSourceTypes?: ChannelSourceType[];
  scopes?: string[];
}

export interface UpdateSelfKeyPayload extends Partial<CreateSelfKeyPayload> {
  enabled?: boolean;
}

export interface RedeemCodeView {
  id: string;
  code: string;
  kind: RedeemCodeKind;
  creditCny: number;
  maxUses: number;
  usedCount: number;
  expiresAt: number | null;
  enabled: boolean;
  note: string;
  createdByUserId: string | null;
  createdAt: number;
}

export interface RedeemCodeUsageView {
  id: string;
  codeId: string;
  codeSnapshot: string;
  userId: string;
  username: string | null;
  displayName: string | null;
  walletMemberId: string;
  creditCny: number;
  createdAt: number;
}

export type LedgerAccountType =
  | 'wallet'
  | 'api_key'
  | 'merchant'
  | 'merchant_pending'
  | 'merchant_deposit'
  | 'platform';
export type LedgerEntryKind =
  | 'usage_charge'
  | 'merchant_earning'
  | 'platform_commission'
  | 'platform_adjust'
  | 'adjust'
  | 'pending_settle'
  | 'deposit_lock'
  | 'deposit_unlock'
  | 'deposit_slash'
  | 'complaint_refund'
  | 'complaint_reversal'
  | 'complaint_commission_reversal'
  | 'fraud_compensation'
  | 'probe_expense';

export interface LedgerEntry {
  id: string;
  createdAt: number;
  requestId: string | null;
  accountType: LedgerAccountType | string;
  accountId: string;
  kind: LedgerEntryKind | string;
  amountCny: number;
  merchantId: string | null;
  hop: number;
  note: string;
}

export interface LedgerMerchantSummary {
  merchantId: string;
  merchantName: string;
  earningCny: number;
  commissionCny: number;
  requests: number;
}

export interface LedgerSummary {
  days: number;
  userChargeCny: number;
  merchantEarningCny: number;
  platformCommissionCny: number;
  platformAdjustCny: number;
  byMerchant: LedgerMerchantSummary[];
}

export interface HealthStatus {
  status: 'ok' | 'degraded';
  service: string;
  version: string;
  uptimeSec: number;
  db: 'ok' | 'error';
}

export interface ModelCostBreakdown {
  model: string;
  pricingLabel: string;
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  baselineCostCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
}

export interface SavingsBreakdown {
  baselineCostCny: number;
  cacheSavedCny: number;
  offPeakSavedCny: number;
  monthlySavedCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
  offPeakRequests: number;
  totalRequests: number;
  offPeakRequestRatio: number;
  byModel?: ModelCostBreakdown[];
}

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
  p50TtftMs?: number | null;
  p95TtftMs?: number | null;
  p99TtftMs?: number | null;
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
  p50TtftMs?: number | null;
  p95TtftMs?: number | null;
  p99TtftMs?: number | null;
  baselineCostCny: number;
  estimatedPaygCostCny: number;
  totalSavedCny: number;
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
  /** True Beijing month-to-date settled cost (backend-computed). */
  monthToDateCostCny?: number;
  daily: DailyTrendPoint[];
  byChannel: ChannelTrendRow[];
  byApiKey: ApiKeyTrendRow[];
  byModel: ModelCostBreakdown[];
  totals: {
    requests: number;
    successRate: number;
    totalTokens: number;
    cacheHitRate: number;
    p50TtftMs?: number | null;
    p95TtftMs?: number | null;
    p99TtftMs?: number | null;
    baselineCostCny: number;
    estimatedPaygCostCny: number;
    totalSavedCny: number;
  };
}

export interface ErrorCategoryRow {
  category: string;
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
    quarantinedChannels?: number;
  };
}

export interface OverviewStats {
  today: {
    requests: number;
    successRequests: number;
    successRate: number;
    failoverRequests: number;
    stickyHits: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens?: number;
    outputTokens: number;
    totalTokens: number;
    cacheHitRate: number;
    avgTtftMs: number | null;
    p50TtftMs?: number | null;
    p95TtftMs?: number | null;
    p99TtftMs?: number | null;
  };
  last7d: {
    requests: number;
    totalTokens: number;
    cacheHitRate: number;
  };
  savings?: {
    period: {
      currentPeriod: 'off_peak' | 'peak';
      discountLabel: string;
      windowLabel: string;
      nextSwitchInMinutes: number;
    };
    pricingNote: string;
    today: SavingsBreakdown;
    last7d: SavingsBreakdown;
  };
  runtime: {
    activeStickySessions: number;
    enabledChannels: number;
    totalChannels: number;
    coolingChannels: number;
    quarantinedChannels?: number;
  };
  hourly24h: Array<{
    timestamp: number;
    requests: number;
    tokens: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens: number;
    cacheHitRate?: number;
    avgTtftMs?: number | null;
    errors: number;
    costCny?: number;
    estimatedPaygCostCny?: number;
  }>;
  channels: Array<{
    id: string;
    name: string;
    providerPreset?: ProviderPresetId;
    providerLabel: string;
    channelGroup?: string;
    quotaProbeType?: QuotaProbeType;
    sourceType?: ChannelSourceType;
    engineType?: SelfHostedEngineType;
    concurrencyMode?: ConcurrencyMode;
    minConcurrency?: number;
    healthStatus?: ChannelHealthStatus;
    quarantineReason?: string;
    quarantinedAt?: number | null;
    tier: number;
    enabled: boolean;
    maxConcurrency: number;
    rpmLimit: number | null;
    quotaGuardPercent: number | null;
    runtime: ChannelRuntimeSnapshot;
    window5h: ChannelWindowUsage;
  }>;
  recentErrors: RequestLogView[];
}

export interface ConfigExportBundle {
  schemaVersion: number;
  appVersion: string;
  exportedAt: string;
  redacted: boolean;
  settings: SystemSettings;
  channels: Array<Record<string, unknown>>;
}

export interface ConfigImportResult {
  ok: boolean;
  dryRun: boolean;
  mode: 'merge' | 'replace';
  settings?: SystemSettings;
  summary: {
    willUpdateSettings: boolean;
    toCreate?: number;
    toUpdate?: number;
    toDelete?: number;
    created?: number;
    updated?: number;
    deleted?: number;
    preservedKeys: number;
    missingKeys: number;
  };
}

export interface UnlockedChannelAccessView {
  channelId: string;
  channelName: string;
  merchantName: string;
  sourceType: ChannelSourceType;
  visibility: 'team' | 'invite';
  isResale: boolean;
  grantType: 'team' | 'invite';
  grantedAt: number;
  models: string[];
}

export interface ChannelTeamGrantView {
  id: string;
  channelId: string;
  targetType: 'user' | 'wallet';
  targetMasked: string;
  note: string;
  createdAt: number;
}

export interface ChannelInviteView {
  id: string;
  channelId: string;
  code: string;
  maxUses: number;
  usedCount: number;
  expiresAt: number | null;
  enabled: boolean;
  note: string;
  createdAt: number;
}

export interface MerchantChannelView extends ChannelView {
  hopDepth?: number;
  upstreamChannelName?: string | null;
  upstreamMerchantName?: string | null;
  compoundUpstreamMultiplier?: number;
}

export type MerchantChannelPayload = Omit<ChannelPayload, 'ownerMerchantId'>;

export interface MerchantAnalyticsTrendPoint {
  date: string;
  requests: number;
  netEarningCny: number;
  grossCny: number;
}

export * from './domain-types-merchant';
