import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { parseBoundedImageEditMultipart } from '../core/media/adapters/multipart-images.js';
import {
  authorizeMediaCaller,
  evaluateProfileEligibility,
  matchEligibleMediaProfiles,
  type ChannelMediaProfile,
} from '../core/media/capabilities.js';
import {
  createMediaError,
  formatIntString,
  normalizeMediaRequestInput,
  type MediaContractError,
  type MediaOperation,
  type NormalizedImageInputAsset,
} from '../core/media/contracts.js';
import { creditsMicroToMicroCny } from '../core/media/funding.js';
import { quoteSingleEligibleProfile } from '../core/media/quote.js';
import type { MediaGatewayRuntime } from '../core/media/runtime.js';
import type { MediaTaskClientView } from '../core/media/service.js';
import { resolveTraceId } from '../core/trace.js';
import type { IdentityRepository } from '../db/identity-repo.js';
import type { ApiKeyRecord, FlashRepository } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { requireAuth } from './auth.js';

export interface MeMediaRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  mediaRuntime: MediaGatewayRuntime;
}

function formatError(
  error: MediaContractError,
  traceId: string,
  statusOverride?: number,
): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
      trace_id: traceId,
    }),
    {
      status: statusOverride ?? error.httpStatus,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-flash-studio-trace-id': traceId,
      },
    },
  );
}

function parseOptionalInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : Number.NaN;
}

function parseByteRange(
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
  if (!match || totalBytes <= 0) return { kind: 'invalid' };
  const rawStart = match[1] ?? '';
  const rawEnd = match[2] ?? '';
  if (!rawStart && !rawEnd) return { kind: 'invalid' };
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' };
    return { kind: 'valid', start: Math.max(0, totalBytes - suffix), end: totalBytes - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) {
    return { kind: 'invalid' };
  }
  const end = rawEnd ? Math.min(totalBytes - 1, Number(rawEnd)) : totalBytes - 1;
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'invalid' };
  return { kind: 'valid', start, end };
}

function resolveUserOwnedKey(
  deps: MeMediaRouteDeps,
  userId: string,
  keyId: string,
): ApiKeyRecord | null {
  const cleanId = keyId.trim();
  if (!cleanId) return null;
  const key = deps.repo.getApiKeyById(cleanId);
  if (!key || !key.enabled) return null;
  if (key.ownerUserId && key.ownerUserId === userId) return key;
  // Also allow legacy personal keys linked to the user's own wallet member
  const walletId = deps.repo.getUserWalletMemberId(userId);
  if (walletId && key.memberId === walletId && !key.orgId) {
    return key;
  }
  return null;
}

function decorateClientTaskViewForSession(view: MediaTaskClientView): MediaTaskClientView {
  if (!view.result?.data) return view;
  return {
    ...view,
    result: {
      data: view.result.data.map((item) => ({
        ...item,
        // Provide session-authenticated download path so browser UI can preview & re-fetch cleanly
        download_path: item.expired
          ? null
          : `/api/me/media/assets/${item.asset_id}`,
      })),
    },
  };
}

/**
 * Session-authenticated user media workbench endpoints (`/api/me/media/*`).
 * - `/catalog` & `/quote`: strictly local DB + pure M1 quote engine (zero upstream calls).
 * - `/tasks` (POST/GET) & `/tasks/:id/cancel` & `/assets/:assetId`: personal owner-scoped
 *   async media workflows with fixed client Idempotency-Key support and ledger correlation.
 */
