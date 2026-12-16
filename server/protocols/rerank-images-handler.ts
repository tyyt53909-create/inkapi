import type { Context } from 'hono';
import { notifyChannelInflationPaused } from '../core/marketplace-alerts.js';
import {
  MAX_IMAGE_OUTPUT_TOKENS_PER_UNIT,
  isFixedCostSource,
} from '../core/pricing.js';
import { formatSafeHeaderModelValue } from '../core/model-aliases.js';
import {
  authenticateAndPrepareProxyRequest,
  estimateMinInputCostCny,
} from '../core/proxy/auth-budget.js';
import {
  extractUpstreamErrorDetails,
  redactSensitiveUpstreamErrorText,
  resolveFlashErrorGuide,
  sanitizeUpstreamErrorType,
} from '../core/proxy/error-guide.js';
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
import { countTextTokens } from '../core/token-counter.js';
import { buildUpstreamHeaders, buildUpstreamUrl } from '../core/upstream.js';
import {
  UpstreamResponseTooLargeError,
  readResponseTextLimited,
  readResponseTextStrict,
  upstreamRequest,
} from '../core/upstream-fetch.js';
import {
  auditAndReconcileUsage,
  type UsageAuditStatus,
} from '../core/usage-auditor.js';
import type {
  ApiKeyRecord,
  AttemptTraceItem,
  ChannelBillingSnapshot,
  ChannelRecord,
  RequestOutcome,
} from '../db/repositories.js';
import {
  emptyUsage,
  extractUsageFromPayload,
  type NormalizedUsage,
} from './translator.js';

const MAX_RERANK_DOCS = 1000;
const MAX_RERANK_TEXT_LEN = 100_000;
const MAX_IMAGE_PROMPT_LEN = 32_000;
const MAX_IMAGE_BATCH_N = 10;

function validateRerankBody(
  body: Record<string, unknown>,
  requestModel: string,
):
  | { ok: true; inputTokensOverride: number; requestUnitsOverride: number }
  | { ok: false; message: string } {
  if (
    body.model !== undefined &&
    (typeof body.model !== 'string' || !body.model.trim())
  ) {
    return { ok: false, message: '"model" must be a non-empty string.' };
  }
  if (typeof body.query !== 'string' || !body.query.trim()) {
    return { ok: false, message: '"query" must be a non-empty string.' };
  }
  if (body.query.length > MAX_RERANK_TEXT_LEN) {
    return {
      ok: false,
      message: `"query" exceeds maximum length (${MAX_RERANK_TEXT_LEN} chars).`,
    };
  }
  if (!Array.isArray(body.documents) || body.documents.length === 0) {
    return { ok: false, message: '"documents" must be a non-empty array.' };
  }
  if (body.documents.length > MAX_RERANK_DOCS) {
    return {
      ok: false,
      message: `"documents" count (${body.documents.length}) exceeds maximum (${MAX_RERANK_DOCS}).`,
    };
  }
  if (
    body.top_n !== undefined &&
    (typeof body.top_n !== 'number' ||
      !Number.isInteger(body.top_n) ||
      body.top_n <= 0)
  ) {
    return { ok: false, message: '"top_n" must be a positive integer.' };
  }
  if (
    body.return_documents !== undefined &&
    typeof body.return_documents !== 'boolean'
  ) {
    return { ok: false, message: '"return_documents" must be a boolean.' };
  }
  if (
    body.max_chunks_per_doc !== undefined &&
    (typeof body.max_chunks_per_doc !== 'number' ||
      !Number.isInteger(body.max_chunks_per_doc) ||
      body.max_chunks_per_doc <= 0)
  ) {
    return {
      ok: false,
      message: '"max_chunks_per_doc" must be a positive integer.',
    };
  }

  let totalTokens = Math.max(1, countTextTokens(body.query, requestModel));
  for (const doc of body.documents) {
    let text = '';
    if (typeof doc === 'string') {
      text = doc;
    } else if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
      const candidate = (doc as Record<string, unknown>).text;
      if (typeof candidate === 'string') {
        text = candidate;
      }
    }
    if (!text) {
      return {
        ok: false,
        message:
          'Every element in "documents" must be a non-empty string or an object with a non-empty "text" string.',
      };
    }
    if (text.length > MAX_RERANK_TEXT_LEN) {
      return {
        ok: false,
        message: `Document text exceeds maximum length (${MAX_RERANK_TEXT_LEN} chars).`,
      };
    }
    totalTokens += Math.max(1, countTextTokens(text, requestModel));
  }

  return {
    ok: true,
    inputTokensOverride: Math.max(1, totalTokens),
    requestUnitsOverride: 1,
  };
}

