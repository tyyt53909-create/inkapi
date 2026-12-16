import type { ChannelRecord } from '../../../db/repositories.js';
import { shouldAllowPrivateNetworkForChannel } from '../../ssrf.js';
import { buildUpstreamHeaders } from '../../upstream.js';
import {
  UpstreamResponseTooLargeError,
  readResponseTextLimited,
  readResponseTextStrict,
  upstreamRequest,
} from '../../upstream-fetch.js';
import {
  DEFAULT_MAX_RESPONSE_BYTES_PER_UNIT,
  DEFAULT_MAX_TOTAL_RESPONSE_BYTES,
  type MediaOutputItemDescriptor,
  type MediaAdapterSubmitResult,
  type MediaObservedUsage,
  type MediaProfileSnapshot,
} from '../contracts.js';
import { buildUpstreamImageEditMultipart } from './multipart-images.js';
import { buildMediaUpstreamUrl } from './url-helpers.js';

export interface RelaySyncImageExecutionInput {
  channel: ChannelRecord;
  apiKey: string;
  snapshot: MediaProfileSnapshot;
  prompt: string;
  style?: string | null;
  background?: string | null;
  outputFormat?: string | null;
  images?: ReadonlyArray<{ buffer: Buffer; mimeType: string }>;
  mask?: { buffer: Buffer; mimeType: string } | null;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RelaySyncImageRawResult {
  submitResult: MediaAdapterSubmitResult;
  httpStatus: number | null;
  rawDataItems?: Array<Record<string, unknown>>;
  created?: number;
}

function sanitizeUpstreamErrorMessage(rawText: string, status: number): string {
  const trimmed = rawText.trim();
  if (!trimmed) return `Upstream returned HTTP ${status}.`;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const errObj = parsed.error as Record<string, unknown> | undefined;
    if (errObj && typeof errObj.message === 'string' && errObj.message.trim()) {
      return errObj.message.trim().slice(0, 300);
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim().slice(0, 300);
    }
  } catch {
    // ignore non-json error bodies
  }
  return `Upstream returned HTTP ${status}.`;
}

function extractRequestIdFromHeaders(headers: Headers): string | null {
  return (
    headers.get('x-request-id')?.trim() ||
    headers.get('x-oneapi-request-id')?.trim() ||
    headers.get('openai-request-id')?.trim() ||
    null
  );
}

function extractImageItemsAndUsage(
  parsed: Record<string, unknown>,
  requestedN: number,
): {
  items: MediaOutputItemDescriptor[];
  rawDataItems: Array<Record<string, unknown>>;
  usage: MediaObservedUsage;
  created: number;
} {
  const dataRaw = Array.isArray(parsed.data) ? parsed.data : [];
  const items: MediaOutputItemDescriptor[] = [];
  const rawDataItems: Array<Record<string, unknown>> = [];

  for (let i = 0; i < dataRaw.length; i += 1) {
    const entry = dataRaw[i];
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
    rawDataItems.push(rec);
  }

  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  if (parsed.usage && typeof parsed.usage === 'object' && !Array.isArray(parsed.usage)) {
    const u = parsed.usage as Record<string, unknown>;
    const rawIn = Number(u.input_tokens ?? u.prompt_tokens ?? NaN);
    const rawOut = Number(u.output_tokens ?? u.completion_tokens ?? NaN);
    if (Number.isFinite(rawIn) && rawIn >= 0) inputTokens = Math.trunc(rawIn);
    if (Number.isFinite(rawOut) && rawOut >= 0) outputTokens = Math.trunc(rawOut);
  }

  const created =
    typeof parsed.created === 'number' && Number.isFinite(parsed.created)
      ? Math.trunc(parsed.created)
      : Math.floor(Date.now() / 1000);

  return {
    items,
    rawDataItems,
    usage: {
      deliveredUnits: Math.min(requestedN, items.length),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    },
    created,
  };
}

function resolveSyncResponseByteCap(snapshot: MediaProfileSnapshot): number {
  const n = Math.max(1, Math.trunc(snapshot.resolvedSpec.n));
  const scaled = Math.max(
    snapshot.maxResponseBytes,
    n * DEFAULT_MAX_RESPONSE_BYTES_PER_UNIT,
  );
  // Allow up to 96 MiB for multi-image Base64 responses (avoids false 502 on 4x Base64)
  return Math.min(Math.max(DEFAULT_MAX_TOTAL_RESPONSE_BYTES, 96 * 1024 * 1024), scaled);
}

/**
 * Shared sync image adapter for BOTH New-API and Sub2API pools.
 * - `image_generate`: JSON POST to `{base}/v1/images/generations` (no duplicate `/v1`)
 * - `image_edit`: cleanly rebuilt multipart POST to `{base}/v1/images/edits` (stripped filenames)
 * - Honors `snapshot.resolvedSpec.upstreamResponseFormat` (`'url' | 'b64_json' | 'omit'`)
 * - Dynamically scales response byte limit by `n` so multi-image Base64 never hits hardcoded 20 MiB
 * - Strictly separates definite pre-charge 4xx rejection (`rejected_no_charge`) from
 *   ambiguous 5xx/timeout/parse failures (`uncertain` -> never blind failover).
 */
