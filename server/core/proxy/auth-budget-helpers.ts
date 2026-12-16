import { resolveApiKeyModelAlias } from '../model-aliases.js';
import type { ProxyDeps } from './headers.js';
import {
  toMicroCnyInt,
  type ApiKeyRecord,
  type ChannelRecord,
  type MemberRecord,
} from '../../db/repositories.js';
import type { SystemSettings } from '../../db/sqlite.js';
import type {
  EffectiveFailoverPolicy,
  FourTierPreFlightPlan,
} from '../billing-v019/settlement-engine.js';
import { metricsCollector } from '../metrics-collector.js';
import type { OrgByokStrategy } from '../orgs/types.js';
import type { ChannelProtocol } from '../presets.js';
import type { ResolvedChannelEntry } from '../router.js';
import type { PlanTierAccessContext } from '../router/tier-gate.js';
import type { RuntimeState } from '../runtime-state.js';
import {
  registerProxySettlementContext,
  reserveProxyDualTrackLeases,
  type DualTrackAdmissionResult,
  type ProxySubscriptionHint,
} from '../subscriptions/dual-track-billing.js';
import type { TraceSpan } from '../trace.js';
import type { StreamLeaseExtender } from './budget-estimator.js';
import { formatProtocolError, type ProxyLogEntry } from './headers.js';
import type { ReasoningSuffixResolution } from './reasoning-suffix.js';

export interface PreparedProxyContext {
  startTime: number;
  requestId: string;
  traceId: string;
  spans: TraceSpan[];
  apiKeyRecord: ApiKeyRecord;
  member: MemberRecord | null;
  settings: SystemSettings;
  requestModel: string;
  routableModel: string;
  reasoningSuffix: ReasoningSuffixResolution;
  aliasedFromModel: string | null;
  requestUnits: number;
  isStream: boolean;
  body: Record<string, unknown>;
  effectiveBody: Record<string, unknown>;
  fallbackInputTokens: number;
  estimatedPromptTokens: number;
  rawMaxCompletion: number | null;
  allChannels: ChannelRecord[];
  eligibleEntries: ResolvedChannelEntry[];
  exposeInternalChannelHeader: boolean;
  hasAnyCostHardLimit: boolean;
  reserveCostCny: number;
  initialReservedOutputTokens: number;
  nonStreamMaxOutputCap?: number | null;
  tryExtendStreamLease?: StreamLeaseExtender;
  reservationId: string;
  subscriptionHint?: ProxySubscriptionHint | null;
  tierCtx?: PlanTierAccessContext;
  failoverPolicy?: EffectiveFailoverPolicy;
  authorizedMaxCreditsMicro?: number | null;
  allowPaidFallback?: boolean;
  allowGeneralPromo?: boolean;
  planApplicable?: boolean;
  orgByokStrategy?: OrgByokStrategy | null;
  orgPlatformWalletDeficitMessage?: string | null;
  orgLeaseId?: string;
  orgReservedCostMicro?: number;
  moderationFlagged?: boolean;
  releasePendingReservation: () => void;
  recordLog: (entry: ProxyLogEntry) => void;
  setTpmReconciler: (fn: (actualTotalTokens: number) => void) => void;
  releaseKeySlot: () => void;
}

export interface PrepareProxyOptions {
  maxBodyBytesOverride?: number;
  reserveInputTokensOverride?: number;
  reserveOutputTokensOverride?: number;
  validateBody?: (
    body: Record<string, unknown>,
    requestModel: string,
  ) =>
    | { ok: true; inputTokensOverride?: number; requestUnitsOverride?: number }
    | { ok: false; message: string };
}

