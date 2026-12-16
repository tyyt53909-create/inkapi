import type { FlashDatabase } from '../../db/sqlite.js';
import { PLATFORM_MERCHANT_ID } from '../../db/sqlite.js';
import {
  MediaHoldsRepository,
  getActiveKeyMediaHoldInWindowMicroCny,
  getActiveKeyMediaHoldMicroCny,
  getActiveMemberMediaHoldInWindowMicroCny,
  getActiveScopedPromoMediaHoldMicroCny,
  getActiveSubscriptionMediaHoldMicroCny,
  getActiveWalletGeneralPromoHoldMicroCny,
  getActiveWalletMediaHoldMicroCny,
  type InsertMediaHoldInput,
  type MediaHoldRecord,
  type MediaHoldTier,
} from '../../db/media/media-holds-repo.js';
import type { MediaTaskRecord } from '../../db/media/media-repo.js';
import { toMicroCnyInt } from '../../db/repositories.js';
import { ScopedPromoRepository } from '../../db/scoped-promo-repo.js';
import { getSubscriptionRepository } from '../../db/subscription-repo.js';
import { isSubscriptionEligibleForChannel } from '../billing-v019/settlement-engine.js';
import {
  MICRO_CNY_PER_CNY_INT,
  cnyMicroToCreditsMicroWithTail,
  type CreditRoundingMode,
} from '../credits/units.js';
import { checkMonthlyCap } from '../quota-billing.js';
import type { RuntimeState } from '../runtime-state.js';
import { getSubscriptionBucketTracker } from '../subscriptions/bucket-tracker.js';
import { computePlanRemainingQuota } from '../subscriptions/dual-track-billing.js';
import { DAY_MS, getBeijingDayStartMs } from '../time.js';
import type { MediaProfileSnapshot } from './contracts.js';

export class MediaInsufficientFundsError extends Error {
  public readonly requiredCreditsMicro: number;
  public readonly requiredMicroCny: number;
  public readonly shortfallMicroCny: number;

  constructor(
    message: string,
    details: {
      requiredCreditsMicro: number;
      requiredMicroCny: number;
      shortfallMicroCny: number;
    },
  ) {
    super(message);
    this.name = 'MediaInsufficientFundsError';
    this.requiredCreditsMicro = details.requiredCreditsMicro;
    this.requiredMicroCny = details.requiredMicroCny;
    this.shortfallMicroCny = details.shortfallMicroCny;
  }
}

export class MediaBudgetLimitError extends Error {
  public readonly scope: 'key_total' | 'key_daily' | 'member_daily' | 'monthly' | 'plan';

  constructor(
    message: string,
    scope: 'key_total' | 'key_daily' | 'member_daily' | 'monthly' | 'plan',
  ) {
    super(message);
    this.name = 'MediaBudgetLimitError';
    this.scope = scope;
  }
}

export class MediaPrincipalForbiddenError extends Error {
  public readonly code: 'org_media_not_supported' | 'invalid_media_request';

  constructor(
    code: 'org_media_not_supported' | 'invalid_media_request',
    message: string,
  ) {
    super(message);
    this.name = 'MediaPrincipalForbiddenError';
    this.code = code;
  }
}

/**
 * Exact BigInt conversion from integer credit-micros to integer micro-CNY
 * given `saleCreditsPerCnyMicro` (e.g. 100 credits/CNY => 1_000_000).
 */
export function creditsMicroToMicroCny(
  creditsMicro: number,
  saleCreditsPerCnyMicro: number,
  mode: CreditRoundingMode = 'ceil',
): number {
  const safeCredits = Math.max(0, Math.trunc(creditsMicro));
  if (safeCredits === 0) return 0;
  const safeRate = Math.max(1, Math.trunc(saleCreditsPerCnyMicro));
  const num = BigInt(safeCredits) * BigInt(MICRO_CNY_PER_CNY_INT);
  const den = BigInt(safeRate);
  const q = num / den;
  const rem = num % den;
  let rounded = q;
  if (rem > 0n) {
    if (mode === 'ceil') {
      rounded = q + 1n;
    } else if (mode === 'half_up' && rem * 2n >= den) {
      rounded = q + 1n;
    }
  }
  return Number(rounded);
}

