import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AlertNotifier } from '../core/notifier.js';
import { sanitizePricingRules } from '../core/pricing.js';
import {
  isSafeModerationRegex,
  normalizeModerationConfig,
  previewModeration,
} from '../core/moderation.js';
import {
  normalizePrivacyRedactionConfig,
  previewPrivacyRedaction,
} from '../core/privacy-redaction.js';
import { normalizeRoutingGroups } from '../core/routing-groups.js';
import type { RuntimeState } from '../core/runtime-state.js';
import type { SelfHostedTelemetryPoller } from '../core/self-hosted-poller.js';
import type { UsagePoller } from '../core/usage-poller.js';
import type { FlashRepository } from '../db/repositories.js';
import type {
  ActiveHealthProbeSettings,
  AdaptiveRoutingSettings,
  AlertThresholdSettings,
  CreditsSettings,
  DailyReportSettings,
  FeatureFlagsSettings,
  FlashDatabase,
  MagpieSyncSettings,
  MediaGatewaySettings,
  RelayQuotaSettings,
  WebhookSettings,
} from '../db/sqlite.js';
import { validateUpstreamBaseUrlWithDns } from './channels.js';
import { registerSettingsBackupRoutes } from './settings/backup-transfer.js';
import { buildDailyReportSummary } from './stats.js';

export interface SettingsRouteDeps {
  db: FlashDatabase;
  repo?: FlashRepository;
  runtime?: RuntimeState;
  usagePoller?: UsagePoller;
  selfHostedPoller?: SelfHostedTelemetryPoller;
  notifier?: AlertNotifier;
}

const webhookProviderEnum = z.enum([
  'generic',
  'feishu',
  'dingtalk',
  'telegram',
  'discord',
]);

const optionalHttpUrl = z
  .string()
  .max(512)
  .refine(
    (v) => {
      const t = v.trim();
      if (!t) return true;
      try {
        const u = new URL(t);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'URL 需以 http:// 或 https:// 开头' },
  );

export const webhookSchema = z.object({
  enabled: z.boolean().optional(),
  provider: webhookProviderEnum.optional(),
  url: optionalHttpUrl.optional(),
  telegramChatId: z.string().max(120).optional(),
  minIntervalSec: z.number().int().min(10).max(86_400).optional(),
  events: z
    .object({
      allUnavailable: z.boolean().optional(),
      fallbackTier: z.boolean().optional(),
      channelCooldown: z.boolean().optional(),
      quotaGuard: z.boolean().optional(),
      budgetAlert: z.boolean().optional(),
      channelErrorRate: z.boolean().optional(),
      channelQuarantined: z.boolean().optional(),
    })
    .optional(),
});

const pricingRuleSchema = z.object({
  pattern: z.string().min(1).max(120),
  label: z.string().max(60).optional().default(''),
  inputPerM: z.number().min(0).max(10_000),
  cacheReadPerM: z.number().min(0).max(10_000),
  cacheWritePerM: z.number().min(0).max(10_000).optional(),
  outputPerM: z.number().min(0).max(10_000),
  perRequestCny: z.number().min(0).max(1_000).optional(),
  offPeakDiscount: z.boolean().optional().default(true),
});

export const dailyReportSchema = z.object({
  enabled: z.boolean().optional(),
  timeHHMM: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, '触发时刻格式需为 HH:MM（如 09:00）')
    .optional(),
});

export const alertThresholdsSchema = z.object({
  keyDailyCostCny: z.number().positive().max(100_000).nullable().optional(),
  channelErrorRatePercent: z.number().int().min(1).max(100).optional(),
  channelErrorWindowMin: z.number().int().min(5).max(1440).optional(),
  channelErrorMinSamples: z.number().int().min(1).max(10_000).optional(),
  dailyCostSurgePct: z.number().min(1).max(1000).optional(),
});

export const magpieSyncSchema = z.object({
  enabled: z.boolean().optional(),
  intervalMin: z.number().int().min(1).max(1440).optional(),
});

