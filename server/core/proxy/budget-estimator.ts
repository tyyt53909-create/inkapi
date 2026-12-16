import type {
  ApiKeyRecord,
  FlashRepository,
  MemberRecord,
} from '../../db/repositories.js';
import { getWalletSpendableMicro, toMicroCnyInt } from '../../db/repositories.js';
import type { SystemSettings } from '../../db/sqlite.js';
import { metricsCollector } from '../metrics-collector.js';
import { computeSampleCost } from '../pricing.js';
import { checkMonthlyCap } from '../quota-billing.js';
import { tryExtendOrgCascadeStreamLease } from '../orgs/budget-cascade.js';
import type { ChannelProtocol } from '../presets.js';
import type { ResolvedChannelEntry } from '../router.js';
import type { RoutingGroupRule } from '../routing-groups.js';
import { extendPlanPendingMicroByReservationId } from '../runtime/lease-store.js';
import type { RuntimeState } from '../runtime-state.js';
import { getSubscriptionRepository } from '../../db/subscription-repo.js';
import { getSubscriptionBucketTracker } from '../subscriptions/bucket-tracker.js';
import { computePlanRemainingQuota } from '../subscriptions/dual-track-billing.js';
import { DAY_MS } from '../time.js';
import {
  getReasoningSuffixBudgetTokens,
  type ReasoningSuffixLevel,
} from './reasoning-suffix.js';

export const STREAM_INITIAL_RESERVE_OUTPUT_TOKENS = 2048;
export const STREAM_LEASE_STEP_OUTPUT_TOKENS = 1024;
const MAX_OUTPUT_BUDGET_CAP = 1_000_000;

export type StreamLeaseExtender = (params: {
  observedOutputTokens: number;
  actualUpstreamModel: string;
  compoundMultiplier: number;
  isByokChannel?: boolean;
}) => { ok: true; reservedUpToTokens: number } | { ok: false; reason: string };

export type ThinkingBudgetAccountingMode = 'inclusive' | 'additive';

const OPENAI_EFFORT_BUDGET_MAP: Readonly<Record<string, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
};

export function resolveReasoningEffortBudgetTokens(
  effortRaw: unknown,
): number | null {
  if (typeof effortRaw !== 'string') return null;
  const key = effortRaw.trim().toLowerCase();
  if (!key || key === 'none' || key === 'disabled' || key === 'off') {
    return null;
  }
  const budget = OPENAI_EFFORT_BUDGET_MAP[key];
  return typeof budget === 'number' && budget > 0 ? budget : null;
}

export interface ThinkingBudgetResolveOptions {
  suffixLevel?: ReasoningSuffixLevel | null;
}

export function resolveThinkingBudgetTokens(
  body: Record<string, unknown>,
  opts?: ThinkingBudgetResolveOptions,
): number | null {
  if (body.thinking && typeof body.thinking === 'object') {
    const thinkingObj = body.thinking as Record<string, unknown>;
    if (thinkingObj.type === 'disabled') {
      return null;
    }
    const raw = thinkingObj.budget_tokens;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return Math.min(Math.max(1, Math.ceil(raw)), MAX_OUTPUT_BUDGET_CAP);
    }
  }
  const genCfg = (body.generationConfig ?? body.generation_config) as
    | Record<string, unknown>
    | undefined;
  const thinkingCfg = (genCfg?.thinkingConfig ?? genCfg?.thinking_config) as
    | Record<string, unknown>
    | undefined;
  const geminiRaw =
    thinkingCfg?.thinkingBudget ?? thinkingCfg?.thinking_budget;
  if (typeof geminiRaw === 'number' && Number.isFinite(geminiRaw)) {
    if (geminiRaw <= 0) return null;
    return Math.min(Math.max(1, Math.ceil(geminiRaw)), MAX_OUTPUT_BUDGET_CAP);
  }
  const effortBudget =
    resolveReasoningEffortBudgetTokens(body.reasoning_effort) ??
    (body.reasoning && typeof body.reasoning === 'object'
      ? resolveReasoningEffortBudgetTokens(
          (body.reasoning as Record<string, unknown>).effort,
        )
      : null);
  if (effortBudget !== null) {
    return effortBudget;
  }
  if (opts?.suffixLevel) {
    const suffixBudget = getReasoningSuffixBudgetTokens(opts.suffixLevel);
    return suffixBudget > 0 ? suffixBudget : null;
  }
  return null;
}

