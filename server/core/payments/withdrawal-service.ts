import { decryptSecret, encryptSecret } from '../../db/crypto.js';
import { IdentityRepository } from '../../db/identity-repo.js';
import {
  LedgerRepository,
  type InsertLedgerEntryInput,
} from '../../db/ledger-repo.js';
import { getActiveWalletMediaHoldMicroCny } from '../../db/media/media-holds-repo.js';
import {
  getWalletThreeBucketsMicro,
  toMicroCnyInt,
  type FlashRepository,
} from '../../db/repositories.js';
import type {
  WithdrawalMode,
  WithdrawalPayoutMethod,
} from '../../db/sqlite/settings-types.js';
import { PLATFORM_MERCHANT_ID, type FlashDatabase } from '../../db/sqlite.js';
import {
  WithdrawalRepository,
  maskPayoutAccount,
  type WithdrawalRequestRecord,
  type WithdrawalRiskSnapshot,
} from '../../db/withdrawal-repo.js';
import { roundMicroCny } from '../billing-chain.js';
import {
  ManualPayoutProvider,
  type PayoutProvider,
} from './payout-provider.js';
import { microCnyToCny } from './types.js';

export class WithdrawalError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = 'WithdrawalError';
  }
}

export interface PaymentFeeRiskCheckResult {
  level: 'safe' | 'warning' | 'danger';
  withdrawalMode: WithdrawalMode;
  maxInboundFeeRatePct: number;
  maxInboundChannelName: string;
  minMerchantCommissionPct: number;
  withdrawalFeeRatePct: number;
  effectiveOutboundFeePct: number;
  netMarginPct: number;
  recommendedMinTotalOutboundPct: number;
  summary: string;
  warnings: string[];
}