function validateImagesBody(
  body: Record<string, unknown>,
  requestModel: string,
):
  | { ok: true; inputTokensOverride: number; requestUnitsOverride: number }
  | { ok: false; message: string } {
  if (
    body.model !== undefined &&
    (typeof body.model !== 'string' || !body.model.trim())
  ) {
    return { ok: false, message: '"model" must be a non-empty string.' };
  }
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    return { ok: false, message: '"prompt" must be a non-empty string.' };
  }
  if (body.prompt.length > MAX_IMAGE_PROMPT_LEN) {
    return {
      ok: false,
      message: `"prompt" exceeds maximum length (${MAX_IMAGE_PROMPT_LEN} chars).`,
    };
  }

  let n = 1;
  if (body.n !== undefined && body.n !== null) {
    if (
      typeof body.n !== 'number' ||
      !Number.isInteger(body.n) ||
      body.n < 1 ||
      body.n > MAX_IMAGE_BATCH_N
    ) {
      return {
        ok: false,
        message: `"n" must be an integer between 1 and ${MAX_IMAGE_BATCH_N}.`,
      };
    }
    n = body.n;
  }

  if (
    body.response_format !== undefined &&
    body.response_format !== null &&
    body.response_format !== 'url' &&
    body.response_format !== 'b64_json'
  ) {
    return {
      ok: false,
      message: '"response_format" must be "url" or "b64_json".',
    };
  }

  for (const field of [
    'size',
    'quality',
    'style',
    'background',
    'output_format',
    'moderation',
    'user',
  ] as const) {
    const val = body[field];
    if (val !== undefined && val !== null) {
      if (typeof val !== 'string' || val.length > 120) {
        return {
          ok: false,
          message: `"${field}" must be a string up to 120 characters.`,
        };
      }
    }
  }

  return {
    ok: true,
    inputTokensOverride: Math.max(1, countTextTokens(body.prompt, requestModel)),
    requestUnitsOverride: n,
  };
}

