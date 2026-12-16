import {
  recordReferralRewardForPaidOrder,
  reverseReferralRewardForOrder,
} from '../../db/oauth-referral-repo.js';
import type { FlashRepository } from '../../db/repositories.js';
import type { FlashDatabase } from '../../db/sqlite.js';
import {
  activateUserSubscriptionFromOrder,
  rollbackSubscriptionForOrderRefund,
  type SubscriptionPlanSnapshot,
} from '../../db/subscription-repo.js';
import type { PaymentService } from './service.js';
import type { PaymentOrderRecord } from './types.js';

function extractLockedPlanDurationDays(
  order: PaymentOrderRecord,
): number | undefined {
  const rawLockedDays = order.rawMeta?.planDurationDays;
  return typeof rawLockedDays === 'number' &&
    Number.isInteger(rawLockedDays) &&
    rawLockedDays > 0
    ? rawLockedDays
    : undefined;
}

function extractLockedPlanSnapshot(
  order: PaymentOrderRecord,
): SubscriptionPlanSnapshot | null {
  const raw = order.rawMeta?.planSnapshot;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.code !== 'string' || !obj.code.trim()) return null;
  return obj as unknown as SubscriptionPlanSnapshot;
}

export interface Phase2aPaymentHooksDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  paymentService: PaymentService;
}

const wiredPaymentServices = new WeakSet<PaymentService>();

/**
 * Connects Phase 2A cross-line payment lifecycle hooks atomically inside the
 * PaymentService SQLite SAVEPOINTs:
 * 1. `onOrderPaid`:
 *    - Activates or extends the user's Coding monthly subscription when
 *      `order.orderKind === 'plan'` and `order.planCode` is present.
 *    - Records an isolated 8% real-paid referral reward in `referral_rewards`
 *      (EPay T+7 / Stripe T+14~30, strictly excluding bonus credits & card keys).
 * 2. `onOrderReversed`:
 *    - Atomically cancels pending_hold referral rewards or zero-sum reverses
 *      settled referral rewards from the referrer's wallet.
 *    - Precisely rolls back only the duration contributed by the refunded/disputed
 *      plan order via `rollbackSubscriptionForOrderRefund` (canceling only when
 *      remaining `expires_at <= now`), protecting sibling paid same-plan renewals
 *      while preventing free-riding on refunded renewals.
 *
 * Idempotent per `PaymentService` instance.
 */
export function wirePhase2aPaymentHooks(
  deps: Phase2aPaymentHooksDeps,
): () => void {
  if (wiredPaymentServices.has(deps.paymentService)) {
    return () => {};
  }
  wiredPaymentServices.add(deps.paymentService);

  const offPaid = deps.paymentService.onOrderPaid(({ order, now }) => {
    if (order.orderKind === 'plan' && order.planCode) {
      activateUserSubscriptionFromOrder(deps.db, {
        userId: order.userId,
        walletMemberId: order.walletMemberId,
        planCode: order.planCode,
        sourceOrderId: order.id,
        durationDays: extractLockedPlanDurationDays(order),
        allowDisabledPlan: true,
        planSnapshot: extractLockedPlanSnapshot(order),
        now,
      });
    }

    if (order.provider === 'epay' || order.provider === 'stripe') {
      recordReferralRewardForPaidOrder(deps.db, {
        sourceOrderId: order.id,
        refereeUserId: order.userId,
        provider: order.provider,
        paidMicroCny: order.paidAmountMicroCny,
        baseCreditsMicro: order.baseCreditsMicro > 0 ? order.baseCreditsMicro : undefined,
        rateVersion: order.rateVersion,
        creditsPerCnyMicro: order.creditsPerCnyMicro,
        now,
      });
    }
  });

  const offReversed = deps.paymentService.onOrderReversed(
    ({ order, refund, now }) => {
      reverseReferralRewardForOrder(deps.db, deps.repo, {
        sourceOrderId: order.id,
        reason: refund.reason || `${refund.kind}:${refund.externalRefundId}`,
        now,
      });

      if (order.orderKind === 'plan') {
        const basePaidMicro =
          order.paidAmountMicroCny > 0
            ? order.paidAmountMicroCny
            : order.amountMicroCny;
        let refundRatio = 1;
        if (basePaidMicro > 0 && refund.refundMicroCny > 0) {
          const settledTotals =
            deps.paymentService.paymentRepo.sumSettledRefundsForOrder(order.id);
          refundRatio =
            settledTotals.refundMicroCny >= basePaidMicro
              ? 1
              : Math.max(0, Math.min(1, refund.refundMicroCny / basePaidMicro));
        }
        rollbackSubscriptionForOrderRefund(deps.db, {
          userId: order.userId,
          sourceOrderId: order.id,
          refundRatio,
          durationDays: extractLockedPlanDurationDays(order),
          now,
        });
      }
    },
  );

  return () => {
    offPaid();
    offReversed();
    wiredPaymentServices.delete(deps.paymentService);
  };
}