export const adaptiveRoutingSchema = z.object({
  enabled: z.boolean().optional(),
  slowP95Ms: z.number().int().min(500).max(30_000).optional(),
  minSamples: z.number().int().min(1).max(60).optional(),
  minWeightFactor: z.number().min(0.1).max(0.9).optional(),
  costQualityEnabled: z.boolean().optional(),
  costQualityAlpha: z.number().min(0).max(2).optional(),
  costQualityBeta: z.number().min(0).max(2).optional(),
  costQualityGamma: z.number().min(0).max(2).optional(),
});

export const relayQuotaSchema = z.object({
  usdToCnyRate: z.number().min(1).max(50).optional(),
  publicQuotaPageEnabled: z.boolean().optional(),
  exposeUpstreamPoolByDefault: z.boolean().optional(),
});

export const creditsSchema = z.object({
  unitName: z.string().trim().min(1, '积分单位名称不能为空').max(20).optional(),
  perCny: z
    .number()
    .min(0.01, '每元积分数至少为 0.01')
    .max(1_000_000)
    .optional(),
  rechargeCreditsPerCny: z
    .number()
    .min(0.01, '充值兑换比例至少为 0.01')
    .max(1_000_000)
    .optional(),
  saleCreditsPerCny: z
    .number()
    .min(0.01, '销售积分换算系数至少为 0.01')
    .max(1_000_000)
    .optional(),
  upstreamUsdToCnyRate: z
    .number()
    .min(1, '上游采购汇率需在 1 ~ 50 之间')
    .max(50)
    .optional(),
  roundingMode: z.enum(['half_up', 'floor', 'ceil']).optional(),
});

const verificationSchema = z.object({
  enabled: z.boolean().optional(),
  tokenAuditEnabled: z.boolean().optional(),
  dailyBudgetCny: z.number().min(0).max(100_000).optional(),
  defaultDepositCny: z.number().min(0).max(100_000).optional(),
  defaultSettlementDelayDays: z.number().int().min(0).max(90).optional(),
  maxSingleCompensationCny: z.number().min(0).max(10_000).optional(),
  maxDailyUserMerchantCompensationCny: z.number().min(0).max(100_000).optional(),
  inflationDriftThresholdPct: z.number().int().min(1).max(100).optional(),
  inflationCapMultiplier: z.number().min(1).max(2).optional(),
  inflationFraudThresholdPct: z.number().int().min(5).max(500).optional(),
  inflationFraudMinDeltaTokens: z.number().int().min(10).max(100_000).optional(),
  inflationHourlyStrikeLimit: z.number().int().min(1).max(100).optional(),
});

const featureFlagsSchema = z.object({
  multiHopResale: z.boolean().optional(),
  merchantSelfService: z.boolean().optional(),
  fraudArbitration3x: z.boolean().optional(),
  publicMarket: z.boolean().optional(),
});

const announcementSchema = z.object({
  enabled: z.boolean().optional(),
  level: z.enum(['info', 'warning', 'highlight']).optional(),
  title: z.string().max(80).optional(),
  content: z.string().max(500).optional(),
  linkUrl: optionalHttpUrl.optional(),
  linkLabel: z.string().max(24).optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
});

export const privacyRedactionSchema = z.object({
  enabled: z.boolean().optional(),
  restoreInResponse: z.boolean().optional(),
  skipSelfHosted: z.boolean().optional(),
  redactApiKeys: z.boolean().optional(),
  redactPrivateKeys: z.boolean().optional(),
  redactSecretsAndUrls: z.boolean().optional(),
  redactEmails: z.boolean().optional(),
  redactPhones: z.boolean().optional(),
  redactPrivateIps: z.boolean().optional(),
  customKeywords: z.array(z.string().max(120)).max(30).optional(),
});

