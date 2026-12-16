import type { Hono } from 'hono';
import { z } from 'zod';
import { isValidQuietHoursRange } from '../../core/account-protector.js';
import { getPresetById } from '../../core/presets.js';
import { sanitizePricingRules } from '../../core/pricing.js';
import { normalizeRoutingGroups } from '../../core/routing-groups.js';
import {
  SettingsMigrationError,
  buildResaleValidationCandidate,
  exportV012ChannelRelations,
  importedChannelInviteGrantSchema,
  importedChannelInviteSchema,
  importedTeamGrantSchema,
  isImportedResaleChannel,
  restoreV012ChannelGrantsAndInvites,
  sortAndValidateImportedChannels,
  validateAndResolveImportedResale,
} from '../../core/settings-v012-migration.js';
import { SettlementService } from '../../core/settlement-worker.js';
import {
  canChannelEnablePrivateTarget,
  validateMerchantEndpointOverrides,
} from '../../core/ssrf.js';
import {
  buildUpstreamUrl,
  validateHealthProbeExpectedStatus,
  validateHealthProbePath,
} from '../../core/upstream.js';
import { MediaRepository } from '../../db/media/media-repo.js';
import {
  InvalidChannelFieldError,
  type ChannelRecord,
} from '../../db/repositories.js';
import { PLATFORM_MERCHANT_ID } from '../../db/sqlite.js';
import { APP_VERSION } from '../../version.js';
import {
  allowPrivateNetworkForContext,
  validateUpstreamBaseUrlWithDns,
} from '../channels.js';
import { channelMediaProfileInputSchema } from '../channels/media-profiles-routes.js';
import {
  mergeAdaptiveRoutingPatch,
  mergeAlertThresholdsPatch,
  mergeCreditsPatch,
  mergeDailyReportPatch,
  mergeMagpieSyncPatch,
  mergeMediaGatewayPatch,
  mergeRelayQuotaPatch,
  mergeWebhookPatch,
  updateSettingsSchema,
  type SettingsRouteDeps,
} from '../settings.js';

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const importedProtectionPolicySchema = z
  .object({
    preset: z.enum(['conservative', 'balanced', 'aggressive', 'custom']).optional(),
    maxActiveSessions: z.number().int().min(1).max(500).optional(),
    sessionIdleReleaseSec: z.number().int().min(30).max(86_400).optional(),
    minIntervalMs: z.number().int().min(0).max(60_000).optional(),
    jitterMs: z.number().int().min(0).max(60_000).optional(),
    maxInlineWaitMs: z.number().int().min(0).max(10_000).optional(),
    windows: z
      .object({
        rolling5hMaxRequests: z.number().int().min(1).max(10_000_000).nullable().optional(),
        rolling5hMaxTokens: z.number().int().min(1).max(100_000_000_000).nullable().optional(),
        dailyMaxRequests: z.number().int().min(1).max(10_000_000).nullable().optional(),
        weeklyMaxCostCny: z.number().positive().max(1_000_000).nullable().optional(),
      })
      .optional(),
    guardPercent: z.number().int().min(10).max(100).optional(),
    quietHoursBeijing: z
      .string()
      .refine((v) => !v.trim() || isValidQuietHoursRange(v.trim()), {
        message: '静默时段格式需为起止不同的 HH:MM-HH:MM',
      })
      .nullable()
      .optional(),
    stripGatewayUserAgent: z.boolean().optional(),
  })
  .optional();

const ALL_IMPORTED_PROTOCOLS = [
  'openai-chat',
  'openai-responses',
  'anthropic',
  'gemini',
  'openai-embeddings',
  'openai-rerank',
  'openai-images',
  'openai-audio-speech',
  'openai-audio-transcriptions',
] as const;

const ALL_OVERRIDE_TARGETS = [...ALL_IMPORTED_PROTOCOLS, 'models'] as const;

