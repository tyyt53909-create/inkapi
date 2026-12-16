import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  SettlementError,
  SettlementService,
} from '../server/core/settlement-worker.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  FlashRepository,
  getWalletSpendable,
} from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v0100-m2-'));
  tempDirs.push(dir);
  return dir;
}

function setupEnv() {
  const dataDir = createTempDir();
  const config = loadConfig({ dataDir, allowInProcessLoopback: true });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    merchantOnboarding: 'approval',
    featureFlags: {
      multiHopResale: true,
      merchantSelfService: true,
      fraudArbitration3x: true,
      publicMarket: true,
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState();
  const settlement = new SettlementService(db, repo, identity);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    startedAt: Date.now(),
  });
  return { config, db, repo, identity, runtime, settlement, app };
}

function getLedgerGlobalSum(db: FlashDatabase): number {
  const row = db.raw
    .prepare('SELECT COALESCE(SUM(amount_cny), 0) AS total FROM ledger_entries')
    .get() as { total: number };
  return Math.round(Number(row.total) * 1_000_000) / 1_000_000;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.10.0 M2: merchant deposit escrow, public channel deposit gate & T+7 settlement holds', () => {
  it('keeps mch_platform T+0 instant while routing third-party earnings into merchant_pending + T+7 settlement_holds and settling after 7 days', async () => {
    const { db, repo, identity, settlement } = setupEnv();
    db.updateSystemSettings({ platformCommissionRate: 0.1 });

    // Buyer wallet with 200 CNY
    const buyerWallet = repo.createMember({
      name: 'Buyer M2',
      totalCostLimitCny: 200,
    });
    const buyerUser = await identity.createUser({
      username: 'buyer_m2',
      password: 'password123',
      role: 'user',
      walletMemberId: buyerWallet.id,
    });
    const { record: buyerKey } = repo.createApiKey({
      name: 'Buyer Key',
      memberId: buyerWallet.id,
      ownerUserId: buyerUser.id,
    });

    // Platform self-operated channel (mch_platform -> T+0 instant)
    const platformCh = repo.createChannel({
      name: 'Platform Direct',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:9999',
      apiKey: 'sk-plat',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    // Third-party merchant (default 7 days T+7, 50 CNY required deposit)
    const sellerWallet = repo.createMember({
      name: 'Seller Wallet M2',
      totalCostLimitCny: 100,
    });
    const sellerUser = await identity.createUser({
      username: 'seller_m2',
      password: 'password123',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const sellerMerchant = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Third Party Compute',
    });
    expect(sellerMerchant.settlementDelayDays).toBe(7);
    expect(sellerMerchant.requiredDepositCny).toBe(50);

    const sellerCh = repo.createChannel({
      name: 'Seller Private Test',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:9998',
      apiKey: 'sk-seller',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      ownerMerchantId: sellerMerchant.id,
      visibility: 'private',
    });

    // 1. Request on mch_platform -> T+0 instant credit to admin wallet, 0 settlement_holds
    repo.insertRequestLog({
      apiKeyId: buyerKey.id,
      channelId: platformCh.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 50,
      durationMs: 100,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 10,
    });

    const platformHolds = db.raw
      .prepare('SELECT * FROM settlement_holds WHERE merchant_id = ?')
      .all(PLATFORM_MERCHANT_ID);
    expect(platformHolds).toHaveLength(0);

    // 2. Request on third-party merchant -> 10 CNY charged (9 CNY merchant_pending + 1 CNY platform_commission)
    repo.insertRequestLog({
      apiKeyId: buyerKey.id,
      channelId: sellerCh.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 60,
      durationMs: 120,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costCny: 10,
    });

    // Seller wallet spendable must NOT include pending 9 CNY yet
    const sellerWalletBefore = repo.getMemberById(sellerWallet.id)!;
    expect(sellerWalletBefore.earnedCny).toBe(0);
    expect(getWalletSpendable(sellerWalletBefore)).toBe(100);

    const sellerMerchantBefore = identity.getMerchantById(sellerMerchant.id)!;
    expect(sellerMerchantBefore.pendingEarningCny).toBeCloseTo(9, 6);
    expect(sellerMerchantBefore.earnedTotalCny).toBeCloseTo(9, 6);
    expect(getLedgerGlobalSum(db)).toBe(0);

    // Running settleDueHolds before 7 days settles nothing
    const earlyRes = settlement.settleDueHolds(Date.now() + 6 * 86_400_000);
    expect(earlyRes.settledHolds).toBe(0);

    // If merchant is frozen, even after 8 days it must NOT settle
    identity.updateMerchant(sellerMerchant.id, { settlementFrozen: true });
    const frozenRes = settlement.settleDueHolds(Date.now() + 8 * 86_400_000);
    expect(frozenRes.settledHolds).toBe(0);

    // Unfreeze and advance 8 days -> settles 9 CNY into seller's wallet!
    identity.updateMerchant(sellerMerchant.id, { settlementFrozen: false });
    const matureRes = settlement.settleDueHolds(Date.now() + 8 * 86_400_000);
    expect(matureRes.settledHolds).toBe(1);
    expect(matureRes.settledMerchants).toBe(1);
    expect(matureRes.totalSettledCny).toBeCloseTo(9, 6);

    const sellerWalletAfter = repo.getMemberById(sellerWallet.id)!;
    expect(sellerWalletAfter.earnedCny).toBeCloseTo(9, 6);
    expect(getWalletSpendable(sellerWalletAfter)).toBeCloseTo(109, 6);

    const sellerMerchantAfter = identity.getMerchantById(sellerMerchant.id)!;
    expect(sellerMerchantAfter.pendingEarningCny).toBe(0);
    expect(getLedgerGlobalSum(db)).toBe(0);
  });

  it('enforces S4-D4 public channel deposit threshold (50 CNY default), exempts private & platform channels, and handles lock/unlock safely', async () => {
    const { db, repo, identity, settlement, app } = setupEnv();

    const sellerWallet = repo.createMember({
      name: 'Merchant Deposit Wallet',
      totalCostLimitCny: 80,
    });
    const sellerUser = await identity.createUser({
      username: 'deposit_seller',
      password: 'password123',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const merchant = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Deposit Merchant',
    });

    // 1. Platform public channel succeeds with 0 deposit
    const platRes = await app.request('/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Platform Public OK',
        providerPreset: 'custom',
        baseUrl: 'https://api.example.com/v1',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        ownerMerchantId: PLATFORM_MERCHANT_ID,
        visibility: 'public',
      }),
    });
    expect(platRes.status).toBe(201);

    // 2. Third-party PRIVATE channel succeeds with 0 deposit
    const privRes = await app.request('/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Seller Private OK',
        providerPreset: 'custom',
        baseUrl: 'https://api.example.com/v1',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        ownerMerchantId: merchant.id,
        visibility: 'private',
      }),
    });
    expect(privRes.status).toBe(201);

    // 3. Third-party PUBLIC channel without deposit is blocked (400 deposit_insufficient)
    const blockedRes = await app.request('/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Seller Public Blocked',
        providerPreset: 'custom',
        baseUrl: 'https://api.example.com/v1',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        ownerMerchantId: merchant.id,
        visibility: 'public',
      }),
    });
    expect(blockedRes.status).toBe(400);
    const blockedJson = (await blockedRes.json()) as { error: string };
    expect(blockedJson.error).toBe('deposit_insufficient');

    // 4. Lock 50 CNY deposit via API -> spendable drops from 80 to 30, locked = 50
    const lockRes = await app.request(`/api/merchants/${merchant.id}/deposit/lock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountCny: 50, note: '首次上架公开渠道质押' }),
    });
    expect(lockRes.status).toBe(200);
    const walletAfterLock = repo.getMemberById(sellerWallet.id)!;
    expect(walletAfterLock.lockedCny).toBe(50);
    expect(getWalletSpendable(walletAfterLock)).toBe(30);
    expect(getLedgerGlobalSum(db)).toBe(0);

    // Over-locking beyond remaining 30 CNY spendable fails
    expect(() =>
      settlement.lockMerchantDeposit({
        merchantId: merchant.id,
        amountCny: 31,
      }),
    ).toThrow(SettlementError);

    // 5. Now third-party PUBLIC channel creation succeeds!
    const pubRes = await app.request('/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Seller Public Ready',
        providerPreset: 'custom',
        baseUrl: 'https://api.example.com/v1',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        ownerMerchantId: merchant.id,
        visibility: 'public',
      }),
    });
    expect(pubRes.status).toBe(201);
    const pubChId = ((await pubRes.json()) as { channel: { id: string } }).channel
      .id;

    // 6. Trying to unlock deposit while public channel is enabled fails
    const unlockBlockedRes = await app.request(
      `/api/merchants/${merchant.id}/deposit/unlock`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amountCny: 10 }),
      },
    );
    expect(unlockBlockedRes.status).toBe(400);
    const unlockBlockedJson = (await unlockBlockedRes.json()) as {
      error: string;
    };
    expect(unlockBlockedJson.error).toBe('public_channel_active');

    // 7. Disable public channel -> unlock 50 CNY succeeds and restores spendable to 80
    repo.updateChannel(pubChId, { enabled: false });
    const unlockOkRes = await app.request(
      `/api/merchants/${merchant.id}/deposit/unlock`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amountCny: 50, note: '关店退保' }),
      },
    );
    expect(unlockOkRes.status).toBe(200);

    const walletAfterUnlock = repo.getMemberById(sellerWallet.id)!;
    expect(walletAfterUnlock.lockedCny).toBe(0);
    expect(getWalletSpendable(walletAfterUnlock)).toBe(80);

    // Check settlement summary API
    const summaryRes = await app.request(
      `/api/merchants/${merchant.id}/settlement-summary`,
    );
    expect(summaryRes.status).toBe(200);
    const summaryJson = (await summaryRes.json()) as {
      summary: { depositBalanceCny: number; walletSpendableCny: number };
    };
    expect(summaryJson.summary.depositBalanceCny).toBe(0);
    expect(summaryJson.summary.walletSpendableCny).toBe(80);
    expect(getLedgerGlobalSum(db)).toBe(0);
  });
});
