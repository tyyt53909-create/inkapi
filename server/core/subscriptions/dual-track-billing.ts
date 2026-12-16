import type { BillingPayer } from '../billing-chain.js';
import { wildcardMatch } from '../pricing.js';
import type { InsertLedgerEntryInput } from '../../db/ledger-repo.js';
import type { FlashDatabase } from '../../db/sqlite.js';
import {
  activateUserSubscriptionFromOrder,
  getSubscriptionRepository,
  type ActiveUserSubscription,
} from '../../db/subscription-repo.js';
import { getSubscriptionBucketTracker } from './bucket-tracker.js';
import { microCnyToCny, microCnyToCredits } from './plans-catalog.js';
import { DAY_MS } from '../time.js';

export { activateUserSubscriptionFromOrder };

export const SUBSCRIPTION_POOL_ACCOUNT_ID = 'platform_subscription_pool';

export type DualTrackMode =
  | 'wallet_only'
  | 'plan_only'
  | 'plan_plus_wallet_fallback'
  | 'wallet_fallback_only';

export type LimitingQuotaWindow = 'window_5h' | 'daily' | 'monthly';

export const UNLIMITED_PLAN_QUOTA_MICRO = 1_000_000_000_000_000;

export interface PlanQuotaRemainingResult {
  remaining5hMicroCny: number;
  remainingDailyMicroCny: number;
  remainingMonthlyMicroCny: number;
  planRemainingMicroCny: number;
  limitingWindow: LimitingQuotaWindow | null;
}

export interface DualTrackSubscriptionInput {
  subscriptionId: string;
  planCode: string;
  planName: string;
  autoFallbackWallet: boolean;
  preferChannelGroup: string;
  fallbackChannelGroup: string;
  allowedModels: readonly string[];
  maxConcurrency?: number | null;
  rpmLimit?: number | null;
  window5hEnabled?: boolean;
  dailyLimitEnabled?: boolean;
  monthlyLimitEnabled?: boolean;
  window5hLimitMicroCny: number;
  dailyLimitMicroCny: number;
  monthlyLimitMicroCny: number;
  used5hMicroCny: number;
  usedDailyMicroCny: number;
  usedMonthlyMicroCny: number;
  pendingPlanMicroCny: number;
  nextWindow5hReleaseAtMs: number | null;
}

export interface DualTrackAdmissionInput {
  requestModel: string;
  estimatedCostMicroCny: number;
  minGuaranteedInputMicroCny: number;
  walletSpendableMicroCny: number | null;
  /** Settled wallet spendable balance (excluding in-flight pending leases) for P2-4 arrears freeze. */
  walletSettledSpendableMicroCny?: number | null;
  walletHardLimitEnforced: boolean;
  /** Optional off-peak discount factor applied ONLY to wallet fallback shortfall (e.g. 0.5). */
  walletOffPeakDiscountFactor?: number;
  subscription: DualTrackSubscriptionInput | null;
  now?: number;
}

export interface DualTrackAdmissionResult {
  allowed: boolean;
  track: DualTrackMode;
  subscriptionApplied: boolean;
  subscriptionId: string | null;
  planCode: string | null;
  autoFallbackWallet: boolean;
  planRemainingMicroCny: number;
  planReserveMicroCny: number;
  walletReserveMicroCny: number;
  effectiveCombinedBudgetMicroCny: number | null;
  preferChannelGroup: string | null;
  fallbackChannelGroup: string | null;
  maxConcurrency: number | null;
  rpmLimit: number | null;
  limitingWindow: LimitingQuotaWindow | null;
  nextWindow5hReleaseAtMs: number | null;
  errorCode:
    | null
    | 'subscription_quota_hard_stop'
    | 'dual_track_budget_exhausted'
    | 'wallet_arrears_subscription_frozen';
  errorMessage: string;
  retryAfterSec: number | null;
}

export interface DualTrackSettlementInput {
  totalCostMicroCny: number;
  planRemainingMicroCny: number;
  autoFallbackWallet: boolean;
  /** Optional full peak cost (before 0.5x off-peak discount) when off-peak applies to wallet fallback only. */
  peakTotalCostMicroCny?: number;
  /** Optional off-peak discount factor applied ONLY to wallet fallback remainder (e.g. 0.5). */
  walletOffPeakDiscountFactor?: number;
}

export interface DualTrackSettlementResult {
  totalCostMicroCny: number;
  planDeductionMicroCny: number;
  walletDeductionMicroCny: number;
  track: DualTrackMode;
}

export interface ProxyDualTrackPreFlightInput {
  db: FlashDatabase;
  getPlanPendingMicro: (subscriptionId: string) => number;
  ownerUserId?: string | null;
  walletMemberId?: string | null;
  requestModel: string;
  estimatedCostMicroCny: number;
  minGuaranteedInputMicroCny: number;
  walletSpendableMicroCny: number | null;
  walletSettledSpendableMicroCny?: number | null;
  walletHardLimitEnforced: boolean;
  walletOffPeakDiscountFactor?: number;
  now?: number;
}

