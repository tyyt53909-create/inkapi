import type { Context } from 'hono';
import {
  getWalletSpendableMicro,
  type ChannelRecord,
} from '../../db/repositories.js';
import {
  evaluateChannelModelAccess,
  extractExplicitPaidAuthorization,
  resolveCallerPlanTierContext,
  type ChannelModelAccessDecision,
} from '../router/tier-gate.js';
import {
  anthropicToOpenAiRequest,
  anthropicToOpenAiResponse,
  chatToResponsesResponse,
  geminiRequestToOpenAIChat,
  geminiResponseToOpenAIChat,
  openAIChatRequestToGemini,
  openAIChatResponseToGemini,
  openAiToAnthropicRequest,
  openAiToAnthropicResponse,
  responsesToChatRequest,
  sanitizeGeminiPassthroughRequest,
} from '../../protocols/translator.js';
import { extractAffinityFingerprints } from '../fingerprint.js';
import type { ChannelProtocol } from '../presets.js';
import {
  buildRoutePlan,
  filterResolvedEntriesForModel,
  resolveModelStickyScopeForEntries,
  selectUpstreamProtocol,
  type ResolvedChannelEntry,
  type RouteCandidate,
  type RoutePlan,
} from '../router.js';
import type { CostQualityChannelStat } from '../router/cost-quality.js';
import {
  findMatchingRoutingGroup,
  parseExplicitChannelTarget,
  resolveGroupModelChain,
} from '../routing-groups.js';
import type { PreparedProxyContext } from './auth-budget.js';
import { isPlatformSelfOwnedEntry } from './budget-capping.js';
import { formatProtocolError, type ProxyDeps } from './headers.js';
import {
  buildCostQualityStats,
  resolveCostQualityWeights,
} from '../router/cost-quality.js';
import { endSpan, startSpan } from '../trace.js';
import { applyPromptCacheStickyHrw } from './prompt-cache-injector.js';
import { buildOrgStrategyRoutePlan } from '../orgs/byok-routing.js';
import { isOrgByokChannelId } from '../orgs/types.js';

export function resolveSubscriptionOutageGroupKey(
  channel: ChannelRecord,
): string {
  if (channel.providerPreset && channel.providerPreset !== 'custom') {
    return `preset:${channel.providerPreset}`;
  }
  try {
    const host = new URL(channel.baseUrl).hostname.toLowerCase();
    if (host) return `host:${host}`;
  } catch {
    // Fallback to raw baseUrl
  }
  return `url:${channel.baseUrl.trim().toLowerCase()}`;
}