export function resolveThinkingBudgetAccountingMode(
  body: Record<string, unknown>,
  targetProtocol?: ChannelProtocol,
): ThinkingBudgetAccountingMode {
  if (targetProtocol === 'anthropic') {
    return 'inclusive';
  }
  if (
    targetProtocol === 'gemini' ||
    targetProtocol === 'openai-chat' ||
    targetProtocol === 'openai-responses'
  ) {
    return 'additive';
  }
  const genCfg = (body.generationConfig ?? body.generation_config) as
    | Record<string, unknown>
    | undefined;
  const thinkingCfg = (genCfg?.thinkingConfig ?? genCfg?.thinking_config) as
    | Record<string, unknown>
    | undefined;
  const geminiRaw =
    thinkingCfg?.thinkingBudget ?? thinkingCfg?.thinking_budget;
  if (typeof geminiRaw === 'number' && Number.isFinite(geminiRaw) && geminiRaw > 0) {
    return 'additive';
  }
  if (
    resolveReasoningEffortBudgetTokens(body.reasoning_effort) !== null ||
    (body.reasoning &&
      typeof body.reasoning === 'object' &&
      resolveReasoningEffortBudgetTokens(
        (body.reasoning as Record<string, unknown>).effort,
      ) !== null)
  ) {
    return 'additive';
  }
  return 'inclusive';
}

export function resolveVisibleMaxOutputTokens(
  body: Record<string, unknown>,
): number | null {
  const genCfg = (body.generationConfig ?? body.generation_config) as
    | Record<string, unknown>
    | undefined;
  const candidates = [
    body.max_tokens,
    body.max_completion_tokens,
    body.max_output_tokens,
    genCfg?.maxOutputTokens,
    genCfg?.max_output_tokens,
  ];
  let maxVal: number | null = null;
  for (const raw of candidates) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      const ceiled = Math.min(Math.max(1, Math.ceil(raw)), MAX_OUTPUT_BUDGET_CAP);
      maxVal = maxVal === null ? ceiled : Math.max(maxVal, ceiled);
    }
  }
  return maxVal;
}

export function resolveExplicitMaxOutputTokens(
  body: Record<string, unknown>,
  targetProtocol?: ChannelProtocol,
  opts?: ThinkingBudgetResolveOptions,
): number | null {
  const visibleMax = resolveVisibleMaxOutputTokens(body);
  if (visibleMax === null) {
    return null;
  }
  const thinkingBudget = resolveThinkingBudgetTokens(body, opts);
  if (thinkingBudget === null) {
    return visibleMax;
  }
  const mode = resolveThinkingBudgetAccountingMode(body, targetProtocol);
  if (mode === 'additive') {
    return Math.min(visibleMax + thinkingBudget, MAX_OUTPUT_BUDGET_CAP);
  }
  return Math.max(visibleMax, thinkingBudget);
}

export function resolveEstimatedOutputTokens(
  body: Record<string, unknown>,
  targetProtocol?: ChannelProtocol,
  opts?: ThinkingBudgetResolveOptions,
): number {
  const explicit = resolveExplicitMaxOutputTokens(body, targetProtocol, opts);
  if (explicit !== null) return explicit;
  const thinkingBudget = resolveThinkingBudgetTokens(body, opts);
  if (thinkingBudget === null) return 512;
  const mode = resolveThinkingBudgetAccountingMode(body, targetProtocol);
  return mode === 'additive'
    ? Math.min(512 + thinkingBudget, MAX_OUTPUT_BUDGET_CAP)
    : Math.max(512, thinkingBudget);
}

