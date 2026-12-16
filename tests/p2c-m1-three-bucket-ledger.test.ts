import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { PaymentService } from '../server/core/payments/service.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { RedeemRepository } from '../server/db/redeem-repo.js';
import {
  FlashRepository,
  getWalletThreeBucketsMicro,
} from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const MASTER_SECRET = 'test-p2c-m1-three-bucket-master-secret-32chars!!';

const tmpDirs: string[] = [];

async function createTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2c-m1-'));
  tmpDirs.push(dir);
  const dbPath = path.join(dir, 'flash.db');
  const db = new FlashDatabase(dbPath);
  const repo = new FlashRepository(db, MASTER_SECRET);
  const identity = new IdentityRepository(db);
  const redeemRepo = new RedeemRepository(db);
  const settlement = new SettlementService(db, repo, identity);
  const paymentService = new PaymentService({
    db,
    repo,
    masterSecret: MASTER_SECRET,
  });

  // Create a third-party merchant with 5% commission and T+7 settlement
  const sellerWallet = repo.createMember({
    name: 'seller-wallet',
    totalCostLimitCny: 0,
  });
  const sellerUser = await identity.createUser({
    username: 'seller1',
    password: 'Password123!',
    role: 'user',
    walletMemberId: sellerWallet.id,
  });
  const merchant = identity.createMerchant({
    name: 'Merchant Alpha',
    ownerUserId: sellerUser.id,
    commissionRate: 0.05,
    settlementDelayDays: 7,
  });
  const merchantChannel = repo.createChannel({
    name: 'merchant-ch',
    providerPreset: 'custom',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-merchant-test',
    protocols: ['openai'],
    ownerMerchantId: merchant.id,
    models: ['gpt-4o'],
    enabled: true,
    visibility: 'private',
  });
  const platformChannel = repo.createChannel({
    name: 'platform-ch',
    providerPreset: 'custom',
    baseUrl: 'https://api.platform.example.com/v1',
    apiKey: 'sk-platform-test',
    protocols: ['openai'],
    ownerMerchantId: PLATFORM_MERCHANT_ID,
    models: ['gpt-4o'],
    enabled: true,
    visibility: 'public',
  });

  // Create a buyer with 0 initial balance
  const buyerWallet = repo.createMember({
    name: 'buyer-wallet',
    totalCostLimitCny: 0,
  });
  const buyerUser = await identity.createUser({
    username: 'buyer1',
    password: 'Password123!',
    role: 'user',
    walletMemberId: buyerWallet.id,
  });
  const buyerKey = repo.createApiKey({
    name: 'buyer-key',
    memberId: buyerWallet.id,
    ownerUserId: buyerUser.id,
  });

  return {
    db,
    repo,
    identity,
    redeemRepo,
    settlement,
    paymentService,
    sellerWallet,
    sellerUser,
    merchant,
    merchantChannel,
    platformChannel,
    buyerWallet,
    buyerUser,
    buyerKey,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('P2C M1: Three-Bucket Anti-Arbitrage Ledger & Schema Migration', () => {
  it('blocks promo-only redeem code self-buy from ever generating withdrawable merchant earnings', async () => {
    const env = await createTestEnv();
    const now = Date.now();

    // 1. Issue a default promo code worth ¥50 (fundingBucket defaults to 'promo')
    const created = env.redeemRepo.createCodes({
      kind: 'credits',
      creditCny: 50,
      count: 1,
      now,
    });
    expect(created[0].fundingBucket).toBe('promo');

    env.redeemRepo.redeemCreditsCode({
      code: created[0].code,
      userId: env.buyerUser.id,
      walletMemberId: env.buyerWallet.id,
      repo: env.repo,
      now,
    });

    const buyerAfterRedeem = env.repo.getMemberById(env.buyerWallet.id)!;
    const buckets = getWalletThreeBucketsMicro(buyerAfterRedeem);
    expect(buckets.totalSpendableMicro).toBe(50_000_000);
    expect(buckets.promoRemainingMicro).toBe(50_000_000);
    expect(buckets.paidSpendableMicro).toBe(0);

    // 2. Buyer spends ¥20 on third-party merchant channel
    env.repo.insertRequestLog({
      createdAt: now,
      apiKeyId: env.buyerKey.record.id,
      apiKeyName: env.buyerKey.record.name,
      apiKeyMemberId: env.buyerWallet.id,
      attempts: 1,
      channelId: env.merchantChannel.id,
      channelName: env.merchantChannel.name,
      requestModel: 'gpt-4o',
      upstreamModel: 'gpt-4o',
      clientProtocol: 'openai',
      upstreamProtocol: 'openai',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      durationMs: 100,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 20,
    });

    // 3. Fast-forward 8 days and settle due T+7 holds
    const settleRes = env.settlement.settleDueHolds(
      now + 8 * 24 * 60 * 60 * 1000,
    );
    expect(settleRes.settledHolds).toBe(1);
    expect(settleRes.totalSettledCny).toBeCloseTo(19, 6); // 20 * (1 - 0.05)

    // 4. Seller received ¥19 in-platform earnedCny, but ¥0 withdrawableEarnedCny!
    const sellerAfter = env.repo.getMemberById(env.sellerWallet.id)!;
    expect(sellerAfter.earnedCny).toBeCloseTo(19, 6);
    expect(sellerAfter.withdrawableEarnedCny).toBe(0);

    // 5. Global ledger reconciliation passes 100%
    const recon = runLedgerReconciliationCheck({ db: env.db, now });
    expect(recon.allOk).toBe(true);
    expect(recon.ledgerSumMicro).toBe(0);
    env.db.close();
  });

  it('caps withdrawable merchant earnings strictly to paid principal when buyer mixes top-up principal + 5% bonus', async () => {
    const env = await createTestEnv();
    const now = Date.now();

    // 1. Simulate ¥500 online top-up with 5% (¥25) bonus via PaymentService
    env.db.raw
      .prepare(
        `INSERT INTO payment_orders (
          id, user_id, wallet_member_id, provider, channel_method, order_kind, plan_code,
          external_txn_id, status, amount_micro_cny, bonus_micro_cny, currency,
          original_amount_minor, fx_rate_micro, paid_amount_micro_cny, raw_meta_json,
          created_at, paid_at, updated_at
        ) VALUES (?, ?, ?, 'epay', 'alipay', 'topup', 'topup_500', NULL, 'pending',
          500000000, 25000000, 'CNY', 50000, 1000000, 0, '{}', ?, NULL, ?)`,
      )
      .run('ord_mix_500', env.buyerUser.id, env.buyerWallet.id, now, now);

    env.paymentService.settleOrderPaid({
      orderId: 'ord_mix_500',
      provider: 'epay',
      externalTxnId: 'epay_txn_500',
      paidAmountMicroCny: 500_000_000,
      source: 'manual_reconcile',
      now,
    });

    const buyerAfterTopup = env.repo.getMemberById(env.buyerWallet.id)!;
    const bucketsBefore = getWalletThreeBucketsMicro(buyerAfterTopup);
    expect(bucketsBefore.totalSpendableMicro).toBe(525_000_000);
    expect(bucketsBefore.promoRemainingMicro).toBe(25_000_000);
    expect(bucketsBefore.paidSpendableMicro).toBe(500_000_000);

    // 2. Attacker spends ALL ¥525 on their own merchant channel (5% commission)
    env.repo.insertRequestLog({
      createdAt: now,
      apiKeyId: env.buyerKey.record.id,
      apiKeyName: env.buyerKey.record.name,
      apiKeyMemberId: env.buyerWallet.id,
      attempts: 1,
      channelId: env.merchantChannel.id,
      channelName: env.merchantChannel.name,
      requestModel: 'gpt-4o',
      upstreamModel: 'gpt-4o',
      clientProtocol: 'openai',
      upstreamProtocol: 'openai',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      durationMs: 120,
      inputTokens: 10000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 5000,
      costCny: 525,
    });

    // 3. Settle T+7 holds
    env.settlement.settleDueHolds(now + 8 * 24 * 60 * 60 * 1000);
    const sellerAfter = env.repo.getMemberById(env.sellerWallet.id)!;

    // Total in-platform earning = 525 * 0.95 = 498.75
    expect(sellerAfter.earnedCny).toBeCloseTo(498.75, 5);
    // Withdrawable earning MUST be <= 500 * 0.95 = 475 (ZERO bonus leakage!)
    expect(sellerAfter.withdrawableEarnedCny).toBeLessThanOrEqual(475);
    expect(sellerAfter.withdrawableEarnedCny).toBeCloseTo(475, 4);

    const recon = runLedgerReconciliationCheck({ db: env.db, now });
    expect(recon.allOk).toBe(true);
    env.db.close();
  });

  it('consumes Bucket 1 (promo) first on platform channels and allows paid gift cards (Bucket 2) to generate withdrawable earnings', async () => {
    const env = await createTestEnv();
    const now = Date.now();

    // 1. Redeem ¥10 promo code + ¥100 paid shop gift card
    const [promoCode] = env.redeemRepo.createCodes({
      kind: 'credits',
      fundingBucket: 'promo',
      creditCny: 10,
      count: 1,
      now,
    });
    const [paidCard] = env.redeemRepo.createCodes({
      kind: 'credits',
      fundingBucket: 'paid',
      creditCny: 100,
      count: 1,
      now,
    });
    expect(paidCard.fundingBucket).toBe('paid');

    env.redeemRepo.redeemCreditsCode({
      code: promoCode.code,
      userId: env.buyerUser.id,
      walletMemberId: env.buyerWallet.id,
      repo: env.repo,
      now,
    });
    env.redeemRepo.redeemCreditsCode({
      code: paidCard.code,
      userId: env.buyerUser.id,
      walletMemberId: env.buyerWallet.id,
      repo: env.repo,
      now,
    });

    // 2. Spend ¥6 on platform channel -> consumes Bucket 1 (promo) first!
    env.repo.insertRequestLog({
      createdAt: now,
      apiKeyId: env.buyerKey.record.id,
      apiKeyName: env.buyerKey.record.name,
      apiKeyMemberId: env.buyerWallet.id,
      attempts: 1,
      channelId: env.platformChannel.id,
      channelName: env.platformChannel.name,
      requestModel: 'gpt-4o',
      upstreamModel: 'gpt-4o',
      clientProtocol: 'openai',
      upstreamProtocol: 'openai',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      durationMs: 80,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 6,
    });

    const buyerMid = env.repo.getMemberById(env.buyerWallet.id)!;
    const midBuckets = getWalletThreeBucketsMicro(buyerMid);
    expect(midBuckets.promoRemainingMicro).toBe(4_000_000); // 10 - 6 = 4
    expect(midBuckets.paidSpendableMicro).toBe(100_000_000); // paid untouched!

    // 3. Spend ¥40 on third-party merchant -> 100% backed by paid bucket!
    env.repo.insertRequestLog({
      createdAt: now + 1000,
      apiKeyId: env.buyerKey.record.id,
      apiKeyName: env.buyerKey.record.name,
      apiKeyMemberId: env.buyerWallet.id,
      attempts: 1,
      channelId: env.merchantChannel.id,
      channelName: env.merchantChannel.name,
      requestModel: 'gpt-4o',
      upstreamModel: 'gpt-4o',
      clientProtocol: 'openai',
      upstreamProtocol: 'openai',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      durationMs: 90,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 40,
    });

    env.settlement.settleDueHolds(now + 8 * 24 * 60 * 60 * 1000);
    const sellerAfter = env.repo.getMemberById(env.sellerWallet.id)!;
    expect(sellerAfter.withdrawableEarnedCny).toBeCloseTo(38, 6); // 40 * 0.95

    const recon = runLedgerReconciliationCheck({ db: env.db, now });
    expect(recon.allOk).toBe(true);
    env.db.close();
  });
});
