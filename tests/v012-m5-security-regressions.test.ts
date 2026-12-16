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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  MAX_COMPOUND_CHAIN_MULTIPLIER,
  roundMicroCny,
} from '../server/core/billing-chain.js';
import { MysteryShopperEngine } from '../server/core/mystery-shopper.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { SelfHostedTelemetryPoller } from '../server/core/self-hosted-poller.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import {
  validateUpstreamBaseUrl,
  validateUpstreamBaseUrlWithDns,
} from '../server/core/ssrf.js';
import { upstreamRequest } from '../server/core/upstream-fetch.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-studio-v012-m5-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  if (!match) {
    throw new Error(`Missing session cookie in Set-Cookie: ${setCookie}`);
  }
  return match[0];
}

function authHeaders(cookie: string, json = true): Record<string, string> {
  return {
    cookie,
    origin: 'http://127.0.0.1',
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

function getLedgerGlobalSum(db: FlashDatabase): number {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS micro_sum FROM ledger_entries',
    )
    .get() as { micro_sum: number };
  return Math.round(Number(row.micro_sum)) / 1_000_000;
}

async function startHttpServer(
  handler: http.RequestListener,
): Promise<{ baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to start HTTP server');
  }
  return { baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`) };
}

function setupEnv(opts?: { allowPrivateUpstreamForMerchants?: boolean }) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    allowPrivateUpstreamForMerchants:
      opts?.allowPrivateUpstreamForMerchants ?? false,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    platformCommissionRate: 0.1,
    merchantOnboarding: 'approval',
    featureFlags: {
      multiHopResale: true,
      merchantSelfService: true,
      fraudArbitration3x: true,
      publicMarket: true,
    },
    modelPricing: [
      {
        pattern: '*',
        label: 'Flat Test Pricing',
        inputPerM: 10.0,
        cacheReadPerM: 1.0,
        outputPerM: 20.0,
        offPeakDiscount: false,
      },
    ],
    verification: {
      ...db.getSystemSettings().verification,
      tokenAuditEnabled: false,
      defaultDepositCny: 50,
      defaultSettlementDelayDays: 7,
      maxSingleCompensationCny: 500,
      maxDailyUserMerchantCompensationCny: 500,
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const settlement = new SettlementService(db, repo, identity);
  const mysteryShopper = new MysteryShopperEngine(db, repo, undefined, {
    allowPrivateUpstreamForMerchants: config.allowPrivateUpstreamForMerchants,
  });
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    identity,
    merchantPortal,
    mysteryShopper,
    runtime,
    startedAt: Date.now(),
  });

  const createLoggedInUser = async (
    username: string,
    userOpts?: {
      role?: 'operator' | 'user';
      initialBalanceCny?: number;
      walletId?: string;
      allowedGroups?: string[];
      priceMultiplier?: number;
    },
  ) => {
    const wallet = userOpts?.walletId
      ? repo.getMemberById(userOpts.walletId)!
      : repo.createMember({
          name: `${username} Wallet`,
          totalCostLimitCny: userOpts?.initialBalanceCny ?? 500,
          enforceTotalCostLimit: true,
          allowedGroups: userOpts?.allowedGroups,
        });
    const user = await identity.createUser({
      username,
      password: 'password123',
      role: userOpts?.role ?? 'user',
      walletMemberId: wallet.id,
    });
    const loginRes = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({ username, password: 'password123' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractSessionCookie(loginRes);
    const { plaintextKey, record: apiKey } = repo.createApiKey({
      name: `${username} Key`,
      ownerUserId: user.id,
      memberId: wallet.id,
      priceMultiplier: userOpts?.priceMultiplier ?? 1.0,
    });
    return { user, wallet, cookie, plaintextKey, apiKey };
  };

  return {
    config,
    db,
    repo,
    identity,
    merchantPortal,
    settlement,
    mysteryShopper,
    runtime,
    app,
    createLoggedInUser,
  };
}

afterEach(async () => {
  __clearMockOrigins();
  vi.restoreAllMocks();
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

describe('v0.12.0 M5: triple-review security regressions', () => {
  it('blocks merchant endpointOverrides absolute URL SSRF across create/patch/probe-models/test, blocks IPv6 bypasses, enforces DNS fail-closed, and aborts private redirect hops', async () => {
    const env = setupEnv({ allowPrivateUpstreamForMerchants: false });
    const seller = await env.createLoggedInUser('m5_ssrf_seller');
    const merchant = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: 'SSRF Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    // 1. IPv6 ::ffff:0:0/96, ::<ipv4>, and Teredo 2001::/32 blocked
    for (const badUrl of [
      'http://[::ffff:127.0.0.1]:8080/v1',
      'http://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data',
      'http://[::127.0.0.1]:8080/v1',
      'http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/v1',
      'http://[2001::1]/v1',
    ]) {
      expect(
        validateUpstreamBaseUrl(badUrl, { allowPrivateNetwork: false }).ok,
      ).toBe(false);
    }

    // 2. DNS fail-closed on non-dummy unresolved domains while *.example.com still works offline
    const nonDummyDns = await validateUpstreamBaseUrlWithDns(
      'https://nonexistent-attacker-servfail.invalidtld/v1',
      { allowPrivateNetwork: false },
    );
    expect(nonDummyDns.ok).toBe(false);
    const dummyDns = await validateUpstreamBaseUrlWithDns(
      'https://offline-unit.example.com/v1',
      { allowPrivateNetwork: false },
    );
    expect(dummyDns.ok).toBe(true);

    // 3. endpointOverrides absolute URL / protocol-relative SSRF blocked on probe-models, create, patch, test
    for (const badOverride of [
      'http://127.0.0.1:8080/secret',
      'https://169.254.169.254/latest/meta-data',
      '//127.0.0.1/internal',
      'file:///etc/passwd',
    ]) {
      const probeRes = await env.app.request(
        'http://127.0.0.1/api/merchant/channels/probe-models',
        {
          method: 'POST',
          headers: authHeaders(seller.cookie),
          body: JSON.stringify({
            baseUrl: 'https://api.example.com/v1',
            endpointOverrides: { models: badOverride },
          }),
        },
      );
      expect(probeRes.status).toBe(400);

      const createRes = await env.app.request(
        'http://127.0.0.1/api/merchant/channels',
        {
          method: 'POST',
          headers: authHeaders(seller.cookie),
          body: JSON.stringify({
            name: 'Override SSRF',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-test',
            sourceType: 'official_payg',
            protocols: ['openai-chat'],
            endpointOverrides: { 'openai-chat': badOverride },
          }),
        },
      );
      expect(createRes.status).toBe(400);
    }

    // Create legitimate channel with relative override, then try PATCH with absolute override
    const validCreateRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({
          name: 'Legit Relative Override',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
          sourceType: 'official_payg',
          protocols: ['openai-chat'],
          endpointOverrides: { 'openai-chat': '/custom/chat/completions' },
        }),
      },
    );
    expect(validCreateRes.status).toBe(201);
    const chId = ((await validCreateRes.json()) as { channel: { id: string } })
      .channel.id;

    const patchBad = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chId}`,
      {
        method: 'PATCH',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({
          endpointOverrides: { 'openai-chat': 'http://127.0.0.1:9999/steal' },
        }),
      },
    );
    expect(patchBad.status).toBe(400);

    // If a legacy DB row somehow held an absolute override, merchant /test rejects with 400
    env.repo.updateChannel(chId, {
      endpointOverrides: { 'openai-chat': 'http://127.0.0.1:9999/steal' },
    });
    const testBad = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chId}/test`,
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({}),
      },
    );
    expect(testBad.status).toBe(400);
    expect(merchant.id).toBeTruthy();

    // 4. upstreamRequest with allowPrivateNetwork: false blocks 302 redirect to loopback/metadata
    const redirectSrv = await startHttpServer((_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:9999/internal' });
      res.end();
    });
    await expect(
      upstreamRequest(`${redirectSrv.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        body: '{}',
        allowPrivateNetwork: false,
      }),
    ).rejects.toThrow(/Blocked redirect target/i);
  });

  it('prevents first-request overdraft credit printing via pre-flight input cost check and post-response anti-minting cap, while allowing valid tight-wallet small single requests', async () => {
    const env = setupEnv({ allowPrivateUpstreamForMerchants: true });
    let upstreamHits = 0;
    const upstream = await startHttpServer(async (_req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_runaway',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Huge output' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 100,
            // Huge streaming output: 100k output tokens @20/M = 2.00 CNY base * 100x = 200 CNY!
            completion_tokens: 100_000,
            total_tokens: 100_100,
          },
        }),
      );
    });

    const seller = await env.createLoggedInUser('m5_mint_seller');
    const mSeller = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: '100x Seller',
      requiredDepositCny: 0,
      settlementDelayDays: 0,
    });
    env.repo.createChannel({
      name: 'High Mult Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-seller',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: mSeller.id,
      visibility: 'public',
      merchantMultiplier: 100,
      allowResale: false,
    });

    // Buyer A has 0.000001 CNY, sends a large prompt (>100 tokens @10/M * 100x > 0.10 CNY) -> blocked 429 pre-flight!
    const tightBuyerA = await env.createLoggedInUser('m5_tight_a', {
      initialBalanceCny: 0.000001,
    });
    const bigPromptRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tightBuyerA.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [
            {
              role: 'user',
              content: 'hello world '.repeat(80),
            },
          ],
        }),
      },
    );
    expect(bigPromptRes.status).toBe(429);
    expect(upstreamHits).toBe(0);

    // Buyer B has 0.02 CNY, sends tiny prompt (input cost ~0.008 < 0.02) -> passes pre-flight,
    // upstream returns huge 200 CNY output, but anti-minting cap caps settlement strictly <= 0.02 CNY!
    const tightBuyerB = await env.createLoggedInUser('m5_tight_b', {
      initialBalanceCny: 0.02,
    });
    const sellerWalletBefore = env.repo.getMemberById(seller.wallet.id)!;
    const runawayRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tightBuyerB.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(runawayRes.status).toBe(200);
    expect(upstreamHits).toBe(1);

    const sellerWalletAfter = env.repo.getMemberById(seller.wallet.id)!;
    const sellerGain = roundMicroCny(
      sellerWalletAfter.earnedCny - sellerWalletBefore.earnedCny,
    );
    const buyerBWalletAfter = env.repo.getMemberById(tightBuyerB.wallet.id)!;
    // Phase 0 P0-1: No silent zeroing or merchant earning haircut on over-budget settlement.
    // Full true cost is booked into zero-sum ledger and wallet goes negative, blocking subsequent requests.
    expect(buyerBWalletAfter.usedCostCny).toBeGreaterThan(0.02);
    expect(sellerGain).toBeGreaterThan(0);
    expect(getLedgerGlobalSum(env.db)).toBe(0);

    const followupRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tightBuyerB.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi again' }],
        }),
      },
    );
    expect(followupRes.status).toBe(429);

    // Normal small single request on tight wallet (0.01 CNY, 1x channel) still succeeds!
    const normSeller = await env.createLoggedInUser('m5_norm_seller');
    const mNorm = env.identity.createMerchant({
      ownerUserId: normSeller.user.id,
      name: '1x Seller',
      requiredDepositCny: 0,
      settlementDelayDays: 0,
    });
    const chNorm = env.repo.createChannel({
      name: 'Norm 1x Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-norm',
      upstreamModel: 'norm-model',
      modelPatterns: ['norm-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: mNorm.id,
      visibility: 'public',
      merchantMultiplier: 1.0,
    });
    const tightBuyerC = await env.createLoggedInUser('m5_tight_c', {
      initialBalanceCny: 0.01,
    });
    const okSmall = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tightBuyerC.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'norm-model',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(okSmall.status).toBe(200);
    expect(chNorm.id).toBeTruthy();
  });

  it('rejects compound multiplier > 1000 on resale mutation and safely clamps extreme token counts in insertRequestLog without throwing', async () => {
    const env = setupEnv();
    const uA = await env.createLoggedInUser('m5_mult_a');
    const uB = await env.createLoggedInUser('m5_mult_b');
    const uC = await env.createLoggedInUser('m5_mult_c');

    const mA = env.identity.createMerchant({
      ownerUserId: uA.user.id,
      name: 'Mult A',
      requiredDepositCny: 0,
    });
    const mB = env.identity.createMerchant({
      ownerUserId: uB.user.id,
      name: 'Mult B',
      requiredDepositCny: 0,
    });
    const mC = env.identity.createMerchant({
      ownerUserId: uC.user.id,
      name: 'Mult C',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    expect(MAX_COMPOUND_CHAIN_MULTIPLIER).toBe(1000);

    const chARes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({
          name: 'Mult Root A',
          baseUrl: 'https://mult-a.example.com',
          apiKey: 'sk-a',
          sourceType: 'official_payg',
          protocols: ['openai-chat'],
          merchantMultiplier: 20,
          allowResale: true,
        }),
      },
    );
    expect(chARes.status).toBe(201);
    const chAId = ((await chARes.json()) as { channel: { id: string } }).channel
      .id;

    // 20 * 60 = 1200 > 1000 -> rejected 400 compound_multiplier_exceeded
    const overRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({
          name: 'Mult Over B',
          upstreamChannelId: chAId,
          merchantMultiplier: 60,
        }),
      },
    );
    expect(overRes.status).toBe(400);
    expect(((await overRes.json()) as { error: string }).error).toBe(
      'compound_multiplier_exceeded',
    );

    // 20 * 25 = 500 <= 1000 -> succeeds
    const chBRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uB.cookie),
        body: JSON.stringify({
          name: 'Mult Ok B',
          upstreamChannelId: chAId,
          merchantMultiplier: 25,
          allowResale: true,
        }),
      },
    );
    expect(chBRes.status).toBe(201);
    const chBId = ((await chBRes.json()) as { channel: { id: string } }).channel
      .id;

    // 3rd hop 3x -> 500 * 3 = 1500 > 1000 -> rejected!
    const hop3Over = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uC.cookie),
        body: JSON.stringify({
          name: 'Mult Over C',
          upstreamChannelId: chBId,
          merchantMultiplier: 3,
        }),
      },
    );
    expect(hop3Over.status).toBe(400);
    expect(((await hop3Over.json()) as { error: string }).error).toBe(
      'compound_multiplier_exceeded',
    );

    // Upstream A trying to raise multiplier from 20 to 50 (50 * 25 = 1250 > 1000) -> rejected atomically!
    const raiseUpstream = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chAId}`,
      {
        method: 'PATCH',
        headers: authHeaders(uA.cookie),
        body: JSON.stringify({ merchantMultiplier: 50 }),
      },
    );
    expect(raiseUpstream.status).toBe(400);
    expect(((await raiseUpstream.json()) as { error: string }).error).toBe(
      'compound_multiplier_exceeded',
    );
    expect(env.repo.getChannelById(chAId)!.merchantMultiplier).toBe(20);

    // Extreme token count in insertRequestLog clamps safely instead of throwing overflow
    const unlimitedWallet = env.repo.createMember({
      name: 'Extreme Wallet',
      totalCostLimitCny: null,
      enforceTotalCostLimit: false,
    });
    const extremeUser = await env.identity.createUser({
      username: 'm5_extreme_user',
      password: 'password123',
      walletMemberId: unlimitedWallet.id,
    });
    const { record: extremeKey } = env.repo.createApiKey({
      name: 'Extreme Key',
      ownerUserId: extremeUser.id,
      memberId: unlimitedWallet.id,
      priceMultiplier: 100,
    });
    const chObj = env.repo.getChannelById(chBId)!;
    const chAObj = env.repo.getChannelById(chAId)!;
    const logId = env.repo.insertRequestLog({
      apiKeyId: extremeKey.id,
      channelId: chObj.id,
      servedChannelId: chAObj.id,
      underlyingMerchantId: mA.id,
      channelSnapshot: env.repo.snapshotChannelBillingChain([chObj, chAObj]),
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
      ttftMs: 10,
      durationMs: 20,
      inputTokens: 1_000_000_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000_000_000,
      errorSummary: '',
      attemptTrace: [],
    });
    expect(logId).toBeTruthy();
    expect(getLedgerGlobalSum(env.db)).toBe(0);
    expect(mB.id && mC.id).toBeTruthy();
  });

  it('closes public-resale-over-zero-deposit-team-root loophole, retains root deposit while public resale is enabled, and waterfalls 3x fraud slash to reseller deposit on root shortfall', async () => {
    const env = setupEnv({ allowPrivateUpstreamForMerchants: true });
    const upstream = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_fraud',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Fake model' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 100_000,
            completion_tokens: 50_000,
            total_tokens: 150_000,
          },
        }),
      );
    });

    const op = await env.createLoggedInUser('m5_dep_op', { role: 'operator' });
    const uRoot = await env.createLoggedInUser('m5_dep_root', {
      initialBalanceCny: 200,
    });
    const uReseller = await env.createLoggedInUser('m5_dep_reseller', {
      initialBalanceCny: 200,
    });
    const buyer = await env.createLoggedInUser('m5_dep_buyer', {
      initialBalanceCny: 200,
    });

    const mRoot = env.identity.createMerchant({
      ownerUserId: uRoot.user.id,
      name: 'Zero Deposit Root',
      requiredDepositCny: 50,
    });
    const mReseller = env.identity.createMerchant({
      ownerUserId: uReseller.user.id,
      name: 'Funded Reseller',
      requiredDepositCny: 50,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: mReseller.id,
      amountCny: 100,
    });
    env.repo.invalidateCaches();

    // Root creates a team channel with 0 deposit
    const chRoot = env.repo.createChannel({
      name: 'Team Zero Dep Root',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-root',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: mRoot.id,
      visibility: 'team',
      merchantMultiplier: 1.0,
      allowResale: true,
    });
    env.merchantPortal.addTeamGrant(chRoot.id, uReseller.user.id, uRoot.user.id);

    // Reseller tries to publish a PUBLIC wrapper over zero-deposit team root -> BLOCKED 400 deposit_insufficient!
    const blockedResale = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uReseller.cookie),
        body: JSON.stringify({
          name: 'Public Wrapper Over Zero Dep',
          upstreamChannelId: chRoot.id,
          visibility: 'public',
          merchantMultiplier: 2.0,
        }),
      },
    );
    expect(blockedResale.status).toBe(400);
    expect(((await blockedResale.json()) as { error: string }).error).toBe(
      'deposit_insufficient',
    );

    // Root locks 50 CNY deposit -> now public resale succeeds
    env.settlement.lockMerchantDeposit({
      merchantId: mRoot.id,
      amountCny: 50,
    });
    const allowedResale = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(uReseller.cookie),
        body: JSON.stringify({
          name: 'Public Wrapper Funded',
          upstreamChannelId: chRoot.id,
          visibility: 'public',
          merchantMultiplier: 2.0,
        }),
      },
    );
    expect(allowedResale.status).toBe(201);

    // Root CANNOT unlock deposit while downstream enabled public resale depends on it!
    const unlockBlocked = await env.app.request(
      'http://127.0.0.1/api/merchant/deposit/unlock',
      {
        method: 'POST',
        headers: authHeaders(uRoot.cookie),
        body: JSON.stringify({ amountCny: 10 }),
      },
    );
    expect(unlockBlocked.status).toBe(400);
    expect(((await unlockBlocked.json()) as { error: string }).error).toBe(
      'public_channel_active',
    );

    // Buyer calls through public wrapper -> cost = (1 + 1) * 2.0 = 4.0 CNY -> 3x slash target = 12.0 CNY
    const callRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'test fraud waterfall' }],
        }),
      },
    );
    expect(callRes.status).toBe(200);
    const reqId = callRes.headers.get('x-flash-studio-request-id')!;

    // Simulate root deposit drained down to 5 CNY (leaving 7 CNY shortfall out of 12 CNY target)
    env.db.raw
      .prepare('UPDATE merchants SET deposit_balance_cny = 5 WHERE id = ?')
      .run(mRoot.id);
    env.db.invalidateMerchantCache();
    env.repo.invalidateCaches();

    const cmpCreate = await env.app.request(
      'http://127.0.0.1/api/complaints',
      {
        method: 'POST',
        headers: authHeaders(buyer.cookie),
        body: JSON.stringify({
          requestId: reqId,
          reasonCode: 'suspected_fake_model',
          userEvidence: 'fake',
          runFollowupSync: false,
        }),
      },
    );
    expect(cmpCreate.status).toBe(201);
    const cmpId = ((await cmpCreate.json()) as { complaint: { id: string } })
      .complaint.id;

    const resolveRes = await env.app.request(
      `http://127.0.0.1/api/complaints/${cmpId}/resolve`,
      {
        method: 'POST',
        headers: authHeaders(op.cookie),
        body: JSON.stringify({
          decision: 'upheld_fraud_4x',
          resolutionNote: 'Confirmed fraud with waterfall',
        }),
      },
    );
    expect(resolveRes.status).toBe(200);
    const resolveJson = (await resolveRes.json()) as {
      refundCny: number;
      compensationCny: number;
    };
    expect(resolveJson.refundCny).toBe(4);
    expect(resolveJson.compensationCny).toBe(12);
    // Root slashed 5 -> 0; Reseller waterfall-slashed 7 -> 93!
    expect(env.identity.getMerchantById(mRoot.id)!.depositBalanceCny).toBe(0);
    expect(env.identity.getMerchantById(mReseller.id)!.depositBalanceCny).toBe(
      93,
    );
    expect(getLedgerGlobalSum(env.db)).toBe(0);
  });

  it('blocks duplicate merchant application in open mode and blocks sanctioned/suspended merchant owners', async () => {
    const env = setupEnv();
    env.db.updateSystemSettings({ merchantOnboarding: 'open' });

    const userA = await env.createLoggedInUser('m5_open_a');
    const firstApp = await env.app.request(
      'http://127.0.0.1/api/me/merchant-application',
      {
        method: 'POST',
        headers: authHeaders(userA.cookie),
        body: JSON.stringify({
          proposedName: 'First Store A',
          plannedSourceTypes: ['official_payg'],
        }),
      },
    );
    expect(firstApp.status).toBe(201);
    const firstMerchantId = (
      (await firstApp.json()) as { merchant: { id: string } }
    ).merchant.id;

    // 2nd application blocked with 409
    const secondApp = await env.app.request(
      'http://127.0.0.1/api/me/merchant-application',
      {
        method: 'POST',
        headers: authHeaders(userA.cookie),
        body: JSON.stringify({
          proposedName: 'Second Store A',
          plannedSourceTypes: ['official_payg'],
        }),
      },
    );
    expect(secondApp.status).toBe(409);

    // Suspended/frozen merchant owner blocked with 403
    env.identity.updateMerchant(firstMerchantId, { status: 'suspended' });
    const sanctionedApp = await env.app.request(
      'http://127.0.0.1/api/me/merchant-application',
      {
        method: 'POST',
        headers: authHeaders(userA.cookie),
        body: JSON.stringify({
          proposedName: 'Evade Suspension Store',
          plannedSourceTypes: ['official_payg'],
        }),
      },
    );
    expect(sanctionedApp.status).toBe(403);
    expect(((await sanctionedApp.json()) as { error: string }).error).toBe(
      'merchant_sanctioned',
    );
  });

  it('forces live upstream test on merchant unquarantine (ignoring runTest: false)', async () => {
    const env = setupEnv({ allowPrivateUpstreamForMerchants: true });
    let upstreamHealthy = false;
    const upstream = await startHttpServer((_req, res) => {
      if (!upstreamHealthy) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'still broken' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_ok',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }],
        }),
      );
    });

    const seller = await env.createLoggedInUser('m5_unq_seller');
    env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: 'Quarantine Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    const chRes = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({
          name: 'Quarantined Channel',
          baseUrl: upstream.baseUrl,
          apiKey: 'sk-test',
          sourceType: 'official_payg',
          protocols: ['openai-chat'],
        }),
      },
    );
    expect(chRes.status).toBe(201);
    const chId = ((await chRes.json()) as { channel: { id: string } }).channel
      .id;
    env.repo.quarantineChannel(chId, 'banned');

    // Merchant passes runTest: false -> ignored, live test runs and fails -> stays quarantined!
    const failUnq = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chId}/unquarantine`,
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({ runTest: false }),
      },
    );
    expect(failUnq.status).toBe(200);
    expect(((await failUnq.json()) as { ok: boolean }).ok).toBe(false);
    expect(env.repo.getChannelById(chId)!.healthStatus).toBe('quarantined');

    // Once upstream recovers, unquarantine succeeds
    upstreamHealthy = true;
    const okUnq = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${chId}/unquarantine`,
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({ runTest: false }),
      },
    );
    expect(okUnq.status).toBe(200);
    expect(((await okUnq.json()) as { ok: boolean }).ok).toBe(true);
    expect(env.repo.getChannelById(chId)!.healthStatus).toBe('healthy');
  });

  it('isolates CH-... invites strictly per redeeming user on a shared wallet, revokes access immediately on invite delete, enforces group restriction on resellers, and isolates shared-wallet /api/me/ledger privacy', async () => {
    const env = setupEnv({ allowPrivateUpstreamForMerchants: true });
    const upstream = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_priv',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }],
          usage: { prompt_tokens: 1000, completion_tokens: 500 },
        }),
      );
    });

    const op = await env.createLoggedInUser('m5_iso_op', { role: 'operator' });
    const seller = await env.createLoggedInUser('m5_iso_seller');
    const sharedWallet = env.repo.createMember({
      name: 'Shared Team Wallet',
      totalCostLimitCny: 200,
      enforceTotalCostLimit: true,
    });
    const alice = await env.createLoggedInUser('m5_alice', {
      walletId: sharedWallet.id,
    });
    const bob = await env.createLoggedInUser('m5_bob', {
      walletId: sharedWallet.id,
    });

    const mSeller = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: 'Invite & Group Merchant',
      requiredDepositCny: 0,
    });
    const mAlice = env.identity.createMerchant({
      ownerUserId: alice.user.id,
      name: 'Alice Private Store',
      requiredDepositCny: 0,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: mAlice.id,
      amountCny: 20,
    });
    env.repo.invalidateCaches();

    // 1. Invite channel: Alice redeems CH-... -> ONLY Alice gets access, NOT co-user Bob on sharedWallet!
    const invCh = env.repo.createChannel({
      name: 'Exclusive Invite Node',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-inv',
      upstreamModel: 'invite-only-model',
      modelPatterns: ['invite-only-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: mSeller.id,
      visibility: 'invite',
      allowResale: true,
    });
    const inv = env.merchantPortal.createChannelInvites(invCh.id, mSeller.id, {
      count: 1,
      maxUses: 1,
    })[0]!;

    const redeemAlice = await env.app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authHeaders(alice.cookie),
        body: JSON.stringify({ code: inv.code }),
      },
    );
    expect(redeemAlice.status).toBe(200);

    const aliceCall = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${alice.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'invite-only-model',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(aliceCall.status).toBe(200);
    const aliceReqId = aliceCall.headers.get('x-flash-studio-request-id')!;

    // Bob on same shared wallet MUST NOT inherit Alice's CH-... invite grant!
    const bobCall = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bob.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'invite-only-model',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(bobCall.status).toBe(400);
    const bobUnlockedRes = await env.app.request(
      'http://127.0.0.1/api/me/channel-access',
      { headers: { cookie: bob.cookie } },
    );
    expect(
      ((await bobUnlockedRes.json()) as { channels: unknown[] }).channels,
    ).toHaveLength(0);

    // Deleting the invite immediately revokes Alice's access too!
    const delInvRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${invCh.id}/invites/${inv.id}`,
      { method: 'DELETE', headers: authHeaders(seller.cookie) },
    );
    expect(delInvRes.status).toBe(200);

    const aliceAfterRevoke = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${alice.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'invite-only-model',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(aliceAfterRevoke.status).toBe(400);

    // 2. Shared-wallet /api/me/ledger privacy: Alice had deposit_lock + complaint_refund, Bob must NOT see them!
    const cmpRes = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: authHeaders(alice.cookie),
      body: JSON.stringify({
        requestId: aliceReqId,
        reasonCode: 'suspected_fake_model',
        userEvidence: 'test',
        runFollowupSync: false,
      }),
    });
    expect(cmpRes.status).toBe(201);
    const cmpId = ((await cmpRes.json()) as { complaint: { id: string } })
      .complaint.id;
    const resCmp = await env.app.request(
      `http://127.0.0.1/api/complaints/${cmpId}/resolve`,
      {
        method: 'POST',
        headers: authHeaders(op.cookie),
        body: JSON.stringify({
          decision: 'upheld_refund_1x',
          resolutionNote: 'Refund Alice',
        }),
      },
    );
    expect(resCmp.status).toBe(200);

    const bobLedgerRes = await env.app.request(
      'http://127.0.0.1/api/me/ledger',
      { headers: { cookie: bob.cookie } },
    );
    expect(bobLedgerRes.status).toBe(200);
    const bobLedger = (
      (await bobLedgerRes.json()) as {
        items: Array<{ kind: string; merchantId: string | null }>;
      }
    ).items;
    expect(bobLedger.some((e) => e.kind === 'deposit_lock')).toBe(false);
    expect(bobLedger.some((e) => e.kind === 'complaint_refund')).toBe(false);
    expect(bobLedger.some((e) => e.kind === 'usage_charge')).toBe(false);

    const aliceLedgerRes = await env.app.request(
      'http://127.0.0.1/api/me/ledger',
      { headers: { cookie: alice.cookie } },
    );
    const aliceLedger = (
      (await aliceLedgerRes.json()) as {
        items: Array<{ kind: string }>;
      }
    ).items;
    expect(aliceLedger.some((e) => e.kind === 'deposit_lock')).toBe(true);
    expect(aliceLedger.some((e) => e.kind === 'complaint_refund')).toBe(true);

    // 3. Group-restricted reseller cannot launder out-of-group channel into 'default'
    const vipCh = env.repo.createChannel({
      name: 'VIP Group Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-vip',
      upstreamModel: 'vip-model',
      protocols: ['openai-chat'],
      channelGroup: 'vip-only',
      ownerMerchantId: mSeller.id,
      visibility: 'public',
      allowResale: true,
    });
    const restrictedReseller = await env.createLoggedInUser('m5_grp_reseller', {
      allowedGroups: ['standard'],
    });
    env.identity.createMerchant({
      ownerUserId: restrictedReseller.user.id,
      name: 'Restricted Group Reseller',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    const catalogRes = await env.app.request(
      'http://127.0.0.1/api/merchant/resale-catalog',
      { headers: { cookie: restrictedReseller.cookie } },
    );
    const catalogIds = (
      (await catalogRes.json()) as { items: Array<{ channelId: string }> }
    ).items.map((i) => i.channelId);
    expect(catalogIds).not.toContain(vipCh.id);

    const launderAttempt = await env.app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authHeaders(restrictedReseller.cookie),
        body: JSON.stringify({
          name: 'Laundered Default Channel',
          upstreamChannelId: vipCh.id,
          channelGroup: 'default',
          merchantMultiplier: 1.2,
        }),
      },
    );
    expect(launderAttempt.status).toBe(403);
    expect(((await launderAttempt.json()) as { error: string }).error).toBe(
      'upstream_group_not_allowed',
    );
  });

  it('verifies proxy 400 on visibilityOrCascadeFilteredAll without touching lastUsedAt, analytics complaint reversals, poller skipping resale, team-grants rate limit, and hopDepth alias', async () => {
    const env = setupEnv();
    const seller = await env.createLoggedInUser('m5_p2_seller');
    const buyer = await env.createLoggedInUser('m5_p2_buyer');
    const mSeller = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: 'P2 Seller',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    // Private channel blocks outsider via visibilityOrCascadeFilteredAll -> 400 without mutating lastUsedAt
    const privCh = env.repo.createChannel({
      name: 'Private Only',
      providerPreset: 'custom',
      baseUrl: 'https://priv.example.com',
      apiKey: 'sk-priv',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: mSeller.id,
      visibility: 'private',
      allowResale: true,
    });
    expect(env.repo.getApiKeyById(buyer.apiKey.id)!.lastUsedAt).toBeNull();
    const blocked = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(blocked.status).toBe(400);
    expect(env.repo.getApiKeyById(buyer.apiKey.id)!.lastUsedAt).toBeNull();

    // hopDepth & resaleDepth returned on PublicChannelView & MerchantChannelView; deleteChannel disables downstream resale
    const pubRoot = env.repo.createChannel({
      name: 'Pub Root',
      providerPreset: 'custom',
      baseUrl: 'https://pub.example.com',
      apiKey: 'sk-pub',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: mSeller.id,
      visibility: 'public',
      allowResale: true,
    });
    const mReseller = env.identity.createMerchant({
      ownerUserId: buyer.user.id,
      name: 'Hop Reseller',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();
    const hop2 = env.repo.createChannel({
      name: 'Hop 2',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      ownerMerchantId: mReseller.id,
      visibility: 'public',
      upstreamChannelId: pubRoot.id,
      merchantMultiplier: 1.5,
      sourceType: 'self_hosted',
    });
    const pubView = env.repo.toPublicChannel(hop2);
    expect(pubView.hopDepth).toBe(2);
    expect(pubView.resaleDepth).toBe(2);

    // SelfHostedTelemetryPoller skips resale channels
    const fetchSpy = vi.fn();
    const poller = new SelfHostedTelemetryPoller(env.repo, {
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    await poller.pollChannelOnce(hop2);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Deleting pubRoot disables orphaned downstream hop2
    expect(env.repo.deleteChannel(pubRoot.id)).toBe(true);
    expect(env.repo.getChannelById(hop2.id)!.enabled).toBe(false);

    // team-grants rate limiter blocks after 20 attempts/min
    for (let i = 0; i < 20; i += 1) {
      const r = await env.app.request(
        `http://127.0.0.1/api/merchant/channels/${privCh.id}/team-grants`,
        {
          method: 'POST',
          headers: authHeaders(seller.cookie),
          body: JSON.stringify({ targetIdentifier: `nonexistent_${i}` }),
        },
      );
      expect(r.status).toBe(404);
    }
    const rateLimited = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${privCh.id}/team-grants`,
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({ targetIdentifier: 'nonexistent_21' }),
      },
    );
    expect(rateLimited.status).toBe(429);

    // Analytics & Leaderboard include complaint_reversal & complaint_commission_reversal without inflating request count
    const now = Date.now();
    env.db.raw
      .prepare(
        `INSERT INTO ledger_entries (id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note)
         VALUES (?, ?, ?, 'merchant_pending', ?, 'merchant_earning', 9.0, ?, 0, 'earn'),
                (?, ?, ?, 'platform', 'platform', 'platform_commission', 1.0, ?, 0, 'comm'),
                (?, ?, ?, 'merchant_pending', ?, 'complaint_reversal', -9.0, ?, 0, 'rev earn'),
                (?, ?, ?, 'platform', 'platform', 'complaint_commission_reversal', -1.0, ?, 0, 'rev comm')`,
      )
      .run(
        'led_a1',
        now,
        'req_rev_test',
        mSeller.id,
        mSeller.id,
        'led_a2',
        now,
        'req_rev_test',
        mSeller.id,
        'led_a3',
        now,
        'req_rev_test',
        mSeller.id,
        mSeller.id,
        'led_a4',
        now,
        'req_rev_test',
        mSeller.id,
      );
    const analytics = env.merchantPortal.getMerchantOverviewAnalytics(
      mSeller.id,
      7,
      now,
    );
    expect(analytics.totalRequests).toBe(1);
    expect(analytics.netEarningCny).toBe(0);
    expect(analytics.platformCommissionCny).toBe(0);
    const leaderboard = env.merchantPortal.getMerchantsLeaderboard(7, now);
    const sellerRow = leaderboard.find((m) => m.merchantId === mSeller.id)!;
    expect(sellerRow.requests).toBe(1);
    expect(sellerRow.netEarningCny).toBe(0);
    expect(sellerRow.platformCommissionCny).toBe(0);
  });
});