export function resolveMaxEligibleCompoundMultiplier(
  entries: readonly ResolvedChannelEntry[],
): number {
  const bestMultByRootId = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.entryChannel.enabled || !entry.physicalChannel.enabled) continue;
    const m =
      typeof entry.compoundMultiplier === 'number' &&
      Number.isFinite(entry.compoundMultiplier) &&
      entry.compoundMultiplier > 0
        ? entry.compoundMultiplier
        : 1;
    const rootId = entry.physicalChannel.id;
    const prev = bestMultByRootId.get(rootId);
    if (prev === undefined || m < prev) {
      bestMultByRootId.set(rootId, m);
    }
  }
  if (bestMultByRootId.size === 0) return 1;
  let maxMult = 0;
  for (const m of bestMultByRootId.values()) {
    if (m > maxMult) maxMult = m;
  }
  return maxMult > 0 ? maxMult : 1;
}

export function resolveMinEligibleCompoundMultiplier(
  entries: readonly ResolvedChannelEntry[],
): number {
  let minMult = Infinity;
  for (const entry of entries) {
    if (!entry.entryChannel.enabled || !entry.physicalChannel.enabled) continue;
    const m =
      typeof entry.compoundMultiplier === 'number' &&
      Number.isFinite(entry.compoundMultiplier) &&
      entry.compoundMultiplier > 0
        ? entry.compoundMultiplier
        : 1;
    if (m < minMult) minMult = m;
  }
  return Number.isFinite(minMult) && minMult > 0 ? minMult : 1;
}

/**
 * Collect every model name that a request could realistically be routed to
 * (including all virtual routing group candidate models and any channel
 * `modelMap` / fixed `upstreamModel` targets) so pre-flight budget reservation
 * always prices against the worst-case candidate in the pool.
 */
export function collectWorstCaseReserveModels(params: {
  requestModel: string;
  matchedRoutingGroup: RoutingGroupRule | null;
  reserveEntries: readonly ResolvedChannelEntry[];
}): string[] {
  const models = new Set<string>();
  const add = (m: string | null | undefined) => {
    const trimmed = m?.trim();
    if (trimmed && trimmed !== '*') {
      models.add(trimmed);
    }
  };

  const baseModels = params.matchedRoutingGroup
    ? params.matchedRoutingGroup.models
    : [params.requestModel];

  for (const m of baseModels) {
    add(m);
  }

  for (const entry of params.reserveEntries) {
    const ch = entry.physicalChannel;
    if (!ch.enabled) continue;
    const map = ch.modelMap ?? {};
    for (const m of baseModels) {
      const mappedExact = map[m];
      if (mappedExact) add(mappedExact);
      const lowerM = m.toLowerCase();
      for (const [k, v] of Object.entries(map)) {
        if (k.toLowerCase() === lowerM) {
          add(v);
        }
      }
    }
    if (ch.upstreamModel && ch.upstreamModel.trim() !== '*') {
      add(ch.upstreamModel);
    }
  }

  if (models.size === 0) {
    add(params.requestModel);
  }
  return Array.from(models);
}

export function estimateMinInputCostCny(params: {
  now: number;
  inputTokens: number;
  outputTokens?: number;
  requestUnits?: number;
  requestModel: string;
  candidateModels?: readonly string[];
  modelPricing: SystemSettings['modelPricing'];
  priceMultiplier: number;
  merchantMultiplier?: number;
  pickMode?: 'max' | 'min';
  ignoreOffPeakDiscount?: boolean;
}): number {
  if (Number.isFinite(params.priceMultiplier) && params.priceMultiplier <= 0) {
    return 0;
  }
  const merchantMult =
    typeof params.merchantMultiplier === 'number' &&
    Number.isFinite(params.merchantMultiplier) &&
    params.merchantMultiplier > 0
      ? params.merchantMultiplier
      : 1;
  const multiplier = Number.isFinite(params.priceMultiplier)
    ? params.priceMultiplier
    : 1;
  const candidates =
    params.candidateModels && params.candidateModels.length > 0
      ? params.candidateModels
      : [params.requestModel];
  const pickMin = params.pickMode === 'min';

  let chosen = pickMin ? Infinity : 0;
  for (const modelName of candidates) {
    const computed = computeSampleCost(
      {
        createdAt: params.now,
        inputTokens: Math.max(0, params.inputTokens),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: Math.max(0, params.outputTokens ?? 0),
        requestUnits: params.requestUnits,
        tier: 2,
        sourceType: 'official_payg',
        requestModel: modelName,
        upstreamModel: modelName,
        ignoreOffPeakDiscount: params.ignoreOffPeakDiscount,
      },
      params.modelPricing,
    );
    const cny =
      Math.round(
        computed.estimatedPaygCostCny * merchantMult * multiplier * 1_000_000,
      ) / 1_000_000;
    if (pickMin) {
      if (cny < chosen) chosen = cny;
    } else if (cny > chosen) {
      chosen = cny;
    }
  }
  return Number.isFinite(chosen) ? chosen : 0;
}

