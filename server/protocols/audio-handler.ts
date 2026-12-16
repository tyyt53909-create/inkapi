import crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { notifyChannelInflationPaused } from '../core/marketplace-alerts.js';
import { formatSafeHeaderModelValue } from '../core/model-aliases.js';
import { isFixedCostSource } from '../core/pricing.js';
import {
  authenticateAndPrepareProxyRequest,
  estimateMinInputCostCny,
  type PreparedProxyContext,
} from '../core/proxy/auth-budget.js';
import {
  describeErrorReason,
  formatProtocolError,
  isRetryableStatus,
  sanitizeClientErrorMessage,
  sleepWithAbort,
  summarizeErrorText,
  type ProxyDeps,
} from '../core/proxy/headers.js';
import { prepareRouteAndConsumeRpm } from '../core/proxy/routing-phase.js';
import { recordSubscriptionUsageAndPacing } from '../core/proxy/stream-finalize.js';
import {
  redactChannelErrorText,
  resolvePlatformNotifier,
} from '../core/proxy/upstream-error-redact.js';
import {
  filterResolvedEntriesForModel,
  resolveChannelUpstreamModel,
  selectUpstreamProtocol,
} from '../core/router.js';
import { parseRetryAfterMs } from '../core/runtime-state.js';
import { shouldAllowPrivateNetworkForChannel } from '../core/ssrf.js';
import { resolveTraceId } from '../core/trace.js';
import { countTextTokens } from '../core/token-counter.js';
import { buildUpstreamHeaders, buildUpstreamUrl } from '../core/upstream.js';
import {
  UpstreamResponseTooLargeError,
  readResponseTextLimited,
  readResponseTextStrict,
  upstreamRequest,
} from '../core/upstream-fetch.js';
import type { UsageAuditStatus } from '../core/usage-auditor.js';
import type {
  ApiKeyRecord,
  AttemptTraceItem,
  ChannelBillingSnapshot,
  ChannelRecord,
  RequestOutcome,
} from '../db/repositories.js';
import {
  MAX_ASR_INPUT_TOKENS,
  MAX_ASR_OUTPUT_TOKENS,
  MAX_AUDIO_RESPONSE_BYTES,
  MAX_AUDIO_UPLOAD_BYTES,
  MAX_SPEECH_BODY_BYTES,
  MAX_SPEECH_INPUT_CHARS,
  VALID_SPEECH_FORMATS,
  VALID_TRANSCRIPTION_FORMATS,
  buildMultipartAudioBody,
  createSilentWavBuffer,
  estimateAudioTokenBounds,
  isValidSynthesizedAudioPayload,
  preflightCheckApiKeyBeforeUpload,
  readLimitedBinaryBody,
  readResponseBytesLimited,
  resolveSafeAudioContentType,
  toZeroCopyUint8Array,
} from './audio-helpers.js';
import {
  extractUsageFromPayload,
  type NormalizedUsage,
} from './translator.js';

export {
  MAX_ASR_INPUT_TOKENS,
  MAX_ASR_OUTPUT_TOKENS,
  MAX_AUDIO_RESPONSE_BYTES,
  MAX_AUDIO_UPLOAD_BYTES,
  MAX_SPEECH_BODY_BYTES,
  MAX_SPEECH_INPUT_CHARS,
  buildMultipartAudioBody,
  createSilentWavBuffer,
  estimateAudioTokenBounds,
  isValidSynthesizedAudioPayload,
  preflightCheckApiKeyBeforeUpload,
  readLimitedBinaryBody,
  toZeroCopyUint8Array,
};

type AudioSuccessOutcome =
  | {
      ok: true;
      settledUsage: NormalizedUsage;
      platformOutputTokens: number;
      usageAuditStatus: UsageAuditStatus;
      responseBody: string | Uint8Array;
      responseHeaders: Record<string, string>;
    }
  | {
      ok: false;
      errorMessage: string;
    };