export const moderationSchema = z.object({
  enabled: z.boolean().optional(),
  mode: z.enum(['block', 'audit']).optional(),
  failOpen: z.boolean().optional(),
  hookTimeoutMs: z.number().int().min(100).max(15_000).optional(),
  maxScanChars: z.number().int().min(1_000).max(200_000).optional(),
  blockedKeywords: z.array(z.string().max(120)).max(100).optional(),
  blockedPatterns: z
    .array(
      z
        .string()
        .max(160)
        .refine(isSafeModerationRegex, '存在非法或不安全的正则表达式'),
    )
    .max(30)
    .optional(),
  blockMessage: z.string().max(240).optional(),
});

export const routingGroupSchema = z.object({
  id: z.string().max(48).optional(),
  name: z.string().trim().min(1, '路由组名称不能为空').max(80),
  description: z.string().max(160).optional(),
  enabled: z.boolean().optional(),
  strategy: z.enum(['ordered_fallback', 'cost_first', 'length_split']).optional(),
  models: z.array(z.string().trim().min(1).max(120)).min(1).max(8),
  shortPromptMaxChars: z.number().int().min(100).max(200_000).optional(),
  shortModel: z.string().max(120).optional(),
});

export const activeHealthProbeSchema = z.object({
  enabled: z.boolean().optional(),
  intervalSec: z.number().int().min(30).max(86_400).optional(),
  idleThresholdSec: z.number().int().min(60).max(86_400).optional(),
  maxChannelsPerTick: z.number().int().min(1).max(50).optional(),
  consecutiveFailuresToCooldown: z.number().int().min(1).max(10).optional(),
});

export const mediaGatewaySchema = z.object({
  asyncTasksEnabled: z.boolean().optional(),
  syncProfileRoutingEnabled: z.boolean().optional(),
  nativeAsyncEnabled: z.boolean().optional(),
  videoEnabled: z.boolean().optional(),
  workerClaimingEnabled: z.boolean().optional(),
  requireVerifiedProfiles: z.boolean().optional(),
  publicBaseUrl: optionalHttpUrl.optional(),
  maxActiveImageTasksPerPrincipal: z.number().int().min(1).max(100).optional(),
  maxActiveVideoTasksPerPrincipal: z.number().int().min(1).max(50).optional(),
  maxGlobalOutboundSlots: z.number().int().min(1).max(200).optional(),
  maxPerChannelOutboundSlots: z.number().int().min(1).max(100).optional(),
});

export const updateSettingsSchema = z.object({
  publicModelId: z.string().min(1).max(120).optional(),
  modelAliases: z.array(z.string().min(1).max(120)).max(50).optional(),
  mapClaudeModels: z.boolean().optional(),
  stickyTtlSeconds: z.number().int().min(0).max(86_400).optional(),
  firstByteTimeoutMs: z.number().int().min(3_000).max(300_000).optional(),
  streamTimeoutMs: z.number().int().min(10_000).max(3_600_000).optional(),
  maxFailoverAttempts: z.number().int().min(1).max(10).optional(),
  logRetentionDays: z.number().int().min(1).max(365).optional(),
  webhook: webhookSchema.optional(),
  modelPricing: z.array(pricingRuleSchema).min(1).max(100).optional(),
  dailyReport: dailyReportSchema.optional(),
  alertThresholds: alertThresholdsSchema.optional(),
  magpieSync: magpieSyncSchema.optional(),
  adaptiveRouting: adaptiveRoutingSchema.optional(),
  relayQuota: relayQuotaSchema.optional(),
  platformCommissionRate: z
    .number()
    .min(0, '平台抽成比例需在 0 ~ 1 之间')
    .max(1, '平台抽成比例需在 0 ~ 1 之间')
    .optional(),
  registrationMode: z.enum(['closed', 'invite', 'open']).optional(),
  merchantOnboarding: z.enum(['closed', 'approval', 'open']).optional(),
  featureFlags: featureFlagsSchema.optional(),
  rechargeNotice: z.string().max(500).optional(),
  credits: creditsSchema.optional(),
  verification: verificationSchema.optional(),
  observability: z
    .object({
      metricsEnabled: z.boolean().optional(),
      metricsBearerToken: z.string().max(256).optional(),
    })
    .optional(),
  activeHealthProbe: activeHealthProbeSchema.optional(),
  announcement: announcementSchema.optional(),
  privacyRedaction: privacyRedactionSchema.optional(),
  moderation: moderationSchema.optional(),
  routingGroups: z.array(routingGroupSchema).max(20).optional(),
  media: mediaGatewaySchema.optional(),
});