export interface ProxyDualTrackSettlementInput {
  db: FlashDatabase;
  ownerUserId?: string | null;
  walletMemberId?: string | null;
  requestModel: string;
  routableModel?: string | null;
  lockedSubscriptionId?: string | null;
  lockedAutoFallbackWallet?: boolean | null;
  totalCostMicroCny: number;
  peakTotalCostMicroCny?: number | null;
  walletOffPeakDiscountFactor?: number | null;
  totalTokensDelta: number;
  payer: BillingPayer;
  ledgerInputs: InsertLedgerEntryInput[];
  now?: number;
}

export interface ProxyDualTrackSettlementOutput {
  applied: boolean;
  subscriptionId: string | null;
  planCode: string | null;
  track: DualTrackMode;
  effectiveTotalCostMicroCny: number;
  planDeductionMicroCny: number;
  walletDeductionMicroCny: number;
  ledgerInputs: InsertLedgerEntryInput[];
}

export function isPlanModelAllowed(
  allowedModels: readonly string[],
  requestModel: string,
): boolean {
  if (!Array.isArray(allowedModels) || allowedModels.length === 0) {
    return true;
  }
  const cleanModel = requestModel.trim();
  if (!cleanModel) return true;
  return allowedModels.some((pattern) => wildcardMatch(pattern, cleanModel));
}

export function computePlanRemainingQuota(input: {
  window5hEnabled?: boolean;
  dailyLimitEnabled?: boolean;
  monthlyLimitEnabled?: boolean;
  window5hLimitMicroCny: number;
  dailyLimitMicroCny: number;
  monthlyLimitMicroCny: number;
  used5hMicroCny: number;
  usedDailyMicroCny: number;
  usedMonthlyMicroCny: number;
  pendingPlanMicroCny?: number;
}): PlanQuotaRemainingResult {
  const w5hEnabled = input.window5hEnabled !== false;
  const dailyEnabled = input.dailyLimitEnabled !== false;
  const monthlyEnabled = input.monthlyLimitEnabled !== false;
  const pending = Math.max(0, Math.round(input.pendingPlanMicroCny ?? 0));

  const remaining5hMicroCny = w5hEnabled
    ? Math.max(
        0,
        Math.round(input.window5hLimitMicroCny) -
          Math.max(0, Math.round(input.used5hMicroCny)) -
          pending,
      )
    : UNLIMITED_PLAN_QUOTA_MICRO;
  const remainingDailyMicroCny = dailyEnabled
    ? Math.max(
        0,
        Math.round(input.dailyLimitMicroCny) -
          Math.max(0, Math.round(input.usedDailyMicroCny)) -
          pending,
      )
    : UNLIMITED_PLAN_QUOTA_MICRO;
  const remainingMonthlyMicroCny = monthlyEnabled
    ? Math.max(
        0,
        Math.round(input.monthlyLimitMicroCny) -
          Math.max(0, Math.round(input.usedMonthlyMicroCny)) -
          pending,
      )
    : UNLIMITED_PLAN_QUOTA_MICRO;

  const activeCaps: Array<{ win: LimitingQuotaWindow; rem: number }> = [];
  if (w5hEnabled) activeCaps.push({ win: 'window_5h', rem: remaining5hMicroCny });
  if (dailyEnabled) activeCaps.push({ win: 'daily', rem: remainingDailyMicroCny });
  if (monthlyEnabled) activeCaps.push({ win: 'monthly', rem: remainingMonthlyMicroCny });

  if (activeCaps.length === 0) {
    return {
      remaining5hMicroCny,
      remainingDailyMicroCny,
      remainingMonthlyMicroCny,
      planRemainingMicroCny: UNLIMITED_PLAN_QUOTA_MICRO,
      limitingWindow: null,
    };
  }

  let best = activeCaps[0]!;
  for (let i = 1; i < activeCaps.length; i += 1) {
    if (activeCaps[i]!.rem < best.rem) {
      best = activeCaps[i]!;
    }
  }

  return {
    remaining5hMicroCny,
    remainingDailyMicroCny,
    remainingMonthlyMicroCny,
    planRemainingMicroCny: best.rem,
    limitingWindow: best.win,
  };
}

function formatWindowLabel(win: LimitingQuotaWindow | null): string {
  if (win === 'window_5h') return '5 小时滑动窗';
  if (win === 'daily') return '当日额度上限';
  if (win === 'monthly') return '月度封顶额度';
  return '套餐配额';
}

function formatCreditsLabel(microCny: number): string {
  const credits = microCnyToCredits(Math.max(0, microCny));
  return Number.isInteger(credits) ? `${credits}` : credits.toFixed(2);
}

/**
 * Pure pre-flight admission evaluator for dual-track billing (monthly plan + permanent wallet fallback).
 */
