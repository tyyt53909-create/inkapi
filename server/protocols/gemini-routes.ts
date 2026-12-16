import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { isClientIpAllowed } from '../core/key-pool-and-ip.js';
import { resolveApiKeyModelAlias } from '../core/model-aliases.js';
import { inspectOrgCascadeSnapshot } from '../core/orgs/budget-cascade.js';
import {
  extractClientApiKey,
  formatProtocolError,
  handleProxyRequest,
  type ProxyDeps,
} from '../core/proxy.js';
import {
  readLimitedJsonBody,
  safeInsertRequestLog,
} from '../core/proxy/headers.js';
import { extractExplicitPaidAuthorization } from '../core/router/tier-gate.js';
import { resolveKeyScopedChannelEntries } from '../core/quota-billing.js';
import { countRequestInputTokens } from '../core/token-counter.js';
import type { ApiKeyRecord, MemberRecord } from '../db/repositories.js';
import { getClientIp } from '../routes/auth.js';

type GeminiRouteEnv = {
  Variables: { apiKey: ApiKeyRecord; member: MemberRecord | null };
};

const SCRUBBED_CLIENT_AUTH_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'content-length',
]);

function extractGeminiClientApiKey(c: Context): string {
  const xGoog = c.req.header('x-goog-api-key')?.trim();
  if (xGoog) return xGoog;
  const fromAuthHeader = extractClientApiKey(c.req.raw.headers);
  if (fromAuthHeader) return fromAuthHeader;
  const fromQuery = c.req.query('key')?.trim();
  if (fromQuery) return fromQuery;
  return '';
}

function formatGeminiModelMetadata(id: string): Record<string, unknown> {
  return {
    name: `models/${id}`,
    baseModelId: id,
    version: 'v1beta',
    displayName: id,
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
  };
}

function resolveAccessibleModels(
  deps: ProxyDeps,
  apiKey: ApiKeyRecord,
  member: MemberRecord | null,
  explicitPaidAuth = false,
): string[] {
  const scoped = resolveKeyScopedChannelEntries({
    db: deps.db,
    repo: deps.repo,
    runtime: deps.runtime,
    apiKey,
    member,
    settings: deps.db.getSystemSettings(),
    merchantPortal: deps.merchantPortal,
    masterSecret: deps.config.secret,
    explicitPaidAuth,
  });
  return scoped.exposedModels;
}