export async function executeRelayImagesSync(
  input: RelaySyncImageExecutionInput,
): Promise<RelaySyncImageRawResult> {
  const { channel, apiKey, snapshot } = input;
  const isEdit = snapshot.operation === 'image_edit';
  const url = buildMediaUpstreamUrl(
    channel.baseUrl,
    isEdit ? 'image_edit_sync' : 'image_generate_sync',
  );

  const responseFormatToSend =
    snapshot.resolvedSpec.upstreamResponseFormat === 'omit'
      ? null
      : snapshot.resolvedSpec.upstreamResponseFormat;

  const baseHeaders = buildUpstreamHeaders(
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
    baseHeaders['content-type'] = mp.contentType;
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
    if (responseFormatToSend) {
      payload.response_format = responseFormatToSend;
    }
    if (input.style) payload.style = input.style;
    if (input.background) payload.background = input.background;
    if (input.outputFormat) payload.output_format = input.outputFormat;
    body = JSON.stringify(payload);
    baseHeaders['content-type'] = 'application/json';
  }

  const maxResponseBytes = resolveSyncResponseByteCap(snapshot);
  const timeoutMs = Math.max(120_000, input.timeoutMs ?? 120_000);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('upstream_timeout')), timeoutMs);
  timer.unref?.();

  const onParentAbort = () => ac.abort(input.signal?.reason ?? 'aborted');
  if (input.signal) {
    if (input.signal.aborted) {
      clearTimeout(timer);
      return {
        httpStatus: null,
        submitResult: { kind: 'uncertain', reason: 'caller_aborted' },
      };
    }
    input.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const resp = await upstreamRequest(url, {
      method: 'POST',
      headers: baseHeaders,
      body,
      signal: ac.signal,
      allowPrivateNetwork: shouldAllowPrivateNetworkForChannel(channel),
      redirectMode: 'manual',
      maxDecompressedBytes: maxResponseBytes,
    });

    const upstreamRequestId = extractRequestIdFromHeaders(resp.headers);

    if (!resp.ok) {
      const errSnippet = await readResponseTextLimited(resp, 16 * 1024).catch(
        () => '',
      );
      const safeMsg = sanitizeUpstreamErrorMessage(errSnippet, resp.status);

      // Clear client/policy/auth rejections before inference => definite no-charge failure
      if (
        resp.status === 400 ||
        resp.status === 401 ||
        resp.status === 403 ||
        resp.status === 404 ||
        resp.status === 413 ||
        resp.status === 415 ||
        resp.status === 422 ||
        resp.status === 429
      ) {
        return {
          httpStatus: resp.status,
          submitResult: {
            kind: 'rejected_no_charge',
            statusCode: resp.status,
            errorCode:
              resp.status === 429
                ? 'upstream_rate_limited'
                : resp.status === 401 || resp.status === 403
                  ? 'upstream_auth_error'
                  : 'upstream_rejected',
            message: safeMsg,
            retryable: resp.status === 429,
          },
        };
      }

      // 5xx (502/503/504/500) after POST => outcome uncertain, NEVER blind retry!
      return {
        httpStatus: resp.status,
        submitResult: {
          kind: 'uncertain',
          reason: `upstream_http_${resp.status}: ${safeMsg}`,
          upstreamRequestId,
        },
      };
    }

    let rawText: string;
    try {
      rawText = await readResponseTextStrict(resp, maxResponseBytes);
    } catch (readErr) {
      if (readErr instanceof UpstreamResponseTooLargeError) {
        return {
          httpStatus: 502,
          submitResult: {
            kind: 'uncertain',
            reason: `upstream_response_too_large (exceeded ${maxResponseBytes} bytes)`,
            upstreamRequestId,
          },
        };
      }
      return {
        httpStatus: 502,
        submitResult: {
          kind: 'uncertain',
          reason:
            readErr instanceof Error
              ? `upstream_read_failed: ${readErr.message}`
              : 'upstream_read_failed',
          upstreamRequestId,
        },
      };
    }

    let parsed: Record<string, unknown>;
    try {
      const json = JSON.parse(rawText) as unknown;
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new Error('non-object JSON');
      }
      parsed = json as Record<string, unknown>;
    } catch {
      return {
        httpStatus: 502,
        submitResult: {
          kind: 'uncertain',
          reason: 'upstream_invalid_json',
          upstreamRequestId,
        },
      };
    }

    if (parsed.error) {
      return {
        httpStatus: 502,
        submitResult: {
          kind: 'uncertain',
          reason: sanitizeUpstreamErrorMessage(rawText, 502),
          upstreamRequestId,
        },
      };
    }

    const extracted = extractImageItemsAndUsage(parsed, snapshot.resolvedSpec.n);
    if (extracted.items.length === 0) {
      return {
        httpStatus: 502,
        submitResult: {
          kind: 'uncertain',
          reason: 'upstream_empty_image_data',
          upstreamRequestId,
        },
      };
    }

    return {
      httpStatus: 200,
      rawDataItems: extracted.rawDataItems,
      created: extracted.created,
      submitResult: {
        kind: 'completed',
        items: extracted.items,
        usage: extracted.usage,
        upstreamRequestId,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'upstream_network_error';
    return {
      httpStatus: null,
      submitResult: {
        kind: 'uncertain',
        reason: msg,
      },
    };
  } finally {
    clearTimeout(timer);
    if (input.signal) {
      input.signal.removeEventListener('abort', onParentAbort);
    }
  }
}