export function evaluateDualTrackAdmission(
  input: DualTrackAdmissionInput,
): DualTrackAdmissionResult {
  const now = input.now ?? Date.now();
  const estMicro = Math.max(0, Math.round(input.estimatedCostMicroCny));
  const minInputMicro = Math.max(0, Math.round(input.minGuaranteedInputMicroCny));
  const walletSpendable =
    input.walletSpendableMicroCny !== null
      ? Math.round(input.walletSpendableMicroCny)
      : null;
  const walletSettledSpendable =
    input.walletSettledSpendableMicroCny !== undefined
      ? input.walletSettledSpendableMicroCny !== null
        ? Math.round(input.walletSettledSpendableMicroCny)
        : null
      : walletSpendable;
  const rawDiscountFactor = input.walletOffPeakDiscountFactor;
  const walletDiscountFactor =
    typeof rawDiscountFactor === 'number' &&
    Number.isFinite(rawDiscountFactor) &&
    rawDiscountFactor > 0 &&
    rawDiscountFactor < 1
      ? rawDiscountFactor
      : 1;

  const sub = input.subscription;
  if (!sub || !isPlanModelAllowed(sub.allowedModels, input.requestModel)) {
    return {
      allowed: true,
      track: 'wallet_only',
      subscriptionApplied: false,
      subscriptionId: null,
      planCode: null,
      autoFallbackWallet: false,
      planRemainingMicroCny: 0,
      planReserveMicroCny: 0,
      walletReserveMicroCny: estMicro,
      effectiveCombinedBudgetMicroCny: walletSpendable,
      preferChannelGroup: null,
      fallbackChannelGroup: null,
      maxConcurrency: null,
      rpmLimit: null,
      limitingWindow: null,
      nextWindow5hReleaseAtMs: null,
      errorCode: null,
      errorMessage: '',
      retryAfterSec: null,
    };
  }

  const subMaxConcurrency =
    typeof sub.maxConcurrency === 'number' &&
    Number.isFinite(sub.maxConcurrency) &&
    sub.maxConcurrency > 0
      ? Math.round(sub.maxConcurrency)
      : null;
  const subRpmLimit =
    typeof sub.rpmLimit === 'number' &&
    Number.isFinite(sub.rpmLimit) &&
    sub.rpmLimit > 0
      ? Math.round(sub.rpmLimit)
      : null;

  // P2-4 (Cross-track freeze): When the user's permanent wallet has negative settled balance
  // (e.g. chargeback / dispute / unpaid overdraft), suspend monthly subscription consumption
  // until arrears are settled. Automatically resumes once spendable >= 0.
  if (walletSettledSpendable !== null && walletSettledSpendable < 0) {
    return {
      allowed: false,
      track: 'plan_only',
      subscriptionApplied: true,
      subscriptionId: sub.subscriptionId,
      planCode: sub.planCode,
      autoFallbackWallet: sub.autoFallbackWallet,
      planRemainingMicroCny: 0,
      planReserveMicroCny: 0,
      walletReserveMicroCny: 0,
      effectiveCombinedBudgetMicroCny: 0,
      preferChannelGroup: sub.preferChannelGroup,
      fallbackChannelGroup: sub.fallbackChannelGroup,
      maxConcurrency: subMaxConcurrency,
      rpmLimit: subRpmLimit,
      limitingWindow: null,
      nextWindow5hReleaseAtMs: null,
      errorCode: 'wallet_arrears_subscription_frozen',
      errorMessage: `检测到您绑定的按量永久钱包当前处于欠费状态（可用余额 -${formatCreditsLabel(Math.abs(walletSettledSpendable))} 积分），月卡套餐「${sub.planName}」消费权限已联动暂停。请先充值结清欠款，缴清后月卡权限将自动恢复。`,
      retryAfterSec: null,
    };
  }

  const quota = computePlanRemainingQuota({
    window5hEnabled: sub.window5hEnabled,
    dailyLimitEnabled: sub.dailyLimitEnabled,
    monthlyLimitEnabled: sub.monthlyLimitEnabled,
    window5hLimitMicroCny: sub.window5hLimitMicroCny,
    dailyLimitMicroCny: sub.dailyLimitMicroCny,
    monthlyLimitMicroCny: sub.monthlyLimitMicroCny,
    used5hMicroCny: sub.used5hMicroCny,
    usedDailyMicroCny: sub.usedDailyMicroCny,
    usedMonthlyMicroCny: sub.usedMonthlyMicroCny,
    pendingPlanMicroCny: sub.pendingPlanMicroCny,
  });

  const planRem = quota.planRemainingMicroCny;
  const walletPeakEquivalent =
    walletSpendable !== null
      ? walletDiscountFactor < 1
        ? Math.floor(Math.max(0, walletSpendable) / walletDiscountFactor)
        : Math.max(0, walletSpendable)
      : null;
  const effectiveCombined =
    sub.autoFallbackWallet && walletPeakEquivalent !== null
      ? planRem + walletPeakEquivalent
      : sub.autoFallbackWallet && walletPeakEquivalent === null
        ? null
        : planRem;

  // Case 1: Fully covered by monthly subscription quota (at full peak rate)
  if (planRem > 0 && planRem >= estMicro && planRem >= minInputMicro) {
    return {
      allowed: true,
      track: 'plan_only',
      subscriptionApplied: true,
      subscriptionId: sub.subscriptionId,
      planCode: sub.planCode,
      autoFallbackWallet: sub.autoFallbackWallet,
      planRemainingMicroCny: planRem,
      planReserveMicroCny: estMicro,
      walletReserveMicroCny: 0,
      effectiveCombinedBudgetMicroCny: effectiveCombined,
      preferChannelGroup: sub.preferChannelGroup,
      fallbackChannelGroup: sub.fallbackChannelGroup,
      maxConcurrency: subMaxConcurrency,
      rpmLimit: subRpmLimit,
      limitingWindow: quota.limitingWindow,
      nextWindow5hReleaseAtMs: sub.nextWindow5hReleaseAtMs,
      errorCode: null,
      errorMessage: '',
      retryAfterSec: null,
    };
  }

  // Case 2: Plan quota alone is insufficient -> check hard-stop vs auto-fallback wallet
  const retryAfterSec =
    quota.limitingWindow === 'window_5h' &&
    sub.nextWindow5hReleaseAtMs !== null &&
    sub.nextWindow5hReleaseAtMs > now
      ? Math.max(1, Math.ceil((sub.nextWindow5hReleaseAtMs - now) / 1000))
      : null;

  if (!sub.autoFallbackWallet) {
    const windowName = formatWindowLabel(quota.limitingWindow);
    const releaseHint =
      retryAfterSec !== null
        ? `，约 ${Math.max(1, Math.ceil(retryAfterSec / 60))} 分钟后将释放最早 5 分钟窗口额度`
        : '';
    return {
      allowed: false,
      track: 'plan_only',
      subscriptionApplied: true,
      subscriptionId: sub.subscriptionId,
      planCode: sub.planCode,
      autoFallbackWallet: sub.autoFallbackWallet,
      planRemainingMicroCny: planRem,
      planReserveMicroCny: 0,
      walletReserveMicroCny: 0,
      effectiveCombinedBudgetMicroCny: planRem,
      preferChannelGroup: sub.preferChannelGroup,
      fallbackChannelGroup: sub.fallbackChannelGroup,
      maxConcurrency: subMaxConcurrency,
      rpmLimit: subRpmLimit,
      limitingWindow: quota.limitingWindow,
      nextWindow5hReleaseAtMs: sub.nextWindow5hReleaseAtMs,
      errorCode: 'subscription_quota_hard_stop',
      errorMessage: `${sub.planName} 已触发「${windowName}」硬熔断（当前可用 ${formatCreditsLabel(planRem)} 积分）${releaseHint}。您已关闭自动回退按量余额，如需不断流请在工作台开启「耗尽自动回退按量余额」。`,
      retryAfterSec,
    };
  }

  const peakShortfallMicro = Math.max(0, estMicro - planRem);
  const peakMinInputShortfallMicro = Math.max(0, minInputMicro - planRem);
  const shortfallMicro =
    walletDiscountFactor < 1
      ? Math.round(peakShortfallMicro * walletDiscountFactor)
      : peakShortfallMicro;
  const minInputShortfallMicro =
    walletDiscountFactor < 1
      ? Math.round(peakMinInputShortfallMicro * walletDiscountFactor)
      : peakMinInputShortfallMicro;

  const walletUnlimited = !input.walletHardLimitEnforced || walletSpendable === null;
  const walletCanCover =
    walletUnlimited ||
    (walletSpendable > 0 &&
      walletSpendable >= shortfallMicro &&
      walletSpendable >= minInputShortfallMicro);

  if (walletCanCover) {
    const hasPlanPart = planRem > 0;
    return {
      allowed: true,
      track: hasPlanPart ? 'plan_plus_wallet_fallback' : 'wallet_fallback_only',
      subscriptionApplied: true,
      subscriptionId: sub.subscriptionId,
      planCode: sub.planCode,
      autoFallbackWallet: sub.autoFallbackWallet,
      planRemainingMicroCny: planRem,
      planReserveMicroCny: hasPlanPart ? planRem : 0,
      walletReserveMicroCny: shortfallMicro,
      effectiveCombinedBudgetMicroCny: effectiveCombined,
      preferChannelGroup: hasPlanPart
        ? sub.preferChannelGroup
        : sub.fallbackChannelGroup,
      fallbackChannelGroup: sub.fallbackChannelGroup,
      maxConcurrency: subMaxConcurrency,
      rpmLimit: subRpmLimit,
      limitingWindow: quota.limitingWindow,
      nextWindow5hReleaseAtMs: sub.nextWindow5hReleaseAtMs,
      errorCode: null,
      errorMessage: '',
      retryAfterSec: null,
    };
  }

  // Case 3: Both monthly plan AND permanent wallet are insufficient
  const walletLabel = formatCreditsLabel(Math.max(0, walletSpendable ?? 0));
  return {
    allowed: false,
    track: planRem > 0 ? 'plan_plus_wallet_fallback' : 'wallet_fallback_only',
    subscriptionApplied: true,
    subscriptionId: sub.subscriptionId,
    planCode: sub.planCode,
    autoFallbackWallet: sub.autoFallbackWallet,
    planRemainingMicroCny: planRem,
    planReserveMicroCny: 0,
    walletReserveMicroCny: 0,
    effectiveCombinedBudgetMicroCny: effectiveCombined,
    preferChannelGroup: sub.preferChannelGroup,
    fallbackChannelGroup: sub.fallbackChannelGroup,
    maxConcurrency: subMaxConcurrency,
    rpmLimit: subRpmLimit,
    limitingWindow: quota.limitingWindow,
    nextWindow5hReleaseAtMs: sub.nextWindow5hReleaseAtMs,
    errorCode: 'dual_track_budget_exhausted',
    errorMessage: `${sub.planName} 剩余可用额度（${formatCreditsLabel(planRem)} 积分，受限于${formatWindowLabel(quota.limitingWindow)}）与永久按量钱包余额（${walletLabel} 积分）均不足以覆盖本次请求。请前往收银台充值永久钱包，或等待下次 5 小时滑动窗释放。`,
    retryAfterSec,
  };
}

