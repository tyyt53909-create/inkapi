import { Readable } from 'node:stream';
import { Hono, type Context } from 'hono';
import { resolveApiKeyModelAlias } from '../core/model-aliases.js';
import { parseBoundedImageEditMultipart } from '../core/media/adapters/multipart-images.js';
import type { MediaContractError } from '../core/media/contracts.js';
import type { MediaGatewayRuntime } from '../core/media/runtime.js';
import { readLimitedJsonBody, type ProxyDeps } from '../core/proxy/headers.js';
import { resolveTraceId } from '../core/trace.js';
import type { ApiKeyRecord, MemberRecord } from '../db/repositories.js';

type ProxyRouteEnv = {
  Variables: { apiKey: ApiKeyRecord; member: MemberRecord | null };
};

function formatMediaErrorResponse(
  error: MediaContractError,
  traceId: string,
  statusOverride?: number,
): Response {
  const status = statusOverride ?? error.httpStatus;
  return new Response(
    JSON.stringify({
      error: {
        code: error.code,
        type: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
      trace_id: traceId,
    }),
    {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-flash-studio-trace-id': traceId,
      },
    },
  );
}

function parseOptionalIntField(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : Number.NaN;
}

function parseSingleByteRange(
  header: string | undefined,
  totalBytes: number,
):
  | { kind: 'none' }
  | { kind: 'valid'; start: number; end: number }
  | { kind: 'invalid' } {
  if (!header) return { kind: 'none' };
  const trimmed = header.trim();
  if (!trimmed) return { kind: 'none' };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return { kind: 'invalid' };
  const rawStart = match[1] ?? '';
  const rawEnd = match[2] ?? '';
  if (!rawStart && !rawEnd) return { kind: 'invalid' };
  if (totalBytes <= 0) return { kind: 'invalid' };

  if (!rawStart) {
    // Suffix range: bytes=-N
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' };
    const start = Math.max(0, totalBytes - suffix);
    return { kind: 'valid', start, end: totalBytes - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) {
    return { kind: 'invalid' };
  }
  const end = rawEnd
    ? Math.min(totalBytes - 1, Number(rawEnd))
    : totalBytes - 1;
  if (!Number.isSafeInteger(end) || end < start) {
    return { kind: 'invalid' };
  }
  return { kind: 'valid', start, end };
}

async function streamAssetResponse(params: {
  mediaRuntime: MediaGatewayRuntime;
  assetId?: string;
  principalScope?: string;
  ticket?: string;
  rangeHeader?: string;
  traceId: string;
}): Promise<Response> {
  // First open full or stat to validate range cleanly
  const rangeCheckFirst = params.rangeHeader
    ? await params.mediaRuntime.service.openAuthorizedAssetDownload({
        assetId: params.assetId,
        principalScope: params.principalScope,
        ticket: params.ticket,
      })
    : null;

  if (rangeCheckFirst && !rangeCheckFirst.ok) {
    return formatMediaErrorResponse(rangeCheckFirst.error, params.traceId);
  }

  if (rangeCheckFirst && rangeCheckFirst.ok) {
    const totalBytes = rangeCheckFirst.asset.bytes;
    const parsedRange = parseSingleByteRange(params.rangeHeader, totalBytes);
    if (parsedRange.kind === 'invalid') {
      rangeCheckFirst.stream.destroy();
      return new Response(
        JSON.stringify({
          error: {
            code: 'invalid_range',
            message: 'Requested byte range is not satisfiable.',
          },
          trace_id: params.traceId,
        }),
        {
          status: 416,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-range': `bytes */${totalBytes}`,
            'x-flash-studio-trace-id': params.traceId,
          },
        },
      );
    }
    if (parsedRange.kind === 'valid') {
      rangeCheckFirst.stream.destroy();
      const ranged =
        await params.mediaRuntime.service.openAuthorizedAssetDownload({
          assetId: params.assetId,
          principalScope: params.principalScope,
          ticket: params.ticket,
          range: { start: parsedRange.start, end: parsedRange.end },
        });
      if (!ranged.ok) {
        return formatMediaErrorResponse(ranged.error, params.traceId);
      }
      const chunkLen = parsedRange.end - parsedRange.start + 1;
      const webStream = Readable.toWeb(ranged.stream) as unknown as ReadableStream;
      return new Response(webStream, {
        status: 206,
        headers: {
          'content-type': ranged.asset.mimeType,
          'content-length': String(chunkLen),
          'content-range': `bytes ${parsedRange.start}-${parsedRange.end}/${totalBytes}`,
          'accept-ranges': 'bytes',
          'cache-control': 'private, max-age=60, no-transform',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'x-flash-studio-trace-id': params.traceId,
        },
      });
    }
    // rangeHeader was empty -> fall through using already-opened stream
    const webStream = Readable.toWeb(
      rangeCheckFirst.stream,
    ) as unknown as ReadableStream;
    return new Response(webStream, {
      status: 200,
      headers: {
        'content-type': rangeCheckFirst.asset.mimeType,
        'content-length': String(rangeCheckFirst.asset.bytes),
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=60, no-transform',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'x-flash-studio-trace-id': params.traceId,
      },
    });
  }

  const opened = await params.mediaRuntime.service.openAuthorizedAssetDownload({
    assetId: params.assetId,
    principalScope: params.principalScope,
    ticket: params.ticket,
  });
  if (!opened.ok) {
    return formatMediaErrorResponse(opened.error, params.traceId);
  }
  const webStream = Readable.toWeb(opened.stream) as unknown as ReadableStream;
  return new Response(webStream, {
    status: 200,
    headers: {
      'content-type': opened.asset.mimeType,
      'content-length': String(opened.asset.bytes),
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=60, no-transform',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-flash-studio-trace-id': params.traceId,
    },
  });
}

