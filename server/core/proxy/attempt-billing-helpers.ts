import type {
  AttemptTraceItem,
  ChannelBillingSnapshot,
  ChannelRecord,
} from '../../db/repositories.js';
import type { FlashDatabase, SystemSettings } from '../../db/sqlite.js';
import type { NormalizedUsage } from '../../protocols/translator.js';
import {
  evaluateFailoverCandidate,
  quoteCandidateChannelForRequest,
  type CandidatePriceQuote,
  type EffectiveFailoverPolicy,
} from '../billing-v019/failover-policy.js';
import { recordAttemptShadowCost } from '../cost-billing/recorder.js';
import type { ChannelProtocol } from '../presets.js';
import { computeSampleCost } from '../pricing.js';
import type { RouteCandidate } from '../router.js';
import type { PlanTierAccessContext } from '../router/tier-gate.js';
import { updateProxySettlementContext } from '../subscriptions/dual-track-billing.js';
import {
  buildProxySuccessHeaders,
  describeErrorReason,
  formatProtocolError,
  sanitizeClientErrorMessage,
  type ProxyDeps,
  type ProxyLogEntry,
} from './headers.js';
import { notifyChannelInflationPaused } from '../marketplace-alerts.js';
import type { UsageAuditStatus } from '../usage-auditor.js';
import {
  hasNonByokAttempt,
  redactChannelErrorText,
  resolvePlatformNotifier,
} from './upstream-error-redact.js';

export interface FailoverPolicyError {
  status: number;
  code: string;
  message: string;
}

export function evaluateAttemptFailoverGuard(params: {
  db: FlashDatabase;
  requestId: string;
  idx: number;
  attempts: number;
  candidate: RouteCandidate;
  physicalChannel: ChannelRecord;
  resolvedUpstreamModel: string;
  routableModel: string;
  apiKeyMultiplier: number;
  fallbackInputTokens: number;
  comparableQuoteOutputTokens: number;
  requestUnits: number;
  settings: SystemSettings;
  planApplicable: boolean;
  startTime: number;
  effectiveFailoverPolicy: EffectiveFailoverPolicy;
  effectiveTierCtx: PlanTierAccessContext;
  authorizedMaxCreditsMicro: number | null;
  isRoutingGroup: boolean;
  firstCandidateQuote: CandidatePriceQuote | null;
  firstCandidatePhysicalChannelId: string;
  attemptTrace: AttemptTraceItem[];
}): {
  allowed: boolean;
  firstCandidateQuote: CandidatePriceQuote;
  firstCandidatePhysicalChannelId: string;
  policyError: FailoverPolicyError | null;
} {
  const candidateQuote = quoteCandidateChannelForRequest({
    db: params.db,
    channel: params.physicalChannel,
    compoundMultiplier: params.candidate.compoundMultiplier,
    apiKeyMultiplier: params.apiKeyMultiplier,
    requestModel: params.routableModel,
    upstreamModel: params.resolvedUpstreamModel,
    inputTokens: params.fallbackInputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: params.comparableQuoteOutputTokens,
    requestUnits: params.requestUnits,
    settings: params.settings,
    ignoreOffPeakDiscount: params.planApplicable,
    now: params.startTime,
  });

  let firstQuote = params.firstCandidateQuote;
  let firstPhysicalId = params.firstCandidatePhysicalChannelId;
  if (firstQuote === null) {
    firstQuote = candidateQuote;
    firstPhysicalId = params.physicalChannel.id;
    updateProxySettlementContext(params.requestId, {
      firstQuoteCreditsMicro: candidateQuote.creditsMicro,
    });
  }

  const failoverCheck = evaluateFailoverCandidate({
    candidateIndex: params.idx,
    policy: params.effectiveFailoverPolicy,
    firstPhysicalChannelId: firstPhysicalId,
    firstQuoteCreditsMicro: firstQuote.creditsMicro,
    candidate: params.candidate,
    candidateQuote,
    authorizedMaxCreditsMicro: params.authorizedMaxCreditsMicro,
    tierCtx: params.effectiveTierCtx,
    requestedModel: params.routableModel,
    isRoutingGroup: params.isRoutingGroup,
  });

  if (!failoverCheck.allowed) {
    const status =
      failoverCheck.errorCode === 'failover_entitlement_denied' ||
      failoverCheck.errorCode === 'failover_unauthorized_model_swap'
        ? 403
        : 402;
    params.attemptTrace.push({
      attempt: params.attempts + 1,
      channelId: params.physicalChannel.id,
      channelName: params.physicalChannel.name,
      upstreamProtocol: params.candidate.upstreamProtocol,
      upstreamModel: params.resolvedUpstreamModel,
      statusCode:
        failoverCheck.errorCode === 'failover_entitlement_denied' ? 403 : 402,
      latencyMs: 0,
      ok: false,
      error: `${failoverCheck.errorCode ?? 'failover_blocked'}: ${failoverCheck.reason}`,
    });
    return {
      allowed: false,
      firstCandidateQuote: firstQuote,
      firstCandidatePhysicalChannelId: firstPhysicalId,
      policyError: {
        status,
        code: failoverCheck.errorCode ?? 'failover_price_exceeded',
        message: failoverCheck.reason,
      },
    };
  }

  return {
    allowed: true,
    firstCandidateQuote: firstQuote,
    firstCandidatePhysicalChannelId: firstPhysicalId,
    policyError: null,
  };
}

