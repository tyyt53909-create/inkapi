import {
  clearTestLoopbackOrigins as __clearMockOrigins,
  registerTestLoopbackOrigin as __registerMockOrigin,
} from '../server/core/ssrf.js';
function __regMockOrigin(origin: string): string {
  __registerMockOrigin(origin);
  return origin;
}
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { roundMicroCny } from '../server/core/billing-chain.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v080-int-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockUpstream(): Promise<{ baseUrl: string }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl_int_1',
        object: 'chat.completion',
        model: 'deepseek-v4.1-flash',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 10_000,
          completion_tokens: 5_000,
          total_tokens: 15_000,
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
    throw new Error('Failed to get mock upstream address');
  }
  return { baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`) };
}

function setupIntegratedApp(envAdminPassword?: string) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    ...(envAdminPassword ? { envAdminPassword } : {}),
  });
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
      defaultDepositCny: 0,
      defaultSettlementDelayDays: 0,
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const ledger = new LedgerRepository(db);
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    startedAt: Date.now(),
  });
  return { app, db, repo, identity, ledger, runtime };
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  if (!match) {
    throw new Error(`Missing session cookie in Set-Cookie: ${setCookie}`);
  }
  return match[0];
}

afterEach(async () => {
  __clearMockOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.8.0 cross-branch integration (M2 identity + M3 ledger + frontend contracts)', () => {
  it('blocks role=user from /api/ledger* with 403 while exposing custom credits on /api/me & /api/auth/status', async () => {
    const { app } = setupIntegratedApp('op-secret-123');

    const adminLogin = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'op-secret-123' }),
    });
    expect(adminLogin.status).toBe(200);
    const adminCookie = extractSessionCookie(adminLogin);

    // Operator customizes credits unit & perCny
    const patchSettings = await app.request('http://127.0.0.1/api/settings', {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
      },
      body: JSON.stringify({
        platformCommissionRate: 0.15,
        credits: { unitName: '算力点', perCny: 200 },
      }),
    });
    expect(patchSettings.status).toBe(200);

    // Create a normal user with a limited wallet
    const createUserRes = await app.request('http://127.0.0.1/api/users', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
      },
      body: JSON.stringify({
        username: 'buyer1',
        displayName: '测试买家',
        password: 'user-pass-123',
        role: 'user',
        wallet: { mode: 'new', name: '买家钱包', totalCostLimitCny: 10 },
      }),
    });
    expect(createUserRes.status).toBe(201);

    const userLogin = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'buyer1', password: 'user-pass-123' }),
    });
    expect(userLogin.status).toBe(200);
    const userCookie = extractSessionCookie(userLogin);

    // Normal user gets 403 on ledger routes
    const ledgerRes = await app.request('http://127.0.0.1/api/ledger', {
      headers: { cookie: userCookie },
    });
    expect(ledgerRes.status).toBe(403);

    const summaryRes = await app.request(
      'http://127.0.0.1/api/ledger/summary?days=7',
      {
        headers: { cookie: userCookie },
      },
    );
    expect(summaryRes.status).toBe(403);

    // Normal user gets 200 on /api/me and /api/auth/status with custom credits
    const meRes = await app.request('http://127.0.0.1/api/me', {
      headers: { cookie: userCookie },
    });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as {
      credits: { unitName: string; perCny: number };
      wallet: { spendableCny: number | null };
    };
    expect(meJson.credits).toMatchObject({ unitName: '算力点', perCny: 200 });
    expect(meJson.wallet.spendableCny).toBe(10);

    const statusRes = await app.request('http://127.0.0.1/api/auth/status', {
      headers: { cookie: userCookie },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      credits: { unitName: string; perCny: number };
    };
    expect(statusJson.credits).toMatchObject({ unitName: '算力点', perCny: 200 });
  });

  it('auto-binds API key ownerUserId from wallet user, routes private merchant channel, credits spendable, and honors live merchant commission/suspend updates', async () => {
    const { app, repo, ledger } = setupIntegratedApp();
    const { baseUrl } = await startMockUpstream();

    // 1. Operator creates user 'seller' with wallet limit = 5 CNY
    const sellerRes = await app.request('http://127.0.0.1/api/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'seller',
        displayName: '供给商家',
        password: 'seller-pass-123',
        role: 'user',
        wallet: { mode: 'new', name: '商家一体钱包', totalCostLimitCny: 5 },
      }),
    });
    expect(sellerRes.status).toBe(201);
    const { user: seller } = (await sellerRes.json()) as {
      user: { id: string; walletMemberId: string };
    };

    // 2. Open merchant for 'seller' with 10% commission
    const mchRes = await app.request('http://127.0.0.1/api/merchants', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerUserId: seller.id,
        name: '卖家专属号池',
        commissionRate: 0.1,
      }),
    });
    expect(mchRes.status).toBe(201);
    const { merchant } = (await mchRes.json()) as {
      merchant: { id: string };
    };

    // 3. Create a PRIVATE channel owned by seller's merchant (multiplier = 2.0)
    const chRes = await app.request('http://127.0.0.1/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Seller Private Node',
        providerPreset: 'custom',
        baseUrl,
        apiKey: 'sk-upstream-mock',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
        ownerMerchantId: merchant.id,
        visibility: 'private',
        sourceType: 'subscription_relay',
        merchantMultiplier: 2.0,
      }),
    });
    expect(chRes.status).toBe(201);

    // 4. Create an API key bound to seller's wallet via HTTP API (without explicit ownerUserId)
    const sellerKeyRes = await app.request('http://127.0.0.1/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Seller Self Key',
        memberId: seller.walletMemberId,
      }),
    });
    expect(sellerKeyRes.status).toBe(201);
    const sellerKeyBody = (await sellerKeyRes.json()) as {
      key: { id: string };
      plaintextKey: string;
    };
    expect(repo.getApiKeyById(sellerKeyBody.key.id)?.ownerUserId).toBe(
      seller.id,
    );

    // Create a second user 'outsider' with their own wallet + key -> cannot see seller's private channel
    const outsiderRes = await app.request('http://127.0.0.1/api/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'outsider',
        password: 'outsider-pass-123',
        role: 'user',
        wallet: { mode: 'new', name: '外部买家钱包', totalCostLimitCny: 20 },
      }),
    });
    expect(outsiderRes.status).toBe(201);
    const { user: outsider } = (await outsiderRes.json()) as {
      user: { id: string; walletMemberId: string };
    };
    const outsiderKeyRes = await app.request('http://127.0.0.1/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Outsider Key',
        memberId: outsider.walletMemberId,
      }),
    });
    const outsiderKeyBody = (await outsiderKeyRes.json()) as {
      plaintextKey: string;
    };

    const blockedProxy = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${outsiderKeyBody.plaintextKey}`,
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(blockedProxy.status).toBe(400);

    // Seller's own key CAN route through seller's private channel!
    const okProxy = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${sellerKeyBody.plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(okProxy.status).toBe(200);

    // Make channel public so outsider can buy from seller
    const channelsList = repo.listChannels();
    const patchCh = await app.request(
      `http://127.0.0.1/api/channels/${channelsList[0]!.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ visibility: 'public' }),
      },
    );
    expect(patchCh.status).toBe(200);

    // Update merchant commission rate via M2 PATCH /api/merchants/:id -> 25%
    const patchMchRate = await app.request(
      `http://127.0.0.1/api/merchants/${merchant.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commissionRate: 0.25 }),
      },
    );
    expect(patchMchRate.status).toBe(200);

    const sellerWalletBefore = repo.getMemberById(seller.walletMemberId)!;
    const buyProxy = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${outsiderKeyBody.plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'buy from seller' }],
      }),
    });
    expect(buyProxy.status).toBe(200);

    const logs = repo.queryRequestLogs({ limit: 10 }).items;
    const latestLog = logs[0]!;
    expect(latestLog.costCny).toBeGreaterThan(0);
    // Verify 25% commission took effect immediately (cache invalidated by PATCH /api/merchants/:id)
    expect(latestLog.platformCommissionCny).toBe(
      roundMicroCny(latestLog.costCny - latestLog.merchantEarningCny),
    );
    expect(
      Math.abs(latestLog.merchantEarningCny - latestLog.costCny * 0.75),
    ).toBeLessThanOrEqual(0.000002);

    // Zero-sum ledger check for this request
    const reqEntries = ledger.queryEntries({ requestId: latestLog.id }).items;
    const sumMicro = reqEntries.reduce(
      (acc, e) => acc + Math.round(e.amountCny * 1_000_000),
      0,
    );
    expect(sumMicro).toBe(0);

    // Seller's wallet earned_cny and spendable increased immediately
    const sellerWalletAfter = repo.getMemberById(seller.walletMemberId)!;
    expect(sellerWalletAfter.earnedCny).toBe(
      roundMicroCny(sellerWalletBefore.earnedCny + latestLog.merchantEarningCny),
    );

    // Suspending merchant via M2 PATCH /api/merchants/:id immediately stops routing
    const suspendRes = await app.request(
      `http://127.0.0.1/api/merchants/${merchant.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'suspended' }),
      },
    );
    expect(suspendRes.status).toBe(200);

    const afterSuspendProxy = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${outsiderKeyBody.plaintextKey}`,
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'after suspend' }],
        }),
      },
    );
    expect(afterSuspendProxy.status).toBe(400);
  });

  it('rejects unknown ownerMerchantId during config import (fail-closed) while accepting omitted ownerMerchantId as mch_platform', async () => {
    const { app, repo } = setupIntegratedApp();
    const exportRes = await app.request(
      'http://127.0.0.1/api/settings/export?includeSecrets=true',
    );
    expect(exportRes.status).toBe(200);
    const bundle = (await exportRes.json()) as {
      schemaVersion: number;
      settings: Record<string, unknown>;
      channels: Array<Record<string, unknown>>;
    };

    bundle.channels = [
      {
        name: 'Imported Foreign Private Channel',
        providerPreset: 'custom',
        providerLabel: 'Custom',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-imported',
        authType: 'bearer',
        authHeaderName: '',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 2,
        weight: 100,
        maxConcurrency: 4,
        enabled: true,
        ownerMerchantId: 'mch_foreign_nonexistent',
        visibility: 'private',
        sourceType: 'official_payg',
        merchantMultiplier: 1.2,
      },
    ];

    const rejectedRes = await app.request(
      'http://127.0.0.1/api/settings/import',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'merge', bundle }),
      },
    );
    expect(rejectedRes.status).toBe(400);
    expect(repo.listChannels()).toHaveLength(0);

    // Omitting ownerMerchantId (v0.7.2 bundle) cleanly defaults to mch_platform
    delete bundle.channels[0]!.ownerMerchantId;
    bundle.channels[0]!.visibility = 'public';
    const okRes = await app.request('http://127.0.0.1/api/settings/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'merge', bundle }),
    });
    expect(okRes.status).toBe(200);
    const channels = repo.listChannels();
    expect(channels).toHaveLength(1);
    expect(channels[0]!.ownerMerchantId).toBe(PLATFORM_MERCHANT_ID);
    expect(channels[0]!.merchantMultiplier).toBe(1.2);
  });

  it('enforces whole-release review invariants: playground zero-settlement, secondary operator loopback lock, disabled user key cutoff, shared wallet key preservation, merchant wallet lock, and 6-decimal log precision', async () => {
    const { app, identity, repo, ledger } = setupIntegratedApp();
    const { baseUrl } = await startMockUpstream();

    // 1. Shared wallet key preservation: admin creates a key on admin's wallet, then binds a teammate to admin's wallet
    const adminUser = identity.getUserByUsername('admin')!;
    const adminKeyRes = await app.request('http://127.0.0.1/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin Shared Key',
        memberId: adminUser.walletMemberId,
      }),
    });
    expect(adminKeyRes.status).toBe(201);
    const adminKeyJson = (await adminKeyRes.json()) as {
      key: { id: string };
      plaintextKey: string;
    };
    expect(repo.getApiKeyById(adminKeyJson.key.id)?.ownerUserId).toBe(
      adminUser.id,
    );

    const teammateRes = await app.request('http://127.0.0.1/api/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'teammate',
        password: 'teammate-pass-123',
        role: 'user',
        wallet: { mode: 'existing', memberId: adminUser.walletMemberId! },
      }),
    });
    expect(teammateRes.status).toBe(201);
    // Admin's existing key MUST remain owned by admin (not stolen by teammate!)
    expect(repo.getApiKeyById(adminKeyJson.key.id)?.ownerUserId).toBe(
      adminUser.id,
    );

    // 2. User created without wallet -> opening merchant auto-creates earned-only wallet (totalCostLimitCny = 0)
    const noWalletSeller = await identity.createUser({
      username: 'earned_only_seller',
      password: 'seller-pass-123',
      role: 'user',
      walletMemberId: null,
    });
    const mchRes = await app.request('http://127.0.0.1/api/merchants', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerUserId: noWalletSeller.id,
        name: '零初始额度商家',
        commissionRate: 0.1,
      }),
    });
    expect(mchRes.status).toBe(201);
    const { merchant } = (await mchRes.json()) as { merchant: { id: string } };
    const refreshedSeller = identity.getUserById(noWalletSeller.id)!;
    const sellerWallet = repo.getMemberById(refreshedSeller.walletMemberId!)!;
    expect(sellerWallet.totalCostLimitCny).toBe(0);

    // Unbinding wallet while owning a merchant is rejected with 400
    const unbindRes = await app.request(
      `http://127.0.0.1/api/users/${noWalletSeller.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ walletMemberId: null }),
      },
    );
    expect(unbindRes.status).toBe(400);

    // 3. Playground run against third-party merchant public channel writes costCny = 0 & 0 ledger entries
    const chRes = await app.request('http://127.0.0.1/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Seller Public Node',
        providerPreset: 'custom',
        baseUrl,
        apiKey: 'sk-mock',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
        ownerMerchantId: merchant.id,
        visibility: 'public',
        sourceType: 'official_payg',
        merchantMultiplier: 0.01,
      }),
    });
    expect(chRes.status).toBe(201);

    const pgRes = await app.request('http://127.0.0.1/api/playground/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        protocol: 'openai-chat',
        prompt: 'diagnostic ping',
      }),
    });
    expect(pgRes.status).toBe(200);
    expect(ledger.queryEntries({}).total).toBe(0);
    expect(repo.getMemberById(sellerWallet.id)!.earnedCny).toBe(0);

    // 4. Micro-CNY 6-decimal log precision parity on tiny multiplier (0.01)
    const proxyRes = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminKeyJson.plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'tiny charge' }],
      }),
    });
    expect(proxyRes.status).toBe(200);
    const logsRes = await app.request('http://127.0.0.1/api/logs?limit=5');
    const logsJson = (await logsRes.json()) as {
      items: Array<{
        costCny: number;
        merchantEarningCny: number;
        platformCommissionCny: number;
      }>;
    };
    const billedLog = logsJson.items[0]!;
    expect(billedLog.costCny).toBe(
      roundMicroCny(
        billedLog.merchantEarningCny + billedLog.platformCommissionCny,
      ),
    );

    // 5. Disabling seller user cuts off seller's API keys (403) AND stops routing to seller's merchant channel
    const sellerKeyRes = await app.request('http://127.0.0.1/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Seller Key',
        memberId: sellerWallet.id,
      }),
    });
    const sellerKeyJson = (await sellerKeyRes.json()) as {
      plaintextKey: string;
    };

    const disableSellerRes = await app.request(
      `http://127.0.0.1/api/users/${noWalletSeller.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'disabled' }),
      },
    );
    expect(disableSellerRes.status).toBe(200);

    const disabledKeyCall = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${sellerKeyJson.plaintextKey}`,
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'blocked' }],
        }),
      },
    );
    expect(disabledKeyCall.status).toBe(403);

    const disabledQuotaCall = await app.request('http://127.0.0.1/v1/quota', {
      headers: { authorization: `Bearer ${sellerKeyJson.plaintextKey}` },
    });
    expect(disabledQuotaCall.status).toBe(403);

    // Admin's key also sees 400 (no_accessible_channel) because seller's merchant owner is disabled
    const adminRouteAfterDisable = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${adminKeyJson.plaintextKey}`,
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'no active merchant' }],
        }),
      },
    );
    expect(adminRouteAfterDisable.status).toBe(400);

    // 6. Setting admin password via POST /api/auth/password immediately disables unauthenticated loopbackBypass
    const setAdminPwdRes = await app.request(
      'http://127.0.0.1/api/auth/password',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ newPassword: 'admin-new-password-123' }),
      },
    );
    expect(setAdminPwdRes.status).toBe(200);

    const unauthAfterPwd = await app.request('http://127.0.0.1/api/users');
    expect(unauthAfterPwd.status).toBe(401);
  });
});