/**
 * Pure integer micro-CNY settlement split.
 * Guarantees `planDeductionMicroCny + walletDeductionMicroCny === totalCostMicroCny` (0 micro-CNY error).
 * P2-1: When `peakTotalCostMicroCny` and `walletOffPeakDiscountFactor` (< 1) are supplied,
 * plan quota deducts at full peak rate while ONLY the uncovered wallet-fallback remainder
 * receives the off-peak discount.
 */
export function computeDualTrackSettlement(
  input: DualTrackSettlementInput,
): DualTrackSettlementResult {
  const rawDiscount = input.walletOffPeakDiscountFactor;
  const hasOffPeakWalletSplit =
    typeof input.peakTotalCostMicroCny === 'number' &&
    Number.isFinite(input.peakTotalCostMicroCny) &&
    input.peakTotalCostMicroCny >= 0 &&
    typeof rawDiscount === 'number' &&
    Number.isFinite(rawDiscount) &&
    rawDiscount > 0 &&
    rawDiscount < 1;

  const baseTotalMicroCny = hasOffPeakWalletSplit
    ? Math.max(0, Math.round(input.peakTotalCostMicroCny!))
    : Math.max(0, Math.round(input.totalCostMicroCny));

  if (baseTotalMicroCny <= 0) {
    return {
      totalCostMicroCny: 0,
      planDeductionMicroCny: 0,
      walletDeductionMicroCny: 0,
      track: 'plan_only',
    };
  }

  const planRemainingMicroCny = Math.max(
    0,
    Math.round(input.planRemainingMicroCny),
  );

  // When hard-stop is enabled (autoFallbackWallet = false), never deduct from the user's permanent wallet
  // even if a streaming response slightly overshot its initial pre-flight estimate.
  if (!input.autoFallbackWallet) {
    return {
      totalCostMicroCny: baseTotalMicroCny,
      planDeductionMicroCny: baseTotalMicroCny,
      walletDeductionMicroCny: 0,
      track: 'plan_only',
    };
  }

  const planDeductionMicroCny = Math.min(baseTotalMicroCny, planRemainingMicroCny);
  const uncoveredMicro = baseTotalMicroCny - planDeductionMicroCny;
  const walletDeductionMicroCny = hasOffPeakWalletSplit
    ? Math.round(uncoveredMicro * rawDiscount!)
    : uncoveredMicro;
  const settledTotalMicroCny = planDeductionMicroCny + walletDeductionMicroCny;

  const track: DualTrackMode =
    walletDeductionMicroCny === 0
      ? 'plan_only'
      : planDeductionMicroCny > 0
        ? 'plan_plus_wallet_fallback'
        : 'wallet_fallback_only';

  return {
    totalCostMicroCny: settledTotalMicroCny,
    planDeductionMicroCny,
    walletDeductionMicroCny,
    track,
  };
}

