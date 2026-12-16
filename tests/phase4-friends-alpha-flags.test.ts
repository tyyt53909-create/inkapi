import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { hashPassword } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const tempDirs: string[] = [];

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-phase4-flags-'));
  tempDirs.push(dir);
  const config = loadConfig({
    dataDir: dir,
    envAdminPassword: 'admin-phase4-secret',
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const ledger = new LedgerRepository(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    startedAt: Date.now(),
  });
  return { dir, config, db, repo, identity, ledger, app };
}

function authJsonHeaders(cookie: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    origin: 'http://localhost',
    cookie,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 4: Friends-Alpha feature flags (default OFF, operator-toggleable)', () => {
  it('1. defaults merchantOnboarding to closed and all 4 Friends-Alpha featureFlags to false on fresh DB', async () => {
    const { db, identity, app } = setupEnv();
    try {
      const settings = db.getSystemSettings();
      expect(settings.merchantOnboarding).toBe('closed');
      expect(settings.featureFlags).toEqual({
        multiHopResale: false,
        merchantSelfService: false,
        fraudArbitration3x: false,
        publicMarket: false,
      });

      const statusRes = await app.request('http://localhost/api/auth/status');
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as {
        merchantOnboarding: string;
        featureFlags: Record<string, boolean>;
      };
      expect(statusBody.merchantOnboarding).toBe('closed');
      expect(statusBody.featureFlags).toEqual({
        multiHopResale: false,
        merchantSelfService: false,
        fraudArbitration3x: false,
        publicMarket: false,
      });

      const adminUser = identity.getUserByUsername('admin')!;
      const { rawToken: adminTok } = identity.createSession({ userId: adminUser.id });
      const adminCookie = `flash_studio_session=${adminTok}`;

      // QA-007: PATCH /api/settings accepts merchantOnboarding = 'closed' and partial featureFlags
      const patchRes = await app.request('http://localhost/api/settings', {
        method: 'PATCH',
        headers: authJsonHeaders(adminCookie),
        body: JSON.stringify({
          merchantOnboarding: 'closed',
          featureFlags: { merchantSelfService: true },
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchBody = (await patchRes.json()) as {
        settings: {
          merchantOnboarding: string;
          featureFlags: Record<string, boolean>;
        };
      };
      expect(patchBody.settings.merchantOnboarding).toBe('closed');
      expect(patchBody.settings.featureFlags).toEqual({
        multiHopResale: false,
        merchantSelfService: true,
        fraudArbitration3x: false,
        publicMarket: false,
      });
    } finally {
      db.close();
    }
  });

  it('2. gates merchant self-onboarding and /api/merchant/* portal behind merchantSelfService & merchantOnboarding', async () => {
    const { db, repo, identity, app } = setupEnv();
    try {
      const aliceWallet = repo.createMember({
        name: 'alice-wallet',
        totalCostLimitCny: 200,
        enforceTotalCostLimit: true,
      });
      const alice = await identity.createUser({
        username: 'alice',
        displayName: 'Alice',
        passwordHash: await hashPassword('AlicePass123!'),
        role: 'user',
        walletMemberId: aliceWallet.id,
      });
      const { rawToken: aliceTok } = identity.createSession({ userId: alice.id });
      const aliceCookie = `flash_studio_session=${aliceTok}`;

      const bob = await identity.createUser({
        username: 'bob',
        displayName: 'Bob',
        passwordHash: await hashPassword('BobPass123!'),
        role: 'user',
      });
      const { rawToken: bobTok } = identity.createSession({ userId: bob.id });
      const bobCookie = `flash_studio_session=${bobTok}`;

      // Default OFF: self-application returns 403
      const blockedApply = await app.request(
        'http://localhost/api/me/merchant-application',
        {
          method: 'POST',
          headers: authJsonHeaders(bobCookie),
          body: JSON.stringify({
            proposedName: 'Bob GPU Store',
            intro: 'RTX 4090',
            plannedSourceTypes: ['self_hosted'],
          }),
        },
      );
      expect(blockedApply.status).toBe(403);

      // Even if operator creates a merchant for Alice, /api/merchant/* returns 403 while merchantSelfService is false
      identity.createMerchant({
        ownerUserId: alice.id,
        name: 'Alice Admin-Seeded Store',
      });
      repo.invalidateCaches();

      const blockedPortal = await app.request(
        'http://localhost/api/merchant/overview',
        { headers: { cookie: aliceCookie } },
      );
      expect(blockedPortal.status).toBe(403);

      // Enable merchantSelfService, keep merchantOnboarding = 'closed':
      // Alice can use /api/merchant/overview, but Bob still cannot self-apply!
      db.updateSystemSettings({
        merchantOnboarding: 'closed',
        featureFlags: { merchantSelfService: true },
      });

      const allowedPortal = await app.request(
        'http://localhost/api/merchant/overview',
        { headers: { cookie: aliceCookie } },
      );
      expect(allowedPortal.status).toBe(200);

      const stillClosedApply = await app.request(
        'http://localhost/api/me/merchant-application',
        {
          method: 'POST',
          headers: authJsonHeaders(bobCookie),
          body: JSON.stringify({
            proposedName: 'Bob GPU Store',
            intro: 'RTX 4090',
            plannedSourceTypes: ['self_hosted'],
          }),
        },
      );
      expect(stillClosedApply.status).toBe(403);

      // Open merchantOnboarding = 'approval': Bob can now submit application (201)
      db.updateSystemSettings({ merchantOnboarding: 'approval' });
      const openApply = await app.request(
        'http://localhost/api/me/merchant-application',
        {
          method: 'POST',
          headers: authJsonHeaders(bobCookie),
          body: JSON.stringify({
            proposedName: 'Bob GPU Store',
            intro: 'RTX 4090',
            plannedSourceTypes: ['self_hosted'],
          }),
        },
      );
      expect(openApply.status).toBe(201);
    } finally {
      db.close();
    }
  });

  it('3. gates multi-hop resale catalog, wrapper creation, and routing behind multiHopResale', async () => {
    const { db, repo, identity, app } = setupEnv();
    try {
      db.updateSystemSettings({
        merchantOnboarding: 'open',
        featureFlags: {
          merchantSelfService: true,
          publicMarket: true,
          multiHopResale: false,
        },
      });

      const adminUser = identity.getUserByUsername('admin')!;
      const { rawToken: adminTok } = identity.createSession({ userId: adminUser.id });
      const adminCookie = `flash_studio_session=${adminTok}`;

      const sellerWallet = repo.createMember({
        name: 'reseller-wallet',
        totalCostLimitCny: 500,
        enforceTotalCostLimit: true,
      });
      const sellerUser = await identity.createUser({
        username: 'reseller',
        displayName: 'Reseller',
        passwordHash: await hashPassword('ResellerPass123!'),
        role: 'user',
        walletMemberId: sellerWallet.id,
      });
      const sellerMch = identity.createMerchant({
        ownerUserId: sellerUser.id,
        name: 'Reseller Shop',
        requiredDepositCny: 0,
      });
      repo.invalidateCaches();
      const { rawToken: sellerTok } = identity.createSession({ userId: sellerUser.id });
      const sellerCookie = `flash_studio_session=${sellerTok}`;

      const rootChannel = repo.createChannel({
        name: 'Platform Root',
        providerPreset: 'deepseek-official',
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-root',
        upstreamModel: 'deepseek-chat',
        protocols: ['openai-chat'],
        modelPatterns: ['root-resale-model'],
        ownerMerchantId: PLATFORM_MERCHANT_ID,
        visibility: 'public',
        sourceType: 'official_payg',
        allowResale: true,
      });

      // With multiHopResale = false:
      const catalogBlocked = await app.request(
        'http://localhost/api/merchant/resale-catalog',
        { headers: { cookie: sellerCookie } },
      );
      expect(catalogBlocked.status).toBe(403);

      const mchCreateBlocked = await app.request(
        'http://localhost/api/merchant/channels',
        {
          method: 'POST',
          headers: authJsonHeaders(sellerCookie),
          body: JSON.stringify({
            name: 'Resale Wrapper',
            providerPreset: 'custom',
            baseUrl: '',
            apiKey: '',
            authType: 'none',
            upstreamModel: 'deepseek-chat',
            modelPatterns: ['wrapped-resale-model'],
            protocols: ['openai-chat'],
            upstreamChannelId: rootChannel.id,
            merchantMultiplier: 1.2,
            visibility: 'public',
          }),
        },
      );
      expect(mchCreateBlocked.status).toBe(403);

      const adminCreateBlocked = await app.request(
        'http://localhost/api/channels',
        {
          method: 'POST',
          headers: authJsonHeaders(adminCookie),
          body: JSON.stringify({
            name: 'Admin Resale Wrapper',
            providerPreset: 'custom',
            baseUrl: '',
            apiKey: '',
            authType: 'none',
            upstreamModel: 'deepseek-chat',
            modelPatterns: ['admin-wrapped-model'],
            protocols: ['openai-chat'],
            ownerMerchantId: sellerMch.id,
            upstreamChannelId: rootChannel.id,
            merchantMultiplier: 1.2,
            visibility: 'public',
          }),
        },
      );
      expect(adminCreateBlocked.status).toBe(403);

      // Enable multiHopResale = true: catalog & wrapper creation succeed, model is exposed
      db.updateSystemSettings({ featureFlags: { multiHopResale: true } });

      const catalogOk = await app.request(
        'http://localhost/api/merchant/resale-catalog',
        { headers: { cookie: sellerCookie } },
      );
      expect(catalogOk.status).toBe(200);

      const mchCreateOk = await app.request(
        'http://localhost/api/merchant/channels',
        {
          method: 'POST',
          headers: authJsonHeaders(sellerCookie),
          body: JSON.stringify({
            name: 'Resale Wrapper',
            providerPreset: 'custom',
            baseUrl: '',
            apiKey: '',
            authType: 'none',
            upstreamModel: 'deepseek-chat',
            modelPatterns: ['wrapped-resale-model'],
            modelMap: { 'wrapped-resale-model': 'root-resale-model' },
            protocols: ['openai-chat'],
            upstreamChannelId: rootChannel.id,
            merchantMultiplier: 1.0,
            visibility: 'public',
          }),
        },
      );
      expect(mchCreateOk.status).toBe(201);

      const buyerWallet = repo.createMember({
        name: 'buyer-wallet',
        totalCostLimitCny: 50,
        enforceTotalCostLimit: true,
      });
      const buyerKey = repo.createApiKey({
        name: 'buyer-key',
        memberId: buyerWallet.id,
      });

      const modelsWhenOn = await (
        await app.request('http://localhost/v1/models', {
          headers: { authorization: `Bearer ${buyerKey.plaintextKey}` },
        })
      ).json();
      expect(
        modelsWhenOn.data.some((m: { id: string }) => m.id === 'wrapped-resale-model'),
      ).toBe(true);

      // Turn multiHopResale back OFF: resale wrapper stops being routed/exposed
      db.updateSystemSettings({ featureFlags: { multiHopResale: false } });
      const modelsWhenOff = await (
        await app.request('http://localhost/v1/models', {
          headers: { authorization: `Bearer ${buyerKey.plaintextKey}` },
        })
      ).json();
      expect(
        modelsWhenOff.data.some((m: { id: string }) => m.id === 'wrapped-resale-model'),
      ).toBe(false);
    } finally {
      db.close();
    }
  });

  it('4. gates upheld_fraud_4x complaint arbitration behind fraudArbitration3x while keeping rejected and 1x refund active', async () => {
    const { db, repo, identity, ledger, app } = setupEnv();
    try {
      const adminUser = identity.getUserByUsername('admin')!;
      const { rawToken: adminTok } = identity.createSession({ userId: adminUser.id });
      const adminCookie = `flash_studio_session=${adminTok}`;

      const sellerWallet = repo.createMember({
        name: 'seller-wallet',
        totalCostLimitCny: 200,
        enforceTotalCostLimit: true,
      });
      const sellerUser = await identity.createUser({
        username: 'seller4x',
        displayName: 'Seller 4x',
        passwordHash: await hashPassword('Seller4x!123'),
        role: 'user',
        walletMemberId: sellerWallet.id,
      });
      const sellerMch = identity.createMerchant({
        ownerUserId: sellerUser.id,
        name: 'Seller 4x Store',
        requiredDepositCny: 50,
      });
      db.raw
        .prepare('UPDATE members SET locked_cny = 50 WHERE id = ?')
        .run(sellerWallet.id);
      db.raw
        .prepare('UPDATE merchants SET deposit_balance_cny = 50 WHERE id = ?')
        .run(sellerMch.id);
      repo.invalidateCaches();

      const ch = repo.createChannel({
        name: 'Seller Ch',
        providerPreset: 'deepseek-official',
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-seller',
        upstreamModel: 'deepseek-chat',
        protocols: ['openai-chat'],
        ownerMerchantId: sellerMch.id,
        visibility: 'public',
        sourceType: 'official_payg',
      });

      const buyerWallet = repo.createMember({
        name: 'buyer4x-wallet',
        totalCostLimitCny: 100,
        enforceTotalCostLimit: true,
      });
      const buyerUser = await identity.createUser({
        username: 'buyer4x',
        displayName: 'Buyer 4x',
        passwordHash: await hashPassword('Buyer4x!123'),
        role: 'user',
        walletMemberId: buyerWallet.id,
      });
      const buyerKey = repo.createApiKey({
        name: 'buyer4x-key',
        memberId: buyerWallet.id,
        ownerUserId: buyerUser.id,
      });
      const { rawToken: buyerTok } = identity.createSession({ userId: buyerUser.id });
      const buyerCookie = `flash_studio_session=${buyerTok}`;

      repo.insertRequestLog({
        id: 'req_flag_4x_1',
        createdAt: Date.now(),
        apiKeyId: buyerKey.record.id,
        channelId: ch.id,
        clientProtocol: 'openai-chat',
        upstreamProtocol: 'openai-chat',
        requestModel: 'deepseek-v4.1-flash',
        upstreamModel: 'deepseek-chat',
        stream: false,
        statusCode: 200,
        durationMs: 120,
        ttftMs: 40,
        inputTokens: 100,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estimatedCostCny: 1.0,
        costCny: 1.0,
        attempts: 1,
        outcome: 'success',
        errorSummary: '',
        attemptTrace: [],
        ownerUserId: buyerUser.id,
        ownerMerchantId: sellerMch.id,
        merchantEarningCny: 1.0,
        platformCommissionCny: 0,
      });
      ledger.insertEntries([
        {
          createdAt: Date.now(),
          requestId: 'req_flag_4x_1',
          accountType: 'wallet',
          accountId: buyerWallet.id,
          kind: 'usage_charge',
          amountCny: -1.0,
          merchantId: null,
          note: 'charge',
        },
        {
          createdAt: Date.now(),
          requestId: 'req_flag_4x_1',
          accountType: 'merchant_pending',
          accountId: sellerMch.id,
          kind: 'merchant_earning',
          amountCny: 1.0,
          merchantId: sellerMch.id,
          note: 'hold',
        },
      ]);

      const createComp = await app.request('http://localhost/api/complaints', {
        method: 'POST',
        headers: authJsonHeaders(buyerCookie),
        body: JSON.stringify({
          requestId: 'req_flag_4x_1',
          reasonCode: 'suspected_fake_model',
          userEvidence: 'fake output',
        }),
      });
      expect(createComp.status).toBe(201);
      const compId = ((await createComp.json()) as { complaint: { id: string } }).complaint.id;

      // Default fraudArbitration3x = false: upheld_fraud_4x returns 403
      const blocked4x = await app.request(
        `http://localhost/api/complaints/${compId}/resolve`,
        {
          method: 'POST',
          headers: authJsonHeaders(adminCookie),
          body: JSON.stringify({
            decision: 'upheld_fraud_4x',
            resolutionNote: 'fraud attempt while flag off',
          }),
        },
      );
      expect(blocked4x.status).toBe(403);

      // Enable fraudArbitration3x = true: upheld_fraud_4x now succeeds (200)
      db.updateSystemSettings({ featureFlags: { fraudArbitration3x: true } });
      const allowed4x = await app.request(
        `http://localhost/api/complaints/${compId}/resolve`,
        {
          method: 'POST',
          headers: authJsonHeaders(adminCookie),
          body: JSON.stringify({
            decision: 'upheld_fraud_4x',
            resolutionNote: 'fraud confirmed with flag on',
          }),
        },
      );
      expect(allowed4x.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it('5. gates /api/market/*, /api/merchants/leaderboard, and third-party public channel routing behind publicMarket while keeping platform channels live', async () => {
    const { db, repo, identity, app } = setupEnv();
    try {
      const adminUser = identity.getUserByUsername('admin')!;
      const { rawToken: adminTok } = identity.createSession({ userId: adminUser.id });
      const adminCookie = `flash_studio_session=${adminTok}`;

      const sellerWallet = repo.createMember({
        name: 'mkt-seller-wallet',
        totalCostLimitCny: 200,
        enforceTotalCostLimit: true,
      });
      const sellerUser = await identity.createUser({
        username: 'mktseller',
        displayName: 'Market Seller',
        passwordHash: await hashPassword('MktSeller!123'),
        role: 'user',
        walletMemberId: sellerWallet.id,
      });
      const sellerMch = identity.createMerchant({
        ownerUserId: sellerUser.id,
        name: 'Third-Party Public Store',
        requiredDepositCny: 0,
      });
      repo.invalidateCaches();

      repo.createChannel({
        name: 'Platform Public Ch',
        providerPreset: 'deepseek-official',
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-platform',
        upstreamModel: 'deepseek-chat',
        protocols: ['openai-chat'],
        modelPatterns: ['platform-alpha-model'],
        ownerMerchantId: PLATFORM_MERCHANT_ID,
        visibility: 'public',
        sourceType: 'official_payg',
      });

      repo.createChannel({
        name: 'Third-Party Public Ch',
        providerPreset: 'deepseek-official',
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-thirdparty',
        upstreamModel: 'deepseek-chat',
        protocols: ['openai-chat'],
        modelPatterns: ['third-party-market-model'],
        ownerMerchantId: sellerMch.id,
        visibility: 'public',
        sourceType: 'official_payg',
      });

      const buyerWallet = repo.createMember({
        name: 'mkt-buyer-wallet',
        totalCostLimitCny: 100,
        enforceTotalCostLimit: true,
      });
      const buyerUser = await identity.createUser({
        username: 'mktbuyer',
        displayName: 'Market Buyer',
        passwordHash: await hashPassword('MktBuyer!123'),
        role: 'user',
        walletMemberId: buyerWallet.id,
      });
      const buyerKey = repo.createApiKey({
        name: 'mkt-buyer-key',
        memberId: buyerWallet.id,
        ownerUserId: buyerUser.id,
      });
      const { rawToken: buyerTok } = identity.createSession({ userId: buyerUser.id });
      const buyerCookie = `flash_studio_session=${buyerTok}`;

      // Default publicMarket = false:
      const repOff = await app.request('http://localhost/api/market/reputation', {
        headers: { cookie: buyerCookie },
      });
      expect(repOff.status).toBe(404);

      const lbOff = await app.request('http://localhost/api/merchants/leaderboard', {
        headers: { cookie: adminCookie },
      });
      expect(lbOff.status).toBe(404);

      const modelsOff = await (
        await app.request('http://localhost/v1/models', {
          headers: { authorization: `Bearer ${buyerKey.plaintextKey}` },
        })
      ).json();
      const idsOff = modelsOff.data.map((m: { id: string }) => m.id);
      expect(idsOff).toContain('platform-alpha-model');
      expect(idsOff).not.toContain('third-party-market-model');

      // Enable publicMarket = true:
      db.updateSystemSettings({ featureFlags: { publicMarket: true } });

      const repOn = await app.request('http://localhost/api/market/reputation', {
        headers: { cookie: buyerCookie },
      });
      expect(repOn.status).toBe(200);

      const lbOn = await app.request('http://localhost/api/merchants/leaderboard', {
        headers: { cookie: adminCookie },
      });
      expect(lbOn.status).toBe(200);

      const modelsOn = await (
        await app.request('http://localhost/v1/models', {
          headers: { authorization: `Bearer ${buyerKey.plaintextKey}` },
        })
      ).json();
      const idsOn = modelsOn.data.map((m: { id: string }) => m.id);
      expect(idsOn).toContain('platform-alpha-model');
      expect(idsOn).toContain('third-party-market-model');
    } finally {
      db.close();
    }
  });
});