export function buildUnavailablePlanError(
  plan: RoutePlan,
  clientProtocol: ChannelProtocol,
  requestModel: string,
  exposeInternalDetails = true,
): {
  status: number;
  errorType: string;
  message: string;
  extraHeaders?: Record<string, string>;
} {
  if (plan.totalEnabledChannels === 0) {
    return {
      status: 503,
      errorType: 'overloaded_error',
      message: 'No enabled upstream channels configured in Flash Studio.',
    };
  }
  if (plan.modelMatchedChannelCount === 0) {
    return {
      status: 503,
      errorType: 'overloaded_error',
      message: `No enabled upstream channel matches model "${requestModel}".`,
    };
  }
  if (plan.compatibleChannelCount === 0) {
    return {
      status: 503,
      errorType: 'overloaded_error',
      message: `No enabled upstream channel for model "${requestModel}" supports protocol "${clientProtocol}".`,
    };
  }
  if (plan.allContextExceeded) {
    return {
      status: 400,
      errorType: 'invalid_request_error',
      message:
        'Context length exceeded: prompt size exceeds the max_context_tokens limit of all compatible upstream channels (context_length_exceeded).',
    };
  }
  if (plan.allPacingLimited) {
    const retryAfterSec = Math.max(1, plan.earliestPacingWaitSec);
    return {
      status: 429,
      errorType: 'rate_limit_error',
      message: `All compatible subscription channels are pacing requests for account protection. Please retry in ~${retryAfterSec}s.`,
      extraHeaders: { 'retry-after': String(retryAfterSec) },
    };
  }
  if (plan.allQuotaGuarded) {
    const guardDetail =
      exposeInternalDetails && plan.quotaGuardReason
        ? ` (${plan.quotaGuardReason})`
        : '';
    return {
      status: 429,
      errorType: 'rate_limit_error',
      message: exposeInternalDetails
        ? `Upstream channels are paused by proactive quota guard${guardDetail}. Add a fallback channel or adjust the threshold.`
        : 'Upstream channels are temporarily paused by proactive quota guard. Please retry later.',
    };
  }
  if (plan.allRpmLimited) {
    return {
      status: 429,
      errorType: 'rate_limit_error',
      message:
        'All enabled upstream channels reached their RPM limit. Please retry shortly.',
    };
  }
  if (plan.allConcurrencyLimited) {
    return {
      status: 429,
      errorType: 'rate_limit_error',
      message:
        'All enabled upstream channels reached their max concurrency limit. Please retry shortly.',
    };
  }
  if (plan.allCooling) {
    return {
      status: 503,
      errorType: 'overloaded_error',
      message: `All upstream channels are cooling down after rate limits or errors. Earliest recovery in ~${plan.earliestCooldownRemainingSec}s.`,
      extraHeaders:
        plan.earliestCooldownRemainingSec > 0
          ? { 'retry-after': String(plan.earliestCooldownRemainingSec) }
          : undefined,
    };
  }

  // Mixed unavailability (e.g. some cooling + some RPM-limited / quota-guarded / concurrency-limited / pacing / context)
  const parts: string[] = [];
  if (plan.coolingCount > 0) {
    parts.push(
      `${plan.coolingCount} cooling (earliest ~${plan.earliestCooldownRemainingSec}s)`,
    );
  }
  if (plan.quotaGuardedCount > 0) {
    parts.push(
      `${plan.quotaGuardedCount} quota-guarded${
        exposeInternalDetails && plan.quotaGuardReason
          ? ` (${plan.quotaGuardReason})`
          : ''
      }`,
    );
  }
  if (plan.rpmLimitedCount > 0) {
    parts.push(`${plan.rpmLimitedCount} at RPM limit`);
  }
  if (plan.concurrencyLimitedCount > 0) {
    parts.push(`${plan.concurrencyLimitedCount} at max concurrency`);
  }
  if (plan.reputationExcludedCount > 0) {
    parts.push(`${plan.reputationExcludedCount} below reputation threshold`);
  }
  if (plan.pacingLimitedCount > 0) {
    parts.push(
      `${plan.pacingLimitedCount} pacing (earliest ~${Math.max(1, plan.earliestPacingWaitSec)}s)`,
    );
  }
  if (plan.contextExceededCount > 0) {
    parts.push(`${plan.contextExceededCount} context-exceeded`);
  }
  const hasRateLimit =
    plan.quotaGuardedCount > 0 ||
    plan.rpmLimitedCount > 0 ||
    plan.concurrencyLimitedCount > 0 ||
    plan.pacingLimitedCount > 0;
  const retryAfterSec =
    plan.earliestCooldownRemainingSec > 0
      ? plan.earliestCooldownRemainingSec
      : plan.earliestPacingWaitSec > 0
        ? plan.earliestPacingWaitSec
        : 0;
  return {
    status: hasRateLimit ? 429 : 503,
    errorType: hasRateLimit ? 'rate_limit_error' : 'overloaded_error',
    message:
      parts.length > 0
        ? `All compatible upstream channels are temporarily unavailable: ${parts.join(', ')}.`
        : 'All compatible upstream channels are temporarily unavailable.',
    extraHeaders:
      retryAfterSec > 0 ? { 'retry-after': String(retryAfterSec) } : undefined,
  };
}