async function executeAudioAttemptLoop(params: {
  c: Context;
  clientProtocol: 'openai-audio-speech' | 'openai-audio-transcriptions';
  deps: ProxyDeps;
  ctx: PreparedProxyContext;
  timeoutFloorMs: number;
  buildRequest: (
    effectiveSpec: ChannelRecord,
    resolvedUpstreamModel: string,
  ) => { headers: Record<string, string>; body: string | Buffer };
  parseResponse: (args: {
    upstreamResp: Response;
    resolvedUpstreamModel: string;
    platformInputTokens: number;
  }) => Promise<AudioSuccessOutcome>;
}): Promise<Response> {
  const { c, clientProtocol, deps, ctx } = params;
  const {
    startTime,
    requestId,
    settings,
    requestModel,
    aliasedFromModel,
    requestUnits,
    fallbackInputTokens: platformInputTokens,
    eligibleEntries,
    exposeInternalChannelHeader,
    reserveCostCny,
    recordLog,
  } = ctx;

  try {
    const routed = prepareRouteAndConsumeRpm({ c, clientProtocol, deps, ctx });
    if (!routed.ok) return routed.response;

    const { plan } = routed.route;
    let maxAttempts = Math.min(
      settings.maxFailoverAttempts,
      plan.candidates.length,
    );
    let intraChannelKeyRetriesUsed = 0;
    const triedKeyIndicesByChannel = new Map<string, Set<number>>();
    const modelPool = filterResolvedEntriesForModel(
      eligibleEntries,
      requestModel,
      settings,
    );
    const hasFixedCostPool = modelPool.some(
      (e) =>
        isFixedCostSource(e.physicalChannel) &&
        selectUpstreamProtocol(e.physicalChannel, clientProtocol) !== null,
    );

    const attemptTrace: AttemptTraceItem[] = [];
    let attempts = 0;
    let lastErrorStatus = 502;
    let lastErrorSummary = `All upstream ${clientProtocol} attempts failed.`;
    let lastEntryChannel: ChannelRecord | null = null;
    let lastPhysicalChannel: ChannelRecord | null = null;
    let lastChannelSnapshot: ChannelBillingSnapshot | null = null;
    let lastUpstreamModel = '';
    const clientSignal = c.req.raw.signal;
    const slotUserKey =
      ctx.apiKeyRecord.ownerUserId ||
      ctx.apiKeyRecord.memberId ||
      ctx.apiKeyRecord.id;

    for (let idx = 0; idx < plan.candidates.length; idx += 1) {
      const candidate = plan.candidates[idx]!;
      if (attempts >= maxAttempts) break;
      const entryChannel = candidate.entryChannel;
      const physicalChannel = candidate.physicalChannel;
      const resolvedUpstreamModel =
        candidate.resolvedUpstreamModel ||
        resolveChannelUpstreamModel(physicalChannel, requestModel);

      if (clientSignal.aborted) {
        recordLog({
          channelId: lastEntryChannel?.id ?? entryChannel.id,
          servedChannelId: lastPhysicalChannel?.id ?? physicalChannel.id,
          underlyingMerchantId:
            lastPhysicalChannel?.ownerMerchantId ??
            physicalChannel.ownerMerchantId,
          upstreamProtocol: clientProtocol,
          upstreamModel: resolvedUpstreamModel,
          statusCode: 499,
          outcome: 'client_aborted',
          attempts,
          requestUnits: 0,
          errorSummary: 'Client aborted before upstream response',
          attemptTrace,
        });
        return new Response(null, { status: 499 });
      }

      if (physicalChannel.sourceType === 'subscription_relay') {
        const policy = physicalChannel.protectionPolicy;
        const pacing = deps.runtime.reservePacingWaitMs(
          physicalChannel.id,
          policy,
          policy.maxInlineWaitMs,
          Date.now(),
        );
        if (!pacing.allowed) continue;
        if (
          pacing.waitMs > 0 &&
          !(await sleepWithAbort(pacing.waitMs, clientSignal))
        ) {
          return new Response(null, { status: 499 });
        }
      }

      const effectiveMax =
        deps.runtime.getEffectiveMaxConcurrency(physicalChannel);
      if (
        !deps.runtime.tryAcquire(
          physicalChannel.id,
          effectiveMax,
          physicalChannel.rpmLimit,
          Date.now(),
        )
      ) {
        continue;
      }

      let gpuSlotToken: string | null = null;
      if (physicalChannel.maxActiveUsers) {
        const slotRes = deps.runtime.activeUserSlots.reserveUserSlot({
          channelId: physicalChannel.id,
          userKey: slotUserKey,
          maxActiveUsers: physicalChannel.maxActiveUsers,
          idleSec: physicalChannel.activeUserIdleSec,
          now: Date.now(),
        });
        if (!slotRes.allowed) {
          deps.runtime.release(physicalChannel.id);
          continue;
        }
        gpuSlotToken = slotRes.reservationToken;
      }
      let gpuSlotConfirmed = false;
      const confirmGpuSlot = () => {
        if (gpuSlotToken && !gpuSlotConfirmed) {
          gpuSlotConfirmed = true;
          deps.runtime.activeUserSlots.confirmUserSlot({
            channelId: physicalChannel.id,
            userKey: slotUserKey,
            reservationToken: gpuSlotToken,
            now: Date.now(),
          });
        }
      };
      const releaseGpuSlotReservation = () => {
        if (gpuSlotToken && !gpuSlotConfirmed) {
          const token = gpuSlotToken;
          gpuSlotToken = null;
          deps.runtime.activeUserSlots.releaseUserSlotReservation({
            channelId: physicalChannel.id,
            userKey: slotUserKey,
            reservationToken: token,
          });
        }
      };

      const attemptStart = Date.now();
      const channelSnapshot = deps.repo.snapshotChannelBillingChain(
        candidate.chainChannels,
      );
      const liabilityCny =
        reserveCostCny > 0
          ? reserveCostCny
          : Math.max(
              0.000001,
              estimateMinInputCostCny({
                now: startTime,
                inputTokens: platformInputTokens,
                requestUnits,
                requestModel,
                modelPricing: settings.modelPricing,
                priceMultiplier: 1,
                merchantMultiplier: candidate.compoundMultiplier,
              }),
            );
      const releaseMerchantInFlight = deps.runtime.acquireMerchantInFlight(
        candidate.chainChannels.map((ch) => ch.ownerMerchantId),
        liabilityCny,
      );
      const timeoutMs = Math.max(
        settings.firstByteTimeoutMs,
        params.timeoutFloorMs,
      );
      const upstreamController = new AbortController();
      const onClientAbort = () =>
        upstreamController.abort('Client disconnected');
      const timer = setTimeout(
        () =>
          upstreamController.abort(
            `Upstream ${clientProtocol} timeout (${timeoutMs}ms)`,
          ),
        timeoutMs,
      );

      let slotReleased = false;
      const releaseSlot = () => {
        if (!slotReleased) {
          slotReleased = true;
          deps.runtime.release(physicalChannel.id);
        }
        clearTimeout(timer);
        clientSignal.removeEventListener('abort', onClientAbort);
      };

      try {
        attempts += 1;
        lastEntryChannel = entryChannel;
        lastPhysicalChannel = physicalChannel;
        lastChannelSnapshot = channelSnapshot;
        lastUpstreamModel = resolvedUpstreamModel;

        let triedKeys = triedKeyIndicesByChannel.get(physicalChannel.id);
        if (!triedKeys) {
          triedKeys = new Set<number>();
          triedKeyIndicesByChannel.set(physicalChannel.id, triedKeys);
        }
        const selectedKey = deps.runtime.keyPool.selectApiKey(
          physicalChannel,
          Date.now(),
          triedKeys,
        );
        triedKeys.add(selectedKey.keyIndex);
        const effectiveSpec: ChannelRecord =
          selectedKey.poolSize > 0
            ? { ...physicalChannel, apiKey: selectedKey.apiKey }
            : physicalChannel;

        const url = buildUpstreamUrl(effectiveSpec, clientProtocol);
        const builtReq = params.buildRequest(
          effectiveSpec,
          resolvedUpstreamModel,
        );

        clientSignal.addEventListener('abort', onClientAbort, { once: true });
        const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
          deps.repo,
          physicalChannel,
          deps.config.allowPrivateUpstreamForMerchants,
        );
        const upstreamResp = await upstreamRequest(url, {
          method: 'POST',
          headers: builtReq.headers,
          body: builtReq.body,
          signal: upstreamController.signal,
          allowPrivateNetwork,
          redirectMode: 'manual',
          maxDecompressedBytes: deps.config.maxDecompressedResponseBytes,
        });

        if (!upstreamResp.ok) {
          const errText = redactChannelErrorText(
            await readResponseTextLimited(upstreamResp, 65_536).catch(() => ''),
            physicalChannel,
            { apiKey: effectiveSpec.apiKey, url },
          );
          const summary = summarizeErrorText(errText, upstreamResp.status);
          lastErrorStatus = upstreamResp.status;
          lastErrorSummary = summary;
          attemptTrace.push({
            attempt: attempts,
            channelId: physicalChannel.id,
            channelName: physicalChannel.name,
            upstreamProtocol: clientProtocol,
            upstreamModel: resolvedUpstreamModel,
            statusCode: upstreamResp.status,
            latencyMs: Date.now() - attemptStart,
            ok: false,
            error: summary,
          });

          const retryAfterMs = parseRetryAfterMs(
            upstreamResp.headers.get('retry-after'),
          );
          const isKeyFailure =
            upstreamResp.status === 429 ||
            upstreamResp.status === 401 ||
            upstreamResp.status === 402 ||
            upstreamResp.status === 403;
          if (isKeyFailure && selectedKey.poolSize > 1) {
            const keyFail = deps.runtime.keyPool.markKeyFailure(
              physicalChannel.id,
              selectedKey.keyIndex,
              selectedKey.poolSize,
              upstreamResp.status,
              retryAfterMs,
            );
            if (
              !keyFail.allKeysCooled &&
              triedKeys.size < selectedKey.poolSize &&
              intraChannelKeyRetriesUsed < 2
            ) {
              intraChannelKeyRetriesUsed += 1;
              maxAttempts += 1;
              idx -= 1;
              continue;
            }
          }
          if (isRetryableStatus(upstreamResp.status)) {
            deps.runtime.markFailure(physicalChannel.id, {
              statusCode: upstreamResp.status,
              error: summary,
              retryAfterMs,
            });
            continue;
          }

          recordLog({
            channelId: entryChannel.id,
            servedChannelId: physicalChannel.id,
            underlyingMerchantId: physicalChannel.ownerMerchantId,
            channelSnapshot,
            upstreamProtocol: clientProtocol,
            upstreamModel: resolvedUpstreamModel,
            statusCode: upstreamResp.status,
            outcome: 'error',
            attempts,
            requestUnits: 0,
            ttftMs: Date.now() - startTime,
            errorSummary: summary,
            attemptTrace,
          });
          return formatProtocolError(
            clientProtocol,
            upstreamResp.status,
            'api_error',
            sanitizeClientErrorMessage(
              upstreamResp.status,
              summary,
              exposeInternalChannelHeader,
            ),
            {
              'x-flash-studio-request-id': requestId,
              'x-flash-studio-source': physicalChannel.sourceType,
            },
          );
        }

        const parsedOutcome = await params.parseResponse({
          upstreamResp,
          resolvedUpstreamModel,
          platformInputTokens,
        });
        if (!parsedOutcome.ok) {
          const redactedRaw = redactChannelErrorText(
            parsedOutcome.errorMessage,
            physicalChannel,
            { apiKey: effectiveSpec.apiKey, url },
          );
          const safeErrorMsg = summarizeErrorText(redactedRaw, 502);
          attemptTrace.push({
            attempt: attempts,
            channelId: physicalChannel.id,
            channelName: physicalChannel.name,
            upstreamProtocol: clientProtocol,
            upstreamModel: resolvedUpstreamModel,
            statusCode: 502,
            latencyMs: Date.now() - attemptStart,
            ok: false,
            error: safeErrorMsg,
          });
          deps.runtime.markFailure(physicalChannel.id, {
            statusCode: 502,
            error: safeErrorMsg,
          });
          lastErrorStatus = 502;
          lastErrorSummary = safeErrorMsg;
          continue;
        }

        const attemptLatencyMs = Date.now() - attemptStart;
        const ttftMs =
          attempts > 1 ? attemptLatencyMs : Date.now() - startTime;
        attemptTrace.push({
          attempt: attempts,
          channelId: physicalChannel.id,
          channelName: physicalChannel.name,
          upstreamProtocol: clientProtocol,
          upstreamModel: resolvedUpstreamModel,
          statusCode: 200,
          latencyMs: attemptLatencyMs,
          ok: true,
          error: '',
        });

        deps.runtime.keyPool.markKeySuccess(
          physicalChannel.id,
          selectedKey.keyIndex,
        );
        deps.runtime.markSuccess(physicalChannel.id);
        deps.runtime.recordChannelLatency(physicalChannel.id, attemptLatencyMs);
        confirmGpuSlot();
        if (hasFixedCostPool && !isFixedCostSource(physicalChannel)) {
          resolvePlatformNotifier(deps.notifier, physicalChannel.id)?.notify({
            event: 'fallback_tier',
            title: `流量已切入按量兜底（Tier ${physicalChannel.tier}）`,
            message: `模型 ${requestModel} 已路由至兜底渠道「${physicalChannel.name}」`,
            dedupeKey: `fallback_tier:${physicalChannel.id}`,
            details: {
              requestModel,
              channelId: physicalChannel.id,
              channelName: physicalChannel.name,
              tier: physicalChannel.tier,
            },
          });
        }
        recordSubscriptionUsageAndPacing({
          deps,
          channel: physicalChannel,
          usage: parsedOutcome.settledUsage,
          requestUnits: 1,
          requestModel,
          upstreamModel: resolvedUpstreamModel,
          settings,
        });

        const outcome: RequestOutcome =
          attempts > 1 ? 'failover_success' : 'success';
        recordLog({
          channelId: entryChannel.id,
          servedChannelId: physicalChannel.id,
          underlyingMerchantId: physicalChannel.ownerMerchantId,
          channelSnapshot,
          upstreamProtocol: clientProtocol,
          upstreamModel: resolvedUpstreamModel,
          statusCode: 200,
          outcome,
          attempts,
          ttftMs,
          usage: parsedOutcome.settledUsage,
          requestUnits: 1,
          platformInputTokens,
          platformOutputTokens: parsedOutcome.platformOutputTokens,
          usageAuditStatus: parsedOutcome.usageAuditStatus,
          attemptTrace,
        });

        if (parsedOutcome.usageAuditStatus === 'inflation_flagged') {
          const strike = deps.repo.recordTokenInflationStrike({
            channelId: physicalChannel.id,
            merchantId: physicalChannel.ownerMerchantId,
            requestId,
          });
          if (strike.struck) {
            notifyChannelInflationPaused(
              resolvePlatformNotifier(deps.notifier, physicalChannel.id),
              {
              channelId: physicalChannel.id,
              channelName: physicalChannel.name,
              merchantId: physicalChannel.ownerMerchantId,
              strikeCount: strike.hourlyCount,
            });
          }
        }

        return new Response(parsedOutcome.responseBody, {
          status: 200,
          headers: {
            ...parsedOutcome.responseHeaders,
            'x-content-type-options': 'nosniff',
            'x-flash-studio-request-id': requestId,
            'x-flash-studio-source': physicalChannel.sourceType,
            ...(aliasedFromModel
              ? {
                  'x-flash-studio-resolved-model':
                    formatSafeHeaderModelValue(requestModel),
                }
              : {}),
            ...(candidate.isResale ? { 'x-flash-studio-resale': 'true' } : {}),
            ...(exposeInternalChannelHeader
              ? {
                  'x-flash-studio-channel': encodeURIComponent(
                    entryChannel.name,
                  ),
                }
              : {}),
            'x-flash-studio-attempts': String(attempts),
          },
        });
      } catch (err) {
        if (err instanceof UpstreamResponseTooLargeError) {
          recordLog({
            channelId: entryChannel.id,
            servedChannelId: physicalChannel.id,
            underlyingMerchantId: physicalChannel.ownerMerchantId,
            channelSnapshot,
            upstreamProtocol: clientProtocol,
            upstreamModel: resolvedUpstreamModel,
            statusCode: 502,
            outcome: 'error',
            attempts,
            requestUnits: 0,
            ttftMs: Date.now() - startTime,
            errorSummary: err.message,
            attemptTrace,
          });
          return formatProtocolError(
            clientProtocol,
            502,
            'response_too_large',
            err.message,
          );
        }
        if (clientSignal.aborted) {
          recordLog({
            channelId: entryChannel.id,
            servedChannelId: physicalChannel.id,
            underlyingMerchantId: physicalChannel.ownerMerchantId,
            channelSnapshot,
            upstreamProtocol: clientProtocol,
            upstreamModel: resolvedUpstreamModel,
            statusCode: 499,
            outcome: 'client_aborted',
            attempts,
            requestUnits: 0,
            errorSummary: 'Client aborted request',
            attemptTrace,
          });
          return new Response(null, { status: 499 });
        }
        const msg = redactChannelErrorText(
          describeErrorReason(
            err,
            upstreamController.signal.reason,
            `Upstream ${clientProtocol} network error`,
          ),
          physicalChannel,
        );
        const statusCode = /timeout/i.test(msg) ? 504 : 502;
        lastErrorStatus = statusCode;
        lastErrorSummary = msg;
        attemptTrace.push({
          attempt: attempts,
          channelId: physicalChannel.id,
          channelName: physicalChannel.name,
          upstreamProtocol: clientProtocol,
          upstreamModel: resolvedUpstreamModel,
          statusCode,
          latencyMs: Date.now() - attemptStart,
          ok: false,
          error: msg,
        });
        deps.runtime.markFailure(physicalChannel.id, {
          statusCode,
          error: msg,
        });
      } finally {
        releaseGpuSlotReservation();
        releaseSlot();
        releaseMerchantInFlight();
      }
    }

    const finalStatus = attempts === 0 ? 429 : lastErrorStatus;
    const finalSummary =
      attempts === 0
        ? lastErrorSummary ||
          'All eligible audio channels are at capacity or rate-limited.'
        : lastErrorSummary;
    recordLog({
      channelId: lastEntryChannel?.id ?? null,
      servedChannelId: lastPhysicalChannel?.id ?? null,
      underlyingMerchantId: lastPhysicalChannel?.ownerMerchantId ?? null,
      channelSnapshot: lastChannelSnapshot,
      upstreamProtocol: clientProtocol,
      upstreamModel: lastUpstreamModel,
      statusCode: finalStatus,
      outcome: 'error',
      attempts,
      requestUnits: 0,
      errorSummary: finalSummary,
      attemptTrace,
    });
    const clientSummary =
      attempts === 0
        ? finalSummary
        : sanitizeClientErrorMessage(
            finalStatus,
            finalSummary,
            exposeInternalChannelHeader,
          );
    return formatProtocolError(
      clientProtocol,
      finalStatus,
      attempts === 0 ? 'rate_limit_error' : 'api_error',
      clientSummary,
      { 'x-flash-studio-request-id': requestId },
    );
  } finally {
    ctx.releaseKeySlot();
    ctx.releasePendingReservation();
  }
}