function buildCallerForApiKey(apiKey: ApiKeyRecord) {
  return {
    allowedModels: apiKey.allowedModels,
    scopes: apiKey.scopes,
    allowVideo: false,
    orgId: apiKey.orgId?.trim() || null,
    isByok: false,
  };
}

function resolveWalletMemberId(
  deps: ProxyDeps,
  apiKey: ApiKeyRecord,
  member: MemberRecord | null,
): string | null {
  return (
    member?.id ??
    apiKey.memberId ??
    deps.repo.getUserWalletMemberId(apiKey.ownerUserId)
  );
}

/**
 * Checks whether a sync `POST /v1/images/generations` request should be handled
 * by the M4 unified capability/spec-pricing lightweight direct path.
 *
 * Returns `null` (zero behavior change) when `settings.media.syncProfileRoutingEnabled`
 * is OFF or no enabled `media_profiles` match the resolved model.
 */
export async function tryHandleManagedSyncImageGeneration(
  c: Context<ProxyRouteEnv>,
  deps: ProxyDeps,
  apiKey: ApiKeyRecord,
): Promise<Response | null> {
  const mediaRuntime = deps.mediaRuntime;
  if (!mediaRuntime) return null;
  const settings = deps.db.getSystemSettingsReadonly();
  if (!settings.media.syncProfileRoutingEnabled) return null;

  const traceId = resolveTraceId(c.req.raw.headers);
  const cloned = c.req.raw.clone();
  const parsed = await readLimitedJsonBody(cloned, deps.config.maxBodyBytes);
  if (!parsed.ok) {
    // Let legacy handler return its exact 400/413 error format
    return null;
  }

  const rawModel =
    typeof parsed.body.model === 'string' ? parsed.body.model.trim() : '';
  if (!rawModel) return null;
  const { resolvedModel } = resolveApiKeyModelAlias(
    rawModel,
    apiKey.modelAliases,
  );
  if (
    !mediaRuntime.hasActiveMediaProfileForModel(
      resolvedModel || rawModel,
      'image_generate',
    )
  ) {
    return null;
  }

  const member = c.get('member');
  const exec = await mediaRuntime.executeSyncMediaDirect({
    apiKey,
    member,
    rawRequest: {
      operation: 'image_generate',
      delivery: 'sync',
      model: rawModel,
      prompt: parsed.body.prompt,
      n: parsed.body.n,
      size: parsed.body.size,
      quality: parsed.body.quality,
      style: parsed.body.style,
      background: parsed.body.background,
      output_format: parsed.body.output_format,
      response_format: parsed.body.response_format,
      max_credits_micro: parsed.body.max_credits_micro,
    },
    signal: c.req.raw.signal,
  });

  if (!exec.ok) {
    return formatMediaErrorResponse(exec.error, traceId, exec.upstreamStatus);
  }

  return new Response(
    JSON.stringify({
      created: exec.created,
      data: exec.data,
      ...(exec.usage ? { usage: exec.usage } : {}),
    }),
    {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-flash-studio-request-id': exec.requestId,
        'x-flash-studio-trace-id': traceId,
      },
    },
  );
}