async function executeJsonProtocolRequest(params: {
  c: Context;
  clientProtocol: 'openai-rerank' | 'openai-images';
  deps: ProxyDeps;
  verifiedApiKey?: ApiKeyRecord;
  validateBody: typeof validateRerankBody;
  maxResponseBytes: number;
  buildPayload: (
    body: Record<string, unknown>,
    resolvedUpstreamModel: string,
  ) => Record<string, unknown>;
  validateAndFormatSuccess: (opts: {
    parsedJson: Record<string, unknown>;
    requestId: string;
    requestModel: string;
    resolvedUpstreamModel: string;
    platformInputTokens: number;
    requestedUnits: number;
    physicalChannel: ChannelRecord;
    deps: ProxyDeps;
  }) =>
    | {
        ok: true;
        settledUsage: NormalizedUsage;
        settledUnits: number;
        usageAuditStatus: UsageAuditStatus;
        responsePayload: Record<string, unknown>;
      }
    | { ok: false; errorMessage: string };
}): Promise<Response> {
  const { c, clientProtocol, deps, verifiedApiKey } = params;
  const prep = await authenticateAndPrepareProxyRequest(
    c,
    clientProtocol,
    deps,
    verifiedApiKey,
    { validateBody: params.validateBody },
  );
  if (!prep.ok) return prep.response;

  const { ctx } = prep;
  const {
    startTime,
    requestId,
    settings,
    requestModel,
    aliasedFromModel,
    requestUnits,
    body,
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
    let lastErrorSummary = 'All upstream attempts failed.';
    let lastEntryChannel: ChannelRecord | null = null;
    let lastPhysicalChannel: ChannelRecord | null = null;
    let lastChannelSnapshot: ChannelBillingSnapshot | null = null;
    let lastUpstreamModel = '';
    const clientSignal = c.req.raw.signal;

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
        const maxWaitMs =
          idx + 1 < plan.candidates.length &&
          plan.candidates[idx + 1]!.physicalChannel.tier <=
            physicalChannel.tier
            ? policy.maxInlineWaitMs
            : Math.min(
                5_000,
                Math.max(2_500, policy.minIntervalMs + policy.jitterMs),
              );
        const pacing = deps.runtime.reservePacingWaitMs(
          physicalChannel.id,
          policy,
          maxWaitMs,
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
      const timeoutMs =
        clientProtocol === 'openai-images'
          ? Math.max(settings.firstByteTimeoutMs, 120_000)
          : settings.firstByteTimeoutMs;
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
        const headers = buildUpstreamHeaders(effectiveSpec, clientProtocol, {
          'user-agent': c.req.header('user-agent'),
        });
        const upstreamPayload = params.buildPayload(body, resolvedUpstreamModel);

        clientSignal.addEventListener('abort', onClientAbort, { once: true });
        const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
          deps.repo,
          physicalChannel,
          deps.config.allowPrivateUpstreamForMerchants,
        );
        const upstreamResp = await upstreamRequest(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(upstreamPayload),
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
          const extractedError = extractUpstreamErrorDetails(
            errText,
            summary,
            upstreamResp.status,
          );
          const guide = resolveFlashErrorGuide({
            status: upstreamResp.status,
            errorType: extractedError.type,
            message: extractedError.message || errText || summary,
            protocol: clientProtocol,
          });
          const clientErrorMessage = exposeInternalChannelHeader
            ? extractedError.message
            : redactSensitiveUpstreamErrorText(extractedError.message, {
                urls: [url, physicalChannel.baseUrl],
                secrets: [effectiveSpec.apiKey, physicalChannel.apiKey],
              });
          const clientErrorType = exposeInternalChannelHeader
            ? extractedError.type
            : sanitizeUpstreamErrorType(extractedError.type, upstreamResp.status);

          return formatProtocolError(
            clientProtocol,
            upstreamResp.status,
            clientErrorType,
            clientErrorMessage,
            {
              'x-flash-studio-request-id': requestId,
              'x-flash-studio-source': physicalChannel.sourceType,
              ...(aliasedFromModel
                ? {
                    'x-flash-studio-resolved-model':
                      formatSafeHeaderModelValue(requestModel),
                  }
                : {}),
              ...(candidate.isResale
                ? { 'x-flash-studio-resale': 'true' }
                : {}),
              ...(exposeInternalChannelHeader
                ? {
                    'x-flash-studio-channel': encodeURIComponent(
                      entryChannel.name,
                    ),
                  }
                : {}),
            },
            { guide },
          );
        }

        let rawText: string;
        try {
          rawText = await readResponseTextStrict(
            upstreamResp,
            params.maxResponseBytes,
          );
        } catch (readErr) {
          if (readErr instanceof UpstreamResponseTooLargeError) {
            releaseSlot();
            ctx.releasePendingReservation();
            ctx.releaseKeySlot();
            recordLog({
              channelId: entryChannel.id,
              servedChannelId: physicalChannel.id,
              underlyingMerchantId: physicalChannel.ownerMerchantId,
              channelSnapshot,
              upstreamProtocol: clientProtocol,
              translated: false,
              upstreamModel: resolvedUpstreamModel,
              statusCode: 502,
              outcome: 'error',
              attempts,
              stickyHit: false,
              ttftMs: Date.now() - startTime,
              errorSummary: readErr.message,
              attemptTrace,
            });
            return formatProtocolError(
              clientProtocol,
              502,
              'response_too_large',
              readErr.message,
            );
          }
          throw readErr;
        }
        let parsedJson: Record<string, unknown>;
        try {
          parsedJson = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          const errMsg = 'Upstream returned invalid JSON';
          attemptTrace.push({
            attempt: attempts,
            channelId: physicalChannel.id,
            channelName: physicalChannel.name,
            upstreamProtocol: clientProtocol,
            upstreamModel: resolvedUpstreamModel,
            statusCode: 502,
            latencyMs: Date.now() - attemptStart,
            ok: false,
            error: errMsg,
          });
          deps.runtime.markFailure(physicalChannel.id, {
            statusCode: 502,
            error: errMsg,
          });
          lastErrorStatus = 502;
          lastErrorSummary = errMsg;
          continue;
        }

        const formatted = params.validateAndFormatSuccess({
          parsedJson,
          requestId,
          requestModel,
          resolvedUpstreamModel,
          platformInputTokens,
          requestedUnits: requestUnits,
          physicalChannel,
          deps,
        });
        if (!formatted.ok) {
          attemptTrace.push({
            attempt: attempts,
            channelId: physicalChannel.id,
            channelName: physicalChannel.name,
            upstreamProtocol: clientProtocol,
            upstreamModel: resolvedUpstreamModel,
            statusCode: 502,
            latencyMs: Date.now() - attemptStart,
            ok: false,
            error: formatted.errorMessage,
          });
          deps.runtime.markFailure(physicalChannel.id, {
            statusCode: 502,
            error: formatted.errorMessage,
          });
          lastErrorStatus = 502;
          lastErrorSummary = formatted.errorMessage;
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
          usage: formatted.settledUsage,
          requestUnits: formatted.settledUnits,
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
          usage: formatted.settledUsage,
          requestUnits: formatted.settledUnits,
          platformInputTokens,
          platformOutputTokens: 0,
          usageAuditStatus: formatted.usageAuditStatus,
          attemptTrace,
        });

        if (formatted.usageAuditStatus === 'inflation_flagged') {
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

        return new Response(JSON.stringify(formatted.responsePayload), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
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
            'Upstream network error',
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
        releaseSlot();
        releaseMerchantInFlight();
      }
    }

    const finalStatus =
      attempts === 0
        ? 429
        : lastErrorStatus >= 400 && lastErrorStatus <= 599
          ? lastErrorStatus
          : 502;
    const finalSummary =
      attempts === 0
        ? 'All healthy upstream channels are at max concurrency or RPM limit. Retry shortly.'
        : `All upstream channels failed (${attempts} attempt(s)). Last error: ${lastErrorSummary}`;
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
    );
  } finally {
    ctx.releaseKeySlot();
    ctx.releasePendingReservation();
  }
}