function validateSpeechBody(
  body: Record<string, unknown>,
):
  | { ok: true; inputTokensOverride: number; requestUnitsOverride: number }
  | { ok: false; message: string } {
  if (
    body.model !== undefined &&
    (typeof body.model !== 'string' || !body.model.trim())
  ) {
    return { ok: false, message: '"model" must be a non-empty string.' };
  }
  if (typeof body.input !== 'string' || !body.input.trim()) {
    return { ok: false, message: '"input" must be a non-empty string.' };
  }
  const charCount = Array.from(body.input).length;
  if (charCount > MAX_SPEECH_INPUT_CHARS) {
    return {
      ok: false,
      message: `"input" length (${charCount} chars) exceeds maximum (${MAX_SPEECH_INPUT_CHARS} chars).`,
    };
  }
  if (
    body.voice !== undefined &&
    (typeof body.voice !== 'string' ||
      !body.voice.trim() ||
      body.voice.length > 64)
  ) {
    return {
      ok: false,
      message: '"voice" must be a non-empty string up to 64 chars.',
    };
  }
  if (
    body.response_format !== undefined &&
    (typeof body.response_format !== 'string' ||
      !VALID_SPEECH_FORMATS.has(body.response_format.trim().toLowerCase()))
  ) {
    return {
      ok: false,
      message:
        '"response_format" must be one of mp3, opus, aac, flac, wav, or pcm.',
    };
  }
  if (body.speed !== undefined) {
    const sp = Number(body.speed);
    if (!Number.isFinite(sp) || sp < 0.25 || sp > 4.0) {
      return {
        ok: false,
        message: '"speed" must be a number between 0.25 and 4.0.',
      };
    }
  }
  return {
    ok: true,
    inputTokensOverride: Math.max(1, charCount),
    requestUnitsOverride: 1,
  };
}