export function reserveAndRegisterProxySettlementLeases(params: {
  runtime: RuntimeState;
  requestId: string;
  apiKeyId: string;
  memberId: string | null;
  effectiveModelForCheck: string;
  useFourTierAdmission: boolean;
  fourTierDecision: FourTierPreFlightPlan | null;
  effectiveDualTrackEligible: boolean;
  dualTrackDecision: DualTrackAdmissionResult | null;
  isPlanSubsidyApplied: boolean;
  hasAnyCostHardLimit: boolean;
  hasKeyTotalCostHardLimit: boolean;
  hasKeyDailyCostHardLimit: boolean;
  reserveCostCny: number;
  failoverPolicy: EffectiveFailoverPolicy;
}): {
  reservationId: string;
  planReservationId: string;
  scopedPromoReservationId: string;
  effectiveAllowPlan: boolean;
  effectiveAllowGeneralPromo: boolean;
  effectiveAllowPaidFallback: boolean;
  effectiveAuthorizedMaxCreditsMicro: number | null;
} {
  let reservationId = '';
  let planReservationId = '';
  let scopedPromoReservationId = '';

  if (params.useFourTierAdmission && params.fourTierDecision) {
    if (params.fourTierDecision.scopedPromoAllocations.length > 0) {
      scopedPromoReservationId = params.runtime.reserveScopedPromoMicro(
        params.fourTierDecision.scopedPromoAllocations,
      );
    }
    if (
      params.fourTierDecision.planReserveMicro > 0 &&
      params.fourTierDecision.applicableSubscriptionId
    ) {
      planReservationId = params.runtime.reservePlanPendingMicro(
        params.fourTierDecision.applicableSubscriptionId,
        params.fourTierDecision.planReserveMicro,
      );
    }
    if (params.fourTierDecision.walletReserveMicro > 0) {
      reservationId = params.runtime.reservePendingCost(
        params.apiKeyId,
        params.memberId,
        params.fourTierDecision.walletReserveMicro / 1_000_000,
      );
    } else if (
      (params.hasKeyTotalCostHardLimit || params.hasKeyDailyCostHardLimit) &&
      params.reserveCostCny > 0
    ) {
      reservationId = params.runtime.reservePendingCost(
        params.apiKeyId,
        null,
        params.reserveCostCny,
      );
    }
  } else {
    const leases = reserveProxyDualTrackLeases({
      decision: params.effectiveDualTrackEligible
        ? params.dualTrackDecision
        : null,
      hasAnyCostHardLimit: params.hasAnyCostHardLimit,
      apiKeyId: params.apiKeyId,
      memberId: params.memberId,
      reserveCostCny: params.reserveCostCny,
      reserveWalletCost: (k, m, cny) =>
        params.runtime.reservePendingCost(k, m, cny),
      reservePlanMicro: (s, micro) =>
        params.runtime.reservePlanPendingMicro(s, micro),
    });
    reservationId = leases.reservationId;
    planReservationId = leases.planReservationId;
  }

  const effectiveAllowPlan = Boolean(
    params.isPlanSubsidyApplied &&
      (!params.fourTierDecision || params.fourTierDecision.planApplicable),
  );
  const effectiveAllowGeneralPromo = params.fourTierDecision
    ? params.fourTierDecision.allowGeneralPromo
    : true;
  const effectiveAllowPaidFallback = params.fourTierDecision
    ? params.fourTierDecision.allowPaidFallback
    : true;
  const effectiveAuthorizedMaxCreditsMicro = params.fourTierDecision
    ? params.fourTierDecision.authorizedMaxCreditsMicro
    : null;

  registerProxySettlementContext(params.requestId, {
    routableModel: params.effectiveModelForCheck,
    forceWalletOnly: !effectiveAllowPlan,
    subscriptionId: effectiveAllowPlan
      ? (params.dualTrackDecision?.subscriptionId ??
        params.fourTierDecision?.applicableSubscriptionId ??
        null)
      : null,
    autoFallbackWallet: effectiveAllowPlan
      ? (params.dualTrackDecision?.autoFallbackWallet ?? null)
      : null,
    allowPlan: effectiveAllowPlan,
    allowGeneralPromo: effectiveAllowGeneralPromo,
    allowPaidFallback: effectiveAllowPaidFallback,
    failoverPolicy: params.failoverPolicy as unknown as Record<string, unknown>,
    authorizedMaxCreditsMicro: effectiveAuthorizedMaxCreditsMicro,
  });

  return {
    reservationId,
    planReservationId,
    scopedPromoReservationId,
    effectiveAllowPlan,
    effectiveAllowGeneralPromo,
    effectiveAllowPaidFallback,
    effectiveAuthorizedMaxCreditsMicro,
  };
}