/**
 * Registers M4 `/v1/images/*` endpoints inside the authenticated `/v1` router:
 * - `POST /images/edits` (lightweight sync direct)
 * - `POST /images/generations/async` (JSON -> 202 async task)
 * - `POST /images/edits/async` (multipart -> 202 async task)
 * - `GET /images/tasks/:id` (read-only local poll, owner-scoped)
 * - `POST /images/tasks/:id/cancel` (idempotent cancel, owner-scoped)
 * - `GET /images/assets/:assetId` (authenticated owner download)
 */
export function registerV1MediaRoutes(
  router: Hono<ProxyRouteEnv>,
  deps: ProxyDeps,
): void {
  router.post('/images/edits', async (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const mediaRuntime = deps.mediaRuntime;
    if (!mediaRuntime) {
      return formatMediaErrorResponse(
        {
          code: 'no_eligible_channel',
          httpStatus: 503,
          message: 'Media gateway runtime is not enabled.',
        },
        traceId,
      );
    }

    const parsedMp = await parseBoundedImageEditMultipart(c.req.raw);
    if (!parsedMp.ok) {
      return formatMediaErrorResponse(parsedMp.error, traceId);
    }

    const apiKey = c.get('apiKey');
    const member = c.get('member');
    const fields = parsedMp.data.fields;

    const exec = await mediaRuntime.executeSyncMediaDirect({
      apiKey,
      member,
      rawRequest: {
        operation: 'image_edit',
        delivery: 'sync',
        model: fields.model,
        prompt: fields.prompt,
        n: parseOptionalIntField(fields.n),
        size: fields.size,
        quality: fields.quality,
        background: fields.background,
        output_format: fields.output_format,
        response_format: fields.response_format,
        max_credits_micro: fields.max_credits_micro,
      },
      uploadedImages: parsedMp.data.images,
      uploadedMask: parsedMp.data.mask,
      signal: c.req.raw.signal,
    });

    if (!exec.ok) {
      return formatMediaErrorResponse(exec.error, traceId, exec.upstreamStatus);
    }

    return new Response(
      JSON.stringify({
        created: exec.created,
        data: exec.data,
        ...(exec.usage ? { usage: exec.usage } : {}),
      }),
      {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-flash-studio-request-id': exec.requestId,
          'x-flash-studio-trace-id': traceId,
        },
      },
    );
  });

  router.post('/images/generations/async', async (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const mediaRuntime = deps.mediaRuntime;
    const settings = deps.db.getSystemSettingsReadonly();
    if (!mediaRuntime || !settings.media.asyncTasksEnabled) {
      return formatMediaErrorResponse(
        {
          code: 'no_eligible_channel',
          httpStatus: 503,
          message: 'Async image task admission is currently disabled.',
        },
        traceId,
      );
    }

    const parsed = await readLimitedJsonBody(c.req.raw, deps.config.maxBodyBytes);
    if (!parsed.ok) {
      return formatMediaErrorResponse(
        {
          code:
            parsed.reason === 'too_large'
              ? 'payload_too_large'
              : 'invalid_media_request',
          httpStatus: parsed.reason === 'too_large' ? 413 : 400,
          message:
            parsed.reason === 'too_large'
              ? 'Request body exceeds maximum size.'
              : 'Request body must be a valid JSON object.',
        },
        traceId,
      );
    }

    const apiKey = c.get('apiKey');
    const member = c.get('member');
    const idempotencyKey =
      c.req.header('idempotency-key')?.trim() ||
      (typeof parsed.body.idempotency_key === 'string'
        ? parsed.body.idempotency_key.trim()
        : undefined);

    const eligibleProfiles = mediaRuntime.listEligibleProfilesForCaller({
      apiKey,
      member,
      operation: 'image_generate',
    });

    const submitted = await mediaRuntime.service.submitAsyncTask({
      principalScope: `key:${apiKey.id}`,
      ownerUserId: apiKey.ownerUserId,
      apiKeyId: apiKey.id,
      walletMemberId: resolveWalletMemberId(deps, apiKey, member),
      caller: buildCallerForApiKey(apiKey),
      modelAliases: apiKey.modelAliases,
      profiles: eligibleProfiles,
      rawRequest: {
        operation: 'image_generate',
        delivery: 'async',
        model: parsed.body.model,
        prompt: parsed.body.prompt,
        n: parsed.body.n,
        size: parsed.body.size,
        quality: parsed.body.quality,
        style: parsed.body.style,
        background: parsed.body.background,
        output_format: parsed.body.output_format,
        response_format: parsed.body.response_format,
        max_credits_micro: parsed.body.max_credits_micro,
        idempotencyKey,
      },
      saleCreditsPerCny: settings.credits.saleCreditsPerCny,
      roundingMode: settings.credits.roundingMode,
      enableNativeAsync: settings.media.nativeAsyncEnabled,
      requireVerified: settings.media.requireVerifiedProfiles,
    });

    if (!submitted.ok) {
      return formatMediaErrorResponse(submitted.error, traceId);
    }

    return new Response(JSON.stringify(submitted.view), {
      status: 202,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        location: submitted.view.poll_url,
        'retry-after': '3',
        'cache-control': 'no-store',
        'x-flash-studio-trace-id': traceId,
        'x-flash-studio-request-id': submitted.task.requestId,
        'x-flash-studio-idempotent-replayed': submitted.replayed ? '1' : '0',
      },
    });
  });

  router.post('/images/edits/async', async (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const mediaRuntime = deps.mediaRuntime;
    const settings = deps.db.getSystemSettingsReadonly();
    if (!mediaRuntime || !settings.media.asyncTasksEnabled) {
      return formatMediaErrorResponse(
        {
          code: 'no_eligible_channel',
          httpStatus: 503,
          message: 'Async image task admission is currently disabled.',
        },
        traceId,
      );
    }

    const parsedMp = await parseBoundedImageEditMultipart(c.req.raw);
    if (!parsedMp.ok) {
      return formatMediaErrorResponse(parsedMp.error, traceId);
    }

    const apiKey = c.get('apiKey');
    const member = c.get('member');
    const fields = parsedMp.data.fields;
    const idempotencyKey =
      c.req.header('idempotency-key')?.trim() ||
      fields.idempotency_key?.trim() ||
      undefined;

    const eligibleProfiles = mediaRuntime.listEligibleProfilesForCaller({
      apiKey,
      member,
      operation: 'image_edit',
    });

    const submitted = await mediaRuntime.service.submitAsyncTask({
      principalScope: `key:${apiKey.id}`,
      ownerUserId: apiKey.ownerUserId,
      apiKeyId: apiKey.id,
      walletMemberId: resolveWalletMemberId(deps, apiKey, member),
      caller: buildCallerForApiKey(apiKey),
      modelAliases: apiKey.modelAliases,
      profiles: eligibleProfiles,
      rawRequest: {
        operation: 'image_edit',
        delivery: 'async',
        model: fields.model,
        prompt: fields.prompt,
        n: parseOptionalIntField(fields.n),
        size: fields.size,
        quality: fields.quality,
        background: fields.background,
        output_format: fields.output_format,
        response_format: fields.response_format,
        max_credits_micro: fields.max_credits_micro,
        idempotencyKey,
      },
      uploadedImages: parsedMp.data.images,
      uploadedMask: parsedMp.data.mask,
      saleCreditsPerCny: settings.credits.saleCreditsPerCny,
      roundingMode: settings.credits.roundingMode,
      enableNativeAsync: settings.media.nativeAsyncEnabled,
      requireVerified: settings.media.requireVerifiedProfiles,
    });

    if (!submitted.ok) {
      return formatMediaErrorResponse(submitted.error, traceId);
    }

    return new Response(JSON.stringify(submitted.view), {
      status: 202,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        location: submitted.view.poll_url,
        'retry-after': '3',
        'cache-control': 'no-store',
        'x-flash-studio-trace-id': traceId,
        'x-flash-studio-request-id': submitted.task.requestId,
        'x-flash-studio-idempotent-replayed': submitted.replayed ? '1' : '0',
      },
    });
  });

  // Read-only local poll: stays open even when asyncTasksEnabled === false so in-flight tasks complete!
  router.get('/images/tasks/:id', (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const mediaRuntime = deps.mediaRuntime;
    if (!mediaRuntime) {
      return formatMediaErrorResponse(
        {
          code: 'media_not_found',
          httpStatus: 404,
          message: 'Media task not found.',
        },
        traceId,
      );
    }
    const apiKey = c.get('apiKey');
    const taskId = c.req.param('id');
    const res = mediaRuntime.service.getTaskView(taskId, `key:${apiKey.id}`);
    if (!res.ok) {
      return formatMediaErrorResponse(res.error, traceId);
    }
    return new Response(JSON.stringify(res.view), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-flash-studio-trace-id': traceId,
      },
    });
  });

  router.post('/images/tasks/:id/cancel', async (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const mediaRuntime = deps.mediaRuntime;
    if (!mediaRuntime) {
      return formatMediaErrorResponse(
        {
          code: 'media_not_found',
          httpStatus: 404,
          message: 'Media task not found.',
        },
        traceId,
      );
    }
    const apiKey = c.get('apiKey');
    const taskId = c.req.param('id');
    const res = await mediaRuntime.service.cancelTask(taskId, `key:${apiKey.id}`);
    if (!res.ok) {
      return formatMediaErrorResponse(res.error, traceId);
    }
    return new Response(JSON.stringify(res.view), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-flash-studio-trace-id': traceId,
      },
    });
  });

  router.get('/images/assets/:assetId', async (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const mediaRuntime = deps.mediaRuntime;
    if (!mediaRuntime) {
      return formatMediaErrorResponse(
        {
          code: 'media_not_found',
          httpStatus: 404,
          message: 'Media asset not found.',
        },
        traceId,
      );
    }
    const apiKey = c.get('apiKey');
    return streamAssetResponse({
      mediaRuntime,
      assetId: c.req.param('assetId'),
      principalScope: `key:${apiKey.id}`,
      rangeHeader: c.req.header('range'),
      traceId,
    });
  });
}

/**
 * Independent, Bearer-less signed ticket download router mounted at `/media`
 * OUTSIDE `/v1` in `server/app.ts` (`GET /media/t/:token`).
 *
 * Read-only, single-object, <= 5 minute HMAC-verified tickets with `Referrer-Policy: no-referrer`.
 */
export function createPublicMediaTicketRoutes(
  mediaRuntime: MediaGatewayRuntime,
): Hono {
  const router = new Hono();
  router.get('/t/:token', async (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const token = c.req.param('token');
    return streamAssetResponse({
      mediaRuntime,
      ticket: token,
      rangeHeader: c.req.header('range'),
      traceId,
    });
  });
  return router;
}