export function mergeWebhookPatch(
  current: WebhookSettings,
  patch: z.infer<typeof webhookSchema>,
  preserveEmptyUrl = false,
): WebhookSettings {
  const nextUrl =
    patch.url !== undefined
      ? preserveEmptyUrl && !patch.url.trim()
        ? current.url
        : patch.url.trim()
      : current.url;
  return {
    enabled: patch.enabled ?? current.enabled,
    provider: patch.provider ?? current.provider,
    url: nextUrl,
    telegramChatId:
      patch.telegramChatId !== undefined
        ? patch.telegramChatId.trim()
        : current.telegramChatId,
    minIntervalSec: patch.minIntervalSec ?? current.minIntervalSec,
    events: {
      allUnavailable:
        patch.events?.allUnavailable ?? current.events.allUnavailable,
      fallbackTier: patch.events?.fallbackTier ?? current.events.fallbackTier,
      channelCooldown:
        patch.events?.channelCooldown ?? current.events.channelCooldown,
      quotaGuard: patch.events?.quotaGuard ?? current.events.quotaGuard,
      budgetAlert: patch.events?.budgetAlert ?? current.events.budgetAlert,
      channelErrorRate:
        patch.events?.channelErrorRate ?? current.events.channelErrorRate,
      channelQuarantined:
        patch.events?.channelQuarantined ?? current.events.channelQuarantined,
    },
  };
}

export function mergeDailyReportPatch(
  current: DailyReportSettings,
  patch: z.infer<typeof dailyReportSchema>,
): DailyReportSettings {
  return {
    enabled: patch.enabled ?? current.enabled,
    timeHHMM: patch.timeHHMM ?? current.timeHHMM,
    lastSentDate: current.lastSentDate,
  };
}

export function mergeAlertThresholdsPatch(
  current: AlertThresholdSettings,
  patch: z.infer<typeof alertThresholdsSchema>,
): AlertThresholdSettings {
  return {
    keyDailyCostCny:
      patch.keyDailyCostCny !== undefined
        ? patch.keyDailyCostCny
        : current.keyDailyCostCny,
    channelErrorRatePercent:
      patch.channelErrorRatePercent ?? current.channelErrorRatePercent,
    channelErrorWindowMin:
      patch.channelErrorWindowMin ?? current.channelErrorWindowMin,
    channelErrorMinSamples:
      patch.channelErrorMinSamples ?? current.channelErrorMinSamples,
    dailyCostSurgePct:
      patch.dailyCostSurgePct ?? current.dailyCostSurgePct,
  };
}

export function mergeMagpieSyncPatch(
  current: MagpieSyncSettings,
  patch: z.infer<typeof magpieSyncSchema>,
): MagpieSyncSettings {
  return {
    enabled: patch.enabled ?? current.enabled,
    intervalMin: patch.intervalMin ?? current.intervalMin,
    lastSyncedAt: current.lastSyncedAt,
  };
}