const importedChannelSchema = z.object({
  id: z.string().trim().max(80).optional(),
  name: z.string().min(1).max(80),
  providerPreset: z
    .enum([
      'opencode-go', 'opendesign-go', 'sub2api-relay', 'new-api-relay',
      'deepseek-official', 'gemini-official',
      'openrouter', 'siliconflow', 'openai-relay', 'magpie-plugin', 'magpie-local',
      'vllm', 'sglang', 'ollama', 'llamacpp',
      'claude-sub-relay', 'codex-sub-relay', 'custom',
    ])
    .default('custom'),
  providerLabel: z.string().max(60).optional().default(''),
  baseUrl: z.string().max(512).optional().default(''),
  apiKey: z.string().max(512).optional().default(''),
  apiKeys: z.array(z.string().max(512)).max(50).optional(),
  authType: z
    .enum(['bearer', 'x-api-key', 'custom-header', 'none'])
    .default('bearer'),
  authHeaderName: z
    .string()
    .max(80)
    .refine((v) => !v.trim() || HTTP_HEADER_NAME_RE.test(v.trim()), {
      message: '自定义鉴权头名称包含非法字符',
    })
    .optional()
    .default(''),
  upstreamModel: z.string().max(160).optional().default('*'),
  modelPatterns: z.array(z.string().min(1).max(120)).max(30).optional().default([]),
  protocols: z.array(z.enum(ALL_IMPORTED_PROTOCOLS)).min(1),
  endpointOverrides: z
    .object({
      'openai-chat': z.string().max(256).optional(),
      'openai-responses': z.string().max(256).optional(),
      anthropic: z.string().max(256).optional(),
      gemini: z.string().max(256).optional(),
      'openai-embeddings': z.string().max(256).optional(),
      'openai-rerank': z.string().max(256).optional(),
      'openai-images': z.string().max(256).optional(),
      'openai-audio-speech': z.string().max(256).optional(),
      'openai-audio-transcriptions': z.string().max(256).optional(),
      models: z.string().max(256).optional(),
    })
    .optional()
    .default({}),
  extraHeaders: z
    .record(z.string(), z.string())
    .refine(
      (obj) =>
        Object.keys(obj).every((k) => {
          const trimmed = k.trim();
          return !trimmed || HTTP_HEADER_NAME_RE.test(trimmed);
        }),
      { message: '额外请求头名称包含非法字符（仅支持 ASCII Token 字符）' },
    )
    .optional()
    .default({}),
  channelGroup: z.string().max(60).optional(),
  modelMap: z
    .record(z.string().min(1).max(120), z.string().min(1).max(160))
    .refine((obj) => Object.keys(obj).length <= 60, {
      message: '模型映射最多支持 60 条',
    })
    .optional(),
  quotaProbeType: z
    .enum([
      'auto',
      'new-api',
      'sub2api',
      'openai-billing',
      'deepseek-balance',
      'opencode-go',
      'none',
    ])
    .optional(),
  lowBalanceGuardCny: z.number().min(0).max(1_000_000).nullable().optional(),
  tier: z.number().int().min(1).max(9).default(1),
  weight: z.number().int().min(1).max(1000).default(100),
  maxConcurrency: z.number().int().min(1).max(500).default(6),
  rpmLimit: z.number().int().min(1).max(10_000).nullable().optional(),
  quotaGuardPercent: z.number().int().min(10).max(100).nullable().optional(),
  healthProbePath: z
    .string()
    .max(200)
    .refine((val) => validateHealthProbePath(val).ok, {
      message: '自定义健康探针路径需为以 / 开头的安全同源相对路径（禁止完整 URL、// 或 ..）',
    })
    .optional(),
  healthProbeExpectedStatus: z
    .string()
    .max(64)
    .refine((val) => validateHealthProbeExpectedStatus(val).ok, {
      message: '期望状态码格式无效（支持如 200、200,204 或 2xx）',
    })
    .optional(),
  enabled: z.boolean().default(true),
  notes: z.string().max(300).optional().default(''),
  ownerMerchantId: z.string().trim().min(1).max(80).optional(),
  visibility: z.enum(['public', 'invite', 'team', 'private']).optional(),
  sourceType: z
    .enum(['official_payg', 'subscription_relay', 'self_hosted'])
    .optional(),
  merchantMultiplier: z.number().min(0.01).max(100).optional(),
  engineType: z
    .enum([
      'auto',
      'vllm',
      'sglang',
      'ollama',
      'llamacpp',
      'openai-compatible',
      'cloud',
    ])
    .optional(),
  maxContextTokens: z
    .number()
    .int()
    .min(512)
    .max(10_000_000)
    .nullable()
    .optional(),
  concurrencyMode: z.enum(['manual', 'auto']).optional(),
  minConcurrency: z.number().int().min(1).max(500).optional(),
  keepWarm: z.boolean().optional(),
  protectionPolicy: importedProtectionPolicySchema,
  allowResale: z.boolean().optional(),
  allowPrivateTarget: z.boolean().optional(),
  upstreamChannelId: z.string().trim().max(80).nullable().optional(),
  upstreamChannelName: z.string().trim().max(80).nullable().optional(),
  riskAcknowledgedAt: z.number().int().positive().nullable().optional(),
});

