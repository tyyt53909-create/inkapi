import { Hono, type MiddlewareHandler } from 'hono';
import { isClientIpAllowed } from '../core/key-pool-and-ip.js';
import { resolveApiKeyModelAlias } from '../core/model-aliases.js';
import { inspectOrgCascadeSnapshot } from '../core/orgs/budget-cascade.js';
import type { ChannelProtocol } from '../core/presets.js';
import { countRequestInputTokens } from '../core/token-counter.js';
import {
  buildKeyQuotaReport,
  buildOpenAiSubscriptionResponse,
  buildOpenAiUsageResponse,
  resolveEligibleUpstreamChannels,
  resolveKeyScopedChannelEntries,
} from '../core/quota-billing.js';
import { buildChannelAccessContext } from '../core/router.js';
import { extractExplicitPaidAuthorization } from '../core/router/tier-gate.js';
import { getMerchantPortalRepository } from '../db/merchant-portal-repo.js';
import type { ApiKeyRecord, MemberRecord } from '../db/repositories.js';
import {
  extractClientApiKey,
  formatProtocolError,
  handleProxyRequest,
  type ProxyDeps,
} from '../core/proxy.js';
import { safeInsertRequestLog } from '../core/proxy/headers.js';
import {
  handleAudioSpeechRequest,
  handleAudioTranscriptionsRequest,
} from './audio-handler.js';
import { handleEmbeddingsRequest } from './embeddings-handler.js';
import {
  handleImagesGenerationsRequest,
  handleRerankRequest,
} from './rerank-images-handler.js';
import {
  registerV1MediaRoutes,
  tryHandleManagedSyncImageGeneration,
} from './media-routes.js';
import { getClientIp } from '../routes/auth.js';

type ProxyRouteEnv = {
  Variables: { apiKey: ApiKeyRecord; member: MemberRecord | null };
};

async function readLimitedRequestBody(
  req: Request,
  maxBytes: number,
): Promise<
  { ok: true; bytes: number; text: string } | { ok: false; reason: 'too_large' }
> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
  }

  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: 'too_large' };
        }
        chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString('utf8');
      return { ok: true, bytes: totalBytes, text };
    } catch {
      return {
        ok: true,
        bytes: totalBytes,
        text: Buffer.concat(chunks).toString('utf8'),
      };
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore if already released
      }
    }
  }

  const rawText = await req.text().catch(() => '');
  const bytes = Buffer.byteLength(rawText, 'utf8');
  if (bytes > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }
  return { ok: true, bytes, text: rawText };
}

function estimateTokensFromUtf8Bytes(byteLength: number): number {
  // Rough cross-language approximation (UTF-8 bytes / 3 handles ASCII & CJK cleanly without JSON re-serialization)
  return Math.max(1, Math.ceil(byteLength / 3));
}