export function estimatePendingCostCny(params: {
  now: number;
  fallbackInputTokens: number;
  requestUnits?: number;
  body: Record<string, unknown>;
  requestModel: string;
  candidateModels?: readonly string[];
  outputTokensOverride?: number;
  targetProtocol?: ChannelProtocol;
  suffixLevel?: ReasoningSuffixLevel | null;
  modelPricing: SystemSettings['modelPricing'];
  priceMultiplier: number;
  merchantMultiplier?: number;
  ignoreOffPeakDiscount?: boolean;
}): number {
  if (Number.isFinite(params.priceMultiplier) && params.priceMultiplier <= 0) {
    return 0;
  }
  const estOut =
    params.outputTokensOverride !== undefined
      ? Math.max(0, Math.ceil(params.outputTokensOverride))
      : resolveEstimatedOutputTokens(params.body, params.targetProtocol, {
          suffixLevel: params.suffixLevel,
        });
  const merchantMult =
    typeof params.merchantMultiplier === 'number' &&
    Number.isFinite(params.merchantMultiplier) &&
    params.merchantMultiplier > 0
      ? params.merchantMultiplier
      : 1;
  const multiplier = Number.isFinite(params.priceMultiplier)
    ? params.priceMultiplier
    : 1;
  const candidates =
    params.candidateModels && params.candidateModels.length > 0
      ? params.candidateModels
      : [params.requestModel];

  let maxEstimated = 0;
  for (const modelName of candidates) {
    const computed = computeSampleCost(
      {
        createdAt: params.now,
        inputTokens: params.fallbackInputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: estOut,
        requestUnits: params.requestUnits,
        tier: 2,
        sourceType: 'official_payg',
        requestModel: modelName,
        upstreamModel: modelName,
        ignoreOffPeakDiscount: params.ignoreOffPeakDiscount,
      },
      params.modelPricing,
    );
    const estimated =
      Math.round(
        computed.estimatedPaygCostCny * merchantMult * multiplier * 1_000_000,
      ) / 1_000_000;
    if (estimated > maxEstimated) {
      maxEstimated = estimated;
    }
  }
  return maxEstimated > 0 ? maxEstimated : 0.0001;
}

export interface StreamLeaseDualTrackConfig {
  subscriptionId: string;
  planReservationId: string;
  autoFallbackWallet: boolean;
  onWalletReservationCreated?: (reservationId: string) => void;
  onPlanReservationCreated?: (planReservationId: string) => void;
}

export interface StreamLeaseOrgCascadeConfig {
  orgLeaseId: string;
}