export interface ReserveMediaHoldsParams {
  task: MediaTaskRecord;
  snapshot: MediaProfileSnapshot;
  ownerUserId: string | null;
  walletMemberId: string | null;
  apiKeyId: string | null;
  allowPlan?: boolean;
  allowGeneralPromo?: boolean;
  allowPaidFallback?: boolean;
  now: number;
}

export interface ReserveMediaHoldsResult {
  holds: MediaHoldRecord[];
  totalReservedMicroCny: number;
  totalReservedCreditsMicro: number;
}

interface RawChannelMetaRow {
  owner_merchant_id: string | null;
  channel_group: string | null;
  allowed_plan_codes_json: string | null;
}

interface RawApiKeyLimitRow {
  id: string;
  enabled: number;
  org_id: string | null;
  used_cost_cny: number;
  total_cost_limit_cny: number | null;
  enforce_total_cost_limit: number;
  daily_cost_soft_limit_cny: number | null;
  enforce_daily_cost_limit: number;
  monthly_cost_limit_cny: number | null;
  enforce_monthly_cost_limit: number;
}

interface RawMemberLimitRow {
  id: string;
  name: string;
  enabled: number;
  total_cost_limit_cny: number | null;
  earned_cny: number;
  used_cost_cny: number;
  locked_cny: number;
  withdrawal_locked_cny: number;
  promo_credit_cny: number;
  promo_used_cny: number;
  enforce_total_cost_limit: number;
  daily_cost_limit_cny: number | null;
  enforce_daily_cost_limit: number;
  monthly_cost_limit_cny: number | null;
  enforce_monthly_cost_limit: number;
}

function parseStringArrayJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

function getApiKeyTodaySettledMicroCny(
  db: FlashDatabase,
  apiKeyId: string,
  dayStartMs: number,
): number {
  const row = db.raw
    .prepare(
      `SELECT COALESCE(SUM(cost_cny), 0) AS cost
       FROM request_logs
       WHERE api_key_id = ? AND created_at >= ?`,
    )
    .get(apiKeyId, dayStartMs) as { cost?: number } | undefined;
  return Math.max(0, toMicroCnyInt(Number(row?.cost ?? 0)));
}