export function bindNonStreamServedChannelQuote(params: {
  db: FlashDatabase;
  requestId: string;
  physicalChannel: ChannelRecord;
  compoundMultiplier: number;
  apiKeyMultiplier: number;
  routableModel: string;
  resolvedUpstreamModel: string;
  usage: NormalizedUsage;
  requestUnits: number;
  settings: SystemSettings;
  planApplicable: boolean;
  responseHeaders: Headers;
  responseBody: Record<string, unknown>;
}): void {
  const actualChannelQuote = quoteCandidateChannelForRequest({
    db: params.db,
    channel: params.physicalChannel,
    compoundMultiplier: params.compoundMultiplier,
    apiKeyMultiplier: params.apiKeyMultiplier,
    requestModel: params.routableModel,
    upstreamModel: params.resolvedUpstreamModel,
    inputTokens: params.usage.inputTokens,
    cacheReadTokens: params.usage.cacheReadTokens,
    cacheWriteTokens: params.usage.cacheWriteTokens,
    outputTokens: params.usage.outputTokens,
    requestUnits: params.requestUnits,
    settings: params.settings,
    ignoreOffPeakDiscount: params.planApplicable,
    responseHeaders: params.responseHeaders,
    responseBody: params.responseBody,
    now: Date.now(),
  });
  updateProxySettlementContext(params.requestId, {
    servedBillingSource: actualChannelQuote.billingSource,
    servedPriceVersion: actualChannelQuote.priceVersion,
    servedChannelOverrideCostMicroCny:
      actualChannelQuote.billingSource !== 'model_pricing' &&
      actualChannelQuote.sellable
        ? actualChannelQuote.microCny
        : null,
  });
}

