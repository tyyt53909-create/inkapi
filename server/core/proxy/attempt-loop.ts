import type { Context } from 'hono';
import type {
  AttemptTraceItem,
  ChannelBillingSnapshot,
  ChannelRecord,
  RequestOutcome,
} from '../../db/repositories.js';
import {
  emptyUsage,
  extractUsageFromPayload,
} from '../../protocols/translator.js';
import { classifyUpstreamError } from '../error-classifier.js';
import { resolveOpenCodeSessionId } from '../fingerprint.js';
import { notifyChannelInflationPaused } from '../marketplace-alerts.js';
import { formatSafeHeaderModelValue } from '../model-aliases.js';
import type { ChannelProtocol } from '../presets.js';
import { isFixedCostSource } from '../pricing.js';
import { PrivacyRedactionSession } from '../privacy-redaction.js';
import {
  filterResolvedEntriesForModel,
  resolveChannelUpstreamModel,
  selectUpstreamProtocol,
  type RoutePlan,
} from '../router.js';
import { parseRetryAfterMs } from '../runtime-state.js';
import { isOllamaModelLoaded } from '../self-hosted-poller.js';
import { shouldAllowPrivateNetworkForChannel } from '../ssrf.js';
import { countResponseOutputTokens } from '../token-counter.js';
import { buildUpstreamHeaders, buildUpstreamUrl } from '../upstream.js';
import {
  UpstreamResponseTooLargeError,
  createNodeReadableChunkReader,
  getRawUpstreamStream,
  readResponseTextLimited,
  readResponseTextStrict,
  upstreamRequest,
} from '../upstream-fetch.js';
import {
  auditAndReconcileUsage,
  type UsageAuditStatus,
} from '../usage-auditor.js';
import {
  estimatePendingCostCny,
  type PreparedProxyContext,
} from './auth-budget.js';
import {
  extractUpstreamErrorDetails,
  redactSensitiveUpstreamErrorText,
  resolveFlashErrorGuide,
  sanitizeUpstreamErrorType,
} from './error-guide.js';
import {
  buildProxySuccessHeaders,
  describeErrorReason,
  formatProtocolError,
  isRetryableStatus,
  sanitizeClientErrorMessage,
  sleepWithAbort,
  summarizeErrorText,
  type ProxyDeps,
} from './headers.js';
import {
  hasNonByokAttempt,
  redactChannelErrorText,
  redactFake200ErrorPayload,
  resolvePlatformNotifier,
} from './upstream-error-redact.js';
import { evaluateOrgPlatformFailoverCandidate } from '../orgs/proxy-hooks.js';
import {
  buildUpstreamPayload,
  convertNonStreamResponse,
} from './routing-phase.js';
import { handleSubscriptionRelayUpstreamError } from './subscription-error-shield.js';
import { sanitizeUpstreamParams } from './param-sanitizer.js';
import {
  injectAnthropicPromptCache,
  selectPromptCacheAffinityApiKey,
} from './prompt-cache-injector.js';
import { applyReasoningSuffixToUpstreamBody } from './reasoning-suffix.js';
import {
  createProxySseStream,
  recordSubscriptionUsageAndPacing,
} from './stream-finalize.js';
import {
  buildExhaustedAttemptsErrorResponse,
  buildNonStreamSuccessResponse,
  evaluateAttemptFailoverGuard,
  recordAttemptCatchFailure,
  type FailoverPolicyError,
} from './attempt-billing-helpers.js';
import {
  resolveStrictestFailoverPolicy,
  type CandidatePriceQuote,
} from '../billing-v019/settlement-engine.js';
import { resolveCallerPlanTierContext } from '../router/tier-gate.js';

export interface AttemptLoopParams {
  c: Context;
  clientProtocol: ChannelProtocol;
  deps: ProxyDeps;
  ctx: PreparedProxyContext;
  fingerprint: string;
  plan: RoutePlan;
  routeGroupName?: string | null;
  pinnedChannelName?: string | null;
  reservationId: string;
  releasePendingReservation: () => void;
  onHandoffToStream: () => void;
}

