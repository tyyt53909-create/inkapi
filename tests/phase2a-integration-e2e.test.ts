import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { AlertNotifier } from '../server/core/notifier.js';
import { signEpayParams } from '../server/core/payments/epay.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { PaymentService } from '../server/core/payments/service.js';
import { buildStripeSignatureHeader } from '../server/core/payments/stripe.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { encryptSecret } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { OAuthReferralRepository } from '../server/db/oauth-referral-repo.js';
import { RedeemRepository } from '../server/db/redeem-repo.js';
import {
  FlashRepository,
  getWalletSpendableMicro,
  toMicroCnyInt,
} from '../server/db/repositories.js';
import { FlashDatabase, LATEST_SCHEMA_VERSION } from '../server/db/sqlite.js';
import { LATEST_LEGACY_SCHEMA_VERSION } from '../server/db/sqlite/migrations.js';
import { getSubscriptionRepository } from '../server/db/subscription-repo.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(prefix = 'flash-p2a-e2e-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  return match ? match[0] : '';
}

function sumLedgerMicro(db: FlashDatabase): number {
  const rows = db.raw
    .prepare('SELECT amount_cny FROM ledger_entries')
    .all() as Array<{ amount_cny: number }>;
  let sum = 0;
  for (const row of rows) {
    sum += toMicroCnyInt(Number(row.amount_cny ?? 0));
  }
  return sum;
}

async function startMockStripeServer(): Promise<{ baseUrl: string }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'cs_test_p2a_e2e_001',
        url: 'https://checkout.stripe.test/c/pay/cs_test_p2a_e2e_001',
        payment_status: 'unpaid',
      }),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock stripe server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl };
}

