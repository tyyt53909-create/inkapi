import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { migrateLegacyAssetsToCredits } from '../server/core/credits/migration.js';
import {
  cnyMicroToCreditsMicroWithTail,
  creditsMicroToCredits,
  creditsPerCnyToMicro,
  quoteSellingCreditsMicro,
} from '../server/core/credits/units.js';
import { wirePhase2aPaymentHooks } from '../server/core/payments/hooks-wiring.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { PaymentService } from '../server/core/payments/service.js';
import type { PaymentProvider } from '../server/core/payments/types.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { getCreditsRepository } from '../server/db/credits-repo.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { OAuthReferralRepository } from '../server/db/oauth-referral-repo.js';
import { RedeemRepository } from '../server/db/redeem-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { ScopedPromoRepository } from '../server/db/scoped-promo-repo.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { getSubscriptionRepository } from '../server/db/subscription-repo.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

function createMockEpayProvider(): PaymentProvider {
  return {
    id: 'epay',
    async createCheckout({ order }) {
      return {
        checkoutUrl: `https://pay.example.test/checkout/${order.id}`,
        providerSessionId: `sess_${order.id}`,
      };
    },
    verifyWebhook() {
      return { kind: 'ignored', provider: 'epay', eventType: 'noop' };
    },
    async queryOrder() {
      return { found: false, status: 'pending' };
    },
  };
}

async function setupM2Env() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v019-m2-'));
  tempDirs.push(dataDir);
  const dbPath = path.join(dataDir, 'flash.db');
  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'v019-m2-unified-credits-test-secret-0123456',
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(dbPath, { singleMerchant: true });
  openDbs.push(db);
  db.updateSystemSettings({
    payments: {
      ...db.getSystemSettings().payments,
      epay: {
        ...db.getSystemSettings().payments.epay,
        enabled: true,
        apiBaseUrl: 'https://pay.example.test',
        pid: '1001',
        methods: ['alipay', 'wechat'],
      },
    },
    verification: {
      ...db.getSystemSettings().verification,
      tokenAuditEnabled: false,
    },
  });

  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const redeem = new RedeemRepository(db);
  const runtime = new RuntimeState(db);
  const paymentService = new PaymentService({
    db,
    repo,
    masterSecret: config.secret,
    providers: { epay: createMockEpayProvider() },
  });
  wirePhase2aPaymentHooks({ db, repo, paymentService });

  const app = createApp({
    config,
    db,
    repo,
    identity,
    redeem,
    runtime,
    paymentService,
    startedAt: Date.now(),
  });

  return { db, repo, identity, redeem, runtime, paymentService, app, config };
}

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  return match ? match[0] : '';
}