export function evaluatePaymentFeeRisk(
  db: FlashDatabase,
): PaymentFeeRiskCheckResult {
  const sys = db.getSystemSettings();
  const p = sys.payments;
  const w = p.withdrawal;

  const enabledChannels: Array<{ name: string; feeRatePct: number }> = [];
  if (p.epay.enabled) {
    enabledChannels.push({ name: '易支付', feeRatePct: p.epay.feeRatePct });
  }
  if (p.stripe.enabled) {
    enabledChannels.push({ name: 'Stripe', feeRatePct: p.stripe.feeRatePct });
  }
  if (p.alipayOfficial.enabled) {
    enabledChannels.push({
      name: '支付宝官方直连',
      feeRatePct: p.alipayOfficial.feeRatePct,
    });
  }
  if (p.wechatOfficial.enabled) {
    enabledChannels.push({
      name: '微信支付官方直连',
      feeRatePct: p.wechatOfficial.feeRatePct,
    });
  }

  let maxInboundFeeRatePct = 0;
  let maxInboundChannelName = '暂无已启用在线通道';
  for (const ch of enabledChannels) {
    if (ch.feeRatePct >= maxInboundFeeRatePct) {
      maxInboundFeeRatePct = ch.feeRatePct;
      maxInboundChannelName = ch.name;
    }
  }

  const defaultCommPct = Math.round(
    (sys.platformCommissionRate ?? 0) * 10000,
  ) / 100;
  const merchantRow = db.raw
    .prepare(
      `SELECT MIN(commission_rate) AS min_rate
       FROM merchants
       WHERE id <> ? AND status = 'active' AND commission_rate IS NOT NULL`,
    )
    .get(PLATFORM_MERCHANT_ID) as { min_rate?: number | null } | undefined;
  const customMinPct =
    typeof merchantRow?.min_rate === 'number' &&
    Number.isFinite(merchantRow.min_rate)
      ? Math.round(merchantRow.min_rate * 10000) / 100
      : defaultCommPct;
  const minMerchantCommissionPct = Math.min(defaultCommPct, customMinPct);

  const withdrawalFeeRatePct = w.feeRatePct;
  const effectiveOutboundFeePct =
    Math.round((minMerchantCommissionPct + withdrawalFeeRatePct) * 100) / 100;
  const netMarginPct =
    Math.round((effectiveOutboundFeePct - maxInboundFeeRatePct) * 100) / 100;
  const recommendedMinTotalOutboundPct =
    Math.round((maxInboundFeeRatePct + 1.5) * 100) / 100;

  const warnings: string[] = [];
  if (w.mode === 'disabled') {
    return {
      level: 'safe',
      withdrawalMode: w.mode,
      maxInboundFeeRatePct,
      maxInboundChannelName,
      minMerchantCommissionPct,
      withdrawalFeeRatePct,
      effectiveOutboundFeePct,
      netMarginPct,
      recommendedMinTotalOutboundPct,
      summary: '提现已关闭（仅站内积分消费闭环），当前无资金套现风险。',
      warnings,
    };
  }

  if (p.stripe.enabled && w.cardSettlementDays < 14) {
    warnings.push(
      `已启用 Stripe 外卡通道，但外卡冻结期仅 ${w.cardSettlementDays} 天，建议不少于 14–21 天以防范信用卡拒付（Chargeback）。`,
    );
  }
  if (w.mode === 'api_payout') {
    warnings.push(
      '当前选择自动打款模式，强烈建议先用人工审核模式跑通风控后再接入自动出账。',
    );
  }

  if (netMarginPct <= 0) {
    warnings.unshift(
      `费率倒挂：最高充值通道（${maxInboundChannelName} ${maxInboundFeeRatePct}%）>= 商家最低抽成（${minMerchantCommissionPct}%）+ 提现手续费（${withdrawalFeeRatePct}%），黑产可通过自买自卖刷单套利！`,
    );
    return {
      level: 'danger',
      withdrawalMode: w.mode,
      maxInboundFeeRatePct,
      maxInboundChannelName,
      minMerchantCommissionPct,
      withdrawalFeeRatePct,
      effectiveOutboundFeePct,
      netMarginPct,
      recommendedMinTotalOutboundPct,
      summary: `危险：当前存在费率倒挂（净边际 ${netMarginPct}%），请将「商家抽成 + 提现手续费」提高至 ≥ ${recommendedMinTotalOutboundPct}%。`,
      warnings,
    };
  }

  if (netMarginPct < 1.0) {
    warnings.unshift(
      `安全边际偏薄（仅 ${netMarginPct}%），建议将「商家抽成 + 提现手续费」提高至 ≥ ${recommendedMinTotalOutboundPct}%。`,
    );
    return {
      level: 'warning',
      withdrawalMode: w.mode,
      maxInboundFeeRatePct,
      maxInboundChannelName,
      minMerchantCommissionPct,
      withdrawalFeeRatePct,
      effectiveOutboundFeePct,
      netMarginPct,
      recommendedMinTotalOutboundPct,
      summary: `注意：防套利安全边际仅 ${netMarginPct}%，建议适当上调抽成或提现手续费。`,
      warnings,
    };
  }

  return {
    level: 'safe',
    withdrawalMode: w.mode,
    maxInboundFeeRatePct,
    maxInboundChannelName,
    minMerchantCommissionPct,
    withdrawalFeeRatePct,
    effectiveOutboundFeePct,
    netMarginPct,
    recommendedMinTotalOutboundPct,
    summary: `安全：商家抽成 + 提现费（${effectiveOutboundFeePct}%）高于最高充值通道费（${maxInboundFeeRatePct}%），防自买自卖净边际 +${netMarginPct}%。`,
    warnings,
  };
}

export interface MerchantWithdrawalSummary {
  mode: WithdrawalMode;
  minAmountCny: number;
  feeRatePct: number;
  fixedFeeCny: number;
  allowedMethods: WithdrawalPayoutMethod[];
  requireKycNote: boolean;
  withdrawableEarnedCny: number;
  withdrawalLockedCny: number;
  pendingEarningCny: number;
  earnedCny: number;
  walletSpendableCny: number | null;
}

