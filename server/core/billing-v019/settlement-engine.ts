import type { BillingPayer } from '../billing-chain.js';
import {
  MICRO_CNY_PER_CNY_INT,
  cnyMicroToCreditsMicroWithTail,
  creditsPerCnyToMicro,
  creditsToCreditsMicro,
  type CreditRoundingMode,
} from '../credits/units.js';
import {
  computeShadowChannelCost,
  extractUpstreamCostFromResponse,
} from '../cost-billing/adapter.js';
import { loadChannelCostConfigFromDb } from '../cost-billing/recorder.js';
import { computeSampleCost, wildcardMatch } from '../pricing.js';
import type { ResolvedChannelEntry, RouteCandidate } from '../router.js';
import {
  evaluateChannelModelAccess,
  type PlanTierAccessContext,
} from '../router/tier-gate.js';
import type { ScopedPromoAllocation } from '../runtime/lease-store.js';
import { getSubscriptionBucketTracker } from '../subscriptions/bucket-tracker.js';
import {
  SUBSCRIPTION_POOL_ACCOUNT_ID,
  computePlanRemainingQuota,
  isPlanModelAllowed,
} from '../subscriptions/dual-track-billing.js';
import { microCnyToCny } from '../subscriptions/plans-catalog.js';
import { DAY_MS } from '../time.js';
import { CreditsRepository } from '../../db/credits-repo.js';
import {
  getActiveWalletGeneralPromoHoldMicroCny,
  getActiveWalletMediaHoldMicroCny,
} from '../../db/media/media-holds-repo.js';
import type { InsertLedgerEntryInput } from '../../db/ledger-repo.js';
import {
  getWalletSpendableMicro,
  toMicroCnyInt,
  type ChannelRecord,
  type MemberRecord,
} from '../../db/repositories.js';
import {
  ScopedPromoRepository,
  type ScopedPromoGrantRecord,
} from '../../db/scoped-promo-repo.js';
import {
  PLATFORM_MERCHANT_ID,
  toPlainObject,
  type FlashDatabase,
  type SystemSettings,
} from '../../db/sqlite.js';
import {
  getSubscriptionRepository,
  type ActiveUserSubscription,
} from '../../db/subscription-repo.js';

import {
  evaluateFailoverCandidate,
  extractPaidFallbackPreference,
  extractRequestFailoverPolicy,
  loadFailoverPoliciesFromDb,
  parseFailoverPolicyJson,
  quoteCandidateChannelForRequest,
  resolveStrictestFailoverPolicy,
  setApiKeyFailoverPricePolicy,
  setMemberFailoverPricePolicy,
  setSiteFailoverPricePolicy,
  type CandidatePriceQuote,
  type EffectiveFailoverPolicy,
  type FailoverEvaluationResult,
  type FailoverPricePolicyInput,
  type FailoverPricePolicyMode,
} from './failover-policy.js';

export {
  evaluateFailoverCandidate,
  extractPaidFallbackPreference,
  extractRequestFailoverPolicy,
  loadFailoverPoliciesFromDb,
  parseFailoverPolicyJson,
  quoteCandidateChannelForRequest,
  resolveStrictestFailoverPolicy,
  setApiKeyFailoverPricePolicy,
  setMemberFailoverPricePolicy,
  setSiteFailoverPricePolicy,
  type CandidatePriceQuote,
  type EffectiveFailoverPolicy,
  type FailoverEvaluationResult,
  type FailoverPricePolicyInput,
  type FailoverPricePolicyMode,
};

export const SCOPED_PROMO_POOL_ACCOUNT_ID = 'platform_scoped_promo_pool';
export const OVER_AUTH_ABSORB_ACCOUNT_ID = 'platform_over_auth_absorb';

export interface FourTierPreFlightPlan {
  allowed: boolean;
  errorStatus: number;
  errorCode: string | null;
  errorMessage: string;
  scopedPromoAvailableMicro: number;
  planAvailableMicro: number;
  generalPromoAvailableMicro: number;
  paidAvailableMicro: number;
  planApplicable: boolean;
  applicableSubscriptionId: string | null;
  applicablePlanCode: string | null;
  allowGeneralPromo: boolean;
  allowPaidFallback: boolean;
  authorizedTotalBudgetMicroCny: number | null;
  authorizedMaxCreditsMicro: number | null;
  scopedPromoAllocations: ScopedPromoAllocation[];
  scopedPromoReserveMicro: number;
  planReserveMicro: number;
  walletReserveMicro: number;
}

export interface RequestBillingSnapshotRecord {
  requestId: string;
  createdAt: number;
  updatedAt: number;
  userId: string | null;
  walletMemberId: string | null;
  apiKeyId: string | null;
  requestModel: string;
  routableModel: string;
  servedChannelId: string | null;
  servedUpstreamModel: string | null;
  billingSource: string;
  priceVersion: number;
  saleCreditsPerCny: number;
  failoverPolicy: EffectiveFailoverPolicy;
  firstQuoteCreditsMicro: number;
  authorizedMaxCreditsMicro: number | null;
  allowPaidFallback: boolean;
  scopedPromoDeductedMicroCny: number;
  planDeductedMicroCny: number;
  generalPromoDeductedMicroCny: number;
  paidDeductedMicroCny: number;
  totalSettledMicroCny: number;
  totalSettledCreditsMicro: number;
  overAuthDeltaCreditsMicro: number;
  scopedPromoGrants: Array<{
    grantId: string;
    grantLabel: string;
    consumedMicroCny: number;
  }>;
  subscriptionId: string | null;
  status: 'reserved' | 'settled' | 'reconciled' | 'released';
  meta: Record<string, unknown>;
}

/**
 * Checks whether a specific active subscription is eligible to cover a channel.
 * A Lite subscription MUST NEVER cover a Pro-only (`allowedPlanCodes: ['plan_coding_pro']`)
 * channel or third-party merchant channel.
 */
