import {
  DEFAULT_ANNOUNCEMENT_SETTINGS,
  sanitizeAnnouncementHistory,
  sanitizeAnnouncementLinkUrl,
  sanitizeAnnouncementSettings,
  type SystemAnnouncementSettings,
  type AnnouncementHistoryItem,
} from './announcement-settings.js';
export * from './announcement-settings.js';
import {
  DEFAULT_SAFE_MODEL_PRICING,
  sanitizePricingRules,
  type ModelPricingRule,
} from '../../core/pricing.js';
import {
  DEFAULT_MODERATION_CONFIG,
  normalizeModerationConfig,
  type ModerationConfig,
} from '../../core/moderation.js';
import {
  DEFAULT_PRIVACY_REDACTION_CONFIG,
  normalizePrivacyRedactionConfig,
  type PrivacyRedactionConfig,
} from '../../core/privacy-redaction.js';
import {
  DEFAULT_CREDITS_SETTINGS,
  normalizeCreditsSettings,
  type CreditRoundingMode,
  type CreditsSettings,
} from './credits-settings.js';
import {
  DEFAULT_ROUTING_GROUPS,
  normalizeRoutingGroups,
  type RoutingGroupRule,
  type RoutingGroupStrategy,
} from '../../core/routing-groups.js';

export type { ModelPricingRule, RoutingGroupRule, RoutingGroupStrategy };
export type ModerationSettings = ModerationConfig;
export const DEFAULT_MODERATION_SETTINGS: ModerationSettings =
  DEFAULT_MODERATION_CONFIG;
export type PrivacyRedactionSettings = PrivacyRedactionConfig;
export const DEFAULT_PRIVACY_REDACTION_SETTINGS: PrivacyRedactionSettings =
  DEFAULT_PRIVACY_REDACTION_CONFIG;

export type WebhookProvider =
  | 'generic'
  | 'feishu'
  | 'dingtalk'
  | 'telegram'
  | 'discord';

export interface WebhookEventsSettings {
  allUnavailable: boolean;
  fallbackTier: boolean;
  channelCooldown: boolean;
  quotaGuard: boolean;
  budgetAlert: boolean;
  channelErrorRate: boolean;
  channelQuarantined: boolean;
}

export interface WebhookSettings {
  enabled: boolean;
  provider: WebhookProvider;
  url: string;
  telegramChatId: string;
  minIntervalSec: number;
  events: WebhookEventsSettings;
}

export interface DailyReportSettings {
  enabled: boolean;
  timeHHMM: string; // Beijing time HH:MM, e.g. "09:00"
  lastSentDate: string; // Beijing YYYY-MM-DD of last auto-sent report
}

export interface AlertThresholdSettings {
  keyDailyCostCny: number | null; // Global default soft budget alert per API key (CNY/day)
  channelErrorRatePercent: number; // Alert when channel error rate >= threshold in window
  channelErrorWindowMin: number; // Sliding window in minutes (default 60)
  channelErrorMinSamples: number; // Minimum requests in window before firing alert
  dailyCostSurgePct: number; // Alert when today cost rises >= threshold % vs yesterday (default 50)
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
  costQualityEnabled: boolean;
  costQualityAlpha: number;
  costQualityBeta: number;
  costQualityGamma: number;
}

export interface RelayQuotaSettings {
  usdToCnyRate: number;
  publicQuotaPageEnabled: boolean;
  exposeUpstreamPoolByDefault: boolean;
}

export type RegistrationMode = 'closed' | 'invite' | 'open';
export type MerchantOnboardingMode = 'closed' | 'approval' | 'open';

export interface FeatureFlagsSettings {
  multiHopResale: boolean;
  merchantSelfService: boolean;
  fraudArbitration3x: boolean;
  publicMarket: boolean;
}

export interface MediaGatewaySettings {
  /** Independent toggle for new async media task admission (/v1/images/{generations,edits}/async) */
  asyncTasksEnabled: boolean;
  /** Independent toggle for migrating sync /v1/images/{generations,edits} to M1 capability/spec pricing */
  syncProfileRoutingEnabled: boolean;
  /** Independent toggle for Sub2API native async tasks (does not block M5 image release) */
  nativeAsyncEnabled: boolean;
  /** Independent toggle for video tasks (M6, default OFF) */
  videoEnabled: boolean;
  /** Independent toggle for background worker claiming new tasks */
  workerClaimingEnabled: boolean;
  /** Require verifiedAt on ChannelMediaProfile before serving (default true) */
  requireVerifiedProfiles: boolean;
  /** Optional trusted public base URL for /media/t/{token} absolute links */
  publicBaseUrl: string;
  maxActiveImageTasksPerPrincipal: number;
  maxActiveVideoTasksPerPrincipal: number;
  maxGlobalOutboundSlots: number;
  maxPerChannelOutboundSlots: number;
}

export { DEFAULT_CREDITS_SETTINGS, type CreditRoundingMode, type CreditsSettings };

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

export interface ActiveHealthProbeSettings {
  enabled: boolean;
  intervalSec: number;
  idleThresholdSec: number;
  maxChannelsPerTick: number;
  consecutiveFailuresToCooldown: number;
}

export type EpaySignType = 'MD5' | 'RSA';

export type StripePaymentMethodType = 'card' | 'alipay' | 'wechat_pay';
export type AlipayOfficialProductMode = 'face_to_face' | 'page_pay';
export type WithdrawalMode = 'disabled' | 'manual_review' | 'api_payout';
export type WithdrawalPayoutMethod =
  | 'alipay'
  | 'wechat'
  | 'bank'
  | 'usdt'
  | 'stripe';

export interface EpayProviderSettings {
  enabled: boolean;
  apiBaseUrl: string;
  pid: string;
  keyEnc: string;
  publicKeyEnc: string;
  signType: EpaySignType;
  notifyUrl: string;
  returnUrl: string;
  methods: Array<'alipay' | 'wechat'>;
  feeRatePct: number;
}

export interface StripeProviderSettings {
  enabled: boolean;
  apiBaseUrl: string;
  publishableKey: string;
  secretKeyEnc: string;
  webhookSecretEnc: string;
  defaultCurrency: string;
  fxRateMicro: number;
  successUrl: string;
  cancelUrl: string;
  paymentMethods: StripePaymentMethodType[];
  feeRatePct: number;
}

export interface AlipayOfficialProviderSettings {
  enabled: boolean;
  apiBaseUrl: string;
  appId: string;
  privateKeyEnc: string;
  alipayPublicKeyEnc: string;
  productMode: AlipayOfficialProductMode;
  notifyUrl: string;
  returnUrl: string;
  feeRatePct: number;
}

export interface WechatOfficialProviderSettings {
  enabled: boolean;
  apiBaseUrl: string;
  mchId: string;
  appId: string;
  serialNo: string;
  privateKeyEnc: string;
  apiV3KeyEnc: string;
  platformPublicKeyEnc: string;
  platformPublicKeyId: string;
  notifyUrl: string;
  feeRatePct: number;
}

export interface ExternalShopSettings {
  enabled: boolean;
  shopName: string;
  shopUrl: string;
  guideText: string;
}

export interface WithdrawalPolicySettings {
  mode: WithdrawalMode;
  minAmountCny: number;
  feeRatePct: number;
  fixedFeeCny: number;
  cnSettlementDays: number;
  cardSettlementDays: number;
  allowedMethods: WithdrawalPayoutMethod[];
  requireKycNote: boolean;
}

export interface PaymentsSettings {
  epay: EpayProviderSettings;
  stripe: StripeProviderSettings;
  alipayOfficial: AlipayOfficialProviderSettings;
  wechatOfficial: WechatOfficialProviderSettings;
  externalShop: ExternalShopSettings;
  withdrawal: WithdrawalPolicySettings;
  epayOrderExpireMinutes: number;
  stripeOrderExpireMinutes: number;
  reconciliationIntervalMinutes: number;
}