export function registerSettingsBackupRoutes(
  router: Hono,
  deps: SettingsRouteDeps,
): void {
  const importedMediaProfileSchema = channelMediaProfileInputSchema.extend({
    id: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9_.-]+$/),
    channelId: z.string().trim().min(1).max(80).optional(),
    channelName: z.string().trim().min(1).max(80).optional(),
  });

  const importBundleSchema = z.object({
    mode: z.enum(['merge', 'replace']).default('merge'),
    dryRun: z.boolean().optional().default(false),
    bundle: z.object({
      schemaVersion: z.number().int().min(1).max(4).optional().default(1),
      settings: updateSettingsSchema.optional(),
      channels: z.array(importedChannelSchema).max(100).optional().default([]),
      mediaProfiles: z.array(importedMediaProfileSchema).max(500).optional().default([]),
      channelTeamGrants: z.array(importedTeamGrantSchema).max(2000).optional().default([]),
      channelInvites: z.array(importedChannelInviteSchema).max(2000).optional().default([]),
      channelInviteGrants: z.array(importedChannelInviteGrantSchema).max(5000).optional().default([]),
    }),
  });
  router.get('/export', (c) => {
    const rawIncludeSecrets = c.req.query('includeSecrets')?.trim().toLowerCase();
    const includeSecrets =
      rawIncludeSecrets === 'true' || rawIncludeSecrets === '1';
    const settings = deps.db.getSystemSettings();
    const channels = deps.repo ? deps.repo.listChannels() : [];

    const exportedSettings = {
      ...settings,
      webhook: {
        ...settings.webhook,
        url: includeSecrets ? settings.webhook.url : '',
        hasWebhookUrl: Boolean(settings.webhook.url),
      },
      observability: {
        ...settings.observability,
        metricsBearerToken: includeSecrets
          ? settings.observability.metricsBearerToken
          : '',
      },
    };

    const relations = exportV012ChannelRelations(
      deps.db,
      channels,
      includeSecrets,
    );
    const mediaRepo = new MediaRepository(deps.db, '');
    const exportedMediaProfiles = mediaRepo.listMediaProfiles().map((p) => ({
      ...p,
      channelName: relations.channelNameById.get(p.channelId) ?? undefined,
    }));

    c.header('cache-control', 'no-store');
    return c.json({
      schemaVersion: 4,
      appVersion: APP_VERSION,
      exportedAt: new Date().toISOString(),
      redacted: !includeSecrets,
      settings: exportedSettings,
      channels: channels.map((ch) => ({
        id: ch.id,
        name: ch.name,
        providerPreset: ch.providerPreset,
        providerLabel: ch.providerLabel,
        baseUrl: ch.baseUrl,
        apiKey: includeSecrets ? ch.apiKey : '',
        apiKeys: includeSecrets ? (ch.apiKeys ?? []) : [],
        hasApiKey: Boolean(ch.apiKey),
        authType: ch.authType,
        authHeaderName: ch.authHeaderName,
        upstreamModel: ch.upstreamModel,
        modelPatterns: ch.modelPatterns,
        protocols: ch.protocols,
        endpointOverrides: ch.endpointOverrides,
        extraHeaders: ch.extraHeaders,
        channelGroup: ch.channelGroup,
        modelMap: ch.modelMap,
        quotaProbeType: ch.quotaProbeType,
        lowBalanceGuardCny: ch.lowBalanceGuardCny,
        tier: ch.tier,
        weight: ch.weight,
        maxConcurrency: ch.maxConcurrency,
        rpmLimit: ch.rpmLimit,
        quotaGuardPercent: ch.quotaGuardPercent,
        healthProbePath: ch.healthProbePath,
        healthProbeExpectedStatus: ch.healthProbeExpectedStatus,
        enabled: ch.enabled,
        notes: ch.notes,
        ownerMerchantId: ch.ownerMerchantId,
        visibility: ch.visibility,
        sourceType: ch.sourceType,
        merchantMultiplier: ch.merchantMultiplier,
        engineType: ch.engineType,
        maxContextTokens: ch.maxContextTokens,
        concurrencyMode: ch.concurrencyMode,
        minConcurrency: ch.minConcurrency,
        keepWarm: ch.keepWarm,
        protectionPolicy: ch.protectionPolicy,
        allowResale: ch.allowResale,
        allowPrivateTarget: ch.allowPrivateTarget,
        upstreamChannelId: ch.upstreamChannelId,
        upstreamChannelName: ch.upstreamChannelId
          ? (relations.channelNameById.get(ch.upstreamChannelId) ?? null)
          : null,
        riskAcknowledgedAt: ch.riskAcknowledgedAt,
      })),
      channelTeamGrants: relations.channelTeamGrants,
      channelInvites: relations.channelInvites,
      channelInviteGrants: relations.channelInviteGrants,
      mediaProfiles: exportedMediaProfiles,
    });
  });

  router.get('/security-audit', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
    return c.json({
      items: deps.db.listSecurityAuditLogs(limit),
    });
  });

  router.post('/import', async (c) => {
    if (!deps.repo) {
      return c.json(
        { error: 'unavailable', message: '导入功能未初始化' },
        500,
      );
    }
    const body = await c.req.json().catch(() => null);
    const parsed = importBundleSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '配置文件格式无效',
        },
        400,
      );
    }

    const { mode, dryRun, bundle } = parsed.data;
    if (deps.db.singleMerchant && (
      bundle.channels.some((ch) =>
        (ch.ownerMerchantId ?? PLATFORM_MERCHANT_ID) !== PLATFORM_MERCHANT_ID ||
        isImportedResaleChannel(ch)
      ) ||
      Object.values(bundle.settings?.featureFlags ?? {}).some(Boolean) ||
      (bundle.settings?.merchantOnboarding && bundle.settings.merchantOnboarding !== 'closed')
    )) {
      return c.json({ error: 'single_merchant_only' }, 403);
    }
    const existingChannels = deps.repo.listChannels();
    const existingById = new Map(existingChannels.map((ch) => [ch.id, ch]));
    const existingByName = new Map(
      existingChannels.map((ch) => [ch.name.trim().toLowerCase(), ch]),
    );

    const topo = sortAndValidateImportedChannels(
      bundle.channels,
      existingChannels,
      mode,
    );
    if (!topo.ok) {
      return c.json({ error: 'invalid_request', message: topo.message }, 400);
    }
    const orderedChannels = topo.ordered;

    let toCreate = 0;
    let toUpdate = 0;
    let preservedKeys = 0;
    let missingKeys = 0;
    const isOperator = allowPrivateNetworkForContext(c);
    if (bundle.settings?.webhook?.url?.trim()) {
      const hookCheck = await validateUpstreamBaseUrlWithDns(
        bundle.settings.webhook.url.trim(),
        { allowPrivateNetwork: false, allowQuery: true },
      );
      if (!hookCheck.ok) {
        return c.json(
          {
            error: 'invalid_request',
            message: `导入失败：Webhook URL ${hookCheck.message}`,
          },
          400,
        );
      }
    }

    const settlement = new SettlementService(
      deps.db,
      deps.repo,
      undefined,
      deps.runtime,
    );
    const effectiveMultiHopResale =
      bundle.settings?.featureFlags?.multiHopResale ??
      deps.db.getSystemSettings().featureFlags.multiHopResale;
    for (const item of orderedChannels) {
      const existing =
        mode === 'merge'
          ? existingByName.get(item.name.trim().toLowerCase())
          : undefined;
      const isResale = isImportedResaleChannel(item);
      const effectiveEnabled = item.enabled ?? existing?.enabled ?? true;
      if (isResale && effectiveEnabled && !effectiveMultiHopResale) {
        return c.json(
          {
            error: 'feature_disabled',
            message: `导入失败：多跳转卖功能当前未开启，无法导入已启用的转卖渠道 "${item.name}"`,
          },
          403,
        );
      }
      const effectiveOwnerMerchantId =
        item.ownerMerchantId ?? existing?.ownerMerchantId ?? PLATFORM_MERCHANT_ID;
      const preset = getPresetById(item.providerPreset);
      const effectiveSourceType =
        item.sourceType ??
        existing?.sourceType ??
        preset?.defaultSourceType ??
        'official_payg';
      const requestedAllowPrivate =
        item.allowPrivateTarget !== undefined
          ? Boolean(item.allowPrivateTarget)
          : Boolean(existing?.allowPrivateTarget);
      if (
        requestedAllowPrivate &&
        (!isOperator ||
          isResale ||
          !canChannelEnablePrivateTarget({
            ownerMerchantId: effectiveOwnerMerchantId,
            sourceType: effectiveSourceType,
          }))
      ) {
        return c.json(
          {
            error: 'invalid_request',
            message: `导入失败：渠道 "${item.name}" 仅平台自营自建引擎渠道允许开启 allowPrivateTarget`,
          },
          400,
        );
      }
      if (effectiveOwnerMerchantId !== PLATFORM_MERCHANT_ID) {
        const overrideErr = validateMerchantEndpointOverrides(
          item.endpointOverrides,
        );
        if (overrideErr) {
          return c.json(
            {
              error: 'invalid_request',
              message: `导入失败：渠道 "${item.name}" ${overrideErr}`,
            },
            400,
          );
        }
      }
      if (!isResale) {
        const urlCheck = await validateUpstreamBaseUrlWithDns(item.baseUrl, {
          allowPrivateNetwork: requestedAllowPrivate,
        });
        if (!urlCheck.ok) {
          return c.json(
            {
              error: 'invalid_request',
              message: `导入失败：渠道 "${item.name}" ${urlCheck.message}`,
            },
            400,
          );
        }
        if (item.endpointOverrides) {
          for (const proto of ALL_OVERRIDE_TARGETS) {
            if (!item.endpointOverrides[proto]) continue;
            const overrideTarget = buildUpstreamUrl(
              {
                baseUrl: item.baseUrl,
                endpointOverrides: item.endpointOverrides,
              },
              proto,
            );
            const ovCheck = await validateUpstreamBaseUrlWithDns(overrideTarget, {
              allowPrivateNetwork: requestedAllowPrivate,
            });
            if (!ovCheck.ok) {
              return c.json(
                {
                  error: 'invalid_request',
                  message: `导入失败：渠道 "${item.name}" ${ovCheck.message}`,
                },
                400,
              );
            }
          }
        }
      }
      if (
        item.ownerMerchantId &&
        !deps.repo.merchantExists(item.ownerMerchantId)
      ) {
        return c.json(
          {
            error: 'invalid_merchant',
            message: `导入失败：渠道 "${item.name}" 归属的商家 ${item.ownerMerchantId} 不存在`,
          },
          400,
        );
      }
      const depCheck = settlement.checkPublicChannelDeposit({
        merchantId: effectiveOwnerMerchantId,
        visibility: item.visibility ?? existing?.visibility ?? 'public',
        enabled: effectiveEnabled,
      });
      if (!depCheck.ok) {
        return c.json(
          {
            error: 'deposit_required',
            message: `导入失败（渠道 "${item.name}"）：${depCheck.message}`,
            requiredDepositCny: depCheck.requiredCny,
            depositBalanceCny: depCheck.currentCny,
          },
          400,
        );
      }
      if (
        item.minConcurrency !== undefined &&
        item.minConcurrency > item.maxConcurrency
      ) {
        return c.json(
          {
            error: 'invalid_request',
            message: `导入失败：渠道 "${item.name}" 的 minConcurrency (${item.minConcurrency}) 不能大于 maxConcurrency (${item.maxConcurrency})`,
          },
          400,
        );
      }
      const matchedExisting = existingByName.get(item.name.trim().toLowerCase());
      if (mode === 'merge' && matchedExisting) {
        toUpdate += 1;
        if (!item.apiKey.trim() && matchedExisting.apiKey) {
          preservedKeys += 1;
        }
      } else {
        toCreate += 1;
        if (!item.apiKey.trim() && item.authType !== 'none' && !isResale) {
          missingKeys += 1;
        }
      }
    }

    const toDelete = mode === 'replace' ? existingChannels.length : 0;

    if (dryRun) {
      return c.json({
        ok: true,
        dryRun: true,
        mode,
        summary: {
          willUpdateSettings: Boolean(bundle.settings),
          toCreate,
          toUpdate,
          toDelete,
          preservedKeys,
          missingKeys,
        },
      });
    }

    let updatedSettings = deps.db.getSystemSettings();
    const deletedChannelIds: string[] = [];
    const channelsToClearQuota: string[] = [];
    const channelsToResetKeyPool: string[] = [];
    const channelsToRefresh: ChannelRecord[] = [];
    const selfHostedToForget: string[] = [];
    const selfHostedToPoll: ChannelRecord[] = [];

    let restoredGrantSummary = {
      restoredTeamGrants: 0,
      skippedTeamGrants: 0,
      restoredInvites: 0,
      skippedInvites: 0,
      restoredInviteGrants: 0,
    };
    const channelIdBySourceId = new Map<string, string>();
    const channelIdByNameLower = new Map<string, string>();
    let resaleValidationErrMessage = '';

    deps.db.flushGroupCommit({ rethrow: true });
    deps.db.raw.exec('BEGIN IMMEDIATE');
    try {
      if (bundle.settings) {
        const cleanedAliases = bundle.settings.modelAliases
          ? Array.from(
              new Set(
                bundle.settings.modelAliases.map((s) => s.trim()).filter(Boolean),
              ),
            )
          : undefined;
        const mergedWebhook = bundle.settings.webhook
          ? mergeWebhookPatch(
              updatedSettings.webhook,
              bundle.settings.webhook,
              mode === 'merge',
            )
          : undefined;
        const cleanedPricing = bundle.settings.modelPricing
          ? sanitizePricingRules(
              bundle.settings.modelPricing,
              updatedSettings.modelPricing,
            )
          : undefined;
        const mergedDailyReport = bundle.settings.dailyReport
          ? mergeDailyReportPatch(
              updatedSettings.dailyReport,
              bundle.settings.dailyReport,
            )
          : undefined;
        const mergedAlertThresholds = bundle.settings.alertThresholds
          ? mergeAlertThresholdsPatch(
              updatedSettings.alertThresholds,
              bundle.settings.alertThresholds,
            )
          : undefined;
        const mergedMagpieSync = bundle.settings.magpieSync
          ? mergeMagpieSyncPatch(
              updatedSettings.magpieSync,
              bundle.settings.magpieSync,
            )
          : undefined;
        const mergedAdaptiveRouting = bundle.settings.adaptiveRouting
          ? mergeAdaptiveRoutingPatch(
              updatedSettings.adaptiveRouting,
              bundle.settings.adaptiveRouting,
            )
          : undefined;
        const mergedRelayQuota = bundle.settings.relayQuota
          ? mergeRelayQuotaPatch(
              updatedSettings.relayQuota,
              bundle.settings.relayQuota,
            )
          : undefined;
        const mergedCredits = bundle.settings.credits
          ? mergeCreditsPatch(updatedSettings.credits, bundle.settings.credits)
          : undefined;
        const mergedMedia = bundle.settings.media
          ? mergeMediaGatewayPatch(updatedSettings.media, bundle.settings.media)
          : undefined;
        const mergedVerification = bundle.settings.verification
          ? { ...updatedSettings.verification, ...bundle.settings.verification }
          : undefined;
        const mergedObservability = bundle.settings.observability
          ? {
              metricsEnabled:
                bundle.settings.observability.metricsEnabled ??
                updatedSettings.observability.metricsEnabled,
              metricsBearerToken:
                bundle.settings.observability.metricsBearerToken?.trim()
                  ? bundle.settings.observability.metricsBearerToken.trim().slice(0, 256)
                  : updatedSettings.observability.metricsBearerToken,
            }
          : undefined;

        updatedSettings = deps.db.updateSystemSettings({
          ...bundle.settings,
          publicModelId: bundle.settings.publicModelId?.trim(),
          modelAliases: cleanedAliases,
          webhook: mergedWebhook,
          modelPricing: cleanedPricing,
          dailyReport: mergedDailyReport,
          alertThresholds: mergedAlertThresholds,
          magpieSync: mergedMagpieSync,
          adaptiveRouting: mergedAdaptiveRouting,
          relayQuota: mergedRelayQuota,
          credits: mergedCredits,
          verification: mergedVerification,
          observability: mergedObservability,
          activeHealthProbe: bundle.settings.activeHealthProbe
            ? {
                ...updatedSettings.activeHealthProbe,
                ...bundle.settings.activeHealthProbe,
              }
            : undefined,
          announcement: bundle.settings.announcement,
          privacyRedaction: bundle.settings.privacyRedaction,
          routingGroups:
            bundle.settings.routingGroups !== undefined
              ? normalizeRoutingGroups(bundle.settings.routingGroups)
              : undefined,
          media: mergedMedia,
        });
      }

      if (mode === 'replace') {
        for (const old of existingChannels) {
          deps.db.raw
            .prepare('DELETE FROM media_profiles WHERE channel_id = ?')
            .run(old.id);
          deps.repo.deleteChannel(old.id);
          deletedChannelIds.push(old.id);
          if (old.allowPrivateTarget) {
            deps.db.recordSecurityAudit({
              actorUserId: c.get('user')?.id ?? 'operator',
              action: 'channel_private_target_disabled',
              targetType: 'channel',
              targetId: old.id,
              details: {
                channelName: old.name,
                baseUrl: old.baseUrl,
                ownerMerchantId: old.ownerMerchantId,
                sourceType: old.sourceType,
                previousAllowPrivateTarget: true,
                allowPrivateTarget: false,
                via: 'settings_import_replace',
              },
            });
          }
        }
      }

      for (const item of orderedChannels) {
        const safeOwnerMerchantId = item.ownerMerchantId;
        const isResale = isImportedResaleChannel(item);
        const existing =
          mode === 'merge'
            ? existingByName.get(item.name.trim().toLowerCase())
            : undefined;

        let resolvedUpstreamChannelId: string | null = null;
        let resolvedResaleSourceType: ChannelRecord['sourceType'] | undefined;
        if (isResale) {
          const refName = item.upstreamChannelName?.trim().toLowerCase() || '';
          const refId = item.upstreamChannelId?.trim() || '';
          const mappedId =
            (refName ? channelIdByNameLower.get(refName) : undefined) ??
            (refId ? channelIdBySourceId.get(refId) : undefined) ??
            (mode === 'merge' && refName ? existingByName.get(refName)?.id : undefined) ??
            (mode === 'merge' && refId ? existingById.get(refId)?.id : undefined) ??
            null;
          const upstreamCh = mappedId ? deps.repo.getChannelById(mappedId) : undefined;
          if (!upstreamCh) {
            resaleValidationErrMessage = `导入失败：转卖渠道 "${item.name}" 引用的上游渠道不存在`;
            throw new Error(resaleValidationErrMessage);
          }
          const matchesUpstream = (chName: string, chId?: string) =>
            chName.trim().toLowerCase() === upstreamCh.name.trim().toLowerCase() ||
            Boolean(chId && chId === item.upstreamChannelId);
          restoreV012ChannelGrantsAndInvites({
            db: deps.db,
            repo: deps.repo,
            channelIdBySourceId,
            channelIdByNameLower,
            channelTeamGrants: bundle.channelTeamGrants.filter((g) =>
              matchesUpstream(g.channelName, g.channelId),
            ),
            channelInvites: bundle.channelInvites.filter((inv) =>
              matchesUpstream(inv.channelName, inv.channelId),
            ),
            channelInviteGrants: bundle.channelInviteGrants.filter((ig) =>
              matchesUpstream(ig.channelName, ig.channelId),
            ),
          });
          const candidate = buildResaleValidationCandidate({
            id: existing?.id ?? '__import_resale_check__',
            name: item.name,
            ownerMerchantId:
              safeOwnerMerchantId ?? existing?.ownerMerchantId ?? PLATFORM_MERCHANT_ID,
            upstreamChannel: upstreamCh,
            merchantMultiplier: item.merchantMultiplier ?? existing?.merchantMultiplier ?? 1.0,
            visibility: item.visibility ?? existing?.visibility ?? 'public',
            enabled: item.enabled ?? existing?.enabled ?? true,
            allowResale: item.allowResale ?? existing?.allowResale ?? true,
            protocols: Array.from(new Set(item.protocols)),
          });
          const resaleCheck = validateAndResolveImportedResale({
            db: deps.db,
            repo: deps.repo,
            candidate,
          });
          if (!resaleCheck.ok) {
            resaleValidationErrMessage = resaleCheck.message;
            throw new Error(resaleValidationErrMessage);
          }
          resolvedUpstreamChannelId = upstreamCh.id;
          resolvedResaleSourceType = resaleCheck.rootSourceType;
        }

        if (existing) {
          const updated = deps.repo.updateChannel(existing.id, {
            providerPreset: item.providerPreset,
            providerLabel: item.providerLabel,
            baseUrl: isResale ? '' : item.baseUrl,
            apiKey: isResale ? '' : item.apiKey.trim() ? item.apiKey : undefined,
            apiKeys: isResale
              ? []
              : item.apiKeys && item.apiKeys.length > 0
                ? item.apiKeys
                : undefined,
            authType: isResale ? 'none' : item.authType,
            authHeaderName: item.authHeaderName,
            upstreamModel: item.upstreamModel,
            modelPatterns: item.modelPatterns,
            protocols: Array.from(new Set(item.protocols)),
            endpointOverrides: item.endpointOverrides,
            extraHeaders: item.extraHeaders,
            channelGroup: item.channelGroup,
            modelMap: item.modelMap,
            quotaProbeType: isResale ? 'none' : item.quotaProbeType,
            lowBalanceGuardCny: item.lowBalanceGuardCny,
            tier: item.tier,
            weight: item.weight,
            maxConcurrency: item.maxConcurrency,
            rpmLimit: item.rpmLimit ?? null,
            quotaGuardPercent: item.quotaGuardPercent ?? null,
            healthProbePath: isResale ? '' : item.healthProbePath,
            healthProbeExpectedStatus: isResale
              ? ''
              : item.healthProbeExpectedStatus,
            enabled: item.enabled,
            notes: item.notes,
            ownerMerchantId: safeOwnerMerchantId,
            visibility: item.visibility,
            sourceType: resolvedResaleSourceType ?? item.sourceType,
            merchantMultiplier: item.merchantMultiplier,
            engineType: item.engineType,
            maxContextTokens: item.maxContextTokens,
            concurrencyMode: item.concurrencyMode,
            minConcurrency: item.minConcurrency,
            keepWarm: item.keepWarm,
            protectionPolicy: item.protectionPolicy,
            allowResale: item.allowResale,
            allowPrivateTarget: isResale ? false : item.allowPrivateTarget,
            upstreamChannelId: resolvedUpstreamChannelId,
            riskAcknowledgedAt: item.riskAcknowledgedAt,
          });
          if (updated) {
            channelIdByNameLower.set(updated.name.trim().toLowerCase(), updated.id);
            if (item.id) channelIdBySourceId.set(item.id, updated.id);
          }
          if (
            updated &&
            existing.allowPrivateTarget !== updated.allowPrivateTarget
          ) {
            deps.db.recordSecurityAudit({
              actorUserId: c.get('user')?.id ?? 'operator',
              action: updated.allowPrivateTarget
                ? 'channel_private_target_enabled'
                : 'channel_private_target_disabled',
              targetType: 'channel',
              targetId: updated.id,
              details: {
                channelName: updated.name,
                baseUrl: updated.baseUrl,
                ownerMerchantId: updated.ownerMerchantId,
                sourceType: updated.sourceType,
                previousAllowPrivateTarget: existing.allowPrivateTarget,
                allowPrivateTarget: updated.allowPrivateTarget,
                via: 'settings_import',
              },
            });
          }
          if (updated) {
            const keysChanged =
              JSON.stringify(existing.apiKeys ?? []) !==
              JSON.stringify(updated.apiKeys ?? []);
            if (keysChanged) {
              channelsToResetKeyPool.push(updated.id);
            }
            const connectionChanged =
              existing.baseUrl !== updated.baseUrl ||
              existing.apiKey !== updated.apiKey ||
              keysChanged ||
              existing.providerPreset !== updated.providerPreset ||
              existing.authType !== updated.authType ||
              existing.authHeaderName !== updated.authHeaderName;
            if (
              updated.quotaProbeType === 'none' ||
              existing.quotaProbeType !== updated.quotaProbeType ||
              connectionChanged
            ) {
              channelsToClearQuota.push(updated.id);
            }
            if (
              updated.enabled &&
              updated.apiKey.trim() &&
              updated.healthStatus !== 'quarantined'
            ) {
              channelsToRefresh.push(updated);
            }
            const selfHostedChanged =
              connectionChanged ||
              existing.engineType !== updated.engineType ||
              existing.sourceType !== updated.sourceType ||
              existing.enabled !== updated.enabled;
            if (selfHostedChanged) {
              selfHostedToForget.push(updated.id);
              if (
                updated.enabled &&
                updated.sourceType === 'self_hosted' &&
                updated.healthStatus !== 'quarantined'
              ) {
                selfHostedToPoll.push(updated);
              }
            }
          }
        } else {
          const created = deps.repo.createChannel({
            ...item,
            baseUrl: isResale ? '' : item.baseUrl,
            apiKey: isResale ? '' : item.apiKey,
            apiKeys: isResale ? [] : item.apiKeys,
            authType: isResale ? 'none' : item.authType,
            quotaProbeType: isResale ? 'none' : item.quotaProbeType,
            healthProbePath: isResale ? '' : item.healthProbePath,
            healthProbeExpectedStatus: isResale
              ? ''
              : item.healthProbeExpectedStatus,
            sourceType: resolvedResaleSourceType ?? item.sourceType,
            allowPrivateTarget: isResale ? false : item.allowPrivateTarget,
            ownerMerchantId: safeOwnerMerchantId,
            protocols: Array.from(new Set(item.protocols)),
            upstreamChannelId: resolvedUpstreamChannelId,
            riskAcknowledgedAt: item.riskAcknowledgedAt ?? null,
          });
          channelIdByNameLower.set(created.name.trim().toLowerCase(), created.id);
          if (item.id) channelIdBySourceId.set(item.id, created.id);
          if (created.allowPrivateTarget) {
            deps.db.recordSecurityAudit({
              actorUserId: c.get('user')?.id ?? 'operator',
              action: 'channel_private_target_enabled',
              targetType: 'channel',
              targetId: created.id,
              details: {
                channelName: created.name,
                baseUrl: created.baseUrl,
                ownerMerchantId: created.ownerMerchantId,
                sourceType: created.sourceType,
                allowPrivateTarget: true,
                via: 'settings_import',
              },
            });
          }
          if (
            created.enabled &&
            created.apiKey.trim() &&
            created.healthStatus !== 'quarantined'
          ) {
            channelsToRefresh.push(created);
          }
          if (
            created.enabled &&
            created.sourceType === 'self_hosted' &&
            created.healthStatus !== 'quarantined'
          ) {
            selfHostedToPoll.push(created);
          }
        }
      }

      restoredGrantSummary = restoreV012ChannelGrantsAndInvites({
        db: deps.db,
        repo: deps.repo,
        channelIdBySourceId,
        channelIdByNameLower,
        channelTeamGrants: bundle.channelTeamGrants,
        channelInvites: bundle.channelInvites,
        channelInviteGrants: bundle.channelInviteGrants,
      });

      if (bundle.mediaProfiles.length > 0) {
        const mediaRepo = new MediaRepository(deps.db, '');
        for (const mp of bundle.mediaProfiles) {
          const refName = mp.channelName?.trim().toLowerCase() || '';
          const refId = mp.channelId?.trim() || '';
          const targetChannelId =
            (refName ? channelIdByNameLower.get(refName) : undefined) ??
            (refId ? channelIdBySourceId.get(refId) : undefined) ??
            (mode === 'merge' && refName
              ? existingByName.get(refName)?.id
              : undefined) ??
            (mode === 'merge' && refId
              ? existingById.get(refId)?.id
              : undefined) ??
            null;
          if (!targetChannelId) continue;
          mediaRepo.upsertMediaProfile({
            id: mp.id,
            version: mp.version ?? 1,
            channelId: targetChannelId,
            enabled: mp.enabled,
            verifiedAt: mp.verifiedAt ?? null,
            entryModel: mp.entryModel,
            upstreamModel: mp.upstreamModel,
            operation: mp.operation,
            adapterId: mp.adapterId,
            credentialGroup: mp.credentialGroup,
            submitModes: Array.from(new Set(mp.submitModes)),
            supportsCancel: mp.supportsCancel,
            allowedSizes: Array.from(new Set(mp.allowedSizes)),
            allowedQualities: Array.from(new Set(mp.allowedQualities)),
            ...(mp.defaultSize !== undefined ? { defaultSize: mp.defaultSize } : {}),
            ...(mp.defaultQuality !== undefined
              ? { defaultQuality: mp.defaultQuality }
              : {}),
            autoSpecPolicy: mp.autoSpecPolicy,
            maxBatchN: mp.maxBatchN,
            partialDeliveryPolicy: mp.partialDeliveryPolicy,
            supportedResponseFormats: Array.from(
              new Set(mp.supportedResponseFormats),
            ),
            defaultResponseFormat: mp.defaultResponseFormat,
            ...(mp.maxResponseBytesPerUnit !== undefined
              ? { maxResponseBytesPerUnit: mp.maxResponseBytesPerUnit }
              : {}),
            ...(mp.maxTotalResponseBytes !== undefined
              ? { maxTotalResponseBytes: mp.maxTotalResponseBytes }
              : {}),
            ...(mp.editSpec ? { editSpec: mp.editSpec } : {}),
            ...(mp.videoSpec ? { videoSpec: mp.videoSpec } : {}),
            allowedDownloadDomains: Array.from(
              new Set(mp.allowedDownloadDomains.map((d) => d.toLowerCase())),
            ),
            pricing: mp.pricing,
            ...(mp.legacyPerRequestCompat
              ? { legacyPerRequestCompat: mp.legacyPerRequestCompat }
              : {}),
          });
        }
      }

      deps.db.raw.exec('COMMIT');
    } catch (err) {
      try {
        deps.db.raw.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction is not active
      }
      deps.db.invalidateSettingsCache();
      deps.db.invalidateChannelAccessCache();
      deps.repo.invalidateCaches();
      if (err instanceof SettingsMigrationError) {
        return c.json({ error: err.code, message: err.message }, err.statusCode);
      }
      if (err instanceof InvalidChannelFieldError) {
        return c.json({ error: 'invalid_request', message: err.message }, 400);
      }
      if (resaleValidationErrMessage) {
        return c.json(
          { error: 'invalid_request', message: resaleValidationErrMessage },
          400,
        );
      }
      return c.json(
        {
          error: 'import_failed',
          message: err instanceof Error ? err.message : '导入配置失败，已回滚',
        },
        500,
      );
    }

    for (const id of deletedChannelIds) {
      deps.runtime?.removeChannel(id);
      deps.usagePoller?.forgetChannel(id);
      deps.selfHostedPoller?.forgetChannel(id);
    }
    for (const id of channelsToResetKeyPool) {
      deps.runtime?.keyPool.resetChannel(id);
    }
    for (const id of channelsToClearQuota) {
      deps.runtime?.clearChannelQuota(id);
      deps.usagePoller?.forgetChannel(id);
    }
    for (const id of selfHostedToForget) {
      deps.selfHostedPoller?.forgetChannel(id);
    }
    for (const ch of channelsToRefresh) {
      deps.usagePoller?.triggerAsyncRefresh(ch, 0);
    }
    for (const ch of selfHostedToPoll) {
      if (!ch.upstreamChannelId) {
        void deps.selfHostedPoller?.pollChannelOnce(ch).catch(() => {});
      }
    }

    return c.json({
      ok: true,
      dryRun: false,
      mode,
      settings: updatedSettings,
      summary: {
        willUpdateSettings: Boolean(bundle.settings),
        created: toCreate,
        updated: toUpdate,
        deleted: toDelete,
        preservedKeys,
        missingKeys,
        restoredTeamGrants: restoredGrantSummary.restoredTeamGrants,
        restoredInvites: restoredGrantSummary.restoredInvites,
        restoredInviteGrants: restoredGrantSummary.restoredInviteGrants,
      },
    });
  });
}
