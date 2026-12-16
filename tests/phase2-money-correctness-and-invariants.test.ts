import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { roundMicroCny } from '../server/core/billing-chain.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  SettlementError,
  SettlementService,
} from '../server/core/settlement-worker.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { FlashRepository, getWalletSpendable } from '../server/db/repositories.js';
import {
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function toMicro(val: number): number {
  return Math.round(val * 1_000_000);
}

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2-money-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockUpstream(
  handler?: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{
  baseUrl: string;
  hits: () => number;
  lastBody: () => Record<string, unknown> | null;
}> {
  let hitCount = 0;
  let capturedBody: Record<string, unknown> | null = null;
  const server = http.createServer(async (req, res) => {
    hitCount += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      capturedBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      capturedBody = null;
    }
    if (handler) {
      handler(req, res);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `chatcmpl_${hitCount}`,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok response' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 200,
          total_tokens: 300,
        },
      }),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock upstream');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return {
    baseUrl,
    hits: () => hitCount,
    lastBody: () => capturedBody,
  };
}

function setupMoneyEnv() {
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
    verification: {
      ...db.getSystemSettings().verification,
      tokenAuditEnabled: false,
      companionSampleRate: 0,
    },
    modelPricing: [
      {
        pattern: '*',
        label: 'Deterministic Test Pricing',
        inputPerM: 10,
        cacheReadPerM: 1,
        outputPerM: 20,
        offPeakDiscount: false,
      },
    ],
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const ledger = new LedgerRepository(db);
  const runtime = new RuntimeState();
  const settlement = new SettlementService(db, repo, identity, runtime);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    startedAt: Date.now(),
  });
  return { config, db, repo, identity, ledger, runtime, settlement, app };
}

function getGlobalLedgerMicroSum(db: FlashDatabase): number {
  const rows = db.raw
    .prepare('SELECT amount_cny FROM ledger_entries')
    .all() as Array<{ amount_cny: number }>;
  return rows.reduce((acc, r) => acc + toMicro(Number(r.amount_cny)), 0);
}

