import type { ChannelRecord } from '../../../db/repositories.js';
import { parseRetryAfterMs } from '../../runtime-state.js';
import { shouldAllowPrivateNetworkForChannel } from '../../ssrf.js';
import { buildUpstreamHeaders } from '../../upstream.js';
import {
  readResponseTextLimited,
  readResponseTextStrict,
  upstreamRequest,
} from '../../upstream-fetch.js';
import type {
  MediaAdapterCancelResult,
  MediaOutputItemDescriptor,
  MediaAdapterPollResult,
  MediaAdapterSubmitResult,
  MediaObservedUsage,
  MediaProfileSnapshot,
} from '../contracts.js';
import { buildUpstreamImageEditMultipart } from './multipart-images.js';
import { buildMediaUpstreamUrl } from './url-helpers.js';

export interface Sub2ApiAsyncSubmitInput {
  channel: ChannelRecord;
  apiKey: string;
  snapshot: MediaProfileSnapshot;
  prompt: string;
  style?: string | null;
  background?: string | null;
  outputFormat?: string | null;
  images?: ReadonlyArray<{ buffer: Buffer; mimeType: string }>;
  mask?: { buffer: Buffer; mimeType: string } | null;
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface Sub2ApiAsyncPollInput {
  channel: ChannelRecord;
  apiKey: string;
  snapshot: MediaProfileSnapshot;
  upstreamTaskId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function sanitizeSub2ApiError(rawText: string, status: number): {
  code: string;
  message: string;
} {
  const trimmed = rawText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const errObj =
        parsed.error && typeof parsed.error === 'object'
          ? (parsed.error as Record<string, unknown>)
          : null;
      const code =
        (typeof errObj?.code === 'string' && errObj.code.trim()) ||
        (typeof errObj?.type === 'string' && errObj.type.trim()) ||
        (typeof parsed.code === 'string' && parsed.code.trim()) ||
        `upstream_http_${status}`;
      const message =
        (typeof errObj?.message === 'string' && errObj.message.trim()) ||
        (typeof parsed.message === 'string' && parsed.message.trim()) ||
        `Upstream returned HTTP ${status}.`;
      return { code: code.slice(0, 64), message: message.slice(0, 300) };
    } catch {
      // fall through
    }
  }
  return {
    code: `upstream_http_${status}`,
    message: `Upstream returned HTTP ${status}.`,
  };
}

function extractRetryAfterMs(headers: Headers, parsed?: Record<string, unknown>): number | null {
  const headerVal = headers.get('retry-after');
  if (headerVal) {
    const ms = parseRetryAfterMs(headerVal);
    if (ms !== null && ms > 0) return ms;
  }
  if (parsed) {
    const rawMs = Number(parsed.poll_after_ms ?? NaN);
    if (Number.isFinite(rawMs) && rawMs > 0) return Math.trunc(rawMs);
    const rawSec = Number(parsed.retry_after ?? NaN);
    if (Number.isFinite(rawSec) && rawSec > 0) return Math.trunc(rawSec * 1000);
  }
  return null;
}

function extractSub2ApiResultItems(
  parsed: Record<string, unknown>,
  requestedN: number,
): { items: MediaOutputItemDescriptor[]; usage: MediaObservedUsage } {
  const resultObj =
    parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
      ? (parsed.result as Record<string, unknown>)
      : parsed;
  const rawData = Array.isArray(resultObj.data)
    ? resultObj.data
    : Array.isArray(parsed.data)
      ? parsed.data
      : [];

  const items: MediaOutputItemDescriptor[] = [];
  for (const entry of rawData) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const url =
      typeof rec.url === 'string' && rec.url.trim().length > 0
        ? rec.url.trim()
        : undefined;
    const b64Json =
      typeof rec.b64_json === 'string' && rec.b64_json.trim().length > 0
        ? rec.b64_json.trim()
        : undefined;
    if (!url && !b64Json) continue;
    const rawMime =
      typeof rec.mime_type === 'string'
        ? rec.mime_type.trim().toLowerCase()
        : '';
    const knownMime =
      rawMime === 'image/png' ||
      rawMime === 'image/jpeg' ||
      rawMime === 'image/webp' ||
      rawMime === 'video/mp4' ||
      rawMime === 'video/webm'
        ? rawMime
        : undefined;
    items.push({
      index: items.length,
      ...(url ? { url } : {}),
      ...(b64Json ? { b64Json } : {}),
      ...(typeof rec.revised_prompt === 'string'
        ? { revisedPrompt: rec.revised_prompt }
        : {}),
      ...(knownMime ? { mimeType: knownMime } : {}),
    });
  }

  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  const usageRaw =
    (resultObj.usage && typeof resultObj.usage === 'object'
      ? (resultObj.usage as Record<string, unknown>)
      : null) ??
    (parsed.usage && typeof parsed.usage === 'object'
      ? (parsed.usage as Record<string, unknown>)
      : null);
  if (usageRaw) {
    const rawIn = Number(usageRaw.input_tokens ?? usageRaw.prompt_tokens ?? NaN);
    const rawOut = Number(usageRaw.output_tokens ?? usageRaw.completion_tokens ?? NaN);
    if (Number.isFinite(rawIn) && rawIn >= 0) inputTokens = Math.trunc(rawIn);
    if (Number.isFinite(rawOut) && rawOut >= 0) outputTokens = Math.trunc(rawOut);
  }

  return {
    items,
    usage: {
      deliveredUnits: Math.min(requestedN, items.length),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    },
  };
}

