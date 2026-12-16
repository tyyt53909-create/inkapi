import type {
  AttemptTraceItem,
  ChannelBillingSnapshot,
  ChannelRecord,
  RequestOutcome,
} from '../../db/repositories.js';
import type { SystemSettings, VerificationSettings } from '../../db/sqlite.js';
import {
  AnthropicToOpenAiSseTranslator,
  ChatToResponsesSseTranslator,
  GeminiToOpenAiSseTranslator,
  OpenAiToAnthropicSseTranslator,
  OpenAiToGeminiSseTranslator,
  SseUsageObserver,
  type NormalizedUsage,
} from '../../protocols/translator.js';
import type { ChannelProtocol } from '../presets.js';
import { notifyChannelInflationPaused } from '../marketplace-alerts.js';
import { computeSampleCost } from '../pricing.js';
import {
  SsePrivacyRestorer,
  type PrivacyRedactionSession,
} from '../privacy-redaction.js';
import {
  auditAndReconcileUsage,
  type UsageAuditStatus,
} from '../usage-auditor.js';
import type { StreamLeaseExtender } from './auth-budget.js';
import {
  describeErrorReason,
  formatSseProtocolError,
  sanitizeClientErrorMessage,
  type ProxyDeps,
  type ProxyLogEntry,
} from './headers.js';
import {
  hasAsciiErrorToken,
  redactByokSseChunkIfError,
  redactByokSseTextIfError,
  redactChannelErrorText,
  resolvePlatformNotifier,
} from './upstream-error-redact.js';
import { isOrgByokChannelId } from '../orgs/types.js';
import { recordAttemptShadowCost } from '../cost-billing/recorder.js';
import { quoteCandidateChannelForRequest } from '../billing-v019/settlement-engine.js';
import { updateProxySettlementContext } from '../subscriptions/dual-track-billing.js';

export function recordSubscriptionUsageAndPacing(params: {
  deps: ProxyDeps;
  channel: ChannelRecord;
  usage: NormalizedUsage;
  requestUnits?: number;
  requestModel: string;
  upstreamModel: string;
  settings: SystemSettings;
  now?: number;
}): void {
  const {
    deps,
    channel,
    usage,
    requestUnits,
    requestModel,
    upstreamModel,
    settings,
  } = params;
  if (channel.sourceType !== 'subscription_relay') return;
  const now = params.now ?? Date.now();
  const totalTokens = Math.max(
    0,
    (usage.inputTokens || 0) + (usage.outputTokens || 0),
  );
  const equivalentPayg = computeSampleCost(
    {
      createdAt: now,
      inputTokens: usage.inputTokens || 0,
      cacheReadTokens: usage.cacheReadTokens || 0,
      cacheWriteTokens: usage.cacheWriteTokens || 0,
      outputTokens: usage.outputTokens || 0,
      requestUnits,
      tier: 2,
      sourceType: 'official_payg',
      requestModel,
      upstreamModel,
    },
    settings.modelPricing,
  );
  deps.runtime.recordSubscriptionUsage(channel.id, {
    tokens: totalTokens,
    costCny: equivalentPayg.estimatedPaygCostCny,
    now,
  });
  const policy = channel.protectionPolicy;
  if (policy.minIntervalMs > 0) {
    deps.runtime.scheduleNextPacedAt(channel.id, policy.minIntervalMs, now);
  }
}

export interface StreamAdapter {
  transform(chunkText: string): string;
  finish(): string;
  getUsage(): NormalizedUsage;
  getObservedOutputChars(): number;
  getPlatformOutputTokens(): number;
}