export function recordNonStreamShadowCost(params: {
  db: FlashDatabase;
  requestId: string;
  attemptNo: number;
  physicalChannel: ChannelRecord;
  compoundMultiplier: number;
  requestModel: string;
  resolvedUpstreamModel: string;
  startTime: number;
  usage: NormalizedUsage;
  settings: SystemSettings;
  responseHeaders: Headers;
  responseBody: Record<string, unknown>;
}): void {
  const legacyShadowEst = computeSampleCost(
    {
      createdAt: params.startTime,
      inputTokens: params.usage.inputTokens,
      cacheReadTokens: params.usage.cacheReadTokens,
      cacheWriteTokens: params.usage.cacheWriteTokens,
      outputTokens: params.usage.outputTokens,
      tier: params.physicalChannel.tier,
      sourceType: params.physicalChannel.sourceType,
      requestModel: params.requestModel,
      upstreamModel: params.resolvedUpstreamModel,
    },
    params.settings.modelPricing,
  );
  recordAttemptShadowCost({
    db: params.db,
    requestId: params.requestId,
    attemptNo: params.attemptNo,
    channel: params.physicalChannel,
    requestModel: params.requestModel,
    upstreamModel: params.resolvedUpstreamModel,
    stream: false,
    inputTokens: params.usage.inputTokens,
    cacheReadTokens: params.usage.cacheReadTokens,
    cacheWriteTokens: params.usage.cacheWriteTokens,
    outputTokens: params.usage.outputTokens,
    responseHeaders: params.responseHeaders,
    responseBody: params.responseBody,
    legacyBilledMicroCny: Math.round(
      legacyShadowEst.estimatedPaygCostCny *
        params.compoundMultiplier *
        1_000_000,
    ),
  });
}

export function buildExhaustedAttemptsErrorResponse(params: {
  clientProtocol: ChannelProtocol;
  deps: ProxyDeps;
  requestModel: string;
  attempts: number;
  lastErrorStatus: number;
  lastErrorSummary: string;
  lastFailoverPolicyError: FailoverPolicyError | null;
  orgPlatformWalletDeficitMessage: string | null | undefined;
  lastEntryChannel: ChannelRecord | null;
  lastPhysicalChannel: ChannelRecord | null;
  lastChannelSnapshot: ChannelBillingSnapshot | null | undefined;
  lastUpstreamProtocol: ChannelProtocol;
  lastTranslated: boolean;
  lastUpstreamModel: string;
  exposeInternalChannelHeader: boolean;
  attemptTrace: AttemptTraceItem[];
  recordLog: (entry: ProxyLogEntry) => void;
}): Response {
  const {
    clientProtocol,
    deps,
    requestModel,
    attempts,
    lastErrorStatus,
    lastErrorSummary,
    lastFailoverPolicyError,
    orgPlatformWalletDeficitMessage,
    lastEntryChannel,
    lastPhysicalChannel,
    lastChannelSnapshot,
    lastUpstreamProtocol,
    lastTranslated,
    lastUpstreamModel,
    exposeInternalChannelHeader,
    attemptTrace,
    recordLog,
  } = params;

  const baseLog = {
    channelId: lastEntryChannel?.id ?? null,
    servedChannelId: lastPhysicalChannel?.id ?? null,
    underlyingMerchantId: lastPhysicalChannel?.ownerMerchantId ?? null,
    channelSnapshot: lastChannelSnapshot,
    upstreamProtocol: lastUpstreamProtocol,
    translated: lastTranslated,
    upstreamModel: lastUpstreamModel,
    outcome: 'error' as const,
    attemptTrace,
  };

  if (attempts === 0 && lastFailoverPolicyError) {
    recordLog({
      ...baseLog,
      statusCode: lastFailoverPolicyError.status,
      attempts: 0,
      errorSummary: lastFailoverPolicyError.message,
    });
    return formatProtocolError(
      clientProtocol,
      lastFailoverPolicyError.status,
      lastFailoverPolicyError.code,
      lastFailoverPolicyError.message,
    );
  }
  if (lastFailoverPolicyError && attempts > 0 && lastErrorStatus >= 500) {
    const combinedMsg = `${lastErrorSummary}; 后续切源被价格保护策略拦截: ${lastFailoverPolicyError.message}`;
    recordLog({
      ...baseLog,
      statusCode: lastFailoverPolicyError.status,
      attempts,
      errorSummary: combinedMsg,
    });
    return formatProtocolError(
      clientProtocol,
      lastFailoverPolicyError.status,
      lastFailoverPolicyError.code,
      combinedMsg,
    );
  }
  if (orgPlatformWalletDeficitMessage) {
    recordLog({
      ...baseLog,
      statusCode: 402,
      attempts,
      errorSummary: orgPlatformWalletDeficitMessage,
    });
    return formatProtocolError(
      clientProtocol,
      402,
      'org_wallet_insufficient',
      orgPlatformWalletDeficitMessage,
    );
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

  if (attempts > 0 && hasNonByokAttempt(attemptTrace)) {
    deps.notifier?.notify({
      event: 'all_unavailable',
      title: `全部候选渠道失败（${requestModel}）`,
      message: finalSummary,
      dedupeKey: `all_failed:${requestModel}`,
      details: { requestModel, attempts, finalStatus },
    });
  }

  recordLog({
    ...baseLog,
    statusCode: finalStatus,
    attempts,
    errorSummary: finalSummary,
  });

  const clientFinalSummary =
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
    clientFinalSummary,
  );
}