export interface SecurityAuditLogItem {
  id: string;
  createdAt: number;
  actorUserId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  details: Record<string, unknown>;
}

export const PLATFORM_MERCHANT_ID = 'mch_platform';
export const BOOTSTRAP_ADMIN_USERNAME = 'admin';
export const LATEST_SCHEMA_VERSION = 16;

export const DEFAULT_WEBHOOK_SETTINGS: WebhookSettings = {
  enabled: false,
  provider: 'generic',
  url: '',
  telegramChatId: '',
  minIntervalSec: 600,
  events: {
    allUnavailable: true,
    fallbackTier: true,
    channelCooldown: false,
    quotaGuard: true,
    budgetAlert: true,
    channelErrorRate: true,
    channelQuarantined: true,
  },
};

export const DEFAULT_DAILY_REPORT_SETTINGS: DailyReportSettings = {
  enabled: false,
  timeHHMM: '09:00',
  lastSentDate: '',
};

export const DEFAULT_ALERT_THRESHOLD_SETTINGS: AlertThresholdSettings = {
  keyDailyCostCny: null,
  channelErrorRatePercent: 25,
  channelErrorWindowMin: 60,
  channelErrorMinSamples: 10,
  dailyCostSurgePct: 50,
};

export const DEFAULT_MAGPIE_SYNC_SETTINGS: MagpieSyncSettings = {
  enabled: false,
  intervalMin: 15,
  lastSyncedAt: null,
};

export const DEFAULT_ADAPTIVE_ROUTING_SETTINGS: AdaptiveRoutingSettings = {
  enabled: true,
  slowP95Ms: 3500,
  minSamples: 5,
  minWeightFactor: 0.25,
  costQualityEnabled: true,
  costQualityAlpha: 1.0,
  costQualityBeta: 0.6,
  costQualityGamma: 0.4,
};

function clampCostQualityWeight(
  raw: unknown,
  fallback: number,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.min(2, Math.round(raw * 100) / 100));
}

export const DEFAULT_RELAY_QUOTA_SETTINGS: RelayQuotaSettings = {
  usdToCnyRate: 7.2,
  publicQuotaPageEnabled: true,
  exposeUpstreamPoolByDefault: true,
};

export const DEFAULT_FEATURE_FLAGS_SETTINGS: FeatureFlagsSettings = {
  multiHopResale: false,
  merchantSelfService: false,
  fraudArbitration3x: false,
  publicMarket: false,
};

export const DEFAULT_MEDIA_GATEWAY_SETTINGS: MediaGatewaySettings = {
  asyncTasksEnabled: false,
  syncProfileRoutingEnabled: false,
  nativeAsyncEnabled: false,
  videoEnabled: false,
  workerClaimingEnabled: false,
  requireVerifiedProfiles: true,
  publicBaseUrl: '',
  maxActiveImageTasksPerPrincipal: 2,
  maxActiveVideoTasksPerPrincipal: 1,
  maxGlobalOutboundSlots: 4,
  maxPerChannelOutboundSlots: 4,
};

export const DEFAULT_VERIFICATION_SETTINGS: VerificationSettings = {
  enabled: true,
  tokenAuditEnabled: true,
  dailyBudgetCny: 10.0,
  defaultDepositCny: 50.0,
  defaultSettlementDelayDays: 7,
  maxSingleCompensationCny: 5.0,
  maxDailyUserMerchantCompensationCny: 10.0,
  inflationDriftThresholdPct: 12,
  inflationCapMultiplier: 1.1,
  inflationFraudThresholdPct: 30,
  inflationFraudMinDeltaTokens: 100,
  inflationHourlyStrikeLimit: 5,
};

export const DEFAULT_OBSERVABILITY_SETTINGS: ObservabilitySettings = {
  metricsEnabled: false,
  metricsBearerToken: '',
};

export const DEFAULT_ACTIVE_HEALTH_PROBE_SETTINGS: ActiveHealthProbeSettings = {
  enabled: true,
  intervalSec: 300,
  idleThresholdSec: 600,
  maxChannelsPerTick: 4,
  consecutiveFailuresToCooldown: 2,
};

export const DEFAULT_PAYMENTS_SETTINGS: PaymentsSettings = {
  epay: {
    enabled: false,
    apiBaseUrl: '',
    pid: '',
    keyEnc: '',
    publicKeyEnc: '',
    signType: 'MD5',
    notifyUrl: '',
    returnUrl: '',
    methods: ['alipay', 'wechat'],
    feeRatePct: 1.0,
  },
  stripe: {
    enabled: false,
    apiBaseUrl: 'https://api.stripe.com',
    publishableKey: '',
    secretKeyEnc: '',
    webhookSecretEnc: '',
    defaultCurrency: 'usd',
    fxRateMicro: 7_200_000,
    successUrl: '',
    cancelUrl: '',
    paymentMethods: ['card'],
    feeRatePct: 3.4,
  },
  alipayOfficial: {
    enabled: false,
    apiBaseUrl: 'https://openapi.alipay.com/gateway.do',
    appId: '',
    privateKeyEnc: '',
    alipayPublicKeyEnc: '',
    productMode: 'face_to_face',
    notifyUrl: '',
    returnUrl: '',
    feeRatePct: 0.6,
  },
  wechatOfficial: {
    enabled: false,
    apiBaseUrl: 'https://api.mch.weixin.qq.com',
    mchId: '',
    appId: '',
    serialNo: '',
    privateKeyEnc: '',
    apiV3KeyEnc: '',
    platformPublicKeyEnc: '',
    platformPublicKeyId: '',
    notifyUrl: '',
    feeRatePct: 0.6,
  },
  externalShop: {
    enabled: false,
    shopName: '',
    shopUrl: '',
    guideText: '',
  },
  withdrawal: {
    mode: 'disabled',
    minAmountCny: 100,
    feeRatePct: 1.0,
    fixedFeeCny: 0,
    cnSettlementDays: 7,
    cardSettlementDays: 21,
    allowedMethods: ['alipay', 'bank'],
    requireKycNote: true,
  },
  epayOrderExpireMinutes: 15,
  stripeOrderExpireMinutes: 30,
  reconciliationIntervalMinutes: 60,
};

export interface SystemSettings {
  publicModelId: string;
  modelAliases: string[];
  mapClaudeModels: boolean;
  stickyTtlSeconds: number;
  firstByteTimeoutMs: number;
  streamTimeoutMs: number;
  maxFailoverAttempts: number;
  logRetentionDays: number;
  webhook: WebhookSettings;
  modelPricing: ModelPricingRule[];
  dailyReport: DailyReportSettings;
  alertThresholds: AlertThresholdSettings;
  magpieSync: MagpieSyncSettings;
  adaptiveRouting: AdaptiveRoutingSettings;
  relayQuota: RelayQuotaSettings;
  platformCommissionRate: number;
  registrationMode: RegistrationMode;
  merchantOnboarding: MerchantOnboardingMode;
  featureFlags: FeatureFlagsSettings;
  rechargeNotice: string;
  credits: CreditsSettings;
  verification: VerificationSettings;
  observability: ObservabilitySettings;
  activeHealthProbe: ActiveHealthProbeSettings;
  announcement: SystemAnnouncementSettings;
  announcementHistory: AnnouncementHistoryItem[];
  privacyRedaction: PrivacyRedactionSettings;
  moderation: ModerationSettings;
  routingGroups: RoutingGroupRule[];
  payments: PaymentsSettings;
  media: MediaGatewaySettings;
}