export function buildUpstreamPayload(
  clientProtocol: ChannelProtocol,
  upstreamProtocol: ChannelProtocol,
  body: Record<string, unknown>,
  upstreamModel: string,
): Record<string, unknown> {
  if (clientProtocol === upstreamProtocol) {
    if (upstreamProtocol === 'gemini') {
      return sanitizeGeminiPassthroughRequest(body);
    }
    const cloned: Record<string, unknown> = {
      ...body,
      model: upstreamModel,
    };
    if (
      upstreamProtocol === 'openai-chat' &&
      cloned.stream === true &&
      cloned.stream_options === undefined
    ) {
      cloned.stream_options = { include_usage: true };
    }
    return cloned;
  }

  if (clientProtocol === 'gemini' && upstreamProtocol === 'openai-chat') {
    return geminiRequestToOpenAIChat(body, upstreamModel);
  }

  if (clientProtocol === 'gemini' && upstreamProtocol === 'anthropic') {
    const chatReq = geminiRequestToOpenAIChat(body, upstreamModel);
    return openAiToAnthropicRequest(chatReq, upstreamModel);
  }

  if (clientProtocol === 'openai-chat' && upstreamProtocol === 'gemini') {
    return openAIChatRequestToGemini(body);
  }

  if (clientProtocol === 'anthropic' && upstreamProtocol === 'openai-chat') {
    return anthropicToOpenAiRequest(body, upstreamModel);
  }

  if (clientProtocol === 'anthropic' && upstreamProtocol === 'gemini') {
    const chatReq = anthropicToOpenAiRequest(body, upstreamModel);
    return openAIChatRequestToGemini(chatReq);
  }

  if (clientProtocol === 'openai-chat' && upstreamProtocol === 'anthropic') {
    return openAiToAnthropicRequest(body, upstreamModel);
  }

  if (
    clientProtocol === 'openai-responses' &&
    upstreamProtocol === 'openai-chat'
  ) {
    return responsesToChatRequest(body, upstreamModel);
  }

  if (
    clientProtocol === 'openai-responses' &&
    upstreamProtocol === 'anthropic'
  ) {
    const chatReq = responsesToChatRequest(body, upstreamModel);
    return openAiToAnthropicRequest(chatReq, upstreamModel);
  }

  if (clientProtocol === 'openai-responses' && upstreamProtocol === 'gemini') {
    const chatReq = responsesToChatRequest(body, upstreamModel);
    return openAIChatRequestToGemini(chatReq);
  }

  return { ...body, model: upstreamModel };
}

export function convertNonStreamResponse(
  clientProtocol: ChannelProtocol,
  upstreamProtocol: ChannelProtocol,
  upstreamJson: Record<string, unknown>,
  requestModel: string,
): Record<string, unknown> {
  if (clientProtocol === upstreamProtocol) {
    return upstreamJson;
  }
  if (clientProtocol === 'gemini' && upstreamProtocol === 'openai-chat') {
    return openAIChatResponseToGemini(upstreamJson, requestModel);
  }
  if (clientProtocol === 'gemini' && upstreamProtocol === 'anthropic') {
    const asChat = anthropicToOpenAiResponse(upstreamJson, requestModel);
    return openAIChatResponseToGemini(asChat, requestModel);
  }
  if (clientProtocol === 'openai-chat' && upstreamProtocol === 'gemini') {
    return geminiResponseToOpenAIChat(upstreamJson, requestModel);
  }
  if (clientProtocol === 'anthropic' && upstreamProtocol === 'openai-chat') {
    return openAiToAnthropicResponse(upstreamJson, requestModel);
  }
  if (clientProtocol === 'anthropic' && upstreamProtocol === 'gemini') {
    const asChat = geminiResponseToOpenAIChat(upstreamJson, requestModel);
    return openAiToAnthropicResponse(asChat, requestModel);
  }
  if (clientProtocol === 'openai-chat' && upstreamProtocol === 'anthropic') {
    return anthropicToOpenAiResponse(upstreamJson, requestModel);
  }
  if (
    clientProtocol === 'openai-responses' &&
    upstreamProtocol === 'openai-chat'
  ) {
    return chatToResponsesResponse(upstreamJson, requestModel);
  }
  if (
    clientProtocol === 'openai-responses' &&
    upstreamProtocol === 'anthropic'
  ) {
    const asChat = anthropicToOpenAiResponse(upstreamJson, requestModel);
    return chatToResponsesResponse(asChat, requestModel);
  }
  if (clientProtocol === 'openai-responses' && upstreamProtocol === 'gemini') {
    const asChat = geminiResponseToOpenAIChat(upstreamJson, requestModel);
    return chatToResponsesResponse(asChat, requestModel);
  }
  return upstreamJson;
}

export interface RoutePhaseResult {
  fingerprint: string;
  plan: RoutePlan;
  routeGroupName: string | null;
  pinnedChannelName: string | null;
}

