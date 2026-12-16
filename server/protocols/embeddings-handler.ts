import type { Context } from 'hono';
import { notifyChannelInflationPaused } from '../core/marketplace-alerts.js';
import { formatSafeHeaderModelValue } from '../core/model-aliases.js';
import { isFixedCostSource } from '../core/pricing.js';
import { authenticateAndPrepareProxyRequest, estimateMinInputCostCny } from '../core/proxy/auth-budget.js';
import {
  extractUpstreamErrorDetails,
  redactSensitiveUpstreamErrorText,
  resolveFlashErrorGuide,
  sanitizeUpstreamErrorType,
} from '../core/proxy/error-guide.js';
import {
  describeErrorReason, formatProtocolError, isRetryableStatus,
  sanitizeClientErrorMessage, sleepWithAbort, summarizeErrorText, type ProxyDeps,
} from '../core/proxy/headers.js';
import { prepareRouteAndConsumeRpm } from '../core/proxy/routing-phase.js';
import { recordSubscriptionUsageAndPacing } from '../core/proxy/stream-finalize.js';
import {
  redactChannelErrorText,
  resolvePlatformNotifier,
} from '../core/proxy/upstream-error-redact.js';
import {
  filterResolvedEntriesForModel, resolveChannelUpstreamModel, selectUpstreamProtocol,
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
import { auditAndReconcileUsage, type UsageAuditStatus } from '../core/usage-auditor.js';
import type {
  ApiKeyRecord, AttemptTraceItem, ChannelBillingSnapshot, ChannelRecord, RequestOutcome,
} from '../db/repositories.js';
import { emptyUsage, extractUsageFromPayload, type NormalizedUsage } from './translator.js';

const MAX_EMBEDDING_BATCH_ITEMS = 2048;
const MAX_TOKEN_ARRAY_LENGTH = 131_072;

function validateEmbeddingsBody(
  body: Record<string, unknown>,
  requestModel: string,
): { ok: true; inputTokensOverride: number } | { ok: false; message: string } {
  if (body.model !== undefined && (typeof body.model !== 'string' || !body.model.trim())) {
    return { ok: false, message: '"model" must be a non-empty string.' };
  }
  if (
    body.dimensions !== undefined &&
    (typeof body.dimensions !== 'number' || !Number.isInteger(body.dimensions) || body.dimensions <= 0)
  ) {
    return { ok: false, message: '"dimensions" must be a positive integer.' };
  }
  if (
    body.encoding_format !== undefined &&
    body.encoding_format !== 'float' &&
    body.encoding_format !== 'base64'
  ) {
    return { ok: false, message: '"encoding_format" must be "float" or "base64".' };
  }
  if (body.user !== undefined && typeof body.user !== 'string') {
    return { ok: false, message: '"user" must be a string.' };
  }

  const input = body.input;
  if (typeof input === 'string') {
    if (input.length === 0) return { ok: false, message: '"input" must not be an empty string.' };
    return { ok: true, inputTokensOverride: Math.max(1, countTextTokens(input, requestModel)) };
  }
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, message: '"input" must be a non-empty string, string[], number[], or number[][].' };
  }

  const first = input[0];
  if (typeof first === 'string') {
    if (input.length > MAX_EMBEDDING_BATCH_ITEMS) {
      return { ok: false, message: `"input" batch size (${input.length}) exceeds maximum (${MAX_EMBEDDING_BATCH_ITEMS}).` };
    }
    let total = 0;
    for (const item of input) {
      if (typeof item !== 'string' || item.length === 0) {
        return { ok: false, message: 'Every element in string[] "input" must be a non-empty string.' };
      }
      total += Math.max(1, countTextTokens(item, requestModel));
    }
    return { ok: true, inputTokensOverride: Math.max(1, total) };
  }

  if (typeof first === 'number') {
    if (input.length > MAX_TOKEN_ARRAY_LENGTH) {
      return { ok: false, message: `"input" token array exceeds maximum length (${MAX_TOKEN_ARRAY_LENGTH}).` };
    }
    for (const item of input) {
      if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) {
        return { ok: false, message: 'Every element in number[] "input" must be a non-negative integer.' };
      }
    }
    return { ok: true, inputTokensOverride: input.length };
  }

  if (Array.isArray(first)) {
    if (input.length > MAX_EMBEDDING_BATCH_ITEMS) {
      return { ok: false, message: `"input" batch size (${input.length}) exceeds maximum (${MAX_EMBEDDING_BATCH_ITEMS}).` };
    }
    let total = 0;
    for (const sub of input) {
      if (!Array.isArray(sub) || sub.length === 0 || sub.length > MAX_TOKEN_ARRAY_LENGTH) {
        return { ok: false, message: 'Every element in number[][] "input" must be a non-empty integer array.' };
      }
      for (const tok of sub) {
        if (typeof tok !== 'number' || !Number.isInteger(tok) || tok < 0) {
          return { ok: false, message: 'Every token in number[][] "input" must be a non-negative integer.' };
        }
      }
      total += sub.length;
    }
    return { ok: true, inputTokensOverride: Math.max(1, total) };
  }

  return { ok: false, message: '"input" must be a non-empty string, string[], number[], or number[][].' };
}