export function createMeMediaRoutes(deps: MeMediaRouteDeps): Hono {
  const router = new Hono();
  router.use('*', requireAuth());

  router.get('/catalog', (c) => {
    const user = c.get('user')!;
    const settings = deps.db.getSystemSettingsReadonly();
    const keyId = c.req.query('keyId')?.trim() || '';
    const ownedKey = keyId ? resolveUserOwnedKey(deps, user.id, keyId) : null;
    const walletMemberId =
      ownedKey?.memberId ?? deps.repo.getUserWalletMemberId(user.id);
    const member = walletMemberId
      ? (deps.repo.getMemberById(walletMemberId) ?? null)
      : null;

    const allEnabledProfiles: ChannelMediaProfile[] = [];
    for (const op of ['image_generate', 'image_edit'] as const) {
      if (ownedKey) {
        allEnabledProfiles.push(
          ...deps.mediaRuntime.listEligibleProfilesForCaller({
            apiKey: ownedKey,
            member,
            operation: op,
          }),
        );
      } else {
        const rawProfiles = deps.mediaRuntime.mediaRepo.listMediaProfiles({
          operation: op,
          onlyEnabled: true,
        });
        for (const p of rawProfiles) {
          const ch = deps.repo.getChannelById(p.channelId);
          if (!ch || !ch.enabled || ch.healthStatus === 'quarantined') continue;
          allEnabledProfiles.push({
            ...p,
            channelName: ch.name,
            channelEnabled: ch.enabled,
            channelTier: ch.tier,
          });
        }
      }
    }

    const filtered = allEnabledProfiles.filter(
      (p) => !settings.media.requireVerifiedProfiles || p.verifiedAt !== null,
    );

    // Group by (entryModel, operation) for clean workbench selectors
    const byKey = new Map<
      string,
      {
        model: string;
        operation: MediaOperation;
        allowedSizes: Set<string>;
        allowedQualities: Set<string>;
        defaultSize: string | null;
        defaultQuality: string | null;
        maxBatchN: number;
        supportsMask: boolean;
        maskRequired: boolean;
        maskRequiresAlpha: boolean;
        maxInputImages: number;
        channelCount: number;
        minUnitCreditsMicro: number | null;
      }
    >();

    for (const p of filtered) {
      const k = `${p.entryModel}::${p.operation}`;
      const existing = byKey.get(k);
      const sampleSpec = {
        size: p.defaultSize ?? p.allowedSizes[0] ?? '1024x1024',
        quality: p.defaultQuality ?? p.allowedQualities[0] ?? 'standard',
      };
      const sampleReq = normalizeMediaRequestInput({
        operation: p.operation,
        delivery: 'async',
        model: p.entryModel,
        prompt: 'catalog',
        n: 1,
        size: sampleSpec.size,
        quality: sampleSpec.quality,
        idempotencyKey: 'catalog-sample',
      });
      let unitCreditsMicro: number | null = null;
      if (sampleReq.ok) {
        const elig = evaluateProfileEligibility(p, sampleReq.request, {
          enableNativeAsync: settings.media.nativeAsyncEnabled,
          requireVerified: false,
        });
        if (elig.ok) {
          const q = quoteSingleEligibleProfile({
            match: elig.match,
            request: sampleReq.request,
            saleCreditsPerCny: settings.credits.saleCreditsPerCny,
            roundingMode: settings.credits.roundingMode,
          });
          if (q.ok) {
            unitCreditsMicro = q.candidate.quote.estimatedSettledCreditsMicro;
          }
        }
      }

      if (!existing) {
        byKey.set(k, {
          model: p.entryModel,
          operation: p.operation,
          allowedSizes: new Set(p.allowedSizes),
          allowedQualities: new Set(p.allowedQualities),
          defaultSize: p.defaultSize ?? p.allowedSizes[0] ?? null,
          defaultQuality: p.defaultQuality ?? p.allowedQualities[0] ?? null,
          maxBatchN: p.maxBatchN,
          supportsMask: Boolean(p.editSpec?.supportsMask),
          maskRequired: Boolean(p.editSpec?.maskRequired),
          maskRequiresAlpha: Boolean(p.editSpec?.maskRequiresAlpha),
          maxInputImages: p.editSpec?.maxInputImages ?? 1,
          channelCount: 1,
          minUnitCreditsMicro: unitCreditsMicro,
        });
      } else {
        for (const s of p.allowedSizes) existing.allowedSizes.add(s);
        for (const q of p.allowedQualities) existing.allowedQualities.add(q);
        existing.maxBatchN = Math.max(existing.maxBatchN, p.maxBatchN);
        existing.supportsMask =
          existing.supportsMask || Boolean(p.editSpec?.supportsMask);
        existing.maskRequired =
          existing.maskRequired && Boolean(p.editSpec?.maskRequired);
        existing.maxInputImages = Math.max(
          existing.maxInputImages,
          p.editSpec?.maxInputImages ?? 1,
        );
        existing.channelCount += 1;
        if (
          unitCreditsMicro !== null &&
          (existing.minUnitCreditsMicro === null ||
            unitCreditsMicro < existing.minUnitCreditsMicro)
        ) {
          existing.minUnitCreditsMicro = unitCreditsMicro;
        }
      }
    }

    return c.json({
      asyncTasksEnabled: settings.media.asyncTasksEnabled,
      nativeAsyncEnabled: settings.media.nativeAsyncEnabled,
      unitName: settings.credits.unitName,
      saleCreditsPerCny: settings.credits.saleCreditsPerCny,
      items: Array.from(byKey.values()).map((entry) => ({
        model: entry.model,
        operation: entry.operation,
        allowedSizes: Array.from(entry.allowedSizes),
        allowedQualities: Array.from(entry.allowedQualities),
        defaultSize: entry.defaultSize,
        defaultQuality: entry.defaultQuality,
        maxBatchN: entry.maxBatchN,
        supportsMask: entry.supportsMask,
        maskRequired: entry.maskRequired,
        maskRequiresAlpha: entry.maskRequiresAlpha,
        maxInputImages: entry.maxInputImages,
        channelCount: entry.channelCount,
        minUnitCreditsMicro:
          entry.minUnitCreditsMicro !== null
            ? formatIntString(entry.minUnitCreditsMicro)
            : null,
      })),
    });
  });

  // Pure real-time quote endpoint for user workbench (ZERO outbound calls!)
  router.post('/quote', async (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const user = c.get('user')!;
    const body = (await c.req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body) {
      return formatError(
        createMediaError('invalid_media_request', '请提供有效的报价请求 JSON'),
        traceId,
      );
    }

    const keyId = typeof body.keyId === 'string' ? body.keyId.trim() : '';
    const apiKey = resolveUserOwnedKey(deps, user.id, keyId);
    if (!apiKey) {
      return formatError(
        createMediaError('invalid_media_request', '请选择一把有效的个人计费子 Key'),
        traceId,
      );
    }

    const operation: MediaOperation =
      body.operation === 'image_edit' ? 'image_edit' : 'image_generate';
    const settings = deps.db.getSystemSettingsReadonly();
    const walletMemberId =
      apiKey.memberId ?? deps.repo.getUserWalletMemberId(user.id);
    const member = walletMemberId
      ? (deps.repo.getMemberById(walletMemberId) ?? null)
      : null;

    const inputImageCount = Math.max(
      0,
      Math.min(8, Math.trunc(Number(body.inputImageCount ?? (operation === 'image_edit' ? 1 : 0)))),
    );
    const syntheticImages: NormalizedImageInputAsset[] = Array.from(
      { length: inputImageCount },
      (_, idx) => ({
        index: idx,
        mimeType: 'image/png',
        bytes: 1024,
        width: 1024,
        height: 1024,
        hasAlpha: true,
        animated: false,
      }),
    );
    const hasMask = Boolean(body.hasMask);
    const syntheticMask: NormalizedImageInputAsset | null = hasMask
      ? {
          index: 0,
          mimeType: 'image/png',
          bytes: 1024,
          width: 1024,
          height: 1024,
          hasAlpha: true,
          animated: false,
        }
      : null;

    const norm = normalizeMediaRequestInput(
      {
        operation,
        delivery: 'async',
        model: body.model,
        prompt:
          typeof body.prompt === 'string' && body.prompt.trim()
            ? body.prompt
            : 'quote preview',
        n: parseOptionalInt(body.n) ?? 1,
        size: body.size,
        quality: body.quality,
        response_format: body.response_format,
        max_credits_micro: body.max_credits_micro,
        idempotencyKey: 'workbench-quote-preview',
        inputImages: syntheticImages,
        maskAsset: syntheticMask,
        hasMask,
      },
      {
        modelAliases: apiKey.modelAliases,
        requireIdempotencyKeyForAsync: false,
      },
    );
    if (!norm.ok) return formatError(norm.error, traceId);

    const auth = authorizeMediaCaller(
      {
        allowedModels: apiKey.allowedModels,
        scopes: apiKey.scopes,
        allowVideo: false,
        orgId: apiKey.orgId?.trim() || null,
        isByok: false,
      },
      norm.request,
    );
    if (!auth.ok) return formatError(auth.error, traceId);

    const eligibleProfiles = deps.mediaRuntime.listEligibleProfilesForCaller({
      apiKey,
      member,
      operation,
    });
    const matched = matchEligibleMediaProfiles(eligibleProfiles, norm.request, {
      enableNativeAsync: settings.media.nativeAsyncEnabled,
      requireVerified: settings.media.requireVerifiedProfiles,
    });
    if (matched.eligible.length === 0) {
      return formatError(
        matched.primaryError ??
          createMediaError(
            'no_eligible_channel',
            '当前模型与规格暂无可用的已验证媒体渠道',
          ),
        traceId,
      );
    }

    const first = matched.eligible[0]!;
    const quoteRes = quoteSingleEligibleProfile({
      match: first,
      request: norm.request,
      saleCreditsPerCny: settings.credits.saleCreditsPerCny,
      roundingMode: settings.credits.roundingMode,
    });
    if (!quoteRes.ok) return formatError(quoteRes.error, traceId);
    const quoteBreakdown = quoteRes.candidate.quote;

    const requiredMicroCny = creditsMicroToMicroCny(
      quoteBreakdown.reservedCreditsMicro,
      settings.credits.saleCreditsPerCny,
    );

    return c.json({
      ok: true,
      asyncTasksEnabled: settings.media.asyncTasksEnabled,
      model: norm.request.resolvedModel,
      operation,
      execution_strategy: first.executionStrategy,
      resolved_spec: first.resolvedSpec,
      channel_count: matched.eligible.length,
      reserved_credits_micro: formatIntString(
        quoteBreakdown.reservedCreditsMicro,
      ),
      estimated_settled_credits_micro: formatIntString(
        quoteBreakdown.estimatedSettledCreditsMicro,
      ),
      required_micro_cny: formatIntString(requiredMicroCny),
      sale_credits_per_cny: settings.credits.saleCreditsPerCny,
      unit_name: settings.credits.unitName,
    });
  });

  // Submit async image_generate (JSON) or image_edit (multipart/form-data)
  router.post('/tasks', async (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const user = c.get('user')!;
    const settings = deps.db.getSystemSettingsReadonly();
    if (!settings.media.asyncTasksEnabled) {
      return formatError(
        createMediaError(
          'no_eligible_channel',
          '异步媒体任务接单开关当前已关闭，请在网关设置中启用',
        ),
        traceId,
      );
    }

    const contentType = (c.req.header('content-type') ?? '').toLowerCase();
    let operation: MediaOperation = 'image_generate';
    let keyId = '';
    let model: unknown;
    let prompt: unknown;
    let n: unknown;
    let size: unknown;
    let quality: unknown;
    let responseFormat: unknown;
    let maxCreditsMicro: unknown;
    let idempotencyKey = c.req.header('idempotency-key')?.trim() || undefined;
    let uploadedImages: Array<{ buffer: Buffer }> | undefined;
    let uploadedMask: { buffer: Buffer } | null = null;

    if (contentType.includes('multipart/form-data')) {
      const parsedMp = await parseBoundedImageEditMultipart(c.req.raw);
      if (!parsedMp.ok) return formatError(parsedMp.error, traceId);
      const fields = parsedMp.data.fields;
      operation =
        fields.operation === 'image_generate' &&
        parsedMp.data.images.length === 0
          ? 'image_generate'
          : 'image_edit';
      keyId = fields.keyId?.trim() || fields.key_id?.trim() || '';
      model = fields.model;
      prompt = fields.prompt;
      n = parseOptionalInt(fields.n);
      size = fields.size;
      quality = fields.quality;
      responseFormat = fields.response_format;
      maxCreditsMicro = fields.max_credits_micro;
      idempotencyKey =
        idempotencyKey || fields.idempotency_key?.trim() || undefined;
      uploadedImages = parsedMp.data.images;
      uploadedMask = parsedMp.data.mask;
    } else {
      const body = (await c.req.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!body) {
        return formatError(
          createMediaError('invalid_media_request', '请提供有效的任务请求 JSON'),
          traceId,
        );
      }
      operation =
        body.operation === 'image_edit' ? 'image_edit' : 'image_generate';
      keyId = typeof body.keyId === 'string' ? body.keyId.trim() : '';
      model = body.model;
      prompt = body.prompt;
      n = body.n;
      size = body.size;
      quality = body.quality;
      responseFormat = body.response_format;
      maxCreditsMicro = body.max_credits_micro;
      idempotencyKey =
        idempotencyKey ||
        (typeof body.idempotency_key === 'string'
          ? body.idempotency_key.trim()
          : undefined);
    }

    const apiKey = resolveUserOwnedKey(deps, user.id, keyId);
    if (!apiKey) {
      return formatError(
        createMediaError('invalid_media_request', '请选择一把有效的个人计费子 Key'),
        traceId,
      );
    }

    const walletMemberId =
      apiKey.memberId ?? deps.repo.getUserWalletMemberId(user.id);
    const member = walletMemberId
      ? (deps.repo.getMemberById(walletMemberId) ?? null)
      : null;

    const eligibleProfiles = deps.mediaRuntime.listEligibleProfilesForCaller({
      apiKey,
      member,
      operation,
    });

    const submitted = await deps.mediaRuntime.service.submitAsyncTask({
      principalScope: `key:${apiKey.id}`,
      ownerUserId: user.id,
      apiKeyId: apiKey.id,
      walletMemberId,
      caller: {
        allowedModels: apiKey.allowedModels,
        scopes: apiKey.scopes,
        allowVideo: false,
        orgId: apiKey.orgId?.trim() || null,
        isByok: false,
      },
      modelAliases: apiKey.modelAliases,
      profiles: eligibleProfiles,
      rawRequest: {
        operation,
        delivery: 'async',
        model,
        prompt,
        n,
        size,
        quality,
        response_format: responseFormat,
        max_credits_micro: maxCreditsMicro,
        idempotencyKey,
      },
      uploadedImages,
      uploadedMask,
      saleCreditsPerCny: settings.credits.saleCreditsPerCny,
      roundingMode: settings.credits.roundingMode,
      enableNativeAsync: settings.media.nativeAsyncEnabled,
      requireVerified: settings.media.requireVerifiedProfiles,
    });

    if (!submitted.ok) {
      return formatError(submitted.error, traceId);
    }

    const view = decorateClientTaskViewForSession(submitted.view);
    return new Response(JSON.stringify(view), {
      status: 202,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        location: `/api/me/media/tasks/${submitted.task.id}`,
        'retry-after': '2',
        'cache-control': 'no-store',
        'x-flash-studio-trace-id': traceId,
        'x-flash-studio-idempotent-replayed': submitted.replayed ? '1' : '0',
      },
    });
  });

  router.get('/tasks', (c) => {
    const user = c.get('user')!;
    const status = c.req.query('status')?.trim() || 'all';
    const operation = c.req.query('operation')?.trim() || 'all';
    const limit = Math.max(1, Math.min(100, Number(c.req.query('limit') ?? 30) || 30));
    const offset = Math.max(0, Number(c.req.query('offset') ?? 0) || 0);
    const listed = deps.mediaRuntime.mediaRepo.listTasksForOwnerUser(user.id, {
      status,
      operation,
      limit,
      offset,
    });
    const now = Date.now();
    return c.json({
      total: listed.total,
      limit,
      offset,
      items: listed.items.map((task) =>
        decorateClientTaskViewForSession(
          deps.mediaRuntime.service.buildClientTaskView(task, now),
        ),
      ),
    });
  });

  router.get('/tasks/:id', (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const user = c.get('user')!;
    const taskId = c.req.param('id');
    const task = deps.mediaRuntime.mediaRepo.getTaskForOwnerUser(taskId, user.id);
    if (!task) {
      return formatError(
        createMediaError('media_not_found', '媒体任务不存在'),
        traceId,
      );
    }
    return c.json(
      decorateClientTaskViewForSession(
        deps.mediaRuntime.service.buildClientTaskView(task),
      ),
    );
  });

  router.post('/tasks/:id/cancel', async (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const user = c.get('user')!;
    const taskId = c.req.param('id');
    const task = deps.mediaRuntime.mediaRepo.getTaskForOwnerUser(taskId, user.id);
    if (!task) {
      return formatError(
        createMediaError('media_not_found', '媒体任务不存在'),
        traceId,
      );
    }
    const cancelled = await deps.mediaRuntime.service.cancelTask(
      task.id,
      task.principalScope,
    );
    if (!cancelled.ok) return formatError(cancelled.error, traceId);
    return c.json(decorateClientTaskViewForSession(cancelled.view));
  });

  router.get('/assets/:assetId', async (c) => {
    const traceId = resolveTraceId(c.req.raw.headers);
    const user = c.get('user')!;
    const assetId = c.req.param('assetId');
    const asset = deps.mediaRuntime.mediaRepo.getAssetForOwnerUser(
      assetId,
      user.id,
    );
    if (!asset || asset.role !== 'output') {
      return formatError(
        createMediaError('media_not_found', '媒体文件不存在'),
        traceId,
      );
    }

    const rangeHeader = c.req.header('range');
    const opened = await deps.mediaRuntime.service.openAuthorizedAssetDownload({
      assetId: asset.id,
      principalScope: asset.principalScope,
    });
    if (!opened.ok) {
      return formatError(opened.error, traceId);
    }

    const parsedRange = parseByteRange(rangeHeader, opened.asset.bytes);
    if (parsedRange.kind === 'invalid') {
      opened.stream.destroy();
      return new Response(
        JSON.stringify({
          error: { code: 'invalid_range', message: 'Invalid byte range' },
          trace_id: traceId,
        }),
        {
          status: 416,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-range': `bytes */${opened.asset.bytes}`,
          },
        },
      );
    }

    const disposition =
      c.req.query('download') === '1'
        ? `attachment; filename="${opened.asset.id}.${opened.asset.mimeType === 'image/jpeg' ? 'jpg' : opened.asset.mimeType === 'image/webp' ? 'webp' : 'png'}"`
        : 'inline';

    if (parsedRange.kind === 'valid') {
      opened.stream.destroy();
      const ranged = await deps.mediaRuntime.service.openAuthorizedAssetDownload({
        assetId: asset.id,
        principalScope: asset.principalScope,
        range: { start: parsedRange.start, end: parsedRange.end },
      });
      if (!ranged.ok) return formatError(ranged.error, traceId);
      const chunkLen = parsedRange.end - parsedRange.start + 1;
      return new Response(
        Readable.toWeb(ranged.stream) as unknown as ReadableStream,
        {
          status: 206,
          headers: {
            'content-type': ranged.asset.mimeType,
            'content-length': String(chunkLen),
            'content-range': `bytes ${parsedRange.start}-${parsedRange.end}/${ranged.asset.bytes}`,
            'accept-ranges': 'bytes',
            'content-disposition': disposition,
            'cache-control': 'private, max-age=60, no-transform',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
          },
        },
      );
    }

    return new Response(
      Readable.toWeb(opened.stream) as unknown as ReadableStream,
      {
        status: 200,
        headers: {
          'content-type': opened.asset.mimeType,
          'content-length': String(opened.asset.bytes),
          'accept-ranges': 'bytes',
          'content-disposition': disposition,
          'cache-control': 'private, max-age=60, no-transform',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        },
      },
    );
  });

  return router;
}