export function prepareRouteAndConsumeRpm(params: {
  c: Context;
  clientProtocol: ChannelProtocol;
  deps: ProxyDeps;
  ctx: PreparedProxyContext;
}): { ok: true; route: RoutePhaseResult } | { ok: false; response: Response } {
  const { c, clientProtocol, deps, ctx } = params;
  const {
    startTime,
    apiKeyRecord,
    settings,
    requestModel,
    body,
    estimatedPromptTokens,
    eligibleEntries,
    exposeInternalChannelHeader,
    recordLog,
  } = ctx;

  // 5a. Explicit channel pinning: `@ChannelName/model` or `ch_xxx/model`
  const subHint = ctx.subscriptionHint ?? null;
  const isPlanSubsidyTrack = Boolean(
    subHint &&
      (subHint.track === 'plan_only' ||
        subHint.track === 'plan_plus_wallet_fallback'),
  );
  // P0-1 defense-in-depth: monthly plan subsidy traffic may ONLY route to platform self-owned non-resale channels
  // Plus hard plan tier gate (blocks guessing or `@channel/model` pinning higher-tier channels)
  const routingMember = apiKeyRecord.memberId
    ? deps.repo.getMemberById(apiKeyRecord.memberId)
    : undefined;
  const explicitPaidAuth = extractExplicitPaidAuthorization(c.req.raw.headers);
  const tierCtx = resolveCallerPlanTierContext({
    db: deps.db,
    ownerUserId: apiKeyRecord.ownerUserId,
    walletMemberId: routingMember?.id ?? apiKeyRecord.memberId,
    walletSpendableMicro: routingMember
      ? getWalletSpendableMicro(routingMember)
      : null,
    explicitPaidAuth,
    now: startTime,
  });
  // Parse explicit `@channel/model` target on full eligibleEntries first ONLY to
  // extract the concrete model name (after API key model alias resolution) so
  // model-scoped trial promos and plan tier gates evaluate the true model ID.
  const prePinModelProbe = parseExplicitChannelTarget(
    ctx.routableModel || requestModel,
    eligibleEntries,
  );
  const effectiveModelForTier = prePinModelProbe.matched
    ? prePinModelProbe.actualModel
    : ctx.routableModel || requestModel;

  const tierEligibleEntries: ResolvedChannelEntry[] = [];
  const tierRejectedDecisions: Array<{
    entry: ResolvedChannelEntry;
    decision: ChannelModelAccessDecision;
  }> = [];
  for (const e of eligibleEntries) {
    const decision = evaluateChannelModelAccess(
      e.entryChannel,
      effectiveModelForTier,
      tierCtx,
    );
    if (decision.allowed) {
      tierEligibleEntries.push(e);
    } else {
      tierRejectedDecisions.push({ entry: e, decision });
    }
  }
  const slotUserKey =
    apiKeyRecord.ownerUserId || apiKeyRecord.memberId || apiKeyRecord.id;
  const slotEligibleEntries: ResolvedChannelEntry[] = [];
  const slotRejectedEntries: ResolvedChannelEntry[] = [];
  for (const e of tierEligibleEntries) {
    const ch = e.physicalChannel;
    if (!ch.maxActiveUsers) {
      slotEligibleEntries.push(e);
      continue;
    }
    const check = deps.runtime.activeUserSlots.canAcceptUser({
      channelId: ch.id,
      userKey: slotUserKey,
      maxActiveUsers: ch.maxActiveUsers,
      idleSec: ch.activeUserIdleSec,
      now: startTime,
    });
    if (check.allowed) {
      slotEligibleEntries.push(e);
    } else {
      slotRejectedEntries.push(e);
    }
  }
  const baseEligibleEntries = isPlanSubsidyTrack
    ? slotEligibleEntries.filter(isPlatformSelfOwnedEntry)
    : slotEligibleEntries;
  const explicitPin = parseExplicitChannelTarget(
    requestModel,
    baseEligibleEntries,
  );
  const activeEntries = explicitPin.matched
    ? explicitPin.entries
    : baseEligibleEntries;
  const pinnedChannelName = explicitPin.matched
    ? explicitPin.pinnedChannelName
    : null;
  const targetModelInput =
    ctx.routableModel ||
    (explicitPin.matched ? explicitPin.actualModel : requestModel);

  // 5b. Virtual routing groups (`auto/*` cross-model fallback / cost-first / length-split)
  const matchedGroup = findMatchingRoutingGroup(
    targetModelInput,
    settings.routingGroups ?? [],
  );
  const routeGroupName = matchedGroup ? matchedGroup.name : null;

  // 5c. Compute dual-layer affinity fingerprints (sessionKey + prefixGroupKey) and route plan
  const stickyModelScope = matchedGroup
    ? `group:${matchedGroup.name.toLowerCase()}`
    : resolveModelStickyScopeForEntries(
        targetModelInput,
        settings,
        activeEntries,
      );
  const { sessionKey: fingerprint, prefixGroupKey } =
    extractAffinityFingerprints({
      apiKeyId: apiKeyRecord.id,
      protocol: clientProtocol,
      model: stickyModelScope,
      headers: c.req.raw.headers,
      body,
    });

  // v0.18 M4 性价比打分输入：失败/缺数时为 undefined，自动回退旧排序。
  // 注意：构造在 route span 之外，只做读聚合，不写入 attempt_trace。
  // 关闭性价比排序时直接短路，避免在代理热路径做无用的 7 天趋势聚合。
  const costQualityStats = resolveCostQualityWeights(settings).enabled
    ? buildCostQualityStats(deps.db, startTime, { runtime: deps.runtime })
    : undefined;

  const mergeRoutePlans = (subPlans: RoutePlan[]): RoutePlan => {
    const mergedCandidates: RouteCandidate[] = [];
    const seenKeys = new Set<string>();
    let totalEnabledChannels = 0;
    let modelMatchedChannelCount = 0;
    let compatibleChannelCount = 0;
    let coolingCount = 0;
    let quotaGuardedCount = 0;
    let rpmLimitedCount = 0;
    let concurrencyLimitedCount = 0;
    let reputationExcludedCount = 0;
    let pacingLimitedCount = 0;
    let contextExceededCount = 0;
    let earliestCooldownRemainingSec = 0;
    let earliestPacingWaitSec = 0;
    let quotaGuardReason = '';

    for (const subPlan of subPlans) {
      totalEnabledChannels += subPlan.totalEnabledChannels;
      modelMatchedChannelCount += subPlan.modelMatchedChannelCount;
      compatibleChannelCount += subPlan.compatibleChannelCount;
      coolingCount += subPlan.coolingCount;
      quotaGuardedCount += subPlan.quotaGuardedCount;
      rpmLimitedCount += subPlan.rpmLimitedCount;
      concurrencyLimitedCount += subPlan.concurrencyLimitedCount;
      reputationExcludedCount += subPlan.reputationExcludedCount;
      pacingLimitedCount += subPlan.pacingLimitedCount;
      contextExceededCount += subPlan.contextExceededCount;
      if (
        subPlan.earliestCooldownRemainingSec > 0 &&
        (earliestCooldownRemainingSec === 0 ||
          subPlan.earliestCooldownRemainingSec < earliestCooldownRemainingSec)
      ) {
        earliestCooldownRemainingSec = subPlan.earliestCooldownRemainingSec;
      }
      if (
        subPlan.earliestPacingWaitSec > 0 &&
        (earliestPacingWaitSec === 0 ||
          subPlan.earliestPacingWaitSec < earliestPacingWaitSec)
      ) {
        earliestPacingWaitSec = subPlan.earliestPacingWaitSec;
      }
      if (!quotaGuardReason && subPlan.quotaGuardReason) {
        quotaGuardReason = subPlan.quotaGuardReason;
      }
      for (const cand of subPlan.candidates) {
        const dedupeKey = `${cand.entryChannel.id}:${cand.physicalChannel.id}:${cand.upstreamProtocol}:${cand.resolvedUpstreamModel}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        mergedCandidates.push(cand);
      }
    }

    const basePlan = subPlans[0]!;
    return {
      ...basePlan,
      candidates: mergedCandidates,
      totalEnabledChannels,
      modelMatchedChannelCount,
      compatibleChannelCount,
      coolingCount,
      quotaGuardedCount,
      rpmLimitedCount,
      concurrencyLimitedCount,
      reputationExcludedCount,
      pacingLimitedCount,
      contextExceededCount,
      allCooling:
        mergedCandidates.length === 0 &&
        compatibleChannelCount > 0 &&
        coolingCount === compatibleChannelCount,
      allQuotaGuarded:
        mergedCandidates.length === 0 &&
        compatibleChannelCount > 0 &&
        quotaGuardedCount === compatibleChannelCount,
      allRpmLimited:
        mergedCandidates.length === 0 &&
        compatibleChannelCount > 0 &&
        rpmLimitedCount === compatibleChannelCount,
      allConcurrencyLimited:
        mergedCandidates.length === 0 &&
        compatibleChannelCount > 0 &&
        concurrencyLimitedCount === compatibleChannelCount,
      allPacingLimited:
        mergedCandidates.length === 0 &&
        compatibleChannelCount > 0 &&
        pacingLimitedCount === compatibleChannelCount,
      allContextExceeded:
        mergedCandidates.length === 0 &&
        compatibleChannelCount > 0 &&
        contextExceededCount === compatibleChannelCount,
      earliestCooldownRemainingSec,
      earliestPacingWaitSec,
      quotaGuardReason,
    };
  };

  const buildPlanForEntries = (entriesSubset: ResolvedChannelEntry[]): RoutePlan => {
    if (matchedGroup) {
      const orderedModels = resolveGroupModelChain(matchedGroup, {
        estimatedPromptTokens: ctx.fallbackInputTokens,
        modelPricing: settings.modelPricing,
      });
      const subPlans: RoutePlan[] = [];
      let maxTotalEnabled = 0;
      for (const modelName of orderedModels) {
        const sp = buildRoutePlan({
          channels: entriesSubset.map((e) => e.physicalChannel),
          resolvedEntries: entriesSubset,
          clientProtocol,
          runtime: deps.runtime,
          fingerprint,
          prefixGroupKey,
          estimatedPromptTokens,
          requestModel: modelName,
          settings,
          now: startTime,
          usdToCnyRate: settings.relayQuota.usdToCnyRate,
          costQualityStats,
        });
        maxTotalEnabled = Math.max(maxTotalEnabled, sp.totalEnabledChannels);
        subPlans.push(sp);
      }
      if (subPlans.length === 0) {
        return buildRoutePlan({
          channels: entriesSubset.map((e) => e.physicalChannel),
          resolvedEntries: entriesSubset,
          clientProtocol,
          runtime: deps.runtime,
          fingerprint,
          prefixGroupKey,
          estimatedPromptTokens,
          requestModel: targetModelInput,
          settings,
          now: startTime,
          usdToCnyRate: settings.relayQuota.usdToCnyRate,
          costQualityStats,
        });
      }
      const merged = mergeRoutePlans(subPlans);
      return { ...merged, totalEnabledChannels: maxTotalEnabled };
    }
    return buildRoutePlan({
      channels: entriesSubset.map((e) => e.physicalChannel),
      resolvedEntries: entriesSubset,
      clientProtocol,
      runtime: deps.runtime,
      fingerprint,
      prefixGroupKey,
      estimatedPromptTokens,
      requestModel: targetModelInput,
      settings,
      now: startTime,
      usdToCnyRate: settings.relayQuota.usdToCnyRate,
      costQualityStats,
    });
  };

  // OTel route span covers every buildRoutePlan call below (group chain + subscriptionHint stages).
  const routeSpan = startSpan(ctx.spans, 'route');
  let plan: RoutePlan;
  const preferGroupLower =
    isPlanSubsidyTrack && !explicitPin.matched
      ? (subHint?.preferChannelGroup ?? '').trim().toLowerCase()
      : '';
  const fallbackGroupLower =
    isPlanSubsidyTrack && !explicitPin.matched
      ? (subHint?.fallbackChannelGroup ?? '').trim().toLowerCase()
      : '';

  if (apiKeyRecord.orgId && ctx.orgByokStrategy) {
    plan = buildOrgStrategyRoutePlan({
      orgId: apiKeyRecord.orgId,
      strategy: ctx.orgByokStrategy,
      activeEntries,
      buildPlanForEntries,
      mergeRoutePlans,
    });
  } else if (preferGroupLower || fallbackGroupLower) {
    const preferEntries: ResolvedChannelEntry[] = [];
    const fallbackEntries: ResolvedChannelEntry[] = [];
    const otherEntries: ResolvedChannelEntry[] = [];
    for (const entry of activeEntries) {
      const grp = (entry.entryChannel.channelGroup || 'default')
        .trim()
        .toLowerCase();
      if (preferGroupLower && grp === preferGroupLower) {
        preferEntries.push(entry);
      } else if (
        fallbackGroupLower &&
        fallbackGroupLower !== preferGroupLower &&
        grp === fallbackGroupLower
      ) {
        fallbackEntries.push(entry);
      } else {
        otherEntries.push(entry);
      }
    }

    const stagePlans: RoutePlan[] = [];
    if (preferEntries.length > 0) {
      stagePlans.push(buildPlanForEntries(preferEntries));
    }
    if (fallbackEntries.length > 0) {
      stagePlans.push(buildPlanForEntries(fallbackEntries));
    }
    if (otherEntries.length > 0) {
      stagePlans.push(buildPlanForEntries(otherEntries));
    }
    plan =
      stagePlans.length === 0
        ? buildPlanForEntries(activeEntries)
        : stagePlans.length === 1
          ? stagePlans[0]!
          : mergeRoutePlans(stagePlans);
  } else {
    plan = buildPlanForEntries(activeEntries);
  }

  endSpan(routeSpan);

  const hrwBinding = applyPromptCacheStickyHrw({
    plan,
    fingerprint,
    prefixGroupKey,
    apiKeyId: apiKeyRecord.id,
    requestModel: targetModelInput,
    body,
    runtime: deps.runtime,
    now: startTime,
    stickyTtlSeconds: settings.stickyTtlSeconds,
    preferredChannelGroup: preferGroupLower || null,
  });
  plan = hrwBinding.plan;
  const effectiveFingerprint = hrwBinding.effectiveFingerprint;

  // v0.19 M4: Do NOT prematurely bind active user slot during routing phase;
  // slots are atomically reserved before each physical attempt in attempt-loop / audio-handler,
  // confirmed only on valid response, and released on failed attempts without evicting other sessions.

  if (plan.candidates.length === 0) {
    const matchedRejectedTier = tierRejectedDecisions.filter(({ entry }) =>
      filterResolvedEntriesForModel([entry], effectiveModelForTier, settings)
        .length > 0,
    );
    if (matchedRejectedTier.length > 0) {
      const requiresPaidAuth = matchedRejectedTier.some(
        ({ decision }) => decision.accessMode === 'requires_paid_auth',
      );
      const tierMsg = requiresPaidAuth
        ? '该高阶模型需主动授权实付按量扣费（旧余额与通用赠金不会自动解锁），请携带实付授权标记或升级对应月卡'
        : '当前套餐或定向体验券暂不支持该模型/高阶通道，请升级对应月卡或使用适用模型';
      recordLog({
        statusCode: 403,
        outcome: 'error',
        attempts: 0,
        errorSummary: tierMsg,
      });
      return {
        ok: false,
        response: formatProtocolError(
          clientProtocol,
          403,
          requiresPaidAuth
            ? 'paid_authorization_required'
            : 'plan_tier_required',
          tierMsg,
        ),
      };
    }
    if (
      slotRejectedEntries.length > 0 &&
      filterResolvedEntriesForModel(
        slotRejectedEntries,
        targetModelInput,
        settings,
      ).length > 0
    ) {
      const slotMsg =
        '当前上游节点使用人数已满（并发席位已达上限），请稍后再试';
      recordLog({
        statusCode: 429,
        outcome: 'error',
        attempts: 0,
        errorSummary: slotMsg,
      });
      const resp = formatProtocolError(
        clientProtocol,
        429,
        'active_user_slots_full',
        slotMsg,
      );
      resp.headers.set('retry-after', '30');
      return { ok: false, response: resp };
    }
    if (ctx.orgPlatformWalletDeficitMessage) {
      recordLog({
        statusCode: 402,
        outcome: 'error',
        attempts: 0,
        errorSummary: ctx.orgPlatformWalletDeficitMessage,
      });
      return {
        ok: false,
        response: formatProtocolError(
          clientProtocol,
          402,
          'org_wallet_insufficient',
          ctx.orgPlatformWalletDeficitMessage,
        ),
      };
    }
    const unavailable = buildUnavailablePlanError(
      plan,
      clientProtocol,
      requestModel,
      true,
    );
    const clientUnavailable = exposeInternalChannelHeader
      ? unavailable
      : buildUnavailablePlanError(
          plan,
          clientProtocol,
          requestModel,
          false,
        );
    const modelMatchedActiveEntries = matchedGroup
      ? Array.from(
          new Map(
            matchedGroup.models.flatMap((m) =>
              filterResolvedEntriesForModel(activeEntries, m, settings).map(
                (e) => [e.entryChannel.id, e] as const,
              ),
            ),
          ).values(),
        )
      : filterResolvedEntriesForModel(activeEntries, targetModelInput, settings);
    const hasCompatiblePlatformCandidate = modelMatchedActiveEntries.some(
      (entry) =>
        !isOrgByokChannelId(entry.entryChannel.id) &&
        selectUpstreamProtocol(entry.physicalChannel, clientProtocol) !== null,
    );
    if (
      plan.compatibleChannelCount > 0 &&
      !plan.allConcurrencyLimited &&
      !plan.allContextExceeded &&
      !plan.allPacingLimited &&
      ctx.orgByokStrategy !== 'byok_only' &&
      hasCompatiblePlatformCandidate
    ) {
      deps.notifier?.notify({
        event: 'all_unavailable',
        title: `全池不可用（${requestModel}）`,
        message: unavailable.message,
        dedupeKey: `all_unavailable:${requestModel}`,
        details: {
          requestModel,
          coolingCount: plan.coolingCount,
          quotaGuardedCount: plan.quotaGuardedCount,
          rpmLimitedCount: plan.rpmLimitedCount,
        },
      });
    }
    recordLog({
      statusCode: unavailable.status,
      outcome: 'error',
      attempts: 0,
      errorSummary: unavailable.message,
    });
    return {
      ok: false,
      response: formatProtocolError(
        clientProtocol,
        clientUnavailable.status,
        clientUnavailable.errorType,
        clientUnavailable.message,
        clientUnavailable.extraHeaders,
      ),
    };
  }

  // 6. Enforce subscription plan RPM + dual-dimension (sub-key + wallet) token-bucket RPM / TPM limits
  const planRpmBucketKey =
    isPlanSubsidyTrack &&
    subHint?.subscriptionId &&
    subHint.rpmLimit &&
    subHint.rpmLimit > 0
      ? `sub:rpm:${subHint.subscriptionId}`
      : null;
  if (planRpmBucketKey && subHint?.rpmLimit) {
    const planRpmPeek = deps.runtime.rateLimiter.buckets.peek(
      planRpmBucketKey,
      subHint.rpmLimit,
      1,
      startTime,
    );
    if (!planRpmPeek.allowed) {
      const msg = `Subscription plan RPM limit exceeded (${subHint.rpmLimit} req/min). Retry in ${planRpmPeek.retryAfterSec}s.`;
      recordLog({
        statusCode: 429,
        outcome: 'error',
        attempts: 0,
        errorSummary: msg,
      });
      return {
        ok: false,
        response: formatProtocolError(
          clientProtocol,
          429,
          'rate_limit_error',
          msg,
          { 'retry-after': String(planRpmPeek.retryAfterSec) },
        ),
      };
    }
  }

  const rateLimitCheck = deps.runtime.rateLimiter.tryConsumeProxyQuota({
    apiKeyId: apiKeyRecord.id,
    keyRpmLimit: apiKeyRecord.rpmLimit,
    keyTpmLimit: apiKeyRecord.tpmLimit,
    memberId: ctx.member?.id ?? null,
    memberName: ctx.member?.name ?? null,
    memberRpmLimit: ctx.member?.rpmLimit ?? null,
    memberTpmLimit: ctx.member?.tpmLimit ?? null,
    estimatedInputTokens: ctx.fallbackInputTokens,
    now: startTime,
  });
  if (!rateLimitCheck.allowed) {
    recordLog({
      statusCode: 429,
      outcome: 'error',
      attempts: 0,
      errorSummary: rateLimitCheck.message,
    });
    return {
      ok: false,
      response: formatProtocolError(
        clientProtocol,
        429,
        'rate_limit_error',
        rateLimitCheck.message,
        { 'retry-after': String(rateLimitCheck.retryAfterSec) },
      ),
    };
  }
  if (planRpmBucketKey && subHint?.rpmLimit) {
    deps.runtime.rateLimiter.buckets.tryConsume(
      planRpmBucketKey,
      subHint.rpmLimit,
      1,
      startTime,
    );
  }
  ctx.setTpmReconciler((actualTotalTokens) =>
    rateLimitCheck.settleActualTokens(actualTotalTokens),
  );
  deps.runtime.tryConsumeKeyRpm(apiKeyRecord.id, null, startTime);

  return {
    ok: true,
    route: {
      fingerprint: effectiveFingerprint,
      plan,
      routeGroupName,
      pinnedChannelName,
    },
  };
}