function extractModelsTail(pathname: string): string {
  const match = /\/models\/(.+)$/.exec(pathname);
  if (!match || !match[1]) return '';
  let decoded = match[1];
  try {
    decoded = decodeURIComponent(match[1]);
  } catch {
    // Keep raw segment on malformed percent encoding
  }
  return decoded.replace(/^models\//i, '').trim();
}

function createGeminiAuthMiddleware(
  deps: ProxyDeps,
): MiddlewareHandler<GeminiRouteEnv> {
  return async (c, next) => {
    const rawKey = extractGeminiClientApiKey(c);
    const record = deps.repo.verifyClientApiKey(rawKey);
    if (!record) {
      return formatProtocolError(
        'gemini',
        401,
        'authentication_error',
        'Invalid or disabled Flash Studio API key.',
      );
    }

    const tail = extractModelsTail(c.req.path);
    const isInferencePath =
      c.req.method === 'POST' &&
      (tail.endsWith(':generateContent') ||
        tail.endsWith(':streamGenerateContent'));
    const isStreamInference = tail.endsWith(':streamGenerateContent');

    const logAuthFailure = (statusCode: number, errorSummary: string) => {
      if (!isInferencePath) return;
      safeInsertRequestLog(
        deps.repo,
        {
          apiKeyId: record.id,
          channelId: null,
          clientProtocol: 'gemini',
          upstreamProtocol: '',
          translated: false,
          requestModel: '',
          upstreamModel: '',
          stream: isStreamInference,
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
      return formatProtocolError('gemini', 401, 'authentication_error', msg);
    }

    if (
      record.allowedIps &&
      record.allowedIps.length > 0 &&
      !isClientIpAllowed(getClientIp(c, deps.config), record.allowedIps)
    ) {
      const msg = '当前请求来源 IP 不在该子 Key 白名单允许范围内';
      logAuthFailure(403, msg);
      return formatProtocolError('gemini', 403, 'ip_not_allowed', msg);
    }

    const ownerBlockReason = deps.repo.getKeyOwnerBlockReason(record);
    if (ownerBlockReason) {
      logAuthFailure(403, ownerBlockReason);
      return formatProtocolError(
        'gemini',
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
          'gemini',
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
      return formatProtocolError('gemini', 403, 'permission_error', msg);
    }

    c.set('apiKey', record);
    c.set('member', member);
    return next();
  };
}

export function createGeminiV1BetaRoutes(deps: ProxyDeps): Hono {
  const router = new Hono<GeminiRouteEnv>();
  const internalProxyApp = new Hono();
  const pendingKeyByReq = new WeakMap<Request, ApiKeyRecord>();

  internalProxyApp.post('*', (innerC) => {
    const verified = pendingKeyByReq.get(innerC.req.raw);
    return handleProxyRequest(innerC, 'gemini', deps, verified);
  });

  const handleDuplicateV1Beta = (reqPath: string): Response =>
    formatProtocolError(
      'gemini',
      404,
      'not_found',
      `Invalid path "${reqPath}": duplicated /v1beta prefix detected. Remove trailing /v1beta from GOOGLE_GEMINI_BASE_URL.`,
      undefined,
      { path: reqPath },
    );

  router.all('/v1beta', (c) => handleDuplicateV1Beta(c.req.path));
  router.all('/v1beta/*', (c) => handleDuplicateV1Beta(c.req.path));

  router.use('*', createGeminiAuthMiddleware(deps));

  router.get('/models', (c) => {
    const exposed = resolveAccessibleModels(
      deps,
      c.get('apiKey'),
      c.get('member'),
      extractExplicitPaidAuthorization(c.req.raw.headers),
    );
    return c.json({
      models: exposed.map((id) => formatGeminiModelMetadata(id)),
    });
  });

  router.get('/models/*', (c) => {
    const explicitPaidAuth = extractExplicitPaidAuthorization(c.req.raw.headers);
    const modelId = extractModelsTail(c.req.path);
    if (!modelId) {
      const exposed = resolveAccessibleModels(
        deps,
        c.get('apiKey'),
        c.get('member'),
        explicitPaidAuth,
      );
      return c.json({
        models: exposed.map((id) => formatGeminiModelMetadata(id)),
      });
    }
    const exposed = resolveAccessibleModels(
      deps,
      c.get('apiKey'),
      c.get('member'),
      explicitPaidAuth,
    );
    if (!exposed.includes(modelId)) {
      return formatProtocolError(
        'gemini',
        404,
        'not_found_error',
        `Model "models/${modelId}" was not found or is not accessible.`,
      );
    }
    return c.json(formatGeminiModelMetadata(modelId));
  });

  router.post('/models/*', async (c) => {
    const tail = extractModelsTail(c.req.path);
    let extractedModel = '';
    let isStream = false;
    let isCountTokens = false;

    if (tail.endsWith(':streamGenerateContent')) {
      extractedModel = tail.slice(0, -':streamGenerateContent'.length).trim();
      isStream = true;
    } else if (tail.endsWith(':generateContent')) {
      extractedModel = tail.slice(0, -':generateContent'.length).trim();
      isStream = false;
    } else if (tail.endsWith(':countTokens')) {
      extractedModel = tail.slice(0, -':countTokens'.length).trim();
      isCountTokens = true;
    } else {
      return formatProtocolError(
        'gemini',
        404,
        'not_found_error',
        'Unsupported Gemini model method. Use :generateContent or :streamGenerateContent.',
      );
    }

    if (!extractedModel) {
      return formatProtocolError(
        'gemini',
        400,
        'invalid_request_error',
        'Model name is required in /v1beta/models/{model}:generateContent.',
      );
    }

    const parsedBody = await readLimitedJsonBody(
      c.req.raw,
      deps.config.maxBodyBytes,
    );
    if (!parsedBody.ok) {
      if (parsedBody.reason === 'too_large') {
        return formatProtocolError(
          'gemini',
          413,
          'invalid_request_error',
          `Request body exceeds limit (${Math.round(deps.config.maxBodyBytes / 1024 / 1024)} MB).`,
        );
      }
      return formatProtocolError(
        'gemini',
        400,
        'invalid_request_error',
        'Request body must be a valid JSON object.',
      );
    }

    if (isCountTokens) {
      const apiKey = c.get('apiKey');
      const { resolvedModel } = resolveApiKeyModelAlias(
        extractedModel,
        apiKey.modelAliases,
      );
      const totalTokens = Math.max(
        1,
        countRequestInputTokens(parsedBody.body, resolvedModel || extractedModel),
      );
      return c.json({ totalTokens });
    }

    // M4.1 guard: block unmanaged image generation bypasses via /v1beta
    if (deps.mediaRuntime) {
      const genCfg = parsedBody.body.generationConfig;
      if (genCfg && typeof genCfg === 'object' && !Array.isArray(genCfg)) {
        const mods = (genCfg as Record<string, unknown>).responseModalities;
        if (
          Array.isArray(mods) &&
          mods.some((m) => String(m).trim().toUpperCase() === 'IMAGE')
        ) {
          return formatProtocolError(
            'gemini',
            403,
            'media_gateway_required',
            'Image generation via /v1beta responseModalities=["IMAGE"] is disabled until enrolled in media pricing. Use /v1/images/* endpoints.',
          );
        }
      }
      const apiKey = c.get('apiKey');
      const { resolvedModel } = resolveApiKeyModelAlias(
        extractedModel,
        apiKey.modelAliases,
      );
      const targetModel = resolvedModel || extractedModel;
      if (deps.mediaRuntime.hasActiveMediaProfileForModel(targetModel)) {
        const hasGeminiChannel = deps.repo
          .listChannelsReadonly()
          .some(
            (ch) =>
              ch.enabled &&
              ch.healthStatus !== 'quarantined' &&
              ch.protocols.includes('gemini') &&
              (ch.upstreamModel === targetModel ||
                ch.modelPatterns.includes(targetModel)),
          );
        if (!hasGeminiChannel) {
          return formatProtocolError(
            'gemini',
            403,
            'media_gateway_required',
            `Model "${targetModel}" is managed by the media gateway. Use /v1/images/* endpoints.`,
          );
        }
      }
    }

    const sanitizedUrl = new URL(c.req.url);
    for (const key of Array.from(sanitizedUrl.searchParams.keys())) {
      if (key.toLowerCase() === 'key') {
        sanitizedUrl.searchParams.delete(key);
      }
    }

    const clonedHeaders = new Headers();
    c.req.raw.headers.forEach((val, key) => {
      if (!SCRUBBED_CLIENT_AUTH_HEADERS.has(key.toLowerCase())) {
        clonedHeaders.set(key, val);
      }
    });
    clonedHeaders.set('content-type', 'application/json');

    const injectedBody: Record<string, unknown> = {
      ...parsedBody.body,
      model: extractedModel,
      stream: isStream,
    };

    const clonedRequest = new Request(sanitizedUrl.toString(), {
      method: 'POST',
      headers: clonedHeaders,
      body: JSON.stringify(injectedBody),
      signal: c.req.raw.signal,
    });

    const record = c.get('apiKey');
    pendingKeyByReq.set(clonedRequest, record);
    try {
      return await internalProxyApp.request(clonedRequest, undefined, c.env);
    } finally {
      pendingKeyByReq.delete(clonedRequest);
    }
  });

  return router as unknown as Hono;
}