/**
 * Rewrites the `usage_charge` debit entry in a double-entry billing batch into:
 * - Subscription cost pool debit (`accountType: 'platform'`, `accountId: 'platform_subscription_pool'`)
 * - Optional wallet fallback debit (`accountType: payer.accountType`, `accountId: payer.accountId`)
 * Preserves exact 0-micro-CNY global zero-sum invariant AND exact wallet ledger invariant.
 */
export function rewriteLedgerEntriesForDualTrack(
  entries: InsertLedgerEntryInput[],
  opts: {
    payer: BillingPayer;
    planDeductionMicroCny: number;
    walletDeductionMicroCny: number;
    subscriptionId: string;
    planCode: string;
  },
): InsertLedgerEntryInput[] {
  const planMicro = Math.max(0, Math.round(opts.planDeductionMicroCny));
  const walletMicro = Math.max(0, Math.round(opts.walletDeductionMicroCny));
  if (planMicro <= 0) {
    return entries;
  }

  const next: InsertLedgerEntryInput[] = [];
  let replacedUsageCharge = false;

  for (const entry of entries) {
    if (!replacedUsageCharge && entry.kind === 'usage_charge') {
      replacedUsageCharge = true;
      next.push({
        ...entry,
        accountType: 'platform',
        accountId: SUBSCRIPTION_POOL_ACCOUNT_ID,
        kind: 'usage_charge',
        amountCny: -microCnyToCny(planMicro),
        merchantId: null,
        note: `plan:${opts.planCode}:${opts.subscriptionId}`,
      });
      if (walletMicro > 0) {
        next.push({
          ...entry,
          id: undefined,
          accountType: opts.payer.accountType,
          accountId: opts.payer.accountId,
          kind: 'usage_charge',
          amountCny: -microCnyToCny(walletMicro),
          merchantId: null,
          note: `plan_fallback:${opts.subscriptionId}`,
        });
      }
      continue;
    }
    next.push(entry);
  }

  return next;
}