export function checkMemberAndKeyHardCostLimits(params: {
  clientProtocol: ChannelProtocol;
  traceId: string;
  useFourTierAdmission: boolean;
  subscriptionApplied: boolean;
  hasMemberTotalCostHardLimit: boolean;
  hasMemberDailyCostHardLimit: boolean;
  hasKeyTotalCostHardLimit: boolean;
  hasKeyDailyCostHardLimit: boolean;
  effectiveKeyDailyCostLimit: number | null;
  keyTodayCost: { estimatedCostCny: number } | null;
  member: MemberRecord | null;
  apiKeyRecord: ApiKeyRecord;
  effectiveMemberSpendableMicro: number | null;
  memberPendingCost: number;
  memberPendingMicro: number;
  memberTodayCost: { estimatedCostCny: number } | null;
  keyPendingCost: number;
  keyPendingMicro: number;
  minGuaranteedInputMicro: number;
  reserveCostMicro: number;
  recordLog: (entry: ProxyLogEntry) => void;
}): { ok: false; traceId: string; response: Response } | null {
  const {
    clientProtocol,
    traceId,
    useFourTierAdmission,
    subscriptionApplied,
    hasMemberTotalCostHardLimit,
    hasMemberDailyCostHardLimit,
    hasKeyTotalCostHardLimit,
    hasKeyDailyCostHardLimit,
    effectiveKeyDailyCostLimit,
    keyTodayCost,
    member,
    apiKeyRecord,
    effectiveMemberSpendableMicro,
    memberPendingCost,
    memberPendingMicro,
    memberTodayCost,
    keyPendingCost,
    keyPendingMicro,
    minGuaranteedInputMicro,
    reserveCostMicro,
    recordLog,
  } = params;

  const reject = (msg: string) => {
    metricsCollector.recordBudgetReserveAttempt(false);
    recordLog({ statusCode: 429, outcome: 'error', attempts: 0, errorSummary: msg });
    return {
      ok: false as const,
      traceId,
      response: formatProtocolError(clientProtocol, 429, 'rate_limit_error', msg),
    };
  };

  if (
    !useFourTierAdmission &&
    !subscriptionApplied &&
    hasMemberTotalCostHardLimit &&
    member &&
    effectiveMemberSpendableMicro !== null &&
    (effectiveMemberSpendableMicro <= 0 ||
      effectiveMemberSpendableMicro < minGuaranteedInputMicro ||
      effectiveMemberSpendableMicro < reserveCostMicro)
  ) {
    const effectiveUsed = member.usedCostCny + memberPendingCost;
    const effectiveBudget = Math.max(
      0,
      (member.totalCostLimitCny ?? 0) + (member.earnedCny ?? 0) - (member.lockedCny ?? 0),
    );
    return reject(
      `Total cost budget limit reached for member "${member.name}" (¥${effectiveUsed.toFixed(2)}/¥${effectiveBudget.toFixed(2)}).`,
    );
  }

  if (
    hasMemberDailyCostHardLimit &&
    member &&
    member.dailyCostLimitCny !== null &&
    memberTodayCost
  ) {
    const effectiveDailyUsed = memberTodayCost.estimatedCostCny + memberPendingCost;
    const effectiveDailyUsedMicro =
      toMicroCnyInt(memberTodayCost.estimatedCostCny) + memberPendingMicro;
    const memberDailyLimitMicro = toMicroCnyInt(member.dailyCostLimitCny);
    if (
      effectiveDailyUsedMicro >= memberDailyLimitMicro ||
      effectiveDailyUsedMicro + minGuaranteedInputMicro > memberDailyLimitMicro ||
      effectiveDailyUsedMicro + reserveCostMicro > memberDailyLimitMicro
    ) {
      return reject(
        `Daily cost budget limit reached for member "${member.name}" (¥${effectiveDailyUsed.toFixed(2)}/¥${member.dailyCostLimitCny.toFixed(2)}).`,
      );
    }
  }

  if (
    hasKeyTotalCostHardLimit &&
    apiKeyRecord.totalCostLimitCny !== null &&
    (toMicroCnyInt(apiKeyRecord.usedCostCny) + keyPendingMicro >=
      toMicroCnyInt(apiKeyRecord.totalCostLimitCny) ||
      toMicroCnyInt(apiKeyRecord.usedCostCny) +
        keyPendingMicro +
        minGuaranteedInputMicro >
        toMicroCnyInt(apiKeyRecord.totalCostLimitCny) ||
      toMicroCnyInt(apiKeyRecord.usedCostCny) + keyPendingMicro + reserveCostMicro >
        toMicroCnyInt(apiKeyRecord.totalCostLimitCny))
  ) {
    const effectiveUsed = apiKeyRecord.usedCostCny + keyPendingCost;
    return reject(
      `Total cost budget limit reached for this API key (¥${effectiveUsed.toFixed(2)}/¥${apiKeyRecord.totalCostLimitCny.toFixed(2)}).`,
    );
  }

  if (
    hasKeyDailyCostHardLimit &&
    effectiveKeyDailyCostLimit !== null &&
    keyTodayCost
  ) {
    const effectiveDailyUsed = keyTodayCost.estimatedCostCny + keyPendingCost;
    const effectiveDailyUsedMicro =
      toMicroCnyInt(keyTodayCost.estimatedCostCny) + keyPendingMicro;
    const keyDailyLimitMicro = toMicroCnyInt(effectiveKeyDailyCostLimit);
    if (
      effectiveDailyUsedMicro >= keyDailyLimitMicro ||
      effectiveDailyUsedMicro + minGuaranteedInputMicro > keyDailyLimitMicro ||
      effectiveDailyUsedMicro + reserveCostMicro > keyDailyLimitMicro
    ) {
      return reject(
        `Daily cost budget limit reached for this API key (¥${effectiveDailyUsed.toFixed(2)}/¥${effectiveKeyDailyCostLimit.toFixed(2)}).`,
      );
    }
  }

  return null;
}