export const DEFAULT_SYSTEM_SETTINGS: SystemSettings = {
  publicModelId: 'deepseek-v4.1-flash',
  modelAliases: ['deepseek-flash', 'deepseek-v4-flash'],
  mapClaudeModels: true,
  stickyTtlSeconds: 1800,
  firstByteTimeoutMs: 45_000,
  streamTimeoutMs: 600_000,
  maxFailoverAttempts: 3,
  logRetentionDays: 14,
  webhook: DEFAULT_WEBHOOK_SETTINGS,
  modelPricing: DEFAULT_SAFE_MODEL_PRICING,
  dailyReport: DEFAULT_DAILY_REPORT_SETTINGS,
  alertThresholds: DEFAULT_ALERT_THRESHOLD_SETTINGS,
  magpieSync: DEFAULT_MAGPIE_SYNC_SETTINGS,
  adaptiveRouting: DEFAULT_ADAPTIVE_ROUTING_SETTINGS,
  relayQuota: DEFAULT_RELAY_QUOTA_SETTINGS,
  platformCommissionRate: 0,
  registrationMode: 'closed',
  merchantOnboarding: 'closed',
  featureFlags: DEFAULT_FEATURE_FLAGS_SETTINGS,
  rechargeNotice: '',
  credits: DEFAULT_CREDITS_SETTINGS,
  verification: DEFAULT_VERIFICATION_SETTINGS,
  observability: DEFAULT_OBSERVABILITY_SETTINGS,
  activeHealthProbe: DEFAULT_ACTIVE_HEALTH_PROBE_SETTINGS,
  announcement: DEFAULT_ANNOUNCEMENT_SETTINGS,
  announcementHistory: [],
  privacyRedaction: DEFAULT_PRIVACY_REDACTION_SETTINGS,
  moderation: DEFAULT_MODERATION_SETTINGS,
  routingGroups: DEFAULT_ROUTING_GROUPS,
  payments: DEFAULT_PAYMENTS_SETTINGS,
  media: DEFAULT_MEDIA_GATEWAY_SETTINGS,
};

export const ADMIN_PASSWORD_SETTING_KEY = 'admin_password_hash';
export const WEBHOOK_HISTORY_SETTING_KEY = 'webhook_delivery_history';

export function cloneSystemSettings(settings: SystemSettings): SystemSettings {
  return {
    ...settings,
    modelAliases: [...settings.modelAliases],
    webhook: {
      ...settings.webhook,
      events: { ...settings.webhook.events },
    },
    modelPricing: settings.modelPricing.map((r) => ({ ...r })),
    dailyReport: { ...settings.dailyReport },
    alertThresholds: { ...settings.alertThresholds },
    magpieSync: { ...settings.magpieSync },
    adaptiveRouting: { ...settings.adaptiveRouting },
    relayQuota: { ...settings.relayQuota },
    featureFlags: { ...settings.featureFlags },
    credits: { ...settings.credits },
    verification: { ...settings.verification },
    observability: { ...settings.observability },
    activeHealthProbe: { ...settings.activeHealthProbe },
    announcement: { ...settings.announcement },
    announcementHistory: settings.announcementHistory.map((item) => ({ ...item })),
    privacyRedaction: {
      ...settings.privacyRedaction,
      customKeywords: [...settings.privacyRedaction.customKeywords],
    },
    moderation: {
      ...settings.moderation,
      blockedKeywords: [...settings.moderation.blockedKeywords],
      blockedPatterns: [...settings.moderation.blockedPatterns],
    },
    routingGroups: settings.routingGroups.map((g) => ({
      ...g,
      models: [...g.models],
    })),
    payments: {
      epay: {
        ...settings.payments.epay,
        methods: [...settings.payments.epay.methods],
      },
      stripe: {
        ...settings.payments.stripe,
        paymentMethods: [...settings.payments.stripe.paymentMethods],
      },
      alipayOfficial: {
        ...settings.payments.alipayOfficial,
      },
      wechatOfficial: {
        ...settings.payments.wechatOfficial,
      },
      externalShop: {
        ...settings.payments.externalShop,
      },
      withdrawal: {
        ...settings.payments.withdrawal,
        allowedMethods: [...settings.payments.withdrawal.allowedMethods],
      },
      epayOrderExpireMinutes: settings.payments.epayOrderExpireMinutes,
      stripeOrderExpireMinutes: settings.payments.stripeOrderExpireMinutes,
      reconciliationIntervalMinutes:
        settings.payments.reconciliationIntervalMinutes,
    },
    media: { ...settings.media },
  };
}

