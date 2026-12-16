import type { Hono } from 'hono';
import { getPresetById, type AuthType } from '../../core/presets.js';
import { validateMerchantRemoveParams } from '../../core/proxy/param-sanitizer.js';
import { detectSelfHostedEngine } from '../../core/self-hosted-poller.js';
import { validateMerchantEndpointOverrides } from '../../core/ssrf.js';
import {
  InvalidChannelFieldError,
  normalizeSubscriptionProtectionPolicy,
  type ChannelRecord,
} from '../../db/repositories.js';
import {
  cleanExtraHeaders,
  cleanOverrides,
  createChannelSchema,
  detectEngineSchema,
  executeProbeModelsHelper,
  executeProbeQuotaHelper,
  isSameOriginUrl,
  probeModelsSchema,
  probeQuotaSchema,
  runChannelInferenceTestHelper,
  unquarantineSchema,
  updateChannelSchema,
  validateUpstreamBaseUrlWithDns,
} from '../channels.js';
import type {
  MerchantPortalRouteDeps,
  MerchantPortalRouteHelpers,
} from './overview-deposit.js';

class MerchantResaleCheckFailedError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

class MerchantPrivateTargetForbiddenError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export function registerMerchantChannelRoutes(
  router: Hono,
  deps: MerchantPortalRouteDeps,
  helpers: MerchantPortalRouteHelpers,
): void {
  const {
    portalRepo,
    settlement,
    resolveOwnedMerchant,
    allowPrivateForMerchant,
    buildSnapshot,
    toMerchantChannelView,
    getOwnedChannelOr404,
    mapResaleErrorResponse,
  } = helpers;

  router.get('/channels', (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const now = Date.now();
    const ownChannels = deps.repo
      .listChannels()
      .filter((ch) => ch.ownerMerchantId === resolved.merchant.id);
    const usageMap = deps.repo.getChannelWindowUsageMap(5 * 60 * 60 * 1000, now);
    const items = ownChannels.map((ch) =>
      toMerchantChannelView(ch, {
        runtime: buildSnapshot(ch, now),
        window5h: usageMap.get(ch.id) ?? {
          requests5h: 0,
          tokens5h: 0,
          cacheReadTokens5h: 0,
          errors5h: 0,
        },
      }),
    );
    return c.json({ channels: items });
  });

  // Register static sub-paths BEFORE /:id
  router.post('/channels/detect-engine', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const body = await c.req.json().catch(() => null);
    const parsed = detectEngineSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const urlCheck = await validateUpstreamBaseUrlWithDns(parsed.data.baseUrl, {
      allowPrivateNetwork: allowPrivateForMerchant(c),
    });
    if (!urlCheck.ok) {
      return c.json(
        { error: 'invalid_request', message: urlCheck.message },
        400,
      );
    }

    let apiKey = parsed.data.apiKey.trim();
    if (parsed.data.channelId) {
      const existing = getOwnedChannelOr404(
        resolved.merchant,
        parsed.data.channelId,
      );
      if (!existing) {
        return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
      }
      if (
        !apiKey &&
        !existing.upstreamChannelId &&
        isSameOriginUrl(parsed.data.baseUrl, existing.baseUrl)
      ) {
        apiKey = existing.apiKey;
      }
    }

    const result = await detectSelfHostedEngine({
      baseUrl: parsed.data.baseUrl,
      apiKey,
      authType: parsed.data.authType as AuthType,
      authHeaderName: parsed.data.authHeaderName,
      extraHeaders: cleanExtraHeaders(parsed.data.extraHeaders),
    });

    return c.json(result, 200);
  });

  router.post('/channels/probe-models', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const body = await c.req.json().catch(() => null);
    const parsed = probeModelsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const sessionUser = c.get('user')!;
    if (sessionUser.role !== 'operator') {
      const overrideErr = validateMerchantEndpointOverrides(
        parsed.data.endpointOverrides,
      );
      if (overrideErr) {
        return c.json({ error: 'invalid_request', message: overrideErr }, 400);
      }
    }

    const allowPrivateNetwork = allowPrivateForMerchant(c);
    const urlCheck = await validateUpstreamBaseUrlWithDns(parsed.data.baseUrl, {
      allowPrivateNetwork,
    });
    if (!urlCheck.ok) {
      return c.json(
        { error: 'invalid_request', message: urlCheck.message },
        400,
      );
    }

    let existingChannel: ChannelRecord | undefined;
    if (parsed.data.channelId) {
      const ownedCh = getOwnedChannelOr404(
        resolved.merchant,
        parsed.data.channelId,
      );
      if (!ownedCh) {
        return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
      }
      if (!ownedCh.upstreamChannelId) {
        existingChannel = ownedCh;
      }
    }

    const result = await executeProbeModelsHelper({
      parsed: parsed.data,
      existingChannel,
      urlCheckUrl: urlCheck.url,
      allowPrivateNetwork,
    });
    if (result.validationFailed) {
      return c.json(
        {
          error: 'invalid_request',
          message: String(result.error || '请求 URL 无效'),
        },
        400,
      );
    }
    return c.json(result, 200);
  });

  router.post('/channels/probe-quota', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const body = await c.req.json().catch(() => null);
    const parsed = probeQuotaSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const allowPrivateNetwork = allowPrivateForMerchant(c);
    const urlCheck = await validateUpstreamBaseUrlWithDns(parsed.data.baseUrl, {
      allowPrivateNetwork,
    });
    if (!urlCheck.ok) {
      return c.json(
        { error: 'invalid_request', message: urlCheck.message },
        400,
      );
    }

    let existingChannel: ChannelRecord | undefined;
    if (parsed.data.channelId) {
      const ownedCh = getOwnedChannelOr404(
        resolved.merchant,
        parsed.data.channelId,
      );
      if (!ownedCh) {
        return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
      }
      if (!ownedCh.upstreamChannelId) {
        existingChannel = ownedCh;
      }
    }

    const rate = deps.db.getSystemSettings().relayQuota?.usdToCnyRate ?? 7.2;
    const result = await executeProbeQuotaHelper({
      parsed: parsed.data,
      existingChannel,
      urlCheckUrl: urlCheck.url,
      allowPrivateNetwork,
      usdToCnyRate: rate,
    });
    return c.json(result, 200);
  });

  router.post('/channels', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const merchant = resolved.merchant;
    if (merchant.status !== 'active') {
      return c.json(
        {
          error: 'merchant_suspended',
          message: '商家账号已被停用，暂不可创建渠道',
        },
        403,
      );
    }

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

    if (
      parsed.data.ownerMerchantId !== undefined &&
      parsed.data.ownerMerchantId !== merchant.id
    ) {
      return c.json(
        { error: 'forbidden', message: '不可跨商家创建渠道' },
        403,
      );
    }

    const sessionUser = c.get('user')!;
    if (sessionUser.role !== 'operator') {
      const overrideErr = validateMerchantEndpointOverrides(
        parsed.data.endpointOverrides,
      );
      if (overrideErr) {
        return c.json({ error: 'invalid_request', message: overrideErr }, 400);
      }
      const removeParamsErr = validateMerchantRemoveParams(
        parsed.data.removeParams,
      );
      if (removeParamsErr) {
        return c.json(
          { error: 'invalid_request', message: removeParamsErr },
          400,
        );
      }
    }

    const upstreamChannelId =
      typeof parsed.data.upstreamChannelId === 'string' &&
      parsed.data.upstreamChannelId.trim().length > 0
        ? parsed.data.upstreamChannelId.trim()
        : null;

    const preset = getPresetById(parsed.data.providerPreset);
    const tier = parsed.data.tier ?? 1;
    let resolvedProtocols = parsed.data.protocols
      ? Array.from(new Set(parsed.data.protocols))
      : undefined;
    let resolvedSourceType =
      parsed.data.sourceType ??
      preset?.defaultSourceType ??
      'official_payg';
    let resolvedBaseUrl = parsed.data.baseUrl.trim();
    let resolvedApiKey = parsed.data.apiKey;
    let resolvedAuthType = parsed.data.authType;
    let riskAcknowledgedAt: number | null = null;
    let resaleCandidate: ChannelRecord | null = null;

    if (upstreamChannelId) {
      if (!deps.db.getSystemSettings().featureFlags.multiHopResale) {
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
        return mapResaleErrorResponse(
          c,
          'upstream_not_accessible',
          '指定的上游渠道不存在或无权访问',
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

      const nowTs = Date.now();
      resaleCandidate = {
        id: '__new_merchant_resale__',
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
        tier,
        weight: parsed.data.weight,
        maxConcurrency: parsed.data.maxConcurrency,
        rpmLimit: parsed.data.rpmLimit ?? null,
        quotaGuardPercent: null,
        healthProbePath: '',
        healthProbeExpectedStatus: '',
        enabled: parsed.data.enabled,
        notes: parsed.data.notes,
        ownerMerchantId: merchant.id,
        visibility: parsed.data.visibility ?? 'public',
        sourceType: upstream.sourceType,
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
      resolvedBaseUrl = '';
      resolvedApiKey = '';
      resolvedAuthType = 'none';
    } else {
      if (!resolvedProtocols || resolvedProtocols.length === 0) {
        return c.json(
          { error: 'invalid_request', message: '至少选择一个支持的协议' },
          400,
        );
      }
      const urlCheck = await validateUpstreamBaseUrlWithDns(resolvedBaseUrl, {
        allowPrivateNetwork: allowPrivateForMerchant(c),
      });
      if (!urlCheck.ok) {
        return c.json(
          { error: 'invalid_request', message: urlCheck.message },
          400,
        );
      }
      if (resolvedSourceType === 'subscription_relay') {
        if (parsed.data.riskAcknowledged !== true) {
          return c.json(
            {
              error: 'risk_acknowledgement_required',
              message: '上架订阅转供渠道必须先勾选并确认账号封禁风险告知',
            },
            400,
          );
        }
        riskAcknowledgedAt = Date.now();
      } else if (parsed.data.riskAcknowledged) {
        riskAcknowledgedAt = Date.now();
      }
    }

    const depCheck = settlement.checkPublicChannelDeposit({
      merchantId: merchant.id,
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

    const providerLabel =
      parsed.data.providerLabel?.trim() ||
      preset?.providerLabel ||
      (upstreamChannelId ? '转售渠道' : '自定义提供商');

    let created!: ChannelRecord;
    try {
      created = deps.db.withSavepoint('sp_merchant_create_channel', () => {
        if (resaleCandidate) {
          deps.repo.invalidateCaches();
          const check = portalRepo.validateChannelResaleMutation({
            candidateChannel: resaleCandidate,
            repo: deps.repo,
          });
          if (!check.ok) {
            throw new MerchantResaleCheckFailedError(check.code, check.message);
          }
          resolvedSourceType = check.root.sourceType;
          resolvedProtocols = resolvedProtocols ?? [...check.root.protocols];
        }

        if (parsed.data.allowPrivateTarget) {
          throw new MerchantPrivateTargetForbiddenError(
            '商家工作台禁止开启内网引擎访问权限',
          );
        }

        return deps.repo.createChannel({
          ...parsed.data,
          allowPrivateTarget: false,
          ownerMerchantId: merchant.id,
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
          upstreamChannelId,
          riskAcknowledgedAt,
        });
      });
    } catch (err) {
      deps.repo.invalidateCaches();
      if (err instanceof MerchantPrivateTargetForbiddenError) {
        return c.json({ error: 'forbidden', message: err.message }, 403);
      }
      if (err instanceof MerchantResaleCheckFailedError) {
        return mapResaleErrorResponse(c, err.code, err.message);
      }
      if (err instanceof InvalidChannelFieldError) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      throw err;
    }

    if (!created.upstreamChannelId && created.enabled && created.apiKey.trim()) {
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
        channel: toMerchantChannelView(created, {
          runtime: buildSnapshot(created),
        }),
      },
      201,
    );
  });

  router.patch('/channels/:id', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const merchant = resolved.merchant;
    const id = c.req.param('id');
    const existing = getOwnedChannelOr404(merchant, id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }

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

    if (
      parsed.data.ownerMerchantId !== undefined &&
      parsed.data.ownerMerchantId !== merchant.id
    ) {
      return c.json(
        { error: 'forbidden', message: '不可将渠道转移给其他商家' },
        403,
      );
    }

    const sessionUser = c.get('user')!;
    if (sessionUser.role !== 'operator') {
      const overrideErr = validateMerchantEndpointOverrides(
        parsed.data.endpointOverrides,
      );
      if (overrideErr) {
        return c.json({ error: 'invalid_request', message: overrideErr }, 400);
      }
      const removeParamsErr = validateMerchantRemoveParams(
        parsed.data.removeParams,
      );
      if (removeParamsErr) {
        return c.json(
          { error: 'invalid_request', message: removeParamsErr },
          400,
        );
      }
    }

    const nextUpstreamChannelId =
      parsed.data.upstreamChannelId !== undefined
        ? typeof parsed.data.upstreamChannelId === 'string' &&
          parsed.data.upstreamChannelId.trim().length > 0
          ? parsed.data.upstreamChannelId.trim()
          : null
        : existing.upstreamChannelId;

    const nextEnabled = parsed.data.enabled ?? existing.enabled;
    const nextVisibility = parsed.data.visibility ?? existing.visibility;
    if (
      merchant.status !== 'active' &&
      (parsed.data.enabled === true ||
        (!existing.enabled && nextEnabled) ||
        parsed.data.upstreamChannelId !== undefined)
    ) {
      return c.json(
        {
          error: 'merchant_suspended',
          message: '商家账号已被停用，暂不可启用或重新上架渠道',
        },
        403,
      );
    }

    const nextMultiplier =
      parsed.data.merchantMultiplier ?? existing.merchantMultiplier;

    if (nextUpstreamChannelId) {
      if (!deps.db.getSystemSettings().featureFlags.multiHopResale) {
        return c.json(
          {
            error: 'feature_disabled',
            message: '多跳转卖功能当前未开启',
          },
          403,
        );
      }
      if (nextMultiplier < 1.0) {
        return c.json(
          {
            error: 'resale_multiplier_too_low',
            message: '转卖渠道的商家倍率不得低于 1.0（禁止低于成本倒挂）',
          },
          400,
        );
      }
    } else {
      if (parsed.data.baseUrl !== undefined) {
        const urlCheck = await validateUpstreamBaseUrlWithDns(
          parsed.data.baseUrl,
          { allowPrivateNetwork: allowPrivateForMerchant(c) },
        );
        if (!urlCheck.ok) {
          return c.json(
            { error: 'invalid_request', message: urlCheck.message },
            400,
          );
        }
      } else if (existing.upstreamChannelId && !existing.baseUrl) {
        return c.json(
          {
            error: 'invalid_request',
            message: '转为直连渠道时必须提供有效的上游 Base URL',
          },
          400,
        );
      }

      const nextSourceType = parsed.data.sourceType ?? existing.sourceType;
      if (
        nextSourceType === 'subscription_relay' &&
        !existing.riskAcknowledgedAt &&
        parsed.data.riskAcknowledged !== true
      ) {
        return c.json(
          {
            error: 'risk_acknowledgement_required',
            message: '切换为订阅转供渠道必须先勾选并确认账号封禁风险告知',
          },
          400,
        );
      }
    }

    const depCheck = settlement.checkPublicChannelDeposit({
      merchantId: merchant.id,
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

    const needsResaleValidation = Boolean(
      nextUpstreamChannelId ||
        parsed.data.upstreamChannelId !== undefined ||
        (parsed.data.merchantMultiplier !== undefined &&
          deps.repo.listChannels().some((ch) => ch.upstreamChannelId === id)),
    );

    let updated: ChannelRecord | undefined;
    try {
      updated = deps.db.withSavepoint('sp_merchant_update_channel', () => {
        let resaleRootSourceType: ChannelRecord['sourceType'] | undefined;
        if (needsResaleValidation) {
          deps.repo.invalidateCaches();
          const candidate: ChannelRecord = {
            ...existing,
            ownerMerchantId: merchant.id,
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
            throw new MerchantResaleCheckFailedError(check.code, check.message);
          }
          if (nextUpstreamChannelId) {
            resaleRootSourceType = check.root.sourceType;
          }
        }

        if (parsed.data.allowPrivateTarget !== undefined) {
          throw new MerchantPrivateTargetForbiddenError(
            '商家工作台禁止修改内网引擎访问权限',
          );
        }

        return deps.repo.updateChannel(id, {
          ...parsed.data,
          allowPrivateTarget: undefined,
          ownerMerchantId: merchant.id,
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
        });
      });
    } catch (err) {
      deps.repo.invalidateCaches();
      if (err instanceof MerchantPrivateTargetForbiddenError) {
        return c.json({ error: 'forbidden', message: err.message }, 403);
      }
      if (err instanceof MerchantResaleCheckFailedError) {
        return mapResaleErrorResponse(c, err.code, err.message);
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

    const keysChanged =
      JSON.stringify(existing.apiKeys ?? []) !==
      JSON.stringify(updated.apiKeys ?? []);
    if (keysChanged) {
      deps.runtime.keyPool.resetChannel(id);
    }
    const incomingApiKey = parsed.data.apiKey?.trim() ?? '';
    if (
      !updated.upstreamChannelId &&
      existing.healthStatus === 'quarantined' &&
      !parsed.data.clearApiKey &&
      ((incomingApiKey.length > 0 && incomingApiKey !== existing.apiKey) ||
        (keysChanged && (updated.apiKeys?.length ?? 0) > 0))
    ) {
      updated = deps.repo.unquarantineChannel(id) ?? updated;
      deps.runtime.clearCooldown(id);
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
      deps.runtime.clearChannelQuota(id);
      deps.usagePoller?.forgetChannel(id);
    }

    if (
      !updated.upstreamChannelId &&
      (connectionChanged ||
        existing.quotaProbeType !== updated.quotaProbeType ||
        (!existing.enabled && updated.enabled)) &&
      updated.enabled &&
      updated.apiKey.trim() &&
      updated.healthStatus !== 'quarantined'
    ) {
      deps.usagePoller?.triggerAsyncRefresh(updated, 0);
    }

    if (
      connectionChanged ||
      existing.engineType !== updated.engineType ||
      existing.sourceType !== updated.sourceType ||
      (!existing.enabled && updated.enabled)
    ) {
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
      channel: toMerchantChannelView(updated, {
        runtime: buildSnapshot(updated),
      }),
    });
  });

  router.delete('/channels/:id', (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const id = c.req.param('id');
    const existing = getOwnedChannelOr404(resolved.merchant, id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    deps.repo.deleteChannel(id);
    deps.runtime.removeChannel(id);
    deps.usagePoller?.forgetChannel(id);
    deps.selfHostedPoller?.forgetChannel(id);
    return c.json({ ok: true });
  });

  router.post('/channels/:id/test', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const id = c.req.param('id');
    const channel = getOwnedChannelOr404(resolved.merchant, id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    if (channel.upstreamChannelId) {
      return c.json(
        {
          error: 'resale_channel_no_direct_test',
          message: '转卖渠道复用上游通道，不支持直接测活',
        },
        400,
      );
    }

    const sessionUser = c.get('user')!;
    if (sessionUser.role !== 'operator') {
      const overrideErr = validateMerchantEndpointOverrides(
        channel.endpointOverrides,
      );
      if (overrideErr) {
        return c.json({ error: 'invalid_request', message: overrideErr }, 400);
      }
    }

    const reqBody = (await c.req.json().catch(() => null)) as {
      model?: unknown;
    } | null;
    const explicitModel =
      typeof reqBody?.model === 'string' && reqBody.model.trim()
        ? reqBody.model.trim()
        : '';

    const result = await runChannelInferenceTestHelper({
      db: deps.db,
      runtime: deps.runtime,
      channel,
      explicitModel,
      allowPrivateNetwork: allowPrivateForMerchant(c),
    });
    if (!result.ok && result.statusCode === 400) {
      return c.json({ error: 'invalid_request', message: result.error }, 400);
    }
    if (result.ok && channel.healthStatus === 'quarantined') {
      deps.repo.unquarantineChannel(id);
      deps.runtime.clearCooldown(id);
    }

    return c.json(result);
  });

  router.post('/channels/:id/unquarantine', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    if (resolved.merchant.status !== 'active') {
      return c.json(
        {
          error: 'merchant_suspended',
          message: '商家账号已被停用，暂不可解除渠道隔离',
        },
        403,
      );
    }
    const id = c.req.param('id');
    const channel = getOwnedChannelOr404(resolved.merchant, id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }

    const body = await c.req.json().catch(() => ({}));
    const parsed = unquarantineSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const sessionUser = c.get('user')!;
    if (sessionUser.role !== 'operator') {
      const overrideErr = validateMerchantEndpointOverrides(
        channel.endpointOverrides,
      );
      if (overrideErr) {
        return c.json({ error: 'invalid_request', message: overrideErr }, 400);
      }
    }
    const forceRunTest =
      sessionUser.role !== 'operator' ? true : parsed.data.runTest;

    if (forceRunTest && !channel.upstreamChannelId) {
      const testResult = await runChannelInferenceTestHelper({
        db: deps.db,
        runtime: deps.runtime,
        channel,
        explicitModel: parsed.data.model?.trim() ?? '',
        allowPrivateNetwork: allowPrivateForMerchant(c),
      });
      if (!testResult.ok) {
        if (testResult.statusCode === 400) {
          return c.json(
            { error: 'invalid_request', message: testResult.error },
            400,
          );
        }
        return c.json(
          {
            ok: false,
            error: testResult.error,
            statusCode: testResult.statusCode,
            channel: toMerchantChannelView(channel, {
              runtime: buildSnapshot(channel),
            }),
            testResult,
          },
          200,
        );
      }

      const released = deps.repo.unquarantineChannel(id) ?? channel;
      deps.runtime.clearCooldown(id);
      return c.json({
        ok: true,
        channel: toMerchantChannelView(released, {
          runtime: buildSnapshot(released),
        }),
        testResult,
      });
    }

    const released = deps.repo.unquarantineChannel(id) ?? channel;
    deps.runtime.clearCooldown(id);
    return c.json({
      ok: true,
      channel: toMerchantChannelView(released, {
        runtime: buildSnapshot(released),
      }),
    });
  });
}
