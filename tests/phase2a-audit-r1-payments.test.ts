import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { exportBuyerLedger } from '../server/core/buyer-export.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { AlertNotifier } from '../server/core/notifier.js';
import {
  EpayPaymentProvider,
  signEpayParams,
} from '../server/core/payments/epay.js';
import { wirePhase2aPaymentHooks } from '../server/core/payments/hooks-wiring.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { PaymentService } from '../server/core/payments/service.js';
import { buildStripeSignatureHeader } from '../server/core/payments/stripe.js';
import {
  STRIPE_SUPPORTED_CURRENCIES,
  cnyMicroToForeignMinor,
  getCurrencyMinorExponent,
  isSupportedStripeCurrency,
  sanitizePaymentHttpUrl,
} from '../server/core/payments/types.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { RedeemRepository } from '../server/db/redeem-repo.js';
import {
  FlashRepository,
  getWalletSpendableMicro,
} from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { getSubscriptionRepository } from '../server/db/subscription-repo.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-p2a-r1-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  return match ? match[0] : '';
}

async function startMockGateway(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBody: string,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; hits: () => number }> {
  let hits = 0;
  const server = http.createServer(async (req, res) => {
    hits += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    await handler(req, res, rawBody);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock payment server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl, hits: () => hits };
}

async function setupR1Env() {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'flash.db');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    DB_PATH: dbPath,
    FLASH_SECRET: 'p2a-r1-audit-master-secret-0123456789',
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const redeem = new RedeemRepository(db);
  const ledger = new LedgerRepository(db);
  const runtime = new RuntimeState(db);
  const notifier = new AlertNotifier(db);
  const paymentService = new PaymentService({
    db,
    repo,
    masterSecret: config.secret,
  });
  wirePhase2aPaymentHooks({ db, repo, paymentService });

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

  const unlimitedWallet = repo.createMember({
    name: 'Platform Admin Unlimited Wallet',
    totalCostLimitCny: null,
    enforceTotalCostLimit: false,
  });
  const opUser = await identity.createUser({
    username: 'r1_operator',
    password: 'OpPassword123!',
    role: 'operator',
    walletMemberId: unlimitedWallet.id,
  });
  const buyerWallet = repo.createMember({
    name: 'R1 Buyer Wallet',
    totalCostLimitCny: 0,
    enforceTotalCostLimit: true,
  });
  const buyerUser = await identity.createUser({
    username: 'r1_buyer',
    password: 'BuyerPassword123!',
    role: 'user',
    walletMemberId: buyerWallet.id,
  });

  const opLogin = await app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://127.0.0.1',
    },
    body: JSON.stringify({
      username: 'r1_operator',
      password: 'OpPassword123!',
    }),
  });
  const opCookie = extractSessionCookie(opLogin);

  const buyerLogin = await app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://127.0.0.1',
    },
    body: JSON.stringify({
      username: 'r1_buyer',
      password: 'BuyerPassword123!',
    }),
  });
  const buyerCookie = extractSessionCookie(buyerLogin);

  return {
    config,
    db,
    repo,
    identity,
    redeem,
    ledger,
    runtime,
    notifier,
    paymentService,
    app,
    opUser,
    unlimitedWallet,
    buyerUser,
    buyerWallet,
    opCookie,
    buyerCookie,
  };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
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

