import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { PaymentService } from '../server/core/payments/service.js';
import {
  WithdrawalError,
  WithdrawalService,
  evaluatePaymentFeeRisk,
} from '../server/core/payments/withdrawal-service.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const MASTER_SECRET = 'test-p2c-m3-withdrawals-master-secret-32chars!!';
const tmpDirs: string[] = [];

async function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2c-m3-'));
  tmpDirs.push(dir);
  const db = new FlashDatabase(path.join(dir, 'flash.db'));
  const repo = new FlashRepository(db, MASTER_SECRET);
  const identity = new IdentityRepository(db);
  const settlement = new SettlementService(db, repo, identity);
  const paymentService = new PaymentService({
    db,
    repo,
    masterSecret: MASTER_SECRET,
  });
  const withdrawalService = new WithdrawalService({
    db,
    repo,
    masterSecret: MASTER_SECRET,
    identityRepo: identity,
  });

  const sellerWallet = repo.createMember({
    name: 'seller-wallet',
    totalCostLimitCny: 0,
  });
  const sellerUser = await identity.createUser({
    username: 'seller_m3',
    password: 'Password123!',
    role: 'user',
    walletMemberId: sellerWallet.id,
  });
  const otherWallet = repo.createMember({
    name: 'other-wallet',
    totalCostLimitCny: 0,
  });
  const otherUser = await identity.createUser({
    username: 'attacker_m3',
    password: 'Password123!',
    role: 'user',
    walletMemberId: otherWallet.id,
  });
  const merchant = identity.createMerchant({
    name: 'Merchant Beta',
    ownerUserId: sellerUser.id,
    commissionRate: 0.05,
    settlementDelayDays: 7,
  });
  const merchantChannel = repo.createChannel({
    name: 'm-ch',
    providerPreset: 'custom',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    protocols: ['openai'],
    ownerMerchantId: merchant.id,
    models: ['gpt-4o'],
    enabled: true,
    visibility: 'private',
  });

  const buyerWallet = repo.createMember({
    name: 'buyer-wallet',
    totalCostLimitCny: 0,
  });
  const buyerUser = await identity.createUser({
    username: 'buyer_m3',
    password: 'Password123!',
    role: 'user',
    walletMemberId: buyerWallet.id,
  });
  const buyerKey = repo.createApiKey({
    name: 'buyer-key',
    memberId: buyerWallet.id,
    ownerUserId: buyerUser.id,
  });

  // Seed ¥200 paid funds -> spend ¥200 on merchant -> T+7 settles ¥190 withdrawable
  const now = Date.now();
  db.raw
    .prepare(
      `INSERT INTO payment_orders (
        id, user_id, wallet_member_id, provider, channel_method, order_kind, plan_code,
        external_txn_id, status, amount_micro_cny, bonus_micro_cny, currency,
        original_amount_minor, fx_rate_micro, paid_amount_micro_cny, raw_meta_json,
        created_at, paid_at, updated_at
      ) VALUES ('ord_m3_200', ?, ?, 'epay', 'alipay', 'topup', 'topup_100', NULL, 'pending',
        200000000, 0, 'CNY', 20000, 1000000, 0, '{}', ?, NULL, ?)`,
    )
    .run(buyerUser.id, buyerWallet.id, now, now);

  paymentService.settleOrderPaid({
    orderId: 'ord_m3_200',
    provider: 'epay',
    externalTxnId: 'txn_m3_200',
    paidAmountMicroCny: 200_000_000,
    source: 'manual_reconcile',
    now,
  });

  repo.insertRequestLog({
    createdAt: now,
    apiKeyId: buyerKey.record.id,
    apiKeyName: buyerKey.record.name,
    apiKeyMemberId: buyerWallet.id,
    channelId: merchantChannel.id,
    channelName: merchantChannel.name,
    requestModel: 'gpt-4o',
    upstreamModel: 'gpt-4o',
    clientProtocol: 'openai',
    upstreamProtocol: 'openai',
    stream: false,
    statusCode: 200,
    outcome: 'success',
    attempts: 1,
    durationMs: 100,
    inputTokens: 1000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 500,
    costCny: 200,
  });

  settlement.settleDueHolds(now + 8 * 24 * 60 * 60 * 1000);

  return {
    db,
    repo,
    identity,
    withdrawalService,
    sellerWallet,
    sellerUser,
    otherUser,
    merchant,
    now,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('P2C M3: Merchant Withdrawals, Zero-Sum Ledger & Rate Inversion Risk Checker', () => {
  it('blocks withdrawals by default, enforces full manual_review lifecycle (request -> approve -> markPaid) with zero-sum parity & blocks over-withdraw', async () => {
    const env = await createEnv();

    // 1. Default mode is disabled
    expect(() =>
      env.withdrawalService.createRequest({
        merchantId: env.merchant.id,
        userId: env.sellerUser.id,
        amountCny: 100,
        payoutMethod: 'alipay',
        payoutAccount: 'seller@example.com',
        kycNote: '张三',
      }),
    ).toThrow(WithdrawalError);

    // 2. Enable manual_review mode
    const cur = env.db.getSystemSettings().payments;
    env.db.updateSystemSettings({
      payments: {
        ...cur,
        withdrawal: {
          ...cur.withdrawal,
          mode: 'manual_review',
          minAmountCny: 50,
          feeRatePct: 1.0,
          fixedFeeCny: 0,
        },
      },
    });

    const summaryBefore = env.withdrawalService.getMerchantSummary(
      env.merchant.id,
    );
    expect(summaryBefore.withdrawableEarnedCny).toBeCloseTo(190, 5);

    // 3. Request ¥120 withdrawal (fee 1% = ¥1.20, net = ¥118.80)
    const req = env.withdrawalService.createRequest({
      merchantId: env.merchant.id,
      userId: env.sellerUser.id,
      amountCny: 120,
      payoutMethod: 'alipay',
      payoutAccount: 'seller@example.com',
      kycNote: '张三',
    });
    expect(req.status).toBe('pending_review');
    expect(req.amountMicroCny).toBe(120_000_000);
    expect(req.feeMicroCny).toBe(1_200_000);
    expect(req.netPayoutMicroCny).toBe(118_800_000);
    expect(req.payoutAccountMasked).toBe('se***@example.com');
    expect(req.riskSnapshot.isFirstWithdrawal).toBe(true);

    // 4. Over-withdraw (remaining withdrawable is ¥70, asking for ¥80) MUST fail
    expect(() =>
      env.withdrawalService.createRequest({
        merchantId: env.merchant.id,
        userId: env.sellerUser.id,
        amountCny: 80,
        payoutMethod: 'alipay',
        payoutAccount: 'seller@example.com',
        kycNote: '张三',
      }),
    ).toThrow(/可提现余额不足/);

    // 5. Cross-merchant ownership attack MUST fail
    expect(() =>
      env.withdrawalService.createRequest({
        merchantId: env.merchant.id,
        userId: env.otherUser.id,
        amountCny: 50,
        payoutMethod: 'alipay',
        payoutAccount: 'evil@example.com',
        kycNote: '李四',
      }),
    ).toThrow(/无权操作/);

    // 6. Reconciliation while frozen in withdrawal_locked_cny MUST pass!
    const reconLocked = runLedgerReconciliationCheck({ db: env.db });
    expect(reconLocked.allOk).toBe(true);
    expect(reconLocked.ledgerSumMicro).toBe(0);

    // 7. Operator reveals account (audit logged), approves, then marks paid
    const revealed = env.withdrawalService.revealPayoutAccountForOperator(
      req.id,
      null,
    );
    expect(revealed.payoutAccountPlain).toBe('seller@example.com | 张三');

    const approved = env.withdrawalService.approveRequest({
      id: req.id,
      actorUserId: null,
      note: '风控核验通过',
    });
    expect(approved.status).toBe('approved_processing');

    const paid = await env.withdrawalService.markPaid({
      id: req.id,
      actorUserId: null,
      externalPayoutRef: 'ALI202612110001',
      note: '支付宝已转账',
    });
    expect(paid.status).toBe('paid');
    expect(paid.externalPayoutRef).toBe('ALI202612110001');

    const sellerFinal = env.repo.getMemberById(env.sellerWallet.id)!;
    expect(sellerFinal.withdrawableEarnedCny).toBeCloseTo(70, 5);
    expect(sellerFinal.withdrawalLockedCny).toBe(0);
    expect(sellerFinal.earnedCny).toBeCloseTo(70, 5);

    const reconFinal = runLedgerReconciliationCheck({ db: env.db });
    expect(reconFinal.allOk).toBe(true);
    expect(reconFinal.ledgerSumMicro).toBe(0);
    env.db.close();
  });

  it('restores withdrawable balance atomically on merchant cancel & operator reject with zero-sum parity', async () => {
    const env = await createEnv();
    const cur = env.db.getSystemSettings().payments;
    env.db.updateSystemSettings({
      payments: {
        ...cur,
        withdrawal: { ...cur.withdrawal, mode: 'manual_review', minAmountCny: 50 },
      },
    });

    // 1. Merchant creates & cancels ¥50
    const req1 = env.withdrawalService.createRequest({
      merchantId: env.merchant.id,
      userId: env.sellerUser.id,
      amountCny: 50,
      payoutMethod: 'bank',
      payoutAccount: '6222021234567890',
      kycNote: '张三 工商银行',
    });
    const cancelled = env.withdrawalService.cancelRequest({
      id: req1.id,
      merchantId: env.merchant.id,
      userId: env.sellerUser.id,
    });
    expect(cancelled.status).toBe('cancelled');
    expect(
      env.repo.getMemberById(env.sellerWallet.id)!.withdrawableEarnedCny,
    ).toBeCloseTo(190, 5);

    // 2. Merchant creates & operator rejects ¥60
    const req2 = env.withdrawalService.createRequest({
      merchantId: env.merchant.id,
      userId: env.sellerUser.id,
      amountCny: 60,
      payoutMethod: 'bank',
      payoutAccount: '6222021234567890',
      kycNote: '张三 工商银行',
    });
    const rejected = env.withdrawalService.rejectRequest({
      id: req2.id,
      actorUserId: null,
      reason: '银行卡实名不一致',
    });
    expect(rejected.status).toBe('rejected');
    expect(
      env.repo.getMemberById(env.sellerWallet.id)!.withdrawableEarnedCny,
    ).toBeCloseTo(190, 5);

    const recon = runLedgerReconciliationCheck({ db: env.db });
    expect(recon.allOk).toBe(true);
    expect(recon.ledgerSumMicro).toBe(0);
    env.db.close();
  });

  it('evaluatePaymentFeeRisk flags danger on rate inversion and safe when outbound fees exceed inbound fees', async () => {
    const env = await createEnv();

    // 1. Disabled withdrawals -> safe
    const r0 = evaluatePaymentFeeRisk(env.db);
    expect(r0.level).toBe('safe');

    // 2. Enable Stripe (3.4%) + manual_review with 1% withdrawal fee, lower default commission to 2% -> total 3.0% <= 3.4% -> DANGER!
    const cur = env.db.getSystemSettings().payments;
    env.db.updateSystemSettings({
      platformCommissionRate: 0.02,
      payments: {
        ...cur,
        stripe: { ...cur.stripe, enabled: true, feeRatePct: 3.4 },
        withdrawal: {
          ...cur.withdrawal,
          mode: 'manual_review',
          feeRatePct: 1.0,
        },
      },
    });
    const rDanger = evaluatePaymentFeeRisk(env.db);
    expect(rDanger.level).toBe('danger');
    expect(rDanger.netMarginPct).toBeLessThanOrEqual(0);

    // 3. Raise commission to 5% (total 6.0% > 3.4%, net margin +2.6%) -> SAFE!
    env.db.updateSystemSettings({
      platformCommissionRate: 0.05,
    });
    const rSafe = evaluatePaymentFeeRisk(env.db);
    expect(rSafe.level).toBe('safe');
    expect(rSafe.netMarginPct).toBeCloseTo(2.6, 2);
    env.db.close();
  });
});