export function guardResponsesMedia(
  parsed: Record<string, unknown>,
  deps: ProxyDeps,
  apiKey: ApiKeyRecord,
): Response | undefined {
  if (!deps.mediaRuntime) return;
  const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
  const hasImageGenTool = tools.some(
    (t) =>
      t &&
      typeof t === 'object' &&
      String((t as Record<string, unknown>).type ?? '')
        .trim()
        .toLowerCase() === 'image_generation',
  );
  if (hasImageGenTool) {
    return formatProtocolError(
      'openai-responses',
      403,
      'media_gateway_required',
      'Image generation via /v1/responses tools is disabled until enrolled in media pricing. Use /v1/images/generations or /v1/images/generations/async.',
    );
  }
  const rawModel =
    typeof parsed.model === 'string' ? parsed.model.trim() : '';
  if (rawModel) {
    const { resolvedModel } = resolveApiKeyModelAlias(
      rawModel,
      apiKey.modelAliases,
    );
    const targetModel = resolvedModel || rawModel;
    if (deps.mediaRuntime.hasActiveMediaProfileForModel(targetModel)) {
      const allCh = deps.repo.listChannelsReadonly();
      const hasNonImageRespChannel = allCh.some(
        (ch) =>
          ch.enabled &&
          ch.healthStatus !== 'quarantined' &&
          (ch.protocols.includes('openai-responses') ||
            ch.protocols.includes('openai-chat')) &&
          (ch.upstreamModel === targetModel ||
            ch.modelPatterns.includes(targetModel)),
      );
      if (!hasNonImageRespChannel) {
        return formatProtocolError(
          'openai-responses',
          403,
          'media_gateway_required',
          `Model "${targetModel}" is managed by the media gateway. Use /v1/images/* endpoints.`,
        );
      }
    }
  }
}