export interface CreateWithdrawalInput {
  merchantId: string;
  userId: string;
  amountCny: number;
  payoutMethod: WithdrawalPayoutMethod;
  payoutAccount: string;
  kycNote?: string;
  now?: number;
}

export class WithdrawalService {
  public readonly withdrawalRepo: WithdrawalRepository;
  private readonly ledgerRepo: LedgerRepository;
  private readonly identityRepo: IdentityRepository;
  private readonly payoutProvider: PayoutProvider;

  constructor(
    private readonly deps: {
      db: FlashDatabase;
      repo: FlashRepository;
      masterSecret: string;
      identityRepo?: IdentityRepository;
      payoutProvider?: PayoutProvider;
    },
  ) {
    this.withdrawalRepo = new WithdrawalRepository(deps.db);
    this.ledgerRepo = new LedgerRepository(deps.db);
    this.identityRepo = deps.identityRepo ?? new IdentityRepository(deps.db);
    this.payoutProvider = deps.payoutProvider ?? new ManualPayoutProvider();
  }

  private invalidateCaches(): void {
    this.deps.db.bumpMembersVersion();
    this.deps.db.invalidateMerchantCache();
    this.deps.repo.invalidateCaches();
  }

  public getMerchantSummary(merchantId: string): MerchantWithdrawalSummary {
    const merchant = this.identityRepo.getMerchantById(merchantId);
    if (!merchant) {
      throw new WithdrawalError('not_found', '商家不存在', 404);
    }
    const ownerUser = this.identityRepo.getUserById(merchant.ownerUserId);
    const wallet = ownerUser?.walletMemberId
      ? this.deps.repo.getMemberById(ownerUser.walletMemberId)
      : undefined;
    const policy = this.deps.db.getSystemSettings().payments.withdrawal;
    const buckets = wallet ? getWalletThreeBucketsMicro(wallet) : null;
    const mediaHoldMicro = wallet
      ? getActiveWalletMediaHoldMicroCny(this.deps.db, wallet.id)
      : 0;
    const effectiveSpendableMicro =
      buckets && buckets.totalSpendableMicro !== null
        ? Math.max(0, buckets.totalSpendableMicro - mediaHoldMicro)
        : null;
    const effectiveWithdrawableMicro = buckets
      ? effectiveSpendableMicro !== null
        ? Math.min(buckets.withdrawableEarnedMicro, effectiveSpendableMicro)
        : buckets.withdrawableEarnedMicro
      : 0;

    return {
      mode: policy.mode,
      minAmountCny: policy.minAmountCny,
      feeRatePct: policy.feeRatePct,
      fixedFeeCny: policy.fixedFeeCny,
      allowedMethods: [...policy.allowedMethods],
      requireKycNote: policy.requireKycNote,
      withdrawableEarnedCny: microCnyToCny(effectiveWithdrawableMicro),
      withdrawalLockedCny: buckets
        ? microCnyToCny(buckets.withdrawalLockedMicro)
        : 0,
      pendingEarningCny: roundMicroCny(merchant.pendingEarningCny),
      earnedCny: wallet ? roundMicroCny(wallet.earnedCny) : 0,
      walletSpendableCny:
        effectiveSpendableMicro !== null
          ? microCnyToCny(effectiveSpendableMicro)
          : null,
    };
  }