/**
 * Sub2API Native Async Image Tasks adapter — Submit (`POST .../async`).
 * Follows Sub2API ASYNC_IMAGE_TASKS contract:
 * - Expects `202` + `{ task_id }` (or `{ id }`) + optional `Retry-After`.
 * - Explicit `404` / `400` / `403` / `422` on submit (e.g. async storage not enabled)
 *   returns `rejected_no_charge`.
 * - Ambiguous `5xx` / timeout / missing `task_id` on `2xx` returns `uncertain`
 *   (moves task to `reconciling`, NEVER blind re-POST!).
 */
export async function submitSub2ApiImagesAsync(
  input: Sub2ApiAsyncSubmitInput,
): Promise<MediaAdapterSubmitResult> {
  const { channel, apiKey, snapshot } = input;
  const isEdit = snapshot.operation === 'image_edit';
  const url = buildMediaUpstreamUrl(
    channel.baseUrl,
    isEdit ? 'image_edit_async' : 'image_generate_async',
  );

  const responseFormatToSend =
    snapshot.resolvedSpec.upstreamResponseFormat === 'omit'
      ? null
      : snapshot.resolvedSpec.upstreamResponseFormat;

  const headers = buildUpstreamHeaders(
    {
      apiKey,
      authType: channel.authType,
      authHeaderName: channel.authHeaderName,
      extraHeaders: channel.extraHeaders,
      baseUrl: channel.baseUrl,
      providerPreset: channel.providerPreset,
      sourceType: channel.sourceType,
      protectionPolicy: channel.protectionPolicy,
    },
    'openai-images',
  );

  if (input.idempotencyKey) {
    headers['idempotency-key'] = input.idempotencyKey;
  }

  let body: string | Buffer;
  if (isEdit) {
    const mp = buildUpstreamImageEditMultipart({
      model: snapshot.upstreamModel,
      prompt: input.prompt,
      images: input.images ?? [],
      mask: input.mask ?? null,
      n: snapshot.resolvedSpec.n,
      size:
        snapshot.resolvedSpec.size && snapshot.resolvedSpec.size !== 'auto'
          ? snapshot.resolvedSpec.size
          : null,
      quality:
        snapshot.resolvedSpec.quality && snapshot.resolvedSpec.quality !== 'auto'
          ? snapshot.resolvedSpec.quality
          : null,
      background: input.background ?? null,
      outputFormat: input.outputFormat ?? null,
      responseFormat: responseFormatToSend,
    });
    body = mp.body;
    headers['content-type'] = mp.contentType;
  } else {
    const payload: Record<string, unknown> = {
      model: snapshot.upstreamModel,
      prompt: input.prompt,
      n: snapshot.resolvedSpec.n,
    };
    if (snapshot.resolvedSpec.size && snapshot.resolvedSpec.size !== 'auto') {
      payload.size = snapshot.resolvedSpec.size;
    }
    if (
      snapshot.resolvedSpec.quality &&
      snapshot.resolvedSpec.quality !== 'auto'
    ) {
      payload.quality = snapshot.resolvedSpec.quality;
    }
    if (responseFormatToSend) payload.response_format = responseFormatToSend;
    if (input.style) payload.style = input.style;
    if (input.background) payload.background = input.background;
    if (input.outputFormat) payload.output_format = input.outputFormat;
    body = JSON.stringify(payload);
    headers['content-type'] = 'application/json';
  }

  const timeoutMs = Math.max(30_000, input.timeoutMs ?? 45_000);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('sub2api_submit_timeout')), timeoutMs);
  timer.unref?.();
  const onParentAbort = () => ac.abort(input.signal?.reason ?? 'aborted');
  if (input.signal) {
    if (input.signal.aborted) {
      clearTimeout(timer);
      return { kind: 'uncertain', reason: 'caller_aborted' };
    }
    input.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const resp = await upstreamRequest(url, {
      method: 'POST',
      headers,
      body,
      signal: ac.signal,
      allowPrivateNetwork: shouldAllowPrivateNetworkForChannel(channel),
      redirectMode: 'manual',
      maxDecompressedBytes: 2 * 1024 * 1024,
    });
    const upstreamRequestId =
      resp.headers.get('x-request-id')?.trim() ||
      resp.headers.get('x-sub2api-request-id')?.trim() ||
      null;

    if (!resp.ok) {
      const errText = await readResponseTextLimited(resp, 16 * 1024).catch(() => '');
      const errInfo = sanitizeSub2ApiError(errText, resp.status);
      if (
        resp.status === 400 ||
        resp.status === 401 ||
        resp.status === 403 ||
        resp.status === 404 ||
        resp.status === 413 ||
        resp.status === 422 ||
        resp.status === 429
      ) {
        const isAsyncDisabled =
          resp.status === 404 ||
          /async.*disabled|storage.*not.*enabled|not.*supported/i.test(
            errInfo.message,
          );
        return {
          kind: 'rejected_no_charge',
          statusCode: resp.status,
          errorCode: isAsyncDisabled
            ? 'unsupported_delivery_mode'
            : errInfo.code,
          message: errInfo.message,
          retryable: resp.status === 429,
        };
      }
      return {
        kind: 'uncertain',
        reason: `sub2api_submit_http_${resp.status}: ${errInfo.message}`,
        upstreamRequestId,
      };
    }

    const text = await readResponseTextStrict(resp, 2 * 1024 * 1024);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const taskId =
      (typeof parsed.task_id === 'string' && parsed.task_id.trim()) ||
      (typeof parsed.id === 'string' && parsed.id.trim()) ||
      '';
    if (!taskId) {
      return {
        kind: 'uncertain',
        reason: 'sub2api_accepted_missing_task_id',
        upstreamRequestId,
      };
    }

    return {
      kind: 'accepted',
      upstreamTaskId: taskId,
      upstreamRequestId,
      pollAfterMs: extractRetryAfterMs(resp.headers, parsed),
    };
  } catch (err) {
    return {
      kind: 'uncertain',
      reason:
        err instanceof Error ? err.message : 'sub2api_async_submit_error',
    };
  } finally {
    clearTimeout(timer);
    if (input.signal) {
      input.signal.removeEventListener('abort', onParentAbort);
    }
  }
}

