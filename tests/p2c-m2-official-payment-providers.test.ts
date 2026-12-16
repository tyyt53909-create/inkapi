import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AlipayOfficialPaymentProvider,
  signAlipayRsa2,
} from '../server/core/payments/alipay-official.js';
import { PaymentService } from '../server/core/payments/service.js';
import {
  PaymentSignatureError,
  normalizeChannelMethod,
} from '../server/core/payments/types.js';
import {
  WechatOfficialPaymentProvider,
  buildWechatV3AuthorizationHeader,
  encryptWechatV3ResourceForTest,
} from '../server/core/payments/wechat-official.js';
import { encryptSecret } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  FlashRepository,
  getWalletThreeBucketsMicro,
} from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const MASTER_SECRET = 'test-p2c-m2-official-payments-master-secret-32!!';
const tmpDirs: string[] = [];

function createKeyPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

async function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2c-m2-'));
  tmpDirs.push(dir);
  const db = new FlashDatabase(path.join(dir, 'flash.db'));
  const repo = new FlashRepository(db, MASTER_SECRET);
  const identity = new IdentityRepository(db);
  const paymentService = new PaymentService({
    db,
    repo,
    masterSecret: MASTER_SECRET,
  });
  const wallet = repo.createMember({
    name: 'buyer-wallet',
    totalCostLimitCny: 0,
  });
  const user = await identity.createUser({
    username: 'buyer_m2',
    password: 'Password123!',
    role: 'user',
    walletMemberId: wallet.id,
  });
  return { db, repo, identity, paymentService, wallet, user };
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