export async function executeUpstreamAttemptLoop(
  params: AttemptLoopParams,
): Promise<Response> {
  const {
    c,
    clientProtocol,
    deps,
    ctx,
    fingerprint,
    plan,
    routeGroupName = null,
    pinnedChannelName = null,
    reservationId,
    releasePendingReservation,
    onHandoffToStream,
  } = params;
  const {
    startTime,
    requestId,
    settings,
    requestModel,
    isStream,
    effectiveBody,
    fallbackInputTokens,
    rawMaxCompletion,
    allChannels,
    eligibleEntries,
    exposeInternalChannelHeader,
    reserveCostCny,
    recordLog,
    releaseKeySlot,
  } = ctx;

  // 7. Attempt routing with pre-first-byte failover (plus intra-channel multi-key rotation)
  const configuredAttemptCap = routeGroupName
    ? Math.max(settings.maxFailoverAttempts, 6)
    : settings.maxFailoverAttempts;
  let maxAttempts = Math.min(configuredAttemptCap, plan.candidates.length);
  const maxIntraChannelKeyExtraAttempts = 2;
  let intraChannelKeyRetriesUsed = 0;
  const triedKeyIndicesByChannel = new Map<string, Set<number>>();
  const modelPool = filterResolvedEntriesForModel(
    eligibleEntries,
    ctx.routableModel || requestModel,
    settings,
  );
  const hasFixedCostPool = modelPool.some(
    (entry) =>
      isFixedCostSource(entry.physicalChannel) &&
      selectUpstreamProtocol(entry.physicalChannel, clientProtocol) !== null,
  );
  const attemptTrace: AttemptTraceItem[] = [];
  // OTel attempt span per upstream try (fallback retries included).
  const pushAttemptSpan = (attemptNumber: number, start: number) => {
    const now = Date.now();
    ctx.spans.push({
      name: `attempt-${Math.max(0, attemptNumber - 1)}`,
      startMs: start,
      endMs: Math.max(start, now),
    });
  };
  let attempts = 0;
  let lastErrorStatus = 502;
  let lastErrorSummary = 'All upstream attempts failed.';
  let lastEntryChannel: ChannelRecord | null = null;
  let lastPhysicalChannel: ChannelRecord | null = null;
  let lastChannelSnapshot: ChannelBillingSnapshot | null = null;
  let lastUpstreamProtocol: ChannelProtocol = clientProtocol;
  let lastUpstreamModel = '';
  let lastTranslated = false;

  const notifyFallbackIfNeeded = (channel: ChannelRecord) => {
    if (hasFixedCostPool && !isFixedCostSource(channel)) {
      resolvePlatformNotifier(deps.notifier, channel.id)?.notify({
        event: 'fallback_tier',
        title: `流量已切入按量兜底（Tier ${channel.tier}）`,
        message: `模型 ${requestModel} 已路由至兜底渠道「${channel.name}」`,
        dedupeKey: `fallback_tier:${channel.id}`,
        details: {
          requestModel,
          channelId: channel.id,
          channelName: channel.name,
          tier: channel.tier,
        },
      });
    }
  };

  const clientSignal = c.req.raw.signal;
  const serializedPayloadCache = new Map<
    string,
    { json: string; cacheInjectedCount: number }
  >();
  let sharedPrivacySession: PrivacyRedactionSession | null = null;
  let sharedRedactedBody: Record<string, unknown> | null = null;
  let preserveStickyOnOverflow = false;
  let ownOrgLeaseMicro = ctx.orgReservedCostMicro ?? 0;

  // v0.19 M4: Request-level comparable quote baseline, failover price protection & GPU slot user key
  const slotUserKey =
    ctx.apiKeyRecord.ownerUserId ||
    ctx.apiKeyRecord.memberId ||
    ctx.apiKeyRecord.id;
  const effectiveFailoverPolicy =
    ctx.failoverPolicy ?? resolveStrictestFailoverPolicy({});
  const effectiveTierCtx =
    ctx.tierCtx ??
    resolveCallerPlanTierContext({
      db: deps.db,
      ownerUserId: ctx.apiKeyRecord.ownerUserId,
      walletMemberId: ctx.member?.id ?? ctx.apiKeyRecord.memberId,
      walletSpendableMicro: null,
      now: startTime,
    });
  const comparableQuoteOutputTokens = Math.max(
    1,
    isStream &&
      ctx.initialReservedOutputTokens !== undefined &&
      ctx.initialReservedOutputTokens > 0
      ? ctx.initialReservedOutputTokens
      : (rawMaxCompletion ?? ctx.initialReservedOutputTokens ?? 512),
  );
  let firstCandidatePhysicalChannelId = '';
  let firstCandidateQuote: CandidatePriceQuote | null = null;
  let lastFailoverPolicyError: FailoverPolicyError | null = null;

  for (let idx = 0; idx < plan.candidates.length; idx += 1) {
    const candidate = plan.candidates[idx]!;
    if (attempts >= maxAttempts) break;
    const entryChannel = candidate.entryChannel;
    const physicalChannel = candidate.physicalChannel;
    const isStickyCandidate = Boolean(fingerprint) && candidate.stickyHit;
    const resolvedUpstreamModel =
      candidate.resolvedUpstreamModel ||
      resolveChannelUpstreamModel(
        physicalChannel,
        ctx.routableModel || requestModel,
      );

    // v0.19 M4: Compare candidate quote under identical (input, cache=0, maxOut) & re-verify entitlements
    const guard = evaluateAttemptFailoverGuard({
      db: deps.db,
      requestId,
      idx,
      attempts,
      candidate,
      physicalChannel,
      resolvedUpstreamModel,
      routableModel: ctx.routableModel || requestModel,
      apiKeyMultiplier: ctx.apiKeyRecord.priceMultiplier,
      fallbackInputTokens,
      comparableQuoteOutputTokens,
      requestUnits: ctx.requestUnits,
      settings,
      planApplicable: Boolean(ctx.planApplicable),
      startTime,
      effectiveFailoverPolicy,
      effectiveTierCtx,
      authorizedMaxCreditsMicro: ctx.authorizedMaxCreditsMicro ?? null,
      isRoutingGroup: Boolean(routeGroupName),
      firstCandidateQuote,
      firstCandidatePhysicalChannelId,
      attemptTrace,
    });
    firstCandidateQuote = guard.firstCandidateQuote;
    firstCandidatePhysicalChannelId = guard.firstCandidatePhysicalChannelId;
    if (!guard.allowed) {
      lastFailoverPolicyError = guard.policyError;
      continue;
    }
    if (clientSignal.aborted) {
      recordLog({
        channelId: lastEntryChannel?.id ?? entryChannel.id,
        servedChannelId: lastPhysicalChannel?.id ?? physicalChannel.id,
        underlyingMerchantId:
          lastPhysicalChannel?.ownerMerchantId ??
          physicalChannel.ownerMerchantId,
        upstreamProtocol: candidate.upstreamProtocol,
        translated: candidate.translated,
        upstreamModel: resolvedUpstreamModel,
        statusCode: 499,
        outcome: 'client_aborted',
        attempts,
        stickyHit: candidate.stickyHit,
        errorSummary: 'Client aborted before upstream response',
        attemptTrace,
      });
      return new Response(null, { status: 499 });
    }

    const orgFailover = evaluateOrgPlatformFailoverCandidate({
      db: deps.db, runtime: deps.runtime, apiKeyRecord: ctx.apiKeyRecord, orgByokStrategy: ctx.orgByokStrategy,
      entryChannelId: entryChannel.id, physicalChannelId: physicalChannel.id, clientProtocol, isStream,
      body: ctx.body, baseEffectiveBody: effectiveBody, baseNonStreamMaxOutputCap: ctx.nonStreamMaxOutputCap,
      startTime, fallbackInputTokens, requestUnits: ctx.requestUnits, resolvedUpstreamModel,
      routableModel: ctx.routableModel || requestModel, settings, compoundMultiplier: candidate.compoundMultiplier,
      reasoningSuffix: ctx.reasoningSuffix, orgLeaseId: ctx.orgLeaseId, ownOrgLeaseMicro,
      onLeaseExtended: (added) => { ownOrgLeaseMicro += added; },
    });
    if (!orgFailover.ok) {
      recordLog({
        channelId: entryChannel.id, servedChannelId: physicalChannel.id, underlyingMerchantId: physicalChannel.ownerMerchantId,
        upstreamProtocol: candidate.upstreamProtocol, translated: candidate.translated, upstreamModel: resolvedUpstreamModel,
        statusCode: orgFailover.status, outcome: 'error', attempts, stickyHit: candidate.stickyHit,
        errorSummary: orgFailover.message, attemptTrace,
      });
      return formatProtocolError(clientProtocol, orgFailover.status, orgFailover.errorCode, orgFailover.message);
    }

    if (physicalChannel.sourceType === 'subscription_relay') {
      const policy = physicalChannel.protectionPolicy;
      const hasSameOrBetterTierFallback =
        idx + 1 < plan.candidates.length &&
        plan.candidates[idx + 1]!.physicalChannel.tier <= physicalChannel.tier;
      const maxWaitMs = hasSameOrBetterTierFallback
        ? policy.maxInlineWaitMs
        : Math.min(
            5_000,
            Math.max(2_500, policy.minIntervalMs + policy.jitterMs),
          );
      const reservation = deps.runtime.reservePacingWaitMs(
        physicalChannel.id,
        policy,
        maxWaitMs,
        Date.now(),
      );
      if (!reservation.allowed) {
        if (isStickyCandidate) {
          preserveStickyOnOverflow = true;
        }
        continue;
      }
      if (reservation.waitMs > 0) {
        const waitedOk = await sleepWithAbort(reservation.waitMs, clientSignal);
        if (!waitedOk) {
          recordLog({
            channelId: entryChannel.id,
            servedChannelId: physicalChannel.id,
            underlyingMerchantId: physicalChannel.ownerMerchantId,
            upstreamProtocol: candidate.upstreamProtocol,
            translated: candidate.translated,
            upstreamModel: resolvedUpstreamModel,
            statusCode: 499,
            outcome: 'client_aborted',
            attempts,
            stickyHit: candidate.stickyHit,
            errorSummary: 'Client aborted during pacing wait',
            attemptTrace,
          });
          return new Response(null, { status: 499 });
        }
      }
    }

    const effectiveMax = deps.runtime.getEffectiveMaxConcurrency(
      physicalChannel,
    );
    const acquired = deps.runtime.tryAcquire(
      physicalChannel.id,
      effectiveMax,
      physicalChannel.rpmLimit,
      Date.now(),
      { allowElasticStickySlot: candidate.allowElasticSlot },
    );
    if (!acquired) {
      if (isStickyCandidate) {
        preserveStickyOnOverflow = true;
      }
      continue;
    }

    // v0.19 M4: Atomically reserve physical GPU active-user slot right before this attempt.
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
    const merchantLiabilityCny =
      reserveCostCny > 0
        ? reserveCostCny
        : estimatePendingCostCny({
            now: startTime,
            fallbackInputTokens,
            body: effectiveBody,
            requestModel,
            modelPricing: settings.modelPricing,
            priceMultiplier: 1,
            merchantMultiplier: candidate.compoundMultiplier,
          });
    const releaseMerchantInFlight = deps.runtime.acquireMerchantInFlight(
      candidate.chainChannels.map((ch) => ch.ownerMerchantId),
      merchantLiabilityCny,
    );
    const upstreamController = new AbortController();
    const onClientAbort = () => upstreamController.abort('Client disconnected');
    let firstByteTimer: ReturnType<typeof setTimeout> | null = null;
    let released = false;
    let slotHandedToStream = false;
    const releaseSlot = () => {
      if (!released) {
        released = true;
        deps.runtime.release(physicalChannel.id);
      }
      if (firstByteTimer) {
        clearTimeout(firstByteTimer);
        firstByteTimer = null;
      }
      clientSignal.removeEventListener('abort', onClientAbort);
    };

    try {
      attempts += 1;
      lastEntryChannel = entryChannel;
      lastPhysicalChannel = physicalChannel;
      lastChannelSnapshot = channelSnapshot;
      lastUpstreamProtocol = candidate.upstreamProtocol;
      lastUpstreamModel = resolvedUpstreamModel;
      lastTranslated = candidate.translated;

      const shouldWriteSticky =
        Boolean(fingerprint) &&
        !candidate.preserveExistingSticky &&
        !preserveStickyOnOverflow;
      const lockStickyAndSession = () => {
        if (shouldWriteSticky) {
          deps.runtime.setStickyChannel(
            fingerprint,
            candidate.channel.id,
            settings.stickyTtlSeconds,
          );
        }
        if (
          fingerprint &&
          candidate.channel.sourceType === 'subscription_relay'
        ) {
          deps.runtime.touchSubscriptionSession(
            candidate.channel.id,
            fingerprint,
            candidate.channel.protectionPolicy.sessionIdleReleaseSec,
          );
        }
      };

      const url = buildUpstreamUrl(
        candidate.channel,
        candidate.upstreamProtocol,
        candidate.upstreamProtocol === 'gemini'
          ? { model: resolvedUpstreamModel, stream: isStream }
          : undefined,
      );
      let triedKeySet = triedKeyIndicesByChannel.get(candidate.channel.id);
      if (!triedKeySet) {
        triedKeySet = new Set<number>();
        triedKeyIndicesByChannel.set(candidate.channel.id, triedKeySet);
      }
      const selectedKey = selectPromptCacheAffinityApiKey({
        channel: candidate.channel,
        upstreamProtocol: candidate.upstreamProtocol,
        fingerprint,
        keyPool: deps.runtime.keyPool,
        now: Date.now(),
        triedKeySet,
      });
      triedKeySet.add(selectedKey.keyIndex);
      const effectiveChannelSpec: ChannelRecord =
        selectedKey.poolSize > 0
          ? { ...candidate.channel, apiKey: selectedKey.apiKey }
          : candidate.channel;

      const openCodeSession = resolveOpenCodeSessionId(
        c.req.header('x-opencode-session'),
        fingerprint,
      );
      const selfHostedSessionId =
        c.req.header('x-session-id')?.trim() ||
        (fingerprint ? resolveOpenCodeSessionId(null, fingerprint) : undefined);
      const headers = buildUpstreamHeaders(
        effectiveChannelSpec,
        candidate.upstreamProtocol,
        {
          'anthropic-version': c.req.header('anthropic-version'),
          'anthropic-beta': c.req.header('anthropic-beta'),
          'x-opencode-session': openCodeSession,
          'x-session-id': selfHostedSessionId,
          'user-agent': c.req.header('user-agent'),
        },
      );
      const injectKeepWarm =
        candidate.channel.sourceType === 'self_hosted' &&
        candidate.channel.keepWarm &&
        candidate.upstreamProtocol === 'openai-chat';
      const shouldRedactForCandidate =
        settings.privacyRedaction.enabled &&
        !(
          settings.privacyRedaction.skipSelfHosted &&
          physicalChannel.sourceType === 'self_hosted'
        );
      let activePrivacySession: PrivacyRedactionSession | null = null;
      const candidateEffectiveBody = orgFailover.body;
      let bodyForUpstream = candidateEffectiveBody;
      if (shouldRedactForCandidate) {
        if (!sharedPrivacySession) {
          sharedPrivacySession = new PrivacyRedactionSession(
            settings.privacyRedaction,
          );
          sharedRedactedBody = sharedPrivacySession.redactPayload(effectiveBody);
        }
        activePrivacySession = sharedPrivacySession;
        bodyForUpstream =
          candidateEffectiveBody === effectiveBody
            ? (sharedRedactedBody ?? candidateEffectiveBody)
            : activePrivacySession.redactPayload(candidateEffectiveBody);
      }
      const removeParamsKey = physicalChannel.removeParams?.length
        ? `:rp=${physicalChannel.removeParams.join(',')}`
        : '';
      const canAutoInjectPromptCache =
        candidate.upstreamProtocol === 'anthropic' &&
        physicalChannel.promptCacheInjectMode === 'auto_inject' &&
        settings.stickyTtlSeconds > 0 &&
        shouldWriteSticky;
      const cacheInjectKey = canAutoInjectPromptCache ? ':aci' : '';
      const payloadCacheKey = `${candidate.upstreamProtocol}:${resolvedUpstreamModel}${injectKeepWarm ? ':kw' : ''}${shouldRedactForCandidate ? ':pr' : ''}${removeParamsKey}${cacheInjectKey}${orgFailover.cacheKeySuffix}`;
      let cachedPayload = serializedPayloadCache.get(payloadCacheKey);
      if (cachedPayload === undefined) {
        let upstreamBody = applyReasoningSuffixToUpstreamBody(
          buildUpstreamPayload(clientProtocol, candidate.upstreamProtocol, bodyForUpstream, resolvedUpstreamModel),
          candidate.upstreamProtocol,
          ctx.reasoningSuffix,
          { maxOutputTokensCap: orgFailover.nonStreamMaxOutputCap },
        );
        upstreamBody = sanitizeUpstreamParams(upstreamBody, {
          channelRemoveParams: physicalChannel.removeParams,
          upstreamProtocol: candidate.upstreamProtocol,
          clientUserAgent: c.req.header('user-agent'),
        }).payload;
        const cacheInjectRes = injectAnthropicPromptCache(upstreamBody, {
          upstreamProtocol: candidate.upstreamProtocol,
          mode: canAutoInjectPromptCache ? 'auto_inject' : 'off',
          stickyTtlSeconds: settings.stickyTtlSeconds,
          shouldWriteSticky,
        });
        upstreamBody =
          injectKeepWarm && cacheInjectRes.payload.keep_alive === undefined
            ? { ...cacheInjectRes.payload, keep_alive: '30m' }
            : cacheInjectRes.payload;
        cachedPayload = { json: JSON.stringify(upstreamBody), cacheInjectedCount: cacheInjectRes.injectedCount };
        serializedPayloadCache.set(payloadCacheKey, cachedPayload);
      }
      const { json: serializedPayload, cacheInjectedCount } = cachedPayload;

      clientSignal.addEventListener('abort', onClientAbort, { once: true });

      const shTelemetry =
        candidate.channel.sourceType === 'self_hosted'
          ? deps.runtime.getSelfHostedTelemetry(candidate.channel.id)
          : undefined;
      const isColdOllamaNow =
        candidate.isColdOllama ||
        ((shTelemetry?.engineType === 'ollama' ||
          candidate.channel.engineType === 'ollama') &&
          isOllamaModelLoaded(
            shTelemetry,
            candidate.channel.upstreamModel,
            resolvedUpstreamModel,
          ) === false);
      const effectiveFirstByteTimeoutMs = isColdOllamaNow
        ? Math.max(settings.firstByteTimeoutMs, 120_000)
        : settings.firstByteTimeoutMs;
      firstByteTimer = setTimeout(
        () =>
          upstreamController.abort(
            `Upstream first-byte timeout (${effectiveFirstByteTimeoutMs}ms)`,
          ),
        effectiveFirstByteTimeoutMs,
      );

      const allowPrivateNetwork = shouldAllowPrivateNetworkForChannel(
        deps.repo,
        physicalChannel,
        deps.config.allowPrivateUpstreamForMerchants,
      );
      const nativePluginResp = deps.magpiePlugins
        ? await deps.magpiePlugins.dispatchNativeChannelRequest(
            physicalChannel.id,
            {
              url,
              method: 'POST',
              headers,
              body: serializedPayload,
              signal: upstreamController.signal,
              sessionId: openCodeSession || selfHostedSessionId,
              protocol: candidate.upstreamProtocol,
            },
          )
        : null;
      const upstreamResp =
        nativePluginResp ??
        (await upstreamRequest(url, {
          method: 'POST',
          headers,
          body: serializedPayload,
          signal: upstreamController.signal,
          allowPrivateNetwork,
          redirectMode: 'manual',
          maxDecompressedBytes: deps.config.maxDecompressedResponseBytes,
          preferRawSseStream: isStream,
        }));

      if (!upstreamResp.ok) {
        const errText = redactChannelErrorText(
          await readResponseTextLimited(upstreamResp, 65_536).catch(() => ''),
          physicalChannel,
          { apiKey: effectiveChannelSpec.apiKey, url },
        );
        const isBlockedRedirect =
          upstreamResp.status >= 300 && upstreamResp.status < 400;
        const effectiveErrorStatus = isBlockedRedirect
          ? 502
          : upstreamResp.status;
        const summary = isBlockedRedirect
          ? `Upstream returned unexpected redirect (${upstreamResp.status}); redirects are disabled on inference endpoints.`
          : summarizeErrorText(errText, upstreamResp.status);
        lastErrorStatus = effectiveErrorStatus;
        lastErrorSummary = summary;
        attemptTrace.push({
          attempt: attempts,
          channelId: candidate.channel.id,
          channelName: candidate.channel.name,
          upstreamProtocol: candidate.upstreamProtocol,
          upstreamModel: resolvedUpstreamModel,
          statusCode: effectiveErrorStatus,
          latencyMs: Date.now() - attemptStart,
          ok: false,
          error: summary,
        });
        pushAttemptSpan(attempts, attemptStart);

        if (isBlockedRedirect) {
          deps.runtime.markFailure(candidate.channel.id, {
            statusCode: 502,
            error: summary,
          });
          releaseSlot();
          if (idx + 1 < plan.candidates.length && attempts < maxAttempts) {
            continue;
          }
          releasePendingReservation();
          releaseKeySlot();
          recordLog({
            channelId: entryChannel.id,
            servedChannelId: physicalChannel.id,
            underlyingMerchantId: physicalChannel.ownerMerchantId,
            channelSnapshot,
            upstreamProtocol: candidate.upstreamProtocol,
            translated: candidate.translated,
            upstreamModel: resolvedUpstreamModel,
            statusCode: 502,
            outcome: 'error',
            attempts,
            stickyHit: candidate.stickyHit,
            ttftMs: Date.now() - startTime,
            errorSummary: summary,
            attemptTrace,
          });
          return formatProtocolError(
            clientProtocol,
            502,
            'upstream_redirect_blocked',
            summary,
          );
        }

        if (
          candidate.channel.sourceType === 'self_hosted' &&
          (upstreamResp.status === 429 || upstreamResp.status >= 500)
        ) {
          deps.runtime.recordSelfHostedError(
            candidate.channel,
            upstreamResp.status,
          );
        }

        const retryAfterHeaderMs = parseRetryAfterMs(
          upstreamResp.headers.get('retry-after'),
        );
        const classified = classifyUpstreamError(upstreamResp.status, errText);
        if (classified.kind === 'key_depleted') {
          deps.runtime.keyPool.markKeyDepleted(
            candidate.channel.id,
            selectedKey.keyIndex,
            selectedKey.poolSize,
            classified.reason,
          );
        }
        const isKeyScopedFailure =
          classified.shouldRetryKey ||
          upstreamResp.status === 429 ||
          upstreamResp.status === 401 ||
          upstreamResp.status === 402 ||
          upstreamResp.status === 403;
        if (isKeyScopedFailure && selectedKey.poolSize > 1) {
          const keyFail = deps.runtime.keyPool.markKeyFailure(
            candidate.channel.id,
            selectedKey.keyIndex,
            selectedKey.poolSize,
            classified.effectiveStatusForCooldown,
            retryAfterHeaderMs,
          );
          if (
            !keyFail.allKeysCooled &&
            triedKeySet.size < selectedKey.poolSize &&
            intraChannelKeyRetriesUsed < maxIntraChannelKeyExtraAttempts
          ) {
            intraChannelKeyRetriesUsed += 1;
            maxAttempts += 1;
            idx -= 1;
            releaseSlot();
            continue;
          }
        }

        // S3-D4: Subscription BanDetector & persistent quarantine shield (pre-first-byte)
        if (
          handleSubscriptionRelayUpstreamError({
            channel: candidate.channel,
            statusCode: upstreamResp.status,
            headers: upstreamResp.headers,
            errText,
            summary,
            allChannels,
            deps,
          })
        ) {
          releaseSlot();
          continue;
        }

        const hasRemainingCandidates =
          idx + 1 < plan.candidates.length && attempts < maxAttempts;
        if (
          isRetryableStatus(upstreamResp.status) ||
          classified.shouldFailoverChannel
        ) {
          if (classified.shouldCoolChannel) {
            const cd = deps.runtime.markFailure(candidate.channel.id, {
              statusCode: classified.effectiveStatusForCooldown,
              error: summary,
              retryAfterMs: retryAfterHeaderMs,
            });
            resolvePlatformNotifier(deps.notifier, candidate.channel.id)?.notify({
              event: 'channel_cooldown',
              title: `渠道进入冷却（${candidate.channel.name}）`,
              message: `${summary}（连续失败 ${cd.consecutiveFailures} 次）`,
              dedupeKey: `channel_cooldown:${candidate.channel.id}`,
              details: {
                channelId: candidate.channel.id,
                channelName: candidate.channel.name,
                statusCode: classified.effectiveStatusForCooldown,
                consecutiveFailures: cd.consecutiveFailures,
              },
            });
          }
          if (
            classified.triggerQuotaRefresh ||
            upstreamResp.status === 429 ||
            upstreamResp.status === 402 ||
            upstreamResp.status === 403
          ) {
            deps.usagePoller?.triggerAsyncRefresh(candidate.channel, 15_000);
          }
          if (classified.shouldCoolChannel || hasRemainingCandidates) {
            releaseSlot();
            continue;
          }
        }

        // Non-retryable client error (e.g. 400 / 422): do not cool down channel
        releaseSlot();
        recordLog({
          channelId: entryChannel.id,
          servedChannelId: physicalChannel.id,
          underlyingMerchantId: physicalChannel.ownerMerchantId,
          channelSnapshot,
          upstreamProtocol: candidate.upstreamProtocol,
          translated: candidate.translated,
          upstreamModel: resolvedUpstreamModel,
          statusCode: upstreamResp.status,
          outcome: 'error',
          attempts,
          stickyHit: candidate.stickyHit,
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
              secrets: [effectiveChannelSpec.apiKey, physicalChannel.apiKey],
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
                  ...(cacheInjectedCount > 0
                    ? {
                        'x-flash-studio-cache-injected':
                          String(cacheInjectedCount),
                      }
                    : {}),
                }
              : {}),
          },
          { guide },
        );
      }

      const responseContentType =
        upstreamResp.headers.get('content-type') || '';
      const upstreamIsSse =
        isStream &&
        (responseContentType.includes('text/event-stream') ||
          !responseContentType.includes('application/json'));

      // --- Non-streaming success ---
      if (!upstreamIsSse) {
        if (firstByteTimer) {
          clearTimeout(firstByteTimer);
          firstByteTimer = null;
        }
        let bodyReadTimer: ReturnType<typeof setTimeout> | null =
          settings.streamTimeoutMs > 0
            ? setTimeout(
                () =>
                  upstreamController.abort(
                    `Upstream response body timeout (${settings.streamTimeoutMs}ms)`,
                  ),
                settings.streamTimeoutMs,
              )
            : null;
        let rawText: string;
        try {
          rawText = await readResponseTextStrict(
            upstreamResp,
            deps.config.maxUpstreamResponseBytes,
          );
        } catch (readErr) {
          if (readErr instanceof UpstreamResponseTooLargeError) {
            upstreamController.abort('upstream_response_too_large');
            attemptTrace.push({
              attempt: attempts,
              channelId: candidate.channel.id,
              channelName: candidate.channel.name,
              upstreamProtocol: candidate.upstreamProtocol,
              upstreamModel: resolvedUpstreamModel,
              statusCode: 502,
              latencyMs: Date.now() - attemptStart,
              ok: false,
              error: readErr.message,
            });
            pushAttemptSpan(attempts, attemptStart);
            releaseSlot();
            releasePendingReservation();
            releaseKeySlot();
            recordLog({
              channelId: entryChannel.id,
              servedChannelId: physicalChannel.id,
              underlyingMerchantId: physicalChannel.ownerMerchantId,
              channelSnapshot,
              upstreamProtocol: candidate.upstreamProtocol,
              translated: candidate.translated,
              upstreamModel: resolvedUpstreamModel,
              statusCode: 502,
              outcome: 'error',
              attempts,
              stickyHit: candidate.stickyHit,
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
        } finally {
          if (bodyReadTimer) {
            clearTimeout(bodyReadTimer);
            bodyReadTimer = null;
          }
        }
        let parsedJson: Record<string, unknown>;
        try {
          parsedJson = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          attemptTrace.push({
            attempt: attempts,
            channelId: candidate.channel.id,
            channelName: candidate.channel.name,
            upstreamProtocol: candidate.upstreamProtocol,
            upstreamModel: resolvedUpstreamModel,
            statusCode: 502,
            latencyMs: Date.now() - attemptStart,
            ok: false,
            error: 'Upstream returned invalid JSON',
          });
          pushAttemptSpan(attempts, attemptStart);
          releaseSlot();
          deps.runtime.markFailure(candidate.channel.id, {
            statusCode: 502,
            error: 'Upstream returned invalid JSON',
          });
          lastErrorStatus = 502;
          lastErrorSummary = 'Upstream returned invalid JSON';
          continue;
        }

        const attemptLatencyMs = Date.now() - attemptStart;
        const ttftMs =
          attempts > 1 ? attemptLatencyMs : Date.now() - startTime;

        attemptTrace.push({
          attempt: attempts,
          channelId: candidate.channel.id,
          channelName: candidate.channel.name,
          upstreamProtocol: candidate.upstreamProtocol,
          upstreamModel: resolvedUpstreamModel,
          statusCode: 200,
          latencyMs: attemptLatencyMs,
          ok: true,
          error: '',
        });
        pushAttemptSpan(attempts, attemptStart);

        const rawUpstreamUsage =
          extractUsageFromPayload(candidate.upstreamProtocol, parsedJson) ??
          emptyUsage();
        const hasUpstreamErrorObject =
          parsedJson &&
          typeof parsedJson === 'object' &&
          'error' in parsedJson &&
          Boolean((parsedJson as Record<string, unknown>).error);
        if (hasUpstreamErrorObject) {
          const fake200Class = classifyUpstreamError(200, rawText);
          const hasMore =
            idx + 1 < plan.candidates.length && attempts < maxAttempts;
          if (fake200Class.shouldFailoverChannel) {
            const errSummary = summarizeErrorText(redactChannelErrorText(rawText, physicalChannel, { apiKey: effectiveChannelSpec.apiKey, url }), 200);
            lastErrorStatus = fake200Class.effectiveStatusForCooldown;
            lastErrorSummary = errSummary;
            attemptTrace.push({
              attempt: attempts,
              channelId: candidate.channel.id,
              channelName: candidate.channel.name,
              upstreamProtocol: candidate.upstreamProtocol,
              upstreamModel: resolvedUpstreamModel,
              statusCode: fake200Class.effectiveStatusForCooldown,
              latencyMs: Date.now() - attemptStart,
              ok: false,
              error: errSummary,
            });
            pushAttemptSpan(attempts, attemptStart);
            if (fake200Class.kind === 'key_depleted') {
              deps.runtime.keyPool.markKeyDepleted(
                candidate.channel.id,
                selectedKey.keyIndex,
                selectedKey.poolSize,
                fake200Class.reason,
              );
            }
            if (fake200Class.shouldRetryKey && selectedKey.poolSize > 1) {
              const keyFail = deps.runtime.keyPool.markKeyFailure(
                candidate.channel.id,
                selectedKey.keyIndex,
                selectedKey.poolSize,
                fake200Class.effectiveStatusForCooldown,
                null,
              );
              if (
                !keyFail.allKeysCooled &&
                triedKeySet.size < selectedKey.poolSize &&
                intraChannelKeyRetriesUsed < maxIntraChannelKeyExtraAttempts
              ) {
                intraChannelKeyRetriesUsed += 1;
                maxAttempts += 1;
                idx -= 1;
                releaseSlot();
                continue;
              }
            }
            if (fake200Class.shouldCoolChannel) {
              deps.runtime.markFailure(candidate.channel.id, {
                statusCode: fake200Class.effectiveStatusForCooldown,
                error: errSummary,
              });
            }
            if (fake200Class.triggerQuotaRefresh) {
              deps.usagePoller?.triggerAsyncRefresh(candidate.channel, 15_000);
            }
            if (fake200Class.shouldCoolChannel || hasMore) {
              releaseSlot();
              continue;
            }
          }
          parsedJson = redactFake200ErrorPayload(rawText, physicalChannel, {
            apiKey: effectiveChannelSpec.apiKey,
            url,
          });
        }
        const platformOutputTokens = hasUpstreamErrorObject
          ? 0
          : countResponseOutputTokens(
              candidate.upstreamProtocol,
              parsedJson,
              resolvedUpstreamModel || requestModel,
            );
        let usage = rawUpstreamUsage;
        let usageAuditStatus: UsageAuditStatus = 'verified_ok';
        if (!hasUpstreamErrorObject) {
          const audit = auditAndReconcileUsage({
            upstreamUsage: rawUpstreamUsage,
            platformInputTokens: fallbackInputTokens,
            platformOutputTokens,
            upstreamModel: resolvedUpstreamModel || requestModel,
            sourceType: candidate.channel.sourceType,
            channelReputationScore: candidate.channel.reputationScore,
            maxCompletionTokens: rawMaxCompletion,
            upstreamReasoningTokens: rawUpstreamUsage.reasoningTokens,
            settings: settings.verification,
          });
          usage = audit.settledUsage;
          usageAuditStatus = audit.status;
        }
        const rawClientPayload = convertNonStreamResponse(
          clientProtocol,
          candidate.upstreamProtocol,
          parsedJson,
          requestModel,
        );
        const clientPayload =
          activePrivacySession && activePrivacySession.canRestore
            ? activePrivacySession.restorePayload(rawClientPayload)
            : rawClientPayload;

        deps.runtime.keyPool.markKeySuccess(
          candidate.channel.id,
          selectedKey.keyIndex,
        );
        deps.runtime.markSuccess(candidate.channel.id);
        deps.runtime.recordChannelLatency(
          candidate.channel.id,
          attemptLatencyMs,
        );
        confirmGpuSlot();
        notifyFallbackIfNeeded(candidate.channel);
        deps.usagePoller?.triggerAsyncRefresh(candidate.channel, 180_000);
        lockStickyAndSession();
        deps.mysteryShopper?.maybeScheduleCompanionProbe(candidate.channel);
        recordSubscriptionUsageAndPacing({
          deps,
          channel: candidate.channel,
          usage,
          requestModel,
          upstreamModel: resolvedUpstreamModel,
          settings,
        });
        releaseSlot();

        return buildNonStreamSuccessResponse({
          deps,
          requestId,
          startTime,
          requestModel,
          routableModel: ctx.routableModel || requestModel,
          aliasedFromModel: ctx.aliasedFromModel,
          routeGroupName,
          pinnedChannelName,
          resolvedUpstreamModel,
          exposeInternalChannelHeader,
          entryChannel,
          physicalChannel,
          candidate,
          channelSnapshot,
          apiKeyMultiplier: ctx.apiKeyRecord.priceMultiplier,
          requestUnits: ctx.requestUnits,
          settings,
          planApplicable: Boolean(ctx.planApplicable),
          usage,
          fallbackInputTokens,
          platformOutputTokens,
          usageAuditStatus,
          attempts,
          ttftMs,
          attemptTrace,
          cacheInjectedCount,
          redactedCount: activePrivacySession?.redactedCount ?? 0,
          responseHeaders: upstreamResp.headers,
          responseBody: parsedJson,
          clientPayload,
          recordLog,
          releasePendingReservation,
        });
      }

      // --- Streaming SSE success ---
      const rawUpstreamStream = getRawUpstreamStream(upstreamResp);
      if (!rawUpstreamStream && !upstreamResp.body) {
        releaseSlot();
        deps.runtime.markFailure(candidate.channel.id, {
          statusCode: 502,
          error: 'Upstream stream body is empty',
        });
        lastErrorStatus = 502;
        lastErrorSummary = 'Upstream stream body is empty';
        continue;
      }

      // Keep firstByteTimer armed until the first non-empty SSE chunk arrives
      // so stalled 200 SSE responses still fail over seamlessly before replying to client.
      const reader = rawUpstreamStream
        ? createNodeReadableChunkReader(rawUpstreamStream)
        : upstreamResp.body!.getReader();
      let firstChunk: Uint8Array | null = null;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          firstChunk = value;
          break;
        }
      }

      if (!firstChunk) {
        attemptTrace.push({
          attempt: attempts,
          channelId: candidate.channel.id,
          channelName: candidate.channel.name,
          upstreamProtocol: candidate.upstreamProtocol,
          upstreamModel: resolvedUpstreamModel,
          statusCode: 502,
          latencyMs: Date.now() - attemptStart,
          ok: false,
          error: 'Upstream closed SSE stream before sending any data',
        });
        pushAttemptSpan(attempts, attemptStart);
        releaseSlot();
        deps.runtime.markFailure(candidate.channel.id, {
          statusCode: 502,
          error: 'Upstream closed SSE stream before sending any data',
        });
        lastErrorStatus = 502;
        lastErrorSummary =
          'Upstream closed SSE stream before sending any data';
        continue;
      }

      const ttftMs = Date.now() - startTime;
      const firstChunkLatencyMs = Date.now() - attemptStart;
      pushAttemptSpan(attempts, attemptStart);
      deps.runtime.keyPool.markKeySuccess(
        candidate.channel.id,
        selectedKey.keyIndex,
      );
      confirmGpuSlot();
      notifyFallbackIfNeeded(candidate.channel);
      // Audit Fix #1: lock sticky session immediately on first non-empty SSE chunk
      lockStickyAndSession();
      if (firstByteTimer) {
        clearTimeout(firstByteTimer);
        firstByteTimer = null;
      }

      // Release cached serialized payloads before returning long-lived stream
      serializedPayloadCache.clear();

      const stream = createProxySseStream({
        requestId,
        clientProtocol,
        upstreamProtocol: candidate.upstreamProtocol,
        translated: candidate.translated,
        requestModel,
        upstreamModel: resolvedUpstreamModel,
        entryChannel,
        channel: physicalChannel,
        redactExtra: { apiKey: effectiveChannelSpec.apiKey, url },
        channelSnapshot,
        attempts,
        stickyHit: candidate.stickyHit,
        ttftMs,
        firstChunkLatencyMs,
        fingerprint,
        shouldWriteSticky,
        stickyTtlSeconds: settings.stickyTtlSeconds,
        exposeInternalDetails: exposeInternalChannelHeader,
        settings,
        streamTimeoutMs: settings.streamTimeoutMs,
        writeTimeoutMs: deps.config.sseWriteTimeoutMs,
        maxDurationMs: deps.config.sseMaxDurationMs,
        compoundMultiplier: candidate.compoundMultiplier,
        tryExtendStreamLease: ctx.tryExtendStreamLease,
        platformInputTokens: fallbackInputTokens,
        maxCompletionTokens: rawMaxCompletion,
        verificationSettings: settings.verification,
        firstChunk,
        reader,
        upstreamController,
        clientSignal,
        attemptTrace,
        deps,
        recordLog,
        releaseSlot,
        releaseKeySlot,
        releaseMerchantInFlight,
        reservationId,
        releasePendingReservation,
        upstreamResponseHeaders: upstreamResp.headers,
        privacyRedaction:
          activePrivacySession && activePrivacySession.canRestore
            ? activePrivacySession
            : null,
        outgoing: (
          c.env as
            | {
                outgoing?: {
                  destroyed?: boolean;
                  destroy?: (err?: Error) => void;
                  socket?: {
                    destroyed?: boolean;
                    resetAndDestroy?: () => void;
                    destroy?: (err?: Error) => void;
                  } | null;
                };
              }
            | undefined
        )?.outgoing,
      });
      onHandoffToStream();
      slotHandedToStream = true;

      return new Response(stream, {
        status: 200,
        headers: buildProxySuccessHeaders({
          isStream: true,
          requestId,
          sourceType: physicalChannel.sourceType,
          aliasedFromModel: ctx.aliasedFromModel,
          routeGroupName,
          pinnedChannelName,
          resolvedUpstreamModel,
          requestModel,
          exposeInternalChannelHeader,
          isResale: candidate.isResale,
          entryChannelName: entryChannel.name,
          cacheInjectedCount,
          stickyHit: candidate.stickyHit,
          translated: candidate.translated,
          attempts,
          redactedCount: activePrivacySession?.redactedCount ?? 0,
        }),
      });
    } catch (err) {
      releaseSlot();
      if (clientSignal.aborted) {
        recordLog({
          channelId: entryChannel.id,
          servedChannelId: physicalChannel.id,
          underlyingMerchantId: physicalChannel.ownerMerchantId,
          channelSnapshot,
          upstreamProtocol: candidate.upstreamProtocol,
          translated: candidate.translated,
          upstreamModel: resolvedUpstreamModel,
          statusCode: 499,
          outcome: 'client_aborted',
          attempts,
          stickyHit: candidate.stickyHit,
          errorSummary: 'Client aborted request',
          attemptTrace,
        });
        return new Response(null, { status: 499 });
      }

      const caught = recordAttemptCatchFailure({
        err,
        upstreamAbortReason: upstreamController.signal.reason,
        deps,
        candidate,
        physicalChannel,
        resolvedUpstreamModel,
        attempts,
        attemptStart,
        attemptTrace,
        pushAttemptSpan,
      });
      lastErrorStatus = caught.statusCode;
      lastErrorSummary = caught.errorSummary;
      continue;
    } finally {
      if (!slotHandedToStream) {
        releaseGpuSlotReservation();
        releaseSlot();
        releaseMerchantInFlight();
      }
    }
  }

  return buildExhaustedAttemptsErrorResponse({
    clientProtocol,
    deps,
    requestModel,
    attempts,
    lastErrorStatus,
    lastErrorSummary,
    lastFailoverPolicyError,
    orgPlatformWalletDeficitMessage: ctx.orgPlatformWalletDeficitMessage,
    lastEntryChannel,
    lastPhysicalChannel,
    lastChannelSnapshot,
    lastUpstreamProtocol,
    lastTranslated,
    lastUpstreamModel,
    exposeInternalChannelHeader,
    attemptTrace,
    recordLog,
  });
}