/**
 * Sub2API Native Async Image Tasks adapter — Poll (`GET /v1/images/tasks/{id}`).
 * MUST use the EXACT pinned upstream API key (`credentialRef`) on the original
 * `trustedInstance`. A `404` on poll returns `uncertain` so the task enters
 * `reconciling` rather than blindly re-submitting.
 */
export async function pollSub2ApiImagesAsync(
  input: Sub2ApiAsyncPollInput,
): Promise<MediaAdapterPollResult> {
  const { channel, apiKey, snapshot, upstreamTaskId } = input;
  const url = buildMediaUpstreamUrl(
    channel.baseUrl,
    'image_task_poll',
    upstreamTaskId,
  );
  const headers = buildUpstreamHeaders(
    {
      apiKey,
      authType: channel.authType,
      authHeaderName: channel.authHeaderName,
      extraHeaders: channel.extraHeaders,
      baseUrl: channel.baseUrl,
      providerPreset: channel.providerPreset,
      sourceType: channel.sourceType,
      protectionPolicy: channel.protectionPolicy,
    },
    'models',
  );

  const maxResponseBytes = Math.min(
    96 * 1024 * 1024,
    Math.max(snapshot.maxResponseBytes, 16 * 1024 * 1024),
  );
  const timeoutMs = Math.max(15_000, input.timeoutMs ?? 30_000);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('sub2api_poll_timeout')), timeoutMs);
  timer.unref?.();
  const onParentAbort = () => ac.abort(input.signal?.reason ?? 'aborted');
  if (input.signal) {
    if (input.signal.aborted) {
      clearTimeout(timer);
      return { kind: 'uncertain', reason: 'caller_aborted' };
    }
    input.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const resp = await upstreamRequest(url, {
      method: 'GET',
      headers,
      signal: ac.signal,
      allowPrivateNetwork: shouldAllowPrivateNetworkForChannel(channel),
      redirectMode: 'manual',
      maxDecompressedBytes: maxResponseBytes,
    });

    if (resp.status === 404) {
      return {
        kind: 'uncertain',
        reason: 'sub2api_poll_task_not_found_404',
      };
    }
    if (resp.status === 401 || resp.status === 403) {
      return {
        kind: 'uncertain',
        reason: `sub2api_poll_auth_error_${resp.status}`,
      };
    }
    if (!resp.ok) {
      // Transient 429 / 5xx on poll => keep polling with backoff
      const retryMs = extractRetryAfterMs(resp.headers);
      return {
        kind: 'processing',
        progressPct: null,
        pollAfterMs: retryMs,
      };
    }

    const text = await readResponseTextStrict(resp, maxResponseBytes);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const rawStatus = String(parsed.status ?? '')
      .trim()
      .toLowerCase();

    if (
      rawStatus === 'queued' ||
      rawStatus === 'pending' ||
      rawStatus === 'processing' ||
      rawStatus === 'running' ||
      rawStatus === 'in_progress'
    ) {
      const pct = Number(parsed.progress_pct ?? parsed.progress ?? NaN);
      return {
        kind: 'processing',
        progressPct:
          Number.isFinite(pct) && pct >= 0 && pct <= 100 ? Math.round(pct) : null,
        pollAfterMs: extractRetryAfterMs(resp.headers, parsed),
      };
    }

    if (rawStatus === 'completed' || rawStatus === 'succeeded') {
      const extracted = extractSub2ApiResultItems(
        parsed,
        snapshot.resolvedSpec.n,
      );
      if (extracted.items.length === 0) {
        return {
          kind: 'uncertain',
          reason: 'sub2api_completed_empty_result_data',
        };
      }
      return {
        kind: 'completed',
        items: extracted.items,
        usage: extracted.usage,
      };
    }

    if (rawStatus === 'failed' || rawStatus === 'error' || rawStatus === 'cancelled') {
      const errInfo = sanitizeSub2ApiError(text, 200);
      return {
        kind: 'failed',
        confirmedNoDelivery: true,
        errorCode: errInfo.code || 'upstream_task_failed',
        message: errInfo.message || 'Upstream async image task failed.',
      };
    }

    if (rawStatus === 'expired') {
      return {
        kind: 'uncertain',
        reason: 'sub2api_task_expired_on_upstream',
      };
    }

    return {
      kind: 'uncertain',
      reason: `sub2api_unknown_poll_status:${rawStatus || 'empty'}`,
    };
  } catch (err) {
    return {
      kind: 'uncertain',
      reason: err instanceof Error ? err.message : 'sub2api_poll_error',
    };
  } finally {
    clearTimeout(timer);
    if (input.signal) {
      input.signal.removeEventListener('abort', onParentAbort);
    }
  }
}