export function createStreamAdapter(
  clientProtocol: ChannelProtocol,
  upstreamProtocol: ChannelProtocol,
  requestModel: string,
  tokenizerModel?: string,
): StreamAdapter {
  const tokenModel = tokenizerModel || requestModel;
  if (clientProtocol === upstreamProtocol) {
    const observer = new SseUsageObserver(upstreamProtocol, tokenModel);
    return {
      transform(text: string): string {
        observer.observe(text);
        return text;
      },
      finish(): string {
        observer.flush();
        return '';
      },
      getUsage(): NormalizedUsage {
        return observer.usage;
      },
      getObservedOutputChars(): number {
        return observer.getObservedOutputChars();
      },
      getPlatformOutputTokens(): number {
        return observer.getPlatformOutputTokens();
      },
    };
  }

  if (clientProtocol === 'gemini' && upstreamProtocol === 'openai-chat') {
    const tr = new OpenAiToGeminiSseTranslator(requestModel, tokenModel);
    return {
      transform: (text) => tr.pushTextChunk(text),
      finish: () => tr.finish(),
      getUsage: () => tr.usage,
      getObservedOutputChars: () => tr.getObservedOutputChars(),
      getPlatformOutputTokens: () => tr.getPlatformOutputTokens(),
    };
  }

  if (clientProtocol === 'gemini' && upstreamProtocol === 'anthropic') {
    const tr1 = new AnthropicToOpenAiSseTranslator(requestModel, tokenModel);
    const tr2 = new OpenAiToGeminiSseTranslator(requestModel, tokenModel);
    return {
      transform: (text) => {
        const mid = tr1.pushTextChunk(text);
        return mid ? tr2.pushTextChunk(mid) : '';
      },
      finish: () => {
        const midEnd = tr1.finish();
        const out1 = midEnd ? tr2.pushTextChunk(midEnd) : '';
        return out1 + tr2.finish();
      },
      getUsage: () => tr1.usage,
      getObservedOutputChars: () => tr1.getObservedOutputChars(),
      getPlatformOutputTokens: () => tr1.getPlatformOutputTokens(),
    };
  }

  if (clientProtocol === 'openai-chat' && upstreamProtocol === 'gemini') {
    const tr = new GeminiToOpenAiSseTranslator(requestModel, tokenModel);
    return {
      transform: (text) => tr.pushTextChunk(text),
      finish: () => tr.finish(),
      getUsage: () => tr.usage,
      getObservedOutputChars: () => tr.getObservedOutputChars(),
      getPlatformOutputTokens: () => tr.getPlatformOutputTokens(),
    };
  }

  if (clientProtocol === 'anthropic' && upstreamProtocol === 'gemini') {
    const tr1 = new GeminiToOpenAiSseTranslator(requestModel, tokenModel);
    const tr2 = new OpenAiToAnthropicSseTranslator(requestModel, tokenModel);
    return {
      transform: (text) => {
        const mid = tr1.pushTextChunk(text);
        return mid ? tr2.pushTextChunk(mid) : '';
      },
      finish: () => {
        const midEnd = tr1.finish();
        const out1 = midEnd ? tr2.pushTextChunk(midEnd) : '';
        return out1 + tr2.finish();
      },
      getUsage: () => tr1.usage,
      getObservedOutputChars: () => tr1.getObservedOutputChars(),
      getPlatformOutputTokens: () => tr1.getPlatformOutputTokens(),
    };
  }

  if (clientProtocol === 'openai-responses' && upstreamProtocol === 'gemini') {
    const tr1 = new GeminiToOpenAiSseTranslator(requestModel, tokenModel);
    const tr2 = new ChatToResponsesSseTranslator(requestModel, tokenModel);
    return {
      transform: (text) => {
        const mid = tr1.pushTextChunk(text);
        return mid ? tr2.pushTextChunk(mid) : '';
      },
      finish: () => {
        const midEnd = tr1.finish();
        const out1 = midEnd ? tr2.pushTextChunk(midEnd) : '';
        return out1 + tr2.finish();
      },
      getUsage: () => tr1.usage,
      getObservedOutputChars: () => tr1.getObservedOutputChars(),
      getPlatformOutputTokens: () => tr1.getPlatformOutputTokens(),
    };
  }

  if (clientProtocol === 'anthropic' && upstreamProtocol === 'openai-chat') {
    const tr = new OpenAiToAnthropicSseTranslator(requestModel, tokenModel);
    return {
      transform: (text) => tr.pushTextChunk(text),
      finish: () => tr.finish(),
      getUsage: () => tr.usage,
      getObservedOutputChars: () => tr.getObservedOutputChars(),
      getPlatformOutputTokens: () => tr.getPlatformOutputTokens(),
    };
  }

  if (clientProtocol === 'openai-chat' && upstreamProtocol === 'anthropic') {
    const tr = new AnthropicToOpenAiSseTranslator(requestModel, tokenModel);
    return {
      transform: (text) => tr.pushTextChunk(text),
      finish: () => tr.finish(),
      getUsage: () => tr.usage,
      getObservedOutputChars: () => tr.getObservedOutputChars(),
      getPlatformOutputTokens: () => tr.getPlatformOutputTokens(),
    };
  }

  if (
    clientProtocol === 'openai-responses' &&
    upstreamProtocol === 'openai-chat'
  ) {
    const tr = new ChatToResponsesSseTranslator(requestModel, tokenModel);
    return {
      transform: (text) => tr.pushTextChunk(text),
      finish: () => tr.finish(),
      getUsage: () => tr.usage,
      getObservedOutputChars: () => tr.getObservedOutputChars(),
      getPlatformOutputTokens: () => tr.getPlatformOutputTokens(),
    };
  }

  // openai-responses <- anthropic (pipeline)
  const tr1 = new AnthropicToOpenAiSseTranslator(requestModel, tokenModel);
  const tr2 = new ChatToResponsesSseTranslator(requestModel, tokenModel);
  return {
    transform: (text) => {
      const mid = tr1.pushTextChunk(text);
      return mid ? tr2.pushTextChunk(mid) : '';
    },
    finish: () => {
      const midEnd = tr1.finish();
      const out1 = midEnd ? tr2.pushTextChunk(midEnd) : '';
      return out1 + tr2.finish();
    },
    getUsage: () => tr1.usage,
    getObservedOutputChars: () => tr1.getObservedOutputChars(),
    getPlatformOutputTokens: () => tr1.getPlatformOutputTokens(),
  };
}