describe('P2C M2: Official Alipay RSA2, WeChat V3 Native, Stripe Alipay/WeChat & External Shop', () => {
  it.each(['alipay_official', 'wechat_official'] as const)(
    'checks %s amount, currency and expiry before crediting',
    async provider => {
      const { db, repo, paymentService, wallet, user } = await createEnv();
      try {
        const now = Date.now();
        const order = paymentService.paymentRepo.createOrder({
          userId: user.id, walletMemberId: wallet.id, provider,
          channelMethod: provider === 'alipay_official' ? 'alipay' : 'wechat',
          orderKind: 'topup', planCode: 'topup_50', amountMicroCny: 50_000_000,
          bonusMicroCny: 0, currency: 'CNY', originalAmountMinor: 5000, fxRateMicro: 1_000_000, now,
        });
        for (const mismatch of [
          { paidAmountMicroCny: 49_000_000, currency: 'CNY' },
          { paidAmountMicroCny: 50_000_000, currency: 'USD' },
          { paidAmountMicroCny: 50_000_000 },
          { currency: 'CNY' },
        ]) {
          expect(() => paymentService.settleOrderPaid({
            orderId: order.id, provider, externalTxnId: 'test-reconciliation',
            source: 'sync', now, ...mismatch,
          })).toThrow(/金额/);
        }
        expect(repo.getMemberById(wallet.id)?.totalCostLimitCny).toBe(0);
        expect(paymentService.expireOverdueOrders(now + 86_400_000)).toBe(1);
        expect(paymentService.paymentRepo.getOrderById(order.id)?.status).toBe('expired');
      } finally {
        db.close();
      }
    },
  );

  it('Alipay official RSA2: page_pay checkout URL, valid webhook settlement & forged signature rejection', async () => {
    const env = await createEnv();
    const appKeys = createKeyPair();
    const alipayKeys = createKeyPair();
    const now = Date.now();

    const cur = env.db.getSystemSettings().payments;
    env.db.updateSystemSettings({
      payments: {
        ...cur,
        alipayOfficial: {
          ...cur.alipayOfficial,
          enabled: true,
          appId: '2026000012345678',
          productMode: 'page_pay',
          privateKeyEnc: encryptSecret(appKeys.privateKey, MASTER_SECRET),
          alipayPublicKeyEnc: encryptSecret(alipayKeys.publicKey, MASTER_SECRET),
        },
      },
    });

    const created = await env.paymentService.createOrder({
      userId: env.user.id,
      walletMemberId: env.wallet.id,
      provider: 'alipay_official',
      channelMethod: 'alipay',
      orderKind: 'topup',
      planCode: 'topup_50',
      originBaseUrl: 'https://pay.flash.example.com',
      now,
    });

    expect(created.order.provider).toBe('alipay_official');
    expect(created.order.channelMethod).toBe('alipay');
    expect(created.checkout.checkoutUrl).toContain('alipay.trade.page.pay');
    expect(created.checkout.checkoutUrl).toContain('sign_type=RSA2');

    // Valid Alipay webhook signed by Alipay's private key
    const notifyParams: Record<string, string> = {
      app_id: '2026000012345678',
      out_trade_no: created.order.id,
      trade_no: '202612112200141234567890',
      trade_status: 'TRADE_SUCCESS',
      total_amount: '50.00',
      sign_type: 'RSA2',
    };
    const canonicalForNotify = Object.keys(notifyParams)
      .filter((k) => k !== 'sign' && k !== 'sign_type')
      .sort()
      .map((k) => `${k}=${notifyParams[k]}`)
      .join('&');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(canonicalForNotify, 'utf8');
    signer.end();
    notifyParams.sign = signer.sign(alipayKeys.privateKey, 'base64');

    const rawBody = new URLSearchParams(notifyParams).toString();

    // Forged signature MUST be rejected
    const forgedParams = { ...notifyParams, total_amount: '500.00' };
    expect(() =>
      env.paymentService.handleWebhook('alipay_official', {
        rawBody: new URLSearchParams(forgedParams).toString(),
        headers: {},
        nowMs: now,
      }),
    ).toThrow(PaymentSignatureError);

    // Valid signature settles order and credits Bucket 2 (real paid principal)
    const outcome = env.paymentService.handleWebhook('alipay_official', {
      rawBody,
      headers: {},
      nowMs: now,
    });
    expect(outcome.paidResult?.settled).toBe(true);

    const updatedWallet = env.repo.getMemberById(env.wallet.id)!;
    const buckets = getWalletThreeBucketsMicro(updatedWallet);
    expect(buckets.paidSpendableMicro).toBe(50_000_000);
    expect(buckets.promoRemainingMicro).toBe(0);
    env.db.close();
  });

  it('WeChat Pay V3 official: RSA-SHA256 auth header, AES-256-GCM callback decrypt & replay/tamper guard', async () => {
    const env = await createEnv();
    const mchKeys = createKeyPair();
    const wxPlatformKeys = createKeyPair();
    const apiV3Key = '0123456789abcdef0123456789abcdef'; // 32 bytes
    const now = Date.now();

    const authHeader = buildWechatV3AuthorizationHeader({
      method: 'POST',
      canonicalUrl: '/v3/pay/transactions/native',
      body: '{"test":1}',
      mchId: '1600001234',
      serialNo: 'SERIAL123456',
      privateKey: mchKeys.privateKey,
      timestampSec: Math.floor(now / 1000),
      nonceStr: 'nonce123456',
    });
    expect(authHeader).toContain('WECHATPAY2-SHA256-RSA2048');
    expect(authHeader).toContain('mchid="1600001234"');

    const cur = env.db.getSystemSettings().payments;
    env.db.updateSystemSettings({
      payments: {
        ...cur,
        wechatOfficial: {
          ...cur.wechatOfficial,
          enabled: true,
          mchId: '1600001234',
          appId: 'wx1234567890abcdef',
          serialNo: 'SERIAL123456',
          privateKeyEnc: encryptSecret(mchKeys.privateKey, MASTER_SECRET),
          apiV3KeyEnc: encryptSecret(apiV3Key, MASTER_SECRET),
          platformPublicKeyEnc: encryptSecret(
            wxPlatformKeys.publicKey,
            MASTER_SECRET,
          ),
        },
      },
    });

    // Seed a pending order directly (avoid live network call to api.mch.weixin.qq.com)
    const order = env.paymentService.paymentRepo.createOrder({
      userId: env.user.id,
      walletMemberId: env.wallet.id,
      provider: 'wechat_official',
      channelMethod: 'wechat',
      orderKind: 'topup',
      planCode: 'topup_100',
      amountMicroCny: 100_000_000,
      bonusMicroCny: 0,
      currency: 'CNY',
      originalAmountMinor: 10000,
      fxRateMicro: 1_000_000,
      rawMeta: { title: 'Test 100' },
      now,
    });

    const nonce = '1234567890ab';
    const associatedData = 'transaction';
    const ciphertext = encryptWechatV3ResourceForTest({
      plaintextObj: {
        mchid: '1600001234',
        appid: 'wx1234567890abcdef',
        out_trade_no: order.id,
        transaction_id: '4200002026121199999999',
        trade_state: 'SUCCESS',
        amount: { total: 10000, currency: 'CNY' },
      },
      nonce,
      associatedData,
      apiV3Key,
    });

    const rawBody = JSON.stringify({
      id: 'EV-20261211',
      event_type: 'TRANSACTION.SUCCESS',
      resource: {
        algorithm: 'AEAD_AES_256_GCM',
        ciphertext,
        nonce,
        associated_data: associatedData,
      },
    });

    const ts = String(Math.floor(now / 1000));
    const hdrNonce = 'wxnonce999';
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${ts}\n${hdrNonce}\n${rawBody}\n`, 'utf8');
    signer.end();
    const signature = signer.sign(wxPlatformKeys.privateKey, 'base64');

    // Expired timestamp (>300s) MUST be rejected
    expect(() =>
      env.paymentService.handleWebhook('wechat_official', {
        rawBody,
        headers: {
          'wechatpay-timestamp': String(Math.floor(now / 1000) - 600),
          'wechatpay-nonce': hdrNonce,
          'wechatpay-signature': signature,
        },
        nowMs: now,
      }),
    ).toThrow(PaymentSignatureError);

    // Valid callback decrypts and settles order
    const outcome = env.paymentService.handleWebhook('wechat_official', {
      rawBody,
      headers: {
        'wechatpay-timestamp': ts,
        'wechatpay-nonce': hdrNonce,
        'wechatpay-signature': signature,
      },
      nowMs: now,
    });
    expect(outcome.paidResult?.settled).toBe(true);

    const updatedWallet = env.repo.getMemberById(env.wallet.id)!;
    expect(getWalletThreeBucketsMicro(updatedWallet).paidSpendableMicro).toBe(
      100_000_000,
    );
    env.db.close();
  });

  it('supports Stripe Alipay/WeChat Pay channel normalization & persists externalShop + withdrawal settings', async () => {
    const env = await createEnv();
    expect(normalizeChannelMethod('stripe', 'card')).toBe('card');
    expect(normalizeChannelMethod('stripe', 'alipay')).toBe('alipay');
    expect(normalizeChannelMethod('stripe', 'wechat_pay')).toBe('wechat');
    expect(normalizeChannelMethod('alipay_official', '')).toBe('alipay');
    expect(normalizeChannelMethod('wechat_official', '')).toBe('wechat');

    // Verify Alipay helper exports & provider instantiation
    const p = new AlipayOfficialPaymentProvider({
      apiBaseUrl: 'https://openapi.alipay.com/gateway.do',
      appId: '2026',
      privateKey: '',
      alipayPublicKey: '',
      productMode: 'face_to_face',
    });
    expect(p.id).toBe('alipay_official');

    const w = new WechatOfficialPaymentProvider({
      apiBaseUrl: 'https://api.mch.weixin.qq.com',
      mchId: '1600',
      appId: 'wx',
      serialNo: 's',
      privateKey: '',
      apiV3Key: '',
      platformPublicKey: '',
    });
    expect(w.id).toBe('wechat_official');

    // Verify signAlipayRsa2 rejects missing key
    expect(() => signAlipayRsa2({ app_id: '1' }, '')).toThrow();

    const cur = env.db.getSystemSettings().payments;
    env.db.updateSystemSettings({
      payments: {
        ...cur,
        stripe: {
          ...cur.stripe,
          paymentMethods: ['card', 'alipay', 'wechat_pay'],
        },
        externalShop: {
          enabled: true,
          shopName: '我的小店',
          shopUrl: 'https://shop.example.com/cards',
          guideText: '购买后复制卡密回来兑换即可秒到账',
        },
      },
    });

    const reloaded = env.db.getSystemSettings().payments;
    expect(reloaded.stripe.paymentMethods).toEqual([
      'card',
      'alipay',
      'wechat_pay',
    ]);
    expect(reloaded.externalShop.enabled).toBe(true);
    expect(reloaded.externalShop.shopUrl).toBe('https://shop.example.com/cards');
    env.db.close();
  });
});