export function recordAttemptCatchFailure(params: {
  err: unknown;
  upstreamAbortReason: unknown;
  deps: ProxyDeps;
  candidate: RouteCandidate;
  physicalChannel: ChannelRecord;
  resolvedUpstreamModel: string;
  attempts: number;
  attemptStart: number;
  attemptTrace: AttemptTraceItem[];
  pushAttemptSpan: (attemptNo: number, startedAt: number) => void;
}): { statusCode: number; errorSummary: string } {
  const msg = redactChannelErrorText(
    describeErrorReason(
      params.err,
      params.upstreamAbortReason,
      'Upstream network error',
    ),
    params.physicalChannel,
  );
  const statusCode = /timeout/i.test(msg) ? 504 : 502;
  params.attemptTrace.push({
    attempt: params.attempts,
    channelId: params.candidate.channel.id,
    channelName: params.candidate.channel.name,
    upstreamProtocol: params.candidate.upstreamProtocol,
    upstreamModel: params.resolvedUpstreamModel,
    statusCode,
    latencyMs: Date.now() - params.attemptStart,
    ok: false,
    error: msg,
  });
  params.pushAttemptSpan(params.attempts, params.attemptStart);
  const cd = params.deps.runtime.markFailure(params.candidate.channel.id, {
    statusCode,
    error: msg,
  });
  if (params.candidate.channel.sourceType === 'self_hosted') {
    params.deps.runtime.recordSelfHostedError(params.candidate.channel, statusCode);
  }
  resolvePlatformNotifier(params.deps.notifier, params.candidate.channel.id)?.notify({
    event: 'channel_cooldown',
    title: `渠道进入冷却（${params.candidate.channel.name}）`,
    message: `${msg}（连续失败 ${cd.consecutiveFailures} 次）`,
    dedupeKey: `channel_cooldown:${params.candidate.channel.id}`,
    details: {
      channelId: params.candidate.channel.id,
      channelName: params.candidate.channel.name,
      statusCode,
      consecutiveFailures: cd.consecutiveFailures,
    },
  });
  return { statusCode, errorSummary: msg };
}