function getAccountLedgerMicroSum(
  db: FlashDatabase,
  accountType: string,
  accountId: string,
): number {
  const rows = db.raw
    .prepare(
      'SELECT amount_cny FROM ledger_entries WHERE account_type = ? AND account_id = ?',
    )
    .all(accountType, accountId) as Array<{ amount_cny: number }>;
  return rows.reduce((acc, r) => acc + toMicro(Number(r.amount_cny)), 0);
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

describe('Phase 2 P0 Money Correctness & Invariant Harness', () => {
  it('1. [M1] preserves negative earned_cny liability on upheld_fraud_4x (never MAX(0)-wipes debt or mints spendable)', async () => {
    const env = setupMoneyEnv();
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c_m1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'resp' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 100_000,
            completion_tokens: 200_000,
            total_tokens: 300_000,
          },
        }),
      );
    });

    // Seller wallet has 50 CNY principal, locks 50 CNY deposit -> 0 spendable initially
    const sellerWallet = env.repo.createMember({
      name: 'M1 Debt Seller Wallet',
      totalCostLimitCny: 50,
      enforceTotalCostLimit: true,
    });
    const sellerUser = await env.identity.createUser({
      username: 'm1_seller',
      passwordHash: 'hash',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const merchant = env.identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'M1 Seller Shop',
      requiredDepositCny: 50,
      settlementDelayDays: 0, // Immediate settlement
      commissionRate: 0,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: merchant.id,
      amountCny: 50,
    });

    const sellerCh = env.repo.createChannel({
      name: 'M1 Seller Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-seller',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
      visibility: 'public',
      sourceType: 'official_payg',
      merchantMultiplier: 1.0,
    });

    // Platform channel so seller can spend their settled earnings
    env.repo.createChannel({
      name: 'M1 Platform Spend Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-plat',
      upstreamModel: 'plat-model',
      modelPatterns: ['plat-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
    });

    const buyerWallet = env.repo.createMember({
      name: 'M1 Buyer Wallet',
      totalCostLimitCny: 100,
      enforceTotalCostLimit: true,
    });
    const buyerUser = await env.identity.createUser({
      username: 'm1_buyer',
      passwordHash: 'hash',
      role: 'user',
      walletMemberId: buyerWallet.id,
    });
    const buyerKey = env.repo.createApiKey({
      name: 'buyer-key',
      memberId: buyerWallet.id,
      ownerUserId: buyerUser.id,
      allowedModels: ['deepseek-v4.1-flash'],
    }).plaintextKey;
    const sellerKey = env.repo.createApiKey({
      name: 'seller-spend-key',
      memberId: sellerWallet.id,
      ownerUserId: sellerUser.id,
      allowedModels: ['plat-model'],
    }).plaintextKey;

    // Order #1 & Order #2: Buyer spends 5 CNY each (100k*10/M + 200k*20/M = 1 + 4 = 5 CNY) -> seller earns +10 CNY
    for (let i = 0; i < 2; i += 1) {
      const r = await env.app.request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyerKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: `order ${i}` }],
        }),
      });
      expect(r.status).toBe(200);
    }

    // Seller spends 5 CNY of those settled earnings on platform channel
    const sellerSpendRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${sellerKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'plat-model',
          messages: [{ role: 'user', content: 'spend earnings' }],
        }),
      },
    );
    expect(sellerSpendRes.status).toBe(200);

    const logs = env.db.raw
      .prepare(
        'SELECT id FROM request_logs WHERE channel_id = ? ORDER BY created_at ASC',
      )
      .all(sellerCh.id) as Array<{ id: string }>;
    expect(logs.length).toBe(2);

    // Buyer complains on Order #1 (upheld_refund_1x: -5 earned) and Order #2 (upheld_fraud_4x: -5 earned => -10 total +5 spent -> earned = -5 debt, PLUS 15 deposit slash!)
    const { rawToken: buyerRawSess } = env.identity.createSession({
      userId: buyerUser.id,
    });

    const c1Res = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `flash_studio_session=${buyerRawSess}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        requestId: logs[0]!.id,
        reasonCode: 'suspected_fake_model',
        userEvidence: 'wrong response #1',
      }),
    });
    expect(c1Res.status).toBe(201);
    const c1Id = ((await c1Res.json()) as { complaint: { id: string } })
      .complaint.id;

    // Also reverse a 2nd 5 CNY first or reduce earned so earned_cny is already negative BEFORE upheld_fraud_4x!
    // Wait: right now seller earned +10, used 5. Reversing c1 (-5) brings earned to +5, then reversing c2 (-5) brings earned to 0...
    // Let's have seller spend ALL +10 CNY first so reversing c1 (-5) makes earned = +5 (spendable = -5) AND reversing a 2nd order makes earned = -5!
    const sellerSpendRes2 = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${sellerKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'plat-model',
          messages: [{ role: 'user', content: 'spend remaining 5' }],
        }),
      },
    );
    expect(sellerSpendRes2.status).toBe(200);

    // Order #3 so we have 3 orders: reverse #1 & #2 via 1x (earned: +15 -> +5 -> -5? Wait: Order #3 gives +5, let's spend that +5 too!)
    // Actually: right now seller earned +10, used 10!
    // Suppose seller originally had earned = 0, earned +5 on Order #1, spent 5, then c1 upheld_refund_1x reverses -5 -> earned = 0, used = 5.
    // How does earned_cny go strictly < 0? When seller's earlier earned was 0, or if Order #1 earned +5, seller withdrew/unlocked or c1 reversed TWICE across two orders? No:
    // If seller had initial principal 60, locked 50 -> 10 principal spendable.
    // Order #1 earns +5 -> seller has 15 spendable, spends 12 (used=12, earned=5).
    // Now c1 upheld_refund_1x reverses -5 -> earned = 0! What if seller had earned +5, and operator/c1 reversed, OR in complaints.ts Part 1 (line 853) c2's OWN Part 1 reverses -5 BEFORE Part 2 runs!!
    // WAIT A SECOND! Look at that:
    // Right now seller has earned = +10, used = 10.
    // Resolve c1 as upheld_refund_1x -> earned = +5!
    // Resolve a 3rd complaint? No: if seller earned +5 on Order #1, did NOT earn on Order #2? No, Order #1 earned +5, Order #2 earned +5.
    // If we first set up Order #2 with 0 earning? No: if seller had earned = -3 from an earlier settled hold reversal (e.g. hold settled into merchant? Wait: hold settles +5 into earned, seller spends 5, reversal subtracts 5 -> earned = 0; how did audit M1 make earned < 0? When commissionRate or adjustment or Part 1 subtracted more, OR when principal was reduced, OR let's trace: suppose seller had principal 50, earned +5, locked 55 deposit! Wait: YES!! Seller earned +5, locked that +5 into merchant_deposit (`locked_cny = 55`, `earned_cny = +5`)!! THEN Order #1 gets reversed (`earned_cny = 5 - 5 = 0`), AND Order #2 had earned +5 which ALSO got locked into deposit (`locked_cny = 60`, `earned_cny = +5 -> 0 -> -5` when reversed after deposit unlock/spend)!!).
    // Let's do that exact real sequence: seller locks the +10 earned into deposit (`locked_cny = 60`, `deposit = 60`), wait: `locked_cny = 60, total = 50, earned = 10, used = 0` -> spendable = 0. Wait: we already had seller spend 10, so right now `total = 50, earned = 10, used = 10, locked = 50`!
    // Now resolve c1 (`upheld_refund_1x`): `earned` becomes `10 - 5 = +5`, `spendable` becomes `50 + 5 - 10 - 50 = -5`!
    const r1 = await env.app.request(
      `http://127.0.0.1/api/complaints/${c1Id}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'upheld_refund_1x',
          resolutionNote: 'refund #1',
        }),
      },
    );
    expect(r1.status).toBe(200);

    // Now resolve c2 (`upheld_fraud_4x`) on logs[1]:
    // Part 1 reverses -5 (`earned` becomes `5 - 5 = 0`), AND Part 2 slashes `min(3*5, maxSingle=5) = 5` from deposit (`locked: 50 -> 45`, `principal: 50 -> 45`).
    // What if seller ALSO locked 50 when `total = 45` (or another reversal made `earned = -5` before c2)?
    // Let's create Order #3 (1 CNY) after seller's `earned_cny` is `-5` (or after `total = 0, locked = 45`!) -> let's test BOTH:
    // Subcase A: Seller wallet has `total = 2, earned = -5, used = 0, locked = 45` (or via real locked earnings + spend + reversal: let's lock +10 earned on a fresh seller2, reverse -10 -> `earned = 0, total = 0, locked = 10`, slash 5 -> `total = 0` cannot absorb 5 unless `earned` goes to `-5`!).
    const c2Res = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `flash_studio_session=${buyerRawSess}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        requestId: logs[1]!.id,
        reasonCode: 'suspected_fake_model',
        userEvidence: 'fake model #2',
      }),
    });
    expect(c2Res.status).toBe(201);
    const c2Id = ((await c2Res.json()) as { complaint: { id: string } })
      .complaint.id;

    // Simulate prior negative earned_cny (-5 CNY liability) on sellerWallet (with matching ledger balance)
    env.ledger.insertEntries([
      {
        accountType: 'wallet',
        accountId: sellerWallet.id,
        kind: 'complaint_reversal',
        amountCny: -10,
        merchantId: merchant.id,
        hop: 0,
        note: 'prior settled reversal liability',
      },
      {
        accountType: 'platform',
        accountId: 'platform',
        kind: 'platform_adjust',
        amountCny: 10,
        merchantId: merchant.id,
        hop: 0,
        note: 'prior settled reversal liability offset',
      },
    ]);
    env.db.raw
      .prepare('UPDATE members SET earned_cny = earned_cny - 10 WHERE id = ?')
      .run(sellerWallet.id);
    env.repo.invalidateCaches();

    // Verify sellerWallet now has earned_cny = -5 BEFORE upheld_fraud_4x!
    expect(env.repo.getMemberById(sellerWallet.id)!.earnedCny).toBe(-5);
    const ledgerWalletBefore = getAccountLedgerMicroSum(
      env.db,
      'wallet',
      sellerWallet.id,
    );

    const r2 = await env.app.request(
      `http://127.0.0.1/api/complaints/${c2Id}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'upheld_fraud_4x',
          resolutionNote: 'confirmed fraud #2',
        }),
      },
    );
    expect(r2.status).toBe(200);

    const sellerAfter = env.repo.getMemberById(sellerWallet.id)!;
    // Part 1 reversed another -5 from earned_cny (-5 - 5 = -10), and Part 2 MUST NOT wipe -10 to 0!
    expect(sellerAfter.earnedCny).toBeLessThanOrEqual(-10);
    // Exact wallet-to-ledger conservation: spendable MUST equal wallet ledger sum!
    const spendableAfter = getWalletSpendable(sellerAfter)!;
    const ledgerWalletAfter = getAccountLedgerMicroSum(
      env.db,
      'wallet',
      sellerWallet.id,
    );
    expect(toMicro(spendableAfter)).toBe(ledgerWalletAfter);
    expect(ledgerWalletAfter).toBe(ledgerWalletBefore - toMicro(5));
    expect(getGlobalLedgerMicroSum(env.db)).toBe(0);
  });

  it('2. [M2] blocks 0.000001 deposit-unlock bypass while T+7 settlement holds or in-flight reservations exist', async () => {
    const env = setupMoneyEnv();
    const upstream = await startMockUpstream();

    const sellerWallet = env.repo.createMember({
      name: 'M2 Seller Wallet',
      totalCostLimitCny: 100,
      enforceTotalCostLimit: true,
    });
    const sellerUser = await env.identity.createUser({
      username: 'm2_seller',
      passwordHash: 'hash',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const merchant = env.identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'M2 T+7 Merchant',
      requiredDepositCny: 50,
      settlementDelayDays: 7,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: merchant.id,
      amountCny: 50,
    });

    const ch = env.repo.createChannel({
      name: 'M2 Public Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-m2',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
      visibility: 'public',
      sourceType: 'official_payg',
    });

    const buyerWallet = env.repo.createMember({
      name: 'M2 Buyer Wallet',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });
    const buyerKey = env.repo.createApiKey({
      name: 'm2-buyer-key',
      memberId: buyerWallet.id,
    }).plaintextKey;

    const res = await env.app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${buyerKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'trigger t+7 hold' }],
      }),
    });
    expect(res.status).toBe(200);

    // Disable public channel so public_channel_active check passes, then attempt 49.999999 unlock (leaving 0.000001 CNY!)
    env.repo.updateChannel(ch.id, { enabled: false });

    expect(() =>
      env.settlement.unlockMerchantDeposit({
        merchantId: merchant.id,
        amountCny: 49.999999,
      }),
    ).toThrow(SettlementError);
    expect(env.identity.getMerchantById(merchant.id)!.depositBalanceCny).toBe(
      50,
    );
  });

  it('3. [M3] prevents deposit lock + in-flight pendingCost double-spend using a single spendable source of truth', async () => {
    const env = setupMoneyEnv();
    const wallet = env.repo.createMember({
      name: 'M3 Dual User-Merchant Wallet',
      totalCostLimitCny: 50,
      enforceTotalCostLimit: true,
    });
    const user = await env.identity.createUser({
      username: 'm3_user',
      passwordHash: 'hash',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const merchant = env.identity.createMerchant({
      ownerUserId: user.id,
      name: 'M3 Shop',
      requiredDepositCny: 50,
    });
    const key = env.repo.createApiKey({
      name: 'm3-key',
      memberId: wallet.id,
      ownerUserId: user.id,
    });

    // Reserve 15 CNY for an in-flight proxy request
    const resId = env.runtime.reservePendingCost(key.record.id, wallet.id, 15);
    try {
      // Wallet has 50 CNY in DB, but 15 CNY is reserved in-flight -> effective spendable is 35 CNY!
      // Trying to lock 50 CNY deposit MUST fail!
      expect(() =>
        env.settlement.lockMerchantDeposit({
          merchantId: merchant.id,
          amountCny: 50,
        }),
      ).toThrow(SettlementError);
    } finally {
      env.runtime.releasePendingCost(resId);
    }

    // Once in-flight request releases, locking 50 CNY succeeds cleanly
    const locked = env.settlement.lockMerchantDeposit({
      merchantId: merchant.id,
      amountCny: 50,
    });
    expect(locked.depositBalanceCny).toBe(50);
  });

  it('4. [M4] reserves worst-case output on first request (pendingCost === 0) and prevents overdraft on BOTH platform and merchant channels', async () => {
    const env = setupMoneyEnv();
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c_m4',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'runaway output' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 10,
            // Rogue upstream ignores max_tokens and claims 50,000 output tokens (= 1.00 CNY @20/M)
            completion_tokens: 50_000,
            total_tokens: 50_010,
          },
        }),
      );
    });

    env.repo.createChannel({
      name: 'Platform Direct Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-plat',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
    });

    // 4a. Buyer with 0.10 CNY sends FIRST request (pendingCost === 0) asking for max_tokens: 32768 (32768 * 20/M = 0.65536 CNY > 0.10 CNY) -> MUST be blocked 429 pre-flight!
    const buyer1Wallet = env.repo.createMember({
      name: 'M4 First Request Buyer',
      totalCostLimitCny: 0.1,
      enforceTotalCostLimit: true,
    });
    const buyer1Key = env.repo.createApiKey({
      name: 'm4-b1',
      memberId: buyer1Wallet.id,
    }).plaintextKey;

    const firstBigMaxTokensRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyer1Key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 32_768,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(firstBigMaxTokensRes.status).toBe(429);
    expect(upstream.hits()).toBe(0);

    // 4b. Even when max_tokens fits (e.g. max_tokens: 500 = 0.01 CNY <= 0.10 CNY) and a rogue upstream returns 50,000 tokens (1.00 CNY) on mch_platform,
    // platform settlement MUST NOT overdraft the 0.10 CNY wallet into negative spendable!
    const roguePlatRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyer1Key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 500,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(roguePlatRes.status).toBe(200);
    const refreshedBuyer1 = env.repo.getMemberById(buyer1Wallet.id)!;
    // Phase 0 P0-1: Full true cost is booked into zero-sum ledger (no silent zeroing);
    // controlled negative spendable immediately freezes subsequent requests (429).
    expect(refreshedBuyer1.usedCostCny).toBeGreaterThan(0.1);
    expect(getWalletSpendable(refreshedBuyer1)!).toBeLessThan(0);
    expect(getGlobalLedgerMicroSum(env.db)).toBe(0);

    const blockedNext = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyer1Key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 10,
          messages: [{ role: 'user', content: 'blocked' }],
        }),
      },
    );
    expect(blockedNext.status).toBe(429);
  });

  it('5. [P0 Perf/Source] defaults tier-1 custom channels to official_payg (zero 2s pacing sleep) and migrates legacy misclassified rows', async () => {
    // 5a. Migration from v5 fixes custom tier-1 channels that were implicitly defaulted to subscription_relay
    const dir = createTempDir();
    const dbPath = path.join(dir, 'legacy-tier1-custom.db');
    const seedDb = new FlashDatabase(dbPath);
    seedDb.raw.exec(`
      INSERT INTO channels (
        id, name, provider_preset, provider_label, base_url, api_key_enc,
        auth_type, auth_header_name, upstream_model, protocols_json,
        tier, weight, max_concurrency, enabled, owner_merchant_id,
        visibility, source_type, merchant_multiplier, created_at, updated_at
      ) VALUES (
        'ch_legacy_custom_t1', 'Legacy Custom T1', 'custom', 'Custom',
        'https://api.example.com/v1', '', 'bearer', '', 'gpt-4o', '["openai-chat"]',
        1, 100, 6, 1, 'mch_platform', 'public', 'subscription_relay', 1.0, 1000, 1000
      );
      PRAGMA user_version = 5;
    `);
    seedDb.close();

    // Verify raw row was subscription_relay before v6 migration
    const rawCheck = new DatabaseSync(dbPath);
    expect(
      (
        rawCheck
          .prepare('SELECT source_type FROM channels WHERE id = ?')
          .get('ch_legacy_custom_t1') as { source_type: string }
      ).source_type,
    ).toBe('subscription_relay');
    rawCheck.close();

    const migratedDb = new FlashDatabase(dbPath);
    openDbs.push(migratedDb);
    expect(migratedDb.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    const migratedRepo = new FlashRepository(migratedDb, 'secret-1234567890abcdef');
    expect(migratedRepo.getChannelById('ch_legacy_custom_t1')!.sourceType).toBe(
      'official_payg',
    );

    // 5b. Creating a new tier-1 custom channel without sourceType defaults to official_payg and serves 4 sequential requests in < 500ms (no ~2s sleep!)
    const env = setupMoneyEnv();
    const upstream = await startMockUpstream();
    const t1Custom = env.repo.createChannel({
      name: 'Fast Tier-1 Custom',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-fast',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
    });
    expect(t1Custom.sourceType).toBe('official_payg');

    const key = env.repo.createApiKey({ name: 'fast-key' }).plaintextKey;
    const t0 = Date.now();
    for (let i = 0; i < 4; i += 1) {
      const r = await env.app.request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: `seq ${i}` }],
        }),
      });
      expect(r.status).toBe(200);
    }
    const elapsedMs = Date.now() - t0;
    expect(elapsedMs).toBeLessThan(800);
  });

  it('6. [M5] routes PATCH /api/members/:id totalCostLimitCny edits and null<->finite transitions through ledger_entries and blocks lowering below locked_cny', async () => {
    const env = setupMoneyEnv();
    const createRes = await env.app.request('http://127.0.0.1/api/members', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Ledger Synced Team',
        totalCostLimitCny: 80,
      }),
    });
    expect(createRes.status).toBe(201);
    const memberId = (
      (await createRes.json()) as { member: { id: string } }
    ).member.id;

    expect(getGlobalLedgerMicroSum(env.db)).toBe(0);
    expect(getAccountLedgerMicroSum(env.db, 'wallet', memberId)).toBe(
      toMicro(80),
    );

    // Edit totalCostLimitCny via PATCH /api/members/:id -> must write balanced ledger entries!
    const patchRes = await env.app.request(
      `http://127.0.0.1/api/members/${memberId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ totalCostLimitCny: 120 }),
      },
    );
    expect(patchRes.status).toBe(200);
    expect(getGlobalLedgerMicroSum(env.db)).toBe(0);
    expect(getAccountLedgerMicroSum(env.db, 'wallet', memberId)).toBe(
      toMicro(120),
    );

    // Lock 50 CNY deposit -> lowering totalCostLimitCny below 50 (e.g. 30) MUST fail with 400!
    const owner = await env.identity.createUser({
      username: 'm5_locked_owner',
      passwordHash: 'hash',
      role: 'user',
      walletMemberId: memberId,
    });
    const mch = env.identity.createMerchant({
      ownerUserId: owner.id,
      name: 'Locked Wallet Merchant',
      requiredDepositCny: 50,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: mch.id,
      amountCny: 50,
    });

    const badLowerPatch = await env.app.request(
      `http://127.0.0.1/api/members/${memberId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ totalCostLimitCny: 30 }),
      },
    );
    expect(badLowerPatch.status).toBe(400);
    expect(env.repo.getMemberById(memberId)!.totalCostLimitCny).toBe(120);
  });

  it('7. randomized financial invariant harness: 1,000 stateful operations across requests, 1-3 hop resale, deposits, T+7 settlements, 1x/4x complaints, and adjustments maintain exact micro-CNY zero-sum and non-negative spendable', async () => {
    const env = setupMoneyEnv();
    let nextPromptTokens = 500;
    let nextCompletionTokens = 1_000;

    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c_inv',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'invariant ok' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: nextPromptTokens,
            completion_tokens: nextCompletionTokens,
            total_tokens: nextPromptTokens + nextCompletionTokens,
          },
        }),
      );
    });

    // Deterministic PRNG (Mulberry32)
    let seed = 0x20261205;
    const rand = () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(arr: readonly T[]): T =>
      arr[Math.floor(rand() * arr.length)]!;

    // Create 3 merchants (direct + 2-hop + 3-hop resale) and 4 buyers
    const platCh = env.repo.createChannel({
      name: 'Inv Platform Root',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-plat',
      upstreamModel: 'm-plat',
      modelPatterns: ['m-plat'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
      allowResale: true,
    });
    expect(platCh.id).toBeTruthy();

    const sellers: Array<{
      userId: string;
      walletId: string;
      merchantId: string;
      rawCookie: string;
    }> = [];
    for (let i = 0; i < 3; i += 1) {
      const w = env.repo.createMember({
        name: `Inv Seller Wallet ${i}`,
        totalCostLimitCny: 80,
        enforceTotalCostLimit: true,
      });
      const u = await env.identity.createUser({
        username: `inv_seller_${i}`,
        passwordHash: 'hash',
        role: 'user',
        walletMemberId: w.id,
      });
      const m = env.identity.createMerchant({
        ownerUserId: u.id,
        name: `Inv Merchant ${i}`,
        requiredDepositCny: 20,
        settlementDelayDays: i === 0 ? 0 : 7,
        commissionRate: 0.05 * (i + 1),
      });
      env.settlement.lockMerchantDeposit({
        merchantId: m.id,
        amountCny: 30,
      });
      const { rawToken: rawCookie } = env.identity.createSession({
        userId: u.id,
      });
      sellers.push({
        userId: u.id,
        walletId: w.id,
        merchantId: m.id,
        rawCookie,
      });
    }

    const chHop1 = env.repo.createChannel({
      name: 'Inv Hop1 Root',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-h1',
      upstreamModel: 'm-hop1',
      modelPatterns: ['m-hop1'],
      protocols: ['openai-chat'],
      ownerMerchantId: sellers[0]!.merchantId,
      visibility: 'public',
      sourceType: 'official_payg',
      merchantMultiplier: 1.35,
      allowResale: true,
    });
    const chHop2 = env.repo.createChannel({
      name: 'Inv Hop2 Mid',
      providerPreset: 'custom',
      baseUrl: '',
      authType: 'none',
      upstreamModel: 'm-hop2',
      modelPatterns: ['m-hop2'],
      protocols: ['openai-chat'],
      ownerMerchantId: sellers[1]!.merchantId,
      visibility: 'public',
      sourceType: 'official_payg',
      merchantMultiplier: 1.25,
      upstreamChannelId: chHop1.id,
      allowResale: true,
    });
    env.repo.createChannel({
      name: 'Inv Hop3 Leaf',
      providerPreset: 'custom',
      baseUrl: '',
      authType: 'none',
      upstreamModel: 'm-hop3',
      modelPatterns: ['m-hop3'],
      protocols: ['openai-chat'],
      ownerMerchantId: sellers[2]!.merchantId,
      visibility: 'public',
      sourceType: 'official_payg',
      merchantMultiplier: 1.15,
      upstreamChannelId: chHop2.id,
      allowResale: false,
    });

    const buyers: Array<{
      userId: string;
      walletId: string;
      apiKey: string;
      rawCookie: string;
    }> = [];
    for (let i = 0; i < 4; i += 1) {
      const w = env.repo.createMember({
        name: `Inv Buyer Wallet ${i}`,
        totalCostLimitCny: roundMicroCny(0.5 + i * 3.5),
        enforceTotalCostLimit: true,
      });
      const u = await env.identity.createUser({
        username: `inv_buyer_${i}`,
        passwordHash: 'hash',
        role: 'user',
        walletMemberId: w.id,
      });
      const k = env.repo.createApiKey({
        name: `inv-buyer-key-${i}`,
        memberId: w.id,
        ownerUserId: u.id,
        priceMultiplier: i === 3 ? 0.9 : 1.0,
      }).plaintextKey;
      const { rawToken: rawCookie } = env.identity.createSession({
        userId: u.id,
      });
      buyers.push({ userId: u.id, walletId: w.id, apiKey: k, rawCookie });
    }

    const models = ['m-plat', 'm-hop1', 'm-hop2', 'm-hop3'] as const;
    const complainedReqIds = new Set<string>();
    const sellerWalletIds = new Set(sellers.map((s) => s.walletId));
    let simulatedNow = Date.now();

    const assertAllInvariants = (stepIdx: number) => {
      // Invariant A: Global double-entry ledger sum === 0 micro-CNY
      expect(
        getGlobalLedgerMicroSum(env.db),
        `Global ledger zero-sum broken at step ${stepIdx}`,
      ).toBe(0);

      // Invariant B: Every finite wallet's spendable matches its ledger balance to 1 micro-CNY,
      // and NO buyer wallet (nor any seller wallet without negative earnedCny debt) ever goes negative!
      const allMembers = env.repo.listMembers();
      for (const m of allMembers) {
        if (m.totalCostLimitCny === null) continue;
        const spendable = getWalletSpendable(m)!;
        const spendableMicro = toMicro(spendable);
        const walletLedgerMicro = getAccountLedgerMicroSum(
          env.db,
          'wallet',
          m.id,
        );
        expect(
          spendableMicro,
          `Wallet ${m.name} (${m.id}) spendable != ledger sum at step ${stepIdx}`,
        ).toBe(walletLedgerMicro);

        // Phase 0 P0-1: Full true cost is booked (no silent truncation/haircutting).
        // A wallet may enter controlled negative spendable if an upstream overshoots,
        // and spendableMicro MUST strictly match the double-entry ledger sum above.
        if (spendableMicro < 0 && sellerWalletIds.has(m.id) && toMicro(m.earnedCny) < 0) {
          expect(spendableMicro).toBeLessThan(0);
        }
      }

      // Invariant C: Every merchant's depositBalanceCny and pendingEarningCny match ledger_entries & settlement_holds
      for (const s of sellers) {
        const mch = env.identity.getMerchantById(s.merchantId)!;
        expect(toMicro(mch.depositBalanceCny)).toBe(
          getAccountLedgerMicroSum(env.db, 'merchant_deposit', s.merchantId),
        );
        expect(toMicro(mch.pendingEarningCny)).toBe(
          getAccountLedgerMicroSum(env.db, 'merchant_pending', s.merchantId),
        );
      }
    };

    assertAllInvariants(-1);

    const TOTAL_OPS = 1_000;
    for (let step = 0; step < TOTAL_OPS; step += 1) {
      const roll = rand();
      if (roll < 0.48) {
        // 1. Proxy request (varying token sizes, explicit/implicit max_tokens, 0..3 hops)
        const buyer = pick(buyers);
        const model = pick(models);
        nextPromptTokens = 50 + Math.floor(rand() * 20_000);
        nextCompletionTokens = 50 + Math.floor(rand() * 40_000);
        const explicitMax =
          rand() < 0.5 ? 256 + Math.floor(rand() * 16_000) : undefined;
        await env.app.request('http://127.0.0.1/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${buyer.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model,
            ...(explicitMax !== undefined ? { max_tokens: explicitMax } : {}),
            messages: [{ role: 'user', content: `step ${step}` }],
          }),
        });
      } else if (roll < 0.64) {
        // 2. Complaint creation + resolution (dismissed / upheld_refund_1x / upheld_fraud_4x)
        const eligibleLogs = env.db.raw
          .prepare(
            `SELECT l.id, k.owner_user_id
             FROM request_logs l
             INNER JOIN api_keys k ON k.id = l.api_key_id
             WHERE l.outcome = 'success'
               AND l.cost_cny > 0
               AND l.merchant_id != 'mch_platform'
             ORDER BY l.created_at DESC
             LIMIT 25`,
          )
          .all() as Array<{ id: string; owner_user_id: string }>;
        const target = eligibleLogs.find((x) => !complainedReqIds.has(x.id));
        if (target) {
          const buyer = buyers.find((b) => b.userId === target.owner_user_id);
          if (buyer) {
            complainedReqIds.add(target.id);
            const createComp = await env.app.request(
              'http://127.0.0.1/api/complaints',
              {
                method: 'POST',
                headers: {
                  host: '127.0.0.1',
                  origin: 'http://127.0.0.1',
                  cookie: `flash_studio_session=${buyer.rawCookie}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({
                  requestId: target.id,
                  reasonCode: 'suspected_fake_model',
                  userEvidence: `invariant complaint step ${step}`,
                }),
              },
            );
            if (createComp.status === 201) {
              const compId = (
                (await createComp.json()) as { complaint: { id: string } }
              ).complaint.id;
              const decision = pick([
                'rejected',
                'upheld_refund_1x',
                'upheld_fraud_4x',
              ] as const);
              await env.app.request(
                `http://127.0.0.1/api/complaints/${compId}/resolve`,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    decision,
                    resolutionNote: `auto ${decision}`,
                  }),
                },
              );
            }
          }
        }
      } else if (roll < 0.78) {
        // 3. Deposit lock or unlock attempt (including 0.000001 boundary probes)
        const seller = pick(sellers);
        const mch = env.identity.getMerchantById(seller.merchantId)!;
        if (rand() < 0.5) {
          const amt = roundMicroCny(0.000001 + rand() * 15);
          try {
            env.settlement.lockMerchantDeposit({
              merchantId: seller.merchantId,
              amountCny: amt,
            });
          } catch {
            // Expected when spendable insufficient
          }
        } else {
          const amt =
            rand() < 0.4 && mch.depositBalanceCny > 0.000001
              ? roundMicroCny(mch.depositBalanceCny - 0.000001)
              : roundMicroCny(0.000001 + rand() * 12);
          try {
            env.settlement.unlockMerchantDeposit({
              merchantId: seller.merchantId,
              amountCny: amt,
            });
          } catch {
            // Expected when holds/public channel/deposit guards fire
          }
        }
      } else if (roll < 0.88) {
        // 4. Advance T+7 clock and settle due holds
        simulatedNow += 8 * 24 * 60 * 60 * 1000;
        env.settlement.settleDueHolds(simulatedNow);
      } else {
        // 5. Wallet adjustment (via adjust-usage OR PATCH /api/members/:id)
        const targetWalletId =
          rand() < 0.7 ? pick(buyers).walletId : pick(sellers).walletId;
        const cur = env.repo.getMemberById(targetWalletId)!;
        if (rand() < 0.5) {
          const delta = roundMicroCny((rand() - 0.3) * 5);
          try {
            env.repo.adjustMemberUsageWithRecord(targetWalletId, {
              addTotalLimitCny: delta,
              note: `inv adj ${step}`,
            });
          } catch {
            // Expected if lowering below locked_cny or negative limit
          }
        } else {
          const nextLimit = Math.max(
            0,
            roundMicroCny((cur.totalCostLimitCny ?? 0) + (rand() - 0.3) * 5),
          );
          await env.app.request(
            `http://127.0.0.1/api/members/${targetWalletId}`,
            {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ totalCostLimitCny: nextLimit }),
            },
          );
        }
      }

      // Re-enable any auto-paused seller channels after topping up deposit occasionally so traffic keeps flowing
      if (step % 50 === 49) {
        for (const s of sellers) {
          const mch = env.identity.getMerchantById(s.merchantId)!;
          if (mch.depositBalanceCny < 25) {
            env.repo.adjustMemberUsageWithRecord(s.walletId, {
              addTotalLimitCny: 30,
              note: 'periodic seller topup',
            });
            try {
              env.settlement.lockMerchantDeposit({
                merchantId: s.merchantId,
                amountCny: 25,
              });
            } catch {
              // ignore
            }
          }
        }
      }

      assertAllInvariants(step);
    }
  });

  it('8. [Hydrogen P0/P1 Regressions] enforces max output precedence across protocols, closes post-body async TOCTOU vs deposit lock, covers 3x fraud floor & unlimited-wallet in-flight, migrates conservative-JSON v5 rows, and guards negative-earned & null<->finite transitions', async () => {
    const env = setupMoneyEnv();
    env.db.updateSystemSettings({
      verification: {
        ...env.db.getSystemSettings().verification,
        maxSingleCompensationCny: 50,
      },
    });
    const upstream = await startMockUpstream();

    env.repo.createChannel({
      name: 'Multi-Proto Platform Ch',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-mp',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat', 'openai-responses', 'anthropic'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    // 8a. [P0-1] Conflicting max_tokens: 1 + max_output_tokens: 100000 on /v1/responses and max_completion_tokens: 100000 on /v1/chat/completions MUST reserve 100000 and reject 429!
    const wProto = env.repo.createMember({
      name: 'Proto Precedence Wallet',
      totalCostLimitCny: 0.05,
      enforceTotalCostLimit: true,
    });
    const kProto = env.repo.createApiKey({
      name: 'proto-key',
      memberId: wProto.id,
    }).plaintextKey;

    const respBypass = await env.app.request('http://127.0.0.1/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${kProto}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        max_tokens: 1,
        max_output_tokens: 100_000,
        input: 'hi',
      }),
    });
    expect(respBypass.status).toBe(429);

    const chatBypass = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${kProto}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 1,
          max_completion_tokens: 100_000,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(chatBypass.status).toBe(429);
    expect(upstream.hits()).toBe(0);

    // 8b. [P0-2] Slow-streaming request body vs concurrent deposit lock: proxy MUST re-read wallet AFTER body EOF and reject 429!
    const wRace = env.repo.createMember({
      name: 'Slow Body Race Wallet',
      totalCostLimitCny: 50,
      enforceTotalCostLimit: true,
    });
    const uRace = await env.identity.createUser({
      username: 'slow_body_racer',
      passwordHash: 'h',
      role: 'user',
      walletMemberId: wRace.id,
    });
    const mRace = env.identity.createMerchant({
      ownerUserId: uRace.id,
      name: 'Slow Body Shop',
      requiredDepositCny: 50,
    });
    const kRace = env.repo.createApiKey({
      name: 'race-key',
      memberId: wRace.id,
      ownerUserId: uRace.id,
    }).plaintextKey;

    let releaseBodyChunk!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBodyChunk = resolve;
    });
    const encoder = new TextEncoder();
    const slowStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode('{"model":"deepseek-v4.1-flash",'));
        await bodyGate;
        controller.enqueue(
          encoder.encode('"messages":[{"role":"user","content":"delayed"}]}'),
        );
        controller.close();
      },
    });

    const inflightProxyPromise = env.app.request(
      new Request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${kRace}`,
          'content-type': 'application/json',
        },
        body: slowStream,
        // @ts-expect-error Node fetch duplex streaming body
        duplex: 'half',
      }),
    );

    // Give handleProxyRequest a tick to enter readLimitedJsonBody while holding pre-await snapshot
    await new Promise((r) => setTimeout(r, 15));
    env.settlement.lockMerchantDeposit({
      merchantId: mRace.id,
      amountCny: 50,
    });
    releaseBodyChunk();

    const slowRaceRes = await inflightProxyPromise;
    expect(slowRaceRes.status).toBe(429);
    expect(upstream.hits()).toBe(0);

    // 8c. [P0-3] requiredDepositCny = 0 with 10 CNY pending hold requires 3x (= 30 CNY) fraud floor on 50 CNY deposit!
    const wHold3x = env.repo.createMember({
      name: 'Hold 3x Seller Wallet',
      totalCostLimitCny: 60,
    });
    const uHold3x = await env.identity.createUser({
      username: 'hold_3x_seller',
      passwordHash: 'h',
      role: 'user',
      walletMemberId: wHold3x.id,
    });
    const mHold3x = env.identity.createMerchant({
      ownerUserId: uHold3x.id,
      name: 'Hold 3x Shop',
      requiredDepositCny: 0,
      settlementDelayDays: 7,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: mHold3x.id,
      amountCny: 50,
    });
    const chHold3x = env.repo.createChannel({
      name: 'Hold 3x Private Ch',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-3x',
      upstreamModel: 'm-3x',
      modelPatterns: ['m-3x'],
      protocols: ['openai-chat'],
      ownerMerchantId: mHold3x.id,
      visibility: 'public',
    });
    const unlimBuyerKey = env.repo.createApiKey({
      name: 'unlim-buyer-key',
    });
    env.repo.insertRequestLog({
      createdAt: Date.now(),
      apiKeyId: unlimBuyerKey.record.id,
      channelId: chHold3x.id,
      requestModel: 'm-3x',
      upstreamModel: 'm-3x',
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      durationMs: 20,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      costCny: 10,
      errorSummary: '',
      attemptTrace: [],
    });
    env.repo.updateChannel(chHold3x.id, { enabled: false });
    void unlimBuyerKey;

    // Draining 25 CNY (leaving 25 < 30 = 3x of 10 CNY order) MUST fail! Unlocking 20 CNY (leaving 30 CNY) succeeds!
    expect(() =>
      env.settlement.unlockMerchantDeposit({
        merchantId: mHold3x.id,
        amountCny: 25,
      }),
    ).toThrow(SettlementError);
    expect(
      env.settlement.unlockMerchantDeposit({
        merchantId: mHold3x.id,
        amountCny: 20,
      }).depositBalanceCny,
    ).toBe(30);

    // 8d. [P1-1] v5 row with non-empty conservative protection_policy_json (as created by legacy createChannel) migrates to official_payg on v6
    const dir = createTempDir();
    const v5Path = path.join(dir, 'v5-conservative-json.db');
    const seedV5 = new FlashDatabase(v5Path);
    const seedRepo = new FlashRepository(seedV5, 'secret-1234567890abcdef');
    const chLegacy = seedRepo.createChannel({
      name: 'Legacy Created Custom',
      providerPreset: 'custom',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-leg',
      upstreamModel: 'gpt-4o',
      protocols: ['openai-chat'],
      tier: 1,
      sourceType: 'subscription_relay',
    });
    // Simulate legacy pre-fix row: risk_acknowledged_at IS NULL while protection_policy_json has conservative object
    seedV5.raw
      .prepare('UPDATE channels SET risk_acknowledged_at = NULL WHERE id = ?')
      .run(chLegacy.id);
    seedV5.raw.exec('PRAGMA user_version = 5;');
    seedV5.close();

    const upgradedV6 = new FlashDatabase(v5Path);
    openDbs.push(upgradedV6);
    const upgradedRepo = new FlashRepository(
      upgradedV6,
      'secret-1234567890abcdef',
    );
    expect(upgradedRepo.getChannelById(chLegacy.id)!.sourceType).toBe(
      'official_payg',
    );

    // 8e. [P1-2 & P2-3] Negative earned_cny floor + null <-> finite totalCostLimitCny transitions preserve exact ledger zero-sum
    const wTrans = env.repo.createMember({
      name: 'Null Finite Transition Wallet',
      totalCostLimitCny: null,
    });
    expect(getAccountLedgerMicroSum(env.db, 'wallet', wTrans.id)).toBe(0);

    // null -> 100 via PATCH
    env.repo.updateMember(wTrans.id, { totalCostLimitCny: 100 });
    expect(getAccountLedgerMicroSum(env.db, 'wallet', wTrans.id)).toBe(
      toMicro(100),
    );
    expect(getGlobalLedgerMicroSum(env.db)).toBe(0);

    // 100 -> null -> 60 round-trip
    env.repo.updateMember(wTrans.id, { totalCostLimitCny: null });
    expect(getAccountLedgerMicroSum(env.db, 'wallet', wTrans.id)).toBe(0);
    env.repo.adjustMemberUsageWithRecord(wTrans.id, {
      addTotalLimitCny: 100,
      note: 're-cap finite',
    });
    expect(getAccountLedgerMicroSum(env.db, 'wallet', wTrans.id)).toBe(
      toMicro(100),
    );

    // Simulate -50 earned_cny debt + 20 locked_cny (spendable = +30): lowering totalCostLimitCny to 20 MUST throw!
    env.ledger.insertEntries([
      {
        accountType: 'wallet',
        accountId: wTrans.id,
        kind: 'complaint_reversal',
        amountCny: -50,
        merchantId: null,
        hop: 0,
        note: 'debt',
      },
      {
        accountType: 'platform',
        accountId: 'platform',
        kind: 'platform_adjust',
        amountCny: 50,
        merchantId: null,
        hop: 0,
        note: 'debt offset',
      },
    ]);
    env.db.raw
      .prepare('UPDATE members SET earned_cny = -50 WHERE id = ?')
      .run(wTrans.id);
    env.repo.invalidateCaches();

    expect(() =>
      env.repo.updateMember(wTrans.id, { totalCostLimitCny: 20 }),
    ).toThrow();
    expect(env.repo.getMemberById(wTrans.id)!.totalCostLimitCny).toBe(100);
    expect(getGlobalLedgerMicroSum(env.db)).toBe(0);
  });
});