export function resolveSystemSettings(map: Map<string, unknown>): SystemSettings {
  const rawWebhook = map.get('webhook') as Partial<WebhookSettings> | undefined;
  const webhook: WebhookSettings = {
    enabled: Boolean(rawWebhook?.enabled ?? DEFAULT_WEBHOOK_SETTINGS.enabled),
    provider:
      rawWebhook?.provider === 'feishu' ||
      rawWebhook?.provider === 'dingtalk' ||
      rawWebhook?.provider === 'telegram' ||
      rawWebhook?.provider === 'discord' ||
      rawWebhook?.provider === 'generic'
        ? rawWebhook.provider
        : DEFAULT_WEBHOOK_SETTINGS.provider,
    url:
      typeof rawWebhook?.url === 'string'
        ? rawWebhook.url
        : DEFAULT_WEBHOOK_SETTINGS.url,
    telegramChatId:
      typeof rawWebhook?.telegramChatId === 'string'
        ? rawWebhook.telegramChatId
        : DEFAULT_WEBHOOK_SETTINGS.telegramChatId,
    minIntervalSec:
      typeof rawWebhook?.minIntervalSec === 'number' &&
      Number.isFinite(rawWebhook.minIntervalSec)
        ? Math.max(10, Math.min(86_400, Math.round(rawWebhook.minIntervalSec)))
        : DEFAULT_WEBHOOK_SETTINGS.minIntervalSec,
    events: {
      allUnavailable:
        rawWebhook?.events?.allUnavailable ??
        DEFAULT_WEBHOOK_SETTINGS.events.allUnavailable,
      fallbackTier:
        rawWebhook?.events?.fallbackTier ??
        DEFAULT_WEBHOOK_SETTINGS.events.fallbackTier,
      channelCooldown:
        rawWebhook?.events?.channelCooldown ??
        DEFAULT_WEBHOOK_SETTINGS.events.channelCooldown,
      quotaGuard:
        rawWebhook?.events?.quotaGuard ??
        DEFAULT_WEBHOOK_SETTINGS.events.quotaGuard,
      budgetAlert:
        rawWebhook?.events?.budgetAlert ??
        DEFAULT_WEBHOOK_SETTINGS.events.budgetAlert,
      channelErrorRate:
        rawWebhook?.events?.channelErrorRate ??
        DEFAULT_WEBHOOK_SETTINGS.events.channelErrorRate,
      channelQuarantined:
        rawWebhook?.events?.channelQuarantined ??
        DEFAULT_WEBHOOK_SETTINGS.events.channelQuarantined,
    },
  };

  const modelPricing = sanitizePricingRules(
    map.get('modelPricing'),
    DEFAULT_SAFE_MODEL_PRICING,
  );

  const rawDaily = map.get('dailyReport') as
    | Partial<DailyReportSettings>
    | undefined;
  const validHHMM =
    typeof rawDaily?.timeHHMM === 'string' &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(rawDaily.timeHHMM.trim())
      ? rawDaily.timeHHMM.trim()
      : DEFAULT_DAILY_REPORT_SETTINGS.timeHHMM;
  const dailyReport: DailyReportSettings = {
    enabled: Boolean(
      rawDaily?.enabled ?? DEFAULT_DAILY_REPORT_SETTINGS.enabled,
    ),
    timeHHMM: validHHMM,
    lastSentDate:
      typeof rawDaily?.lastSentDate === 'string'
        ? rawDaily.lastSentDate.trim()
        : '',
  };

  const rawThresholds = map.get('alertThresholds') as
    | Partial<AlertThresholdSettings>
    | undefined;
  const alertThresholds: AlertThresholdSettings = {
    keyDailyCostCny:
      typeof rawThresholds?.keyDailyCostCny === 'number' &&
      Number.isFinite(rawThresholds.keyDailyCostCny) &&
      rawThresholds.keyDailyCostCny > 0
        ? Math.min(100_000, Math.round(rawThresholds.keyDailyCostCny * 100) / 100)
        : null,
    channelErrorRatePercent:
      typeof rawThresholds?.channelErrorRatePercent === 'number' &&
      Number.isFinite(rawThresholds.channelErrorRatePercent)
        ? Math.max(1, Math.min(100, Math.round(rawThresholds.channelErrorRatePercent)))
        : DEFAULT_ALERT_THRESHOLD_SETTINGS.channelErrorRatePercent,
    channelErrorWindowMin:
      typeof rawThresholds?.channelErrorWindowMin === 'number' &&
      Number.isFinite(rawThresholds.channelErrorWindowMin)
        ? Math.max(5, Math.min(1440, Math.round(rawThresholds.channelErrorWindowMin)))
        : DEFAULT_ALERT_THRESHOLD_SETTINGS.channelErrorWindowMin,
    channelErrorMinSamples:
      typeof rawThresholds?.channelErrorMinSamples === 'number' &&
      Number.isFinite(rawThresholds.channelErrorMinSamples)
        ? Math.max(1, Math.min(10_000, Math.round(rawThresholds.channelErrorMinSamples)))
        : DEFAULT_ALERT_THRESHOLD_SETTINGS.channelErrorMinSamples,
    dailyCostSurgePct:
      typeof rawThresholds?.dailyCostSurgePct === 'number' &&
      Number.isFinite(rawThresholds.dailyCostSurgePct)
        ? Math.max(1, Math.min(1000, Math.round(rawThresholds.dailyCostSurgePct)))
        : DEFAULT_ALERT_THRESHOLD_SETTINGS.dailyCostSurgePct,
  };

  const rawMagpieSync = map.get('magpieSync') as
    | Partial<MagpieSyncSettings>
    | undefined;
  const magpieSync: MagpieSyncSettings = {
    enabled: Boolean(
      rawMagpieSync?.enabled ?? DEFAULT_MAGPIE_SYNC_SETTINGS.enabled,
    ),
    intervalMin:
      typeof rawMagpieSync?.intervalMin === 'number' &&
      Number.isFinite(rawMagpieSync.intervalMin)
        ? Math.max(1, Math.min(1440, Math.round(rawMagpieSync.intervalMin)))
        : DEFAULT_MAGPIE_SYNC_SETTINGS.intervalMin,
    lastSyncedAt:
      typeof rawMagpieSync?.lastSyncedAt === 'number' &&
      Number.isFinite(rawMagpieSync.lastSyncedAt)
        ? rawMagpieSync.lastSyncedAt
        : null,
  };

  const rawAdaptive = map.get('adaptiveRouting') as
    | Partial<AdaptiveRoutingSettings>
    | undefined;
  const adaptiveRouting: AdaptiveRoutingSettings = {
    enabled: Boolean(
      rawAdaptive?.enabled ?? DEFAULT_ADAPTIVE_ROUTING_SETTINGS.enabled,
    ),
    slowP95Ms:
      typeof rawAdaptive?.slowP95Ms === 'number' &&
      Number.isFinite(rawAdaptive.slowP95Ms)
        ? Math.max(500, Math.min(30_000, Math.round(rawAdaptive.slowP95Ms)))
        : DEFAULT_ADAPTIVE_ROUTING_SETTINGS.slowP95Ms,
    minSamples:
      typeof rawAdaptive?.minSamples === 'number' &&
      Number.isFinite(rawAdaptive.minSamples)
        ? Math.max(1, Math.min(60, Math.round(rawAdaptive.minSamples)))
        : DEFAULT_ADAPTIVE_ROUTING_SETTINGS.minSamples,
    minWeightFactor:
      typeof rawAdaptive?.minWeightFactor === 'number' &&
      Number.isFinite(rawAdaptive.minWeightFactor)
        ? Math.max(
            0.1,
            Math.min(0.9, Math.round(rawAdaptive.minWeightFactor * 100) / 100),
          )
        : DEFAULT_ADAPTIVE_ROUTING_SETTINGS.minWeightFactor,
    costQualityEnabled:
      typeof rawAdaptive?.costQualityEnabled === 'boolean'
        ? rawAdaptive.costQualityEnabled
        : DEFAULT_ADAPTIVE_ROUTING_SETTINGS.costQualityEnabled,
    costQualityAlpha: clampCostQualityWeight(
      rawAdaptive?.costQualityAlpha,
      DEFAULT_ADAPTIVE_ROUTING_SETTINGS.costQualityAlpha,
    ),
    costQualityBeta: clampCostQualityWeight(
      rawAdaptive?.costQualityBeta,
      DEFAULT_ADAPTIVE_ROUTING_SETTINGS.costQualityBeta,
    ),
    costQualityGamma: clampCostQualityWeight(
      rawAdaptive?.costQualityGamma,
      DEFAULT_ADAPTIVE_ROUTING_SETTINGS.costQualityGamma,
    ),
  };

  const rawRelayQuota = map.get('relayQuota') as
    | Partial<RelayQuotaSettings>
    | undefined;
  const relayQuota: RelayQuotaSettings = {
    usdToCnyRate:
      typeof rawRelayQuota?.usdToCnyRate === 'number' &&
      Number.isFinite(rawRelayQuota.usdToCnyRate)
        ? Math.max(
            1,
            Math.min(50, Math.round(rawRelayQuota.usdToCnyRate * 10_000) / 10_000),
          )
        : DEFAULT_RELAY_QUOTA_SETTINGS.usdToCnyRate,
    publicQuotaPageEnabled:
      typeof rawRelayQuota?.publicQuotaPageEnabled === 'boolean'
        ? rawRelayQuota.publicQuotaPageEnabled
        : DEFAULT_RELAY_QUOTA_SETTINGS.publicQuotaPageEnabled,
    exposeUpstreamPoolByDefault:
      typeof rawRelayQuota?.exposeUpstreamPoolByDefault === 'boolean'
        ? rawRelayQuota.exposeUpstreamPoolByDefault
        : DEFAULT_RELAY_QUOTA_SETTINGS.exposeUpstreamPoolByDefault,
  };

  const rawCommissionRate = map.get('platformCommissionRate');
  const platformCommissionRate =
    typeof rawCommissionRate === 'number' && Number.isFinite(rawCommissionRate)
      ? Math.max(
          0,
          Math.min(1, Math.round(rawCommissionRate * 10_000) / 10_000),
        )
      : DEFAULT_SYSTEM_SETTINGS.platformCommissionRate;

  const rawRegistrationMode = map.get('registrationMode');
  const registrationMode: RegistrationMode =
    rawRegistrationMode === 'closed' ||
    rawRegistrationMode === 'invite' ||
    rawRegistrationMode === 'open'
      ? rawRegistrationMode
      : DEFAULT_SYSTEM_SETTINGS.registrationMode;

  const rawMerchantOnboarding =
    map.get('merchantOnboarding') ?? map.get('merchant_onboarding');
  const merchantOnboarding: MerchantOnboardingMode =
    rawMerchantOnboarding === 'closed' ||
    rawMerchantOnboarding === 'approval' ||
    rawMerchantOnboarding === 'open'
      ? rawMerchantOnboarding
      : DEFAULT_SYSTEM_SETTINGS.merchantOnboarding;

  const rawFeatureFlags = map.get('featureFlags') as
    | Partial<FeatureFlagsSettings>
    | undefined;
  const featureFlags: FeatureFlagsSettings = {
    multiHopResale:
      typeof rawFeatureFlags?.multiHopResale === 'boolean'
        ? rawFeatureFlags.multiHopResale
        : DEFAULT_FEATURE_FLAGS_SETTINGS.multiHopResale,
    merchantSelfService:
      typeof rawFeatureFlags?.merchantSelfService === 'boolean'
        ? rawFeatureFlags.merchantSelfService
        : DEFAULT_FEATURE_FLAGS_SETTINGS.merchantSelfService,
    fraudArbitration3x:
      typeof rawFeatureFlags?.fraudArbitration3x === 'boolean'
        ? rawFeatureFlags.fraudArbitration3x
        : DEFAULT_FEATURE_FLAGS_SETTINGS.fraudArbitration3x,
    publicMarket:
      typeof rawFeatureFlags?.publicMarket === 'boolean'
        ? rawFeatureFlags.publicMarket
        : DEFAULT_FEATURE_FLAGS_SETTINGS.publicMarket,
  };

  const rawRechargeNotice = map.get('rechargeNotice');
  const rechargeNotice =
    typeof rawRechargeNotice === 'string'
      ? rawRechargeNotice.trim().slice(0, 500)
      : DEFAULT_SYSTEM_SETTINGS.rechargeNotice;

  const credits = normalizeCreditsSettings(
    map.get('credits') as Partial<CreditsSettings> | undefined,
    relayQuota.usdToCnyRate,
  );

  const rawVerif = map.get('verification') as
    | Partial<VerificationSettings>
    | undefined;
  const verification: VerificationSettings = {
    enabled:
      typeof rawVerif?.enabled === 'boolean'
        ? rawVerif.enabled
        : DEFAULT_VERIFICATION_SETTINGS.enabled,
    tokenAuditEnabled:
      typeof rawVerif?.tokenAuditEnabled === 'boolean'
        ? rawVerif.tokenAuditEnabled
        : DEFAULT_VERIFICATION_SETTINGS.tokenAuditEnabled,
    dailyBudgetCny:
      typeof rawVerif?.dailyBudgetCny === 'number' &&
      Number.isFinite(rawVerif.dailyBudgetCny) &&
      rawVerif.dailyBudgetCny >= 0
        ? Math.min(100_000, Math.round(rawVerif.dailyBudgetCny * 100) / 100)
        : DEFAULT_VERIFICATION_SETTINGS.dailyBudgetCny,
    defaultDepositCny:
      typeof rawVerif?.defaultDepositCny === 'number' &&
      Number.isFinite(rawVerif.defaultDepositCny) &&
      rawVerif.defaultDepositCny >= 0
        ? Math.min(100_000, Math.round(rawVerif.defaultDepositCny * 100) / 100)
        : DEFAULT_VERIFICATION_SETTINGS.defaultDepositCny,
    defaultSettlementDelayDays:
      typeof rawVerif?.defaultSettlementDelayDays === 'number' &&
      Number.isFinite(rawVerif.defaultSettlementDelayDays) &&
      rawVerif.defaultSettlementDelayDays >= 0
        ? Math.min(90, Math.round(rawVerif.defaultSettlementDelayDays))
        : DEFAULT_VERIFICATION_SETTINGS.defaultSettlementDelayDays,
    maxSingleCompensationCny:
      typeof rawVerif?.maxSingleCompensationCny === 'number' &&
      Number.isFinite(rawVerif.maxSingleCompensationCny) &&
      rawVerif.maxSingleCompensationCny >= 0
        ? Math.min(
            10_000,
            Math.round(rawVerif.maxSingleCompensationCny * 100) / 100,
          )
        : DEFAULT_VERIFICATION_SETTINGS.maxSingleCompensationCny,
    maxDailyUserMerchantCompensationCny:
      typeof rawVerif?.maxDailyUserMerchantCompensationCny === 'number' &&
      Number.isFinite(rawVerif.maxDailyUserMerchantCompensationCny) &&
      rawVerif.maxDailyUserMerchantCompensationCny >= 0
        ? Math.min(
            100_000,
            Math.round(rawVerif.maxDailyUserMerchantCompensationCny * 100) /
              100,
          )
        : DEFAULT_VERIFICATION_SETTINGS.maxDailyUserMerchantCompensationCny,
    inflationDriftThresholdPct:
      typeof rawVerif?.inflationDriftThresholdPct === 'number' &&
      Number.isFinite(rawVerif.inflationDriftThresholdPct)
        ? Math.max(
            1,
            Math.min(100, Math.round(rawVerif.inflationDriftThresholdPct)),
          )
        : DEFAULT_VERIFICATION_SETTINGS.inflationDriftThresholdPct,
    inflationCapMultiplier:
      typeof rawVerif?.inflationCapMultiplier === 'number' &&
      Number.isFinite(rawVerif.inflationCapMultiplier)
        ? Math.max(
            1,
            Math.min(
              2,
              Math.round(rawVerif.inflationCapMultiplier * 100) / 100,
            ),
          )
        : DEFAULT_VERIFICATION_SETTINGS.inflationCapMultiplier,
    inflationFraudThresholdPct:
      typeof rawVerif?.inflationFraudThresholdPct === 'number' &&
      Number.isFinite(rawVerif.inflationFraudThresholdPct)
        ? Math.max(
            5,
            Math.min(500, Math.round(rawVerif.inflationFraudThresholdPct)),
          )
        : DEFAULT_VERIFICATION_SETTINGS.inflationFraudThresholdPct,
    inflationFraudMinDeltaTokens:
      typeof rawVerif?.inflationFraudMinDeltaTokens === 'number' &&
      Number.isFinite(rawVerif.inflationFraudMinDeltaTokens)
        ? Math.max(
            10,
            Math.min(
              100_000,
              Math.round(rawVerif.inflationFraudMinDeltaTokens),
            ),
          )
        : DEFAULT_VERIFICATION_SETTINGS.inflationFraudMinDeltaTokens,
    inflationHourlyStrikeLimit:
      typeof rawVerif?.inflationHourlyStrikeLimit === 'number' &&
      Number.isFinite(rawVerif.inflationHourlyStrikeLimit)
        ? Math.max(
            1,
            Math.min(100, Math.round(rawVerif.inflationHourlyStrikeLimit)),
          )
        : DEFAULT_VERIFICATION_SETTINGS.inflationHourlyStrikeLimit,
  };

  const rawObs = map.get('observability') as
    | Partial<ObservabilitySettings>
    | undefined;
  const observability: ObservabilitySettings = {
    metricsEnabled:
      typeof rawObs?.metricsEnabled === 'boolean'
        ? rawObs.metricsEnabled
        : DEFAULT_OBSERVABILITY_SETTINGS.metricsEnabled,
    metricsBearerToken:
      typeof rawObs?.metricsBearerToken === 'string'
        ? rawObs.metricsBearerToken.trim().slice(0, 256)
        : DEFAULT_OBSERVABILITY_SETTINGS.metricsBearerToken,
  };

  const rawActiveProbe = map.get('activeHealthProbe') as
    | Partial<ActiveHealthProbeSettings>
    | undefined;
  const activeHealthProbe: ActiveHealthProbeSettings = {
    enabled:
      typeof rawActiveProbe?.enabled === 'boolean'
        ? rawActiveProbe.enabled
        : DEFAULT_ACTIVE_HEALTH_PROBE_SETTINGS.enabled,
    intervalSec:
      typeof rawActiveProbe?.intervalSec === 'number' &&
      Number.isFinite(rawActiveProbe.intervalSec)
        ? Math.max(30, Math.min(86_400, Math.round(rawActiveProbe.intervalSec)))
        : DEFAULT_ACTIVE_HEALTH_PROBE_SETTINGS.intervalSec,
    idleThresholdSec:
      typeof rawActiveProbe?.idleThresholdSec === 'number' &&
      Number.isFinite(rawActiveProbe.idleThresholdSec)
        ? Math.max(
            60,
            Math.min(86_400, Math.round(rawActiveProbe.idleThresholdSec)),
          )
        : DEFAULT_ACTIVE_HEALTH_PROBE_SETTINGS.idleThresholdSec,
    maxChannelsPerTick:
      typeof rawActiveProbe?.maxChannelsPerTick === 'number' &&
      Number.isFinite(rawActiveProbe.maxChannelsPerTick)
        ? Math.max(
            1,
            Math.min(50, Math.round(rawActiveProbe.maxChannelsPerTick)),
          )
        : DEFAULT_ACTIVE_HEALTH_PROBE_SETTINGS.maxChannelsPerTick,
    consecutiveFailuresToCooldown:
      typeof rawActiveProbe?.consecutiveFailuresToCooldown === 'number' &&
      Number.isFinite(rawActiveProbe.consecutiveFailuresToCooldown)
        ? Math.max(
            1,
            Math.min(
              10,
              Math.round(rawActiveProbe.consecutiveFailuresToCooldown),
            ),
          )
        : DEFAULT_ACTIVE_HEALTH_PROBE_SETTINGS.consecutiveFailuresToCooldown,
  };

  const announcement = sanitizeAnnouncementSettings(
    map.get('announcement'),
    DEFAULT_ANNOUNCEMENT_SETTINGS,
  );
  const announcementHistory = sanitizeAnnouncementHistory(
    map.get('announcementHistory'),
  );
  const privacyRedaction = normalizePrivacyRedactionConfig(
    map.get('privacyRedaction') as Partial<PrivacyRedactionSettings> | undefined,
  );
  const moderation = normalizeModerationConfig(
    map.get('moderation') as Partial<ModerationSettings> | undefined,
  );
  const routingGroups = normalizeRoutingGroups(map.get('routingGroups'));

  const rawPayments = map.get('payments') as
    | Partial<PaymentsSettings>
    | undefined;
  const rawEpay = rawPayments?.epay as Partial<EpayProviderSettings> | undefined;
  const rawStripe = rawPayments?.stripe as
    | Partial<StripeProviderSettings>
    | undefined;
  const epayMethods: Array<'alipay' | 'wechat'> = Array.isArray(rawEpay?.methods)
    ? Array.from(
        new Set(
          rawEpay.methods
            .map((m) => (m === 'alipay' ? 'alipay' : m === 'wechat' ? 'wechat' : null))
            .filter((m): m is 'alipay' | 'wechat' => m !== null),
        ),
      )
    : [...DEFAULT_PAYMENTS_SETTINGS.epay.methods];
  const rawAlipayOfficial = rawPayments?.alipayOfficial as
    | Partial<AlipayOfficialProviderSettings>
    | undefined;
  const rawWechatOfficial = rawPayments?.wechatOfficial as
    | Partial<WechatOfficialProviderSettings>
    | undefined;
  const rawExternalShop = rawPayments?.externalShop as
    | Partial<ExternalShopSettings>
    | undefined;
  const rawWithdrawal = rawPayments?.withdrawal as
    | Partial<WithdrawalPolicySettings>
    | undefined;
  const stripePaymentMethods: StripePaymentMethodType[] = Array.isArray(
    rawStripe?.paymentMethods,
  )
    ? Array.from(
        new Set(
          rawStripe.paymentMethods
            .map((m) =>
              m === 'card' || m === 'alipay' || m === 'wechat_pay' ? m : null,
            )
            .filter((m): m is StripePaymentMethodType => m !== null),
        ),
      )
    : [...DEFAULT_PAYMENTS_SETTINGS.stripe.paymentMethods];
  const withdrawalAllowedMethods: WithdrawalPayoutMethod[] = Array.isArray(
    rawWithdrawal?.allowedMethods,
  )
    ? Array.from(
        new Set(
          rawWithdrawal.allowedMethods
            .map((m) =>
              m === 'alipay' ||
              m === 'wechat' ||
              m === 'bank' ||
              m === 'usdt' ||
              m === 'stripe'
                ? m
                : null,
            )
            .filter((m): m is WithdrawalPayoutMethod => m !== null),
        ),
      )
    : [...DEFAULT_PAYMENTS_SETTINGS.withdrawal.allowedMethods];
  const clampFeeRatePct = (val: unknown, fallback: number): number =>
    typeof val === 'number' && Number.isFinite(val)
      ? Math.max(0, Math.min(30, Math.round(val * 100) / 100))
      : fallback;

  const payments: PaymentsSettings = {
    epay: {
      enabled:
        typeof rawEpay?.enabled === 'boolean'
          ? rawEpay.enabled
          : DEFAULT_PAYMENTS_SETTINGS.epay.enabled,
      apiBaseUrl:
        typeof rawEpay?.apiBaseUrl === 'string'
          ? rawEpay.apiBaseUrl.trim().replace(/\/+$/, '').slice(0, 512)
          : DEFAULT_PAYMENTS_SETTINGS.epay.apiBaseUrl,
      pid:
        typeof rawEpay?.pid === 'string'
          ? rawEpay.pid.trim().slice(0, 128)
          : DEFAULT_PAYMENTS_SETTINGS.epay.pid,
      keyEnc:
        typeof rawEpay?.keyEnc === 'string' ? rawEpay.keyEnc.trim() : '',
      publicKeyEnc:
        typeof rawEpay?.publicKeyEnc === 'string'
          ? rawEpay.publicKeyEnc.trim()
          : '',
      signType: rawEpay?.signType === 'RSA' ? 'RSA' : 'MD5',
      notifyUrl:
        typeof rawEpay?.notifyUrl === 'string'
          ? rawEpay.notifyUrl.trim().slice(0, 512)
          : '',
      returnUrl:
        typeof rawEpay?.returnUrl === 'string'
          ? rawEpay.returnUrl.trim().slice(0, 512)
          : '',
      methods:
        epayMethods.length > 0
          ? epayMethods
          : [...DEFAULT_PAYMENTS_SETTINGS.epay.methods],
      feeRatePct: clampFeeRatePct(
        rawEpay?.feeRatePct,
        DEFAULT_PAYMENTS_SETTINGS.epay.feeRatePct,
      ),
    },
    stripe: {
      enabled:
        typeof rawStripe?.enabled === 'boolean'
          ? rawStripe.enabled
          : DEFAULT_PAYMENTS_SETTINGS.stripe.enabled,
      apiBaseUrl:
        typeof rawStripe?.apiBaseUrl === 'string' && rawStripe.apiBaseUrl.trim()
          ? rawStripe.apiBaseUrl.trim().replace(/\/+$/, '').slice(0, 512)
          : DEFAULT_PAYMENTS_SETTINGS.stripe.apiBaseUrl,
      publishableKey:
        typeof rawStripe?.publishableKey === 'string'
          ? rawStripe.publishableKey.trim().slice(0, 256)
          : '',
      secretKeyEnc:
        typeof rawStripe?.secretKeyEnc === 'string'
          ? rawStripe.secretKeyEnc.trim()
          : '',
      webhookSecretEnc:
        typeof rawStripe?.webhookSecretEnc === 'string'
          ? rawStripe.webhookSecretEnc.trim()
          : '',
      defaultCurrency:
        typeof rawStripe?.defaultCurrency === 'string' &&
        /^[a-zA-Z]{3}$/.test(rawStripe.defaultCurrency.trim())
          ? rawStripe.defaultCurrency.trim().toLowerCase()
          : DEFAULT_PAYMENTS_SETTINGS.stripe.defaultCurrency,
      fxRateMicro:
        typeof rawStripe?.fxRateMicro === 'number' &&
        Number.isFinite(rawStripe.fxRateMicro) &&
        rawStripe.fxRateMicro >= 100_000 &&
        rawStripe.fxRateMicro <= 100_000_000
          ? Math.round(rawStripe.fxRateMicro)
          : DEFAULT_PAYMENTS_SETTINGS.stripe.fxRateMicro,
      successUrl:
        typeof rawStripe?.successUrl === 'string'
          ? rawStripe.successUrl.trim().slice(0, 512)
          : '',
      cancelUrl:
        typeof rawStripe?.cancelUrl === 'string'
          ? rawStripe.cancelUrl.trim().slice(0, 512)
          : '',
      paymentMethods:
        stripePaymentMethods.length > 0
          ? stripePaymentMethods
          : [...DEFAULT_PAYMENTS_SETTINGS.stripe.paymentMethods],
      feeRatePct: clampFeeRatePct(
        rawStripe?.feeRatePct,
        DEFAULT_PAYMENTS_SETTINGS.stripe.feeRatePct,
      ),
    },
    alipayOfficial: {
      enabled:
        typeof rawAlipayOfficial?.enabled === 'boolean'
          ? rawAlipayOfficial.enabled
          : DEFAULT_PAYMENTS_SETTINGS.alipayOfficial.enabled,
      apiBaseUrl:
        typeof rawAlipayOfficial?.apiBaseUrl === 'string' &&
        rawAlipayOfficial.apiBaseUrl.trim()
          ? rawAlipayOfficial.apiBaseUrl.trim().replace(/\/+$/, '').slice(0, 512)
          : DEFAULT_PAYMENTS_SETTINGS.alipayOfficial.apiBaseUrl,
      appId:
        typeof rawAlipayOfficial?.appId === 'string'
          ? rawAlipayOfficial.appId.trim().slice(0, 64)
          : '',
      privateKeyEnc:
        typeof rawAlipayOfficial?.privateKeyEnc === 'string'
          ? rawAlipayOfficial.privateKeyEnc.trim()
          : '',
      alipayPublicKeyEnc:
        typeof rawAlipayOfficial?.alipayPublicKeyEnc === 'string'
          ? rawAlipayOfficial.alipayPublicKeyEnc.trim()
          : '',
      productMode:
        rawAlipayOfficial?.productMode === 'page_pay'
          ? 'page_pay'
          : 'face_to_face',
      notifyUrl:
        typeof rawAlipayOfficial?.notifyUrl === 'string'
          ? rawAlipayOfficial.notifyUrl.trim().slice(0, 512)
          : '',
      returnUrl:
        typeof rawAlipayOfficial?.returnUrl === 'string'
          ? rawAlipayOfficial.returnUrl.trim().slice(0, 512)
          : '',
      feeRatePct: clampFeeRatePct(
        rawAlipayOfficial?.feeRatePct,
        DEFAULT_PAYMENTS_SETTINGS.alipayOfficial.feeRatePct,
      ),
    },
    wechatOfficial: {
      enabled:
        typeof rawWechatOfficial?.enabled === 'boolean'
          ? rawWechatOfficial.enabled
          : DEFAULT_PAYMENTS_SETTINGS.wechatOfficial.enabled,
      apiBaseUrl:
        typeof rawWechatOfficial?.apiBaseUrl === 'string' &&
        rawWechatOfficial.apiBaseUrl.trim()
          ? rawWechatOfficial.apiBaseUrl.trim().replace(/\/+$/, '').slice(0, 512)
          : DEFAULT_PAYMENTS_SETTINGS.wechatOfficial.apiBaseUrl,
      mchId:
        typeof rawWechatOfficial?.mchId === 'string'
          ? rawWechatOfficial.mchId.trim().slice(0, 64)
          : '',
      appId:
        typeof rawWechatOfficial?.appId === 'string'
          ? rawWechatOfficial.appId.trim().slice(0, 64)
          : '',
      serialNo:
        typeof rawWechatOfficial?.serialNo === 'string'
          ? rawWechatOfficial.serialNo.trim().slice(0, 128)
          : '',
      privateKeyEnc:
        typeof rawWechatOfficial?.privateKeyEnc === 'string'
          ? rawWechatOfficial.privateKeyEnc.trim()
          : '',
      apiV3KeyEnc:
        typeof rawWechatOfficial?.apiV3KeyEnc === 'string'
          ? rawWechatOfficial.apiV3KeyEnc.trim()
          : '',
      platformPublicKeyEnc:
        typeof rawWechatOfficial?.platformPublicKeyEnc === 'string'
          ? rawWechatOfficial.platformPublicKeyEnc.trim()
          : '',
      platformPublicKeyId:
        typeof rawWechatOfficial?.platformPublicKeyId === 'string'
          ? rawWechatOfficial.platformPublicKeyId.trim().slice(0, 128)
          : '',
      notifyUrl:
        typeof rawWechatOfficial?.notifyUrl === 'string'
          ? rawWechatOfficial.notifyUrl.trim().slice(0, 512)
          : '',
      feeRatePct: clampFeeRatePct(
        rawWechatOfficial?.feeRatePct,
        DEFAULT_PAYMENTS_SETTINGS.wechatOfficial.feeRatePct,
      ),
    },
    externalShop: {
      enabled:
        typeof rawExternalShop?.enabled === 'boolean'
          ? rawExternalShop.enabled
          : DEFAULT_PAYMENTS_SETTINGS.externalShop.enabled,
      shopName:
        typeof rawExternalShop?.shopName === 'string'
          ? rawExternalShop.shopName.trim().slice(0, 80)
          : '',
      shopUrl: sanitizeAnnouncementLinkUrl(rawExternalShop?.shopUrl),
      guideText:
        typeof rawExternalShop?.guideText === 'string'
          ? rawExternalShop.guideText.trim().slice(0, 300)
          : '',
    },
    withdrawal: {
      mode:
        rawWithdrawal?.mode === 'manual_review' ||
        rawWithdrawal?.mode === 'api_payout'
          ? rawWithdrawal.mode
          : 'disabled',
      minAmountCny:
        typeof rawWithdrawal?.minAmountCny === 'number' &&
        Number.isFinite(rawWithdrawal.minAmountCny)
          ? Math.max(1, Math.min(100_000, Math.round(rawWithdrawal.minAmountCny * 100) / 100))
          : DEFAULT_PAYMENTS_SETTINGS.withdrawal.minAmountCny,
      feeRatePct: clampFeeRatePct(
        rawWithdrawal?.feeRatePct,
        DEFAULT_PAYMENTS_SETTINGS.withdrawal.feeRatePct,
      ),
      fixedFeeCny:
        typeof rawWithdrawal?.fixedFeeCny === 'number' &&
        Number.isFinite(rawWithdrawal.fixedFeeCny)
          ? Math.max(0, Math.min(100, Math.round(rawWithdrawal.fixedFeeCny * 100) / 100))
          : DEFAULT_PAYMENTS_SETTINGS.withdrawal.fixedFeeCny,
      cnSettlementDays:
        typeof rawWithdrawal?.cnSettlementDays === 'number' &&
        Number.isFinite(rawWithdrawal.cnSettlementDays)
          ? Math.max(0, Math.min(90, Math.round(rawWithdrawal.cnSettlementDays)))
          : DEFAULT_PAYMENTS_SETTINGS.withdrawal.cnSettlementDays,
      cardSettlementDays:
        typeof rawWithdrawal?.cardSettlementDays === 'number' &&
        Number.isFinite(rawWithdrawal.cardSettlementDays)
          ? Math.max(0, Math.min(180, Math.round(rawWithdrawal.cardSettlementDays)))
          : DEFAULT_PAYMENTS_SETTINGS.withdrawal.cardSettlementDays,
      allowedMethods:
        withdrawalAllowedMethods.length > 0
          ? withdrawalAllowedMethods
          : [...DEFAULT_PAYMENTS_SETTINGS.withdrawal.allowedMethods],
      requireKycNote:
        typeof rawWithdrawal?.requireKycNote === 'boolean'
          ? rawWithdrawal.requireKycNote
          : DEFAULT_PAYMENTS_SETTINGS.withdrawal.requireKycNote,
    },
    epayOrderExpireMinutes:
      typeof rawPayments?.epayOrderExpireMinutes === 'number' &&
      Number.isFinite(rawPayments.epayOrderExpireMinutes)
        ? Math.max(5, Math.min(120, Math.round(rawPayments.epayOrderExpireMinutes)))
        : DEFAULT_PAYMENTS_SETTINGS.epayOrderExpireMinutes,
    stripeOrderExpireMinutes:
      typeof rawPayments?.stripeOrderExpireMinutes === 'number' &&
      Number.isFinite(rawPayments.stripeOrderExpireMinutes)
        ? Math.max(5, Math.min(180, Math.round(rawPayments.stripeOrderExpireMinutes)))
        : DEFAULT_PAYMENTS_SETTINGS.stripeOrderExpireMinutes,
    reconciliationIntervalMinutes:
      typeof rawPayments?.reconciliationIntervalMinutes === 'number' &&
      Number.isFinite(rawPayments.reconciliationIntervalMinutes)
        ? Math.max(5, Math.min(1440, Math.round(rawPayments.reconciliationIntervalMinutes)))
        : DEFAULT_PAYMENTS_SETTINGS.reconciliationIntervalMinutes,
  };

  const rawMedia = map.get('media') as Partial<MediaGatewaySettings> | undefined;
  const clampMediaInt = (raw: unknown, min: number, max: number, fallback: number): number =>
    typeof raw === 'number' && Number.isFinite(raw)
      ? Math.max(min, Math.min(max, Math.trunc(raw)))
      : fallback;
  const rawPublicBase =
    typeof rawMedia?.publicBaseUrl === 'string'
      ? rawMedia.publicBaseUrl.trim().replace(/\/+$/, '').slice(0, 256)
      : '';
  const safePublicBase =
    rawPublicBase && /^https?:\/\/[^/\s]+/i.test(rawPublicBase)
      ? rawPublicBase
      : '';
  const media: MediaGatewaySettings = {
    asyncTasksEnabled: Boolean(
      rawMedia?.asyncTasksEnabled ?? DEFAULT_MEDIA_GATEWAY_SETTINGS.asyncTasksEnabled,
    ),
    syncProfileRoutingEnabled: Boolean(
      rawMedia?.syncProfileRoutingEnabled ??
        DEFAULT_MEDIA_GATEWAY_SETTINGS.syncProfileRoutingEnabled,
    ),
    nativeAsyncEnabled: Boolean(
      rawMedia?.nativeAsyncEnabled ??
        DEFAULT_MEDIA_GATEWAY_SETTINGS.nativeAsyncEnabled,
    ),
    videoEnabled: Boolean(
      rawMedia?.videoEnabled ?? DEFAULT_MEDIA_GATEWAY_SETTINGS.videoEnabled,
    ),
    workerClaimingEnabled: Boolean(
      rawMedia?.workerClaimingEnabled ??
        DEFAULT_MEDIA_GATEWAY_SETTINGS.workerClaimingEnabled,
    ),
    requireVerifiedProfiles: Boolean(
      rawMedia?.requireVerifiedProfiles ??
        DEFAULT_MEDIA_GATEWAY_SETTINGS.requireVerifiedProfiles,
    ),
    publicBaseUrl: safePublicBase,
    maxActiveImageTasksPerPrincipal: clampMediaInt(
      rawMedia?.maxActiveImageTasksPerPrincipal,
      1,
      100,
      DEFAULT_MEDIA_GATEWAY_SETTINGS.maxActiveImageTasksPerPrincipal,
    ),
    maxActiveVideoTasksPerPrincipal: clampMediaInt(
      rawMedia?.maxActiveVideoTasksPerPrincipal,
      1,
      20,
      DEFAULT_MEDIA_GATEWAY_SETTINGS.maxActiveVideoTasksPerPrincipal,
    ),
    maxGlobalOutboundSlots: clampMediaInt(
      rawMedia?.maxGlobalOutboundSlots,
      1,
      64,
      DEFAULT_MEDIA_GATEWAY_SETTINGS.maxGlobalOutboundSlots,
    ),
    maxPerChannelOutboundSlots: clampMediaInt(
      rawMedia?.maxPerChannelOutboundSlots,
      1,
      32,
      DEFAULT_MEDIA_GATEWAY_SETTINGS.maxPerChannelOutboundSlots,
    ),
  };

  return {
    publicModelId:
      typeof map.get('publicModelId') === 'string'
        ? (map.get('publicModelId') as string)
        : DEFAULT_SYSTEM_SETTINGS.publicModelId,
    modelAliases: Array.isArray(map.get('modelAliases'))
      ? (map.get('modelAliases') as string[])
      : DEFAULT_SYSTEM_SETTINGS.modelAliases,
    mapClaudeModels:
      typeof map.get('mapClaudeModels') === 'boolean'
        ? (map.get('mapClaudeModels') as boolean)
        : DEFAULT_SYSTEM_SETTINGS.mapClaudeModels,
    stickyTtlSeconds:
      typeof map.get('stickyTtlSeconds') === 'number'
        ? (map.get('stickyTtlSeconds') as number)
        : DEFAULT_SYSTEM_SETTINGS.stickyTtlSeconds,
    firstByteTimeoutMs:
      typeof map.get('firstByteTimeoutMs') === 'number'
        ? (map.get('firstByteTimeoutMs') as number)
        : DEFAULT_SYSTEM_SETTINGS.firstByteTimeoutMs,
    streamTimeoutMs:
      typeof map.get('streamTimeoutMs') === 'number'
        ? (map.get('streamTimeoutMs') as number)
        : DEFAULT_SYSTEM_SETTINGS.streamTimeoutMs,
    maxFailoverAttempts:
      typeof map.get('maxFailoverAttempts') === 'number'
        ? (map.get('maxFailoverAttempts') as number)
        : DEFAULT_SYSTEM_SETTINGS.maxFailoverAttempts,
    logRetentionDays:
      typeof map.get('logRetentionDays') === 'number'
        ? (map.get('logRetentionDays') as number)
        : DEFAULT_SYSTEM_SETTINGS.logRetentionDays,
    webhook,
    modelPricing,
    dailyReport,
    alertThresholds,
    magpieSync,
    adaptiveRouting,
    relayQuota,
    platformCommissionRate,
    registrationMode,
    merchantOnboarding,
    featureFlags,
    rechargeNotice,
    credits,
    verification,
    observability,
    activeHealthProbe,
    announcement,
    announcementHistory,
    privacyRedaction,
    moderation,
    routingGroups,
    payments,
    media,
  };
}