describe('Phase 2A End-to-End Integration: Migrations 0013-0017 & Cross-Line Commercial Closed Loop', () => {
  it('1. cold start + legacy v12 snapshot upgrade to 0013-0017 + idempotent reopen', () => {
    const dir = createTempDir('flash-p2a-mig-');
    const coldPath = path.join(dir, 'cold.sqlite');

    const cold1 = new FlashDatabase(coldPath);
    const applied1 = cold1.listAppliedMigrations();
    expect(cold1.getSchemaVersion()).toBe(16);
    expect(LATEST_SCHEMA_VERSION).toBe(16);
    expect(LATEST_LEGACY_SCHEMA_VERSION).toBe(16);
    expect(applied1.map((m) => m.id)).toEqual([
      '0001_v080_foundation',
      '0002_v090_user_workspace',
      '0003_v011_verification_and_reputation',
      '0004_v010_resource_center_and_shield',
      '0005_v012_merchant_portal',
      '0006_v0121_governance_remediation',
      '0007_v014_keypool_and_ip_allowlist',
      '0008_v015_model_aliases_and_user_alerts',
      '0009_v016_hourly_stats_and_custom_probes',
      '0010_email_verification',
      '0011_v018_security_and_budget',
      '0012_m2a_rate_limits',
      '0013_p2a_payments_and_high_entropy_codes',
      '0014_p2a_subscription_plans_and_buckets',
      '0015_p2a_oauth_and_referral_rewards',
      '0016_p2a_coding_agent_params',
      '0017_p2a_audit_r1_oauth_nonce_and_indexes',
      '0018_p2b_organizations_and_byok',
      '0019_p2b_audit_r1_hourly_stats_byok_trigger',
      '0020_p2c_payments_three_bucket_withdrawals',
      '0021_p2d_self_hosted_slots_tier_gate_and_scoped_promo',
      '0022_v019_m2_unified_credits_plans_permissions',
      '0023_v019_m3_channel_cost_shadow',
      '0024_v019_m4_settlement_failover',
      '0025_v019_m5_quota_estimator',
      '0026_v019_m6_calibration',
      '0027_magpie_subscription_plugins',
      '0027_media_m2_tasks_assets',
      '0027_support_chat',
      '0028_catalog_plans_packs_and_org_roles',
      '0028_media_m3_holds_settlement',
      '0029_media_m4_channel_retiring_keys',
    ]);
    cold1.close();

    // Idempotent reopen: timestamps must stay identical
    const cold2 = new FlashDatabase(coldPath);
    openDbs.push(cold2);
    expect(cold2.listAppliedMigrations()).toEqual(applied1);
    expect(cold2.getSchemaVersion()).toBe(16);

    // Simulate legacy v12 snapshot (prior to Phase 2A)
    const v12Path = path.join(dir, 'legacy-v12.sqlite');
    const seed = new FlashDatabase(v12Path);
    seed.close();

    const raw = new DatabaseSync(v12Path);
    raw.exec(`
      DELETE FROM schema_migrations WHERE id IN (
        '0013_p2a_payments_and_high_entropy_codes',
        '0014_p2a_subscription_plans_and_buckets',
        '0015_p2a_oauth_and_referral_rewards',
        '0016_p2a_coding_agent_params',
        '0017_p2a_audit_r1_oauth_nonce_and_indexes',
        '0018_p2b_organizations_and_byok',
        '0019_p2b_audit_r1_hourly_stats_byok_trigger'
      );
      DROP INDEX IF EXISTS idx_request_logs_bpe_created;
      DROP INDEX IF EXISTS idx_payment_orders_user_status;
      DROP TABLE IF EXISTS payment_orders;
      DROP TABLE IF EXISTS payment_refunds;
      DROP TABLE IF EXISTS reconciliation_runs;
      DROP TABLE IF EXISTS subscription_plans;
      DROP TABLE IF EXISTS user_subscriptions;
      DROP TABLE IF EXISTS subscription_usage_buckets;
      DROP TABLE IF EXISTS user_oauth_identities;
      DROP TABLE IF EXISTS oauth_auth_states;
      DROP TABLE IF EXISTS oauth_welcome_grants;
      DROP TABLE IF EXISTS user_referrals;
      DROP TABLE IF EXISTS referral_rewards;
      PRAGMA user_version = 12;
    `);
    raw.close();

    const upgraded = new FlashDatabase(v12Path);
    openDbs.push(upgraded);
    expect(upgraded.getSchemaVersion()).toBe(16);
    const ids = upgraded.listAppliedMigrations().map((m) => m.id);
    expect(ids).toEqual(applied1.map((m) => m.id));

    const tables = new Set(
      (
        upgraded.raw
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );
    for (const required of [
      'payment_orders',
      'payment_refunds',
      'reconciliation_runs',
      'subscription_plans',
      'user_subscriptions',
      'subscription_usage_buckets',
      'user_oauth_identities',
      'oauth_auth_states',
      'oauth_welcome_grants',
      'user_referrals',
      'referral_rewards',
    ]) {
      expect(tables.has(required)).toBe(true);
    }

    const channelCols = new Set(
      (
        upgraded.raw.prepare('PRAGMA table_info(channels)').all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    expect(channelCols.has('remove_params_json')).toBe(true);
    expect(channelCols.has('prompt_cache_inject_mode')).toBe(true);
  });

  it('2. full Stripe plan commercial closed loop: invite -> pay plan -> activate + 8% referral hold (no wallet double-grant, zero merchant pollution) -> refund webhook -> cancel plan + reverse referral + zero-sum + sentinel green', async () => {
    const dataDir = createTempDir('flash-p2a-stripe-loop-');
    const dbPath = path.join(dataDir, 'flash.db');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      DB_PATH: dbPath,
      FLASH_SECRET: 'p2a-e2e-master-secret-0123456789abcdef',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const redeem = new RedeemRepository(db);
    const runtime = new RuntimeState(db);
    const notifier = new AlertNotifier(db);
    const oauthRepo = new OAuthReferralRepository(db);
    const subRepo = getSubscriptionRepository(db);
    const paymentService = new PaymentService({
      db,
      repo,
      masterSecret: config.secret,
    });

    const mockStripe = await startMockStripeServer();
    const webhookSecret = 'whsec_p2a_e2e_stripe_test_secret_12345';
    db.updateSystemSettings({
      payments: {
        stripe: {
          enabled: true,
          apiBaseUrl: mockStripe.baseUrl,
          publishableKey: 'pk_test_p2a_e2e',
          secretKeyEnc: encryptSecret('sk_test_p2a_e2e', config.secret),
          webhookSecretEnc: encryptSecret(webhookSecret, config.secret),
          defaultCurrency: 'USD',
          fxRateMicro: 7_250_000,
          successUrl: '',
          cancelUrl: '',
        },
      },
    });

    const app = createApp({
      config,
      db,
      repo,
      identity,
      redeem,
      runtime,
      notifier,
      paymentService,
      startedAt: Date.now(),
    });

    // Referrer A and Referee B (each with a bounded ¥0 wallet)
    const walletA = repo.createMember({
      name: 'Referrer A Wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const userA = await identity.createUser({
      username: 'referrer_a',
      password: 'PasswordA123!',
      role: 'user',
      walletMemberId: walletA.id,
    });

    const walletB = repo.createMember({
      name: 'Referee B Wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const userB = await identity.createUser({
      username: 'referee_b',
      password: 'PasswordB123!',
      role: 'user',
      walletMemberId: walletB.id,
    });

    // A invites B
    const refRecA = oauthRepo.getOrCreateUserReferral(userA.id);
    const bindRes = oauthRepo.bindReferrer({
      refereeUserId: userB.id,
      referralCode: refRecA.referralCode,
    });
    expect(bindRes.referrerUserId).toBe(userA.id);

    const merchantsBefore = (
      db.raw.prepare('SELECT COUNT(*) AS cnt FROM merchants').get() as {
        cnt: number;
      }
    ).cnt;
    const walletBSpendableBefore = getWalletSpendableMicro(
      repo.getMemberById(walletB.id)!,
    );
    expect(walletBSpendableBefore).toBe(0);

    // Log in as B and create a Coding Pro monthly plan order via Stripe
    const loginB = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'referee_b',
        password: 'PasswordB123!',
      }),
    });
    expect(loginB.status).toBe(200);
    const cookieB = extractSessionCookie(loginB);

    const createOrderResp = await app.request(
      'http://127.0.0.1/api/payments/orders',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: cookieB,
        },
        body: JSON.stringify({
          provider: 'stripe',
          channelMethod: 'card',
          orderKind: 'plan',
          planCode: 'plan_coding_pro',
        }),
      },
    );
    expect(createOrderResp.status).toBe(201);
    const createdJson = (await createOrderResp.json()) as {
      order: {
        id: string;
        orderKind: string;
        planCode: string;
        amountMicroCny: number;
        currency: string;
        originalAmountMinor: number;
      };
    };
    const order = createdJson.order;
    expect(order.orderKind).toBe('plan');
    expect(order.planCode).toBe('plan_coding_pro');
    expect(order.amountMicroCny).toBe(149_000_000);

    // Send real signed Stripe checkout.session.completed webhook
    const nowSec = Math.floor(Date.now() / 1000);
    const paidPayload = JSON.stringify({
      id: 'evt_p2a_e2e_paid_001',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_p2a_e2e_001',
          payment_status: 'paid',
          payment_intent: 'pi_p2a_e2e_plan_001',
          client_reference_id: order.id,
          metadata: { orderId: order.id },
          currency: order.currency.toLowerCase(),
          amount_total: order.originalAmountMinor,
        },
      },
    });
    const paidSig = buildStripeSignatureHeader(
      paidPayload,
      webhookSecret,
      nowSec,
    );
    const paidWebhookResp = await app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': paidSig,
        },
        body: paidPayload,
      },
    );
    expect(paidWebhookResp.status).toBe(200);

    // Assert 1: Monthly plan activated atomically for user B
    const activeSub = subRepo.getActiveSubscriptionForUser(userB.id);
    expect(activeSub).not.toBeNull();
    expect(activeSub!.subscription.planCode).toBe('plan_coding_pro');
    expect(activeSub!.subscription.status).toBe('active');
    expect(activeSub!.subscription.sourceOrderId).toBe(order.id);

    // Assert 2: User B's permanent wallet did NOT double-credit ¥149
    const walletBSpendableAfterPay = getWalletSpendableMicro(
      repo.getMemberById(walletB.id)!,
    );
    expect(walletBSpendableAfterPay).toBe(0);

    // Assert 3: Referrer A receives isolated 8% frozen referral reward (¥149 * 8% = ¥11.92 = 11,920,000 micro-CNY)
    const rewardAfterPay = oauthRepo.getRewardByOrderId(order.id);
    expect(rewardAfterPay).toBeDefined();
    expect(rewardAfterPay!.referrerUserId).toBe(userA.id);
    expect(rewardAfterPay!.refereeUserId).toBe(userB.id);
    expect(rewardAfterPay!.provider).toBe('stripe');
    expect(rewardAfterPay!.paidMicroCny).toBe(149_000_000);
    expect(rewardAfterPay!.rewardRateBps).toBe(800);
    expect(rewardAfterPay!.rewardMicroCny).toBe(11_920_000);
    expect(rewardAfterPay!.status).toBe('pending_hold');
    expect(rewardAfterPay!.withdrawable).toBe(false);

    // Assert 4: Merchants table has zero pollution
    const merchantsAfterPay = (
      db.raw.prepare('SELECT COUNT(*) AS cnt FROM merchants').get() as {
        cnt: number;
      }
    ).cnt;
    expect(merchantsAfterPay).toBe(merchantsBefore);

    // Assert 5: Double-entry zero-sum === 0 & reconciliation sentinel 3 invariants all green
    expect(sumLedgerMicro(db)).toBe(0);
    const reconAfterPay = runLedgerReconciliationCheck({
      db,
      trigger: 'manual',
    });
    expect(reconAfterPay.allOk).toBe(true);
    expect(reconAfterPay.ledgerSumMicro).toBe(0);
    expect(reconAfterPay.walletMismatches).toHaveLength(0);
    expect(reconAfterPay.paymentLedgerDiffMicro).toBe(0);

    // Now send real signed Stripe charge.dispute.created webhook -> revoke plan + cancel referral reward
    const disputePayload = JSON.stringify({
      id: 'evt_p2a_e2e_dispute_001',
      type: 'charge.dispute.created',
      data: {
        object: {
          id: 'dp_p2a_e2e_001',
          payment_intent: 'pi_p2a_e2e_plan_001',
          amount: order.originalAmountMinor,
          currency: order.currency.toLowerCase(),
          reason: 'fraudulent',
          metadata: { orderId: order.id },
        },
      },
    });
    const disputeSig = buildStripeSignatureHeader(
      disputePayload,
      webhookSecret,
      nowSec + 10,
    );
    const disputeWebhookResp = await app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': disputeSig,
        },
        body: disputePayload,
      },
    );
    expect(disputeWebhookResp.status).toBe(200);

    // Assert 6: Monthly plan atomically canceled (cannot freeload after refund/dispute)
    expect(subRepo.getActiveSubscriptionForUser(userB.id)).toBeNull();
    const canceledSub = subRepo.getSubscriptionBySourceOrderId(order.id);
    expect(canceledSub?.status).toBe('canceled');

    // Assert 7: Referral reward atomically canceled
    const rewardAfterDispute = oauthRepo.getRewardByOrderId(order.id);
    expect(rewardAfterDispute?.status).toBe('canceled');
    expect(rewardAfterDispute?.reversedAt).not.toBeNull();

    // Assert 8: User B wallet still 0, zero-sum === 0, reconciliation sentinel 3 invariants all green
    expect(getWalletSpendableMicro(repo.getMemberById(walletB.id)!)).toBe(0);
    expect(sumLedgerMicro(db)).toBe(0);
    const reconAfterDispute = runLedgerReconciliationCheck({
      db,
      trigger: 'manual',
    });
    expect(reconAfterDispute.allOk).toBe(true);
    expect(reconAfterDispute.ledgerSumMicro).toBe(0);
    expect(reconAfterDispute.walletMismatches).toHaveLength(0);
    expect(reconAfterDispute.paymentLedgerDiffMicro).toBe(0);
  });

  it('3. EPay topup_500 (+5% bonus excluded from referral) -> T+7 background settle -> post-settlement reversal preserves bounded wallet & zero-sum', async () => {
    const dataDir = createTempDir('flash-p2a-epay-loop-');
    const dbPath = path.join(dataDir, 'flash.db');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      DB_PATH: dbPath,
      FLASH_SECRET: 'p2a-e2e-epay-secret-0123456789abcdef',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);
    const oauthRepo = new OAuthReferralRepository(db);
    const paymentService = new PaymentService({
      db,
      repo,
      masterSecret: config.secret,
    });

    const epayKey = 'epay_md5_secret_key_p2a_e2e';
    db.updateSystemSettings({
      payments: {
        epay: {
          enabled: true,
          apiBaseUrl: 'https://epay.example.test',
          pid: '10088',
          keyEnc: encryptSecret(epayKey, config.secret),
          publicKeyEnc: '',
          signType: 'MD5',
          methods: ['alipay', 'wechat'],
          notifyUrl: '',
          returnUrl: '',
        },
      },
    });

    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      paymentService,
      startedAt: Date.now(),
    });

    const walletA = repo.createMember({
      name: 'EPay Referrer A',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const userA = await identity.createUser({
      username: 'epay_ref_a',
      password: 'PasswordA123!',
      role: 'user',
      walletMemberId: walletA.id,
    });
    const walletB = repo.createMember({
      name: 'EPay Buyer B',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const userB = await identity.createUser({
      username: 'epay_buyer_b',
      password: 'PasswordB123!',
      role: 'user',
      walletMemberId: walletB.id,
    });

    const refA = oauthRepo.getOrCreateUserReferral(userA.id);
    oauthRepo.bindReferrer({
      refereeUserId: userB.id,
      referralCode: refA.referralCode,
    });

    // Create topup_500 order directly via paymentService (¥500 paid + ¥25 bonus = ¥525)
    const t0 = Date.now();
    const order = paymentService.paymentRepo.createOrder({
      userId: userB.id,
      walletMemberId: walletB.id,
      provider: 'epay',
      channelMethod: 'alipay',
      orderKind: 'topup',
      planCode: 'topup_500',
      amountMicroCny: 500_000_000,
      bonusMicroCny: 25_000_000,
      currency: 'CNY',
      originalAmountMinor: 50_000,
      fxRateMicro: 1_000_000,
      now: t0,
    });

    // Deliver signed EPay webhook via HTTP route
    const epayParams: Record<string, string> = {
      pid: '10088',
      trade_no: 'EPAY_TXN_500_001',
      out_trade_no: order.id,
      type: 'alipay',
      name: 'Flash Studio 进阶预存包',
      money: '500.00',
      trade_status: 'TRADE_SUCCESS',
      sign_type: 'MD5',
    };
    epayParams.sign = signEpayParams(epayParams, epayKey);
    const qs = new URLSearchParams(epayParams).toString();
    const epayResp = await app.request(
      `http://127.0.0.1/api/webhooks/payments/epay?${qs}`,
      { method: 'GET' },
    );
    expect(epayResp.status).toBe(200);
    expect(await epayResp.text()).toBe('success');

    // Buyer B receives ¥525 (500 + 25 bonus)
    expect(getWalletSpendableMicro(repo.getMemberById(walletB.id)!)).toBe(
      525_000_000,
    );

    // Referrer A gets 8% of REAL PAID ¥500 = ¥40 (40,000,000 micro-CNY), NOT 8% of ¥525!
    const reward = oauthRepo.getRewardByOrderId(order.id);
    expect(reward).toBeDefined();
    expect(reward!.rewardMicroCny).toBe(40_000_000);
    expect(reward!.status).toBe('pending_hold');

    // BackgroundMaintenance settles due referral rewards after T+7
    const maintenance = new BackgroundMaintenance(db, repo, runtime);
    const beforeDue = maintenance.runReferralSettlementPass(
      t0 + 6 * 24 * 60 * 60 * 1000,
    );
    expect(beforeDue.settledCount).toBe(0);

    const afterDue = maintenance.runReferralSettlementPass(
      t0 + 8 * 24 * 60 * 60 * 1000,
    );
    expect(afterDue.settledCount).toBe(1);
    expect(afterDue.settledMicroCny).toBe(40_000_000);

    expect(oauthRepo.getRewardByOrderId(order.id)?.status).toBe('settled');
    expect(getWalletSpendableMicro(repo.getMemberById(walletA.id)!)).toBe(
      40_000_000,
    );
    expect(sumLedgerMicro(db)).toBe(0);
    expect(runLedgerReconciliationCheck({ db, trigger: 'manual' }).allOk).toBe(
      true,
    );

    // Reverse the order after referral was already settled -> zero-sum clawback of both B (¥525) and A (¥40)
    const rev = paymentService.reverseOrderRefundOrDispute({
      orderId: order.id,
      provider: 'epay',
      externalRefundId: 'EPAY_REFUND_500_001',
      kind: 'refund',
      reason: 'post_settle_refund',
      source: 'manual',
      now: t0 + 9 * 24 * 60 * 60 * 1000,
    });
    expect(rev.reversed).toBe(true);
    expect(oauthRepo.getRewardByOrderId(order.id)?.status).toBe('reversed');
    expect(getWalletSpendableMicro(repo.getMemberById(walletB.id)!)).toBe(0);
    expect(getWalletSpendableMicro(repo.getMemberById(walletA.id)!)).toBe(0);
    expect(repo.getMemberById(walletA.id)!.totalCostLimitCny).toBeGreaterThanOrEqual(0);
    expect(sumLedgerMicro(db)).toBe(0);
    const finalRecon = runLedgerReconciliationCheck({ db, trigger: 'manual' });
    expect(finalRecon.allOk).toBe(true);
    expect(finalRecon.run.diffMicroCny).toBe(0);
  });

  it('4. public endpoints (/api/public/pricing, /api/public/status trustMetrics) & protected route guards work after 4-line merge', async () => {
    const dataDir = createTempDir('flash-p2a-routes-');
    const dbPath = path.join(dataDir, 'flash.db');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      DB_PATH: dbPath,
      FLASH_SECRET: 'p2a-e2e-routes-secret-0123456789',
    });
    const identity = new IdentityRepository(db);
    const bootstrapAdmin = identity.getUserByUsername('admin')!;
    await identity.setUserPassword(bootstrapAdmin.id, 'AdminPassword123!');
    const mustChangeUser = await identity.createUser({
      username: 'e2e_must_change',
      password: 'TempPassword123!',
      role: 'user',
      mustChangePassword: true,
    });
    const app = createApp({ config, db, identity, startedAt: Date.now() });

    const pricingResp = await app.request('http://127.0.0.1/api/public/pricing');
    expect(pricingResp.status).toBe(200);
    const pricingData = (await pricingResp.json()) as {
      paygTopup: { tiers: unknown[] };
      codingMonthlyPlans: { plans: unknown[] };
    };
    expect(pricingData.paygTopup.tiers.length).toBeGreaterThanOrEqual(5);
    expect(pricingData.codingMonthlyPlans.plans.length).toBeGreaterThanOrEqual(3);

    const statusResp = await app.request('http://127.0.0.1/api/public/status');
    expect(statusResp.status).toBe(200);
    const statusData = (await statusResp.json()) as {
      trustMetrics?: Record<string, unknown>;
    };
    expect(statusData.trustMetrics).toBeDefined();

    // Unauthenticated requests to protected endpoints must be rejected with 401
    for (const protectedPath of [
      '/api/payments/config',
      '/api/me/subscriptions',
      '/api/me/referrals',
      '/api/subscriptions/plans',
      '/api/referrals/rewards',
    ]) {
      const resp = await app.request(`http://127.0.0.1${protectedPath}`);
      expect(resp.status).toBe(401);
    }

    // mustChangePassword user must be blocked (403) on protected business endpoints
    expect(mustChangeUser.mustChangePassword).toBe(true);
    const mcLogin = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'e2e_must_change',
        password: 'TempPassword123!',
      }),
    });
    expect(mcLogin.status).toBe(200);
    const mcCookie = extractSessionCookie(mcLogin);
    for (const protectedPath of [
      '/api/payments/config',
      '/api/me/subscriptions',
      '/api/me/referrals',
    ]) {
      const resp = await app.request(`http://127.0.0.1${protectedPath}`, {
        headers: { cookie: mcCookie },
      });
      expect(resp.status).toBe(403);
    }
  });

  it('5. same-tier monthly plan renewal -> hooks-wiring refund reversal deducts only refunded order duration without falsely killing sibling renewal, then cancels cleanly when renewal also refunded', async () => {
    const dataDir = createTempDir('flash-p2a-renewal-refund-');
    const dbPath = path.join(dataDir, 'flash.db');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      DB_PATH: dbPath,
      FLASH_SECRET: 'p2a-e2e-renewal-secret-0123456789abcdef',
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);
    const subRepo = getSubscriptionRepository(db);
    const paymentService = new PaymentService({
      db,
      repo,
      masterSecret: config.secret,
    });

    // Mount app so wirePhase2aPaymentHooks attaches onOrderPaid & onOrderReversed
    createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      paymentService,
      startedAt: Date.now(),
    });

    const wallet = repo.createMember({
      name: 'Renewal Refund Buyer Wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const buyer = await identity.createUser({
      username: 'renewal_buyer',
      password: 'PasswordR123!',
      role: 'user',
      walletMemberId: wallet.id,
    });

    const DAY_MS = 24 * 60 * 60 * 1000;
    const t0 = Date.now();

    // Order 1: initial Coding Pro 30-day purchase
    const order1 = paymentService.paymentRepo.createOrder({
      userId: buyer.id,
      walletMemberId: wallet.id,
      provider: 'epay',
      channelMethod: 'alipay',
      orderKind: 'plan',
      planCode: 'plan_coding_pro',
      amountMicroCny: 149_000_000,
      bonusMicroCny: 0,
      currency: 'CNY',
      originalAmountMinor: 14_900,
      fxRateMicro: 1_000_000,
      rawMeta: { planDurationDays: 30 },
      now: t0,
    });
    paymentService.settleOrderPaid({
      orderId: order1.id,
      provider: 'epay',
      externalTxnId: 'EPAY_PLAN_RENEW_1',
      paidAmountMicroCny: 149_000_000,
      source: 'webhook',
      now: t0 + 1_000,
    });

    const subAfterOrder1 = subRepo.getActiveSubscriptionForUser(
      buyer.id,
      t0 + 2_000,
    );
    expect(subAfterOrder1).not.toBeNull();
    expect(subAfterOrder1!.subscription.expiresAt).toBe(t0 + 1_000 + 30 * DAY_MS);

    // Order 2: same-tier renewal (+30d -> total 60d from t0 + 1_000)
    const order2 = paymentService.paymentRepo.createOrder({
      userId: buyer.id,
      walletMemberId: wallet.id,
      provider: 'epay',
      channelMethod: 'alipay',
      orderKind: 'plan',
      planCode: 'plan_coding_pro',
      amountMicroCny: 149_000_000,
      bonusMicroCny: 0,
      currency: 'CNY',
      originalAmountMinor: 14_900,
      fxRateMicro: 1_000_000,
      rawMeta: { planDurationDays: 30 },
      now: t0 + 5_000,
    });
    paymentService.settleOrderPaid({
      orderId: order2.id,
      provider: 'epay',
      externalTxnId: 'EPAY_PLAN_RENEW_2',
      paidAmountMicroCny: 149_000_000,
      source: 'webhook',
      now: t0 + 6_000,
    });

    const subAfterRenew = subRepo.getActiveSubscriptionForUser(
      buyer.id,
      t0 + 7_000,
    );
    expect(subAfterRenew).not.toBeNull();
    expect(subAfterRenew!.subscription.sourceOrderId).toBe(order2.id);
    expect(subAfterRenew!.subscription.expiresAt).toBe(t0 + 1_000 + 60 * DAY_MS);

    // Refund Order 1 via PaymentService -> hooks-wiring invokes rollbackSubscriptionForOrderRefund
    // Must deduct exactly Order 1's 30 days and keep the renewed subscription ACTIVE (not falsely canceled!)
    const rev1 = paymentService.reverseOrderRefundOrDispute({
      orderId: order1.id,
      provider: 'epay',
      externalRefundId: 'EPAY_PLAN_REFUND_1',
      kind: 'refund',
      reason: 'refund_initial_order_keep_renewal',
      source: 'manual',
      now: t0 + 10_000,
    });
    expect(rev1.reversed).toBe(true);

    const subAfterRefund1 = subRepo.getActiveSubscriptionForUser(
      buyer.id,
      t0 + 10_000,
    );
    expect(subAfterRefund1).not.toBeNull();
    expect(subAfterRefund1!.subscription.status).toBe('active');
    expect(subAfterRefund1!.subscription.expiresAt).toBe(
      t0 + 1_000 + 30 * DAY_MS,
    );
    // Superseded row for Order 1 is marked canceled while active row stays intact
    expect(subRepo.getSubscriptionBySourceOrderId(order1.id)?.status).toBe(
      'canceled',
    );
    expect(sumLedgerMicro(db)).toBe(0);
    expect(runLedgerReconciliationCheck({ db, trigger: 'manual' }).allOk).toBe(
      true,
    );

    // Partial refund 50% of Order 2 -> shortens by 15d (leaves 15d remaining, still active)
    const rev2Part1 = paymentService.reverseOrderRefundOrDispute({
      orderId: order2.id,
      provider: 'epay',
      externalRefundId: 'EPAY_PLAN_REFUND_2A',
      kind: 'refund',
      refundMicroCny: 74_500_000,
      reason: 'partial_refund_renewal_50pct',
      source: 'manual',
      now: t0 + 20_000,
    });
    expect(rev2Part1.reversed).toBe(true);
    const subAfterPartial = subRepo.getActiveSubscriptionForUser(
      buyer.id,
      t0 + 20_000,
    );
    expect(subAfterPartial).not.toBeNull();
    expect(subAfterPartial!.subscription.status).toBe('active');
    expect(subAfterPartial!.subscription.expiresAt).toBe(
      t0 + 1_000 + 15 * DAY_MS,
    );

    // Refund remaining 50% of Order 2 -> deducts remaining 15d -> expiresAt <= now -> canceled (zero free-riding!)
    const rev2Part2 = paymentService.reverseOrderRefundOrDispute({
      orderId: order2.id,
      provider: 'epay',
      externalRefundId: 'EPAY_PLAN_REFUND_2B',
      kind: 'refund',
      refundMicroCny: 74_500_000,
      reason: 'final_refund_renewal_50pct',
      source: 'manual',
      now: t0 + 30_000,
    });
    expect(rev2Part2.reversed).toBe(true);

    expect(subRepo.getActiveSubscriptionForUser(buyer.id, t0 + 30_000)).toBeNull();
    const finalSub = subRepo.getSubscriptionBySourceOrderId(order2.id);
    expect(finalSub?.status).toBe('canceled');
    expect(finalSub!.expiresAt).toBeLessThanOrEqual(t0 + 30_000);
    expect(getWalletSpendableMicro(repo.getMemberById(wallet.id)!)).toBe(0);
    expect(sumLedgerMicro(db)).toBe(0);
    const finalRecon = runLedgerReconciliationCheck({ db, trigger: 'manual' });
    expect(finalRecon.allOk).toBe(true);
    expect(finalRecon.run.diffMicroCny).toBe(0);
  });
});