export function createStreamLeaseExtender(params: {
  repo: FlashRepository;
  runtime: RuntimeState;
  settings: SystemSettings;
  apiKeyRecord: ApiKeyRecord;
  member: MemberRecord | null;
  effectiveModelForCheck: string;
  reservationId: string;
  initialReservedOutputTokens: number;
  hasMemberTotalCostHardLimit: boolean;
  hasMemberDailyCostHardLimit: boolean;
  hasKeyTotalCostHardLimit: boolean;
  hasKeyDailyCostHardLimit: boolean;
  effectiveKeyDailyCostLimit: number | null;
  hasMonthlyCostHardLimit: boolean;
  onWalletReservationCreated?: (reservationId: string) => void;
  dualTrack?: StreamLeaseDualTrackConfig | null;
  orgCascade?: StreamLeaseOrgCascadeConfig | null;
}): StreamLeaseExtender {
  let leasedOutputTokens = params.initialReservedOutputTokens;
  let activeWalletReservationId = params.reservationId;
  let activePlanReservationId = params.dualTrack?.planReservationId ?? '';
  const {
    repo,
    runtime,
    settings,
    apiKeyRecord,
    member,
    effectiveModelForCheck,
    hasMemberTotalCostHardLimit,
    hasMemberDailyCostHardLimit,
    hasKeyTotalCostHardLimit,
    hasKeyDailyCostHardLimit,
    effectiveKeyDailyCostLimit,
    hasMonthlyCostHardLimit,
    onWalletReservationCreated,
    dualTrack,
    orgCascade,
  } = params;
  // Defense-in-depth (P1-7): Org-scoped keys NEVER read or reserve personal wallets.
  const effectiveMember = apiKeyRecord.orgId ? null : member;

  const extendOrCreateWalletLease = (
    liveKeyId: string,
    liveMemberId: string | null,
    deltaCny: number,
  ): boolean => {
    if (deltaCny <= 0) return true;
    const safeMemberId = apiKeyRecord.orgId ? null : liveMemberId;
    if (activeWalletReservationId) {
      const ok = runtime.extendPendingCost(activeWalletReservationId, deltaCny);
      if (ok) return true;
    }
    const created = runtime.reservePendingCost(liveKeyId, safeMemberId, deltaCny);
    if (!created) return false;
    activeWalletReservationId = created;
    const notifyCreated =
      onWalletReservationCreated ?? dualTrack?.onWalletReservationCreated;
    notifyCreated?.(created);
    return true;
  };

  return ({
    observedOutputTokens,
    actualUpstreamModel,
    compoundMultiplier,
    isByokChannel,
  }) => {
    if (observedOutputTokens <= leasedOutputTokens) {
      return { ok: true, reservedUpToTokens: leasedOutputTokens };
    }
    const liveNow = Date.now();
    const liveMember = effectiveMember
      ? (repo.getMemberById(effectiveMember.id) ?? effectiveMember)
      : null;
    const liveKey = repo.getApiKeyById(apiKeyRecord.id) ?? apiKeyRecord;
    const liveMemberPending = liveMember
      ? runtime.getMemberPendingCost(liveMember.id)
      : 0;
    const liveMemberPendingMicro = liveMember
      ? runtime.getMemberPendingMicro(liveMember.id)
      : 0;
    const liveKeyPending = runtime.getKeyPendingCost(liveKey.id);
    const liveKeyPendingMicro = runtime.getKeyPendingMicro(liveKey.id);

    let nonWalletRemainingMicro = Number.POSITIVE_INFINITY;
    if (
      hasMemberDailyCostHardLimit &&
      liveMember &&
      liveMember.dailyCostLimitCny !== null
    ) {
      const today = repo.getMemberTodayEstimatedCost(liveMember.id, liveNow);
      nonWalletRemainingMicro = Math.min(
        nonWalletRemainingMicro,
        toMicroCnyInt(liveMember.dailyCostLimitCny) -
          toMicroCnyInt(today.estimatedCostCny) -
          liveMemberPendingMicro,
      );
    }
    if (hasKeyTotalCostHardLimit && liveKey.totalCostLimitCny !== null) {
      nonWalletRemainingMicro = Math.min(
        nonWalletRemainingMicro,
        toMicroCnyInt(liveKey.totalCostLimitCny) -
          toMicroCnyInt(liveKey.usedCostCny) -
          liveKeyPendingMicro,
      );
    }
    if (hasKeyDailyCostHardLimit && effectiveKeyDailyCostLimit !== null) {
      const todayKey = repo.getApiKeyTodayEstimatedCost(liveKey.id, liveNow);
      nonWalletRemainingMicro = Math.min(
        nonWalletRemainingMicro,
        toMicroCnyInt(effectiveKeyDailyCostLimit) -
          toMicroCnyInt(todayKey.estimatedCostCny) -
          liveKeyPendingMicro,
      );
    }
    if (hasMonthlyCostHardLimit) {
      const monthly = checkMonthlyCap({
        db: repo.getDatabase(),
        apiKey: liveKey,
        member: liveMember,
        keyPendingCny: liveKeyPending,
        memberPendingCny: liveMemberPending,
        now: liveNow,
      });
      nonWalletRemainingMicro = Math.min(
        nonWalletRemainingMicro,
        monthly.remainingMicro,
      );
    }

    if (nonWalletRemainingMicro <= 0) {
      metricsCollector.recordBudgetReserveAttempt(false);
      return {
        ok: false,
        reason: 'Account budget exhausted during streaming',
      };
    }

    const neededTokens = observedOutputTokens - leasedOutputTokens;
    const desiredIncrement = Math.max(
      neededTokens,
      STREAM_LEASE_STEP_OUTPUT_TOKENS,
    );
    const pricingModel = actualUpstreamModel || effectiveModelForCheck;

    // P0-2: Dual-track monthly plan incremental lease extension (plan -> optional wallet fallback -> hard cutoff)
    if (dualTrack) {
      // P2-4: If bound permanent wallet turned negative mid-stream, halt immediately
      const settledWalletMicro = liveMember
        ? getWalletSpendableMicro(liveMember, 0)
        : null;
      if (settledWalletMicro !== null && settledWalletMicro < 0) {
        metricsCollector.recordBudgetReserveAttempt(false);
        return {
          ok: false,
          reason: 'Permanent wallet is in arrears; subscription streaming halted',
        };
      }

      const db = repo.getDatabase();
      const subRepo = getSubscriptionRepository(db);
      const sub = subRepo.getSubscriptionById(dualTrack.subscriptionId);
      const plan =
        sub && sub.status === 'active' && sub.expiresAt > liveNow
          ? subRepo.getPlanByCode(sub.planCode)
          : null;

      let unspentPlanMicro = 0;
      let availablePlanMicro = 0;
      if (sub && plan) {
        const tracker = getSubscriptionBucketTracker(db);
        const usage = tracker.getWindowUsage(
          sub.id,
          sub.startedAt,
          liveNow,
          plan.durationDays * DAY_MS,
        );
        const unspentQuota = computePlanRemainingQuota({
          window5hLimitMicroCny: plan.window5hMicroCny,
          dailyLimitMicroCny: plan.dailyLimitMicroCny,
          monthlyLimitMicroCny: plan.monthlyLimitMicroCny,
          used5hMicroCny: usage.window5hSpentMicroCny,
          usedDailyMicroCny: usage.dailySpentMicroCny,
          usedMonthlyMicroCny: usage.monthlySpentMicroCny,
          pendingPlanMicroCny: 0,
        });
        unspentPlanMicro = unspentQuota.planRemainingMicroCny;
        const currentPlanPending = runtime.getPlanPendingMicro(sub.id);
        availablePlanMicro = Math.max(0, unspentPlanMicro - currentPlanPending);
      }

      const walletSpendableMicro = liveMember
        ? getWalletSpendableMicro(liveMember, liveMemberPending)
        : null;
      const walletUnlimited =
        !hasMemberTotalCostHardLimit ||
        !liveMember ||
        walletSpendableMicro === null;
      const availableWalletMicro = dualTrack.autoFallbackWallet
        ? walletUnlimited
          ? Number.POSITIVE_INFINITY
          : Math.max(0, walletSpendableMicro)
        : 0;

      let desiredPeakDeltaMicro = 0;
      const tryLeaseDualTrackStep = (
        stepTokens: number,
        enforceMinMicroFloor: boolean,
      ): boolean => {
        const peakDeltaCny = estimateMinInputCostCny({
          now: liveNow,
          inputTokens: 0,
          outputTokens: stepTokens,
          requestUnits: 0,
          requestModel: pricingModel,
          modelPricing: settings.modelPricing,
          priceMultiplier: liveKey.priceMultiplier,
          merchantMultiplier: compoundMultiplier,
          ignoreOffPeakDiscount: true,
        });
        const walletDeltaCny = estimateMinInputCostCny({
          now: liveNow,
          inputTokens: 0,
          outputTokens: stepTokens,
          requestUnits: 0,
          requestModel: pricingModel,
          modelPricing: settings.modelPricing,
          priceMultiplier: liveKey.priceMultiplier,
          merchantMultiplier: compoundMultiplier,
          ignoreOffPeakDiscount: false,
        });
        const rawPeakDeltaMicro = toMicroCnyInt(peakDeltaCny);
        if (!enforceMinMicroFloor) {
          desiredPeakDeltaMicro = rawPeakDeltaMicro;
        }
        const peakDeltaMicro =
          enforceMinMicroFloor && desiredPeakDeltaMicro > 0 && stepTokens > 0
            ? Math.max(1, rawPeakDeltaMicro)
            : rawPeakDeltaMicro;
        const walletUnitDeltaMicro =
          enforceMinMicroFloor && desiredPeakDeltaMicro > 0 && stepTokens > 0
            ? Math.max(1, toMicroCnyInt(walletDeltaCny))
            : toMicroCnyInt(walletDeltaCny);
        if (peakDeltaMicro <= 0) {
          leasedOutputTokens += stepTokens;
          return true;
        }

        // 1) Try covering completely from remaining monthly plan quota (peak rate)
        if (
          availablePlanMicro >= peakDeltaMicro &&
          peakDeltaMicro <= nonWalletRemainingMicro
        ) {
          let extendedPlan = false;
          if (activePlanReservationId) {
            extendedPlan = extendPlanPendingMicroByReservationId(
              activePlanReservationId,
              peakDeltaMicro,
              unspentPlanMicro,
            );
          } else {
            const createdPlanId = runtime.reservePlanPendingMicro(
              dualTrack.subscriptionId,
              peakDeltaMicro,
            );
            if (createdPlanId) {
              activePlanReservationId = createdPlanId;
              dualTrack.onPlanReservationCreated?.(createdPlanId);
              extendedPlan = true;
            }
          }
          if (extendedPlan) {
            leasedOutputTokens += stepTokens;
            return true;
          }
        }

        // 2) Plan remainder insufficient -> if autoFallbackWallet enabled, split remaining into wallet lease
        if (!dualTrack.autoFallbackWallet) {
          return false;
        }
        const planPartMicro = Math.min(availablePlanMicro, peakDeltaMicro);
        const uncoveredPeakMicro = peakDeltaMicro - planPartMicro;
        const walletPartMicro =
          walletUnitDeltaMicro < peakDeltaMicro
            ? Math.ceil(
                (uncoveredPeakMicro * walletUnitDeltaMicro) /
                  Math.max(1, peakDeltaMicro),
              )
            : uncoveredPeakMicro;

        if (
          planPartMicro + walletPartMicro > nonWalletRemainingMicro ||
          walletPartMicro > availableWalletMicro
        ) {
          return false;
        }

        let actualPlanMicro = planPartMicro;
        if (actualPlanMicro > 0) {
          let okPlan = false;
          if (activePlanReservationId) {
            okPlan = extendPlanPendingMicroByReservationId(
              activePlanReservationId,
              actualPlanMicro,
              unspentPlanMicro,
            );
          } else {
            const createdPlanId = runtime.reservePlanPendingMicro(
              dualTrack.subscriptionId,
              actualPlanMicro,
            );
            if (createdPlanId) {
              activePlanReservationId = createdPlanId;
              dualTrack.onPlanReservationCreated?.(createdPlanId);
              okPlan = true;
            }
          }
          if (!okPlan) {
            actualPlanMicro = 0;
          }
        }

        const effectiveUncoveredPeak = peakDeltaMicro - actualPlanMicro;
        const effectiveWalletMicro =
          walletUnitDeltaMicro < peakDeltaMicro
            ? Math.ceil(
                (effectiveUncoveredPeak * walletUnitDeltaMicro) /
                  Math.max(1, peakDeltaMicro),
              )
            : effectiveUncoveredPeak;
        if (
          actualPlanMicro + effectiveWalletMicro > nonWalletRemainingMicro ||
          effectiveWalletMicro > availableWalletMicro
        ) {
          return false;
        }
        if (effectiveWalletMicro > 0) {
          const okWallet = extendOrCreateWalletLease(
            liveKey.id,
            liveMember?.id ?? null,
            effectiveWalletMicro / 1_000_000,
          );
          if (!okWallet) return false;
        }
        leasedOutputTokens += stepTokens;
        return true;
      };

      if (
        tryLeaseDualTrackStep(desiredIncrement, false) ||
        (desiredIncrement !== neededTokens &&
          tryLeaseDualTrackStep(neededTokens, true))
      ) {
        metricsCollector.recordBudgetReserveAttempt(true);
        return { ok: true, reservedUpToTokens: leasedOutputTokens };
      }

      metricsCollector.recordBudgetReserveAttempt(false);
      return {
        ok: false,
        reason: dualTrack.autoFallbackWallet
          ? 'Subscription quota and wallet balance exhausted during streaming'
          : 'Subscription quota exhausted during streaming (hard stop)',
      };
    }

    // Standard wallet-only / key-cap stream lease extension
    let remainingMicro = nonWalletRemainingMicro;
    if (hasMemberTotalCostHardLimit && liveMember) {
      const sp = getWalletSpendableMicro(liveMember, liveMemberPending);
      if (sp !== null) remainingMicro = Math.min(remainingMicro, sp);
    }
    if (remainingMicro <= 0) {
      metricsCollector.recordBudgetReserveAttempt(false);
      return {
        ok: false,
        reason: 'Account budget exhausted during streaming',
      };
    }

    const desiredDeltaCny = estimateMinInputCostCny({
      now: liveNow,
      inputTokens: 0,
      outputTokens: desiredIncrement,
      requestUnits: 0,
      requestModel: pricingModel,
      modelPricing: settings.modelPricing,
      priceMultiplier: liveKey.priceMultiplier,
      merchantMultiplier: compoundMultiplier,
    });
    const desiredDeltaMicro = toMicroCnyInt(desiredDeltaCny);

    if (desiredDeltaMicro <= remainingMicro) {
      const orgExt = orgCascade
        ? tryExtendOrgCascadeStreamLease({
            db: repo.getDatabase(),
            runtime,
            apiKeyRecord: liveKey,
            orgLeaseId: orgCascade.orgLeaseId,
            deltaMicro: desiredDeltaMicro,
            now: liveNow,
            isByokChannel,
          })
        : { ok: true as const };
      if (
        orgExt.ok &&
        extendOrCreateWalletLease(
          liveKey.id,
          liveMember?.id ?? null,
          desiredDeltaCny,
        )
      ) {
        leasedOutputTokens += desiredIncrement;
        metricsCollector.recordBudgetReserveAttempt(true);
        return { ok: true, reservedUpToTokens: leasedOutputTokens };
      }
    }

    const minDeltaCny = estimateMinInputCostCny({
      now: liveNow,
      inputTokens: 0,
      outputTokens: neededTokens,
      requestUnits: 0,
      requestModel: pricingModel,
      modelPricing: settings.modelPricing,
      priceMultiplier: liveKey.priceMultiplier,
      merchantMultiplier: compoundMultiplier,
    });
    const rawMinDeltaMicro = toMicroCnyInt(minDeltaCny);
    const minDeltaMicro =
      desiredDeltaMicro > 0 && neededTokens > 0
        ? Math.max(1, rawMinDeltaMicro)
        : rawMinDeltaMicro;
    const effectiveMinDeltaCny = minDeltaMicro / 1_000_000;
    if (minDeltaMicro <= remainingMicro) {
      const orgExtMin = orgCascade
        ? tryExtendOrgCascadeStreamLease({
            db: repo.getDatabase(),
            runtime,
            apiKeyRecord: liveKey,
            orgLeaseId: orgCascade.orgLeaseId,
            deltaMicro: minDeltaMicro,
            now: liveNow,
            isByokChannel,
          })
        : { ok: true as const };
      if (
        orgExtMin.ok &&
        extendOrCreateWalletLease(
          liveKey.id,
          liveMember?.id ?? null,
          effectiveMinDeltaCny,
        )
      ) {
        leasedOutputTokens += neededTokens;
        metricsCollector.recordBudgetReserveAttempt(true);
        return { ok: true, reservedUpToTokens: leasedOutputTokens };
      }
      if (!orgExtMin.ok) {
        metricsCollector.recordBudgetReserveAttempt(false);
        return { ok: false, reason: orgExtMin.reason };
      }
    }

    metricsCollector.recordBudgetReserveAttempt(false);
    return {
      ok: false,
      reason: 'Account budget exhausted during streaming',
    };
  };
}