function toDualTrackSubscriptionInput(
  db: FlashDatabase,
  active: ActiveUserSubscription,
  pendingPlanMicroCny: number,
  now: number,
): DualTrackSubscriptionInput {
  const tracker = getSubscriptionBucketTracker(db);
  const usage = tracker.getWindowUsage(
    active.subscription.id,
    active.subscription.startedAt,
    now,
    active.plan.durationDays * DAY_MS,
  );
  return {
    subscriptionId: active.subscription.id,
    planCode: active.plan.code,
    planName: active.plan.name,
    autoFallbackWallet: active.subscription.autoFallbackWallet,
    preferChannelGroup: active.plan.preferChannelGroup,
    fallbackChannelGroup: active.plan.fallbackChannelGroup,
    allowedModels: active.plan.allowedModels,
    maxConcurrency: active.plan.maxConcurrency,
    rpmLimit: active.plan.rpmLimit,
    window5hEnabled: active.plan.window5hEnabled,
    dailyLimitEnabled: active.plan.dailyLimitEnabled,
    monthlyLimitEnabled: active.plan.monthlyLimitEnabled,
    window5hLimitMicroCny: active.plan.window5hMicroCny,
    dailyLimitMicroCny: active.plan.dailyLimitMicroCny,
    monthlyLimitMicroCny: active.plan.monthlyLimitMicroCny,
    used5hMicroCny: usage.window5hSpentMicroCny,
    usedDailyMicroCny: usage.dailySpentMicroCny,
    usedMonthlyMicroCny: usage.monthlySpentMicroCny,
    pendingPlanMicroCny,
    nextWindow5hReleaseAtMs: usage.nextWindow5hReleaseAtMs,
  };
}

export function resolveProxyDualTrackPreFlight(
  input: ProxyDualTrackPreFlightInput,
): DualTrackAdmissionResult {
  const now = input.now ?? Date.now();
  const subRepo = getSubscriptionRepository(input.db);
  const active = subRepo.getActiveSubscriptionForCaller(
    input.ownerUserId,
    input.walletMemberId,
    now,
  );
  if (!active) {
    return evaluateDualTrackAdmission({
      requestModel: input.requestModel,
      estimatedCostMicroCny: input.estimatedCostMicroCny,
      minGuaranteedInputMicroCny: input.minGuaranteedInputMicroCny,
      walletSpendableMicroCny: input.walletSpendableMicroCny,
      walletSettledSpendableMicroCny: input.walletSettledSpendableMicroCny,
      walletHardLimitEnforced: input.walletHardLimitEnforced,
      walletOffPeakDiscountFactor: input.walletOffPeakDiscountFactor,
      subscription: null,
      now,
    });
  }

  const pendingPlanMicro = input.getPlanPendingMicro(active.subscription.id);
  const subInput = toDualTrackSubscriptionInput(
    input.db,
    active,
    pendingPlanMicro,
    now,
  );
  return evaluateDualTrackAdmission({
    requestModel: input.requestModel,
    estimatedCostMicroCny: input.estimatedCostMicroCny,
    minGuaranteedInputMicroCny: input.minGuaranteedInputMicroCny,
    walletSpendableMicroCny: input.walletSpendableMicroCny,
    walletSettledSpendableMicroCny: input.walletSettledSpendableMicroCny,
    walletHardLimitEnforced: input.walletHardLimitEnforced,
    walletOffPeakDiscountFactor: input.walletOffPeakDiscountFactor,
    subscription: subInput,
    now,
  });
}

const SETTLEMENT_REASONING_SUFFIXES = [
  '-nothinking',
  '-thinking',
  '-minimal',
  '-medium',
  '-xhigh',
  '-high',
  '-none',
  '-low',
];

export function normalizeModelForDualTrackSettlement(rawModel: string): string {
  let clean = rawModel.trim();
  if (!clean) return '';
  // Strip explicit `@channel/` or `ch_xxx/` pin prefix (never `auto/`)
  const slashIdx = clean.indexOf('/');
  if (slashIdx > 0 && slashIdx < clean.length - 1) {
    const prefix = clean.slice(0, slashIdx).toLowerCase();
    if (prefix.startsWith('@') || prefix.startsWith('ch_')) {
      clean = clean.slice(slashIdx + 1).trim();
    }
  }
  const lower = clean.toLowerCase();
  for (const suffix of SETTLEMENT_REASONING_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      const base = clean.slice(0, clean.length - suffix.length);
      if (
        base.length >= 2 &&
        !base.endsWith('-') &&
        !base.endsWith('/') &&
        !base.endsWith(':')
      ) {
        return base;
      }
    }
  }
  return clean;
}