export function createClientKeyAuthMiddleware(
  deps: ProxyDeps,
): MiddlewareHandler<ProxyRouteEnv> {
  return async (c, next) => {
    const rawKey = extractClientApiKey(c.req.raw.headers);
    const record = deps.repo.verifyClientApiKey(rawKey);
    const protocol: ChannelProtocol = c.req.path.includes('/messages')
      ? 'anthropic'
      : c.req.path.includes('/responses')
        ? 'openai-responses'
        : c.req.path.endsWith('/embeddings')
          ? 'openai-embeddings'
          : c.req.path.endsWith('/rerank')
            ? 'openai-rerank'
            : c.req.path.includes('/images/')
              ? 'openai-images'
              : c.req.path.endsWith('/audio/speech')
                ? 'openai-audio-speech'
                : c.req.path.endsWith('/audio/transcriptions')
                  ? 'openai-audio-transcriptions'
                  : 'openai-chat';
    if (!record) {
      return formatProtocolError(
        protocol,
        401,
        'authentication_error',
        'Invalid or disabled Flash Studio API key.',
      );
    }

    const isInferencePath =
      c.req.method === 'POST' &&
      (c.req.path.endsWith('/chat/completions') ||
        c.req.path.endsWith('/responses') ||
        c.req.path.endsWith('/messages') ||
        c.req.path.endsWith('/embeddings') ||
        c.req.path.endsWith('/rerank') ||
        c.req.path.endsWith('/images/generations') ||
        c.req.path.endsWith('/images/edits') ||
        c.req.path.endsWith('/images/generations/async') ||
        c.req.path.endsWith('/images/edits/async') ||
        c.req.path.endsWith('/audio/speech') ||
        c.req.path.endsWith('/audio/transcriptions'));

    const logAuthFailure = (statusCode: number, errorSummary: string) => {
      if (!isInferencePath) return;
      safeInsertRequestLog(
        deps.repo,
        {
          apiKeyId: record.id,
          channelId: null,
          clientProtocol: protocol,
          upstreamProtocol: '',
          translated: false,
          requestModel: '',
          upstreamModel: '',
          stream: false,
          statusCode,
          outcome: 'error',
          attempts: 0,
          stickyHit: false,
          ttftMs: null,
          durationMs: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          errorSummary,
          attemptTrace: [],
        },
        { dataDir: deps.config.dataDir },
      );
    };

    if (record.expiresAt !== null && Date.now() >= record.expiresAt) {
      const msg = 'This Flash Studio API key has expired.';
      logAuthFailure(401, msg);
      return formatProtocolError(protocol, 401, 'authentication_error', msg);
    }

    if (
      record.allowedIps &&
      record.allowedIps.length > 0 &&
      !isClientIpAllowed(getClientIp(c, deps.config), record.allowedIps)
    ) {
      const msg = '当前请求来源 IP 不在该子 Key 白名单允许范围内';
      logAuthFailure(403, msg);
      return formatProtocolError(protocol, 403, 'ip_not_allowed', msg);
    }

    const ownerBlockReason = deps.repo.getKeyOwnerBlockReason(record);
    if (ownerBlockReason) {
      logAuthFailure(403, ownerBlockReason);
      return formatProtocolError(
        protocol,
        403,
        'permission_error',
        ownerBlockReason,
      );
    }

    const isOrgKey = Boolean(record.orgId && record.orgId.trim());
    if (isOrgKey) {
      const orgInspect = inspectOrgCascadeSnapshot({
        db: deps.db,
        runtime: deps.runtime,
        apiKeyRecord: record,
      });
      if (!orgInspect.ok) {
        logAuthFailure(orgInspect.status, orgInspect.message);
        return formatProtocolError(
          protocol,
          orgInspect.status,
          orgInspect.errorCode,
          orgInspect.message,
        );
      }
    }

    const member =
      !isOrgKey && record.memberId
        ? deps.repo.getMemberById(record.memberId) ?? null
        : null;
    if (member && !member.enabled) {
      const msg = 'Assigned member/team is disabled.';
      logAuthFailure(403, msg);
      return formatProtocolError(protocol, 403, 'permission_error', msg);
    }

    c.set('apiKey', record);
    c.set('member', member);
    return next();
  };
}

function buildReportForContext(
  deps: ProxyDeps,
  apiKey: ApiKeyRecord,
  member: MemberRecord | null,
) {
  const isOrgKey = Boolean(apiKey.orgId && apiKey.orgId.trim());
  return buildKeyQuotaReport({
    apiKey,
    member: isOrgKey ? null : member,
    repo: deps.repo,
    runtime: deps.runtime,
    settings: deps.db.getSystemSettings(),
    merchantPortal: deps.merchantPortal,
    masterSecret: deps.config.secret,
  });
}