export async function handleRerankRequest(
  c: Context,
  deps: ProxyDeps,
  verifiedApiKey?: ApiKeyRecord,
): Promise<Response> {
  return executeJsonProtocolRequest({
    c,
    clientProtocol: 'openai-rerank',
    deps,
    verifiedApiKey,
    validateBody: validateRerankBody,
    maxResponseBytes: 8 * 1024 * 1024,
    buildPayload: (body, resolvedUpstreamModel) => {
      const payload: Record<string, unknown> = {
        model: resolvedUpstreamModel,
        query: body.query,
        documents: body.documents,
      };
      if (body.top_n !== undefined) payload.top_n = body.top_n;
      if (body.return_documents !== undefined) {
        payload.return_documents = body.return_documents;
      }
      if (body.max_chunks_per_doc !== undefined) {
        payload.max_chunks_per_doc = body.max_chunks_per_doc;
      }
      return payload;
    },
    validateAndFormatSuccess: ({
      parsedJson,
      requestId,
      requestModel,
      resolvedUpstreamModel,
      platformInputTokens,
      physicalChannel,
      deps: routeDeps,
    }) => {
      const results = parsedJson.results ?? parsedJson.data;
      if (!Array.isArray(results) || Boolean(parsedJson.error)) {
        return {
          ok: false,
          errorMessage: 'Upstream rerank response missing results array',
        };
      }

      const rawUpstreamUsage =
        extractUsageFromPayload('openai-rerank', parsedJson) ?? emptyUsage();
      let settledUsage: NormalizedUsage;
      let usageAuditStatus: UsageAuditStatus;
      if (rawUpstreamUsage.inputTokens <= 0) {
        settledUsage = {
          inputTokens: platformInputTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
        };
        usageAuditStatus = 'platform_fallback';
      } else {
        const audit = auditAndReconcileUsage({
          upstreamUsage: { ...rawUpstreamUsage, outputTokens: 0 },
          platformInputTokens,
          platformOutputTokens: 0,
          upstreamModel: resolvedUpstreamModel || requestModel,
          sourceType: physicalChannel.sourceType,
          channelReputationScore: physicalChannel.reputationScore,
          maxCompletionTokens: 0,
          settings: routeDeps.db.getSystemSettings().verification,
        });
        settledUsage = { ...audit.settledUsage, outputTokens: 0 };
        usageAuditStatus = audit.status;
      }

      return {
        ok: true,
        settledUsage,
        settledUnits: 1,
        usageAuditStatus,
        responsePayload: {
          id:
            typeof parsedJson.id === 'string' && parsedJson.id
              ? parsedJson.id
              : requestId,
          model: requestModel,
          results,
          ...(parsedJson.meta && typeof parsedJson.meta === 'object'
            ? { meta: parsedJson.meta }
            : {}),
          usage: {
            prompt_tokens: settledUsage.inputTokens,
            total_tokens: settledUsage.inputTokens,
          },
        },
      };
    },
  });
}