export function isSubscriptionEligibleForChannel(
  planCode: string,
  allowedModels: readonly string[],
  requestModel: string,
  channel: Pick<
    ChannelRecord,
    'ownerMerchantId' | 'allowedPlanCodes'
  >,
): boolean {
  if (channel.ownerMerchantId !== PLATFORM_MERCHANT_ID) return false;
  if (!isPlanModelAllowed(allowedModels, requestModel)) return false;
  const requiredPlans = channel.allowedPlanCodes ?? [];
  if (requiredPlans.length > 0 && !requiredPlans.includes(planCode)) {
    return false;
  }
  return true;
}

/**
 * Computes the 4-tier pre-flight authorization & reservation plan in strict order:
 * 1. Matching scoped promo grants (earliest-expiring first, minus in-flight pending)
 * 2. Applicable monthly subscription plan (ONLY if eligible for candidate channel tier)
 * 3. General wallet promo balance (ONLY if allowed for this tier & fallback policy)
 * 4. Paid wallet balance (ONLY if paid fallback is authorized)
 */
export function planFourTierAuthorization(params: {
  db: FlashDatabase;
  getPlanPendingMicro: (subscriptionId: string) => number;
  getScopedPromoPendingMicro: (grantId: string) => number;
  ownerUserId?: string | null;
  member: MemberRecord | null;
  memberPendingMicro: number;
  requestModel: string;
  accessibleEntries: readonly ResolvedChannelEntry[];
  tierCtx: PlanTierAccessContext;
  explicitPaidAuth: boolean;
  explicitPaidFallbackPref: boolean | null;
  reserveCostMicro: number;
  minGuaranteedInputMicro: number;
  saleCreditsPerCny: number;
  roundingMode: CreditRoundingMode;
  now?: number;
}): FourTierPreFlightPlan {
  const now = params.now ?? Date.now();
  const estMicro = Math.max(0, Math.round(params.reserveCostMicro));
  const minInputMicro = Math.max(0, Math.round(params.minGuaranteedInputMicro));
  const saleRateMicro = creditsPerCnyToMicro(params.saleCreditsPerCny);

  // Inspect access modes across accessible entries
  const decisions = params.accessibleEntries.map((entry) => ({
    entry,
    decision: evaluateChannelModelAccess(
      entry.entryChannel,
      params.requestModel,
      params.tierCtx,
    ),
  }));
  const allowedEntries = decisions.filter((d) => d.decision.allowed);
  const allHighTier =
    allowedEntries.length > 0 &&
    allowedEntries.every(
      (d) => (d.entry.entryChannel.allowedPlanCodes ?? []).length > 0,
    );
  const hasAnyPlanAccess = allowedEntries.some(
    (d) => d.decision.accessMode === 'plan' || d.decision.accessMode === 'standard',
  );
  const hasAnyPaidAuthAccess = allowedEntries.some(
    (d) =>
      d.decision.accessMode === 'paid_authorized' ||
      d.decision.accessMode === 'standard',
  );

  // Tier 1: Matching active scoped promo grants (earliest-expiring first, deduplicated across entries)
  const promoRepo = new ScopedPromoRepository(params.db);
  const grantById = new Map<string, ScopedPromoGrantRecord>();
  for (const { entry } of allowedEntries) {
    const ch = entry.entryChannel;
    const grants = promoRepo.listMatchingActiveGrants({
      userId: params.ownerUserId,
      walletMemberId: params.member?.id ?? null,
      channelMerchantId: ch.ownerMerchantId,
      channelGroup: ch.channelGroup,
      model: params.requestModel,
      now,
    });
    for (const g of grants) {
      if (!grantById.has(g.id)) {
        grantById.set(g.id, g);
      }
    }
  }
  const orderedGrants = Array.from(grantById.values()).sort((a, b) => {
    const expA = a.expiresAt ?? Number.MAX_SAFE_INTEGER;
    const expB = b.expiresAt ?? Number.MAX_SAFE_INTEGER;
    if (expA !== expB) return expA - expB;
    return a.createdAt - b.createdAt;
  });

  const grantAvailableList: Array<{ grant: ScopedPromoGrantRecord; avail: number }> = [];
  let scopedPromoAvailableMicro = 0;
  for (const grant of orderedGrants) {
    const pending = Math.max(0, params.getScopedPromoPendingMicro(grant.id));
    const avail = Math.max(0, grant.remainingMicroCny - pending);
    if (avail > 0) {
      grantAvailableList.push({ grant, avail });
      scopedPromoAvailableMicro += avail;
    }
  }

  // Tier 2: Applicable monthly subscription
  const subRepo = getSubscriptionRepository(params.db);
  const activeSub = subRepo.getActiveSubscriptionForCaller(
    params.ownerUserId,
    params.member?.id ?? null,
    now,
  );
  const planEligibleForAnyChannel =
    activeSub !== null &&
    allowedEntries.some(
      ({ entry }) =>
        !entry.isResale &&
        entry.chainChannels.every(
          (ch) => ch.ownerMerchantId === PLATFORM_MERCHANT_ID,
        ) &&
        isSubscriptionEligibleForChannel(
          activeSub.plan.code,
          activeSub.plan.allowedModels,
          params.requestModel,
          entry.entryChannel,
        ),
    );

  let planAvailableMicro = 0;
  if (activeSub && planEligibleForAnyChannel) {
    const tracker = getSubscriptionBucketTracker(params.db);
    const usage = tracker.getWindowUsage(
      activeSub.subscription.id,
      activeSub.subscription.startedAt,
      now,
      activeSub.plan.durationDays * DAY_MS,
    );
    const quota = computePlanRemainingQuota({
      window5hEnabled: activeSub.plan.window5hEnabled,
      dailyLimitEnabled: activeSub.plan.dailyLimitEnabled,
      monthlyLimitEnabled: activeSub.plan.monthlyLimitEnabled,
      window5hLimitMicroCny: activeSub.plan.window5hMicroCny,
      dailyLimitMicroCny: activeSub.plan.dailyLimitMicroCny,
      monthlyLimitMicroCny: activeSub.plan.monthlyLimitMicroCny,
      used5hMicroCny: usage.window5hSpentMicroCny,
      usedDailyMicroCny: usage.dailySpentMicroCny,
      usedMonthlyMicroCny: usage.monthlySpentMicroCny,
      pendingPlanMicroCny: params.getPlanPendingMicro(activeSub.subscription.id),
    });
    planAvailableMicro = quota.planRemainingMicroCny;
  }

  // Tier 3 & Tier 4: General promo & Paid wallet balance
  const member = params.member;
  const walletUnlimited =
    !member ||
    !member.enforceTotalCostLimit ||
    member.totalCostLimitCny === null;
  const spendableMicro = member
    ? getWalletSpendableMicro(member, params.memberPendingMicro / 1_000_000)
    : null;
  const positiveSpendable =
    spendableMicro !== null ? Math.max(0, spendableMicro) : 0;
  const rawGeneralPromoRem = member
    ? Math.max(
        0,
        toMicroCnyInt(member.promoCreditCny) -
          toMicroCnyInt(member.promoUsedCny),
      )
    : 0;
  const rawGeneralPromoAvail = walletUnlimited
    ? rawGeneralPromoRem
    : Math.min(rawGeneralPromoRem, positiveSpendable);
  const rawPaidAvail = walletUnlimited
    ? Number.POSITIVE_INFINITY
    : Math.max(0, positiveSpendable - rawGeneralPromoAvail);

  // Determine authorization for Tier 3 (general promo) & Tier 4 (paid fallback)
  let allowGeneralPromo = true;
  let allowPaidFallback = true;

  if (allHighTier && !hasAnyPlanAccess) {
    // High-tier channel unlocked ONLY by scoped trial promo and/or explicit paid auth:
    // General promo NEVER unlocks high-tier resources!
    allowGeneralPromo = false;
    allowPaidFallback = params.explicitPaidAuth && hasAnyPaidAuthAccess;
  } else if (activeSub && planEligibleForAnyChannel) {
    // Active applicable subscription: honour subscription's autoFallbackWallet unless explicitly overridden
    const subFallback = activeSub.subscription.autoFallbackWallet;
    if (!subFallback) {
      allowGeneralPromo = false;
      allowPaidFallback = false;
    }
  }

  if (params.explicitPaidFallbackPref === false) {
    allowPaidFallback = false;
  } else if (
    params.explicitPaidFallbackPref === true &&
    !(allHighTier && !params.explicitPaidAuth && !hasAnyPlanAccess)
  ) {
    allowPaidFallback = true;
  }

  const generalPromoAvailableMicro = allowGeneralPromo ? rawGeneralPromoAvail : 0;
  const paidAvailableMicro = allowPaidFallback
    ? Number.isFinite(rawPaidAvail)
      ? rawPaidAvail
      : Number.MAX_SAFE_INTEGER
    : 0;

  const isUnlimitedEffective = allowPaidFallback && walletUnlimited;
  const authorizedTotalBudgetMicroCny = isUnlimitedEffective
    ? null
    : scopedPromoAvailableMicro +
      planAvailableMicro +
      generalPromoAvailableMicro +
      (allowPaidFallback ? Math.max(0, rawPaidAvail) : 0);

  const authorizedMaxCreditsMicro =
    authorizedTotalBudgetMicroCny !== null
      ? cnyMicroToCreditsMicroWithTail(
          authorizedTotalBudgetMicroCny,
          saleRateMicro,
          params.roundingMode,
        ).creditsMicro
      : null;

  // Allocate `estMicro` strictly in 4-tier order: Scoped Promo -> Applicable Plan -> General Promo -> Paid
  let needed = estMicro;
  const scopedPromoAllocations: ScopedPromoAllocation[] = [];
  let scopedPromoReserveMicro = 0;
  for (const item of grantAvailableList) {
    if (needed <= 0) break;
    const take = Math.min(needed, item.avail);
    if (take > 0) {
      scopedPromoAllocations.push({ grantId: item.grant.id, amountMicro: take });
      scopedPromoReserveMicro += take;
      needed -= take;
    }
  }

  let planReserveMicro = 0;
  if (needed > 0 && planEligibleForAnyChannel && planAvailableMicro > 0) {
    planReserveMicro = Math.min(needed, planAvailableMicro);
    needed -= planReserveMicro;
  }

  let walletReserveMicro = 0;
  if (needed > 0 && generalPromoAvailableMicro > 0) {
    const takePromo = Math.min(needed, generalPromoAvailableMicro);
    walletReserveMicro += takePromo;
    needed -= takePromo;
  }
  if (needed > 0 && allowPaidFallback) {
    if (walletUnlimited) {
      walletReserveMicro += needed;
      needed = 0;
    } else if (rawPaidAvail > 0) {
      const takePaid = Math.min(needed, rawPaidAvail);
      walletReserveMicro += takePaid;
      needed -= takePaid;
    }
  }

  const minUncovered =
    !isUnlimitedEffective &&
    authorizedTotalBudgetMicroCny !== null &&
    (authorizedTotalBudgetMicroCny < estMicro ||
      authorizedTotalBudgetMicroCny < minInputMicro);

  if (needed > 0 || minUncovered) {
    const isTrialHighTierBlock = allHighTier && !hasAnyPlanAccess && !allowPaidFallback;
    const isPlanHardStop =
      !isTrialHighTierBlock &&
      planEligibleForAnyChannel &&
      Boolean(activeSub) &&
      !activeSub!.subscription.autoFallbackWallet &&
      !allowPaidFallback &&
      scopedPromoAvailableMicro === 0;
    return {
      allowed: false,
      errorStatus: isTrialHighTierBlock ? 403 : 429,
      errorCode: isTrialHighTierBlock
        ? 'scoped_promo_insufficient_paid_auth_required'
        : isPlanHardStop
          ? 'subscription_quota_hard_stop'
          : 'authorized_budget_insufficient',
      errorMessage: isTrialHighTierBlock
        ? '当前高阶模型的定向体验券剩余额度不足以覆盖本次请求，且未开启实付按量授权（不会扣减不适用月卡），请缩短输出或开启实付授权'
        : isPlanHardStop
          ? '当前包月套餐额度已用尽，且已开启「禁止自动回退余额」（硬停机），未动用实付钱包余额'
          : '当前已授权的可用权益（定向券/适用月卡/赠金/实付）不足以覆盖本次请求预估消耗',
      scopedPromoAvailableMicro,
      planAvailableMicro,
      generalPromoAvailableMicro,
      paidAvailableMicro: Number.isFinite(rawPaidAvail) && allowPaidFallback ? rawPaidAvail : 0,
      planApplicable: planEligibleForAnyChannel,
      applicableSubscriptionId:
        planEligibleForAnyChannel && activeSub ? activeSub.subscription.id : null,
      applicablePlanCode:
        planEligibleForAnyChannel && activeSub ? activeSub.plan.code : null,
      allowGeneralPromo,
      allowPaidFallback,
      authorizedTotalBudgetMicroCny,
      authorizedMaxCreditsMicro,
      scopedPromoAllocations: [],
      scopedPromoReserveMicro: 0,
      planReserveMicro: 0,
      walletReserveMicro: 0,
    };
  }

  return {
    allowed: true,
    errorStatus: 200,
    errorCode: null,
    errorMessage: '',
    scopedPromoAvailableMicro,
    planAvailableMicro,
    generalPromoAvailableMicro,
    paidAvailableMicro: Number.isFinite(rawPaidAvail) && allowPaidFallback ? rawPaidAvail : 0,
    planApplicable: planEligibleForAnyChannel,
    applicableSubscriptionId:
      planEligibleForAnyChannel && activeSub ? activeSub.subscription.id : null,
    applicablePlanCode:
      planEligibleForAnyChannel && activeSub ? activeSub.plan.code : null,
    allowGeneralPromo,
    allowPaidFallback,
    authorizedTotalBudgetMicroCny,
    authorizedMaxCreditsMicro,
    scopedPromoAllocations,
    scopedPromoReserveMicro,
    planReserveMicro,
    walletReserveMicro,
  };
}