export async function cancelSub2ApiImagesAsync(
  input: Sub2ApiAsyncPollInput,
): Promise<MediaAdapterCancelResult> {
  const { channel, apiKey, upstreamTaskId } = input;
  const url = buildMediaUpstreamUrl(
    channel.baseUrl,
    'image_task_cancel',
    upstreamTaskId,
  );
  const headers = buildUpstreamHeaders(
    {
      apiKey,
      authType: channel.authType,
      authHeaderName: channel.authHeaderName,
      extraHeaders: channel.extraHeaders,
      baseUrl: channel.baseUrl,
      providerPreset: channel.providerPreset,
      sourceType: channel.sourceType,
      protectionPolicy: channel.protectionPolicy,
    },
    'openai-images',
  );

  try {
    const resp = await upstreamRequest(url, {
      method: 'POST',
      headers,
      body: '{}',
      signal: input.signal,
      allowPrivateNetwork: shouldAllowPrivateNetworkForChannel(channel),
      redirectMode: 'manual',
      maxDecompressedBytes: 64 * 1024,
    });
    if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
      return { kind: 'unsupported' };
    }
    if (resp.status === 409) {
      return { kind: 'already_completed' };
    }
    if (resp.ok) {
      return { kind: 'cancelled' };
    }
    return { kind: 'uncertain', reason: `cancel_http_${resp.status}` };
  } catch (err) {
    return {
      kind: 'uncertain',
      reason: err instanceof Error ? err.message : 'cancel_network_error',
    };
  }
}