/**
 * Request-scoped admission binding passed from `auth-budget.ts` to `logs-ledger-repo.ts`
 * keyed by `requestId` so settlement strictly honours:
 * - forced `wallet_only` downgrade (e.g. third-party merchant / resale channels)
 * - locked `subscriptionId` & `autoFallbackWallet` snapshot from admission
 * - stripped `routableModel` for pricing & plan model allowance
 */
export interface ProxySettlementBinding {
  routableModel: string;
  forceWalletOnly: boolean;
  subscriptionId: string | null;
  autoFallbackWallet: boolean | null;
  /** v0.19 M4: 4-tier waterfall authorization flags & channel pricing snapshot */
  allowPlan?: boolean;
  allowGeneralPromo?: boolean;
  allowPaidFallback?: boolean;
  failoverPolicy?: Record<string, unknown> | null;
  firstQuoteCreditsMicro?: number;
  authorizedMaxCreditsMicro?: number | null;
  servedBillingSource?: string;
  servedPriceVersion?: number;
  servedChannelOverrideCostMicroCny?: number | null;
  createdAt: number;
}

const MAX_SETTLEMENT_BINDINGS = 20_000;
const SETTLEMENT_BINDING_TTL_MS = 30 * 60_000;
const proxySettlementBindings = new Map<string, ProxySettlementBinding>();

export function registerProxySettlementContext(
  requestId: string,
  binding: Omit<ProxySettlementBinding, 'createdAt'>,
): void {
  const cleanId = requestId.trim();
  if (!cleanId) return;
  const now = Date.now();
  if (proxySettlementBindings.size >= MAX_SETTLEMENT_BINDINGS) {
    const cutoff = now - SETTLEMENT_BINDING_TTL_MS;
    for (const [k, v] of proxySettlementBindings.entries()) {
      if (v.createdAt <= cutoff) {
        proxySettlementBindings.delete(k);
      }
    }
    if (proxySettlementBindings.size >= MAX_SETTLEMENT_BINDINGS) {
      const oldest = proxySettlementBindings.keys().next().value;
      if (oldest !== undefined) proxySettlementBindings.delete(oldest);
    }
  }
  proxySettlementBindings.set(cleanId, { ...binding, createdAt: now });
}

export function updateProxySettlementContext(
  requestId: string,
  patch: Partial<Omit<ProxySettlementBinding, 'createdAt'>>,
): void {
  const cleanId = requestId.trim();
  if (!cleanId) return;
  const existing = proxySettlementBindings.get(cleanId);
  if (!existing) return;
  proxySettlementBindings.set(cleanId, { ...existing, ...patch });
}

export function consumeProxySettlementContext(
  requestId: string,
): ProxySettlementBinding | null {
  const cleanId = requestId.trim();
  if (!cleanId) return null;
  const found = proxySettlementBindings.get(cleanId);
  if (!found) return null;
  proxySettlementBindings.delete(cleanId);
  return found;
}

export function clearProxySettlementContext(requestId: string): void {
  if (!requestId) return;
  proxySettlementBindings.delete(requestId.trim());
}

/**
 * Executes atomic dual-track settlement inside the caller's active SQLite SAVEPOINT:
 * 1) Reads current 5m-bucketed 5h/daily/monthly usage (0 scans of `request_logs`)
 * 2) Splits cost into exact integer `planDeductionMicroCny` (at peak rate) + `walletDeductionMicroCny` (off-peak eligible)
 * 3) Upserts `subscription_usage_buckets` inside the same SAVEPOINT when `planDeductionMicroCny > 0`
 * 4) Rewrites `ledgerInputs` so global zero-sum === 0 micro-CNY and wallet ledger matches `walletDeductionMicroCny`
 */