export async function handleAudioSpeechRequest(
  c: Context,
  deps: ProxyDeps,
  verifiedApiKey?: ApiKeyRecord,
): Promise<Response> {
  const prep = await authenticateAndPrepareProxyRequest(
    c,
    'openai-audio-speech',
    deps,
    verifiedApiKey,
    {
      maxBodyBytesOverride: MAX_SPEECH_BODY_BYTES,
      validateBody: (b) => validateSpeechBody(b),
    },
  );
  if (!prep.ok) return prep.response;

  const { body } = prep.ctx;
  const requestedFormat =
    typeof body.response_format === 'string' && body.response_format.trim()
      ? body.response_format.trim().toLowerCase()
      : 'mp3';
  const voice =
    typeof body.voice === 'string' && body.voice.trim()
      ? body.voice.trim()
      : 'alloy';

  return executeAudioAttemptLoop({
    c,
    clientProtocol: 'openai-audio-speech',
    deps,
    ctx: prep.ctx,
    timeoutFloorMs: 90_000,
    buildRequest: (effectiveSpec, resolvedUpstreamModel) => {
      const headers = buildUpstreamHeaders(
        effectiveSpec,
        'openai-audio-speech',
        { 'user-agent': c.req.header('user-agent') },
      );
      headers.accept = 'audio/*, application/octet-stream, application/json';
      const payload: Record<string, unknown> = {
        model: resolvedUpstreamModel,
        input: body.input,
        voice,
        response_format: requestedFormat,
        ...(body.speed !== undefined ? { speed: Number(body.speed) } : {}),
        ...(typeof body.instructions === 'string' && body.instructions.trim()
          ? { instructions: body.instructions.slice(0, 4096) }
          : {}),
      };
      return { headers, body: JSON.stringify(payload) };
    },
    parseResponse: async ({ upstreamResp, platformInputTokens }) => {
      const rawCt = upstreamResp.headers.get('content-type');
      const audioBytes = await readResponseBytesLimited(
        upstreamResp,
        MAX_AUDIO_RESPONSE_BYTES,
      );
      if (
        !isValidSynthesizedAudioPayload(rawCt, audioBytes, requestedFormat)
      ) {
        const previewText = audioBytes
          .subarray(0, 4096)
          .toString('utf8')
          .trim();
        return {
          ok: false,
          errorMessage:
            previewText || 'Upstream returned empty or non-audio payload',
        };
      }
      const safeMedia = resolveSafeAudioContentType(rawCt, requestedFormat);
      return {
        ok: true,
        settledUsage: {
          inputTokens: platformInputTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        platformOutputTokens: 0,
        usageAuditStatus: 'verified_ok',
        responseBody: toZeroCopyUint8Array(audioBytes),
        responseHeaders: {
          'content-type': safeMedia.mime,
          'content-length': String(audioBytes.byteLength),
          'content-disposition': `inline; filename="speech.${safeMedia.ext}"`,
        },
      };
    },
  });
}

async function prepareSyntheticJsonProxyContext(params: {
  c: Context;
  clientProtocol: 'openai-audio-transcriptions';
  deps: ProxyDeps;
  verifiedApiKey?: ApiKeyRecord;
  rawModel: string;
  inputTokensOverride: number;
  reserveInputTokensOverride: number;
  reserveOutputTokensOverride: number;
}): Promise<Awaited<ReturnType<typeof authenticateAndPrepareProxyRequest>>> {
  const synthHeaders = new Headers(params.c.req.raw.headers);
  synthHeaders.set('content-type', 'application/json');
  synthHeaders.delete('content-length');
  const synthReq = new Request(params.c.req.url, {
    method: 'POST',
    headers: synthHeaders,
    body: JSON.stringify({ model: params.rawModel }),
    signal: params.c.req.raw.signal,
  });

  let captured: Awaited<
    ReturnType<typeof authenticateAndPrepareProxyRequest>
  > | null = null;
  const bridgeApp = new Hono();
  bridgeApp.all('*', async (bridgeCtx) => {
    captured = await authenticateAndPrepareProxyRequest(
      bridgeCtx,
      params.clientProtocol,
      params.deps,
      params.verifiedApiKey,
      {
        reserveInputTokensOverride: params.reserveInputTokensOverride,
        reserveOutputTokensOverride: params.reserveOutputTokensOverride,
        validateBody: () => ({
          ok: true,
          inputTokensOverride: params.inputTokensOverride,
          requestUnitsOverride: 1,
        }),
      },
    );
    return new Response(null, { status: 204 });
  });
  await bridgeApp.fetch(synthReq, params.c.env);
  if (!captured) {
    return {
      ok: false,
      traceId: resolveTraceId(params.c.req.raw.headers),
      response: formatProtocolError(
        params.clientProtocol,
        500,
        'internal_error',
        'Failed to initialize transcription context.',
      ),
    };
  }
  return captured;
}

export async function executeParsedAudioTranscription(params: {
  c: Context;
  deps: ProxyDeps;
  verifiedApiKey: ApiKeyRecord;
  fileBuffer: Buffer;
  fileName: string;
  fileMimeType: string;
  rawModel: string;
  language?: string;
  prompt?: string;
  responseFormat: string;
  temperature?: number;
}): Promise<Response> {
  const {
    c,
    deps,
    verifiedApiKey,
    fileBuffer,
    fileName,
    fileMimeType,
    rawModel,
    language,
    prompt,
    responseFormat,
    temperature,
  } = params;
  const promptTokensPart = prompt ? countTextTokens(prompt, rawModel) : 0;
  const {
    estimatedAudioInputTokens,
    maxPlausibleInputTokens,
    reservedOutputTokens,
  } = estimateAudioTokenBounds(fileBuffer, promptTokensPart);

  const prep = await prepareSyntheticJsonProxyContext({
    c,
    clientProtocol: 'openai-audio-transcriptions',
    deps,
    verifiedApiKey,
    rawModel,
    inputTokensOverride: estimatedAudioInputTokens,
    reserveInputTokensOverride: maxPlausibleInputTokens,
    reserveOutputTokensOverride: reservedOutputTokens,
  });
  if (!prep.ok) return prep.response;

  const hardCapOut = prep.ctx.hasAnyCostHardLimit
    ? reservedOutputTokens
    : MAX_ASR_OUTPUT_TOKENS;

  return executeAudioAttemptLoop({
    c,
    clientProtocol: 'openai-audio-transcriptions',
    deps,
    ctx: prep.ctx,
    timeoutFloorMs: 120_000,
    buildRequest: (effectiveSpec, resolvedUpstreamModel) => {
      const headers = buildUpstreamHeaders(
        effectiveSpec,
        'openai-audio-transcriptions',
        { 'user-agent': c.req.header('user-agent') },
      );
      const multipart = buildMultipartAudioBody({
        fileBuffer,
        fileName,
        fileMimeType,
        model: resolvedUpstreamModel,
        language,
        prompt,
        responseFormat,
        temperature,
      });
      headers['content-type'] = multipart.contentType;
      headers.accept =
        responseFormat === 'json' || responseFormat === 'verbose_json'
          ? 'application/json'
          : 'text/plain, application/json';
      return { headers, body: multipart.body };
    },
    parseResponse: async ({
      upstreamResp,
      resolvedUpstreamModel,
      platformInputTokens,
    }) => {
      const rawRespText = await readResponseTextStrict(
        upstreamResp,
        Math.min(deps.config.maxUpstreamResponseBytes, 8 * 1024 * 1024),
      );
      const isPlainTextMode =
        responseFormat === 'text' ||
        responseFormat === 'srt' ||
        responseFormat === 'vtt';

      let settledInputTokens = platformInputTokens;
      let settledOutputTokens = 0;
      let usageAuditStatus: UsageAuditStatus = 'verified_ok';

      if (isPlainTextMode) {
        const trimmed = rawRespText.trim();
        if (trimmed.startsWith('{')) {
          try {
            const maybeErr = JSON.parse(trimmed) as Record<string, unknown>;
            if (maybeErr.error) {
              return {
                ok: false,
                errorMessage: trimmed,
              };
            }
          } catch {
            // Non-JSON text body is expected
          }
        }
        settledOutputTokens = rawRespText.trim()
          ? Math.min(
              hardCapOut,
              Math.max(1, countTextTokens(rawRespText, resolvedUpstreamModel)),
            )
          : 0;
        return {
          ok: true,
          settledUsage: {
            inputTokens: settledInputTokens,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: settledOutputTokens,
            reasoningTokens: 0,
          },
          platformOutputTokens: settledOutputTokens,
          usageAuditStatus,
          responseBody: rawRespText,
          responseHeaders: { 'content-type': 'text/plain; charset=utf-8' },
        };
      }

      let parsedJson: Record<string, unknown>;
      try {
        parsedJson = JSON.parse(rawRespText) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          errorMessage: 'Upstream transcription returned invalid JSON',
        };
      }
      if (Boolean(parsedJson.error) || typeof parsedJson.text !== 'string') {
        return {
          ok: false,
          errorMessage:
            rawRespText || 'Missing "text" field in transcription response',
        };
      }

      const platformMeasuredOut = parsedJson.text.trim()
        ? Math.min(
            hardCapOut,
            Math.max(1, countTextTokens(parsedJson.text, resolvedUpstreamModel)),
          )
        : 0;
      const maxAllowedOut = Math.min(
        hardCapOut,
        Math.max(256, platformMeasuredOut * 2),
      );

      const extracted = extractUsageFromPayload(
        'openai-audio-transcriptions',
        parsedJson,
      );
      if (extracted && extracted.inputTokens > 0) {
        const rawIn = Math.round(extracted.inputTokens);
        if (rawIn > maxPlausibleInputTokens * 2) {
          usageAuditStatus = 'inflation_flagged';
          settledInputTokens = platformInputTokens;
        } else if (rawIn > maxPlausibleInputTokens) {
          usageAuditStatus = 'clamped_drift';
          settledInputTokens = maxPlausibleInputTokens;
        } else {
          settledInputTokens = rawIn;
        }
      } else if (
        typeof parsedJson.duration === 'number' &&
        Number.isFinite(parsedJson.duration) &&
        parsedJson.duration > 0
      ) {
        const durTokens =
          Math.max(1, Math.ceil(parsedJson.duration * 25)) + promptTokensPart;
        settledInputTokens = Math.min(maxPlausibleInputTokens, durTokens);
      }

      if (extracted && extracted.outputTokens > 0) {
        const rawOut = Math.round(extracted.outputTokens);
        if (rawOut > maxAllowedOut * 2) {
          usageAuditStatus = 'inflation_flagged';
          settledOutputTokens = platformMeasuredOut;
        } else {
          settledOutputTokens = Math.min(maxAllowedOut, rawOut);
        }
      } else {
        settledOutputTokens = platformMeasuredOut;
      }

      const sanitizedJson: Record<string, unknown> = { ...parsedJson };
      if ('model' in sanitizedJson) {
        sanitizedJson.model = prep.ctx.requestModel;
      }
      delete sanitizedJson.x_groq;

      return {
        ok: true,
        settledUsage: {
          inputTokens: settledInputTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: settledOutputTokens,
          reasoningTokens: 0,
        },
        platformOutputTokens: platformMeasuredOut,
        usageAuditStatus,
        responseBody: JSON.stringify(sanitizedJson),
        responseHeaders: { 'content-type': 'application/json; charset=utf-8' },
      };
    },
  });
}