export function buildNonStreamSuccessResponse(params: {
  deps: ProxyDeps;
  requestId: string;
  startTime: number;
  requestModel: string;
  routableModel: string;
  aliasedFromModel: string | null;
  routeGroupName: string | null;
  pinnedChannelName: string | null;
  resolvedUpstreamModel: string;
  exposeInternalChannelHeader: boolean;
  entryChannel: ChannelRecord;
  physicalChannel: ChannelRecord;
  candidate: RouteCandidate;
  channelSnapshot: ChannelBillingSnapshot;
  apiKeyMultiplier: number;
  requestUnits: number;
  settings: SystemSettings;
  planApplicable: boolean;
  usage: NormalizedUsage;
  fallbackInputTokens: number;
  platformOutputTokens: number;
  usageAuditStatus: UsageAuditStatus;
  attempts: number;
  ttftMs: number;
  attemptTrace: AttemptTraceItem[];
  cacheInjectedCount: number;
  redactedCount: number;
  responseHeaders: Headers;
  responseBody: Record<string, unknown>;
  clientPayload: unknown;
  recordLog: (entry: ProxyLogEntry) => void;
  releasePendingReservation: () => void;
}): Response {
  bindNonStreamServedChannelQuote({
    db: params.deps.db,
    requestId: params.requestId,
    physicalChannel: params.physicalChannel,
    compoundMultiplier: params.candidate.compoundMultiplier,
    apiKeyMultiplier: params.apiKeyMultiplier,
    routableModel: params.routableModel,
    resolvedUpstreamModel: params.resolvedUpstreamModel,
    usage: params.usage,
    requestUnits: params.requestUnits,
    settings: params.settings,
    planApplicable: params.planApplicable,
    responseHeaders: params.responseHeaders,
    responseBody: params.responseBody,
  });

  params.recordLog({
    channelId: params.entryChannel.id,
    servedChannelId: params.physicalChannel.id,
    underlyingMerchantId: params.physicalChannel.ownerMerchantId,
    channelSnapshot: params.channelSnapshot,
    upstreamProtocol: params.candidate.upstreamProtocol,
    translated: params.candidate.translated,
    upstreamModel: params.resolvedUpstreamModel,
    statusCode: 200,
    outcome: params.attempts > 1 ? 'failover_success' : 'success',
    attempts: params.attempts,
    stickyHit: params.candidate.stickyHit,
    ttftMs: params.ttftMs,
    usage: params.usage,
    platformInputTokens: params.fallbackInputTokens,
    platformOutputTokens: params.platformOutputTokens,
    usageAuditStatus: params.usageAuditStatus,
    attemptTrace: params.attemptTrace,
  });

  recordNonStreamShadowCost({
    db: params.deps.db,
    requestId: params.requestId,
    attemptNo: params.attempts,
    physicalChannel: params.physicalChannel,
    compoundMultiplier: params.candidate.compoundMultiplier,
    requestModel: params.requestModel,
    resolvedUpstreamModel: params.resolvedUpstreamModel,
    startTime: params.startTime,
    usage: params.usage,
    settings: params.settings,
    responseHeaders: params.responseHeaders,
    responseBody: params.responseBody,
  });

  if (params.usageAuditStatus === 'inflation_flagged') {
    const strike = params.deps.repo.recordTokenInflationStrike({
      channelId: params.physicalChannel.id,
      merchantId: params.physicalChannel.ownerMerchantId,
      requestId: params.requestId,
    });
    if (strike.struck) {
      notifyChannelInflationPaused(
        resolvePlatformNotifier(params.deps.notifier, params.physicalChannel.id),
        {
          channelId: params.physicalChannel.id,
          channelName: params.physicalChannel.name,
          merchantId: params.physicalChannel.ownerMerchantId,
          strikeCount: strike.hourlyCount,
        },
      );
    }
  }
  params.releasePendingReservation();

  return new Response(JSON.stringify(params.clientPayload), {
    status: 200,
    headers: buildProxySuccessHeaders({
      isStream: false,
      requestId: params.requestId,
      sourceType: params.physicalChannel.sourceType,
      aliasedFromModel: params.aliasedFromModel,
      routeGroupName: params.routeGroupName,
      pinnedChannelName: params.pinnedChannelName,
      resolvedUpstreamModel: params.resolvedUpstreamModel,
      requestModel: params.requestModel,
      exposeInternalChannelHeader: params.exposeInternalChannelHeader,
      isResale: params.candidate.isResale,
      entryChannelName: params.entryChannel.name,
      cacheInjectedCount: params.cacheInjectedCount,
      stickyHit: params.candidate.stickyHit,
      translated: params.candidate.translated,
      attempts: params.attempts,
      redactedCount: params.redactedCount,
    }),
  });
}