export function mergeAdaptiveRoutingPatch(
  current: AdaptiveRoutingSettings,
  patch: z.infer<typeof adaptiveRoutingSchema>,
): AdaptiveRoutingSettings {
  return {
    enabled: patch.enabled ?? current.enabled,
    slowP95Ms: patch.slowP95Ms ?? current.slowP95Ms,
    minSamples: patch.minSamples ?? current.minSamples,
    minWeightFactor: patch.minWeightFactor ?? current.minWeightFactor,
    costQualityEnabled: patch.costQualityEnabled ?? current.costQualityEnabled,
    costQualityAlpha: patch.costQualityAlpha ?? current.costQualityAlpha,
    costQualityBeta: patch.costQualityBeta ?? current.costQualityBeta,
    costQualityGamma: patch.costQualityGamma ?? current.costQualityGamma,
  };
}

export function mergeRelayQuotaPatch(
  current: RelayQuotaSettings,
  patch: z.infer<typeof relayQuotaSchema>,
): RelayQuotaSettings {
  return {
    usdToCnyRate: patch.usdToCnyRate ?? current.usdToCnyRate,
    publicQuotaPageEnabled:
      patch.publicQuotaPageEnabled ?? current.publicQuotaPageEnabled,
    exposeUpstreamPoolByDefault:
      patch.exposeUpstreamPoolByDefault ?? current.exposeUpstreamPoolByDefault,
  };
}

export function mergeCreditsPatch(
  current: CreditsSettings,
  patch: z.infer<typeof creditsSchema>,
): CreditsSettings {
  const nextRechargeRaw =
    patch.rechargeCreditsPerCny !== undefined
      ? patch.rechargeCreditsPerCny
      : patch.perCny !== undefined
        ? patch.perCny
        : current.rechargeCreditsPerCny ?? current.perCny;
  const nextRecharge =
    Number.isFinite(nextRechargeRaw) && nextRechargeRaw > 0
      ? Math.round(nextRechargeRaw * 10_000) / 10_000
      : current.rechargeCreditsPerCny;
  const nextSale =
    patch.saleCreditsPerCny !== undefined &&
    Number.isFinite(patch.saleCreditsPerCny) &&
    patch.saleCreditsPerCny > 0
      ? Math.round(patch.saleCreditsPerCny * 10_000) / 10_000
      : current.saleCreditsPerCny;
  const nextUsd =
    patch.upstreamUsdToCnyRate !== undefined &&
    Number.isFinite(patch.upstreamUsdToCnyRate) &&
    patch.upstreamUsdToCnyRate > 0
      ? Math.round(patch.upstreamUsdToCnyRate * 10_000) / 10_000
      : current.upstreamUsdToCnyRate;
  return {
    unitName:
      patch.unitName !== undefined && patch.unitName.trim()
        ? patch.unitName.trim().slice(0, 20)
        : current.unitName,
    perCny: nextRecharge,
    rechargeCreditsPerCny: nextRecharge,
    saleCreditsPerCny: nextSale,
    upstreamUsdToCnyRate: nextUsd,
    rateVersion: current.rateVersion,
    roundingMode: patch.roundingMode ?? current.roundingMode,
  };
}

export function mergeMediaGatewayPatch(
  current: MediaGatewaySettings,
  patch: z.infer<typeof mediaGatewaySchema>,
): MediaGatewaySettings {
  return {
    asyncTasksEnabled: patch.asyncTasksEnabled ?? current.asyncTasksEnabled,
    syncProfileRoutingEnabled:
      patch.syncProfileRoutingEnabled ?? current.syncProfileRoutingEnabled,
    nativeAsyncEnabled: patch.nativeAsyncEnabled ?? current.nativeAsyncEnabled,
    videoEnabled: patch.videoEnabled ?? current.videoEnabled,
    workerClaimingEnabled:
      patch.workerClaimingEnabled ?? current.workerClaimingEnabled,
    requireVerifiedProfiles:
      patch.requireVerifiedProfiles ?? current.requireVerifiedProfiles,
    publicBaseUrl:
      patch.publicBaseUrl !== undefined
        ? patch.publicBaseUrl.trim().replace(/\/+$/, '')
        : current.publicBaseUrl,
    maxActiveImageTasksPerPrincipal:
      patch.maxActiveImageTasksPerPrincipal ??
      current.maxActiveImageTasksPerPrincipal,
    maxActiveVideoTasksPerPrincipal:
      patch.maxActiveVideoTasksPerPrincipal ??
      current.maxActiveVideoTasksPerPrincipal,
    maxGlobalOutboundSlots:
      patch.maxGlobalOutboundSlots ?? current.maxGlobalOutboundSlots,
    maxPerChannelOutboundSlots:
      patch.maxPerChannelOutboundSlots ?? current.maxPerChannelOutboundSlots,
  };
}