/**
 * Rewrites the `usage_charge` debit entry in a double-entry billing batch across
 * the 4 waterfall tiers (`platform_scoped_promo_pool`, `platform_subscription_pool`,
 * `platform_over_auth_absorb`, and user `wallet`), strictly preserving 0-micro-CNY
 * global zero-sum AND exact `members` wallet parity!
 */
export function rewriteLedgerEntriesForFourTier(
  entries: InsertLedgerEntryInput[],
  opts: {
    payer: BillingPayer;
    scopedPromoMicro: number;
    planMicro: number;
    walletMicro: number;
    overAuthAbsorbMicro: number;
    scopedPromoNote: string;
    subscriptionId: string | null;
    planCode: string | null;
  },
): InsertLedgerEntryInput[] {
  const scopedMicro = Math.max(0, Math.round(opts.scopedPromoMicro));
  const planMicro = Math.max(0, Math.round(opts.planMicro));
  const walletMicro = Math.max(0, Math.round(opts.walletMicro));
  const absorbMicro = Math.max(0, Math.round(opts.overAuthAbsorbMicro));

  if (scopedMicro <= 0 && planMicro <= 0 && absorbMicro <= 0) {
    return entries;
  }

  const next: InsertLedgerEntryInput[] = [];
  let replaced = false;

  for (const entry of entries) {
    if (!replaced && entry.kind === 'usage_charge') {
      replaced = true;
      if (scopedMicro > 0) {
        next.push({
          ...entry,
          id: undefined,
          accountType: 'platform',
          accountId: SCOPED_PROMO_POOL_ACCOUNT_ID,
          kind: 'usage_charge',
          amountCny: -microCnyToCny(scopedMicro),
          merchantId: null,
          note: opts.scopedPromoNote || 'scoped_promo',
        });
      }
      if (planMicro > 0) {
        next.push({
          ...entry,
          id: undefined,
          accountType: 'platform',
          accountId: SUBSCRIPTION_POOL_ACCOUNT_ID,
          kind: 'usage_charge',
          amountCny: -microCnyToCny(planMicro),
          merchantId: null,
          note: `plan:${opts.planCode ?? ''}:${opts.subscriptionId ?? ''}`,
        });
      }
      if (walletMicro > 0) {
        next.push({
          ...entry,
          id: undefined,
          accountType: opts.payer.accountType,
          accountId: opts.payer.accountId,
          kind: 'usage_charge',
          amountCny: -microCnyToCny(walletMicro),
          merchantId: null,
          note:
            scopedMicro > 0 || planMicro > 0
              ? 'waterfall_wallet_remainder'
              : entry.note,
        });
      }
      if (absorbMicro > 0) {
        next.push({
          ...entry,
          id: undefined,
          accountType: 'platform',
          accountId: OVER_AUTH_ABSORB_ACCOUNT_ID,
          kind: 'usage_charge',
          amountCny: -microCnyToCny(absorbMicro),
          merchantId: null,
          note: 'over_auth_protected',
        });
      }
      continue;
    }
    next.push(entry);
  }

  return next;
}