export function settleProxyDualTrackInSavepoint(
  input: ProxyDualTrackSettlementInput,
): ProxyDualTrackSettlementOutput {
  const totalCostMicroCny = Math.max(0, Math.round(input.totalCostMicroCny));
  const peakCostMicroCny =
    typeof input.peakTotalCostMicroCny === 'number' &&
    Number.isFinite(input.peakTotalCostMicroCny) &&
    input.peakTotalCostMicroCny >= 0
      ? Math.round(input.peakTotalCostMicroCny)
      : totalCostMicroCny;
  if (totalCostMicroCny <= 0 && peakCostMicroCny <= 0) {
    return {
      applied: false,
      subscriptionId: null,
      planCode: null,
      track: 'wallet_only',
      effectiveTotalCostMicroCny: 0,
      planDeductionMicroCny: 0,
      walletDeductionMicroCny: 0,
      ledgerInputs: input.ledgerInputs,
    };
  }

  const now = input.now ?? Date.now();
  const subRepo = getSubscriptionRepository(input.db);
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

  const candidateModel =
    input.routableModel?.trim() ||
    normalizeModelForDualTrackSettlement(input.requestModel);
  const modelAllowed =
    active !== null &&
    (isPlanModelAllowed(active.plan.allowedModels, candidateModel) ||
      isPlanModelAllowed(active.plan.allowedModels, input.requestModel));

  if (!active || !modelAllowed) {
    return {
      applied: false,
      subscriptionId: null,
      planCode: null,
      track: 'wallet_only',
      effectiveTotalCostMicroCny: totalCostMicroCny,
      planDeductionMicroCny: 0,
      walletDeductionMicroCny: totalCostMicroCny,
      ledgerInputs: input.ledgerInputs,
    };
  }

  const effectiveAutoFallbackWallet =
    typeof input.lockedAutoFallbackWallet === 'boolean'
      ? input.lockedAutoFallbackWallet
      : active.subscription.autoFallbackWallet;

  const tracker = getSubscriptionBucketTracker(input.db);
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

  const settlement = computeDualTrackSettlement({
    totalCostMicroCny,
    planRemainingMicroCny: quota.planRemainingMicroCny,
    autoFallbackWallet: effectiveAutoFallbackWallet,
    peakTotalCostMicroCny:
      input.peakTotalCostMicroCny !== null &&
      input.peakTotalCostMicroCny !== undefined
        ? peakCostMicroCny
        : undefined,
    walletOffPeakDiscountFactor:
      input.walletOffPeakDiscountFactor !== null &&
      input.walletOffPeakDiscountFactor !== undefined
        ? input.walletOffPeakDiscountFactor
        : undefined,
  });

  if (settlement.planDeductionMicroCny > 0) {
    tracker.recordUsage({
      subscriptionId: active.subscription.id,
      spentMicroCny: settlement.planDeductionMicroCny,
      requestCount: 1,
      tokens: input.totalTokensDelta,
      now,
      inTransaction: true,
    });
  }

  const rewrittenLedgerInputs = rewriteLedgerEntriesForDualTrack(
    input.ledgerInputs,
    {
      payer: input.payer,
      planDeductionMicroCny: settlement.planDeductionMicroCny,
      walletDeductionMicroCny: settlement.walletDeductionMicroCny,
      subscriptionId: active.subscription.id,
      planCode: active.plan.code,
    },
  );

  return {
    applied: true,
    subscriptionId: active.subscription.id,
    planCode: active.plan.code,
    track: settlement.track,
    effectiveTotalCostMicroCny: settlement.totalCostMicroCny,
    planDeductionMicroCny: settlement.planDeductionMicroCny,
    walletDeductionMicroCny: settlement.walletDeductionMicroCny,
    ledgerInputs: rewrittenLedgerInputs,
  };
}

export interface ProxySubscriptionHint {
  subscriptionId: string;
  planCode: string;
  track: DualTrackMode;
  autoFallbackWallet: boolean;
  preferChannelGroup: string | null;
  fallbackChannelGroup: string | null;
  maxConcurrency: number | null;
  rpmLimit: number | null;
}

export function buildProxySubscriptionHint(
  decision: DualTrackAdmissionResult | null,
): ProxySubscriptionHint | null {
  if (!decision?.subscriptionApplied || !decision.subscriptionId) {
    return null;
  }
  return {
    subscriptionId: decision.subscriptionId,
    planCode: decision.planCode ?? '',
    track: decision.track,
    autoFallbackWallet: decision.autoFallbackWallet,
    preferChannelGroup: decision.preferChannelGroup,
    fallbackChannelGroup: decision.fallbackChannelGroup,
    maxConcurrency: decision.maxConcurrency,
    rpmLimit: decision.rpmLimit,
  };
}

export function reserveProxyDualTrackLeases(params: {
  decision: DualTrackAdmissionResult | null;
  hasAnyCostHardLimit: boolean;
  apiKeyId: string;
  memberId: string | null;
  reserveCostCny: number;
  reserveWalletCost: (apiKeyId: string, memberId: string | null, costCny: number) => string;
  reservePlanMicro: (subscriptionId: string, costMicro: number) => string;
}): { reservationId: string; planReservationId: string; reserved: boolean } {
  const { decision } = params;
  if (decision?.subscriptionApplied && decision.subscriptionId) {
    const planReservationId =
      decision.planReserveMicroCny > 0
        ? params.reservePlanMicro(
            decision.subscriptionId,
            decision.planReserveMicroCny,
          )
        : '';
    const reservationId =
      decision.walletReserveMicroCny > 0
        ? params.reserveWalletCost(
            params.apiKeyId,
            params.memberId,
            decision.walletReserveMicroCny / 1_000_000,
          )
        : '';
    return { reservationId, planReservationId, reserved: true };
  }
  if (params.hasAnyCostHardLimit) {
    return {
      reservationId: params.reserveWalletCost(
        params.apiKeyId,
        params.memberId,
        params.reserveCostCny,
      ),
      planReservationId: '',
      reserved: true,
    };
  }
  return { reservationId: '', planReservationId: '', reserved: false };
}