async function startOkUpstream(modelName: string) {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl_m2_ok',
        object: 'chat.completion',
        model: modelName,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const url = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(url);
  return url;
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections();
    });
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.19 M2: Unified Credits, Plans & Entitlement Permissions', () => {
  it('separates recharge rate from existing balances, selling prices, delayed orders, refunds, redeem codes, and referral rewards', async () => {
    const env = await setupM2Env();
    const { db, repo, identity, redeem, paymentService } = env;
    const creditsRepo = getCreditsRepository(db);
    const oauthRepo = new OAuthReferralRepository(db);
    const t0 = Date.now();

    // 1. Referrer & buyer wallets (buyer starts with ¥100 = 10,000 credits at 100/CNY)
    const referrerWallet = repo.createMember({
      name: 'referrer_w',
      totalCostLimitCny: 0,
    });
    const referrerUser = await identity.createUser({
      username: 'm2_referrer',
      password: 'Password123!',
      role: 'user',
      walletMemberId: referrerWallet.id,
    });
    const buyerWallet = repo.createMember({
      name: 'buyer_w',
      totalCostLimitCny: 100,
    });
    const buyerUser = await identity.createUser({
      username: 'm2_buyer',
      password: 'Password123!',
      role: 'user',
      walletMemberId: buyerWallet.id,
    });
    const refDash = oauthRepo.getUserReferralDashboard(referrerUser.id);
    oauthRepo.bindReferrer({
      refereeUserId: buyerUser.id,
      referralCode: refDash.referralCode,
      now: t0,
    });

    expect(creditsRepo.getWalletAccount(buyerWallet.id)?.paidCredits).toBe(10_000);

    // 2. Create a pending ¥100 order AND a ¥10 redeem code BEFORE rate change (at 100 credits/CNY)
    const oldOrderCreated = await paymentService.createOrder({
      userId: buyerUser.id,
      walletMemberId: buyerWallet.id,
      provider: 'epay',
      channelMethod: 'alipay',
      orderKind: 'topup',
      planCode: 'topup_100',
      originBaseUrl: 'http://127.0.0.1:3000',
      now: t0,
    });
    expect(oldOrderCreated.order.rateVersion).toBe(1);
    expect(creditsMicroToCredits(oldOrderCreated.order.baseCreditsMicro)).toBe(
      10_000,
    );

    const [oldCode] = redeem.createCodes({
      kind: 'credits',
      fundingBucket: 'paid',
      creditCny: 10,
      note: 'pre-rate-change code',
      now: t0,
    });
    expect(oldCode!.credits).toBe(1_000);
    expect(oldCode!.rateVersion).toBe(1);

    // 3. Operator changes recharge rate from 100 -> 200 credits/CNY (sale rate stays 100!)
    const updatedSettings = db.updateSystemSettings({
      credits: { rechargeCreditsPerCny: 200 },
    });
    expect(updatedSettings.credits.rechargeCreditsPerCny).toBe(200);
    expect(updatedSettings.credits.saleCreditsPerCny).toBe(100);
    expect(updatedSettings.credits.rateVersion).toBeGreaterThan(1);

    // Existing balance of 10,000 credits MUST remain unchanged!
    expect(creditsRepo.getWalletAccount(buyerWallet.id)?.paidCredits).toBe(10_000);

    // 4. New ¥100 topup at 200 credits/CNY yields 20,000 credits (total becomes 30,000)
    const newOrderCreated = await paymentService.createOrder({
      userId: buyerUser.id,
      walletMemberId: buyerWallet.id,
      provider: 'epay',
      channelMethod: 'alipay',
      orderKind: 'topup',
      planCode: 'topup_100',
      originBaseUrl: 'http://127.0.0.1:3000',
      now: t0 + 1000,
    });
    expect(creditsMicroToCredits(newOrderCreated.order.baseCreditsMicro)).toBe(
      20_000,
    );
    const settleNew1 = paymentService.settleOrderPaid({
      orderId: newOrderCreated.order.id,
      provider: 'epay',
      externalTxnId: 'epay_new_1',
      paidAmountMicroCny: 100_000_000,
      source: 'webhook',
      now: t0 + 2000,
    });
    expect(settleNew1.settled).toBe(true);
    // Duplicate callback must be idempotent
    const settleNewDup = paymentService.settleOrderPaid({
      orderId: newOrderCreated.order.id,
      provider: 'epay',
      externalTxnId: 'epay_new_1',
      paidAmountMicroCny: 100_000_000,
      source: 'webhook',
      now: t0 + 2500,
    });
    expect(settleNewDup.settled).toBe(false);
    expect(settleNewDup.alreadyPaid).toBe(true);
    expect(creditsRepo.getWalletAccount(buyerWallet.id)?.paidCredits).toBe(30_000);

    // 5. Delayed callback on old order settles at LOCKED 10,000 credits (NOT 20,000)!
    paymentService.settleOrderPaid({
      orderId: oldOrderCreated.order.id,
      provider: 'epay',
      externalTxnId: 'epay_old_late',
      paidAmountMicroCny: 100_000_000,
      source: 'webhook',
      now: t0 + 3000,
    });
    expect(creditsRepo.getWalletAccount(buyerWallet.id)?.paidCredits).toBe(40_000);

    // Referral reward on old order locked 8% of 10,000 = 800 credits!
    const oldReward = oauthRepo.getRewardByOrderId(oldOrderCreated.order.id)!;
    expect(oldReward.rewardCredits).toBe(800);
    // Referral reward on new order locked 8% of 20,000 = 1,600 credits!
    const newReward = oauthRepo.getRewardByOrderId(newOrderCreated.order.id)!;
    expect(newReward.rewardCredits).toBe(1_600);

    // Settle referral rewards after T+7 -> referrer gets 800 + 1,600 = 2,400 promo credits
    oauthRepo.settleDueReferralRewards(repo, {
      now: t0 + 10 * 86_400_000,
    });
    expect(creditsRepo.getWalletAccount(referrerWallet.id)?.promoCredits).toBe(
      2_400,
    );

    // 6. Refund old order -> claws back LOCKED 10,000 credits (NOT 20,000) & reverses 800 referral credits!
    paymentService.reverseOrderRefundOrDispute({
      orderId: oldOrderCreated.order.id,
      provider: 'epay',
      externalRefundId: 'ref_old_1',
      kind: 'refund',
      refundMicroCny: 100_000_000,
      source: 'manual',
      now: t0 + 11 * 86_400_000,
    });
    expect(creditsRepo.getWalletAccount(buyerWallet.id)?.paidCredits).toBe(30_000);
    expect(creditsRepo.getWalletAccount(referrerWallet.id)?.promoCredits).toBe(
      1_600,
    );

    // 7. Redeem old code created at 100/CNY after rate changed to 200/CNY -> gets locked 1,000 credits!
    redeem.redeemCreditsCode({
      code: oldCode!.code,
      userId: buyerUser.id,
      walletMemberId: buyerWallet.id,
      repo,
      now: t0 + 12 * 86_400_000,
    });
    expect(creditsRepo.getWalletAccount(buyerWallet.id)?.paidCredits).toBe(31_000);

    // 8. Independent selling price change (100 -> 150 credits/CNY):
    // both old and new credits quote identically at 150 credits per ¥1 base cost
    db.updateSystemSettings({
      credits: { saleCreditsPerCny: 150 },
    });
    const quoteBefore = quoteSellingCreditsMicro(1, 100);
    const quoteAfter = quoteSellingCreditsMicro(
      1,
      db.getSystemSettings().credits.saleCreditsPerCny,
    );
    expect(quoteBefore.credits).toBe(100);
    expect(quoteAfter.credits).toBe(150);
    // Changing sale price did NOT alter buyer's permanent credit balance
    expect(creditsRepo.getWalletAccount(buyerWallet.id)?.paidCredits).toBe(31_000);

    // 9. Explicit rounding & tail attribution check (1 micro-CNY at 33.3333 credits/CNY)
    const conv = cnyMicroToCreditsMicroWithTail(
      333_333,
      creditsPerCnyToMicro(100.5),
      'half_up',
    );
    expect(conv.tailAccount).toBe('platform_rounding');
    expect(Number.isInteger(conv.creditsMicro)).toBe(true);
    expect(Number.isInteger(conv.tailDiffSubUnits)).toBe(true);

    // 10. Both credit ledger AND legacy cash ledger remain strictly zero-sum & reconciled!
    const creditCheck = creditsRepo.verifyCreditLedgerZeroSum();
    expect(creditCheck.ok).toBe(true);
    expect(creditCheck.sumCreditsMicro).toBe(0);
    const legacyCheck = runLedgerReconciliationCheck({ db });
    expect(legacyCheck.allOk).toBe(true);
  });

  it('migrates legacy assets incrementally, pauses missing-rate and conflict accounts, and is idempotent on rerun', async () => {
    const env = await setupM2Env();
    const { db, repo } = env;
    const creditsRepo = getCreditsRepository(db);

    const healthy = repo.createMember({ name: 'healthy_m', totalCostLimitCny: 50 });
    const conflict = repo.createMember({ name: 'conflict_m', totalCostLimitCny: 80 });
    const unlimited = repo.createMember({
      name: 'unlimited_m',
      totalCostLimitCny: null,
    });

    // Clear auto-initialized credit accounts to simulate pre-M2 legacy upgrade state
    db.raw.exec('DELETE FROM credit_ledger_entries; DELETE FROM wallet_credit_accounts;');
    // Corrupt conflict member's total_cost_limit_cny without matching ledger entry
    db.raw
      .prepare('UPDATE members SET total_cost_limit_cny = 95 WHERE id = ?')
      .run(conflict.id);
    const originalLedgerCount = (
      db.raw.prepare('SELECT COUNT(*) AS cnt FROM ledger_entries').get() as {
        cnt: number;
      }
    ).cnt;

    // Case A: Missing historical rate -> pauses bounded accounts without back-calculating
    const targetIds = [healthy.id, conflict.id, unlimited.id];
    const missingRateReport = migrateLegacyAssetsToCredits(db, {
      historicalCreditsPerCny: null,
      memberIds: targetIds,
    });
    expect(missingRateReport.migratedCount).toBe(0);
    expect(missingRateReport.pausedCount).toBe(2);
    expect(missingRateReport.unlimitedCount).toBe(1);
    expect(
      missingRateReport.discrepancies.every(
        (d) => d.reason === 'missing_historical_rate',
      ),
    ).toBe(true);
    expect(creditsRepo.getWalletAccount(healthy.id)?.migrationStatus).toBe(
      'paused_missing_rate',
    );
    expect(creditsRepo.getWalletAccount(healthy.id)?.paidCredits).toBe(0);

    // Case B: Provide historical rate 100/CNY -> healthy migrates cleanly, conflict pauses with diff!
    const report1 = migrateLegacyAssetsToCredits(db, {
      historicalCreditsPerCny: 100,
      memberIds: targetIds,
    });
    expect(report1.migratedCount).toBe(1);
    expect(report1.pausedCount).toBe(1);
    expect(report1.discrepancies).toHaveLength(1);
    expect(report1.discrepancies[0]!.memberId).toBe(conflict.id);
    expect(report1.discrepancies[0]!.reason).toBe('wallet_ledger_conflict');
    expect(report1.discrepancies[0]!.diffMicroCny).toBe(15_000_000);
    expect(creditsRepo.getWalletAccount(healthy.id)?.paidCredits).toBe(5_000);
    expect(creditsRepo.getWalletAccount(conflict.id)?.migrationStatus).toBe(
      'paused_conflict',
    );
    expect(creditsRepo.getWalletAccount(unlimited.id)?.migrationStatus).toBe(
      'unlimited',
    );

    // Case C: Re-running migration does NOT double-credit healthy account and preserves original ledger
    const report2 = migrateLegacyAssetsToCredits(db, {
      historicalCreditsPerCny: 100,
      memberIds: targetIds,
    });
    expect(report2.migratedCount).toBe(0);
    expect(report2.alreadyMigratedCount).toBe(2); // healthy + unlimited
    expect(creditsRepo.getWalletAccount(healthy.id)?.paidCredits).toBe(5_000);
    expect(creditsRepo.verifyCreditLedgerZeroSum().ok).toBe(true);

    const afterLedgerCount = (
      db.raw.prepare('SELECT COUNT(*) AS cnt FROM ledger_entries').get() as {
        cnt: number;
      }
    ).cnt;
    expect(afterLedgerCount).toBe(originalLedgerCount);
  });

  it('serves live DB plans consistently across pricing, cashier, and subscriptions while preserving sold-version entitlements', async () => {
    const env = await setupM2Env();
    const { db, repo, identity, app } = env;
    const subRepo = getSubscriptionRepository(db);
    const t0 = Date.now();

    // 1. Set Lite to v1: 12,000 credits (120_000_000 micro)
    const liteInitial = subRepo.getPlanByCode('plan_coding_lite')!;
    subRepo.upsertPlan({
      ...liteInitial,
      monthlyLimitMicroCny: 120_000_000,
      monthlyLimitCredits: 12_000,
    });

    // User A purchases Lite v1 (12,000 credits)
    const walletA = repo.createMember({ name: 'w_a', totalCostLimitCny: 10 });
    const userA = await identity.createUser({
      username: 'plan_user_a',
      password: 'Password123!',
      role: 'user',
      walletMemberId: walletA.id,
    });
    subRepo.activateUserSubscriptionFromOrder({
      userId: userA.id,
      walletMemberId: walletA.id,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_lite_v1_a',
      now: t0,
    });

    // 2. Operator updates Lite to v2: 9,000 credits (90_000_000 micro) & changes recharge rate to 200/CNY
    const liteV1 = subRepo.getPlanByCode('plan_coding_lite')!;
    const liteV2 = subRepo.upsertPlan({
      ...liteV1,
      monthlyLimitMicroCny: 90_000_000,
      monthlyLimitCredits: 9_000,
    });
    expect(liteV2.version).toBeGreaterThan(liteV1.version);
    db.updateSystemSettings({ credits: { rechargeCreditsPerCny: 200 } });

    // User B purchases Lite v2 (9,000 credits)
    const walletB = repo.createMember({ name: 'w_b', totalCostLimitCny: 10 });
    const userB = await identity.createUser({
      username: 'plan_user_b',
      password: 'Password123!',
      role: 'user',
      walletMemberId: walletB.id,
    });
    subRepo.activateUserSubscriptionFromOrder({
      userId: userB.id,
      walletMemberId: walletB.id,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_lite_v2_b',
      now: t0 + 1000,
    });

    // 3. User A STILL keeps 12,000 credits from purchased snapshot! User B gets 9,000 credits!
    const activeA = subRepo.getActiveSubscriptionForUser(userA.id, t0 + 2000)!;
    const activeB = subRepo.getActiveSubscriptionForUser(userB.id, t0 + 2000)!;
    expect(activeA.plan.monthlyLimitCredits).toBe(12_000);
    expect(activeB.plan.monthlyLimitCredits).toBe(9_000);

    // 4. Public pricing page, cashier config, and user subscriptions all consistently show 9,000 credits for Lite
    const publicResp = await app.request('/api/public/pricing');
    expect(publicResp.status).toBe(200);
    const publicData = (await publicResp.json()) as {
      currencyAndUnits: { rechargeCreditsPerCny: number; saleCreditsPerCny: number };
      paygTopup: { tiers: Array<{ id: string; totalCredits: number }> };
      codingMonthlyPlans: {
        plans: Array<{ id: string; quotas: { monthlyCapCredits: number; monthlyCapMicroCny: number } }>;
      };
    };
    expect(publicData.currencyAndUnits.rechargeCreditsPerCny).toBe(200);
    expect(publicData.currencyAndUnits.saleCreditsPerCny).toBe(100);
    expect(
      publicData.paygTopup.tiers.find((t) => t.id === 'topup_100')?.totalCredits,
    ).toBe(20_000);
    expect(
      publicData.codingMonthlyPlans.plans.find((p) => p.id === 'plan_coding_lite')
        ?.quotas.monthlyCapCredits,
    ).toBe(9_000);

    // Login as User A and check /api/payments/config, /api/me/subscriptions, /api/me
    const loginResp = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1' },
      body: JSON.stringify({ username: 'plan_user_a', password: 'Password123!' }),
    });
    const cookieA = extractSessionCookie(loginResp);

    const cashierResp = await app.request('http://127.0.0.1/api/payments/config', {
      headers: { cookie: cookieA },
    });
    expect(cashierResp.status).toBe(200);
    const cashierData = (await cashierResp.json()) as {
      tiers: Array<{ id: string; totalCredits: number }>;
      plans: Array<{ id: string; quotas: { monthlyCapCredits: number } }>;
    };
    expect(
      cashierData.tiers.find((t) => t.id === 'topup_100')?.totalCredits,
    ).toBe(20_000);
    expect(
      cashierData.plans.find((p) => p.id === 'plan_coding_lite')?.quotas
        .monthlyCapCredits,
    ).toBe(9_000);

    const meResp = await app.request('http://127.0.0.1/api/me', {
      headers: { cookie: cookieA },
    });
    expect(meResp.status).toBe(200);
    const meData = (await meResp.json()) as {
      entitlements: {
        permanentCredits: number;
        monthlyPlan: { monthlyLimitCredits: number; planVersion: number } | null;
        coupons: { activeCount: number };
      };
    };
    expect(meData.entitlements.permanentCredits).toBe(1_000); // ¥10 at old 100/CNY unchanged!
    expect(meData.entitlements.monthlyPlan?.monthlyLimitCredits).toBe(12_000);
  });

  it('enforces one unified permission engine across models, quota, playground, key-test, explicit pins, model aliases, and real inference (blocking wrong-model promos and general-promo auto-unlock)', async () => {
    const env = await setupM2Env();
    const { db, repo, identity, app } = env;
    const promoRepo = new ScopedPromoRepository(db);
    const t0 = Date.now();

    const okUrl = await startOkUpstream('qwen-35b-ultra');

    // Create 3 channels:
    // 1. High-tier Pro-only (allowPaygAccess: false): qwen-35b-ultra in ultra_fast_pool
    repo.createChannel({
      name: 'ultra-main',
      baseUrl: okUrl,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'qwen-35b-ultra',
      modelPatterns: ['qwen-35b-ultra'],
      channelGroup: 'ultra_fast_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
      allowedPlanCodes: ['plan_coding_pro'],
      allowPaygAccess: false,
    });
    // 2. High-tier Pro-only in SAME group: qwen-35b-other
    repo.createChannel({
      name: 'ultra-other',
      baseUrl: okUrl,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'qwen-35b-other',
      modelPatterns: ['qwen-35b-other'],
      channelGroup: 'ultra_fast_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
      allowedPlanCodes: ['plan_coding_pro'],
      allowPaygAccess: false,
    });
    // 3. High-tier Pro-only WITH allowPaygAccess: true (requires EXPLICIT real-paid auth!): claude-opus-pro
    repo.createChannel({
      name: 'pro-payg-ch',
      baseUrl: okUrl,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'claude-opus-pro',
      modelPatterns: ['claude-opus-pro'],
      channelGroup: 'pro_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
      enabled: true,
      visibility: 'public',
      allowedPlanCodes: ['plan_coding_pro'],
      allowPaygAccess: true,
    });

    // User 1: has ¥50 real paid balance + model-specific promo ONLY for qwen-35b-ultra
    const w1 = repo.createMember({ name: 'perm_w1', totalCostLimitCny: 50 });
    const u1 = await identity.createUser({
      username: 'perm_u1',
      password: 'Password123!',
      role: 'user',
      walletMemberId: w1.id,
    });
    const k1 = repo.createApiKey({
      name: 'perm_k1',
      memberId: w1.id,
      ownerUserId: u1.id,
      modelAliases: {
        'alias-ultra': 'qwen-35b-ultra',
        'alias-other': 'qwen-35b-other',
      },
    });
    promoRepo.createGrant({
      userId: u1.id,
      walletMemberId: w1.id,
      label: 'Only Ultra Trial',
      totalMicroCny: 5_000_000,
      allowedModels: ['qwen-35b-ultra'],
      allowedChannelGroups: ['ultra_fast_pool'],
      bypassPlanGate: true,
      expiresAt: t0 + 86_400_000,
      now: t0,
    });

    const authHeaders = { authorization: `Bearer ${k1.plaintextKey}` };

    // (a) /v1/models: contains qwen-35b-ultra, does NOT contain qwen-35b-other, does NOT auto-unlock claude-opus-pro!
    const modelsRes = await app.request('/v1/models', { headers: authHeaders });
    const modelsList = (
      (await modelsRes.json()) as { data: Array<{ id: string }> }
    ).data.map((m) => m.id);
    expect(modelsList).toContain('qwen-35b-ultra');
    expect(modelsList).not.toContain('qwen-35b-other');
    expect(modelsList).not.toContain('claude-opus-pro');

    // (b) /v1/quota exposedModels matches /v1/models
    const quotaRes = await app.request('/v1/quota', { headers: authHeaders });
    const quotaJson = (await quotaRes.json()) as {
      limits: { exposedModels: string[] };
    };
    expect(quotaJson.limits.exposedModels).toEqual(modelsList);

    // (c) /api/me & /api/me/models-catalog match AND distinguish trial_promo vs requires_paid_auth
    const loginRes = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1' },
      body: JSON.stringify({ username: 'perm_u1', password: 'Password123!' }),
    });
    const cookie1 = extractSessionCookie(loginRes);

    const meRes = await app.request('http://127.0.0.1/api/me', {
      headers: { cookie: cookie1 },
    });
    const meJson = (await meRes.json()) as { exposedModels: string[] };
    expect(meJson.exposedModels).toEqual(modelsList);

    const catalogRes = await app.request(
      'http://127.0.0.1/api/me/models-catalog',
      { headers: { cookie: cookie1 } },
    );
    const catalogJson = (await catalogRes.json()) as {
      models: Array<{ id: string; accessMode?: string }>;
      requiresPaidAuthModels?: Array<{ id: string; accessMode?: string }>;
    };
    expect(catalogJson.models.map((m) => m.id)).toEqual(['qwen-35b-ultra']);
    expect(catalogJson.models[0]?.accessMode).toBe('trial_promo');
    expect(catalogJson.requiresPaidAuthModels?.map((m) => m.id)).toEqual([
      'claude-opus-pro',
    ]);

    // (d) key-test preflight: allows alias-ultra, denies alias-other & explicit @ultra-other/qwen-35b-other & un-authorized claude-opus-pro
    const preflightCall = async (model: string, extraHeaders?: Record<string, string>) => {
      const r = await app.request(
        `http://127.0.0.1/api/me/keys/${k1.record.id}/test`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://127.0.0.1',
            cookie: cookie1,
            ...(extraHeaders ?? {}),
          },
          body: JSON.stringify({ mode: 'preflight', model }),
        },
      );
      return (await r.json()) as { ok: boolean; checks: { modelRouting: { ok: boolean; code: string } } };
    };
    expect((await preflightCall('alias-ultra')).ok).toBe(true);
    expect((await preflightCall('alias-other')).checks.modelRouting.ok).toBe(false);
    expect(
      (await preflightCall('@ultra-other/qwen-35b-other')).checks.modelRouting.ok,
    ).toBe(false);
    expect((await preflightCall('claude-opus-pro')).checks.modelRouting.ok).toBe(
      false,
    );
    expect(
      (await preflightCall('claude-opus-pro', { 'x-flash-allow-paid': '1' })).ok,
    ).toBe(true);

    // (e) Real inference:
    // - alias-ultra -> 200
    // - alias-other -> 403
    // - explicit @ultra-other/qwen-35b-other -> 403
    // - claude-opus-pro without explicit paid auth -> 403 paid_authorization_required
    // - claude-opus-pro WITH x-flash-allow-paid: 1 (user has real paid balance) -> 200
    const infer = (model: string, extraHeaders?: Record<string, string>) =>
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          ...authHeaders,
          'content-type': 'application/json',
          ...(extraHeaders ?? {}),
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 16,
        }),
      });

    expect((await infer('alias-ultra')).status).toBe(200);
    expect((await infer('alias-other')).status).toBe(403);
    expect((await infer('@ultra-other/qwen-35b-other')).status).toBe(403);

    const noAuthPayg = await infer('claude-opus-pro');
    expect(noAuthPayg.status).toBe(403);
    expect(await noAuthPayg.text()).toContain('paid_authorization_required');

    const withAuthPayg = await infer('claude-opus-pro', {
      'x-flash-allow-paid': '1',
    });
    expect(withAuthPayg.status).toBe(200);

    // (f) User 2 has ONLY general promo balance (0 real paid balance) -> CANNOT unlock claude-opus-pro even WITH x-flash-allow-paid: 1!
    const w2 = repo.createMember({ name: 'promo_only_w2', totalCostLimitCny: 0 });
    const u2 = await identity.createUser({
      username: 'perm_u2',
      password: 'Password123!',
      role: 'user',
      walletMemberId: w2.id,
    });
    const [promoCode] = env.redeem.createCodes({
      kind: 'credits',
      fundingBucket: 'promo',
      creditCny: 50,
      now: t0,
    });
    env.redeem.redeemCreditsCode({
      code: promoCode!.code,
      userId: u2.id,
      walletMemberId: w2.id,
      repo,
      now: t0,
    });
    const k2 = repo.createApiKey({
      name: 'perm_k2',
      memberId: w2.id,
      ownerUserId: u2.id,
    });
    const promoOnlyAttempt = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${k2.plaintextKey}`,
        'content-type': 'application/json',
        'x-flash-allow-paid': '1',
      },
      body: JSON.stringify({
        model: 'claude-opus-pro',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 16,
      }),
    });
    expect(promoOnlyAttempt.status).toBe(403);
  });
});