export interface FourTierSettlementInput {
  db: FlashDatabase;
  requestId: string;
  apiKeyId: string | null;
  ownerUserId: string | null;
  walletMemberId: string | null;
  requestModel: string;
  routableModel: string;
  servedChannel: Pick<
    ChannelRecord,
    'id' | 'ownerMerchantId' | 'channelGroup' | 'allowedPlanCodes'
  > | null;
  servedUpstreamModel: string;
  billingSource: string;
  priceVersion: number;
  saleCreditsPerCny: number;
  roundingMode: CreditRoundingMode;
  totalCostMicroCny: number;
  totalTokensDelta: number;
  payer: BillingPayer;
  ledgerInputs: InsertLedgerEntryInput[];
  allowPlan: boolean;
  lockedSubscriptionId: string | null;
  allowGeneralPromo: boolean;
  allowPaidFallback: boolean;
  failoverPolicy?: EffectiveFailoverPolicy | null;
  firstQuoteCreditsMicro?: number;
  authorizedMaxCreditsMicro?: number | null;
  now: number;
}

export interface FourTierSettlementOutput {
  alreadySettled: boolean;
  scopedPromoMicroCny: number;
  planMicroCny: number;
  generalPromoMicroCny: number;
  paidMicroCny: number;
  walletTotalMicroCny: number;
  overAuthAbsorbMicroCny: number;
  subscriptionId: string | null;
  planCode: string | null;
  scopedPromoGrants: Array<{
    grantId: string;
    grantLabel: string;
    consumedMicroCny: number;
  }>;
  ledgerInputs: InsertLedgerEntryInput[];
}

