import type { Hono } from 'hono';
import { getPresetById } from '../../core/presets.js';
import type { ChannelRuntimeSnapshot } from '../../core/runtime-state.js';
import type { SettlementService } from '../../core/settlement-worker.js';
import {
  canChannelEnablePrivateTarget,
  validateMerchantEndpointOverrides,
  validateUpstreamBaseUrlWithDns,
} from '../../core/ssrf.js';
import { buildUpstreamUrl } from '../../core/upstream.js';
import { resolveEffectiveQuotaProbeType } from '../../core/usage-poller.js';
import type { MerchantPortalRepository } from '../../db/merchant-portal-repo.js';
import {
  InvalidChannelFieldError,
  normalizeSubscriptionProtectionPolicy,
  type ChannelRecord,
} from '../../db/repositories.js';
import { PLATFORM_MERCHANT_ID } from '../../db/sqlite.js';
import {
  allowPrivateNetworkForContext,
  cleanExtraHeaders,
  cleanOverrides,
  createChannelSchema,
  updateChannelSchema,
  type ChannelsRouteDeps,
} from './schemas.js';

class ResaleCheckFailedError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function registerChannelAdminCrudRoutes(
  router: Hono,
  deps: ChannelsRouteDeps,
  helpers: {
    settlement: SettlementService | null;
    portalRepo: MerchantPortalRepository | null;
    buildSnapshot: (ch: ChannelRecord, now?: number) => ChannelRuntimeSnapshot;
  },
): void {
  const { settlement, portalRepo, buildSnapshot } = helpers;

  const runWithOptionalSavepoint = <T>(name: string, fn: () => T): T =>
    deps.db ? deps.db.withSavepoint(name, fn) : fn();

  router.get('/', (c) => {
    const now = Date.now();
    const channels = deps.repo.listChannels();
    const usageMap = deps.repo.getChannelWindowUsageMap(5 * 60 * 60 * 1000, now);
    const settings = deps.db?.getSystemSettings();
    const adaptivePolicy = settings?.adaptiveRouting;
    const usdToCnyRate = settings?.relayQuota?.usdToCnyRate ?? 7.2;
    const items = channels.map((ch) => ({
      ...deps.repo.toPublicChannel(ch, {
        runtime: deps.runtime.getChannelSnapshot(
          ch.id,
          now,
          ch.quotaGuardPercent,
          adaptivePolicy,
          ch.lowBalanceGuardCny,
          usdToCnyRate,
          ch,
        ),
        window5h: usageMap.get(ch.id) ?? {
          requests5h: 0,
          tokens5h: 0,
          cacheReadTokens5h: 0,
          errors5h: 0,
        },
      }),
      magpiePluginAccount:
        deps.magpiePlugins?.getPublicAccountForChannel(ch.id) ?? null,
    }));
    return c.json({ channels: items });
  });

  router.post('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = createChannelSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const upstreamChannelId =
      typeof parsed.data.upstreamChannelId === 'string' &&
      parsed.data.upstreamChannelId.trim().length > 0
        ? parsed.data.upstreamChannelId.trim()
        : null;
    const ownerMerchantId =
      parsed.data.ownerMerchantId ?? PLATFORM_MERCHANT_ID;
    if (deps.db?.singleMerchant && ownerMerchantId !== PLATFORM_MERCHANT_ID) {
      return c.json({ error: 'single_merchant_only' }, 403);
    }

    if (
      parsed.data.ownerMerchantId !== undefined &&
      !deps.repo.merchantExists(parsed.data.ownerMerchantId)
    ) {
      return c.json(
        { error: 'invalid_request', message: '指定的所属商家不存在' },
        400,
      );
    }

    let resolvedProtocols = parsed.data.protocols
      ? Array.from(new Set(parsed.data.protocols))
      : undefined;
    let resolvedSourceType = parsed.data.sourceType;
    let resolvedBaseUrl = parsed.data.baseUrl.trim();
    let resolvedApiKey = parsed.data.apiKey;
    let resolvedAuthType = parsed.data.authType;

    const mapOperatorResaleError = (code: string, message: string) => {
      if (code === 'upstream_not_accessible' || code === 'upstream_not_found') {
        return c.json(
          {
            error: 'upstream_not_accessible',
            message: '指定的上游渠道不存在或无权访问',
          },
          404,
        );
      }
      if (code === 'upstream_group_not_allowed') {
        return c.json({ error: code, message }, 403);
      }
      return c.json({ error: code, message }, 400);
    };

    let resaleCandidate: ChannelRecord | null = null;
    if (upstreamChannelId) {
      if (deps.db && !deps.db.getSystemSettings().featureFlags.multiHopResale) {
        return c.json(
          {
            error: 'feature_disabled',
            message: '多跳转卖功能当前未开启',
          },
          403,
        );
      }
      const upstream = deps.repo.getChannelById(upstreamChannelId);
      if (!upstream) {
        return c.json(
          { error: 'upstream_not_found', message: '指定的上游渠道不存在' },
          400,
        );
      }
      const nextMultiplier = parsed.data.merchantMultiplier ?? 1.0;
      if (nextMultiplier < 1.0) {
        return c.json(
          {
            error: 'resale_multiplier_too_low',
            message: '转卖渠道的商家倍率不得低于 1.0（禁止低于成本倒挂）',
          },
          400,
        );
      }
      if (portalRepo) {
        const nowTs = Date.now();
        resaleCandidate = {
          id: '__new_resale__',
          name: parsed.data.name,
          providerPreset: parsed.data.providerPreset,
          providerLabel: parsed.data.providerLabel ?? '',
          baseUrl: '',
          apiKey: '',
          authType: 'none',
          authHeaderName: '',
          upstreamModel: parsed.data.upstreamModel || upstream.upstreamModel,
          modelPatterns: parsed.data.modelPatterns ?? [],
          protocols: resolvedProtocols ?? upstream.protocols,
          endpointOverrides: {},
          extraHeaders: {},
          channelGroup: parsed.data.channelGroup ?? 'default',
          modelMap: parsed.data.modelMap ?? {},
          quotaProbeType: 'none',
          lowBalanceGuardCny: null,
          tier: parsed.data.tier,
          weight: parsed.data.weight,
          maxConcurrency: parsed.data.maxConcurrency,
          rpmLimit: parsed.data.rpmLimit ?? null,
          quotaGuardPercent: null,
          healthProbePath: '',
          healthProbeExpectedStatus: '',
          enabled: parsed.data.enabled,
          notes: parsed.data.notes,
          ownerMerchantId,
          visibility: parsed.data.visibility ?? 'public',
          sourceType: resolvedSourceType ?? upstream.sourceType,
          merchantMultiplier: nextMultiplier,
          reputationScore: 80,
          verificationStatus: 'unverified',
          lastProbedAt: null,
          engineType: 'auto',
          maxContextTokens: null,
          concurrencyMode: 'manual',
          minConcurrency: 1,
          keepWarm: false,
          protectionPolicy: normalizeSubscriptionProtectionPolicy(),
          healthStatus: 'healthy',
          quarantineReason: '',
          quarantinedAt: null,
          allowResale: parsed.data.allowResale ?? true,
          allowPrivateTarget: false,
          upstreamChannelId,
          riskAcknowledgedAt: null,
          createdAt: nowTs,
          updatedAt: nowTs,
        };
      } else {
        resolvedSourceType = upstream.sourceType;
        resolvedProtocols = resolvedProtocols ?? [...upstream.protocols];
      }
      resolvedBaseUrl = '';
      resolvedApiKey = '';
      resolvedAuthType = 'none';
      if (parsed.data.allowPrivateTarget) {
        return c.json(
          {
            error: 'invalid_request',
            message: '转卖渠道不支持开启 allowPrivateTarget',
          },
          400,
        );
      }
    } else {
      if (!resolvedProtocols || resolvedProtocols.length === 0) {
        return c.json(
          { error: 'invalid_request', message: '至少选择一个支持的协议' },
          400,
        );
      }
      const presetForSource = getPresetById(parsed.data.providerPreset);
      const effectiveSourceForPrivateCheck =
        resolvedSourceType ??
        presetForSource?.defaultSourceType ??
        'official_payg';
      const requestedAllowPrivate = Boolean(parsed.data.allowPrivateTarget);
      if (
        requestedAllowPrivate &&
        (!allowPrivateNetworkForContext(c) ||
          !canChannelEnablePrivateTarget({
            ownerMerchantId,
            sourceType: effectiveSourceForPrivateCheck,
          }))
      ) {
        return c.json(
          {
            error: 'invalid_request',
            message:
              '仅平台自营（mch_platform）的自建引擎（self_hosted）渠道允许开启 allowPrivateTarget',
          },
          400,
        );
      }
      if (ownerMerchantId !== PLATFORM_MERCHANT_ID) {
        const overrideErr = validateMerchantEndpointOverrides(
          parsed.data.endpointOverrides,
        );
        if (overrideErr) {
          return c.json(
            { error: 'invalid_request', message: overrideErr },
            400,
          );
        }
      }
      const linkedPluginAccount =
        parsed.data.magpiePluginAccountId && deps.magpiePlugins
          ? deps.magpiePlugins.repo.getAccount(parsed.data.magpiePluginAccountId)
          : undefined;
      if (parsed.data.magpiePluginAccountId && !linkedPluginAccount) {
        return c.json(
          { error: 'invalid_request', message: '关联的 Magpie 订阅账号不存在' },
          400,
        );
      }
      if (
        linkedPluginAccount &&
        linkedPluginAccount.mode === 'native' &&
        !resolvedBaseUrl
      ) {
        resolvedBaseUrl =
          linkedPluginAccount.extra.baseUrl ||
          `https://magpie-plugin.local/${encodeURIComponent(linkedPluginAccount.providerId)}`;
      }
      const skipVirtualPluginDns =
        Boolean(linkedPluginAccount && linkedPluginAccount.mode === 'native') &&
        ownerMerchantId === PLATFORM_MERCHANT_ID &&
        resolvedBaseUrl.startsWith('https://magpie-plugin.local/');
      if (!skipVirtualPluginDns) {
        const urlCheck = await validateUpstreamBaseUrlWithDns(resolvedBaseUrl, {
          allowPrivateNetwork: requestedAllowPrivate,
        });
        if (!urlCheck.ok) {
          return c.json(
            { error: 'invalid_request', message: urlCheck.message },
            400,
          );
        }
      }
      const cleanedCreateOverrides = cleanOverrides(
        parsed.data.endpointOverrides,
      );
      for (const proto of [
        'openai-chat',
        'openai-responses',
        'anthropic',
        'gemini',
        'openai-embeddings',
        'openai-rerank',
        'openai-images',
        'openai-audio-speech',
        'openai-audio-transcriptions',
        'models',
      ] as const) {
        if (!cleanedCreateOverrides[proto]) continue;
        const overrideTarget = buildUpstreamUrl(
          {
            baseUrl: resolvedBaseUrl,
            endpointOverrides: cleanedCreateOverrides,
          },
          proto,
        );
        const ovCheck = await validateUpstreamBaseUrlWithDns(overrideTarget, {
          allowPrivateNetwork: requestedAllowPrivate,
        });
        if (!ovCheck.ok) {
          return c.json(
            { error: 'invalid_request', message: ovCheck.message },
            400,
          );
        }
      }
    }

    if (settlement) {
      const depCheck = settlement.checkPublicChannelDeposit({
        merchantId: ownerMerchantId,
        visibility: parsed.data.visibility ?? 'public',
        enabled: parsed.data.enabled ?? true,
      });
      if (!depCheck.ok) {
        return c.json(
          {
            error: 'deposit_insufficient',
            message: depCheck.message,
            requiredDepositCny: depCheck.requiredCny,
            currentDepositCny: depCheck.currentCny,
          },
          400,
        );
      }
    }

    const preset = getPresetById(parsed.data.providerPreset);
    const providerLabel =
      parsed.data.providerLabel?.trim() ||
      preset?.providerLabel ||
      (upstreamChannelId ? '转售渠道' : '自定义提供商');

    let created!: ChannelRecord;
    try {
      created = runWithOptionalSavepoint('sp_admin_create_channel', () => {
        if (resaleCandidate && portalRepo) {
          deps.repo.invalidateCaches();
          const check = portalRepo.validateChannelResaleMutation({
            candidateChannel: resaleCandidate,
            repo: deps.repo,
          });
          if (!check.ok) {
            throw new ResaleCheckFailedError(check.code, check.message);
          }
          resolvedSourceType = check.root.sourceType;
          resolvedProtocols = resolvedProtocols ?? [...check.root.protocols];
        }

        const nextChannel = deps.repo.createChannel({
          ...parsed.data,
          baseUrl: resolvedBaseUrl,
          apiKey: resolvedApiKey,
          apiKeys: upstreamChannelId ? [] : parsed.data.apiKeys,
          authType: resolvedAuthType,
          providerLabel,
          protocols: resolvedProtocols ?? ['openai-chat'],
          endpointOverrides: upstreamChannelId
            ? {}
            : cleanOverrides(parsed.data.endpointOverrides),
          extraHeaders: upstreamChannelId
            ? {}
            : cleanExtraHeaders(parsed.data.extraHeaders),
          channelGroup:
            parsed.data.channelGroup?.trim() ||
            preset?.defaultChannelGroup ||
            'default',
          quotaProbeType: upstreamChannelId
            ? 'none'
            : (parsed.data.quotaProbeType ??
              preset?.defaultQuotaProbeType ??
              'auto'),
          modelMap: parsed.data.modelMap,
          lowBalanceGuardCny: parsed.data.lowBalanceGuardCny ?? null,
          sourceType: resolvedSourceType,
          allowResale: parsed.data.allowResale,
          allowPrivateTarget: upstreamChannelId
            ? false
            : Boolean(parsed.data.allowPrivateTarget),
          upstreamChannelId,
          riskAcknowledgedAt: parsed.data.riskAcknowledged ? Date.now() : null,
          removeParams: parsed.data.removeParams,
          promptCacheInjectMode: parsed.data.promptCacheInjectMode,
        });
        if (nextChannel.allowPrivateTarget && deps.db) {
          deps.db.recordSecurityAudit({
            actorUserId: c.get('user')?.id ?? 'operator',
            action: 'channel_private_target_enabled',
            targetType: 'channel',
            targetId: nextChannel.id,
            details: {
              channelName: nextChannel.name,
              baseUrl: nextChannel.baseUrl,
              ownerMerchantId: nextChannel.ownerMerchantId,
              sourceType: nextChannel.sourceType,
              allowPrivateTarget: true,
            },
          });
        }
        return nextChannel;
      });
    } catch (err) {
      deps.repo.invalidateCaches();
      if (err instanceof ResaleCheckFailedError) {
        return mapOperatorResaleError(err.code, err.message);
      }
      if (err instanceof InvalidChannelFieldError) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      throw err;
    }

    if (parsed.data.magpiePluginAccountId && deps.magpiePlugins) {
      deps.magpiePlugins.repo.bindAccountToChannel(
        parsed.data.magpiePluginAccountId,
        created.id,
      );
    }

    if (
      !created.upstreamChannelId &&
      created.enabled &&
      (created.apiKey.trim() ||
        created.providerPreset === 'magpie-plugin' ||
        created.providerPreset === 'magpie-local')
    ) {
      deps.usagePoller?.triggerAsyncRefresh(created, 0);
    }
    if (
      !created.upstreamChannelId &&
      created.enabled &&
      created.sourceType === 'self_hosted' &&
      created.healthStatus !== 'quarantined'
    ) {
      void deps.selfHostedPoller?.pollChannelOnce(created).catch(() => {});
    }

    return c.json(
      {
        channel: {
          ...deps.repo.toPublicChannel(created, {
            runtime: buildSnapshot(created),
          }),
          magpiePluginAccount:
            deps.magpiePlugins?.getPublicAccountForChannel(created.id) ?? null,
        },
      },
      201,
    );
  });

  router.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = updateChannelSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const existing = deps.repo.getChannelById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }

    const nextUpstreamChannelId =
      parsed.data.upstreamChannelId !== undefined
        ? typeof parsed.data.upstreamChannelId === 'string' &&
          parsed.data.upstreamChannelId.trim().length > 0
          ? parsed.data.upstreamChannelId.trim()
          : null
        : existing.upstreamChannelId;

    if (
      nextUpstreamChannelId &&
      deps.db &&
      !deps.db.getSystemSettings().featureFlags.multiHopResale &&
      (parsed.data.upstreamChannelId !== undefined ||
        parsed.data.enabled === true)
    ) {
      return c.json(
        {
          error: 'feature_disabled',
          message: '多跳转卖功能当前未开启',
        },
        403,
      );
    }

    const nextMerchantId =
      parsed.data.ownerMerchantId ?? existing.ownerMerchantId;
    if (deps.db?.singleMerchant && nextMerchantId !== PLATFORM_MERCHANT_ID) {
      return c.json({ error: 'single_merchant_only' }, 403);
    }
    const nextSourceType = parsed.data.sourceType ?? existing.sourceType;
    const nextAllowPrivateTarget = nextUpstreamChannelId
      ? false
      : (parsed.data.allowPrivateTarget ?? existing.allowPrivateTarget);

    if (nextUpstreamChannelId && parsed.data.allowPrivateTarget) {
      return c.json(
        {
          error: 'invalid_request',
          message: '转卖渠道不支持开启 allowPrivateTarget',
        },
        400,
      );
    }

    if (
      nextAllowPrivateTarget &&
      (!allowPrivateNetworkForContext(c) ||
        !canChannelEnablePrivateTarget({
          ownerMerchantId: nextMerchantId,
          sourceType: nextSourceType,
        }))
    ) {
      return c.json(
        {
          error: 'invalid_request',
          message:
            '仅平台自营（mch_platform）的自建引擎（self_hosted）渠道允许开启 allowPrivateTarget',
        },
        400,
      );
    }

    let effectiveLinkedPluginAccount =
      parsed.data.magpiePluginAccountId !== undefined
        ? parsed.data.magpiePluginAccountId && deps.magpiePlugins
          ? deps.magpiePlugins.repo.getAccount(
              parsed.data.magpiePluginAccountId,
            )
          : undefined
        : deps.magpiePlugins?.repo.getAccountByChannelId(existing.id);
    if (
      parsed.data.magpiePluginAccountId &&
      deps.magpiePlugins &&
      !effectiveLinkedPluginAccount
    ) {
      return c.json(
        { error: 'invalid_request', message: '关联的 Magpie 订阅账号不存在' },
        400,
      );
    }

    if (!nextUpstreamChannelId) {
      if (
        existing.upstreamChannelId &&
        !existing.baseUrl &&
        parsed.data.baseUrl === undefined
      ) {
        return c.json(
          {
            error: 'invalid_request',
            message: '转为直连渠道时必须提供有效的上游 Base URL',
          },
          400,
        );
      }

      const nextBaseUrl =
        parsed.data.baseUrl !== undefined
          ? parsed.data.baseUrl
          : existing.baseUrl;
      const nextOverrides =
        parsed.data.endpointOverrides !== undefined
          ? cleanOverrides(parsed.data.endpointOverrides)
          : existing.endpointOverrides;

      if (nextMerchantId !== PLATFORM_MERCHANT_ID) {
        const overrideErr = validateMerchantEndpointOverrides(nextOverrides);
        if (overrideErr) {
          return c.json(
            { error: 'invalid_request', message: overrideErr },
            400,
          );
        }
      }

      const skipVirtualPluginDns =
        Boolean(
          effectiveLinkedPluginAccount &&
            effectiveLinkedPluginAccount.mode === 'native',
        ) &&
        nextMerchantId === PLATFORM_MERCHANT_ID &&
        nextBaseUrl.startsWith('https://magpie-plugin.local/');

      const needsUrlRecheck =
        parsed.data.baseUrl !== undefined ||
        parsed.data.allowPrivateTarget !== undefined ||
        parsed.data.endpointOverrides !== undefined ||
        parsed.data.ownerMerchantId !== undefined ||
        parsed.data.sourceType !== undefined ||
        parsed.data.magpiePluginAccountId !== undefined;

      if (needsUrlRecheck) {
        if (!skipVirtualPluginDns) {
          const urlCheck = await validateUpstreamBaseUrlWithDns(nextBaseUrl, {
            allowPrivateNetwork: nextAllowPrivateTarget,
          });
          if (!urlCheck.ok) {
            return c.json(
              { error: 'invalid_request', message: urlCheck.message },
              400,
            );
          }
        }
        for (const proto of [
          'openai-chat',
          'openai-responses',
          'anthropic',
          'gemini',
          'openai-embeddings',
          'openai-rerank',
          'openai-images',
          'openai-audio-speech',
          'openai-audio-transcriptions',
          'models',
        ] as const) {
          if (!nextOverrides[proto]) continue;
          const overrideTarget = buildUpstreamUrl(
            { baseUrl: nextBaseUrl, endpointOverrides: nextOverrides },
            proto,
          );
          const ovCheck = await validateUpstreamBaseUrlWithDns(overrideTarget, {
            allowPrivateNetwork: nextAllowPrivateTarget,
          });
          if (!ovCheck.ok) {
            return c.json(
              { error: 'invalid_request', message: ovCheck.message },
              400,
            );
          }
        }
      }
    }

    if (
      parsed.data.ownerMerchantId !== undefined &&
      !deps.repo.merchantExists(parsed.data.ownerMerchantId)
    ) {
      return c.json(
        { error: 'invalid_request', message: '指定的所属商家不存在' },
        400,
      );
    }

    const nextMultiplier =
      parsed.data.merchantMultiplier ?? existing.merchantMultiplier;

    if (nextUpstreamChannelId && nextMultiplier < 1.0) {
      return c.json(
        {
          error: 'resale_multiplier_too_low',
          message: '转卖渠道的商家倍率不得低于 1.0（禁止低于成本倒挂）',
        },
        400,
      );
    }

    const nextVisibility = parsed.data.visibility ?? existing.visibility;
    const nextEnabled = parsed.data.enabled ?? existing.enabled;

    if (settlement) {
      const depCheck = settlement.checkPublicChannelDeposit({
        merchantId: nextMerchantId,
        visibility: nextVisibility,
        enabled: nextEnabled,
      });
      if (!depCheck.ok) {
        return c.json(
          {
            error: 'deposit_insufficient',
            message: depCheck.message,
            requiredDepositCny: depCheck.requiredCny,
            currentDepositCny: depCheck.currentCny,
          },
          400,
        );
      }
    }

    const needsResaleValidation = Boolean(
      portalRepo &&
        (nextUpstreamChannelId !== null ||
          parsed.data.upstreamChannelId !== undefined ||
          parsed.data.ownerMerchantId !== undefined ||
          (parsed.data.merchantMultiplier !== undefined &&
            deps.repo.listChannels().some((ch) => ch.upstreamChannelId === id))),
    );

    let updated: ChannelRecord | undefined;
    try {
      updated = runWithOptionalSavepoint('sp_admin_update_channel', () => {
        let resaleRootSourceType: ChannelRecord['sourceType'] | undefined;
        if (needsResaleValidation && portalRepo) {
          deps.repo.invalidateCaches();
          const candidate: ChannelRecord = {
            ...existing,
            ownerMerchantId: nextMerchantId,
            visibility: nextVisibility,
            enabled: nextEnabled,
            channelGroup: parsed.data.channelGroup ?? existing.channelGroup,
            merchantMultiplier: nextMultiplier,
            allowResale: parsed.data.allowResale ?? existing.allowResale,
            upstreamChannelId: nextUpstreamChannelId,
          };
          const check = portalRepo.validateChannelResaleMutation({
            candidateChannel: candidate,
            repo: deps.repo,
          });
          if (!check.ok) {
            throw new ResaleCheckFailedError(check.code, check.message);
          }
          if (nextUpstreamChannelId) {
            resaleRootSourceType = check.root.sourceType;
          }
        }

        const nextChannel = deps.repo.updateChannel(id, {
          ...parsed.data,
          allowPrivateTarget: nextUpstreamChannelId
            ? false
            : parsed.data.allowPrivateTarget,
          ...(nextUpstreamChannelId
            ? {
                baseUrl: '',
                clearApiKey: true,
                apiKeys: [],
                authType: 'none' as const,
                endpointOverrides: {},
                extraHeaders: {},
                quotaProbeType: 'none' as const,
                ...(resaleRootSourceType
                  ? { sourceType: resaleRootSourceType }
                  : {}),
              }
            : {}),
          upstreamChannelId:
            parsed.data.upstreamChannelId !== undefined
              ? nextUpstreamChannelId
              : undefined,
          protocols: parsed.data.protocols
            ? Array.from(new Set(parsed.data.protocols))
            : undefined,
          endpointOverrides:
            !nextUpstreamChannelId && parsed.data.endpointOverrides
              ? cleanOverrides(parsed.data.endpointOverrides)
              : nextUpstreamChannelId
                ? {}
                : undefined,
          extraHeaders:
            !nextUpstreamChannelId && parsed.data.extraHeaders
              ? cleanExtraHeaders(parsed.data.extraHeaders)
              : nextUpstreamChannelId
                ? {}
                : undefined,
          riskAcknowledgedAt: parsed.data.riskAcknowledged
            ? (existing.riskAcknowledgedAt ?? Date.now())
            : undefined,
          removeParams: parsed.data.removeParams,
          promptCacheInjectMode: parsed.data.promptCacheInjectMode,
          forceRevokeRemovedKeys: parsed.data.forceRevokeRemovedKeys,
        });
        if (
          nextChannel &&
          parsed.data.forceRevokeRemovedKeys === true &&
          deps.db
        ) {
          deps.db.recordSecurityAudit({
            actorUserId: c.get('user')?.id ?? 'operator',
            action: 'channel_retiring_keys_force_revoked',
            targetType: 'channel',
            targetId: nextChannel.id,
            details: {
              channelName: nextChannel.name,
              previousRetiringKeyCount: existing.retiringApiKeys?.length ?? 0,
              retiringKeyCount: nextChannel.retiringApiKeys?.length ?? 0,
            },
          });
        }
        if (
          nextChannel &&
          existing.allowPrivateTarget !== nextChannel.allowPrivateTarget &&
          deps.db
        ) {
          deps.db.recordSecurityAudit({
            actorUserId: c.get('user')?.id ?? 'operator',
            action: nextChannel.allowPrivateTarget
              ? 'channel_private_target_enabled'
              : 'channel_private_target_disabled',
            targetType: 'channel',
            targetId: nextChannel.id,
            details: {
              channelName: nextChannel.name,
              baseUrl: nextChannel.baseUrl,
              ownerMerchantId: nextChannel.ownerMerchantId,
              sourceType: nextChannel.sourceType,
              previousAllowPrivateTarget: existing.allowPrivateTarget,
              allowPrivateTarget: nextChannel.allowPrivateTarget,
            },
          });
        }
        return nextChannel;
      });
    } catch (err) {
      deps.repo.invalidateCaches();
      if (err instanceof ResaleCheckFailedError) {
        if (
          err.code === 'upstream_not_accessible' ||
          err.code === 'upstream_not_found'
        ) {
          return c.json(
            {
              error: 'upstream_not_accessible',
              message: '指定的上游渠道不存在或无权访问',
            },
            404,
          );
        }
        const status =
          err.code === 'upstream_group_not_allowed' ? 403 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if (err instanceof InvalidChannelFieldError) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      throw err;
    }

    if (!updated) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }

    // Auto-unquarantine when a quarantined channel's API key or key pool is replaced
    const keysChanged =
      JSON.stringify(existing.apiKeys ?? []) !==
      JSON.stringify(updated.apiKeys ?? []);
    if (keysChanged) {
      deps.runtime.keyPool.resetChannel(id);
    }
    const incomingApiKey = parsed.data.apiKey?.trim() ?? '';
    if (
      existing.healthStatus === 'quarantined' &&
      !parsed.data.clearApiKey &&
      ((incomingApiKey.length > 0 && incomingApiKey !== existing.apiKey) ||
        (keysChanged && (updated.apiKeys?.length ?? 0) > 0))
    ) {
      updated = deps.repo.unquarantineChannel(id) ?? updated;
      deps.runtime.clearCooldown(id);
    }

    const prevBoundPluginAccountId =
      deps.magpiePlugins?.repo.getAccountByChannelId(existing.id)?.id ?? null;
    if (parsed.data.magpiePluginAccountId !== undefined && deps.magpiePlugins) {
      if (parsed.data.magpiePluginAccountId) {
        deps.magpiePlugins.repo.bindAccountToChannel(
          parsed.data.magpiePluginAccountId,
          updated.id,
        );
      } else {
        deps.magpiePlugins.repo.unbindChannel(updated.id);
      }
      effectiveLinkedPluginAccount = parsed.data.magpiePluginAccountId
        ? deps.magpiePlugins.repo.getAccount(parsed.data.magpiePluginAccountId)
        : undefined;
    }
    const nextBoundPluginAccountId = effectiveLinkedPluginAccount?.id ?? null;
    const pluginBindingChanged =
      prevBoundPluginAccountId !== nextBoundPluginAccountId;

    const connectionChanged =
      existing.baseUrl !== updated.baseUrl ||
      existing.apiKey !== updated.apiKey ||
      keysChanged ||
      existing.providerPreset !== updated.providerPreset ||
      existing.authType !== updated.authType ||
      existing.authHeaderName !== updated.authHeaderName ||
      pluginBindingChanged;
    if (
      updated.quotaProbeType === 'none' ||
      existing.quotaProbeType !== updated.quotaProbeType ||
      connectionChanged
    ) {
      deps.runtime.clearChannelQuota(id);
      deps.usagePoller?.forgetChannel(id);
    }

    const shouldRefreshQuota =
      connectionChanged ||
      existing.quotaProbeType !== updated.quotaProbeType ||
      (!existing.enabled && updated.enabled);
    if (
      shouldRefreshQuota &&
      !updated.upstreamChannelId &&
      updated.enabled &&
      (updated.apiKey.trim() ||
        updated.providerPreset === 'magpie-plugin' ||
        updated.providerPreset === 'magpie-local' ||
        Boolean(effectiveLinkedPluginAccount)) &&
      updated.healthStatus !== 'quarantined'
    ) {
      deps.usagePoller?.triggerAsyncRefresh(updated, 0);
    }

    const selfHostedConfigChanged =
      connectionChanged ||
      existing.engineType !== updated.engineType ||
      existing.sourceType !== updated.sourceType ||
      (!existing.enabled && updated.enabled);
    if (selfHostedConfigChanged) {
      deps.selfHostedPoller?.forgetChannel(id);
      if (
        !updated.upstreamChannelId &&
        updated.enabled &&
        updated.sourceType === 'self_hosted' &&
        updated.healthStatus !== 'quarantined'
      ) {
        void deps.selfHostedPoller?.pollChannelOnce(updated).catch(() => {});
      }
    }

    return c.json({
      channel: {
        ...deps.repo.toPublicChannel(updated, {
          runtime: buildSnapshot(updated),
        }),
        magpiePluginAccount:
          deps.magpiePlugins?.getPublicAccountForChannel(updated.id) ?? null,
      },
    });
  });

  router.delete('/:id', (c) => {
    const id = c.req.param('id');
    const existing = deps.repo.getChannelById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const forceDelete =
      c.req.query('force') === '1' || c.req.query('force') === 'true';
    if (!forceDelete && deps.db) {
      const row = deps.db.raw
        .prepare(
          `SELECT COUNT(*) AS cnt FROM media_tasks
           WHERE channel_id = ?
             AND status NOT IN ('succeeded', 'failed', 'cancelled')`,
        )
        .get(id) as { cnt?: number } | undefined;
      const activeMediaTasks = Math.trunc(Number(row?.cnt ?? 0));
      if (activeMediaTasks > 0) {
        return c.json(
          {
            error: 'active_media_tasks_exist',
            message: `该渠道仍有 ${activeMediaTasks} 个未完成的媒体任务，无法直接删除（请先禁用渠道待任务完成后删除，或传 force=1 强制删除）`,
            activeMediaTasks,
          },
          409,
        );
      }
    }
    const deleted = deps.repo.deleteChannel(id);
    if (!deleted) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    deps.magpiePlugins?.repo.unbindChannel(id);
    if (existing?.allowPrivateTarget && deps.db) {
      deps.db.recordSecurityAudit({
        actorUserId: c.get('user')?.id ?? 'operator',
        action: 'channel_private_target_disabled',
        targetType: 'channel',
        targetId: id,
        details: {
          channelName: existing.name,
          baseUrl: existing.baseUrl,
          ownerMerchantId: existing.ownerMerchantId,
          sourceType: existing.sourceType,
          previousAllowPrivateTarget: true,
          allowPrivateTarget: false,
          via: 'channel_delete',
        },
      });
    }
    deps.runtime.removeChannel(id);
    deps.usagePoller?.forgetChannel(id);
    deps.selfHostedPoller?.forgetChannel(id);
    return c.json({ ok: true });
  });

  router.get('/:id/tunnel-script', (c) => {
    const id = c.req.param('id');
    const ch = deps.repo.getChannelById(id);
    if (!ch) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    let remotePort = '18001';
    try {
      const u = new URL(ch.baseUrl);
      if (u.port) remotePort = u.port;
    } catch {
      // keep default port
    }
    const localEnginePort = ch.engineType === 'ollama' ? '11434' : '8000';
    const sshHost = (c.req.query('sshHost') ?? 'root@你的服务器IP').trim().slice(0, 120);
    const autosshCmd = `autossh -M 0 -N -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -R 127.0.0.1:${remotePort}:127.0.0.1:${localEnginePort} ${sshHost}`;
    const vllmCmd = `vllm serve "${ch.upstreamModel || 'Qwen/Qwen3-35B-A3B'}" --host 127.0.0.1 --port ${localEnginePort} --enable-prefix-caching --max-num-seqs ${ch.maxActiveUsers ?? 4}`;
    const slotSnapshot = deps.runtime.activeUserSlots.getSnapshot(
      ch.id,
      ch.maxActiveUsers,
      ch.activeUserIdleSec,
    );
    return c.json({
      channelId: ch.id,
      channelName: ch.name,
      speedTier: ch.speedTier ?? 'standard',
      remoteTunnelPort: Number(remotePort) || 18001,
      localEnginePort: Number(localEnginePort),
      activeUserSlots: slotSnapshot,
      autosshCommand: autosshCmd,
      vllmCommand: vllmCmd,
    });
  });

  router.post('/:id/duplicate', (c) => {
    const id = c.req.param('id');
    const source = deps.repo.getChannelById(id);
    if (!source) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    if (source.upstreamChannelId) {
      if (deps.db && !deps.db.getSystemSettings().featureFlags.multiHopResale) {
        return c.json(
          {
            error: 'feature_disabled',
            message: '多跳转卖功能当前未开启',
          },
          403,
        );
      }
      if (portalRepo) {
        deps.repo.invalidateCaches();
        const check = portalRepo.validateChannelResaleMutation({
          candidateChannel: {
            ...source,
            id: '__duplicate_resale_candidate__',
          },
          repo: deps.repo,
        });
        if (!check.ok) {
          if (
            check.code === 'upstream_not_accessible' ||
            check.code === 'upstream_not_found'
          ) {
            return c.json(
              {
                error: 'upstream_not_accessible',
                message: '指定的上游渠道不存在或无权访问',
              },
              404,
            );
          }
          if (check.code === 'upstream_group_not_allowed') {
            return c.json(
              { error: check.code, message: check.message },
              403,
            );
          }
          return c.json({ error: check.code, message: check.message }, 400);
        }
      }
    }
    if (settlement) {
      const depCheck = settlement.checkPublicChannelDeposit({
        merchantId: source.ownerMerchantId,
        visibility: source.visibility,
        enabled: source.enabled,
      });
      if (!depCheck.ok) {
        return c.json(
          {
            error: 'deposit_required',
            message: depCheck.message,
            requiredDepositCny: depCheck.requiredCny,
            depositBalanceCny: depCheck.currentCny,
          },
          400,
        );
      }
    }
    const duplicated = deps.repo.duplicateChannel(id);
    if (!duplicated) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    if (duplicated.allowPrivateTarget && deps.db) {
      deps.db.recordSecurityAudit({
        actorUserId: c.get('user')?.id ?? 'operator',
        action: 'channel_private_target_enabled',
        targetType: 'channel',
        targetId: duplicated.id,
        details: {
          channelName: duplicated.name,
          baseUrl: duplicated.baseUrl,
          ownerMerchantId: duplicated.ownerMerchantId,
          sourceType: duplicated.sourceType,
          allowPrivateTarget: true,
          duplicatedFromChannelId: id,
        },
      });
    }
    return c.json(
      {
        channel: deps.repo.toPublicChannel(duplicated, {
          runtime: buildSnapshot(duplicated),
        }),
      },
      201,
    );
  });

  router.post('/:id/clear-cooldown', (c) => {
    const id = c.req.param('id');
    const existing = deps.repo.getChannelById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const now = Date.now();
    deps.runtime.clearCooldown(id, now);
    return c.json({
      ok: true,
      runtime: buildSnapshot(existing, now),
    });
  });

  router.post('/refresh-all-usage', async (c) => {
    if (!deps.usagePoller) {
      return c.json(
        {
          ok: false,
          error: '水位轮询服务未启用',
        },
        500,
      );
    }
    await deps.usagePoller.refreshAllQuotaChannels();
    return c.json({
      ok: true,
      refreshedAt: Date.now(),
    });
  });

  router.post('/:id/refresh-usage', async (c) => {
    const id = c.req.param('id');
    const channel = deps.repo.getChannelById(id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const probeType = resolveEffectiveQuotaProbeType(channel, 'manual');
    if (!probeType) {
      return c.json(
        {
          ok: false,
          error: '该渠道已关闭余额/水位探针',
          quota: null,
        },
        400,
      );
    }
    if (!deps.usagePoller) {
      return c.json(
        {
          ok: false,
          error: '水位轮询服务未启用',
          quota: null,
        },
        500,
      );
    }

    const quota = await deps.usagePoller.refreshChannel(channel, {
      manual: true,
    });
    const runtime = buildSnapshot(channel);
    return c.json({
      ok: Boolean(quota && !quota.error),
      quota,
      runtime,
      error: quota?.error ?? '',
    });
  });
}