export interface NodeOutgoingHandle {
  destroyed?: boolean;
  destroy?: (err?: Error) => void;
  socket?: {
    destroyed?: boolean;
    resetAndDestroy?: () => void;
    destroy?: (err?: Error) => void;
  } | null;
}

const SHARED_TEXT_ENCODER = new TextEncoder();

interface StreamWatchdogEntry {
  idleDeadlineAt: number;
  writeDeadlineAt: number;
  maxDeadlineAt: number;
  onIdleTimeout: () => void;
  onWriteTimeout: () => void;
  onMaxDuration: () => void;
}

const WATCHDOG_TICK_MS = 100;
const WATCHDOG_MIN_SHARED_MS = 250;
const activeStreamWatchdogs = new Set<StreamWatchdogEntry>();
let sharedWatchdogInterval: ReturnType<typeof setInterval> | null = null;

function sweepStreamWatchdogs(): void {
  if (activeStreamWatchdogs.size === 0) {
    if (sharedWatchdogInterval) {
      clearInterval(sharedWatchdogInterval);
      sharedWatchdogInterval = null;
    }
    return;
  }
  const now = Date.now();
  for (const entry of activeStreamWatchdogs) {
    if (entry.maxDeadlineAt > 0 && now >= entry.maxDeadlineAt) {
      entry.maxDeadlineAt = 0;
      entry.onMaxDuration();
      continue;
    }
    if (entry.writeDeadlineAt > 0 && now >= entry.writeDeadlineAt) {
      entry.writeDeadlineAt = 0;
      entry.onWriteTimeout();
      continue;
    }
    if (entry.idleDeadlineAt > 0 && now >= entry.idleDeadlineAt) {
      entry.idleDeadlineAt = 0;
      entry.onIdleTimeout();
    }
  }
}

function registerStreamWatchdog(entry: StreamWatchdogEntry): void {
  activeStreamWatchdogs.add(entry);
  if (!sharedWatchdogInterval) {
    sharedWatchdogInterval = setInterval(sweepStreamWatchdogs, WATCHDOG_TICK_MS);
    sharedWatchdogInterval.unref?.();
  }
}

function unregisterStreamWatchdog(entry: StreamWatchdogEntry): void {
  activeStreamWatchdogs.delete(entry);
  if (activeStreamWatchdogs.size === 0 && sharedWatchdogInterval) {
    clearInterval(sharedWatchdogInterval);
    sharedWatchdogInterval = null;
  }
}

export function isPureSseCommentBytes(
  chunk: Uint8Array,
  observer?: Pick<SseUsageObserver, 'hasPendingIncompleteState'> | null,
): boolean {
  if (observer?.hasPendingIncompleteState()) return false;
  const len = chunk.byteLength;
  if (len === 0 || chunk[len - 1] !== 0x0a) return false;
  let lineStart = 0;
  let sawCommentLine = false;
  for (let i = 0; i < len; i += 1) {
    if (chunk[i] === 0x0a) {
      let lineEnd = i;
      while (lineEnd > lineStart && chunk[lineEnd - 1] === 0x0d) {
        lineEnd -= 1;
      }
      if (lineEnd > lineStart) {
        if (chunk[lineStart] !== 0x3a) return false;
        sawCommentLine = true;
      }
      lineStart = i + 1;
    }
  }
  return sawCommentLine;
}

export interface ProxySseStreamParams {
  requestId: string;
  clientProtocol: ChannelProtocol;
  upstreamProtocol: ChannelProtocol;
  translated: boolean;
  requestModel: string;
  upstreamModel: string;
  entryChannel: ChannelRecord;
  channel: ChannelRecord;
  redactExtra?: { apiKey?: string | null; url?: string | null };
  channelSnapshot: ChannelBillingSnapshot;
  attempts: number;
  stickyHit: boolean;
  ttftMs: number;
  firstChunkLatencyMs: number;
  fingerprint: string;
  shouldWriteSticky: boolean;
  stickyTtlSeconds: number;
  exposeInternalDetails: boolean;
  settings: SystemSettings;
  streamTimeoutMs: number;
  writeTimeoutMs?: number;
  maxDurationMs?: number;
  compoundMultiplier?: number;
  tryExtendStreamLease?: StreamLeaseExtender;
  platformInputTokens: number;
  maxCompletionTokens: number | null;
  verificationSettings: VerificationSettings;
  firstChunk: Uint8Array;
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'>;
  upstreamController: AbortController;
  clientSignal: AbortSignal;
  attemptTrace: AttemptTraceItem[];
  deps: ProxyDeps;
  recordLog: (entry: ProxyLogEntry) => void;
  releaseSlot: () => void;
  releaseKeySlot: () => void;
  releaseMerchantInFlight: () => void;
  reservationId?: string;
  releasePendingReservation?: () => void;
  upstreamResponseHeaders?: Headers | null;
  privacyRedaction?: PrivacyRedactionSession | null;
  outgoing?: NodeOutgoingHandle | null;
}