/**
 * Executes the atomic 4-tier settlement inside `LogsLedgerRepo`'s active SQLite
 * SAVEPOINT:
 * 1) Idempotency check on `request_billing_snapshots` (prevents duplicate settlement on replay)
 * 2) Tier 1: Matching active scoped promo grants (earliest-expiry first, guarded SQLite UPDATE)
 * 3) Tier 2: Applicable monthly plan (verified against served channel `allowedPlanCodes` & `mch_platform`)
 * 4) Tier 3 + Tier 4: General promo -> Paid wallet (respecting `allowGeneralPromo` & `allowPaidFallback`)
 * 5) Rewrites `ledgerInputs` preserving global 0-micro-CNY zero-sum + exact wallet parity
 * 6) Syncs `wallet_credit_accounts` & `credit_ledger_entries` (when credit account exists)
 * 7) Persists `request_billing_snapshots` (`status = 'settled'`) in the same SAVEPOINT
 */
export function settleFourTierInSavepoint(
  input: FourTierSettlementInput,
): FourTierSettlementOutput {
  const { db, requestId, now } = input;
  const totalMicro = Math.max(0, Math.round(input.totalCostMicroCny));
  const saleRateMicro = creditsPerCnyToMicro(input.saleCreditsPerCny);

  // Idempotency guard: if this requestId was already settled, do NOT deduct twice!
  const existingSnap = db.raw
    .prepare(
      'SELECT status, scoped_promo_deducted_micro_cny, plan_deducted_micro_cny, general_promo_deducted_micro_cny, paid_deducted_micro_cny, subscription_id FROM request_billing_snapshots WHERE request_id = ? LIMIT 1',
    )
    .get(requestId) as
    | {
        status?: string;
        scoped_promo_deducted_micro_cny?: number;
        plan_deducted_micro_cny?: number;
        general_promo_deducted_micro_cny?: number;
        paid_deducted_micro_cny?: number;
        subscription_id?: string | null;
      }
    | undefined;
  if (
    existingSnap &&
    (existingSnap.status === 'settled' || existingSnap.status === 'reconciled')
  ) {
    const gp = Number(existingSnap.general_promo_deducted_micro_cny ?? 0);
    const pd = Number(existingSnap.paid_deducted_micro_cny ?? 0);
    return {
      alreadySettled: true,
      scopedPromoMicroCny: Number(existingSnap.scoped_promo_deducted_micro_cny ?? 0),
      planMicroCny: Number(existingSnap.plan_deducted_micro_cny ?? 0),
      generalPromoMicroCny: gp,
      paidMicroCny: pd,
      walletTotalMicroCny: gp + pd,
      overAuthAbsorbMicroCny: 0,
      subscriptionId: existingSnap.subscription_id ?? null,
      planCode: null,
      scopedPromoGrants: [],
      ledgerInputs: input.ledgerInputs,
    };
  }

  let remainingMicro = totalMicro;

  // Tier 1: Matching scoped promo grants (earliest-expiring first)
  let scopedPromoMicroCny = 0;
  let scopedPromoGrants: Array<{
    grantId: string;
    grantLabel: string;
    consumedMicroCny: number;
  }> = [];
  if (
    remainingMicro > 0 &&
    input.servedChannel &&
    (input.ownerUserId || input.walletMemberId)
  ) {
    const promoRepo = new ScopedPromoRepository(db);
    const consumed = promoRepo.consumeMatchingGrantsInTransaction({
      userId: input.ownerUserId,
      walletMemberId: input.walletMemberId,
      channelMerchantId: input.servedChannel.ownerMerchantId,
      channelGroup: input.servedChannel.channelGroup,
      model: input.routableModel || input.requestModel,
      amountMicroCny: remainingMicro,
      now,
    });
    scopedPromoMicroCny = consumed.totalConsumedMicroCny;
    scopedPromoGrants = consumed.consumptions;
    remainingMicro = Math.max(0, remainingMicro - scopedPromoMicroCny);
  }

  // P0-1 hard isolation check: direct repo bypass attempting plan settlement against a third-party merchant channel
  if (
    remainingMicro > 0 &&
    input.allowPlan &&
    input.servedChannel &&
    input.servedChannel.ownerMerchantId !== PLATFORM_MERCHANT_ID &&
    (input.ownerUserId || input.walletMemberId) &&
    input.ledgerInputs.some(
      (e) =>
        e.kind === 'merchant_earning' &&
        e.merchantId &&
        e.merchantId !== PLATFORM_MERCHANT_ID,
    )
  ) {
    const subRepo = getSubscriptionRepository(db);
    const active = subRepo.getActiveSubscriptionForCaller(
      input.ownerUserId,
      input.walletMemberId,
      now,
    );
    if (
      active &&
      isPlanModelAllowed(
        active.plan.allowedModels,
        input.routableModel || input.requestModel,
      )
    ) {
      throw new Error(
        `Subscription pool ledger isolation violation: cannot settle monthly plan (${active.plan.code}) on third-party merchant channel ${input.servedChannel.id}`,
      );
    }
  }

  // Tier 2: Applicable monthly subscription plan
  let planMicroCny = 0;
  let settledSubId: string | null = null;
  let settledPlanCode: string | null = null;
  if (
    remainingMicro > 0 &&
    input.allowPlan &&
    input.servedChannel &&
    input.servedChannel.ownerMerchantId === PLATFORM_MERCHANT_ID &&
    (input.ownerUserId || input.walletMemberId)
  ) {
    const subRepo = getSubscriptionRepository(db);
    let active: ActiveUserSubscription | null = null;
    if (input.lockedSubscriptionId) {
      const lockedSub = subRepo.getSubscriptionById(input.lockedSubscriptionId);
      if (lockedSub) {
        const lockedPlan = subRepo.getPlanByCode(lockedSub.planCode);
        if (lockedPlan) {
          active = { subscription: lockedSub, plan: lockedPlan };
        }
      }
    } else {
      active = subRepo.getActiveSubscriptionForCaller(
        input.ownerUserId,
        input.walletMemberId,
        now,
      );
    }
    if (
      active &&
      isSubscriptionEligibleForChannel(
        active.plan.code,
        active.plan.allowedModels,
        input.routableModel || input.requestModel,
        input.servedChannel,
      )
    ) {
      const tracker = getSubscriptionBucketTracker(db);
      const usage = tracker.getWindowUsage(
        active.subscription.id,
        active.subscription.startedAt,
        now,
        active.plan.durationDays * DAY_MS,
      );
      const quota = computePlanRemainingQuota({
        window5hEnabled: active.plan.window5hEnabled,
        dailyLimitEnabled: active.plan.dailyLimitEnabled,
        monthlyLimitEnabled: active.plan.monthlyLimitEnabled,
        window5hLimitMicroCny: active.plan.window5hMicroCny,
        dailyLimitMicroCny: active.plan.dailyLimitMicroCny,
        monthlyLimitMicroCny: active.plan.monthlyLimitMicroCny,
        used5hMicroCny: usage.window5hSpentMicroCny,
        usedDailyMicroCny: usage.dailySpentMicroCny,
        usedMonthlyMicroCny: usage.monthlySpentMicroCny,
        pendingPlanMicroCny: 0,
      });
      if (!active.subscription.autoFallbackWallet && !input.allowPaidFallback) {
        // Hard-stop subscription absorbs minor streaming overshoot into plan rather than draining paid wallet
        planMicroCny = remainingMicro;
      } else {
        planMicroCny = Math.min(remainingMicro, quota.planRemainingMicroCny);
      }
      if (planMicroCny > 0) {
        tracker.recordUsage({
          subscriptionId: active.subscription.id,
          spentMicroCny: planMicroCny,
          tokens: Math.max(0, Math.round(input.totalTokensDelta)),
          requestCount: 1,
          now,
          inTransaction: true,
        });
        settledSubId = active.subscription.id;
        settledPlanCode = active.plan.code;
        remainingMicro = Math.max(0, remainingMicro - planMicroCny);
      }
    }
  }

  // Tier 3 (General promo) & Tier 4 (Paid wallet)
  let generalPromoMicroCny = 0;
  let paidMicroCny = 0;
  let overAuthAbsorbMicroCny = 0;

  if (remainingMicro > 0) {
    let availableGeneralPromoMicro = 0;
    if (input.walletMemberId && input.allowGeneralPromo) {
      const mRow = db.raw
        .prepare(
          `SELECT total_cost_limit_cny, earned_cny, used_cost_cny, locked_cny,
                  withdrawal_locked_cny, promo_credit_cny, promo_used_cny
           FROM members WHERE id = ? LIMIT 1`,
        )
        .get(input.walletMemberId) as
        | {
            total_cost_limit_cny: number | null;
            earned_cny: number;
            used_cost_cny: number;
            locked_cny: number;
            withdrawal_locked_cny: number;
            promo_credit_cny: number;
            promo_used_cny: number;
          }
        | undefined;
      if (mRow) {
        const activePromoHoldMicro = getActiveWalletGeneralPromoHoldMicroCny(
          db,
          input.walletMemberId,
        );
        const activeWalletHoldMicro = getActiveWalletMediaHoldMicroCny(
          db,
          input.walletMemberId,
        );
        const rawPromoRem = Math.max(
          0,
          toMicroCnyInt(Number(mRow.promo_credit_cny ?? 0)) -
            toMicroCnyInt(Number(mRow.promo_used_cny ?? 0)) -
            activePromoHoldMicro,
        );
        if (mRow.total_cost_limit_cny !== null && mRow.total_cost_limit_cny !== undefined) {
          const spendable = Math.max(
            0,
            toMicroCnyInt(Number(mRow.total_cost_limit_cny)) +
              toMicroCnyInt(Number(mRow.earned_cny ?? 0)) -
              toMicroCnyInt(Number(mRow.used_cost_cny ?? 0)) -
              toMicroCnyInt(Number(mRow.locked_cny ?? 0)) -
              toMicroCnyInt(Number(mRow.withdrawal_locked_cny ?? 0)) -
              activeWalletHoldMicro,
          );
          availableGeneralPromoMicro = Math.min(rawPromoRem, spendable);
        } else {
          availableGeneralPromoMicro = rawPromoRem;
        }
      }
    }

    if (input.allowGeneralPromo && availableGeneralPromoMicro > 0) {
      generalPromoMicroCny = Math.min(remainingMicro, availableGeneralPromoMicro);
      remainingMicro = Math.max(0, remainingMicro - generalPromoMicroCny);
    }

    if (remainingMicro > 0) {
      if (input.allowPaidFallback) {
        paidMicroCny = remainingMicro;
        remainingMicro = 0;
      } else {
        // Paid fallback forbidden -> NEVER drain paid balance; isolate excess as over-auth delta
        overAuthAbsorbMicroCny = remainingMicro;
        remainingMicro = 0;
      }
    }
  }

  const walletTotalMicroCny = generalPromoMicroCny + paidMicroCny;
  const scopedNote =
    scopedPromoGrants.length > 0
      ? `scoped_promo:${scopedPromoGrants.map((g) => g.grantId).join(',')}`
      : '';

  const rewrittenLedgerInputs = rewriteLedgerEntriesForFourTier(
    input.ledgerInputs,
    {
      payer: input.payer,
      scopedPromoMicro: scopedPromoMicroCny,
      planMicro: planMicroCny,
      walletMicro: walletTotalMicroCny,
      overAuthAbsorbMicro: overAuthAbsorbMicroCny,
      scopedPromoNote: scopedNote,
      subscriptionId: settledSubId,
      planCode: settledPlanCode,
    },
  );

  // Sync unified integer credit wallet & credit ledger (when member has a wallet_credit_accounts row)
  if (input.walletMemberId && walletTotalMicroCny > 0) {
    try {
      const creditsRepo = new CreditsRepository(db);
      const acct = creditsRepo.getWalletAccount(input.walletMemberId);
      if (acct && acct.migrationStatus === 'migrated') {
        const promoCreditsMicro = cnyMicroToCreditsMicroWithTail(
          generalPromoMicroCny,
          saleRateMicro,
          input.roundingMode,
        ).creditsMicro;
        const paidCreditsMicro = cnyMicroToCreditsMicroWithTail(
          paidMicroCny,
          saleRateMicro,
          input.roundingMode,
        ).creditsMicro;
        const totalWalletCreditsMicro = promoCreditsMicro + paidCreditsMicro;
        if (totalWalletCreditsMicro > 0) {
          const deductPromo = Math.min(promoCreditsMicro, acct.promoCreditsMicro);
          const deductPaid = totalWalletCreditsMicro - deductPromo;
          const entries: Array<Parameters<CreditsRepository['postEntriesInTransaction']>[0][number]> = [];
          if (deductPromo > 0) {
            entries.push(
              {
                createdAt: now,
                idempotencyKey: `req_settle:${requestId}:wp`,
                refType: 'usage_spend',
                refId: requestId,
                accountType: 'wallet_promo',
                accountId: input.walletMemberId,
                amountCreditsMicro: -deductPromo,
                note: `channel:${input.servedChannel?.id ?? ''}`,
              },
              {
                createdAt: now,
                idempotencyKey: `req_settle:${requestId}:pp`,
                refType: 'usage_spend',
                refId: requestId,
                accountType: 'platform_promo',
                accountId: 'platform',
                amountCreditsMicro: deductPromo,
                note: `channel:${input.servedChannel?.id ?? ''}`,
              },
            );
          }
          if (deductPaid > 0) {
            entries.push(
              {
                createdAt: now,
                idempotencyKey: `req_settle:${requestId}:wd`,
                refType: 'usage_spend',
                refId: requestId,
                accountType: 'wallet_paid',
                accountId: input.walletMemberId,
                amountCreditsMicro: -deductPaid,
                note: `channel:${input.servedChannel?.id ?? ''}`,
              },
              {
                createdAt: now,
                idempotencyKey: `req_settle:${requestId}:pi`,
                refType: 'usage_spend',
                refId: requestId,
                accountType: 'platform_issuance',
                accountId: 'platform',
                amountCreditsMicro: deductPaid,
                note: `channel:${input.servedChannel?.id ?? ''}`,
              },
            );
          }
          if (entries.length > 0) {
            creditsRepo.postEntriesInTransaction(entries, now);
          }
        }
      }
    } catch {
      // Keep settlement resilient if member hasn't migrated credit account yet
    }
  }

  const totalSettledCreditsMicro = cnyMicroToCreditsMicroWithTail(
    totalMicro - overAuthAbsorbMicroCny,
    saleRateMicro,
    input.roundingMode,
  ).creditsMicro;
  const overAuthDeltaCreditsMicro = cnyMicroToCreditsMicroWithTail(
    overAuthAbsorbMicroCny,
    saleRateMicro,
    input.roundingMode,
  ).creditsMicro;

  // Persist immutable settlement snapshot in the same SAVEPOINT
  db.raw
    .prepare(
      `INSERT OR REPLACE INTO request_billing_snapshots (
        request_id, created_at, updated_at, user_id, wallet_member_id, api_key_id,
        request_model, routable_model, served_channel_id, served_upstream_model,
        billing_source, price_version, sale_credits_per_cny, failover_policy_json,
        first_quote_credits_micro, authorized_max_credits_micro, allow_paid_fallback,
        scoped_promo_deducted_micro_cny, plan_deducted_micro_cny,
        general_promo_deducted_micro_cny, paid_deducted_micro_cny,
        total_settled_micro_cny, total_settled_credits_micro, over_auth_delta_credits_micro,
        scoped_promo_grants_json, subscription_id, status, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'settled', ?)`,
    )
    .run(
      requestId,
      now,
      now,
      input.ownerUserId,
      input.walletMemberId,
      input.apiKeyId,
      input.requestModel,
      input.routableModel,
      input.servedChannel?.id ?? null,
      input.servedUpstreamModel,
      input.billingSource,
      input.priceVersion,
      input.saleCreditsPerCny,
      JSON.stringify(input.failoverPolicy ?? {}),
      Math.max(0, Math.round(input.firstQuoteCreditsMicro ?? 0)),
      input.authorizedMaxCreditsMicro ?? null,
      input.allowPaidFallback ? 1 : 0,
      scopedPromoMicroCny,
      planMicroCny,
      generalPromoMicroCny,
      paidMicroCny,
      totalMicro - overAuthAbsorbMicroCny,
      totalSettledCreditsMicro,
      overAuthDeltaCreditsMicro,
      JSON.stringify(scopedPromoGrants),
      settledSubId,
      JSON.stringify({
        allowPlan: input.allowPlan,
        allowGeneralPromo: input.allowGeneralPromo,
      }),
    );

  return {
    alreadySettled: false,
    scopedPromoMicroCny,
    planMicroCny,
    generalPromoMicroCny,
    paidMicroCny,
    walletTotalMicroCny,
    overAuthAbsorbMicroCny,
    subscriptionId: settledSubId,
    planCode: settledPlanCode,
    scopedPromoGrants,
    ledgerInputs: rewrittenLedgerInputs,
  };
}

