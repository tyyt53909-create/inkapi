import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { AlertNotifier } from '../server/core/notifier.js';
import {
  signEpayParams,
  verifyEpaySignature,
} from '../server/core/payments/epay.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { PaymentService } from '../server/core/payments/service.js';
import { buildStripeSignatureHeader } from '../server/core/payments/stripe.js';
import {
  cnyMicroToForeignMinor,
  decimalYuanToMicroCny,
} from '../server/core/payments/types.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import {
  GENERATED_REDEEM_CODE_ENTROPY_BITS,
  RedeemRepository,
  hashRedeemCode,
} from '../server/db/redeem-repo.js';
import {
  FlashRepository,
  getWalletSpendableMicro,
} from '../server/db/repositories.js';
import { FlashDatabase, LATEST_SCHEMA_VERSION } from '../server/db/sqlite.js';
import { P2A_PAYMENTS_MIGRATION_ID } from '../server/db/sqlite/migrations-p2a-payments.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-p2a-l1-'): string {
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

async function setupPaymentsEnv() {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'flash.db');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    DB_PATH: dbPath,
    FLASH_SECRET: 'p2a-l1-test-master-secret-0123456789',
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

  db.updateSystemSettings({
    observability: {
      metricsEnabled: true,
      metricsBearerToken: 'test-metrics-bearer-p2a',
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

  // Create operator & buyer users and log both in
  await identity.createUser({
    username: 'p2a_operator',
    password: 'OpPassword123!',
    role: 'operator',
  });
  const buyerWallet = repo.createMember({
    name: 'Buyer Wallet',
    totalCostLimitCny: 0,
    enforceTotalCostLimit: true,
  });
  const buyerUser = await identity.createUser({
    username: 'p2a_buyer',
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
      username: 'p2a_operator',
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
      username: 'p2a_buyer',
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
    buyerUser,
    buyerWallet,
    opCookie,
    buyerCookie,
  };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  vi.restoreAllMocks();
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

describe('Phase 2A Line 1: Plug-in Cashier (EPay + Stripe), High-Entropy Redeem Codes, Dropped-Order Console & Reconciliation Sentinel', () => {
  it('1. Migration 0013 cold-start & v12 -> v13 upgrade preserves legacy plaintext codes and enforces idempotency', () => {
    const dir = createTempDir('flash-p2a-mig-');
    const dbPath = path.join(dir, 'v12-upgrade.sqlite');

    // Cold start
    const coldDb = new FlashDatabase(dbPath);
    const firstMigrations = coldDb.listAppliedMigrations();
    expect(coldDb.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(firstMigrations.map((m) => m.id)).toContain(
      P2A_PAYMENTS_MIGRATION_ID,
    );

    // Seed a legacy plaintext redeem code (code_hash = NULL) to simulate pre-0013 state
    coldDb.raw
      .prepare(
        `INSERT INTO redeem_codes (
          id, code, code_hash, code_prefix, kind, credit_cny, max_uses, used_count,
          expires_at, enabled, note, created_by_user_id, created_at
        ) VALUES ('rdm_legacy_1', 'LEGACY-2025', NULL, '', 'credits', 15, 1, 0, NULL, 1, 'old code', NULL, ?)`,
      )
      .run(Date.now());
    coldDb.close();

    // Reopen idempotently
    const reopenDb = new FlashDatabase(dbPath);
    expect(reopenDb.listAppliedMigrations()).toEqual(firstMigrations);
    reopenDb.close();

    // Simulate v12 database: drop 0013 tables & schema_migrations entry, rewind user_version = 12
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DELETE FROM schema_migrations WHERE id = '${P2A_PAYMENTS_MIGRATION_ID}';
      DROP TABLE IF EXISTS payment_orders;
      DROP TABLE IF EXISTS payment_refunds;
      DROP TABLE IF EXISTS reconciliation_runs;
      PRAGMA user_version = 12;
    `);
    raw.close();

    const upgraded = new FlashDatabase(dbPath);
    openDbs.push(upgraded);
    expect(upgraded.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain(
      P2A_PAYMENTS_MIGRATION_ID,
    );

    // Verify legacy code row survived intact
    const legacyRow = upgraded.raw
      .prepare("SELECT code, credit_cny FROM redeem_codes WHERE id = 'rdm_legacy_1'")
      .get() as { code: string; credit_cny: number } | undefined;
    expect(legacyRow?.code).toBe('LEGACY-2025');
    expect(legacyRow?.credit_cny).toBe(15);

    // Verify unique index on (provider, external_txn_id) works
    const now = Date.now();
    upgraded.raw
      .prepare(
        `INSERT INTO payment_orders (
          id, user_id, wallet_member_id, provider, channel_method, order_kind,
          plan_code, external_txn_id, status, amount_micro_cny, bonus_micro_cny,
          currency, original_amount_minor, fx_rate_micro, paid_amount_micro_cny,
          raw_meta_json, created_at, paid_at, updated_at
        ) VALUES ('o1', 'u1', 'm1', 'epay', 'alipay', 'topup', 'topup_50', 'ext_dup_1', 'paid', 50000000, 0, 'CNY', 5000, 1000000, 50000000, '{}', ?, ?, ?)`,
      )
      .run(now, now, now);
    expect(() =>
      upgraded.raw
        .prepare(
          `INSERT INTO payment_orders (
            id, user_id, wallet_member_id, provider, channel_method, order_kind,
            plan_code, external_txn_id, status, amount_micro_cny, bonus_micro_cny,
            currency, original_amount_minor, fx_rate_micro, paid_amount_micro_cny,
            raw_meta_json, created_at, paid_at, updated_at
          ) VALUES ('o2', 'u1', 'm1', 'epay', 'alipay', 'topup', 'topup_50', 'ext_dup_1', 'paid', 50000000, 0, 'CNY', 5000, 1000000, 50000000, '{}', ?, ?, ?)`,
        )
        .run(now, now, now),
    ).toThrow(/UNIQUE constraint failed/i);
  });

  it('2. EPay end-to-end: encrypted config, MD5/RSA signature verify, amount tampering block, concurrent replay idempotency, newcomer limit & active sync', async () => {
    const env = await setupPaymentsEnv();
    const epaySecret = 'epay_md5_secret_key_987654';
    let mockQueryStatus = 0;
    let mockQueryMoney = '500.00';

    const epayMock = await startMockGateway((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/mapi.php') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 1,
            trade_no: `ep_init_${Date.now()}`,
            payurl: `${epayMock.baseUrl}/pay-page`,
            qrcode: 'https://qr.example.com/epay-test',
          }),
        );
        return;
      }
      if (url.pathname === '/api.php' && url.searchParams.get('act') === 'order') {
        const outTradeNo = url.searchParams.get('out_trade_no') ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 1,
            status: mockQueryStatus,
            out_trade_no: outTradeNo,
            trade_no: `ep_sync_${outTradeNo}`,
            money: mockQueryMoney,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    // RSA sign/verify unit check alongside MD5
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const rsaParams = { pid: '1001', out_trade_no: 'ord_rsa_1', money: '19.90' };
    const rsaSig = signEpayParams(rsaParams, privateKey, 'RSA');
    expect(verifyEpaySignature(rsaParams, rsaSig, publicKey, 'RSA')).toBe(true);
    expect(
      verifyEpaySignature({ ...rsaParams, money: '0.01' }, rsaSig, publicKey, 'RSA'),
    ).toBe(false);

    // Operator configures EPay with encrypted secret
    const cfgRes = await env.app.request(
      'http://127.0.0.1/api/payments/admin/config',
      {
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
            pid: '10086',
            key: epaySecret,
            signType: 'MD5',
            methods: ['alipay', 'wechat'],
          },
        }),
      },
    );
    expect(cfgRes.status).toBe(200);
    const cfgBody = (await cfgRes.json()) as {
      config: { epay: { hasKey: boolean; key?: string; keyEnc?: string } };
    };
    expect(cfgBody.config.epay.hasKey).toBe(true);
    expect(cfgBody.config.epay.key).toBeUndefined();
    expect(cfgBody.config.epay.keyEnc).toBeUndefined();
    // Raw DB must store AES-256-GCM ciphertext, never plaintext
    expect(env.db.getSystemSettings().payments.epay.keyEnc).toMatch(/^enc:v1:/);

    const paidHooks: string[] = [];
    env.paymentService.onOrderPaid(({ order }) => {
      paidHooks.push(order.id);
    });

    // Buyer creates ¥9.9 newcomer order
    const order99Res = await env.app.request(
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
          planCode: 'topup_newcomer_9_9',
        }),
      },
    );
    expect(order99Res.status).toBe(201);
    const { order: order99, checkout: checkout99 } = (await order99Res.json()) as {
      order: { id: string; amountMicroCny: number; bonusMicroCny: number };
      checkout: { checkoutUrl: string; qrCodeUrl: string };
    };
    expect(order99.amountMicroCny).toBe(9_900_000);
    expect(order99.bonusMicroCny).toBe(0);
    expect(checkout99.qrCodeUrl).toBe('https://qr.example.com/epay-test');

    // A. Tampered signature must be rejected (400) and audited
    const badSigRes = await env.app.request(
      `http://127.0.0.1/api/webhooks/payments/epay?pid=10086&trade_no=ep_txn_1&out_trade_no=${order99.id}&type=alipay&money=9.90&trade_status=TRADE_SUCCESS&sign=deadbeefdeadbeefdeadbeefdeadbeef&sign_type=MD5`,
    );
    expect(badSigRes.status).toBe(400);

    // B. Valid signature but tampered amount (0.01 instead of 9.90) MUST be blocked!
    const tamperedParams: Record<string, string> = {
      pid: '10086',
      trade_no: 'ep_txn_tamper',
      out_trade_no: order99.id,
      type: 'alipay',
      money: '0.01',
      trade_status: 'TRADE_SUCCESS',
    };
    tamperedParams.sign = signEpayParams(tamperedParams, epaySecret, 'MD5');
    tamperedParams.sign_type = 'MD5';
    const tamperRes = await env.app.request(
      `http://127.0.0.1/api/webhooks/payments/epay?${new URLSearchParams(tamperedParams).toString()}`,
    );
    expect(tamperRes.status).toBe(400);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(0);

    // C. Valid EPay webhook + 5x concurrent replay -> strictly idempotent, credited ONCE!
    const validParams: Record<string, string> = {
      pid: '10086',
      trade_no: 'ep_txn_99_ok',
      out_trade_no: order99.id,
      type: 'alipay',
      money: '9.90',
      trade_status: 'TRADE_SUCCESS',
    };
    validParams.sign = signEpayParams(validParams, epaySecret, 'MD5');
    validParams.sign_type = 'MD5';
    const validUrl = `http://127.0.0.1/api/webhooks/payments/epay?${new URLSearchParams(validParams).toString()}`;

    const replayResponses = await Promise.all(
      Array.from({ length: 5 }, () => env.app.request(validUrl)),
    );
    for (const r of replayResponses) {
      expect(r.status).toBe(200);
      expect(await r.text()).toBe('success');
    }

    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(9_900_000);
    expect(paidHooks).toEqual([order99.id]);

    // D. Newcomer ¥9.9 pack cannot be purchased a 2nd time (409)
    const secondNewcomerRes = await env.app.request(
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
          channelMethod: 'wechat',
          orderKind: 'topup',
          planCode: 'topup_newcomer_9_9',
        }),
      },
    );
    expect(secondNewcomerRes.status).toBe(409);

    // E. ¥500 tiered bonus order (5% = 25 CNY bonus) settled via active provider sync
    const order500Res = await env.app.request(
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
          channelMethod: 'wxpay',
          orderKind: 'topup',
          planCode: 'topup_500',
        }),
      },
    );
    expect(order500Res.status).toBe(201);
    const { order: order500 } = (await order500Res.json()) as {
      order: { id: string; amountMicroCny: number; bonusMicroCny: number };
    };
    expect(order500.amountMicroCny).toBe(500_000_000);
    expect(order500.bonusMicroCny).toBe(25_000_000);

    mockQueryStatus = 1;
    mockQueryMoney = '500.00';
    const syncRes = await env.app.request(
      `http://127.0.0.1/api/payments/admin/orders/${order500.id}/sync`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.opCookie,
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

    // Wallet should now hold 9.9 + 500 + 25 = 534.9 CNY = 534,900,000 micro-CNY
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(534_900_000);
    expect(decimalYuanToMicroCny('534.90')).toBe(534_900_000);
  });

  it('3. Stripe end-to-end: rawBody HMAC-SHA256 signature, ±300s replay guard, original minor/currency lock, refund & dispute atomic clawback + hooks', async () => {
    const env = await setupPaymentsEnv();
    const stripeSk = 'sk_test_p2a_1234567890';
    const stripeWhSec = 'whsec_p2a_secret_abcdef';
    const lockedFxMicro = 7_200_000;

    const stripeMock = await startMockGateway((req, res) => {
      if (req.url === '/v1/checkout/sessions' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'cs_test_001',
            url: 'https://checkout.stripe.com/c/pay/cs_test_001',
            payment_intent: 'pi_test_001',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });

    const cfgRes = await env.app.request(
      'http://127.0.0.1/api/payments/admin/config',
      {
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
            publishableKey: 'pk_test_123',
            secretKey: stripeSk,
            webhookSecret: stripeWhSec,
            defaultCurrency: 'usd',
            fxRateMicro: lockedFxMicro,
          },
        }),
      },
    );
    expect(cfgRes.status).toBe(200);

    const paidEvents: string[] = [];
    const reversedEvents: Array<{ orderId: string; kind: string; clawback: number }> = [];
    env.paymentService.onOrderPaid(({ order }) => paidEvents.push(order.id));
    env.paymentService.onOrderReversed(({ order, refund }) =>
      reversedEvents.push({
        orderId: order.id,
        kind: refund.kind,
        clawback: refund.refundMicroCny + refund.bonusClawbackMicroCny,
      }),
    );

    // ¥19.9 rejected on Stripe (min ¥50)
    const minReject = await env.app.request(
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
          planCode: 'topup_19_9',
        }),
      },
    );
    expect(minReject.status).toBe(400);

    // Create ¥500 topup order on Stripe (5% bonus = 25 CNY)
    const createRes = await env.app.request(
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
    expect(createRes.status).toBe(201);
    const { order } = (await createRes.json()) as {
      order: {
        id: string;
        currency: string;
        originalAmountMinor: number;
        fxRateMicro: number;
        amountMicroCny: number;
        bonusMicroCny: number;
      };
    };
    const expectedUsdCents = cnyMicroToForeignMinor(500_000_000, lockedFxMicro);
    expect(order.currency).toBe('USD');
    expect(order.fxRateMicro).toBe(lockedFxMicro);
    expect(order.originalAmountMinor).toBe(expectedUsdCents);

    const nowSec = Math.floor(Date.now() / 1000);
    // Deliberately include unusual whitespace to prove verification uses RAW unparsed body
    const paidPayloadRaw = `{\n  "id": "evt_paid_1",\n  "type": "checkout.session.completed",\n  "data": { "object": {\n    "id": "cs_test_001",\n    "payment_status": "paid",\n    "payment_intent": "pi_stripe_500_ok",\n    "client_reference_id": "${order.id}",\n    "currency": "usd",\n    "amount_total": ${expectedUsdCents},\n    "metadata": { "order_id": "${order.id}" }\n  } }\n}`;

    // A. Replay attack with expired timestamp (400s old > 300s window) -> 400
    const staleSig = buildStripeSignatureHeader(
      paidPayloadRaw,
      stripeWhSec,
      nowSec - 400,
    );
    const staleRes = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': staleSig,
        },
        body: paidPayloadRaw,
      },
    );
    expect(staleRes.status).toBe(400);

    // B. Tampered whitespace/body against valid signature -> 400
    const goodSig = buildStripeSignatureHeader(paidPayloadRaw, stripeWhSec, nowSec);
    const mutatedBodyRes = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': goodSig,
        },
        body: paidPayloadRaw + ' ',
      },
    );
    expect(mutatedBodyRes.status).toBe(400);

    // C. Original minor amount mismatch (1 cent short) -> 400
    const shortPayload = JSON.stringify({
      id: 'evt_short_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_001',
          payment_status: 'paid',
          payment_intent: 'pi_short',
          client_reference_id: order.id,
          currency: 'usd',
          amount_total: expectedUsdCents - 1,
          metadata: { order_id: order.id },
        },
      },
    });
    const shortRes = await env.app.request(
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
    expect(shortRes.status).toBe(400);

    // D. Valid checkout.session.completed + idempotent replay
    const okRes1 = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': goodSig,
        },
        body: paidPayloadRaw,
      },
    );
    expect(okRes1.status).toBe(200);
    const okRes2 = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': goodSig,
        },
        body: paidPayloadRaw,
      },
    );
    expect(okRes2.status).toBe(200);
    expect((await okRes2.json()).alreadyPaid).toBe(true);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(525_000_000);
    expect(paidEvents).toEqual([order.id]);

    // E. Partial refund via charge.refunded (50% of USD cents -> claws back 50% principal + 50% bonus)
    const halfCents = Math.floor(expectedUsdCents / 2);
    const refundPayload = JSON.stringify({
      id: 'evt_ref_1',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_test_1',
          payment_intent: 'pi_stripe_500_ok',
          currency: 'usd',
          amount_refunded: halfCents,
          metadata: { order_id: order.id },
          refunds: {
            data: [{ id: 're_stripe_half_1', amount: halfCents, reason: 'requested_by_customer' }],
          },
        },
      },
    });
    const refRes = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': buildStripeSignatureHeader(
            refundPayload,
            stripeWhSec,
            nowSec,
          ),
        },
        body: refundPayload,
      },
    );
    expect(refRes.status).toBe(200);
    const refBody = (await refRes.json()) as { reversed: boolean };
    expect(refBody.reversed).toBe(true);

    // Replay same refund webhook -> safe idempotent 200
    const refReplay = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': buildStripeSignatureHeader(
            refundPayload,
            stripeWhSec,
            nowSec,
          ),
        },
        body: refundPayload,
      },
    );
    expect(refReplay.status).toBe(200);
    expect((await refReplay.json()).alreadyProcessed).toBe(true);

    // F. Remaining balance disputed via charge.dispute.created -> full remaining clawback + status='disputed'
    // First simulate user spending 200 CNY (leaving ~62.5 CNY < remaining ~262.5 CNY dispute clawback,
    // verifying overflow debt lands safely in negative earned_cny without making total_cost_limit_cny < 0!)
    env.repo.adjustMemberUsageWithRecord(env.buyerWallet.id, {
      addUsedCostCny: 200,
      note: 'simulated usage before dispute',
    });

    const disputePayload = JSON.stringify({
      id: 'evt_dp_1',
      type: 'charge.dispute.created',
      data: {
        object: {
          id: 'dp_stripe_1',
          payment_intent: 'pi_stripe_500_ok',
          currency: 'usd',
          amount: expectedUsdCents,
          reason: 'fraudulent',
          metadata: { order_id: order.id },
        },
      },
    });
    const dpRes = await env.app.request(
      'http://127.0.0.1/api/webhooks/payments/stripe',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': buildStripeSignatureHeader(
            disputePayload,
            stripeWhSec,
            nowSec,
          ),
        },
        body: disputePayload,
      },
    );
    expect(dpRes.status).toBe(200);

    const updatedOrder = env.paymentService.paymentRepo.getOrderById(order.id)!;
    expect(updatedOrder.status).toBe('disputed');
    const walletAfterDispute = env.repo.getMemberById(env.buyerWallet.id)!;
    // Total limit MUST stay >= 0 (never turned into unlimited null), spendable = -200 CNY debt!
    expect(walletAfterDispute.totalCostLimitCny).toBeGreaterThanOrEqual(0);
    expect(getWalletSpendableMicro(walletAfterDispute)).toBe(-200_000_000);
    expect(reversedEvents).toHaveLength(2);
    expect(reversedEvents[1]!.kind).toBe('dispute');

    // All 3 financial invariants must remain 100% balanced after partial refund + usage + dispute!
    const recon = runLedgerReconciliationCheck({ db: env.db, trigger: 'manual' });
    expect(recon.allOk).toBe(true);
    expect(recon.run.diffMicroCny).toBe(0);
  });

  it('4. High-entropy >=128-bit hashed redeem codes + legacy plaintext compatibility + brute-force rate limiting', async () => {
    const env = await setupPaymentsEnv();
    expect(GENERATED_REDEEM_CODE_ENTROPY_BITS).toBeGreaterThanOrEqual(128);

    // 1. Issue high-entropy code via operator route
    const issueRes = await env.app.request('http://127.0.0.1/api/redeem-codes', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: env.opCookie,
      },
      body: JSON.stringify({
        kind: 'credits',
        count: 1,
        creditCny: 25,
        maxUses: 1,
        note: '高熵测试卡密',
      }),
    });
    expect(issueRes.status).toBe(201);
    const issueBody = (await issueRes.json()) as {
      codes: Array<{ id: string; code: string; codePrefix: string; isHashed: boolean }>;
      oneTimePlaintext: boolean;
    };
    expect(issueBody.oneTimePlaintext).toBe(true);
    const issued = issueBody.codes[0]!;
    expect(issued.isHashed).toBe(true);
    expect(issued.code).toMatch(/^FS(?:-[2-9A-HJ-NP-Z]{4}){7}$/);

    // Verify DB stores ONLY SHA-256 hash + masked prefix, NEVER plaintext
    const rawRow = env.db.raw
      .prepare('SELECT code, code_hash, code_prefix FROM redeem_codes WHERE id = ?')
      .get(issued.id) as {
      code: string;
      code_hash: string;
      code_prefix: string;
    };
    expect(rawRow.code).not.toBe(issued.code);
    expect(rawRow.code).toContain('hashed:');
    expect(rawRow.code_hash).toBe(hashRedeemCode(issued.code));
    expect(rawRow.code_prefix).toBe(issued.codePrefix);
    expect(rawRow.code_prefix).not.toBe(issued.code);

    // Subsequent list endpoint must NOT expose plaintext
    const listRes = await env.app.request('http://127.0.0.1/api/redeem-codes', {
      headers: { cookie: env.opCookie },
    });
    const listBody = (await listRes.json()) as {
      items: Array<{ id: string; code: string }>;
    };
    expect(listBody.items.find((x) => x.id === issued.id)?.code).toBe(
      issued.codePrefix,
    );

    // 2. Buyer redeems high-entropy code (case-insensitive)
    const redeemHighRes = await env.app.request(
      'http://127.0.0.1/api/me/redeem',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({ code: issued.code.toLowerCase() }),
      },
    );
    expect(redeemHighRes.status).toBe(200);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(25_000_000);

    // Verify redeem_code_usages also never stores plaintext
    const usageRow = env.db.raw
      .prepare('SELECT code_snapshot FROM redeem_code_usages WHERE code_id = ?')
      .get(issued.id) as { code_snapshot: string };
    expect(usageRow.code_snapshot).toBe(issued.codePrefix);

    // 3. Seed legacy plaintext code (code_hash = NULL) and verify 100% smooth redemption
    env.db.raw
      .prepare(
        `INSERT INTO redeem_codes (
          id, code, code_hash, code_prefix, kind, credit_cny, max_uses, used_count,
          expires_at, enabled, note, created_by_user_id, created_at
        ) VALUES ('rdm_old_plain', 'FS-OLD1-OLD2', NULL, '', 'credits', 10, 1, 0, NULL, 1, 'legacy', NULL, ?)`,
      )
      .run(Date.now());

    const redeemLegacyRes = await env.app.request(
      'http://127.0.0.1/api/me/redeem',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({ code: 'fs-old1-old2' }),
      },
    );
    expect(redeemLegacyRes.status).toBe(200);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(35_000_000);

    // 4. Brute-force protection: repeated wrong guesses trigger 429 with retry-after
    let hit429 = false;
    for (let i = 0; i < 12; i += 1) {
      const badRes = await env.app.request('http://127.0.0.1/api/me/redeem', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.buyerCookie,
        },
        body: JSON.stringify({ code: `FS-WRONG-${String(i).padStart(4, '0')}` }),
      });
      if (badRes.status === 429) {
        expect(Number(badRes.headers.get('retry-after'))).toBeGreaterThan(0);
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
  });

  it('5. Dropped-order admin search, CAS manual reconcile with security audit, hourly sentinel, drift detection & Prometheus /metrics', async () => {
    const env = await setupPaymentsEnv();

    // Seed a dropped pending order and an expired order directly in payment_orders
    const droppedPending = env.paymentService.paymentRepo.createOrder({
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

    const planOrder = env.paymentService.paymentRepo.createOrder({
      userId: env.buyerUser.id,
      walletMemberId: env.buyerWallet.id,
      provider: 'epay',
      channelMethod: 'wechat',
      orderKind: 'plan',
      planCode: 'plan_coding_pro',
      amountMicroCny: 149_000_000,
      bonusMicroCny: 0,
      currency: 'CNY',
      originalAmountMinor: 14_900,
      fxRateMicro: 1_000_000,
    });
    env.paymentService.paymentRepo.updateOrderStatus(
      planOrder.id,
      'expired',
      Date.now(),
      ['pending'],
    );

    // Search admin orders by status=pending & provider=epay
    const searchRes = await env.app.request(
      `http://127.0.0.1/api/payments/admin/orders?status=pending&provider=epay&q=${droppedPending.id}`,
      { headers: { cookie: env.opCookie } },
    );
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      items: Array<{ id: string }>;
      total: number;
    };
    expect(searchBody.total).toBe(1);
    expect(searchBody.items[0]!.id).toBe(droppedPending.id);

    // Manual reconcile dropped pending order (idempotent on repeat!)
    const rec1 = await env.app.request(
      `http://127.0.0.1/api/payments/admin/orders/${droppedPending.id}/reconcile`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.opCookie,
        },
        body: JSON.stringify({
          externalTxnId: 'alipay_manual_txn_100',
          note: '核对支付宝账单补单',
        }),
      },
    );
    expect(rec1.status).toBe(200);
    expect((await rec1.json()).settled).toBe(true);

    const rec2 = await env.app.request(
      `http://127.0.0.1/api/payments/admin/orders/${droppedPending.id}/reconcile`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.opCookie,
        },
        body: JSON.stringify({
          externalTxnId: 'alipay_manual_txn_100',
          note: '重复提交应幂等',
        }),
      },
    );
    expect(rec2.status).toBe(200);
    expect((await rec2.json()).alreadyPaid).toBe(true);

    // Reusing the same externalTxnId on another order MUST fail with 409!
    const dupExtRes = await env.app.request(
      `http://127.0.0.1/api/payments/admin/orders/${planOrder.id}/reconcile`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.opCookie,
        },
        body: JSON.stringify({
          externalTxnId: 'alipay_manual_txn_100',
        }),
      },
    );
    expect(dupExtRes.status).toBe(409);

    // Manual reconcile expired plan order with unique txn id succeeds and keeps wallet balance unchanged (100 CNY)
    const planRec = await env.app.request(
      `http://127.0.0.1/api/payments/admin/orders/${planOrder.id}/reconcile`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.opCookie,
        },
        body: JSON.stringify({
          externalTxnId: 'wx_manual_plan_149',
          note: '掉单月卡补单',
        }),
      },
    );
    expect(planRec.status).toBe(200);
    expect(
      getWalletSpendableMicro(env.repo.getMemberById(env.buyerWallet.id)!),
    ).toBe(100_000_000);

    // Security audit log must have recorded manual reconcile
    const audits = env.db.listSecurityAuditLogs(50);
    expect(
      audits.some(
        (a) =>
          a.action === 'payment_order_manual_reconciled' &&
          a.targetId === droppedPending.id,
      ),
    ).toBe(true);

    // Run hourly sentinel via API AND BackgroundMaintenance pass
    const checkRes = await env.app.request(
      'http://127.0.0.1/api/payments/admin/reconcile-check',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: env.opCookie,
        },
        body: '{}',
      },
    );
    expect(checkRes.status).toBe(200);
    const checkBody = (await checkRes.json()) as {
      allOk: boolean;
      run: {
        ledgerZeroSumOk: boolean;
        walletInvariantOk: boolean;
        paymentLedgerMatchOk: boolean;
        diffMicroCny: number;
      };
    };
    expect(checkBody.allOk).toBe(true);
    expect(checkBody.run.ledgerZeroSumOk).toBe(true);
    expect(checkBody.run.walletInvariantOk).toBe(true);
    expect(checkBody.run.paymentLedgerMatchOk).toBe(true);
    expect(checkBody.run.diffMicroCny).toBe(0);

    // Verify /metrics exposes the 3 required reconciliation gauges cleanly
    const metricsOkRes = await env.app.request('http://127.0.0.1/metrics', {
      headers: { authorization: 'Bearer test-metrics-bearer-p2a' },
    });
    expect(metricsOkRes.status).toBe(200);
    const metricsOkText = await metricsOkRes.text();
    expect(metricsOkText).toContain('flash_studio_reconciliation_ok 1');
    expect(metricsOkText).toContain(
      'flash_studio_reconciliation_diff_micro_cny 0',
    );
    expect(metricsOkText).toMatch(
      /flash_studio_reconciliation_last_run_seconds [1-9]\d+/,
    );

    // Inject intentional ledger drift and verify BackgroundMaintenance sentinel catches it,
    // logs security audit, notifies AlertNotifier, and flips /metrics!
    const notifySpy = vi.spyOn(env.notifier, 'notify');
    env.db.raw
      .prepare(
        `INSERT INTO ledger_entries (
          id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note
        ) VALUES ('led_corrupt_1', ?, NULL, 'wallet', ?, 'adjust', 1.234567, NULL, 0, 'injected drift')`,
      )
      .run(Date.now(), env.buyerWallet.id);

    const maint = new BackgroundMaintenance(
      env.db,
      env.repo,
      env.runtime,
      env.notifier,
    );
    const driftPass = maint.runLedgerReconciliationPass();
    expect(driftPass.allOk).toBe(false);
    expect(driftPass.diffMicroCny).toBeGreaterThan(0);
    expect(notifySpy).toHaveBeenCalledTimes(1);

    const driftAudits = env.db.listSecurityAuditLogs(10);
    expect(
      driftAudits.some((a) => a.action === 'reconciliation_drift_detected'),
    ).toBe(true);

    const metricsDriftRes = await env.app.request('http://127.0.0.1/metrics', {
      headers: { authorization: 'Bearer test-metrics-bearer-p2a' },
    });
    const metricsDriftText = await metricsDriftRes.text();
    expect(metricsDriftText).toContain('flash_studio_reconciliation_ok 0');
    expect(metricsDriftText).toMatch(
      /flash_studio_reconciliation_diff_micro_cny [1-9]\d+/,
    );
  });
});