export async function handleEmbeddingsRequest(
  c: Context,
  deps: ProxyDeps,
  verifiedApiKey?: ApiKeyRecord,
): Promise<Response> {
  const clientProtocol = 'openai-embeddings' as const;
  const prep = await authenticateAndPrepareProxyRequest(
    c,
    clientProtocol,
    deps,
    verifiedApiKey,
    { validateBody: validateEmbeddingsBody },
  );
  if (!prep.ok) return prep.response;

  const { ctx } = prep;
  const {
    startTime, requestId, settings, requestModel, body,
    fallbackInputTokens: platformInputTokens, eligibleEntries,
    exposeInternalChannelHeader, reserveCostCny, recordLog,
  } = ctx;

  try {
    const routed = prepareRouteAndConsumeRpm({ c, clientProtocol, deps, ctx });
    if (!routed.ok) return routed.response;

    const { plan } = routed.route;
    let maxAttempts = Math.min(settings.maxFailoverAttempts, plan.candidates.length);
    let intraChannelKeyRetriesUsed = 0;
    const triedKeyIndicesByChannel = new Map<string, Set<number>>();
    const modelPool = filterResolvedEntriesForModel(eligibleEntries, requestModel, settings);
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
        candidate.resolvedUpstreamModel || resolveChannelUpstreamModel(physicalChannel, requestModel);

      if (clientSignal.aborted) {
        recordLog({
          channelId: lastEntryChannel?.id ?? entryChannel.id,
          servedChannelId: lastPhysicalChannel?.id ?? physicalChannel.id,
          underlyingMerchantId: lastPhysicalChannel?.ownerMerchantId ?? physicalChannel.ownerMerchantId,
          upstreamProtocol: clientProtocol,
          upstreamModel: resolvedUpstreamModel,
          statusCode: 499,
          outcome: 'client_aborted',
          attempts,
          errorSummary: 'Client aborted before upstream response',
          attemptTrace,
        });
        return new Response(null, { status: 499 });
      }

      if (physicalChannel.sourceType === 'subscription_relay') {
        const policy = physicalChannel.protectionPolicy;
        const maxWaitMs =
          idx + 1 < plan.candidates.length &&
          plan.candidates[idx + 1]!.physicalChannel.tier <= physicalChannel.tier
            ? policy.maxInlineWaitMs
            : Math.min(5_000, Math.max(2_500, policy.minIntervalMs + policy.jitterMs));
        const pacing = deps.runtime.reservePacingWaitMs(physicalChannel.id, policy, maxWaitMs, Date.now());
        if (!pacing.allowed) continue;
        if (pacing.waitMs > 0 && !(await sleepWithAbort(pacing.waitMs, clientSignal))) {
          return new Response(null, { status: 499 });
        }
      }

      const effectiveMax = deps.runtime.getEffectiveMaxConcurrency(physicalChannel);
      if (!deps.runtime.tryAcquire(physicalChannel.id, effectiveMax, physicalChannel.rpmLimit, Date.now())) {
        continue;
      }

      const attemptStart = Date.now();
      const channelSnapshot = deps.repo.snapshotChannelBillingChain(candidate.chainChannels);
      const liabilityCny =
        reserveCostCny > 0
          ? reserveCostCny
          : Math.max(
              0.000001,
              estimateMinInputCostCny({
                now: startTime,
                inputTokens: platformInputTokens,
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
      const upstreamController = new AbortController();
      const onClientAbort = () => upstreamController.abort('Client disconnected');
      const timer = setTimeout(
        () => upstreamController.abort(`Upstream embeddings timeout (${settings.firstByteTimeoutMs}ms)`),
        settings.firstByteTimeoutMs,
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
        const selectedKey = deps.runtime.keyPool.selectApiKey(physicalChannel, Date.now(), triedKeys);
        triedKeys.add(selectedKey.keyIndex);
        const effectiveSpec: ChannelRecord =
          selectedKey.poolSize > 0 ? { ...physicalChannel, apiKey: selectedKey.apiKey } : physicalChannel;

        const url = buildUpstreamUrl(effectiveSpec, clientProtocol);
        const headers = buildUpstreamHeaders(effectiveSpec, clientProtocol, {
          'user-agent': c.req.header('user-agent'),
        });
        const upstreamPayload: Record<string, unknown> = {
          model: resolvedUpstreamModel,
          input: body.input,
        };
        if (body.dimensions !== undefined) upstreamPayload.dimensions = body.dimensions;
        if (body.encoding_format !== undefined) upstreamPayload.encoding_format = body.encoding_format;
        if (body.user !== undefined) upstreamPayload.user = body.user;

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

          const retryAfterMs = parseRetryAfterMs(upstreamResp.headers.get('retry-after'));
          const isKeyFailure =
            upstreamResp.status === 429 || upstreamResp.status === 401 ||
            upstreamResp.status === 402 || upstreamResp.status === 403;
          if (isKeyFailure && selectedKey.poolSize > 1) {
            const keyFail = deps.runtime.keyPool.markKeyFailure(
              physicalChannel.id,
              selectedKey.keyIndex,
              selectedKey.poolSize,
              upstreamResp.status,
              retryAfterMs,
            );
            if (!keyFail.allKeysCooled && triedKeys.size < selectedKey.poolSize && intraChannelKeyRetriesUsed < 2) {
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
              ...(ctx.aliasedFromModel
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
            Math.max(deps.config.maxUpstreamResponseBytes, 32 * 1024 * 1024),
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
            attempt: attempts, channelId: physicalChannel.id, channelName: physicalChannel.name,
            upstreamProtocol: clientProtocol, upstreamModel: resolvedUpstreamModel,
            statusCode: 502, latencyMs: Date.now() - attemptStart, ok: false, error: errMsg,
          });
          deps.runtime.markFailure(physicalChannel.id, { statusCode: 502, error: errMsg });
          lastErrorStatus = 502;
          lastErrorSummary = errMsg;
          continue;
        }

        if (!Array.isArray(parsedJson.data) || Boolean(parsedJson.error)) {
          const errMsg = 'Upstream embeddings response missing data array';
          attemptTrace.push({
            attempt: attempts, channelId: physicalChannel.id, channelName: physicalChannel.name,
            upstreamProtocol: clientProtocol, upstreamModel: resolvedUpstreamModel,
            statusCode: 502, latencyMs: Date.now() - attemptStart, ok: false, error: errMsg,
          });
          deps.runtime.markFailure(physicalChannel.id, { statusCode: 502, error: errMsg });
          lastErrorStatus = 502;
          lastErrorSummary = errMsg;
          continue;
        }

        const attemptLatencyMs = Date.now() - attemptStart;
        const ttftMs = attempts > 1 ? attemptLatencyMs : Date.now() - startTime;
        attemptTrace.push({
          attempt: attempts, channelId: physicalChannel.id, channelName: physicalChannel.name,
          upstreamProtocol: clientProtocol, upstreamModel: resolvedUpstreamModel,
          statusCode: 200, latencyMs: attemptLatencyMs, ok: true, error: '',
        });

        const rawUpstreamUsage = extractUsageFromPayload(clientProtocol, parsedJson) ?? emptyUsage();
        let settledUsage: NormalizedUsage;
        let usageAuditStatus: UsageAuditStatus;
        if (rawUpstreamUsage.inputTokens <= 0) {
          settledUsage = { inputTokens: platformInputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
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
            settings: settings.verification,
          });
          settledUsage = { ...audit.settledUsage, outputTokens: 0 };
          usageAuditStatus = audit.status;
        }

        deps.runtime.keyPool.markKeySuccess(physicalChannel.id, selectedKey.keyIndex);
        deps.runtime.markSuccess(physicalChannel.id);
        deps.runtime.recordChannelLatency(physicalChannel.id, attemptLatencyMs);
        if (hasFixedCostPool && !isFixedCostSource(physicalChannel)) {
          resolvePlatformNotifier(deps.notifier, physicalChannel.id)?.notify({
            event: 'fallback_tier',
            title: `流量已切入按量兜底（Tier ${physicalChannel.tier}）`,
            message: `模型 ${requestModel} 已路由至兜底渠道「${physicalChannel.name}」`,
            dedupeKey: `fallback_tier:${physicalChannel.id}`,
            details: { requestModel, channelId: physicalChannel.id, channelName: physicalChannel.name, tier: physicalChannel.tier },
          });
        }
        recordSubscriptionUsageAndPacing({
          deps, channel: physicalChannel, usage: settledUsage, requestModel, upstreamModel: resolvedUpstreamModel, settings,
        });

        const outcome: RequestOutcome = attempts > 1 ? 'failover_success' : 'success';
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
          usage: settledUsage,
          platformInputTokens,
          platformOutputTokens: 0,
          usageAuditStatus,
          attemptTrace,
        });

        if (usageAuditStatus === 'inflation_flagged') {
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

        return new Response(
          JSON.stringify({
            object: 'list',
            data: parsedJson.data,
            model: requestModel,
            usage: { prompt_tokens: settledUsage.inputTokens, total_tokens: settledUsage.inputTokens },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'x-flash-studio-request-id': requestId,
              'x-flash-studio-source': physicalChannel.sourceType,
              ...(ctx.aliasedFromModel
                ? {
                    'x-flash-studio-resolved-model':
                      formatSafeHeaderModelValue(requestModel),
                  }
                : {}),
              ...(candidate.isResale ? { 'x-flash-studio-resale': 'true' } : {}),
              ...(exposeInternalChannelHeader ? { 'x-flash-studio-channel': encodeURIComponent(entryChannel.name) } : {}),
              'x-flash-studio-attempts': String(attempts),
            },
          },
        );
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
            errorSummary: 'Client aborted request',
            attemptTrace,
          });
          return new Response(null, { status: 499 });
        }
        const msg = redactChannelErrorText(
          describeErrorReason(err, upstreamController.signal.reason, 'Upstream network error'),
          physicalChannel,
        );
        const statusCode = /timeout/i.test(msg) ? 504 : 502;
        lastErrorStatus = statusCode;
        lastErrorSummary = msg;
        attemptTrace.push({
          attempt: attempts, channelId: physicalChannel.id, channelName: physicalChannel.name,
          upstreamProtocol: clientProtocol, upstreamModel: resolvedUpstreamModel,
          statusCode, latencyMs: Date.now() - attemptStart, ok: false, error: msg,
        });
        deps.runtime.markFailure(physicalChannel.id, { statusCode, error: msg });
      } finally {
        releaseSlot();
        releaseMerchantInFlight();
      }
    }

    const finalStatus =
      attempts === 0 ? 429 : lastErrorStatus >= 400 && lastErrorStatus <= 599 ? lastErrorStatus : 502;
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
      errorSummary: finalSummary,
      attemptTrace,
    });
    const clientSummary =
      attempts === 0 ? finalSummary : sanitizeClientErrorMessage(finalStatus, finalSummary, exposeInternalChannelHeader);
    return formatProtocolError(clientProtocol, finalStatus, attempts === 0 ? 'rate_limit_error' : 'api_error', clientSummary);
  } finally {
    ctx.releaseKeySlot();
    ctx.releasePendingReservation();
  }
}