  private buildRiskSnapshot(
    merchantId: string,
    requestedAmountCny: number,
    now: number,
  ): WithdrawalRiskSnapshot {
    const merchant = this.identityRepo.getMerchantById(merchantId);
    const openComplaints = this.deps.db.raw
      .prepare(
        "SELECT COUNT(*) AS cnt FROM complaints WHERE merchant_id = ? AND status = 'open'",
      )
      .get(merchantId) as { cnt?: number } | undefined;
    const since30d = now - 30 * 24 * 60 * 60 * 1000;
    const recent30d = this.deps.db.raw
      .prepare(
        'SELECT COUNT(*) AS cnt FROM complaints WHERE merchant_id = ? AND created_at >= ?',
      )
      .get(merchantId, since30d) as { cnt?: number } | undefined;
    const holdAgg = this.deps.db.raw
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN funding_source = 'paid_card' THEN withdrawable_amount_cny ELSE 0 END), 0) AS card_cny,
           COALESCE(SUM(withdrawable_amount_cny), 0) AS total_cny
         FROM settlement_holds
         WHERE merchant_id = ? AND status = 'settled'`,
      )
      .get(merchantId) as { card_cny?: number; total_cny?: number } | undefined;
    const totalSettledWithdrawable = Number(holdAgg?.total_cny ?? 0);
    const cardRatioPct =
      totalSettledWithdrawable > 0
        ? Math.round(
            (Number(holdAgg?.card_cny ?? 0) / totalSettledWithdrawable) * 10000,
          ) / 100
        : 0;
    const paidCount = this.withdrawalRepo.countPaidByMerchant(merchantId);
    return {
      reputationScore: Number(merchant?.reputationScore ?? 100),
      openComplaintsCount: Number(openComplaints?.cnt ?? 0),
      recent30dComplaintsCount: Number(recent30d?.cnt ?? 0),
      cardFundingRatioPct: cardRatioPct,
      isFirstWithdrawal: paidCount === 0,
      requestedAmountCny,
    };
  }

  public createRequest(input: CreateWithdrawalInput): WithdrawalRequestRecord {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const policy = this.deps.db.getSystemSettings().payments.withdrawal;
    if (policy.mode === 'disabled') {
      throw new WithdrawalError(
        'withdrawal_disabled',
        '平台当前未开放提现（收益仅限站内积分消费）',
        403,
      );
    }

    const merchant = this.identityRepo.getMerchantById(input.merchantId);
    if (!merchant || merchant.id === PLATFORM_MERCHANT_ID) {
      throw new WithdrawalError('not_found', '商家不存在', 404);
    }
    if (merchant.ownerUserId !== input.userId) {
      throw new WithdrawalError('forbidden', '无权操作该商家提现', 403);
    }
    if (merchant.status !== 'active') {
      throw new WithdrawalError('merchant_suspended', '商家已停权，无法发起提现', 403);
    }
    if (merchant.settlementFrozen) {
      throw new WithdrawalError(
        'settlement_frozen',
        '商家结算已冻结，请联系运营处理完纠纷后再提现',
        403,
      );
    }
    if (!policy.allowedMethods.includes(input.payoutMethod)) {
      throw new WithdrawalError(
        'invalid_method',
        `暂不支持 ${input.payoutMethod} 收款方式`,
        400,
      );
    }
    const cleanAccount = input.payoutAccount.trim();
    if (!cleanAccount || cleanAccount.length > 200) {
      throw new WithdrawalError('invalid_account', '请填写有效的收款账号', 400);
    }
    const cleanKyc = (input.kycNote ?? '').trim().slice(0, 120);
    if (policy.requireKycNote && !cleanKyc) {
      throw new WithdrawalError(
        'kyc_required',
        '请填写收款人实名姓名或打款核验备注',
        400,
      );
    }

    const amountMicro = toMicroCnyInt(input.amountCny);
    const minMicro = toMicroCnyInt(policy.minAmountCny);
    if (amountMicro <= 0 || amountMicro < minMicro) {
      throw new WithdrawalError(
        'below_min_amount',
        `单笔提现金额不能低于 ¥${policy.minAmountCny}`,
        400,
      );
    }

    const feeMicro =
      Math.round((amountMicro * policy.feeRatePct) / 100) +
      toMicroCnyInt(policy.fixedFeeCny);
    const netPayoutMicro = amountMicro - feeMicro;
    if (netPayoutMicro <= 0) {
      throw new WithdrawalError(
        'invalid_amount',
        '扣除提现手续费后实际到账金额必须大于 0',
        400,
      );
    }

    const ownerUser = this.identityRepo.getUserById(merchant.ownerUserId);
    const walletId = ownerUser?.walletMemberId;
    if (!walletId) {
      throw new WithdrawalError('wallet_missing', '商家未绑定结算钱包', 400);
    }

    const fullAccountPayload = cleanKyc
      ? `${cleanAccount} | ${cleanKyc}`
      : cleanAccount;
    const payoutAccountEnc = encryptSecret(
      fullAccountPayload,
      this.deps.masterSecret,
    );
    const payoutAccountMasked = maskPayoutAccount(cleanAccount);
    const amountCny = microCnyToCny(amountMicro);

    let created!: WithdrawalRequestRecord;
    this.deps.db.withSavepoint('sp_withdrawal_request', () => {
      const row = this.deps.db.raw
        .prepare(
          `SELECT total_cost_limit_cny, earned_cny, used_cost_cny, locked_cny,
                  withdrawable_earned_cny, withdrawal_locked_cny
           FROM members WHERE id = ? LIMIT 1`,
        )
        .get(walletId) as
        | {
            total_cost_limit_cny: number | null;
            earned_cny: number;
            used_cost_cny: number;
            locked_cny: number;
            withdrawable_earned_cny: number;
            withdrawal_locked_cny: number;
          }
        | undefined;
      if (!row) {
        throw new WithdrawalError('wallet_missing', '结算钱包不存在', 400);
      }

      const withdrawableMicro = Math.max(
        0,
        toMicroCnyInt(Number(row.withdrawable_earned_cny ?? 0)),
      );
      const isBounded =
        row.total_cost_limit_cny !== null &&
        row.total_cost_limit_cny !== undefined &&
        row.total_cost_limit_cny >= 0;
      const mediaHoldMicro = getActiveWalletMediaHoldMicroCny(
        this.deps.db,
        walletId,
      );
      const spendableMicro = isBounded
        ? Math.max(
            0,
            toMicroCnyInt(Number(row.total_cost_limit_cny)) +
              toMicroCnyInt(Number(row.earned_cny ?? 0)) -
              toMicroCnyInt(Number(row.used_cost_cny ?? 0)) -
              toMicroCnyInt(Number(row.locked_cny ?? 0)) -
              toMicroCnyInt(Number(row.withdrawal_locked_cny ?? 0)) -
              mediaHoldMicro,
          )
        : Math.max(0, withdrawableMicro - mediaHoldMicro);
      const maxAllowedMicro = Math.min(withdrawableMicro, spendableMicro);

      if (amountMicro > maxAllowedMicro) {
        throw new WithdrawalError(
          'insufficient_withdrawable',
          `可提现余额不足（当前可提现 ¥${microCnyToCny(maxAllowedMicro).toFixed(2)}，赠金与待结算款不可提现）`,
          400,
        );
      }

      this.deps.db.raw
        .prepare(
          `UPDATE members
           SET withdrawable_earned_cny = ROUND(withdrawable_earned_cny - ?, 6),
               withdrawal_locked_cny = ROUND(withdrawal_locked_cny + ?, 6),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(amountCny, amountCny, now, walletId);

      const riskSnapshot = this.buildRiskSnapshot(merchant.id, amountCny, now);
      created = this.withdrawalRepo.create({
        merchantId: merchant.id,
        userId: input.userId,
        walletMemberId: walletId,
        amountMicroCny: amountMicro,
        feeMicroCny: feeMicro,
        netPayoutMicroCny: netPayoutMicro,
        payoutMethod: input.payoutMethod,
        payoutAccountEnc,
        payoutAccountMasked,
        riskSnapshot,
        now,
      });

      this.ledgerRepo.insertEntries(
        [
          {
            createdAt: now,
            requestId: created.id,
            accountType: 'wallet',
            accountId: walletId,
            kind: 'withdrawal_request',
            amountCny: -amountCny,
            merchantId: merchant.id,
            hop: 0,
            note: `商家提现申请冻结 ${created.id} (${input.payoutMethod})`,
          },
          {
            createdAt: now,
            requestId: created.id,
            accountType: 'merchant_withdrawal_pending',
            accountId: merchant.id,
            kind: 'withdrawal_request',
            amountCny,
            merchantId: merchant.id,
            hop: 0,
            note: `商家提现申请冻结 ${created.id} (${input.payoutMethod})`,
          },
        ],
        { inTransaction: true, now },
      );
    });

    this.invalidateCaches();
    return created;
  }

  public cancelRequest(params: {
    id: string;
    merchantId: string;
    userId: string;
    now?: number;
  }): WithdrawalRequestRecord {
    const now =
      typeof params.now === 'number' && Number.isFinite(params.now)
        ? Math.floor(params.now)
        : Date.now();
    const existing = this.withdrawalRepo.getById(params.id);
    if (!existing || existing.merchantId !== params.merchantId) {
      throw new WithdrawalError('not_found', '提现申请不存在', 404);
    }
    if (existing.userId !== params.userId) {
      throw new WithdrawalError('forbidden', '无权撤回该提现申请', 403);
    }

    const amountCny = microCnyToCny(existing.amountMicroCny);
    this.deps.db.withSavepoint('sp_withdrawal_cancel', () => {
      const ok = this.withdrawalRepo.updateStatusCas({
        id: existing.id,
        expectedStatuses: ['pending_review'],
        nextStatus: 'cancelled',
        reviewNote: '商家自助撤回',
        now,
      });
      if (!ok) {
        throw new WithdrawalError(
          'invalid_status',
          '当前状态已不可撤回（仅待审核状态支持撤回）',
          409,
        );
      }

      this.deps.db.raw
        .prepare(
          `UPDATE members
           SET withdrawable_earned_cny = ROUND(withdrawable_earned_cny + ?, 6),
               withdrawal_locked_cny = MAX(0, ROUND(withdrawal_locked_cny - ?, 6)),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(amountCny, amountCny, now, existing.walletMemberId);

      this.ledgerRepo.insertEntries(
        [
          {
            createdAt: now,
            requestId: existing.id,
            accountType: 'merchant_withdrawal_pending',
            accountId: existing.merchantId,
            kind: 'withdrawal_rejected',
            amountCny: -amountCny,
            merchantId: existing.merchantId,
            hop: 0,
            note: `商家撤回提现解冻 ${existing.id}`,
          },
          {
            createdAt: now,
            requestId: existing.id,
            accountType: 'wallet',
            accountId: existing.walletMemberId,
            kind: 'withdrawal_rejected',
            amountCny,
            merchantId: existing.merchantId,
            hop: 0,
            note: `商家撤回提现解冻 ${existing.id}`,
          },
        ],
        { inTransaction: true, now },
      );
    });

    this.invalidateCaches();
    return this.withdrawalRepo.getById(existing.id)!;
  }

  public approveRequest(params: {
    id: string;
    actorUserId: string | null;
    note?: string;
    now?: number;
  }): WithdrawalRequestRecord {
    const now =
      typeof params.now === 'number' && Number.isFinite(params.now)
        ? Math.floor(params.now)
        : Date.now();
    const existing = this.withdrawalRepo.getById(params.id);
    if (!existing) {
      throw new WithdrawalError('not_found', '提现申请不存在', 404);
    }
    const ok = this.withdrawalRepo.updateStatusCas({
      id: existing.id,
      expectedStatuses: ['pending_review'],
      nextStatus: 'approved_processing',
      reviewerUserId: params.actorUserId,
      reviewNote: (params.note ?? '').trim().slice(0, 300),
      reviewedAt: now,
      now,
    });
    if (!ok) {
      throw new WithdrawalError('invalid_status', '该提现单不是待审核状态', 409);
    }
    this.deps.db.recordSecurityAudit({
      actorUserId: params.actorUserId,
      action: 'withdrawal_approved',
      targetType: 'withdrawal',
      targetId: existing.id,
      details: {
        merchantId: existing.merchantId,
        amountMicroCny: existing.amountMicroCny,
      },
      now,
    });
    this.deps.db.flushGroupCommit({ rethrow: true });
    return this.withdrawalRepo.getById(existing.id)!;
  }

  public async markPaid(params: {
    id: string;
    actorUserId: string | null;
    externalPayoutRef: string;
    note?: string;
    now?: number;
  }): Promise<WithdrawalRequestRecord> {
    const now =
      typeof params.now === 'number' && Number.isFinite(params.now)
        ? Math.floor(params.now)
        : Date.now();
    const existing = this.withdrawalRepo.getById(params.id);
    if (!existing) {
      throw new WithdrawalError('not_found', '提现申请不存在', 404);
    }
    if (
      existing.status !== 'pending_review' &&
      existing.status !== 'approved_processing'
    ) {
      throw new WithdrawalError('invalid_status', '该提现单已终态，无法重复打款', 409);
    }

    const payoutAccountPlain = existing.payoutAccountEnc
      ? decryptSecret(existing.payoutAccountEnc, this.deps.masterSecret)
      : '';
    const execRes = await this.payoutProvider.executePayout({
      request: existing,
      payoutAccountPlain,
      actorUserId: params.actorUserId,
      externalPayoutRef: params.externalPayoutRef,
      note: params.note,
    });

    const amountCny = microCnyToCny(existing.amountMicroCny);
    const feeCny = microCnyToCny(existing.feeMicroCny);
    const netCny = microCnyToCny(existing.netPayoutMicroCny);

    this.deps.db.withSavepoint('sp_withdrawal_mark_paid', () => {
      const ok = this.withdrawalRepo.updateStatusCas({
        id: existing.id,
        expectedStatuses: ['pending_review', 'approved_processing'],
        nextStatus: 'paid',
        reviewerUserId: params.actorUserId,
        reviewNote: (params.note ?? '').trim().slice(0, 300),
        externalPayoutRef: execRes.externalPayoutRef.slice(0, 128),
        reviewedAt: existing.reviewedAt ?? now,
        paidAt: now,
        now,
      });
      if (!ok) {
        throw new WithdrawalError(
          'invalid_status',
          '该提现单状态已变更，请刷新重试',
          409,
        );
      }

      // Reduce both earned_cny and withdrawal_locked_cny by amountCny so wallet spendable stays unchanged!
      this.deps.db.raw
        .prepare(
          `UPDATE members
           SET earned_cny = ROUND(earned_cny - ?, 6),
               withdrawal_locked_cny = MAX(0, ROUND(withdrawal_locked_cny - ?, 6)),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(amountCny, amountCny, now, existing.walletMemberId);

      const entries: InsertLedgerEntryInput[] = [
        {
          createdAt: now,
          requestId: existing.id,
          accountType: 'merchant_withdrawal_pending',
          accountId: existing.merchantId,
          kind: 'withdrawal_paid',
          amountCny: -amountCny,
          merchantId: existing.merchantId,
          hop: 0,
          note: `商家提现打款核销 ${existing.id} (${execRes.externalPayoutRef})`,
        },
        {
          createdAt: now,
          requestId: existing.id,
          accountType: 'platform',
          accountId: 'platform',
          kind: 'withdrawal_paid',
          amountCny: netCny,
          merchantId: existing.merchantId,
          hop: 0,
          note: `商家提现实际出账 ${existing.id} (${execRes.externalPayoutRef})`,
        },
      ];
      if (feeCny > 0) {
        entries.push({
          createdAt: now,
          requestId: existing.id,
          accountType: 'platform',
          accountId: 'platform',
          kind: 'withdrawal_fee',
          amountCny: feeCny,
          merchantId: existing.merchantId,
          hop: 0,
          note: `商家提现手续费 ${existing.id}`,
        });
      }
      this.ledgerRepo.insertEntries(entries, { inTransaction: true, now });

      this.deps.db.recordSecurityAudit({
        actorUserId: params.actorUserId,
        action: 'withdrawal_paid',
        targetType: 'withdrawal',
        targetId: existing.id,
        details: {
          merchantId: existing.merchantId,
          amountMicroCny: existing.amountMicroCny,
          feeMicroCny: existing.feeMicroCny,
          netPayoutMicroCny: existing.netPayoutMicroCny,
          externalPayoutRef: execRes.externalPayoutRef,
        },
        now,
      });
    });

    this.invalidateCaches();
    return this.withdrawalRepo.getById(existing.id)!;
  }

  public rejectRequest(params: {
    id: string;
    actorUserId: string | null;
    reason: string;
    now?: number;
  }): WithdrawalRequestRecord {
    const now =
      typeof params.now === 'number' && Number.isFinite(params.now)
        ? Math.floor(params.now)
        : Date.now();
    const existing = this.withdrawalRepo.getById(params.id);
    if (!existing) {
      throw new WithdrawalError('not_found', '提现申请不存在', 404);
    }
    const cleanReason = params.reason.trim().slice(0, 300) || '审核未通过';
    const amountCny = microCnyToCny(existing.amountMicroCny);

    this.deps.db.withSavepoint('sp_withdrawal_reject', () => {
      const ok = this.withdrawalRepo.updateStatusCas({
        id: existing.id,
        expectedStatuses: ['pending_review', 'approved_processing'],
        nextStatus: 'rejected',
        reviewerUserId: params.actorUserId,
        reviewNote: cleanReason,
        reviewedAt: now,
        now,
      });
      if (!ok) {
        throw new WithdrawalError(
          'invalid_status',
          '该提现单已终态，无法驳回',
          409,
        );
      }

      this.deps.db.raw
        .prepare(
          `UPDATE members
           SET withdrawable_earned_cny = ROUND(withdrawable_earned_cny + ?, 6),
               withdrawal_locked_cny = MAX(0, ROUND(withdrawal_locked_cny - ?, 6)),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(amountCny, amountCny, now, existing.walletMemberId);

      this.ledgerRepo.insertEntries(
        [
          {
            createdAt: now,
            requestId: existing.id,
            accountType: 'merchant_withdrawal_pending',
            accountId: existing.merchantId,
            kind: 'withdrawal_rejected',
            amountCny: -amountCny,
            merchantId: existing.merchantId,
            hop: 0,
            note: `运营驳回提现解冻 ${existing.id}: ${cleanReason}`,
          },
          {
            createdAt: now,
            requestId: existing.id,
            accountType: 'wallet',
            accountId: existing.walletMemberId,
            kind: 'withdrawal_rejected',
            amountCny,
            merchantId: existing.merchantId,
            hop: 0,
            note: `运营驳回提现解冻 ${existing.id}: ${cleanReason}`,
          },
        ],
        { inTransaction: true, now },
      );

      this.deps.db.recordSecurityAudit({
        actorUserId: params.actorUserId,
        action: 'withdrawal_rejected',
        targetType: 'withdrawal',
        targetId: existing.id,
        details: {
          merchantId: existing.merchantId,
          amountMicroCny: existing.amountMicroCny,
          reason: cleanReason,
        },
        now,
      });
    });

    this.invalidateCaches();
    return this.withdrawalRepo.getById(existing.id)!;
  }

  public revealPayoutAccountForOperator(
    id: string,
    actorUserId: string | null,
  ): { id: string; payoutMethod: WithdrawalPayoutMethod; payoutAccountPlain: string } {
    const existing = this.withdrawalRepo.getById(id);
    if (!existing) {
      throw new WithdrawalError('not_found', '提现申请不存在', 404);
    }
    const plain = existing.payoutAccountEnc
      ? decryptSecret(existing.payoutAccountEnc, this.deps.masterSecret)
      : '';
    this.deps.db.recordSecurityAudit({
      actorUserId,
      action: 'withdrawal_account_revealed',
      targetType: 'withdrawal',
      targetId: existing.id,
      details: { merchantId: existing.merchantId },
    });
    this.deps.db.flushGroupCommit({ rethrow: true });
    return {
      id: existing.id,
      payoutMethod: existing.payoutMethod,
      payoutAccountPlain: plain,
    };
  }
}