export function createProxySseStream(
  params: ProxySseStreamParams,
): ReadableStream<Uint8Array> {
  const {
    requestId,
    clientProtocol,
    upstreamProtocol,
    translated,
    requestModel,
    upstreamModel,
    entryChannel,
    channel,
    redactExtra,
    channelSnapshot,
    attempts,
    stickyHit,
    ttftMs,
    firstChunkLatencyMs,
    fingerprint,
    shouldWriteSticky,
    stickyTtlSeconds,
    exposeInternalDetails,
    settings,
    streamTimeoutMs,
    writeTimeoutMs,
    maxDurationMs,
    compoundMultiplier,
    tryExtendStreamLease,
    platformInputTokens,
    maxCompletionTokens,
    verificationSettings,
    reader,
    upstreamController,
    clientSignal,
    attemptTrace,
    deps,
    recordLog,
    releaseSlot,
    releaseKeySlot,
    reservationId,
    upstreamResponseHeaders,
  } = params;

  const effectiveWriteTimeoutMs =
    writeTimeoutMs !== undefined
      ? writeTimeoutMs
      : deps.config.sseWriteTimeoutMs;
  const effectiveMaxDurationMs =
    maxDurationMs !== undefined
      ? maxDurationMs
      : deps.config.sseMaxDurationMs;
  const effectiveCompoundMultiplier =
    typeof compoundMultiplier === 'number' &&
    Number.isFinite(compoundMultiplier) &&
    compoundMultiplier > 0
      ? compoundMultiplier
      : 1;

  // Shared coarse watchdog for >=250ms timeouts (zero per-chunk setTimeout churn);
  // dedicated setTimeout only when a caller/test configures a tiny <250ms timeout.
  let streamIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let writeBackpressureTimer: ReturnType<typeof setTimeout> | null = null;
  let maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null =
    null;

  const useSharedIdle = streamTimeoutMs >= WATCHDOG_MIN_SHARED_MS;
  const useSharedWrite = effectiveWriteTimeoutMs >= WATCHDOG_MIN_SHARED_MS;
  const useSharedMax = effectiveMaxDurationMs >= WATCHDOG_MIN_SHARED_MS;
  const watchdog: StreamWatchdogEntry | null =
    useSharedIdle || useSharedWrite || useSharedMax
      ? {
          idleDeadlineAt: 0,
          writeDeadlineAt: 0,
          maxDeadlineAt: 0,
          onIdleTimeout: () =>
            upstreamController.abort(
              `Upstream stream idle timeout (${streamTimeoutMs}ms)`,
            ),
          onWriteTimeout: () =>
            abortAndCloseStream(
              `Downstream SSE write backpressure timeout (${effectiveWriteTimeoutMs}ms)`,
              'client_aborted',
            ),
          onMaxDuration: () =>
            abortAndCloseStream(
              `SSE stream exceeded maximum lifetime (${effectiveMaxDurationMs}ms)`,
              'client_aborted',
            ),
        }
      : null;

  const clearIdleTimer = () => {
    if (watchdog) watchdog.idleDeadlineAt = 0;
    if (streamIdleTimer) {
      clearTimeout(streamIdleTimer);
      streamIdleTimer = null;
    }
  };
  const clearWriteBackpressureTimer = () => {
    if (watchdog) watchdog.writeDeadlineAt = 0;
    if (writeBackpressureTimer) {
      clearTimeout(writeBackpressureTimer);
      writeBackpressureTimer = null;
    }
  };
  const clearMaxDurationTimer = () => {
    if (watchdog) watchdog.maxDeadlineAt = 0;
    if (maxDurationTimer) {
      clearTimeout(maxDurationTimer);
      maxDurationTimer = null;
    }
  };
  const clearAllTimers = () => {
    clearIdleTimer();
    clearWriteBackpressureTimer();
    clearMaxDurationTimer();
    if (watchdog) {
      unregisterStreamWatchdog(watchdog);
    }
  };
  const resetIdleTimer = () => {
    if (streamTimeoutMs <= 0) return;
    if (useSharedIdle && watchdog) {
      watchdog.idleDeadlineAt = Date.now() + streamTimeoutMs;
      return;
    }
    clearIdleTimer();
    streamIdleTimer = setTimeout(
      () =>
        upstreamController.abort(
          `Upstream stream idle timeout (${streamTimeoutMs}ms)`,
        ),
      streamTimeoutMs,
    );
    streamIdleTimer.unref?.();
  };

  const decoder = new TextDecoder();
  const encoder = SHARED_TEXT_ENCODER;
  const observer = translated
    ? null
    : new SseUsageObserver(upstreamProtocol, upstreamModel || requestModel);
  const adapter = translated
    ? createStreamAdapter(
        clientProtocol,
        upstreamProtocol,
        requestModel,
        upstreamModel || requestModel,
      )
    : null;
  const sseRestorer = params.privacyRedaction
    ? new SsePrivacyRestorer(clientProtocol, params.privacyRedaction)
    : null;

  const isByokStream =
    isOrgByokChannelId(entryChannel.id) || isOrgByokChannelId(channel.id);
  let sawByokErrorFrame = false;
  const redactOutBytes = (chunk: Uint8Array): Uint8Array => {
    if (!isByokStream || chunk.byteLength === 0) return chunk;
    if (!sawByokErrorFrame && hasAsciiErrorToken(chunk)) {
      sawByokErrorFrame = true;
    }
    return sawByokErrorFrame
      ? redactByokSseChunkIfError(chunk, channel, redactExtra, true)
      : chunk;
  };
  const redactOutText = (text: string): string => {
    if (!isByokStream || !text) return text;
    if (!sawByokErrorFrame && /error/i.test(text)) {
      sawByokErrorFrame = true;
    }
    return sawByokErrorFrame
      ? redactByokSseTextIfError(text, channel, redactExtra, true)
      : text;
  };

  let logged = false;
  const finalizeStream = (outcome: RequestOutcome, rawErrorSummary = '') => {
    if (logged) return;
    logged = true;
    clearAllTimers();
    releaseSlot();
    releaseKeySlot();
    const errorSummary = rawErrorSummary
      ? redactChannelErrorText(rawErrorSummary, channel, redactExtra)
      : '';

    try {
      const rawUpstreamUsage = observer ? observer.usage : adapter!.getUsage();
      const platformOutputTokens = observer
        ? observer.getPlatformOutputTokens()
        : adapter!.getPlatformOutputTokens();

      let usage = rawUpstreamUsage;
      let usageAuditStatus: UsageAuditStatus = 'verified_ok';

      if (
        outcome === 'success' ||
        outcome === 'failover_success' ||
        outcome === 'client_aborted' ||
        outcome === 'stream_interrupted'
      ) {
        const audit = auditAndReconcileUsage({
          upstreamUsage: rawUpstreamUsage,
          platformInputTokens,
          platformOutputTokens,
          upstreamModel: upstreamModel || requestModel,
          sourceType: channel.sourceType,
          channelReputationScore: channel.reputationScore,
          maxCompletionTokens,
          upstreamReasoningTokens: rawUpstreamUsage.reasoningTokens,
          settings: verificationSettings,
        });
        usage = audit.settledUsage;
        usageAuditStatus = audit.status;
      }

      if (outcome === 'success' || outcome === 'failover_success') {
        deps.runtime.markSuccess(channel.id);
        deps.runtime.recordChannelLatency(channel.id, firstChunkLatencyMs);
        deps.usagePoller?.triggerAsyncRefresh(channel, 180_000);
        if (shouldWriteSticky) {
          deps.runtime.setStickyChannel(fingerprint, channel.id, stickyTtlSeconds);
        }
        deps.mysteryShopper?.maybeScheduleCompanionProbe(channel);
        if (channel.sourceType === 'subscription_relay') {
          if (fingerprint) {
            deps.runtime.touchSubscriptionSession(
              channel.id,
              fingerprint,
              channel.protectionPolicy.sessionIdleReleaseSec,
            );
          }
          recordSubscriptionUsageAndPacing({
            deps,
            channel,
            usage,
            requestModel,
            upstreamModel,
            settings,
          });
        }
      } else if (outcome === 'client_aborted') {
        // Audit Fix #1: retain sticky binding on client_aborted so prefilled KV cache hits next turn
        if (channel.sourceType === 'subscription_relay') {
          recordSubscriptionUsageAndPacing({
            deps,
            channel,
            usage,
            requestUnits: 0,
            requestModel,
            upstreamModel,
            settings,
          });
        }
      } else if (outcome === 'stream_interrupted') {
        deps.runtime.markFailure(channel.id, {
          statusCode: 502,
          error: errorSummary || 'Upstream stream interrupted',
        });
        if (channel.sourceType === 'self_hosted') {
          deps.runtime.recordSelfHostedError(channel, 502);
        }
      }

      const isOk = outcome === 'success' || outcome === 'failover_success';
      const finalStatusCode =
        outcome === 'client_aborted'
          ? 499
          : outcome === 'stream_interrupted'
            ? 502
            : 200;

      attemptTrace.push({
        attempt: attempts,
        channelId: channel.id,
        channelName: channel.name,
        upstreamProtocol,
        upstreamModel,
        statusCode: finalStatusCode,
        latencyMs: firstChunkLatencyMs,
        ok: isOk,
        error: isOk ? '' : errorSummary,
      });
      const actualStreamQuote = quoteCandidateChannelForRequest({
        db: deps.db,
        channel,
        compoundMultiplier: effectiveCompoundMultiplier,
        apiKeyMultiplier: 1,
        requestModel,
        upstreamModel,
        inputTokens: usage.inputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        outputTokens: usage.outputTokens,
        settings,
        responseHeaders: upstreamResponseHeaders ?? null,
        now: Date.now(),
      });
      updateProxySettlementContext(requestId, {
        servedBillingSource: actualStreamQuote.billingSource,
        servedPriceVersion: actualStreamQuote.priceVersion,
        servedChannelOverrideCostMicroCny:
          actualStreamQuote.billingSource !== 'model_pricing' &&
          actualStreamQuote.sellable
            ? actualStreamQuote.microCny
            : null,
      });
      recordLog({
        channelId: entryChannel.id,
        servedChannelId: channel.id,
        underlyingMerchantId: channel.ownerMerchantId,
        channelSnapshot,
        upstreamProtocol,
        translated,
        upstreamModel,
        statusCode: finalStatusCode,
        outcome,
        attempts,
        stickyHit,
        ttftMs,
        usage,
        platformInputTokens,
        platformOutputTokens,
        usageAuditStatus,
        errorSummary,
        attemptTrace,
      });
      const legacyStreamEst = computeSampleCost(
        {
          createdAt: Date.now(),
          inputTokens: usage.inputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          outputTokens: usage.outputTokens,
          tier: channel.tier,
          sourceType: channel.sourceType,
          requestModel,
          upstreamModel,
        },
        settings.modelPricing,
      );
      recordAttemptShadowCost({
        db: deps.db,
        requestId,
        attemptNo: attempts,
        channel,
        requestModel,
        upstreamModel,
        stream: true,
        inputTokens: usage.inputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        outputTokens: usage.outputTokens,
        responseHeaders: upstreamResponseHeaders ?? null,
        legacyBilledMicroCny: Math.round(
          legacyStreamEst.estimatedPaygCostCny * effectiveCompoundMultiplier * 1_000_000,
        ),
        streamInterruptedWithoutUsage:
          (outcome === 'stream_interrupted' || outcome === 'client_aborted') &&
          usage.inputTokens <= 0 &&
          usage.outputTokens <= 0,
      });
      if (usageAuditStatus === 'inflation_flagged') {
        const strike = deps.repo.recordTokenInflationStrike({
          channelId: channel.id,
          merchantId: channel.ownerMerchantId,
          requestId,
        });
        if (strike.struck) {
          notifyChannelInflationPaused(
            resolvePlatformNotifier(deps.notifier, channel.id),
            {
            channelId: channel.id,
            channelName: channel.name,
            merchantId: channel.ownerMerchantId,
            strikeCount: strike.hourlyCount,
          });
        }
      }
    } finally {
      params.releaseMerchantInFlight();
      if (params.releasePendingReservation) {
        params.releasePendingReservation();
      } else if (reservationId) {
        deps.runtime.releasePendingCost(reservationId);
      }
    }
  };

  let pendingFirstChunk: Uint8Array | null = params.firstChunk;
  let streamFinished = false;

  const abortAndCloseStream = (reason: string, outcome: RequestOutcome) => {
    if (streamFinished) return;
    streamFinished = true;
    clearAllTimers();
    upstreamController.abort(reason);
    void reader.cancel().catch(() => {});
    finalizeStream(outcome, reason);
    const err = new Error(reason);
    try {
      streamController?.error(err);
    } catch {
      try {
        streamController?.close();
      } catch {
        // Ignore already closed/errored controller
      }
    }
    const outgoing = params.outgoing;
    if (outgoing) {
      try {
        const sock = outgoing.socket;
        if (sock && !sock.destroyed) {
          if (typeof sock.resetAndDestroy === 'function') {
            try {
              sock.resetAndDestroy();
            } catch {
              sock.destroy?.(err);
            }
          } else {
            sock.destroy?.(err);
          }
        } else if (!outgoing.destroyed) {
          outgoing.destroy?.(err);
        }
      } catch {
        // Ignore socket teardown errors
      }
    }
  };

  const armWriteBackpressureTimer = () => {
    if (streamFinished || effectiveWriteTimeoutMs <= 0) {
      clearWriteBackpressureTimer();
      return;
    }
    if (useSharedWrite && watchdog) {
      watchdog.writeDeadlineAt = Date.now() + effectiveWriteTimeoutMs;
      return;
    }
    clearWriteBackpressureTimer();
    writeBackpressureTimer = setTimeout(() => {
      abortAndCloseStream(
        `Downstream SSE write backpressure timeout (${effectiveWriteTimeoutMs}ms)`,
        'client_aborted',
      );
    }, effectiveWriteTimeoutMs);
    writeBackpressureTimer.unref?.();
  };

  const checkStreamBudgetLease = (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): boolean => {
    if (!tryExtendStreamLease) return true;
    const rawUsage = observer ? observer.usage : adapter!.getUsage();
    // Use non-flushing observed char count during streaming so we never split
    // rolling BPE chunk boundaries mid-stream; exact BPE tokenization runs at finalize.
    const observedChars = observer
      ? observer.getObservedOutputChars()
      : adapter!.getObservedOutputChars();
    const estOutFromChars = observedChars > 0 ? Math.ceil(observedChars / 3) : 0;
    const observedOutputTokens = Math.max(
      rawUsage.outputTokens || 0,
      estOutFromChars,
    );
    const lease = tryExtendStreamLease({
      observedOutputTokens,
      actualUpstreamModel: upstreamModel || requestModel,
      compoundMultiplier: effectiveCompoundMultiplier,
      isByokChannel:
        isOrgByokChannelId(entryChannel.id) || isOrgByokChannelId(channel.id),
    });
    if (lease.ok) return true;

    streamFinished = true;
    clearAllTimers();
    upstreamController.abort(lease.reason);
    void reader.cancel().catch(() => {});
    try {
      controller.enqueue(
        encoder.encode(formatSseProtocolError(clientProtocol, lease.reason)),
      );
    } catch {
      // Ignore enqueue errors on closed stream
    }
    finalizeStream('client_aborted', lease.reason);
    try {
      controller.close();
    } catch {
      // Ignore already closed stream
    }
    return false;
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (watchdog) {
        registerStreamWatchdog(watchdog);
      }
      if (effectiveMaxDurationMs > 0) {
        if (useSharedMax && watchdog) {
          watchdog.maxDeadlineAt = Date.now() + effectiveMaxDurationMs;
        } else {
          maxDurationTimer = setTimeout(() => {
            abortAndCloseStream(
              `SSE stream exceeded maximum lifetime (${effectiveMaxDurationMs}ms)`,
              'client_aborted',
            );
          }, effectiveMaxDurationMs);
          maxDurationTimer.unref?.();
        }
      }
      if (pendingFirstChunk && observer && !sseRestorer) {
        const chunk = pendingFirstChunk;
        pendingFirstChunk = null;
        controller.enqueue(redactOutBytes(chunk));
        if (!isPureSseCommentBytes(chunk, observer)) {
          observer.trackDecodedBytes(chunk);
          observer.observe(decoder.decode(chunk, { stream: true }));
        }
        if (!checkStreamBudgetLease(controller)) return;
      }
      armWriteBackpressureTimer();
    },
    async pull(controller) {
      clearWriteBackpressureTimer();
      if (streamFinished) return;
      try {
        if (pendingFirstChunk) {
          const chunk = pendingFirstChunk;
          pendingFirstChunk = null;
          if (observer) {
            observer.trackDecodedBytes(chunk);
            const decodedFirst = decoder.decode(chunk, { stream: true });
            observer.observe(decodedFirst);
            if (sseRestorer) {
              const restored = sseRestorer.push(decodedFirst);
              if (restored) {
                controller.enqueue(encoder.encode(redactOutText(restored)));
                if (!checkStreamBudgetLease(controller)) return;
                armWriteBackpressureTimer();
                return;
              }
            } else {
              controller.enqueue(redactOutBytes(chunk));
              if (!checkStreamBudgetLease(controller)) return;
              armWriteBackpressureTimer();
              return;
            }
          } else {
            const firstOut = adapter!.transform(
              decoder.decode(chunk, { stream: true }),
            );
            const finalFirst = sseRestorer
              ? firstOut
                ? sseRestorer.push(firstOut)
                : ''
              : firstOut;
            if (finalFirst) {
              controller.enqueue(encoder.encode(redactOutText(finalFirst)));
              if (!checkStreamBudgetLease(controller)) return;
              armWriteBackpressureTimer();
              return;
            }
          }
          if (!checkStreamBudgetLease(controller)) return;
        }

        while (true) {
          resetIdleTimer();
          let readResult: Awaited<ReturnType<typeof reader.read>>;
          try {
            readResult = await reader.read();
          } finally {
            clearIdleTimer();
          }
          const { value, done } = readResult;
          if (streamFinished) return;
          if (done) {
            if (clientSignal.aborted) {
              streamFinished = true;
              finalizeStream('client_aborted', 'Client disconnected');
              try {
                controller.close();
              } catch {
                // Ignore already closed stream
              }
              return;
            }
            if (upstreamController.signal.aborted) {
              streamFinished = true;
              const msg = redactChannelErrorText(
                describeErrorReason(
                  null,
                  upstreamController.signal.reason,
                  'Stream interrupted',
                ),
                channel,
                redactExtra,
              );
              const clientMsg = sanitizeClientErrorMessage(
                502,
                msg,
                exposeInternalDetails,
              );
              finalizeStream('stream_interrupted', msg);
              try {
                controller.enqueue(
                  encoder.encode(
                    formatSseProtocolError(clientProtocol, clientMsg),
                  ),
                );
              } catch {
                // Ignore enqueue errors on closed stream
              }
              try {
                controller.close();
              } catch {
                // Ignore already closed stream
              }
              return;
            }
            const rest = decoder.decode();
            if (observer) {
              if (rest) {
                observer.observe(rest);
                if (sseRestorer) {
                  const restoredRest = sseRestorer.push(rest);
                  if (restoredRest) {
                    try {
                      controller.enqueue(
                        encoder.encode(redactOutText(restoredRest)),
                      );
                    } catch {
                      // Ignore enqueue errors if downstream closed early
                    }
                  }
                }
              }
              observer.flush();
            } else {
              if (rest) {
                const out = adapter!.transform(rest);
                const finalOut = sseRestorer
                  ? out
                    ? sseRestorer.push(out)
                    : ''
                  : out;
                if (finalOut) {
                  try {
                    controller.enqueue(encoder.encode(redactOutText(finalOut)));
                  } catch {
                    // Ignore enqueue errors if downstream closed early
                  }
                }
              }
              const tail = adapter!.finish();
              const finalTail = sseRestorer
                ? tail
                  ? sseRestorer.push(tail)
                  : ''
                : tail;
              if (finalTail) {
                try {
                  controller.enqueue(encoder.encode(redactOutText(finalTail)));
                } catch {
                  // Ignore enqueue errors if downstream closed early
                }
              }
            }
            if (sseRestorer) {
              const flushed = sseRestorer.finish();
              if (flushed) {
                try {
                  controller.enqueue(encoder.encode(redactOutText(flushed)));
                } catch {
                  // Ignore enqueue errors if downstream closed early
                }
              }
            }
            streamFinished = true;
            finalizeStream(attempts > 1 ? 'failover_success' : 'success');
            try {
              controller.close();
            } catch {
              // Ignore already closed stream
            }
            return;
          }

          if (value && value.byteLength > 0) {
            if (observer) {
              if (!sseRestorer) {
                controller.enqueue(redactOutBytes(value));
                if (!isPureSseCommentBytes(value, observer)) {
                  observer.trackDecodedBytes(value);
                  observer.observe(decoder.decode(value, { stream: true }));
                }
                if (!checkStreamBudgetLease(controller)) return;
                armWriteBackpressureTimer();
                return;
              }
              observer.trackDecodedBytes(value);
              const decodedChunk = decoder.decode(value, { stream: true });
              observer.observe(decodedChunk);
              const restored = sseRestorer.push(decodedChunk);
              if (restored) {
                controller.enqueue(encoder.encode(redactOutText(restored)));
                if (!checkStreamBudgetLease(controller)) return;
                armWriteBackpressureTimer();
                return;
              }
            } else {
              const out = adapter!.transform(
                decoder.decode(value, { stream: true }),
              );
              const finalOut = sseRestorer
                ? out
                  ? sseRestorer.push(out)
                  : ''
                : out;
              if (finalOut) {
                controller.enqueue(encoder.encode(redactOutText(finalOut)));
                if (!checkStreamBudgetLease(controller)) return;
                armWriteBackpressureTimer();
                return;
              }
            }
            if (!checkStreamBudgetLease(controller)) return;
          }
        }
      } catch (err) {
        if (streamFinished) return;
        streamFinished = true;
        const aborted = clientSignal.aborted;
        const msg = redactChannelErrorText(
          describeErrorReason(
            err,
            upstreamController.signal.reason,
            'Stream interrupted',
          ),
          channel,
          redactExtra,
        );
        const clientMsg = sanitizeClientErrorMessage(
          502,
          msg,
          exposeInternalDetails,
        );
        finalizeStream(
          aborted ? 'client_aborted' : 'stream_interrupted',
          aborted ? 'Client disconnected' : msg,
        );
        if (!aborted) {
          try {
            controller.enqueue(
              encoder.encode(formatSseProtocolError(clientProtocol, clientMsg)),
            );
          } catch {
            // Ignore enqueue errors on closed stream
          }
        }
        try {
          controller.close();
        } catch {
          // Ignore already closed stream
        }
      }
    },
    async cancel() {
      streamFinished = true;
      clearAllTimers();
      upstreamController.abort('Client closed stream');
      finalizeStream('client_aborted', 'Client closed stream');
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel errors
      }
    },
  });
}
