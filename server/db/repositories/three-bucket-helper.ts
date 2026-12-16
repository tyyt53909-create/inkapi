import { roundMicroCny } from '../../core/billing-chain.js';
import type { FlashDatabase } from '../sqlite.js';
import { toMicroCnyInt } from './helpers.js';

function normalizeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

export function incrementMemberPromoCredit(
  db: FlashDatabase,
  memberId: string,
  creditCny: number,
  now: number,
): void {
  if (creditCny <= 0) return;
  db.raw
    .prepare(
      `UPDATE members
       SET promo_credit_cny = ROUND(promo_credit_cny + ?, 6),
           updated_at = ?
       WHERE id = ?`,
    )
    .run(creditCny, now, memberId);
}

export interface ThreeBucketUsageResult {
  promoUsedDeltaCny: number;
  clampedWithdrawableCny: number | null;
  requestPaidRatio: number;
  requestFundingSource: 'paid_cn' | 'paid_card' | 'promo';
}

export function computeThreeBucketUsageUpdate(params: {
  db: FlashDatabase;
  memberId: string;
  settledMemberCostMicro: number;
  hasThirdPartyMerchantEarning: boolean;
}): ThreeBucketUsageResult {
  const { db, memberId, settledMemberCostMicro, hasThirdPartyMerchantEarning } =
    params;
  if (settledMemberCostMicro <= 0) {
    return {
      promoUsedDeltaCny: 0,
      clampedWithdrawableCny: null,
      requestPaidRatio: 1,
      requestFundingSource: 'paid_cn',
    };
  }

  const bucketRow = db.raw
    .prepare(
      `SELECT total_cost_limit_cny, earned_cny, used_cost_cny, locked_cny,
              withdrawal_locked_cny, promo_credit_cny, promo_used_cny,
              withdrawable_earned_cny
       FROM members WHERE id = ? LIMIT 1`,
    )
    .get(memberId) as
    | {
        total_cost_limit_cny: number | null;
        earned_cny: number;
        used_cost_cny: number;
        locked_cny: number;
        withdrawal_locked_cny: number;
        promo_credit_cny: number;
        promo_used_cny: number;
        withdrawable_earned_cny: number;
      }
    | undefined;

  if (!bucketRow) {
    return {
      promoUsedDeltaCny: 0,
      clampedWithdrawableCny: null,
      requestPaidRatio: 1,
      requestFundingSource: 'paid_cn',
    };
  }

  const rawPromoRemMicro = Math.max(
    0,
    toMicroCnyInt(Number(bucketRow.promo_credit_cny ?? 0)) -
      toMicroCnyInt(Number(bucketRow.promo_used_cny ?? 0)),
  );
  const isBounded =
    bucketRow.total_cost_limit_cny !== null &&
    bucketRow.total_cost_limit_cny !== undefined &&
    Number.isFinite(bucketRow.total_cost_limit_cny) &&
    bucketRow.total_cost_limit_cny >= 0;

  let promoUsedDeltaCny = 0;
  let clampedWithdrawableCny: number | null = null;
  let requestPaidRatio = 1;
  let requestFundingSource: 'paid_cn' | 'paid_card' | 'promo' = 'paid_cn';

  if (isBounded) {
    const spendableBeforeMicro =
      toMicroCnyInt(Number(bucketRow.total_cost_limit_cny)) +
      toMicroCnyInt(Number(bucketRow.earned_cny ?? 0)) -
      toMicroCnyInt(Number(bucketRow.used_cost_cny ?? 0)) -
      toMicroCnyInt(Number(bucketRow.locked_cny ?? 0)) -
      toMicroCnyInt(Number(bucketRow.withdrawal_locked_cny ?? 0));
    const positiveSpendableBefore = Math.max(0, spendableBeforeMicro);
    const effectivePromoRemMicro = Math.min(
      rawPromoRemMicro,
      positiveSpendableBefore,
    );
    const paidSpendableBeforeMicro = Math.max(
      0,
      positiveSpendableBefore - effectivePromoRemMicro,
    );

    if (hasThirdPartyMerchantEarning) {
      const paidPortionMicro = Math.min(
        settledMemberCostMicro,
        paidSpendableBeforeMicro,
      );
      const promoPortionMicro = Math.min(
        Math.max(0, settledMemberCostMicro - paidPortionMicro),
        effectivePromoRemMicro,
      );
      promoUsedDeltaCny =
        promoPortionMicro > 0
          ? normalizeZero(roundMicroCny(promoPortionMicro / 1_000_000))
          : 0;
      requestPaidRatio =
        settledMemberCostMicro > 0
          ? paidPortionMicro / settledMemberCostMicro
          : 0;
      if (paidPortionMicro <= 0) {
        requestFundingSource = 'promo';
      } else {
        const lastPaidOrder = db.raw
          .prepare(
            `SELECT provider, channel_method FROM payment_orders
             WHERE wallet_member_id = ? AND status = 'paid'
             ORDER BY paid_at DESC, created_at DESC LIMIT 1`,
          )
          .get(memberId) as
          | { provider?: string; channel_method?: string }
          | undefined;
        requestFundingSource =
          lastPaidOrder?.provider === 'stripe' &&
          lastPaidOrder?.channel_method === 'card'
            ? 'paid_card'
            : 'paid_cn';
      }
    } else {
      const promoPortionMicro = Math.min(
        settledMemberCostMicro,
        effectivePromoRemMicro,
      );
      promoUsedDeltaCny =
        promoPortionMicro > 0
          ? normalizeZero(roundMicroCny(promoPortionMicro / 1_000_000))
          : 0;
    }

    const newSpendableMicro = Math.max(
      0,
      spendableBeforeMicro - settledMemberCostMicro,
    );
    const currentWithdrawableMicro = Math.max(
      0,
      toMicroCnyInt(Number(bucketRow.withdrawable_earned_cny ?? 0)),
    );
    if (currentWithdrawableMicro > newSpendableMicro) {
      clampedWithdrawableCny = normalizeZero(
        roundMicroCny(newSpendableMicro / 1_000_000),
      );
    }
  } else if (!hasThirdPartyMerchantEarning && rawPromoRemMicro > 0) {
    const promoPortionMicro = Math.min(
      settledMemberCostMicro,
      rawPromoRemMicro,
    );
    promoUsedDeltaCny = normalizeZero(
      roundMicroCny(promoPortionMicro / 1_000_000),
    );
  }

  return {
    promoUsedDeltaCny,
    clampedWithdrawableCny,
    requestPaidRatio,
    requestFundingSource,
  };
}