export function createBillingAliasRoutes(
  deps: ProxyDeps,
): Hono<ProxyRouteEnv> {
  const router = new Hono<ProxyRouteEnv>();
  router.use('*', createClientKeyAuthMiddleware(deps));

  router.get('/subscription', (c) => {
    const report = buildReportForContext(deps, c.get('apiKey'), c.get('member'));
    return c.json(buildOpenAiSubscriptionResponse(report));
  });

  router.get('/usage', (c) => {
    const report = buildReportForContext(deps, c.get('apiKey'), c.get('member'));
    return c.json(buildOpenAiUsageResponse(report));
  });

  return router;
}

export function createProxyRoutes(deps: ProxyDeps): Hono<ProxyRouteEnv> {
  const router = new Hono<ProxyRouteEnv>();

  const handleDuplicateV1Path = (reqPath: string): Response => {
    const isAnthropic = reqPath.toLowerCase().includes('/messages');
    return formatProtocolError(
      isAnthropic ? 'anthropic' : 'openai-chat',
      404,
      'not_found',
      isAnthropic
        ? `Invalid path "${reqPath}": ANTHROPIC_BASE_URL must NOT include trailing /v1 (Anthropic SDK appends /v1/messages automatically).`
        : `Invalid path "${reqPath}": duplicated /v1 prefix detected. Check your client Base URL so it only includes a single /v1.`,
      undefined,
      { path: reqPath },
    );
  };

  router.all('/v1', (c) => handleDuplicateV1Path(c.req.path));
  router.all('/v1/*', (c) => handleDuplicateV1Path(c.req.path));

  router.use('*', createClientKeyAuthMiddleware(deps));

  router.get('/models', (c) => {
    const settings = deps.db.getSystemSettings();
    const allChannels = deps.repo.listChannels();
    const apiKey = c.get('apiKey');
    const member = c.get('member');
    const nowSec = Math.floor(Date.now() / 1000);

    const scoped = resolveKeyScopedChannelEntries({
      db: deps.db,
      repo: deps.repo,
      runtime: deps.runtime,
      apiKey,
      member,
      settings,
      merchantPortal: deps.merchantPortal,
      masterSecret: deps.config.secret,
      allChannels,
      explicitPaidAuth: extractExplicitPaidAuthorization(c.req.raw.headers),
    });

    return c.json({
      object: 'list',
      data: scoped.exposedModels.map((id) => ({
        id,
        object: 'model',
        created: nowSec,
        owned_by: 'flash-studio',
      })),
    });
  });

  router.get('/dashboard/billing/subscription', (c) => {
    const report = buildReportForContext(deps, c.get('apiKey'), c.get('member'));
    return c.json(buildOpenAiSubscriptionResponse(report));
  });

  router.get('/dashboard/billing/usage', (c) => {
    const report = buildReportForContext(deps, c.get('apiKey'), c.get('member'));
    return c.json(buildOpenAiUsageResponse(report));
  });

  router.get('/quota', async (c) => {
    const apiKey = c.get('apiKey');
    const member = c.get('member');
    const refreshParam = c.req.query('refresh');
    const shouldRefresh = refreshParam === '1' || refreshParam === 'true';

    const isOrgKey = Boolean(apiKey.orgId && apiKey.orgId.trim());
    const isOperatorOwner =
      !apiKey.ownerUserId || deps.repo.isUserOperator(apiKey.ownerUserId);
    if (
      shouldRefresh &&
      !isOrgKey &&
      isOperatorOwner &&
      apiKey.exposeUpstreamQuota &&
      deps.usagePoller
    ) {
      const settings = deps.db.getSystemSettings();
      const allChannels = deps.repo.listChannels();
      const portalRepo = getMerchantPortalRepository(
        deps.db,
        deps.merchantPortal,
      );
      const { caller, resaleResolver } = buildChannelAccessContext({
        repo: deps.repo,
        portalRepo,
        allChannels,
        ownerUserId: apiKey.ownerUserId,
        walletMemberId:
          member?.id ??
          apiKey.memberId ??
          deps.repo.getUserWalletMemberId(apiKey.ownerUserId),
      });
      const eligible = resolveEligibleUpstreamChannels({
        apiKey,
        member,
        channels: allChannels,
        settings,
        ownerAllowedSourceTypes: deps.repo.getUserAllowedSourceTypes(
          apiKey.ownerUserId,
        ),
        walletMemberId: caller.walletMemberId ?? null,
        getMerchantOwnerUserId: (merchantId) =>
          deps.repo.getMerchantOwnerUserId(merchantId),
        isMerchantActive: (merchantId) => deps.repo.isMerchantActive(merchantId),
        isMerchantPublicDepositEligible: (merchantId) =>
          deps.repo.isMerchantPublicDepositEligible(merchantId),
        hasTeamGrant: caller.hasTeamGrant,
        hasInviteGrant: caller.hasInviteGrant,
        resaleResolver,
      });
      await deps.usagePoller.refreshChannelsIfStale(eligible.channels, 30_000);
    }

    const report = buildReportForContext(deps, apiKey, member);
    return c.json(report);
  });

  router.post('/chat/completions', (c) =>
    handleProxyRequest(c, 'openai-chat', deps, c.get('apiKey')),
  );

  router.post('/responses', (c) =>
    handleProxyRequest(c, 'openai-responses', deps, c.get('apiKey')),
  );

  router.post('/messages', (c) =>
    handleProxyRequest(c, 'anthropic', deps, c.get('apiKey')),
  );

  router.post('/embeddings', (c) =>
    handleEmbeddingsRequest(c, deps, c.get('apiKey')),
  );

  router.post('/rerank', (c) =>
    handleRerankRequest(c, deps, c.get('apiKey')),
  );

  router.post('/images/generations', async (c) => {
    const apiKey = c.get('apiKey');
    const managed = await tryHandleManagedSyncImageGeneration(c, deps, apiKey);
    if (managed) return managed;
    return handleImagesGenerationsRequest(c, deps, apiKey);
  });

  registerV1MediaRoutes(router, deps);

  router.post('/audio/speech', (c) =>
    handleAudioSpeechRequest(c, deps, c.get('apiKey')),
  );

  router.post('/audio/transcriptions', (c) =>
    handleAudioTranscriptionsRequest(c, deps, c.get('apiKey')),
  );

  router.post('/messages/count_tokens', async (c) => {
    const apiKey = c.get('apiKey');
    const counted = await readLimitedRequestBody(
      c.req.raw,
      deps.config.maxBodyBytes,
    );
    if (!counted.ok) {
      return formatProtocolError(
        'anthropic',
        413,
        'invalid_request_error',
        `Request body exceeds limit (${Math.round(deps.config.maxBodyBytes / 1024 / 1024)} MB).`,
      );
    }
    let inputTokens = 0;
    if (counted.text.trim()) {
      try {
        const parsed = JSON.parse(counted.text) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          const rawModel =
            typeof parsed.model === 'string' ? parsed.model : '';
          const { resolvedModel } = resolveApiKeyModelAlias(
            rawModel,
            apiKey.modelAliases,
          );
          inputTokens = countRequestInputTokens(
            resolvedModel ? { ...parsed, model: resolvedModel } : parsed,
            resolvedModel || undefined,
          );
        }
      } catch {
        // Fallback to byte estimate for non-JSON payloads
      }
    }
    if (inputTokens <= 0) {
      inputTokens = estimateTokensFromUtf8Bytes(counted.bytes);
    }
    return c.json({
      input_tokens: inputTokens,
    });
  });

  router.all('*', (c) => {
    const protocol: ChannelProtocol = c.req.path.includes('/messages')
      ? 'anthropic'
      : 'openai-chat';
    return formatProtocolError(
      protocol,
      404,
      'not_found',
      `Unknown gateway endpoint: ${c.req.path}`,
      undefined,
      { path: c.req.path },
    );
  });

  return router;
}