export async function handleImagesGenerationsRequest(
  c: Context,
  deps: ProxyDeps,
  verifiedApiKey?: ApiKeyRecord,
): Promise<Response> {
  return executeJsonProtocolRequest({
    c,
    clientProtocol: 'openai-images',
    deps,
    verifiedApiKey,
    validateBody: validateImagesBody,
    maxResponseBytes: 20 * 1024 * 1024,
    buildPayload: (body, resolvedUpstreamModel) => {
      const payload: Record<string, unknown> = {
        model: resolvedUpstreamModel,
        prompt: body.prompt,
      };
      for (const field of [
        'n',
        'size',
        'quality',
        'response_format',
        'style',
        'background',
        'output_format',
        'moderation',
        'user',
      ] as const) {
        if (body[field] !== undefined && body[field] !== null) {
          payload[field] = body[field];
        }
      }
      return payload;
    },
    validateAndFormatSuccess: ({
      parsedJson,
      requestModel,
      resolvedUpstreamModel,
      platformInputTokens,
      requestedUnits,
      physicalChannel,
      deps: routeDeps,
    }) => {
      if (
        !Array.isArray(parsedJson.data) ||
        parsedJson.data.length === 0 ||
        Boolean(parsedJson.error)
      ) {
        return {
          ok: false,
          errorMessage: 'Upstream images response missing non-empty data array',
        };
      }

      const validItems = parsedJson.data.filter((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return false;
        }
        const rec = item as Record<string, unknown>;
        return (
          (typeof rec.url === 'string' && rec.url.trim().length > 0) ||
          (typeof rec.b64_json === 'string' && rec.b64_json.trim().length > 0)
        );
      });
      if (validItems.length === 0) {
        return {
          ok: false,
          errorMessage: 'Upstream images response contains no valid image items',
        };
      }

      const settledUnits = Math.max(
        1,
        Math.min(requestedUnits, validItems.length),
      );
      const maxAllowedOutputTokens =
        settledUnits * MAX_IMAGE_OUTPUT_TOKENS_PER_UNIT;
      const rawUpstreamUsage = extractUsageFromPayload(
        'openai-images',
        parsedJson,
      );
      let settledUsage: NormalizedUsage = emptyUsage();
      let usageAuditStatus: UsageAuditStatus = 'verified_ok';

      if (rawUpstreamUsage) {
        if (rawUpstreamUsage.inputTokens > 0) {
          const audit = auditAndReconcileUsage({
            upstreamUsage: { ...rawUpstreamUsage, outputTokens: 0 },
            platformInputTokens,
            platformOutputTokens: 0,
            upstreamModel: resolvedUpstreamModel || requestModel,
            sourceType: physicalChannel.sourceType,
            channelReputationScore: physicalChannel.reputationScore,
            maxCompletionTokens: 0,
            settings: routeDeps.db.getSystemSettings().verification,
          });
          settledUsage = { ...audit.settledUsage, outputTokens: 0 };
          usageAuditStatus = audit.status;
        }
        const rawOut = Math.max(0, Math.round(rawUpstreamUsage.outputTokens));
        if (rawOut > 0) {
          settledUsage = {
            ...settledUsage,
            outputTokens: Math.min(rawOut, maxAllowedOutputTokens),
          };
          if (rawOut > maxAllowedOutputTokens * 2) {
            usageAuditStatus = 'inflation_flagged';
          }
        }
      }

      const responsePayload: Record<string, unknown> = {
        created:
          typeof parsedJson.created === 'number' &&
          Number.isFinite(parsedJson.created)
            ? parsedJson.created
            : Math.floor(Date.now() / 1000),
        data: validItems,
      };
      if (settledUsage.inputTokens > 0 || settledUsage.outputTokens > 0) {
        responsePayload.usage = {
          input_tokens: settledUsage.inputTokens,
          output_tokens: settledUsage.outputTokens,
          total_tokens: settledUsage.inputTokens + settledUsage.outputTokens,
        };
      }

      return {
        ok: true,
        settledUsage,
        settledUnits,
        usageAuditStatus,
        responsePayload,
      };
    },
  });
}