export async function handleAudioTranscriptionsRequest(
  c: Context,
  deps: ProxyDeps,
  verifiedApiKey?: ApiKeyRecord,
): Promise<Response> {
  const preflight = preflightCheckApiKeyBeforeUpload(c, deps, verifiedApiKey);
  if (!preflight.ok) return preflight.response;

  const reqContentType = c.req.header('content-type') || '';
  if (!reqContentType.toLowerCase().includes('multipart/form-data')) {
    return formatProtocolError(
      'openai-audio-transcriptions',
      400,
      'invalid_request_error',
      'Audio transcriptions endpoint requires Content-Type: multipart/form-data.',
    );
  }

  const rawRead = await readLimitedBinaryBody(
    c.req.raw,
    MAX_AUDIO_UPLOAD_BYTES + 512 * 1024,
  );
  if (!rawRead.ok) {
    return formatProtocolError(
      'openai-audio-transcriptions',
      413,
      'invalid_request_error',
      `Audio upload exceeds maximum allowed size (${Math.round(MAX_AUDIO_UPLOAD_BYTES / 1024 / 1024)} MB).`,
    );
  }

  let formData: FormData;
  try {
    const parserReq = new Request('http://127.0.0.1/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'content-type': reqContentType },
      body: toZeroCopyUint8Array(rawRead.buffer),
    });
    formData = await parserReq.formData();
  } catch {
    return formatProtocolError(
      'openai-audio-transcriptions',
      400,
      'invalid_request_error',
      'Malformed multipart/form-data payload.',
    );
  }

  const rawFile = formData.get('file');
  if (!rawFile || typeof rawFile === 'string' || !(rawFile instanceof Blob)) {
    return formatProtocolError(
      'openai-audio-transcriptions',
      400,
      'invalid_request_error',
      'Missing required audio "file" field in multipart form.',
    );
  }
  if (rawFile.size <= 0) {
    return formatProtocolError(
      'openai-audio-transcriptions',
      400,
      'invalid_request_error',
      'Uploaded audio "file" must not be empty.',
    );
  }
  if (rawFile.size > MAX_AUDIO_UPLOAD_BYTES) {
    return formatProtocolError(
      'openai-audio-transcriptions',
      413,
      'invalid_request_error',
      'Uploaded audio file exceeds 25 MB limit.',
    );
  }

  const rawModelEntry = formData.get('model');
  const rawModel =
    typeof rawModelEntry === 'string' ? rawModelEntry.trim() : '';
  if (!rawModel || rawModel.length > 160) {
    return formatProtocolError(
      'openai-audio-transcriptions',
      400,
      'invalid_request_error',
      '"model" field is required and must be up to 160 characters.',
    );
  }

  const rawLanguage = formData.get('language');
  const language =
    typeof rawLanguage === 'string' && rawLanguage.trim()
      ? rawLanguage.trim().slice(0, 32)
      : undefined;
  const rawPrompt = formData.get('prompt');
  const prompt =
    typeof rawPrompt === 'string' && rawPrompt.trim()
      ? rawPrompt.trim()
      : undefined;
  if (prompt && prompt.length > 16_000) {
    return formatProtocolError(
      'openai-audio-transcriptions',
      400,
      'invalid_request_error',
      '"prompt" exceeds maximum length (16000 chars).',
    );
  }

  const rawFormatEntry = formData.get('response_format');
  const responseFormat =
    typeof rawFormatEntry === 'string' && rawFormatEntry.trim()
      ? rawFormatEntry.trim().toLowerCase()
      : 'json';
  if (!VALID_TRANSCRIPTION_FORMATS.has(responseFormat)) {
    return formatProtocolError(
      'openai-audio-transcriptions',
      400,
      'invalid_request_error',
      '"response_format" must be one of json, text, srt, verbose_json, or vtt.',
    );
  }

  const rawTempEntry = formData.get('temperature');
  let temperature: number | undefined;
  if (typeof rawTempEntry === 'string' && rawTempEntry.trim() !== '') {
    const t = Number(rawTempEntry);
    if (!Number.isFinite(t) || t < 0 || t > 1) {
      return formatProtocolError(
        'openai-audio-transcriptions',
        400,
        'invalid_request_error',
        '"temperature" must be a number between 0 and 1.',
      );
    }
    temperature = t;
  }

  const fileBuffer = Buffer.from(await rawFile.arrayBuffer());
  const fileName =
    typeof (rawFile as File).name === 'string' && (rawFile as File).name.trim()
      ? (rawFile as File).name.trim()
      : 'audio.wav';
  const fileMimeType = rawFile.type || 'audio/wav';

  return executeParsedAudioTranscription({
    c,
    deps,
    verifiedApiKey: preflight.apiKey,
    fileBuffer,
    fileName,
    fileMimeType,
    rawModel,
    language,
    prompt,
    responseFormat,
    temperature,
  });
}