function getMemberTodaySettledMicroCny(
  db: FlashDatabase,
  memberId: string,
  dayStartMs: number,
): number {
  const row = db.raw
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN amount_cny < 0 THEN -amount_cny ELSE 0 END), 0) AS cost
       FROM ledger_entries
       WHERE account_type = 'wallet'
         AND account_id = ?
         AND kind = 'usage_charge'
         AND created_at >= ?`,
    )
    .get(memberId, dayStartMs) as { cost?: number } | undefined;
  return Math.max(0, toMicroCnyInt(Number(row?.cost ?? 0)));
}

export class MediaFundingService {
  private readonly holdsRepo: MediaHoldsRepository;

  constructor(
    private readonly db: FlashDatabase,
    private readonly runtime?: RuntimeState,
  ) {
    this.holdsRepo = new MediaHoldsRepository(db);
  }

  public getHoldsRepo(): MediaHoldsRepository {
    return this.holdsRepo;
  }

  /**
   * Atomically verifies hard budget limits and freezes funds across the 4 tiers
   * (`scoped_promo -> plan -> general_promo -> paid`) into `media_holds` inside
   * the caller's active `BEGIN IMMEDIATE` transaction.
   *
   * NEVER mutates `members.locked_cny` or writes fake `ledger_entries`.
   */
  public reserveFourTierHoldsInTx(
    params: ReserveMediaHoldsParams,
  ): ReserveMediaHoldsResult {
    const now = Math.trunc(params.now);
    const { task, snapshot } = params;
    const allowPlan = params.allowPlan !== false;
    const allowGeneralPromo = params.allowGeneralPromo !== false;
    const allowPaidFallback = params.allowPaidFallback !== false;

    const requiredCreditsMicro = Math.max(
      0,
      Math.trunc(snapshot.quote.reservedCreditsMicro),
    );
    let requiredMicroCny = 0;
    if (requiredCreditsMicro > 0) {
      if (
        snapshot.quote.saleMicroCny !== null &&
        snapshot.quote.saleMicroCny > 0
      ) {
        requiredMicroCny = Math.trunc(snapshot.quote.saleMicroCny);
        const verifyCredits = cnyMicroToCreditsMicroWithTail(
          requiredMicroCny,
          snapshot.saleCreditsPerCnyMicro,
          snapshot.roundingMode,
        ).creditsMicro;
        if (verifyCredits < requiredCreditsMicro) {
          requiredMicroCny = creditsMicroToMicroCny(
            requiredCreditsMicro,
            snapshot.saleCreditsPerCnyMicro,
            'ceil',
          );
        }
      } else {
        requiredMicroCny = creditsMicroToMicroCny(
          requiredCreditsMicro,
          snapshot.saleCreditsPerCnyMicro,
          'ceil',
        );
      }
    }

    if (requiredCreditsMicro === 0 && requiredMicroCny === 0) {
      return {
        holds: [],
        totalReservedMicroCny: 0,
        totalReservedCreditsMicro: 0,
      };
    }

    // 1. Load fresh channel / API key / wallet member rows inside the tx
    const channelRow = this.db.raw
      .prepare(
        `SELECT owner_merchant_id, channel_group, allowed_plan_codes_json
         FROM channels WHERE id = ? LIMIT 1`,
      )
      .get(snapshot.channelId) as RawChannelMetaRow | undefined;
    const channelMerchantId =
      channelRow?.owner_merchant_id?.trim() || PLATFORM_MERCHANT_ID;
    const channelGroup = channelRow?.channel_group?.trim() || 'default';
    const allowedPlanCodes = parseStringArrayJson(
      channelRow?.allowed_plan_codes_json,
    );

    const apiKeyRow = params.apiKeyId
      ? (this.db.raw
          .prepare(
            `SELECT id, enabled, org_id, used_cost_cny, total_cost_limit_cny,
                    enforce_total_cost_limit, daily_cost_soft_limit_cny,
                    enforce_daily_cost_limit, monthly_cost_limit_cny,
                    enforce_monthly_cost_limit
             FROM api_keys WHERE id = ? LIMIT 1`,
          )
          .get(params.apiKeyId) as RawApiKeyLimitRow | undefined)
      : undefined;

    if (apiKeyRow?.org_id && apiKeyRow.org_id.trim().length > 0) {
      throw new MediaPrincipalForbiddenError(
        'org_media_not_supported',
        'Organization keys are not supported on V1 media task endpoints.',
      );
    }

    const memberRow = params.walletMemberId
      ? (this.db.raw
          .prepare(
            `SELECT id, name, enabled, total_cost_limit_cny, earned_cny,
                    used_cost_cny, locked_cny, withdrawal_locked_cny,
                    promo_credit_cny, promo_used_cny, enforce_total_cost_limit,
                    daily_cost_limit_cny, enforce_daily_cost_limit,
                    monthly_cost_limit_cny, enforce_monthly_cost_limit
             FROM members WHERE id = ? LIMIT 1`,
          )
          .get(params.walletMemberId) as RawMemberLimitRow | undefined)
      : undefined;

    if (memberRow && Number(memberRow.enabled ?? 1) !== 1) {
      throw new MediaPrincipalForbiddenError(
        'invalid_media_request',
        `Wallet member "${memberRow.name}" is disabled.`,
      );
    }

    // 2. Enforce Key & Member hard budget caps (including BOTH proxy leases & media_holds)
    const dayStartMs = getBeijingDayStartMs(now);
    const dayEndMs = dayStartMs + DAY_MS;

    const proxyKeyPendingMicro =
      params.apiKeyId && this.runtime
        ? this.runtime.getProxyOnlyKeyPendingMicro(params.apiKeyId)
        : 0;
    const activeKeyMediaHoldAllMicro = getActiveKeyMediaHoldMicroCny(
      this.db,
      params.apiKeyId,
    );
    const activeKeyMediaHoldTodayMicro = getActiveKeyMediaHoldInWindowMicroCny(
      this.db,
      params.apiKeyId,
      dayStartMs,
      dayEndMs,
    );

    const proxyMemberPendingMicro =
      params.walletMemberId && this.runtime
        ? this.runtime.getProxyOnlyMemberPendingMicro(params.walletMemberId)
        : 0;
    const activeWalletMediaHoldMicro = getActiveWalletMediaHoldMicroCny(
      this.db,
      params.walletMemberId,
    );
    const activeMemberMediaHoldTodayMicro =
      getActiveMemberMediaHoldInWindowMicroCny(
        this.db,
        params.walletMemberId,
        dayStartMs,
        dayEndMs,
      );

    if (
      apiKeyRow &&
      Number(apiKeyRow.enforce_total_cost_limit ?? 0) === 1 &&
      apiKeyRow.total_cost_limit_cny !== null
    ) {
      const usedMicro = toMicroCnyInt(Number(apiKeyRow.used_cost_cny ?? 0));
      const limitMicro = toMicroCnyInt(Number(apiKeyRow.total_cost_limit_cny));
      if (
        usedMicro +
          proxyKeyPendingMicro +
          activeKeyMediaHoldAllMicro +
          requiredMicroCny >
        limitMicro
      ) {
        throw new MediaBudgetLimitError(
          'Total cost budget limit reached for this API key.',
          'key_total',
        );
      }
    }

    if (
      apiKeyRow &&
      Number(apiKeyRow.enforce_daily_cost_limit ?? 0) === 1 &&
      apiKeyRow.daily_cost_soft_limit_cny !== null
    ) {
      const todayUsedMicro = getApiKeyTodaySettledMicroCny(
        this.db,
        apiKeyRow.id,
        dayStartMs,
      );
      const limitMicro = toMicroCnyInt(
        Number(apiKeyRow.daily_cost_soft_limit_cny),
      );
      if (
        todayUsedMicro +
          proxyKeyPendingMicro +
          activeKeyMediaHoldTodayMicro +
          requiredMicroCny >
        limitMicro
      ) {
        throw new MediaBudgetLimitError(
          'Daily cost budget limit reached for this API key.',
          'key_daily',
        );
      }
    }

    if (
      memberRow &&
      Number(memberRow.enforce_daily_cost_limit ?? 0) === 1 &&
      memberRow.daily_cost_limit_cny !== null
    ) {
      const todayUsedMicro = getMemberTodaySettledMicroCny(
        this.db,
        memberRow.id,
        dayStartMs,
      );
      const limitMicro = toMicroCnyInt(Number(memberRow.daily_cost_limit_cny));
      if (
        todayUsedMicro +
          proxyMemberPendingMicro +
          activeMemberMediaHoldTodayMicro +
          requiredMicroCny >
        limitMicro
      ) {
        throw new MediaBudgetLimitError(
          `Daily cost budget limit reached for member "${memberRow.name}".`,
          'member_daily',
        );
      }
    }

    if (apiKeyRow || memberRow) {
      const monthly = checkMonthlyCap({
        db: this.db,
        apiKey: apiKeyRow
          ? {
              id: apiKeyRow.id,
              monthlyCostLimitCny: apiKeyRow.monthly_cost_limit_cny,
              enforceMonthlyCostLimit:
                Number(apiKeyRow.enforce_monthly_cost_limit ?? 0) === 1,
            }
          : {
              id: params.apiKeyId ?? '',
              monthlyCostLimitCny: null,
              enforceMonthlyCostLimit: false,
            },
        member: memberRow
          ? {
              id: memberRow.id,
              name: memberRow.name,
              monthlyCostLimitCny: memberRow.monthly_cost_limit_cny,
              enforceMonthlyCostLimit:
                Number(memberRow.enforce_monthly_cost_limit ?? 0) === 1,
            }
          : null,
        keyPendingCny:
          (proxyKeyPendingMicro + activeKeyMediaHoldAllMicro) / 1_000_000,
        memberPendingCny:
          (proxyMemberPendingMicro + activeWalletMediaHoldMicro) / 1_000_000,
        reserveCostCny: requiredMicroCny / 1_000_000,
        now,
      });
      if (monthly.breach) {
        throw new MediaBudgetLimitError(monthly.breach.message, 'monthly');
      }
    }

    // 3. Allocate strictly across 4 tiers: scoped_promo -> plan -> general_promo -> paid
    let remMicroCny = requiredMicroCny;
    const planned: Array<{
      tier: MediaHoldTier;
      grantId?: string | null;
      subscriptionId?: string | null;
      microCny: number;
    }> = [];

    // Check wallet arrears status before allowing subscription tier
    const walletUnlimited =
      !memberRow ||
      Number(memberRow.enforce_total_cost_limit ?? 0) !== 1 ||
      memberRow.total_cost_limit_cny === null;
    const rawMemberSpendableBeforePending =
      memberRow && !walletUnlimited
        ? toMicroCnyInt(Number(memberRow.total_cost_limit_cny)) +
          toMicroCnyInt(Number(memberRow.earned_cny ?? 0)) -
          toMicroCnyInt(Number(memberRow.used_cost_cny ?? 0)) -
          toMicroCnyInt(Number(memberRow.locked_cny ?? 0)) -
          toMicroCnyInt(Number(memberRow.withdrawal_locked_cny ?? 0))
        : null;
    const isWalletInArrears =
      rawMemberSpendableBeforePending !== null &&
      rawMemberSpendableBeforePending < 0;

    // Tier 1: Matching active scoped promo grants (earliest expiry first)
    if (remMicroCny > 0 && (params.ownerUserId || params.walletMemberId)) {
      const promoRepo = new ScopedPromoRepository(this.db);
      const grants = promoRepo.listMatchingActiveGrants({
        userId: params.ownerUserId,
        walletMemberId: params.walletMemberId,
        channelMerchantId,
        channelGroup,
        model: task.resolvedModel,
        now,
      });
      for (const grant of grants) {
        if (remMicroCny <= 0) break;
        const proxyPending = this.runtime
          ? this.runtime.getProxyOnlyScopedPromoPendingMicro(grant.id)
          : 0;
        const mediaHeld = getActiveScopedPromoMediaHoldMicroCny(
          this.db,
          grant.id,
        );
        const avail = Math.max(
          0,
          grant.remainingMicroCny - proxyPending - mediaHeld,
        );
        const take = Math.min(remMicroCny, avail);
        if (take > 0) {
          planned.push({
            tier: 'scoped_promo',
            grantId: grant.id,
            microCny: take,
          });
          remMicroCny -= take;
        }
      }
    }

    let walletBlocked = false;
    // Tier 2: Applicable active monthly plan (platform-owned channels only, not in arrears)
    if (
      remMicroCny > 0 &&
      allowPlan &&
      (params.ownerUserId || params.walletMemberId)
    ) {
      const subRepo = getSubscriptionRepository(this.db);
      const activeSub = subRepo.getActiveSubscriptionForCaller(
        params.ownerUserId,
        params.walletMemberId,
        now,
      );
      if (
        activeSub &&
        isSubscriptionEligibleForChannel(
          activeSub.plan.code,
          activeSub.plan.allowedModels,
          task.resolvedModel,
          {
            ownerMerchantId: channelMerchantId,
            allowedPlanCodes,
          },
        )
      ) {
        walletBlocked = !activeSub.subscription.autoFallbackWallet;
        const tracker = getSubscriptionBucketTracker(this.db);
        const usage = tracker.getWindowUsage(
          activeSub.subscription.id,
          activeSub.subscription.startedAt,
          now,
          activeSub.plan.durationDays * DAY_MS,
        );
        const proxyPlanPending = this.runtime
          ? this.runtime.getProxyOnlyPlanPendingMicro(activeSub.subscription.id)
          : 0;
        const mediaPlanHeld = getActiveSubscriptionMediaHoldMicroCny(
          this.db,
          activeSub.subscription.id,
        );
        const quota = computePlanRemainingQuota({
          window5hLimitMicroCny: activeSub.plan.window5hMicroCny,
          dailyLimitMicroCny: activeSub.plan.dailyLimitMicroCny,
          monthlyLimitMicroCny: activeSub.plan.monthlyLimitMicroCny,
          used5hMicroCny: usage.window5hSpentMicroCny,
          usedDailyMicroCny: usage.dailySpentMicroCny,
          usedMonthlyMicroCny: usage.monthlySpentMicroCny,
          pendingPlanMicroCny: proxyPlanPending + mediaPlanHeld,
        });
        const take = isWalletInArrears ? 0 : Math.min(remMicroCny, quota.planRemainingMicroCny);
        if (take > 0) {
          planned.push({
            tier: 'plan',
            subscriptionId: activeSub.subscription.id,
            microCny: take,
          });
          remMicroCny -= take;
        }
      }
    }

    if (remMicroCny > 0 && walletBlocked) {
      throw new MediaBudgetLimitError('月卡额度不足，已开启触顶硬停，未扣钱包。', 'plan');
    }

    // Tier 3 (General wallet promo) & Tier 4 (Paid wallet balance)
    if (remMicroCny > 0 && memberRow) {
      const effectiveSpendableMicro =
        rawMemberSpendableBeforePending !== null
          ? Math.max(
              0,
              rawMemberSpendableBeforePending -
                proxyMemberPendingMicro -
                activeWalletMediaHoldMicro,
            )
          : Number.POSITIVE_INFINITY;

      const activeGeneralPromoHold = getActiveWalletGeneralPromoHoldMicroCny(
        this.db,
        memberRow.id,
      );
      const rawPromoRem = Math.max(
        0,
        toMicroCnyInt(Number(memberRow.promo_credit_cny ?? 0)) -
          toMicroCnyInt(Number(memberRow.promo_used_cny ?? 0)) -
          activeGeneralPromoHold,
      );
      const availGeneralPromo = walletUnlimited
        ? rawPromoRem
        : Math.min(rawPromoRem, effectiveSpendableMicro);
      const availPaid = walletUnlimited
        ? Number.POSITIVE_INFINITY
        : Math.max(0, effectiveSpendableMicro - availGeneralPromo);

      if (allowGeneralPromo && availGeneralPromo > 0) {
        const take = Math.min(remMicroCny, availGeneralPromo);
        if (take > 0) {
          planned.push({
            tier: 'general_promo',
            microCny: take,
          });
          remMicroCny -= take;
        }
      }

      if (remMicroCny > 0 && allowPaidFallback) {
        const take = walletUnlimited
          ? remMicroCny
          : Math.min(remMicroCny, availPaid);
        if (take > 0) {
          planned.push({
            tier: 'paid',
            microCny: take,
          });
          remMicroCny -= take;
        }
      }
    }

    if (remMicroCny > 0) {
      throw new MediaInsufficientFundsError(
        `Insufficient authorized balance for media task (shortfall ${remMicroCny} micro-CNY).`,
        {
          requiredCreditsMicro,
          requiredMicroCny,
          shortfallMicroCny: remMicroCny,
        },
      );
    }

    // 4. Convert planned tier micro-CNY allocations into exact credit-micro hold rows
    //    preserving exact sums: SUM(reservedMicroCny) === requiredMicroCny
    //    AND SUM(reservedCreditsMicro) === requiredCreditsMicro.
    let remCredits = requiredCreditsMicro;
    const holdInputs: InsertMediaHoldInput[] = planned.map((p, idx) => {
      const isLast = idx === planned.length - 1;
      const creditsForHold = isLast
        ? remCredits
        : Math.min(
            remCredits,
            cnyMicroToCreditsMicroWithTail(
              p.microCny,
              snapshot.saleCreditsPerCnyMicro,
              snapshot.roundingMode,
            ).creditsMicro,
          );
      remCredits = Math.max(0, remCredits - creditsForHold);
      return {
        taskId: task.id,
        requestId: task.requestId,
        seq: idx,
        tier: p.tier,
        userId: params.ownerUserId,
        walletMemberId: params.walletMemberId,
        apiKeyId: params.apiKeyId,
        grantId: p.grantId ?? null,
        subscriptionId: p.subscriptionId ?? null,
        authorizedAt: task.createdAt,
        reservedMicroCny: p.microCny,
        reservedCreditsMicro: creditsForHold,
        now,
      };
    });

    const holds = this.holdsRepo.insertHoldsInTx(holdInputs);
    return {
      holds,
      totalReservedMicroCny: requiredMicroCny,
      totalReservedCreditsMicro: requiredCreditsMicro,
    };
  }
}