export function createSettingsRoutes(deps: SettingsRouteDeps): Hono {
  const router = new Hono();

  // Flush any active WAL group-commit transaction before returning 2xx on
  // mutating settings routes (including settings backup /import).
  router.use('*', async (c, next) => {
    await next();
    const method = c.req.method;
    if (
      (method === 'POST' ||
        method === 'PUT' ||
        method === 'PATCH' ||
        method === 'DELETE') &&
      c.res.status >= 200 &&
      c.res.status < 300
    ) {
      deps.db.flushGroupCommit({ rethrow: true });
    }
  });

  router.get('/', (c) => {
    return c.json({
      settings: deps.db.getSystemSettings(),
      webhookDelivery: deps.notifier?.getLastDelivery() ?? null,
      webhookDeliveryHistory: deps.notifier?.getDeliveryHistory() ?? [],
    });
  });

  const handleUpdateSettings = async (c: Context) => {
    const body = await c.req.json().catch(() => null);
    const parsed = updateSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const current = deps.db.getSystemSettings();
    if (deps.db.singleMerchant && (
      (parsed.data.merchantOnboarding && parsed.data.merchantOnboarding !== 'closed') ||
      Object.values(parsed.data.featureFlags ?? {}).some(Boolean)
    )) {
      return c.json({ error: 'single_merchant_only' }, 403);
    }

    const cleanedAliases = parsed.data.modelAliases
      ? Array.from(
          new Set(
            parsed.data.modelAliases.map((s) => s.trim()).filter(Boolean),
          ),
        )
      : undefined;

    const mergedWebhook = parsed.data.webhook
      ? mergeWebhookPatch(current.webhook, parsed.data.webhook, false)
      : undefined;
    if (mergedWebhook?.url) {
      const hookCheck = await validateUpstreamBaseUrlWithDns(
        mergedWebhook.url,
        { allowPrivateNetwork: false, allowQuery: true },
      );
      if (!hookCheck.ok) {
        return c.json(
          {
            error: 'invalid_request',
            message: `Webhook URL 不符合安全策略：${hookCheck.message}`,
          },
          400,
        );
      }
    }

    const cleanedPricing = parsed.data.modelPricing
      ? sanitizePricingRules(parsed.data.modelPricing, current.modelPricing)
      : undefined;

    const mergedDailyReport = parsed.data.dailyReport
      ? mergeDailyReportPatch(current.dailyReport, parsed.data.dailyReport)
      : undefined;

    const mergedAlertThresholds = parsed.data.alertThresholds
      ? mergeAlertThresholdsPatch(
          current.alertThresholds,
          parsed.data.alertThresholds,
        )
      : undefined;

    const mergedMagpieSync = parsed.data.magpieSync
      ? mergeMagpieSyncPatch(current.magpieSync, parsed.data.magpieSync)
      : undefined;

    const mergedAdaptiveRouting = parsed.data.adaptiveRouting
      ? mergeAdaptiveRoutingPatch(
          current.adaptiveRouting,
          parsed.data.adaptiveRouting,
        )
      : undefined;

    const mergedRelayQuota = parsed.data.relayQuota
      ? mergeRelayQuotaPatch(current.relayQuota, parsed.data.relayQuota)
      : undefined;

    const mergedCredits = parsed.data.credits
      ? mergeCreditsPatch(current.credits, parsed.data.credits)
      : undefined;

    const mergedMedia = parsed.data.media
      ? mergeMediaGatewayPatch(current.media, parsed.data.media)
      : undefined;

    const mergedVerification = parsed.data.verification
      ? { ...current.verification, ...parsed.data.verification }
      : undefined;
    const mergedObservability = parsed.data.observability
      ? {
          metricsEnabled:
            parsed.data.observability.metricsEnabled ??
            current.observability.metricsEnabled,
          metricsBearerToken:
            parsed.data.observability.metricsBearerToken !== undefined
              ? parsed.data.observability.metricsBearerToken.trim().slice(0, 256)
              : current.observability.metricsBearerToken,
        }
      : undefined;

    const mergedActiveHealthProbe: ActiveHealthProbeSettings | undefined =
      parsed.data.activeHealthProbe
        ? {
            enabled:
              parsed.data.activeHealthProbe.enabled ??
              current.activeHealthProbe.enabled,
            intervalSec:
              parsed.data.activeHealthProbe.intervalSec ??
              current.activeHealthProbe.intervalSec,
            idleThresholdSec:
              parsed.data.activeHealthProbe.idleThresholdSec ??
              current.activeHealthProbe.idleThresholdSec,
            maxChannelsPerTick:
              parsed.data.activeHealthProbe.maxChannelsPerTick ??
              current.activeHealthProbe.maxChannelsPerTick,
            consecutiveFailuresToCooldown:
              parsed.data.activeHealthProbe.consecutiveFailuresToCooldown ??
              current.activeHealthProbe.consecutiveFailuresToCooldown,
          }
        : undefined;

    const mergedFeatureFlags: FeatureFlagsSettings | undefined =
      parsed.data.featureFlags
        ? {
            multiHopResale:
              parsed.data.featureFlags.multiHopResale ??
              current.featureFlags.multiHopResale,
            merchantSelfService:
              parsed.data.featureFlags.merchantSelfService ??
              current.featureFlags.merchantSelfService,
            fraudArbitration3x:
              parsed.data.featureFlags.fraudArbitration3x ??
              current.featureFlags.fraudArbitration3x,
            publicMarket:
              parsed.data.featureFlags.publicMarket ??
              current.featureFlags.publicMarket,
          }
        : undefined;

    const settings = deps.db.updateSystemSettings({
      ...parsed.data,
      publicModelId: parsed.data.publicModelId?.trim(),
      modelAliases: cleanedAliases,
      webhook: mergedWebhook,
      modelPricing: cleanedPricing,
      dailyReport: mergedDailyReport,
      alertThresholds: mergedAlertThresholds,
      magpieSync: mergedMagpieSync,
      adaptiveRouting: mergedAdaptiveRouting,
      relayQuota: mergedRelayQuota,
      featureFlags: mergedFeatureFlags,
      rechargeNotice:
        parsed.data.rechargeNotice !== undefined
          ? parsed.data.rechargeNotice.trim().slice(0, 500)
          : undefined,
      credits: mergedCredits,
      verification: mergedVerification,
      observability: mergedObservability,
      activeHealthProbe: mergedActiveHealthProbe,
      announcement: parsed.data.announcement,
      privacyRedaction: parsed.data.privacyRedaction
        ? normalizePrivacyRedactionConfig({
            ...current.privacyRedaction,
            ...parsed.data.privacyRedaction,
          })
        : undefined,
      moderation: parsed.data.moderation
        ? normalizeModerationConfig({
            ...current.moderation,
            ...parsed.data.moderation,
          })
        : undefined,
      routingGroups:
        parsed.data.routingGroups !== undefined
          ? normalizeRoutingGroups(parsed.data.routingGroups)
          : undefined,
      media: mergedMedia,
    });

    deps.db.flushGroupCommit({ rethrow: true });

    return c.json({
      settings,
      webhookDelivery: deps.notifier?.getLastDelivery() ?? null,
      webhookDeliveryHistory: deps.notifier?.getDeliveryHistory() ?? [],
    });
  };

  router.patch('/', handleUpdateSettings);
  router.put('/', handleUpdateSettings);

  router.delete('/announcement-history/:id', (c) => {
    const id = c.req.param('id').trim();
    const current = deps.db.getSystemSettings();
    const nextHistory = current.announcementHistory.filter(
      (item) => item.id !== id,
    );
    const settings = deps.db.updateSystemSettings({
      announcementHistory: nextHistory,
    });
    deps.db.flushGroupCommit({ rethrow: true });
    return c.json({ settings });
  });

  router.post('/privacy-redaction/test', async (c) => {
    const body = await c.req.json().catch(() => null);
    const schema = z.object({
      text: z.string().min(1, '请输入测试文本').max(12_000),
      config: privacyRedactionSchema.optional(),
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message || '参数无效',
        },
        400,
      );
    }
    const current = deps.db.getSystemSettings().privacyRedaction;
    const effectiveCfg = parsed.data.config
      ? normalizePrivacyRedactionConfig({
          ...current,
          ...parsed.data.config,
          enabled: true,
        })
      : { ...current, enabled: true };
    return c.json(previewPrivacyRedaction(parsed.data.text, effectiveCfg));
  });

  router.post('/moderation/test', async (c) => {
    const body = await c.req.json().catch(() => null);
    const schema = z.object({
      text: z.string().min(1, '请输入测试文本').max(12_000),
      config: moderationSchema.optional(),
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message || '参数无效',
        },
        400,
      );
    }
    const current = deps.db.getSystemSettings().moderation;
    const effectiveCfg = parsed.data.config
      ? normalizeModerationConfig({
          ...current,
          ...parsed.data.config,
          enabled: true,
        })
      : { ...current, enabled: true };
    return c.json(previewModeration(parsed.data.text, effectiveCfg));
  });

  router.post('/daily-report/send', async (c) => {
    if (!deps.repo || !deps.runtime) {
      return c.json({ ok: false, error: '巡检日报依赖未初始化' }, 500);
    }
    const body = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean };
    const summary = buildDailyReportSummary(
      deps.db,
      deps.repo,
      deps.runtime,
    );
    if (body?.dryRun) {
      return c.json({ ok: true, dryRun: true, summary });
    }
    if (!deps.notifier) {
      return c.json({ ok: false, error: '告警通知服务未启用', summary }, 500);
    }
    const res = await deps.notifier.sendDailyReport(
      summary.title,
      summary.message,
      {
        reportDate: summary.reportDate,
        metrics: summary.metrics,
        manual: true,
      },
    );
    return c.json({
      ...res,
      summary,
      webhookDelivery: deps.notifier.getLastDelivery(),
      webhookDeliveryHistory: deps.notifier.getDeliveryHistory(),
    });
  });

  router.post('/webhook-test', async (c) => {
    if (!deps.notifier) {
      return c.json(
        { ok: false, error: '告警通知服务未启用' },
        500,
      );
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = webhookSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: parsed.error.issues[0]?.message ?? 'Webhook 参数无效',
        },
        400,
      );
    }
    const current = deps.db.getSystemSettings().webhook;
    const candidate = mergeWebhookPatch(current, parsed.data, true);
    if (candidate.url.trim()) {
      const hookCheck = await validateUpstreamBaseUrlWithDns(
        candidate.url.trim(),
        { allowPrivateNetwork: false, allowQuery: true },
      );
      if (!hookCheck.ok) {
        return c.json(
          {
            ok: false,
            error: `Webhook URL 不符合安全策略：${hookCheck.message}`,
          },
          400,
        );
      }
    }
    const res = await deps.notifier.sendTest(candidate);
    return c.json({
      ...res,
      webhookDelivery: deps.notifier.getLastDelivery(),
      webhookDeliveryHistory: deps.notifier.getDeliveryHistory(),
    });
  });

  registerSettingsBackupRoutes(router, deps);

  return router;
}