export function getRequestBillingSnapshot(
  db: FlashDatabase,
  requestId: string,
): RequestBillingSnapshotRecord | null {
  const row = toPlainObject(
    db.raw
      .prepare(
        'SELECT * FROM request_billing_snapshots WHERE request_id = ? LIMIT 1',
      )
      .get(requestId.trim()) as Record<string, unknown> | undefined,
  );
  if (!row) return null;
  let failoverPolicy: EffectiveFailoverPolicy = {
    mode: 'stable_within_budget',
    lockedChannel: false,
    maxIncreasePct: null,
    explicitMaxCreditsMicro: null,
    sources: [],
  };
  let scopedPromoGrants: Array<{
    grantId: string;
    grantLabel: string;
    consumedMicroCny: number;
  }> = [];
  let meta: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.failover_policy_json ?? '{}'));
    if (parsed && typeof parsed === 'object') {
      failoverPolicy = { ...failoverPolicy, ...parsed };
    }
  } catch {
    // keep default
  }
  try {
    const parsed = JSON.parse(String(row.scoped_promo_grants_json ?? '[]'));
    if (Array.isArray(parsed)) scopedPromoGrants = parsed;
  } catch {
    // keep default
  }
  try {
    const parsed = JSON.parse(String(row.meta_json ?? '{}'));
    if (parsed && typeof parsed === 'object') meta = parsed;
  } catch {
    // keep default
  }
  return {
    requestId: String(row.request_id),
    createdAt: Math.trunc(Number(row.created_at ?? 0)),
    updatedAt: Math.trunc(Number(row.updated_at ?? 0)),
    userId: row.user_id ? String(row.user_id) : null,
    walletMemberId: row.wallet_member_id ? String(row.wallet_member_id) : null,
    apiKeyId: row.api_key_id ? String(row.api_key_id) : null,
    requestModel: String(row.request_model ?? ''),
    routableModel: String(row.routable_model ?? ''),
    servedChannelId: row.served_channel_id ? String(row.served_channel_id) : null,
    servedUpstreamModel: row.served_upstream_model
      ? String(row.served_upstream_model)
      : null,
    billingSource: String(row.billing_source ?? 'model_pricing'),
    priceVersion: Math.max(1, Math.trunc(Number(row.price_version ?? 1))),
    saleCreditsPerCny: Number(row.sale_credits_per_cny ?? 100),
    failoverPolicy,
    firstQuoteCreditsMicro: Math.trunc(Number(row.first_quote_credits_micro ?? 0)),
    authorizedMaxCreditsMicro:
      row.authorized_max_credits_micro !== null &&
      row.authorized_max_credits_micro !== undefined
        ? Math.trunc(Number(row.authorized_max_credits_micro))
        : null,
    allowPaidFallback: Number(row.allow_paid_fallback ?? 1) === 1,
    scopedPromoDeductedMicroCny: Math.trunc(
      Number(row.scoped_promo_deducted_micro_cny ?? 0),
    ),
    planDeductedMicroCny: Math.trunc(Number(row.plan_deducted_micro_cny ?? 0)),
    generalPromoDeductedMicroCny: Math.trunc(
      Number(row.general_promo_deducted_micro_cny ?? 0),
    ),
    paidDeductedMicroCny: Math.trunc(Number(row.paid_deducted_micro_cny ?? 0)),
    totalSettledMicroCny: Math.trunc(Number(row.total_settled_micro_cny ?? 0)),
    totalSettledCreditsMicro: Math.trunc(
      Number(row.total_settled_credits_micro ?? 0),
    ),
    overAuthDeltaCreditsMicro: Math.trunc(
      Number(row.over_auth_delta_credits_micro ?? 0),
    ),
    scopedPromoGrants,
    subscriptionId: row.subscription_id ? String(row.subscription_id) : null,
    status: (row.status === 'settled' ||
    row.status === 'reconciled' ||
    row.status === 'released'
      ? row.status
      : 'reserved') as RequestBillingSnapshotRecord['status'],
    meta,
  };
}