describe('Phase 2A Audit Round 1 (R1): Payments, Sentinel, Ledger & External Link Hardening', () => {
  it('[P0-5] reconciliation sentinel ignores unlimited wallets (total_cost_limit_cny IS NULL) while still flagging true orphan wallet ledger accounts', async () => {
    const env = await setupR1Env();

    // 1. Unlimited admin wallet receives non-zero zero-sum ledger entry (e.g. referral/merchant/adjust)
    //    AND buys a monthly plan order
    const now = Date.now();
    env.ledger.insertEntries(
      [
        {
          createdAt: now,
          requestId: 'admin_grant_1',
          accountType: 'wallet',
          accountId: env.unlimitedWallet.id,
          kind: 'adjust',
          amountCny: 88,
          note: 'admin unlimited wallet entry',
        },
        {
          createdAt: now,
          requestId: 'admin_grant_1',
          accountType: 'platform',
          accountId: 'platform',
          kind: 'adjust',
          amountCny: -88,
          note: 'admin unlimited wallet entry',
        },
      ],
      { now },
    );

    const planOrder = env.paymentService.paymentRepo.createOrder({
      userId: env.opUser.id,
      walletMemberId: env.unlimitedWallet.id,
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
    });
    env.paymentService.settleOrderPaid({
      orderId: planOrder.id,
      provider: 'epay',
      externalTxnId: 'ep_unlimited_plan_1',
      paidAmountMicroCny: 149_000_000,
      source: 'webhook',
    });

    const okCheck = runLedgerReconciliationCheck({
      db: env.db,
      trigger: 'manual',
    });
    expect(okCheck.allOk).toBe(true);
    expect(okCheck.walletMismatches).toEqual([]);
    expect(okCheck.run.diffMicroCny).toBe(0);

    // 2. True orphan wallet account (does not exist in members table) must STILL fail reconciliation
    env.ledger.insertEntries(
      [
        {
          createdAt: now + 1,
          requestId: 'orphan_1',
          accountType: 'wallet',
          accountId: 'mem_nonexistent_orphan',
          kind: 'adjust',
          amountCny: 5,
          note: 'orphan wallet entry',
        },
        {
          createdAt: now + 1,
          requestId: 'orphan_1',
          accountType: 'platform',
          accountId: 'platform',
          kind: 'adjust',
          amountCny: -5,
          note: 'orphan wallet entry',
        },
      ],
      { now: now + 1 },
    );

    const orphanCheck = runLedgerReconciliationCheck({
      db: env.db,
      trigger: 'manual',
    });
    expect(orphanCheck.allOk).toBe(false);
    expect(orphanCheck.walletMismatches).toHaveLength(1);
    expect(orphanCheck.walletMismatches[0]!.walletMemberId).toBe(
      'mem_nonexistent_orphan',
    );
  });

  it('[P0-6] Stripe currency whitelist rejects 0/3-decimal currencies (JPY/KWD) on config update & order creation and validates fxRateMicro', async () => {
    const env = await setupR1Env();

    expect(STRIPE_SUPPORTED_CURRENCIES).toEqual([
      'USD',
      'EUR',
      'GBP',
      'HKD',
      'SGD',
      'CAD',
      'AUD',
      'CNY',
    ]);
    expect(isSupportedStripeCurrency('usd')).toBe(true);
    expect(isSupportedStripeCurrency('JPY')).toBe(false);
    expect(isSupportedStripeCurrency('KWD')).toBe(false);
    expect(getCurrencyMinorExponent('EUR')).toBe(2);
    expect(() => getCurrencyMinorExponent('JPY')).toThrow(/不支持的 Stripe 结算币种/);
    expect(() => cnyMicroToForeignMinor(50_000_000, 7_200_000, 'JPY')).toThrow();
    expect(() => cnyMicroToForeignMinor(50_000_000, 0, 'USD')).toThrow();

    // Config save rejects JPY and KWD with 400
    for (const badCurr of ['jpy', 'kwd', 'krw']) {
      const badCfg = await env.app.request(
        'http://127.0.0.1/api/payments/admin/config',
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            origin: 'http://127.0.0.1',
            cookie: env.opCookie,
          },
          body: JSON.stringify({
            stripe: { enabled: true, defaultCurrency: badCurr },
          }),
        },
      );
      expect(badCfg.status).toBe(400);
    }

    // Config save rejects invalid fxRateMicro (0 / negative / too small)
    const badFx = await env.app.request(
      'http://127.0.0.1/api/payments/admin/config',
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.opCookie,
        },
        body: JSON.stringify({
          stripe: { enabled: true, defaultCurrency: 'usd', fxRateMicro: 0 },
        }),
      },
    );
    expect(badFx.status).toBe(400);

    // Even if DB is tampered directly with 'jpy', createOrder rejects with 400
    const cur = env.db.getSystemSettings().payments;
    env.db.updateSystemSettings({
      payments: {
        ...cur,
        stripe: {
          ...cur.stripe,
          enabled: true,
          defaultCurrency: 'jpy',
        },
      },
    });
    const orderRes = await env.app.request(
      'http://127.0.0.1/api/payments/orders',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({
          provider: 'stripe',
          channelMethod: 'card',
          orderKind: 'topup',
          planCode: 'topup_50',
        }),
      },
    );
    expect(orderRes.status).toBe(400);
  });

  it('[P0-7] Stripe consecutive partial charge.refunded (cumulative & multi-re_*) applies exact incremental delta without double-clawback', async () => {
    const env = await setupR1Env();
    const stripeWhSec = 'whsec_r1_p07_secret';
    const lockedFxMicro = 7_200_000;

    const stripeMock = await startMockGateway((req, res) => {
      if (req.url === '/v1/checkout/sessions' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `cs_p07_${Date.now()}`,
            url: 'https://checkout.stripe.com/c/pay/cs_p07',
            payment_intent: `pi_p07_${Date.now()}`,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });

    await env.app.request('http://127.0.0.1/api/payments/admin/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: env.opCookie,
      },
      body: JSON.stringify({
        stripe: {
          enabled: true,
          apiBaseUrl: stripeMock.baseUrl,
          secretKey: 'sk_test_p07',
          webhookSecret: stripeWhSec,
          defaultCurrency: 'usd',
          fxRateMicro: lockedFxMicro,
        },
      }),
    });

    // Order A: cumulative amount_refunded WITHOUT refunds.data
    const createA = await env.app.request(
      'http://127.0.0.1/api/payments/orders',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({
          provider: 'stripe',
          channelMethod: 'card',
          orderKind: 'topup',
          planCode: 'topup_500',
        }),
      },
    );
    expect(createA.status).toBe(201);
    const { order: orderA } = (await createA.json()) as {
      order: { id: string; originalAmountMinor: number };
    };
    const totalMinor = orderA.originalAmountMinor; // 6944 cents
    const nowSec = Math.floor(Date.now() / 1000);

    const postStripeEvent = async (payloadObj: Record<string, unknown>) => {
      const raw = JSON.stringify(payloadObj);
      return env.app.request('http://127.0.0.1/api/webhooks/payments/stripe', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': buildStripeSignatureHeader(
            raw,
            stripeWhSec,
            nowSec,
          ),
        },
        body: raw,
      });
    };

    // Settle Order A (+500 CNY principal + 25 CNY bonus = 525 CNY)
    const payA = await postStripeEvent({
      id: 'evt_a_paid',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_a',
          payment_status: 'paid',
          payment_intent: 'pi_a_paid',
          client_reference_id: orderA.id,
          currency: 'usd',
          amount_total: totalMinor,
          metadata: { order_id: orderA.id },
        },
      },
    });
    expect(payA.status).toBe(200);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(525_000_000);

    // Partial refund #1 (cumulative amount_refunded = 2000, empty refunds.data)
    const ref1 = await postStripeEvent({
      id: 'evt_a_ref1',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_a',
          payment_intent: 'pi_a_paid',
          currency: 'usd',
          amount_refunded: 2000,
          metadata: { order_id: orderA.id },
          refunds: { data: [] },
        },
      },
    });
    expect(ref1.status).toBe(200);
    const sumAfter1 = env.paymentService.paymentRepo.sumSettledRefundsForOrder(
      orderA.id,
    );
    const expectedCum1 = Number(
      (500_000_000n * 2000n + BigInt(totalMinor) / 2n) / BigInt(totalMinor),
    );
    expect(sumAfter1.refundMicroCny).toBe(expectedCum1);

    // Partial refund #2 (cumulative amount_refunded = 5000 = 2000 + 3000, empty refunds.data)
    // MUST deduct ONLY delta (target(5000) - target(2000)), NEVER 5000 on top of 2000!
    const ref2 = await postStripeEvent({
      id: 'evt_a_ref2',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_a',
          payment_intent: 'pi_a_paid',
          currency: 'usd',
          amount_refunded: 5000,
          metadata: { order_id: orderA.id },
          refunds: { data: [] },
        },
      },
    });
    expect(ref2.status).toBe(200);
    const sumAfter2 = env.paymentService.paymentRepo.sumSettledRefundsForOrder(
      orderA.id,
    );
    const expectedCum2 = Number(
      (500_000_000n * 5000n + BigInt(totalMinor) / 2n) / BigInt(totalMinor),
    );
    expect(sumAfter2.refundMicroCny).toBe(expectedCum2);

    // Out-of-order / stale cumulative amount_refunded = 2000 -> idempotent skip!
    const staleRef = await postStripeEvent({
      id: 'evt_a_stale',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_a_alt',
          payment_intent: 'pi_a_paid',
          currency: 'usd',
          amount_refunded: 2000,
          metadata: { order_id: orderA.id },
          refunds: { data: [] },
        },
      },
    });
    expect(staleRef.status).toBe(200);
    expect((await staleRef.json()).alreadyProcessed).toBe(true);
    expect(
      env.paymentService.paymentRepo.sumSettledRefundsForOrder(orderA.id)
        .refundMicroCny,
    ).toBe(expectedCum2);

    // Final cumulative refund brings amount_refunded to full totalMinor -> exact 0 wallet balance!
    const ref3 = await postStripeEvent({
      id: 'evt_a_ref3',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_a',
          payment_intent: 'pi_a_paid',
          currency: 'usd',
          amount_refunded: totalMinor,
          metadata: { order_id: orderA.id },
          refunds: { data: [] },
        },
      },
    });
    expect(ref3.status).toBe(200);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(0);

    // Order B: charge.refunded with multi-item refunds.data [re_2, re_1] + refund.created
    const createB = await env.app.request(
      'http://127.0.0.1/api/payments/orders',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({
          provider: 'stripe',
          channelMethod: 'card',
          orderKind: 'topup',
          planCode: 'topup_100',
        }),
      },
    );
    expect(createB.status).toBe(201);
    const { order: orderB } = (await createB.json()) as {
      order: { id: string; originalAmountMinor: number };
    };
    const minorB = orderB.originalAmountMinor;
    const part1B = 400;
    const part2B = minorB - part1B;

    await postStripeEvent({
      id: 'evt_b_paid',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_b',
          payment_status: 'paid',
          payment_intent: 'pi_b_paid',
          client_reference_id: orderB.id,
          currency: 'usd',
          amount_total: minorB,
          metadata: { order_id: orderB.id },
        },
      },
    });

    // Single refund.created for re_b_1
    const singleRef = await postStripeEvent({
      id: 'evt_b_re1',
      type: 'refund.created',
      data: {
        object: {
          id: 're_b_1',
          payment_intent: 'pi_b_paid',
          currency: 'usd',
          amount: part1B,
          status: 'succeeded',
          metadata: { order_id: orderB.id },
        },
      },
    });
    expect(singleRef.status).toBe(200);

    // Subsequent charge.refunded containing BOTH re_b_2 and re_b_1 -> skips re_b_1, settles ONLY re_b_2!
    const multiRef = await postStripeEvent({
      id: 'evt_b_multi',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_b',
          payment_intent: 'pi_b_paid',
          currency: 'usd',
          amount_refunded: minorB,
          metadata: { order_id: orderB.id },
          refunds: {
            data: [
              { id: 're_b_2', amount: part2B, status: 'succeeded' },
              { id: 're_b_1', amount: part1B, status: 'succeeded' },
            ],
          },
        },
      },
    });
    expect(multiRef.status).toBe(200);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(0);

    const recon = runLedgerReconciliationCheck({ db: env.db, trigger: 'manual' });
    expect(recon.allOk).toBe(true);
    expect(recon.run.diffMicroCny).toBe(0);
  });

  it('[P1-1] cashier reads live subscription_plans and activates paid order even if plan is disabled after checkout', async () => {
    const env = await setupR1Env();
    const epaySecret = 'epay_p11_secret';

    const epayMock = await startMockGateway((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 1,
          trade_no: 'ep_plan_init',
          payurl: `${epayMock.baseUrl}/pay`,
        }),
      );
    });

    await env.app.request('http://127.0.0.1/api/payments/admin/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: env.opCookie,
      },
      body: JSON.stringify({
        epay: {
          enabled: true,
          apiBaseUrl: epayMock.baseUrl,
          pid: '20001',
          key: epaySecret,
          signType: 'MD5',
          methods: ['alipay'],
        },
      }),
    });

    // Update plan_coding_pro live in DB: price ¥168, duration 45 days
    const subRepo = getSubscriptionRepository(env.db);
    const existingPro = subRepo.getPlanByCode('plan_coding_pro')!;
    subRepo.upsertPlan({
      code: existingPro.code,
      name: 'Coding Pro 特惠版',
      priceMicroCny: 168_000_000,
      durationDays: 45,
      window5hMicroCny: existingPro.window5hMicroCny,
      dailyLimitMicroCny: existingPro.dailyLimitMicroCny,
      monthlyLimitMicroCny: existingPro.monthlyLimitMicroCny,
      enabled: true,
    });

    // GET /api/payments/config reflects live DB price & duration
    const cfgRes = await env.app.request(
      'http://127.0.0.1/api/payments/config',
      { headers: { cookie: env.buyerCookie } },
    );
    expect(cfgRes.status).toBe(200);
    const cfgBody = (await cfgRes.json()) as {
      plans: Array<{ id: string; name: string; priceMicroCny: number; durationDays: number }>;
    };
    const proCfg = cfgBody.plans.find((p) => p.id === 'plan_coding_pro');
    expect(proCfg?.priceMicroCny).toBe(168_000_000);
    expect(proCfg?.durationDays).toBe(45);
    expect(proCfg?.name).toBe('Coding Pro 特惠版');

    // Buyer creates order while plan is enabled
    const ordRes = await env.app.request(
      'http://127.0.0.1/api/payments/orders',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({
          provider: 'epay',
          channelMethod: 'alipay',
          orderKind: 'plan',
          planCode: 'plan_coding_pro',
        }),
      },
    );
    expect(ordRes.status).toBe(201);
    const { order } = (await ordRes.json()) as {
      order: {
        id: string;
        amountMicroCny: number;
        rawMeta: Record<string, unknown>;
      };
    };
    expect(order.amountMicroCny).toBe(168_000_000);
    expect(order.rawMeta.planDurationDays).toBe(45);
    expect(order.rawMeta.planPriceMicroCny).toBe(168_000_000);

    // Admin disables plan_coding_pro AFTER user created order
    subRepo.upsertPlan({
      code: existingPro.code,
      name: 'Coding Pro 特惠版',
      priceMicroCny: 168_000_000,
      durationDays: 45,
      window5hMicroCny: existingPro.window5hMicroCny,
      dailyLimitMicroCny: existingPro.dailyLimitMicroCny,
      monthlyLimitMicroCny: existingPro.monthlyLimitMicroCny,
      enabled: false,
    });

    // New orders for disabled plan are rejected (409) and hidden from /config
    const cfgAfterDisable = await env.app.request(
      'http://127.0.0.1/api/payments/config',
      { headers: { cookie: env.buyerCookie } },
    );
    const cfgAfterBody = (await cfgAfterDisable.json()) as {
      plans: Array<{ id: string }>;
    };
    expect(
      cfgAfterBody.plans.some((p) => p.id === 'plan_coding_pro'),
    ).toBe(false);

    const blockedOrderRes = await env.app.request(
      'http://127.0.0.1/api/payments/orders',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({
          provider: 'epay',
          channelMethod: 'alipay',
          orderKind: 'plan',
          planCode: 'plan_coding_pro',
        }),
      },
    );
    expect(blockedOrderRes.status).toBe(409);

    // Paid webhook for the ALREADY-CREATED order MUST succeed and activate 45-day plan!
    const paidParams: Record<string, string> = {
      pid: '20001',
      trade_no: 'ep_txn_disabled_plan_ok',
      out_trade_no: order.id,
      type: 'alipay',
      money: '168.00',
      trade_status: 'TRADE_SUCCESS',
    };
    paidParams.sign = signEpayParams(paidParams, epaySecret, 'MD5');
    paidParams.sign_type = 'MD5';

    const whRes = await env.app.request(
      `http://127.0.0.1/api/webhooks/payments/epay?${new URLSearchParams(paidParams).toString()}`,
    );
    expect(whRes.status).toBe(200);
    expect(await whRes.text()).toBe('success');

    const activeSub = subRepo.getActiveSubscriptionForUser(env.buyerUser.id);
    expect(activeSub).not.toBeNull();
    expect(activeSub!.plan.code).toBe('plan_coding_pro');
    const durationDaysActual = Math.round(
      (activeSub!.subscription.expiresAt - activeSub!.subscription.startedAt) /
        (24 * 60 * 60 * 1000),
    );
    expect(durationDaysActual).toBe(45);
  });

  it('[P1-2] Stripe sends expires_at >= now+1800s and late verified webhook & sync CAS-settle expired orders with payment_late_settlement audit', async () => {
    const env = await setupR1Env();
    const stripeWhSec = 'whsec_r1_p12_secret';
    let capturedStripeExpiresAt = 0;
    let querySessionStatus = 'paid';
    let queryAmountTotal = 0;

    const stripeMock = await startMockGateway((req, res, rawBody) => {
      if (req.url === '/v1/checkout/sessions' && req.method === 'POST') {
        const qs = new URLSearchParams(rawBody);
        capturedStripeExpiresAt = Number(qs.get('expires_at') ?? 0);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'cs_late_sync_1',
            url: 'https://checkout.stripe.com/c/pay/cs_late_sync_1',
            payment_intent: 'pi_late_sync_1',
          }),
        );
        return;
      }
      if (req.url === '/v1/checkout/sessions/cs_late_sync_1' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'cs_late_sync_1',
            status: 'complete',
            payment_status: querySessionStatus,
            payment_intent: 'pi_late_sync_1',
            currency: 'usd',
            amount_total: queryAmountTotal,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });

    await env.app.request('http://127.0.0.1/api/payments/admin/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: env.opCookie,
      },
      body: JSON.stringify({
        stripe: {
          enabled: true,
          apiBaseUrl: stripeMock.baseUrl,
          secretKey: 'sk_test_p12',
          webhookSecret: stripeWhSec,
          defaultCurrency: 'usd',
          fxRateMicro: 7_200_000,
        },
      }),
    });

    const beforeSec = Math.floor(Date.now() / 1000);
    const ord1Res = await env.app.request(
      'http://127.0.0.1/api/payments/orders',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({
          provider: 'stripe',
          channelMethod: 'card',
          orderKind: 'topup',
          planCode: 'topup_50',
        }),
      },
    );
    expect(ord1Res.status).toBe(201);
    expect(capturedStripeExpiresAt).toBeGreaterThanOrEqual(beforeSec + 1800);
    const { order: order1 } = (await ord1Res.json()) as {
      order: { id: string; originalAmountMinor: number };
    };

    // Expire order1 locally, then deliver a late verified Stripe webhook
    env.paymentService.paymentRepo.updateOrderStatus(
      order1.id,
      'expired',
      Date.now(),
      ['pending'],
    );
    expect(env.paymentService.paymentRepo.getOrderById(order1.id)?.status).toBe(
      'expired',
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const latePayload = JSON.stringify({
      id: 'evt_late_wh_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_late_wh_1',
          payment_status: 'paid',
          payment_intent: 'pi_late_wh_1',
          client_reference_id: order1.id,
          currency: 'usd',
          amount_total: order1.originalAmountMinor,
          metadata: { order_id: order1.id },
        },
      },
    });
    const lateSig = buildStripeSignatureHeader(latePayload, stripeWhSec, nowSec);
    const lateWhRes = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': lateSig,
        },
        body: latePayload,
      },
    );
    expect(lateWhRes.status).toBe(200);
    expect((await lateWhRes.json()).settled).toBe(true);
    expect(env.paymentService.paymentRepo.getOrderById(order1.id)?.status).toBe(
      'paid',
    );
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(50_000_000);

    // Replay late webhook -> idempotent, no double credit
    const lateReplay = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': lateSig,
        },
        body: latePayload,
      },
    );
    expect(lateReplay.status).toBe(200);
    expect((await lateReplay.json()).alreadyPaid).toBe(true);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(50_000_000);

    // Second expired order recovered via active sync (/orders/:id/check)
    const ord2Res = await env.app.request(
      'http://127.0.0.1/api/payments/orders',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({
          provider: 'stripe',
          channelMethod: 'card',
          orderKind: 'topup',
          planCode: 'topup_50',
        }),
      },
    );
    const { order: order2 } = (await ord2Res.json()) as {
      order: { id: string; originalAmountMinor: number };
    };
    queryAmountTotal = order2.originalAmountMinor;
    env.paymentService.paymentRepo.updateOrderStatus(
      order2.id,
      'expired',
      Date.now(),
      ['pending'],
    );

    const syncRes = await env.app.request(
      `http://127.0.0.1/api/payments/orders/${order2.id}/check`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: '{}',
      },
    );
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as {
      settled: boolean;
      order: { status: string };
    };
    expect(syncBody.settled).toBe(true);
    expect(syncBody.order.status).toBe('paid');
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(100_000_000);

    // Security audit log recorded payment_late_settlement for BOTH orders
    const audits = env.db.listSecurityAuditLogs(50);
    expect(
      audits.some(
        (a) =>
          a.action === 'payment_late_settlement' && a.targetId === order1.id,
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.action === 'payment_late_settlement' && a.targetId === order2.id,
      ),
    ).toBe(true);
  });

  it('[P1-3] EPay rejects missing/mismatched pid and rejects RSA verification without an independent platform public key', () => {
    const md5Provider = new EpayPaymentProvider({
      apiBaseUrl: 'https://pay.example.com',
      pid: '30001',
      key: 'md5_secret_key',
      signType: 'MD5',
    });

    // Missing pid -> rejected even with valid MD5 signature
    const missingPidParams: Record<string, string> = {
      trade_no: 'ep_1',
      out_trade_no: 'ord_1',
      type: 'alipay',
      money: '10.00',
      trade_status: 'TRADE_SUCCESS',
    };
    missingPidParams.sign = signEpayParams(
      missingPidParams,
      'md5_secret_key',
      'MD5',
    );
    expect(() =>
      md5Provider.verifyWebhook({
        rawBody: '',
        headers: {},
        queryParams: missingPidParams,
      }),
    ).toThrow(/缺少商户 PID/);

    // Mismatched pid -> rejected
    const wrongPidParams: Record<string, string> = {
      ...missingPidParams,
      pid: '99999',
    };
    wrongPidParams.sign = signEpayParams(
      wrongPidParams,
      'md5_secret_key',
      'MD5',
    );
    expect(() =>
      md5Provider.verifyWebhook({
        rawBody: '',
        headers: {},
        queryParams: wrongPidParams,
      }),
    ).toThrow(/PID 不匹配/);

    // RSA mode without publicKey -> MUST NOT fall back to merchant private key
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const rsaNoPubProvider = new EpayPaymentProvider({
      apiBaseUrl: 'https://pay.example.com',
      pid: '30001',
      key: privateKey,
      publicKey: '',
      signType: 'RSA',
    });
    const rsaParams: Record<string, string> = {
      pid: '30001',
      trade_no: 'ep_rsa_1',
      out_trade_no: 'ord_rsa_1',
      type: 'alipay',
      money: '19.90',
      trade_status: 'TRADE_SUCCESS',
    };
    rsaParams.sign = signEpayParams(rsaParams, privateKey, 'RSA');
    expect(() =>
      rsaNoPubProvider.verifyWebhook({
        rawBody: '',
        headers: {},
        queryParams: rsaParams,
      }),
    ).toThrow(/未配置独立平台公钥/);

    // RSA mode WITH independent publicKey succeeds
    const rsaWithPubProvider = new EpayPaymentProvider({
      apiBaseUrl: 'https://pay.example.com',
      pid: '30001',
      key: privateKey,
      publicKey,
      signType: 'RSA',
    });
    const verified = rsaWithPubProvider.verifyWebhook({
      rawBody: '',
      headers: {},
      queryParams: rsaParams,
    });
    expect(verified.kind).toBe('paid');
  });

  it('[P1-4] Stripe payment_intent.succeeded & PI query strictly require amount_received (never fall back to amount)', async () => {
    const env = await setupR1Env();
    const stripeWhSec = 'whsec_r1_p14_secret';

    const stripeMock = await startMockGateway((req, res) => {
      if (req.url === '/v1/payment_intents/pi_missing_received') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'pi_missing_received',
            status: 'succeeded',
            currency: 'usd',
            amount: 694,
            // intentionally missing amount_received
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });

    await env.app.request('http://127.0.0.1/api/payments/admin/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: env.opCookie,
      },
      body: JSON.stringify({
        stripe: {
          enabled: true,
          apiBaseUrl: stripeMock.baseUrl,
          secretKey: 'sk_test_p14',
          webhookSecret: stripeWhSec,
          defaultCurrency: 'usd',
          fxRateMicro: 7_200_000,
        },
      }),
    });

    const order = env.paymentService.paymentRepo.createOrder({
      userId: env.buyerUser.id,
      walletMemberId: env.buyerWallet.id,
      provider: 'stripe',
      channelMethod: 'card',
      orderKind: 'topup',
      planCode: 'topup_50',
      amountMicroCny: 50_000_000,
      bonusMicroCny: 0,
      currency: 'USD',
      originalAmountMinor: 694,
      fxRateMicro: 7_200_000,
      rawMeta: { paymentIntentId: 'pi_missing_received' },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    // 1. Webhook payment_intent.succeeded missing amount_received (only has amount) -> 400
    const missingPayload = JSON.stringify({
      id: 'evt_pi_no_recv',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_no_recv_1',
          currency: 'usd',
          amount: 694,
          metadata: { order_id: order.id },
        },
      },
    });
    const res1 = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': buildStripeSignatureHeader(
            missingPayload,
            stripeWhSec,
            nowSec,
          ),
        },
        body: missingPayload,
      },
    );
    expect(res1.status).toBe(400);

    // 2. Webhook payment_intent.succeeded with amount_received < expected -> 400
    const shortPayload = JSON.stringify({
      id: 'evt_pi_short',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_short_1',
          currency: 'usd',
          amount: 694,
          amount_received: 500,
          metadata: { order_id: order.id },
        },
      },
    });
    const res2 = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': buildStripeSignatureHeader(
            shortPayload,
            stripeWhSec,
            nowSec,
          ),
        },
        body: shortPayload,
      },
    );
    expect(res2.status).toBe(400);

    // 3. Active queryOrder on PI missing amount_received -> rejected (400), NOT settled
    const syncRes = await env.app.request(
      `http://127.0.0.1/api/payments/orders/${order.id}/check`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: '{}',
      },
    );
    expect(syncRes.status).toBe(400);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(0);
  });

  it('[P1-5] /api/me/ledger and buyer CSV/JSON exports include all 4 payment_* ledger entry kinds', async () => {
    const env = await setupR1Env();

    // Settle a ¥500 topup (+25 bonus), then partial refund, then dispute remaining -> creates all 4 payment_* kinds
    const order = env.paymentService.paymentRepo.createOrder({
      userId: env.buyerUser.id,
      walletMemberId: env.buyerWallet.id,
      provider: 'stripe',
      channelMethod: 'card',
      orderKind: 'topup',
      planCode: 'topup_500',
      amountMicroCny: 500_000_000,
      bonusMicroCny: 25_000_000,
      currency: 'USD',
      originalAmountMinor: 6944,
      fxRateMicro: 7_200_000,
    });
    env.paymentService.settleOrderPaid({
      orderId: order.id,
      provider: 'stripe',
      externalTxnId: 'pi_ledger_test_1',
      currency: 'USD',
      originalAmountMinor: 6944,
      source: 'webhook',
    });
    env.paymentService.reverseOrderRefundOrDispute({
      orderId: order.id,
      provider: 'stripe',
      externalRefundId: 're_ledger_1',
      kind: 'refund',
      refundMicroCny: 100_000_000,
      source: 'webhook',
    });
    env.paymentService.reverseOrderRefundOrDispute({
      orderId: order.id,
      provider: 'stripe',
      externalRefundId: 'dp_ledger_1',
      kind: 'dispute',
      refundMicroCny: 100_000_000,
      source: 'webhook',
    });

    const ledgerRes = await env.app.request(
      'http://127.0.0.1/api/me/ledger?limit=50',
      { headers: { cookie: env.buyerCookie } },
    );
    expect(ledgerRes.status).toBe(200);
    const ledgerBody = (await ledgerRes.json()) as {
      items: Array<{ kind: string }>;
    };
    const kinds = new Set(ledgerBody.items.map((i) => i.kind));
    expect(kinds.has('payment_topup')).toBe(true);
    expect(kinds.has('payment_bonus')).toBe(true);
    expect(kinds.has('payment_refund')).toBe(true);
    expect(kinds.has('payment_dispute')).toBe(true);

    // Export JSON & CSV include all 4 kinds
    const jsonExp = exportBuyerLedger({
      db: env.db,
      identity: env.identity,
      userId: env.buyerUser.id,
      format: 'json',
    });
    const parsedJson = JSON.parse(jsonExp.body) as {
      items: Array<{ kind: string }>;
    };
    const exportedKinds = new Set(parsedJson.items.map((i) => i.kind));
    expect(exportedKinds.has('payment_topup')).toBe(true);
    expect(exportedKinds.has('payment_bonus')).toBe(true);
    expect(exportedKinds.has('payment_refund')).toBe(true);
    expect(exportedKinds.has('payment_dispute')).toBe(true);

    const csvExp = exportBuyerLedger({
      db: env.db,
      identity: env.identity,
      userId: env.buyerUser.id,
      format: 'csv',
    });
    expect(csvExp.body).toContain('payment_topup');
    expect(csvExp.body).toContain('payment_bonus');
    expect(csvExp.body).toContain('payment_refund');
    expect(csvExp.body).toContain('payment_dispute');
  });

  it('[P1-12] checkoutUrl and qrCodeUrl reject javascript:/data:/protocol-relative URLs on server and helpers', async () => {
    const env = await setupR1Env();

    expect(sanitizePaymentHttpUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizePaymentHttpUrl('data:text/html,<h1>xss</h1>')).toBeUndefined();
    expect(sanitizePaymentHttpUrl('//evil.example/pay')).toBeUndefined();
    expect(sanitizePaymentHttpUrl('https://checkout.stripe.com/pay/123')).toBe(
      'https://checkout.stripe.com/pay/123',
    );

    // 1. EPay mapi returns malicious javascript: payurl & data: qrcode -> falls back to safe submit.php & strips qrcode
    const badEpayMock = await startMockGateway((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 1,
          trade_no: 'ep_xss_1',
          payurl: 'javascript:alert(document.cookie)',
          qrcode: 'data:text/html,<script>alert(1)</script>',
        }),
      );
    });
    await env.app.request('http://127.0.0.1/api/payments/admin/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: env.opCookie,
      },
      body: JSON.stringify({
        epay: {
          enabled: true,
          apiBaseUrl: badEpayMock.baseUrl,
          pid: '40001',
          key: 'sec_40001',
          signType: 'MD5',
          methods: ['alipay'],
        },
      }),
    });

    const epayOrdRes = await env.app.request(
      'http://127.0.0.1/api/payments/orders',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({
          provider: 'epay',
          channelMethod: 'alipay',
          orderKind: 'topup',
          planCode: 'topup_50',
        }),
      },
    );
    expect(epayOrdRes.status).toBe(201);
    const epayOrdBody = (await epayOrdRes.json()) as {
      checkout: { checkoutUrl?: string; qrCodeUrl?: string };
    };
    expect(epayOrdBody.checkout.checkoutUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/submit\.php\?/);
    expect(epayOrdBody.checkout.qrCodeUrl).toBeUndefined();

    // 2. Stripe returning javascript: url -> rejected with 400
    const badStripeMock = await startMockGateway((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'cs_xss_1',
          url: 'javascript:alert(1)',
        }),
      );
    });
    await env.app.request('http://127.0.0.1/api/payments/admin/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: env.opCookie,
      },
      body: JSON.stringify({
        stripe: {
          enabled: true,
          apiBaseUrl: badStripeMock.baseUrl,
          secretKey: 'sk_test_xss',
          webhookSecret: 'whsec_xss',
          defaultCurrency: 'usd',
          fxRateMicro: 7_200_000,
        },
      }),
    });

    const stripeOrdRes = await env.app.request(
      'http://127.0.0.1/api/payments/orders',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({
          provider: 'stripe',
          channelMethod: 'card',
          orderKind: 'topup',
          planCode: 'topup_50',
        }),
      },
    );
    expect(stripeOrdRes.status).toBe(400);
  });

  it('[P2-4 / P2-5] >1MiB webhooks return 413, non-operator raw payloads are stripped, order/check endpoints rate-limit, admin orders expose remaining refundable principal, and health-prober honors reconciliationIntervalMinutes', async () => {
    const env = await setupR1Env();

    // 1. >1 MiB webhook body returns 413 on BOTH Stripe and EPay
    const oversizedBody = 'A'.repeat(1024 * 1024 + 64);
    const stripe413 = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': 't=123,v1=abc',
        },
        body: oversizedBody,
      },
    );
    expect(stripe413.status).toBe(413);

    const epay413 = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/epay',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: oversizedBody,
      },
    );
    expect(epay413.status).toBe(413);

    // 2. Non-operator user queries strip lastWebhookPayload & providerResult.raw
    const epayMock = await startMockGateway((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api.php') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 1,
            status: 0,
            internal_gateway_secret: 'should_not_leak_to_buyer',
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 1,
          trade_no: 'ep_p2_1',
          payurl: `${epayMock.baseUrl}/pay`,
        }),
      );
    });
    await env.app.request('http://127.0.0.1/api/payments/admin/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: env.opCookie,
      },
      body: JSON.stringify({
        epay: {
          enabled: true,
          apiBaseUrl: epayMock.baseUrl,
          pid: '50001',
          key: 'sec_50001',
          signType: 'MD5',
          methods: ['alipay'],
        },
        reconciliationIntervalMinutes: 15,
      }),
    });

    const settledOrder = env.paymentService.paymentRepo.createOrder({
      userId: env.buyerUser.id,
      walletMemberId: env.buyerWallet.id,
      provider: 'epay',
      channelMethod: 'alipay',
      orderKind: 'topup',
      planCode: 'topup_100',
      amountMicroCny: 100_000_000,
      bonusMicroCny: 0,
      currency: 'CNY',
      originalAmountMinor: 10_000,
      fxRateMicro: 1_000_000,
    });
    env.paymentService.settleOrderPaid({
      orderId: settledOrder.id,
      provider: 'epay',
      externalTxnId: 'ep_raw_strip_1',
      paidAmountMicroCny: 100_000_000,
      source: 'webhook',
      rawPayload: { secret_upstream_trace: 'internal_only' },
    });

    // Buyer detail & list strip lastWebhookPayload
    const buyerDetailRes = await env.app.request(
      `http://127.0.0.1/api/payments/orders/${settledOrder.id}`,
      { headers: { cookie: env.buyerCookie } },
    );
    const buyerDetail = (await buyerDetailRes.json()) as {
      order: { rawMeta: Record<string, unknown> };
    };
    expect(buyerDetail.order.rawMeta.lastWebhookPayload).toBeUndefined();

    // Operator detail retains lastWebhookPayload
    const opDetailRes = await env.app.request(
      `http://127.0.0.1/api/payments/admin/orders/${settledOrder.id}`,
      { headers: { cookie: env.opCookie } },
    );
    const opDetail = (await opDetailRes.json()) as {
      order: { rawMeta: Record<string, unknown> };
    };
    expect(opDetail.order.rawMeta.lastWebhookPayload).toEqual({
      secret_upstream_trace: 'internal_only',
    });

    // Partial refund leaves remaining refundable principal visible on admin order list
    env.paymentService.reverseOrderRefundOrDispute({
      orderId: settledOrder.id,
      provider: 'epay',
      externalRefundId: 'man_partial_1',
      kind: 'refund',
      refundMicroCny: 40_000_000,
      source: 'manual',
    });
    const adminListRes = await env.app.request(
      `http://127.0.0.1/api/payments/admin/orders?q=${settledOrder.id}`,
      { headers: { cookie: env.opCookie } },
    );
    const adminList = (await adminListRes.json()) as {
      items: Array<{
        id: string;
        status: string;
        settledRefundMicroCny: number;
        remainingRefundableMicroCny: number;
      }>;
    };
    expect(adminList.items[0]!.status).toBe('refunded');
    expect(adminList.items[0]!.settledRefundMicroCny).toBe(40_000_000);
    expect(adminList.items[0]!.remainingRefundableMicroCny).toBe(60_000_000);

    // Buyer /check strips providerResult.raw and enforces sliding-window rate limit (429)
    const pendingOrder = env.paymentService.paymentRepo.createOrder({
      userId: env.buyerUser.id,
      walletMemberId: env.buyerWallet.id,
      provider: 'epay',
      channelMethod: 'alipay',
      orderKind: 'topup',
      planCode: 'topup_50',
      amountMicroCny: 50_000_000,
      bonusMicroCny: 0,
      currency: 'CNY',
      originalAmountMinor: 5_000,
      fxRateMicro: 1_000_000,
    });
    const firstCheck = await env.app.request(
      `http://127.0.0.1/api/payments/orders/${pendingOrder.id}/check`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: '{}',
      },
    );
    expect(firstCheck.status).toBe(200);
    const firstCheckBody = (await firstCheck.json()) as {
      providerResult: Record<string, unknown>;
    };
    expect(firstCheckBody.providerResult.raw).toBeUndefined();

    let hitCheck429 = false;
    for (let i = 0; i < 15; i += 1) {
      const r = await env.app.request(
        `http://127.0.0.1/api/payments/orders/${pendingOrder.id}/check`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://127.0.0.1',
            cookie: env.buyerCookie,
          },
          body: '{}',
        },
      );
      if (r.status === 429) {
        expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
        hitCheck429 = true;
        break;
      }
    }
    expect(hitCheck429).toBe(true);

    // Order creation sliding-window rate limit (429)
    let hitCreate429 = false;
    for (let i = 0; i < 14; i += 1) {
      const r = await env.app.request('http://127.0.0.1/api/payments/orders', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({
          provider: 'epay',
          channelMethod: 'alipay',
          orderKind: 'topup',
          planCode: 'topup_50',
        }),
      });
      if (r.status === 429) {
        expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
        hitCreate429 = true;
        break;
      }
    }
    expect(hitCreate429).toBe(true);

    // 3. BackgroundMaintenance honors settings.payments.reconciliationIntervalMinutes with >=5m lower bound
    const maint = new BackgroundMaintenance(
      env.db,
      env.repo,
      env.runtime,
      env.notifier,
    );
    expect(maint.getConfiguredReconciliationIntervalMs()).toBe(15 * 60_000);

    // Clamps below 5 minutes up to 5 minutes
    const currentPayments = env.db.getSystemSettings().payments;
    env.db.updateSystemSettings({
      payments: {
        ...currentPayments,
        reconciliationIntervalMinutes: 1,
      },
    });
    expect(maint.getConfiguredReconciliationIntervalMs()).toBe(5 * 60_000);
  });
});