/**
 * Reconciles a late-arriving upstream bill against the original request billing
 * snapshot. Any excess over the request's `authorizedMaxCreditsMicro` is isolated
 * in `over_auth_delta_credits_micro` rather than silently breaching user authorization.
 */
export function reconcileLateBillAgainstSnapshot(
  db: FlashDatabase,
  params: {
    requestId: string;
    confirmedSaleCreditsMicro: number;
    now?: number;
  },
): {
  reconciled: boolean;
  withinAuthDeltaCreditsMicro: number;
  overAuthDeltaCreditsMicro: number;
} {
  const now = Math.floor(params.now ?? Date.now());
  const snap = getRequestBillingSnapshot(db, params.requestId);
  if (!snap || snap.status === 'reconciled') {
    return {
      reconciled: false,
      withinAuthDeltaCreditsMicro: 0,
      overAuthDeltaCreditsMicro: 0,
    };
  }
  const confirmed = Math.max(0, Math.round(params.confirmedSaleCreditsMicro));
  const rawDelta = confirmed - snap.totalSettledCreditsMicro;
  let withinAuth = rawDelta;
  let overAuth = 0;

  if (
    snap.authorizedMaxCreditsMicro !== null &&
    confirmed > snap.authorizedMaxCreditsMicro
  ) {
    overAuth = confirmed - snap.authorizedMaxCreditsMicro;
    withinAuth = Math.max(
      0,
      snap.authorizedMaxCreditsMicro - snap.totalSettledCreditsMicro,
    );
  }

  const res = db.raw
    .prepare(
      `UPDATE request_billing_snapshots
       SET over_auth_delta_credits_micro = over_auth_delta_credits_micro + ?,
           status = 'reconciled',
           updated_at = ?
       WHERE request_id = ? AND status <> 'reconciled'`,
    )
    .run(Math.max(0, overAuth), now, snap.requestId);

  return {
    reconciled: Number(res.changes) === 1,
    withinAuthDeltaCreditsMicro: withinAuth,
    overAuthDeltaCreditsMicro: Math.max(0, overAuth),
  };
}
