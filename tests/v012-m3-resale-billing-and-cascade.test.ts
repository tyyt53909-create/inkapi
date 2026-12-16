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
import { MysteryShopperEngine } from '../server/core/mystery-shopper.js';
import { resolveMaxEligibleCompoundMultiplier } from '../server/core/proxy.js';
import {
  buildChannelAccessContext,
  buildRoutePlan,
  resolveEligibleChannelEntries,
} from '../server/core/router.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-studio-v012-m3-'): string {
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

async function startMockUpstream(): Promise<{
  baseUrl: string;
  getReceivedModels: () => string[];
}> {
  const receivedModels: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      model?: string;
      stream?: boolean;
    };
    const model = parsed.model ?? 'deepseek-v4.1-flash';
    receivedModels.push(model);

    if (parsed.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl_stream_m3',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: 'Stream OK' } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl_stream_m3',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 100_000,
            completion_tokens: 50_000,
            total_tokens: 150_000,
          },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // 100k input (@10/M = 1.0) + 50k output (@20/M = 1.0) => baseCny = 2.00
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl_m3',
        object: 'chat.completion',
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: `Served by root (${model})` },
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

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to start mock upstream');
  }
  return {
    baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`),
    getReceivedModels: () => receivedModels,
  };
}

function setupEnv() {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    allowPrivateUpstreamForMerchants: true,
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
        label: 'Test Flat Rate',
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
  const mysteryShopper = new MysteryShopperEngine(db, repo);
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
    opts?: {
      role?: 'operator' | 'user';
      initialBalanceCny?: number;
      priceMultiplier?: number;
      allowedSourceTypes?: Array<
        'official_payg' | 'subscription_relay' | 'self_hosted'
      >;
    },
  ) => {
    const wallet = repo.createMember({
      name: `${username} Wallet`,
      totalCostLimitCny: opts?.initialBalanceCny ?? 500,
      enforceTotalCostLimit: true,
    });
    const user = await identity.createUser({
      username,
      password: 'password123',
      role: opts?.role ?? 'user',
      walletMemberId: wallet.id,
      allowedSourceTypes: opts?.allowedSourceTypes,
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
      priceMultiplier: opts?.priceMultiplier ?? 1.0,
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

describe('v0.12.0 M3: 1-3 hop resale routing, zero-sum multi-hop billing, cascade propagation & underlying-merchant attribution', () => {
  it('executes 1-hop, 2-hop, and 3-hop resale with exact per-hop splits, custom commission, key discount platform_adjust, T+7 holds, transparent headers/logs/market reputation, deduplication & compound budget reservation', async () => {
    const env = setupEnv();
    const upstream = await startMockUpstream();

    const uRoot = await env.createLoggedInUser('m3_root', {
      initialBalanceCny: 500,
    });
    const uMid = await env.createLoggedInUser('m3_mid', {
      initialBalanceCny: 500,
    });
    const uEntry = await env.createLoggedInUser('m3_entry', {
      initialBalanceCny: 500,
    });
    const buyer = await env.createLoggedInUser('m3_buyer', {
      initialBalanceCny: 500,
      priceMultiplier: 0.8, // 20% key discount -> platform_adjust absorbs!
    });
    const midBuyer = await env.createLoggedInUser('m3_mid_buyer', {
      initialBalanceCny: 500,
    });
    const operatorUser = await env.createLoggedInUser('m3_operator', {
      role: 'operator',
      initialBalanceCny: 500,
    });

    // Root A: custom 5% commission, T+7 holds, 100 CNY deposit locked
    const mRoot = env.identity.createMerchant({
      ownerUserId: uRoot.user.id,
      name: 'Root Supplier A',
      commissionRate: 0.05,
      settlementDelayDays: 7,
      requiredDepositCny: 50,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: mRoot.id,
      amountCny: 100,
    });

    // Reseller B: null commissionRate (inherits default 10%), T+7 holds
    const mMid = env.identity.createMerchant({
      ownerUserId: uMid.user.id,
      name: 'Reseller B',
      commissionRate: null,
      settlementDelayDays: 7,
      requiredDepositCny: 0,
    });

    // Reseller C: custom 20% commission, T+0 instant settlement, 50 CNY deposit locked
    const mEntry = env.identity.createMerchant({
      ownerUserId: uEntry.user.id,
      name: 'Reseller C',
      commissionRate: 0.2,
      settlementDelayDays: 0,
      requiredDepositCny: 50,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: mEntry.id,
      amountCny: 50,
    });
    env.repo.invalidateCaches();

    // 1-hop root channel (team-only, shared with mMid; reputationScore set to 91.5 to test market projection)
    const chRoot = env.repo.createChannel({
      name: 'Root Direct A',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-root-physical',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: mRoot.id,
      visibility: 'team',
      sourceType: 'official_payg',
      merchantMultiplier: 2.0,
      allowResale: true,
    });
    env.db.raw
      .prepare(
        "UPDATE channels SET reputation_score = 91.5, verification_status = 'verified' WHERE id = ?",
      )
      .run(chRoot.id);
    env.repo.invalidateCaches();
    env.merchantPortal.addTeamGrant(chRoot.id, uMid.user.id, uRoot.user.id);

    // 2-hop resale wrapper by mMid (team-only, shared with mEntry and midBuyer)
    const chMid = env.repo.createChannel({
      name: 'Resale Mid B',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      ownerMerchantId: mMid.id,
      visibility: 'team',
      sourceType: 'official_payg',
      merchantMultiplier: 1.5,
      allowResale: true,
      upstreamChannelId: chRoot.id,
    });
    env.merchantPortal.addTeamGrant(chMid.id, uEntry.user.id, uMid.user.id);
    env.merchantPortal.addTeamGrant(chMid.id, midBuyer.user.id, uMid.user.id);

    // 3-hop public resale wrapper by mEntry
    const chEntry = env.repo.createChannel({
      name: 'Resale Public C',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      ownerMerchantId: mEntry.id,
      visibility: 'public',
      sourceType: 'official_payg',
      merchantMultiplier: 1.25,
      allowResale: true,
      upstreamChannelId: chMid.id,
    });

    // --- Verify direct-vs-resale deduplication & compound multiplier reservation ---
    // uRoot has direct access to chRoot (2.0x) AND public access to chEntry (7.5x -> same C_root!).
    // Router must deduplicate to chRoot (2.0x) so uRoot is NOT charged 7.5x!
    const allChannels = env.repo.listChannels();
    const rootCtx = buildChannelAccessContext({
      repo: env.repo,
      portalRepo: env.merchantPortal,
      allChannels,
      ownerUserId: uRoot.user.id,
      walletMemberId: uRoot.wallet.id,
    });
    const rootResolved = resolveEligibleChannelEntries({
      allChannels,
      caller: rootCtx.caller,
      resaleResolver: rootCtx.resaleResolver,
    });
    const rootPlan = buildRoutePlan({
      channels: rootResolved.eligibleEntries.map((e) => e.physicalChannel),
      resolvedEntries: rootResolved.eligibleEntries,
      clientProtocol: 'openai-chat',
      runtime: env.runtime,
      fingerprint: 'fp-dedup-root',
      requestModel: 'deepseek-v4.1-flash',
      settings: env.db.getSystemSettings(),
    });
    expect(rootPlan.candidates).toHaveLength(1);
    expect(rootPlan.candidates[0]!.entryChannel.id).toBe(chRoot.id);
    expect(rootPlan.candidates[0]!.isResale).toBe(false);
    expect(rootPlan.candidates[0]!.compoundMultiplier).toBe(2.0);
    expect(
      resolveMaxEligibleCompoundMultiplier(rootResolved.eligibleEntries),
    ).toBe(2.0);

    // Buyer ONLY has access to chEntry (public) -> compoundMultiplier = 2.0 * 1.5 * 1.25 = 3.75!
    const buyerCtx = buildChannelAccessContext({
      repo: env.repo,
      portalRepo: env.merchantPortal,
      allChannels,
      ownerUserId: buyer.user.id,
      walletMemberId: buyer.wallet.id,
    });
    const buyerResolved = resolveEligibleChannelEntries({
      allChannels,
      caller: buyerCtx.caller,
      resaleResolver: buyerCtx.resaleResolver,
    });
    expect(
      resolveMaxEligibleCompoundMultiplier(buyerResolved.eligibleEntries),
    ).toBe(3.75);

    // --- 1-hop execution (uRoot calls direct chRoot) ---
    const res1Hop = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${uRoot.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: '1-hop test' }],
        }),
      },
    );
    expect(res1Hop.status).toBe(200);
    expect(res1Hop.headers.get('x-flash-studio-resale')).toBeNull();
    expect(res1Hop.headers.get('x-flash-studio-channel')).toBeNull();
    expect(getLedgerGlobalSum(env.db)).toBe(0);

    // --- 2-hop execution (midBuyer has team access to chMid -> chRoot, and also sees public chEntry;
    // deduplication picks cheaper chMid 3.0x over chEntry 3.75x!) ---
    const res2Hop = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${midBuyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: '2-hop test' }],
        }),
      },
    );
    expect(res2Hop.status).toBe(200);
    expect(res2Hop.headers.get('x-flash-studio-resale')).toBe('true');
    expect(res2Hop.headers.get('x-flash-studio-channel')).toBeNull();
    const req2Id = res2Hop.headers.get('x-flash-studio-request-id')!;
    const req2Entries = env.db.raw
      .prepare('SELECT * FROM ledger_entries WHERE request_id = ?')
      .all(req2Id) as Array<{
      kind: string;
      merchant_id: string | null;
      hop: number;
      amount_cny: number;
      account_type: string;
    }>;
    // Base = 2.0; Hop 1 (mRoot 2.0x, 5%): gross=4.0, earning=3.80, comm=0.20;
    // Hop 0 (mMid 1.5x, 10%): gross=6.0, margin=2.0, earning=1.80, comm=0.20; userCharge=-6.0
    expect(
      req2Entries.find((e) => e.kind === 'usage_charge')?.amount_cny,
    ).toBe(-6);
    expect(
      req2Entries.find(
        (e) => e.kind === 'merchant_earning' && e.merchant_id === mRoot.id,
      )?.amount_cny,
    ).toBe(3.8);
    expect(
      req2Entries.find(
        (e) => e.kind === 'platform_commission' && e.merchant_id === mRoot.id,
      )?.amount_cny,
    ).toBe(0.2);
    expect(
      req2Entries.find(
        (e) => e.kind === 'merchant_earning' && e.merchant_id === mMid.id,
      )?.amount_cny,
    ).toBe(1.8);
    expect(
      req2Entries.find(
        (e) => e.kind === 'platform_commission' && e.merchant_id === mMid.id,
      )?.amount_cny,
    ).toBe(0.2);
    expect(getLedgerGlobalSum(env.db)).toBe(0);

    // --- 3-hop execution with 0.8x key discount (buyer calls public chEntry -> chMid -> chRoot) ---
    const res3Hop = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: '3-hop discount test' }],
        }),
      },
    );
    expect(res3Hop.status).toBe(200);
    expect(res3Hop.headers.get('x-flash-studio-resale')).toBe('true');
    // Non-operator buyer must NOT see x-flash-studio-channel
    expect(res3Hop.headers.get('x-flash-studio-channel')).toBeNull();
    const req3Id = res3Hop.headers.get('x-flash-studio-request-id')!;

    // Verify request_logs attribution columns
    const log3 = env.db.raw
      .prepare('SELECT * FROM request_logs WHERE id = ?')
      .get(req3Id) as {
      channel_id: string;
      served_channel_id: string;
      merchant_id: string;
      underlying_merchant_id: string;
      cost_cny: number;
      billing_hops_json: string;
    };
    expect(log3.channel_id).toBe(chEntry.id);
    expect(log3.served_channel_id).toBe(chRoot.id);
    expect(log3.merchant_id).toBe(mEntry.id);
    expect(log3.underlying_merchant_id).toBe(mRoot.id);
    expect(log3.cost_cny).toBe(6); // 2.0 * 2.0 * 1.5 * 1.25 * 0.8 = 6.0

    // Verify exact 3-hop ledger entries
    const req3Entries = env.db.raw
      .prepare('SELECT * FROM ledger_entries WHERE request_id = ?')
      .all(req3Id) as Array<{
      kind: string;
      merchant_id: string | null;
      hop: number;
      amount_cny: number;
      account_type: string;
    }>;
    // Hop 2 (mRoot): earning=3.80 (merchant_pending T+7), comm=0.20
    // Hop 1 (mMid):  earning=1.80 (merchant_pending T+7), comm=0.20
    // Hop 0 (mEntry): gross=7.50, cost=6.00, margin=1.50, comm 20%=0.30, earning=1.20 (wallet T+0!)
    // User charge: -6.00, platform_adjust: 6.00 - 7.50 = -1.50
    expect(
      req3Entries.find((e) => e.kind === 'usage_charge')?.amount_cny,
    ).toBe(-6);
    expect(
      req3Entries.find((e) => e.kind === 'platform_adjust')?.amount_cny,
    ).toBe(-1.5);
    const hop2Earn = req3Entries.find(
      (e) => e.kind === 'merchant_earning' && e.hop === 2,
    );
    expect(hop2Earn?.merchant_id).toBe(mRoot.id);
    expect(hop2Earn?.amount_cny).toBe(3.8);
    expect(hop2Earn?.account_type).toBe('merchant_pending');
    expect(
      req3Entries.find(
        (e) => e.kind === 'platform_commission' && e.hop === 2,
      )?.amount_cny,
    ).toBe(0.2);

    const hop1Earn = req3Entries.find(
      (e) => e.kind === 'merchant_earning' && e.hop === 1,
    );
    expect(hop1Earn?.merchant_id).toBe(mMid.id);
    expect(hop1Earn?.amount_cny).toBe(1.8);
    expect(hop1Earn?.account_type).toBe('merchant_pending');
    expect(
      req3Entries.find(
        (e) => e.kind === 'platform_commission' && e.hop === 1,
      )?.amount_cny,
    ).toBe(0.2);

    const hop0Earn = req3Entries.find(
      (e) => e.kind === 'merchant_earning' && e.hop === 0,
    );
    expect(hop0Earn?.merchant_id).toBe(mEntry.id);
    expect(hop0Earn?.amount_cny).toBe(1.2);
    expect(hop0Earn?.account_type).toBe('wallet'); // T+0 settled directly to owner wallet!
    expect(
      req3Entries.find(
        (e) => e.kind === 'platform_commission' && e.hop === 0,
      )?.amount_cny,
    ).toBe(0.3);

    // T+7 settlement_holds created for hop 1 & hop 2 only (hop 0 is T+0)
    const req3Holds = env.db.raw
      .prepare(
        'SELECT merchant_id, hop, amount_cny, status FROM settlement_holds WHERE request_id = ? ORDER BY hop ASC',
      )
      .all(req3Id) as Array<{
      merchant_id: string;
      hop: number;
      amount_cny: number;
      status: string;
    }>;
    expect(req3Holds).toEqual([
      { merchant_id: mMid.id, hop: 1, amount_cny: 1.8, status: 'pending' },
      { merchant_id: mRoot.id, hop: 2, amount_cny: 3.8, status: 'pending' },
    ]);
    expect(getLedgerGlobalSum(env.db)).toBe(0);

    // Operator caller gets BOTH x-flash-studio-resale: true AND x-flash-studio-channel
    const resOp = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${operatorUser.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'op 3-hop' }],
        }),
      },
    );
    expect(resOp.status).toBe(200);
    expect(resOp.headers.get('x-flash-studio-resale')).toBe('true');
    expect(decodeURIComponent(resOp.headers.get('x-flash-studio-channel')!)).toBe(
      'Resale Public C',
    );
    expect(getLedgerGlobalSum(env.db)).toBe(0);

    // Verify /api/me/logs returns isResale: true for buyer
    const meLogsRes = await env.app.request('http://127.0.0.1/api/me/logs', {
      headers: authHeaders(buyer.cookie, false),
    });
    expect(meLogsRes.status).toBe(200);
    const meLogsJson = (await meLogsRes.json()) as {
      items: Array<{ id: string; isResale: boolean; sourceType: string }>;
    };
    const buyerLog = meLogsJson.items.find((i) => i.id === req3Id);
    expect(buyerLog).toBeDefined();
    expect(buyerLog!.isResale).toBe(true);
    expect(buyerLog!.sourceType).toBe('official_payg');

    // Verify /api/market/reputation exposes isResale: true and C_root's real reputation score (91.5)
    const marketRes = await env.app.request(
      'http://127.0.0.1/api/market/reputation',
      {
        headers: authHeaders(buyer.cookie, false),
      },
    );
    expect(marketRes.status).toBe(200);
    const marketJson = (await marketRes.json()) as {
      items: Array<{
        merchantId: string;
        isResale: boolean;
        reputationScore: number;
        channels: Array<{ isResale: boolean; reputationScore: number }>;
      }>;
    };
    const entryCard = marketJson.items.find((i) => i.merchantId === mEntry.id);
    expect(entryCard).toBeDefined();
    expect(entryCard!.isResale).toBe(true);
    expect(entryCard!.reputationScore).toBe(91.5);
    expect(entryCard!.channels[0]?.isResale).toBe(true);
    expect(entryCard!.channels[0]?.reputationScore).toBe(91.5);
  });

  it('enforces S3-D5 source preference against C_root.sourceType, supports model narrowing/mapping & SSE resale, and cascades upstream allowResale/disable/quarantine/suspend/team-revoke/deposit immediately', async () => {
    const env = setupEnv();
    const upstream = await startMockUpstream();

    const uRoot = await env.createLoggedInUser('m3_cas_root', {
      initialBalanceCny: 300,
    });
    const uMid = await env.createLoggedInUser('m3_cas_mid', {
      initialBalanceCny: 300,
    });
    const uEntry = await env.createLoggedInUser('m3_cas_entry', {
      initialBalanceCny: 300,
    });
    const paygOnlyBuyer = await env.createLoggedInUser('m3_payg_only', {
      allowedSourceTypes: ['official_payg'],
    });
    const anySourceBuyer = await env.createLoggedInUser('m3_any_buyer');

    const mRoot = env.identity.createMerchant({
      ownerUserId: uRoot.user.id,
      name: 'Sub Root Merchant',
      requiredDepositCny: 50,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: mRoot.id,
      amountCny: 50,
    });
    const mMid = env.identity.createMerchant({
      ownerUserId: uMid.user.id,
      name: 'Cascade Mid Merchant',
      requiredDepositCny: 0,
    });
    const mEntry = env.identity.createMerchant({
      ownerUserId: uEntry.user.id,
      name: 'Cascade Entry Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    // Physical root is subscription_relay (team-shared with mMid), supporting ['sub-alpha', 'sub-beta']
    const chRoot = env.repo.createChannel({
      name: 'Sub Root Physical',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-sub-root',
      upstreamModel: '*',
      modelPatterns: ['sub-alpha', 'sub-beta'],
      protocols: ['openai-chat'],
      ownerMerchantId: mRoot.id,
      visibility: 'team',
      sourceType: 'subscription_relay',
      merchantMultiplier: 1.0,
      allowResale: true,
      protectionPolicy: { minIntervalMs: 0, jitterMs: 0 },
    });
    const rootTeamGrant = env.merchantPortal.addTeamGrant(
      chRoot.id,
      uMid.user.id,
      uRoot.user.id,
    );

    // 2nd hop (mMid): public wrapper (requires no deposit since mMid.requiredDepositCny=0)
    const chMid = env.repo.createChannel({
      name: 'Cascade Mid Wrapper',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      ownerMerchantId: mMid.id,
      visibility: 'public',
      // Even if a wrapper falsely stored official_payg, router MUST check C_root.sourceType!
      sourceType: 'official_payg',
      merchantMultiplier: 1.2,
      allowResale: true,
      upstreamChannelId: chRoot.id,
    });

    // 3rd hop (mEntry): narrows & remaps 'acme-alpha' -> 'sub-alpha' (excludes 'sub-beta')
    const chEntry = env.repo.createChannel({
      name: 'Cascade Public Wrapper',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: '*',
      modelPatterns: ['acme-alpha'],
      modelMap: { 'acme-alpha': 'sub-alpha' },
      protocols: ['openai-chat'],
      ownerMerchantId: mEntry.id,
      visibility: 'public',
      sourceType: 'official_payg',
      merchantMultiplier: 1.25,
      allowResale: true,
      upstreamChannelId: chMid.id,
    });

    // 1. S3-D5: paygOnlyBuyer rejects subscription_relay -> CANNOT route through chEntry or chMid!
    const paygModelsRes = await env.app.request('http://127.0.0.1/v1/models', {
      headers: { authorization: `Bearer ${paygOnlyBuyer.plaintextKey}` },
    });
    const paygModels = (
      (await paygModelsRes.json()) as { data: Array<{ id: string }> }
    ).data.map((d) => d.id);
    expect(paygModels).toEqual([]);

    const paygChatRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${paygOnlyBuyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'acme-alpha',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(paygChatRes.status).toBe(403);

    // 2. anySourceBuyer routes cleanly through chEntry with model mapping + SSE streaming!
    const streamRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${anySourceBuyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'acme-alpha',
          stream: true,
          messages: [{ role: 'user', content: 'stream resale' }],
        }),
      },
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('x-flash-studio-resale')).toBe('true');
    expect(streamRes.headers.get('x-flash-studio-source')).toBe(
      'subscription_relay',
    );
    expect(streamRes.headers.get('x-flash-studio-channel')).toBeNull();
    const sseText = await streamRes.text();
    expect(sseText).toContain('Stream OK');
    expect(upstream.getReceivedModels()).toContain('sub-alpha');
    expect(getLedgerGlobalSum(env.db)).toBe(0);

    const callResale = async () =>
      env.app.request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${anySourceBuyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'acme-alpha',
          messages: [{ role: 'user', content: 'cascade check' }],
        }),
      });

    const getBuyerModels = async () => {
      const r = await env.app.request('http://127.0.0.1/v1/models', {
        headers: { authorization: `Bearer ${anySourceBuyer.plaintextKey}` },
      });
      return ((await r.json()) as { data: Array<{ id: string }> }).data.map(
        (d) => d.id,
      );
    };

    // Baseline healthy
    expect((await callResale()).status).toBe(200);
    expect(await getBuyerModels()).toContain('acme-alpha');

    // Cascade (a): upstream allowResale = false -> immediate block on entire 3-hop chain
    env.repo.updateChannel(chRoot.id, { allowResale: false });
    expect((await callResale()).status).toBe(400);
    expect(await getBuyerModels()).not.toContain('acme-alpha');
    env.repo.updateChannel(chRoot.id, { allowResale: true });
    expect((await callResale()).status).toBe(200);

    // Cascade (b): upstream channel disabled -> immediate block
    env.repo.updateChannel(chRoot.id, { enabled: false });
    expect((await callResale()).status).toBe(400);
    expect(await getBuyerModels()).not.toContain('acme-alpha');
    env.repo.updateChannel(chRoot.id, { enabled: true });
    expect((await callResale()).status).toBe(200);

    // Cascade (c): upstream channel quarantined (L3 ban) -> immediate block
    env.repo.quarantineChannel(chRoot.id, 'account_banned: test');
    expect((await callResale()).status).toBe(400);
    expect(await getBuyerModels()).not.toContain('acme-alpha');
    env.repo.unquarantineChannel(chRoot.id);
    expect((await callResale()).status).toBe(200);

    // Cascade (d): upstream merchant suspended -> immediate block
    env.identity.updateMerchant(mRoot.id, { status: 'suspended' });
    env.repo.invalidateCaches();
    expect((await callResale()).status).toBe(400);
    expect(await getBuyerModels()).not.toContain('acme-alpha');
    env.identity.updateMerchant(mRoot.id, { status: 'active' });
    env.repo.invalidateCaches();
    expect((await callResale()).status).toBe(200);

    // Cascade (e): revoking reseller mMid's team grant on chRoot -> immediate block
    env.merchantPortal.removeTeamGrant(chRoot.id, rootTeamGrant.id);
    expect((await callResale()).status).toBe(400);
    expect(await getBuyerModels()).not.toContain('acme-alpha');
    env.merchantPortal.addTeamGrant(chRoot.id, uMid.user.id, uRoot.user.id);
    expect((await callResale()).status).toBe(200);

    // Cascade (f): upstream public channel deposit drops below required threshold -> immediate block
    env.repo.updateChannel(chRoot.id, { visibility: 'public' });
    expect((await callResale()).status).toBe(200);
    env.db.raw
      .prepare('UPDATE merchants SET deposit_balance_cny = 10 WHERE id = ?')
      .run(mRoot.id);
    env.db.invalidateMerchantCache();
    env.repo.invalidateCaches();
    expect((await callResale()).status).toBe(400);
    expect(await getBuyerModels()).not.toContain('acme-alpha');
    expect(chEntry.id).toBeTruthy();
  });

  it('skips mystery shopper automatic probes on resale wrappers, blocks chain-wide self-complaints, and attributes upheld_fraud_4x 3x deposit slash & -25 reputation strictly to C_root merchant while reversing all 3 hops zero-sum', async () => {
    const env = setupEnv();
    const upstream = await startMockUpstream();

    const opAdmin = await env.createLoggedInUser('m3_cmp_admin', {
      role: 'operator',
    });
    const uRoot = await env.createLoggedInUser('m3_cmp_root', {
      initialBalanceCny: 500,
    });
    const uMid = await env.createLoggedInUser('m3_cmp_mid', {
      initialBalanceCny: 500,
    });
    const uEntry = await env.createLoggedInUser('m3_cmp_entry', {
      initialBalanceCny: 500,
    });
    const buyer = await env.createLoggedInUser('m3_cmp_buyer', {
      initialBalanceCny: 500,
    });

    const mRoot = env.identity.createMerchant({
      ownerUserId: uRoot.user.id,
      name: 'Fraud Root A',
      commissionRate: 0.1,
      settlementDelayDays: 7, // T+7 pending
      requiredDepositCny: 50,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: mRoot.id,
      amountCny: 100,
    });

    const mMid = env.identity.createMerchant({
      ownerUserId: uMid.user.id,
      name: 'Middle Reseller B',
      commissionRate: 0.1,
      settlementDelayDays: 7, // T+7 pending
      requiredDepositCny: 50,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: mMid.id,
      amountCny: 100,
    });

    const mEntry = env.identity.createMerchant({
      ownerUserId: uEntry.user.id,
      name: 'Entry Reseller C',
      commissionRate: 0.1,
      settlementDelayDays: 0, // T+0 instant settled (verifies mixed pending + settled clawback!)
      requiredDepositCny: 50,
    });
    env.settlement.lockMerchantDeposit({
      merchantId: mEntry.id,
      amountCny: 100,
    });
    env.repo.invalidateCaches();

    const chRoot = env.repo.createChannel({
      name: 'Physical Root Fraud Node',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-fraud-root',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: mRoot.id,
      visibility: 'team',
      sourceType: 'official_payg',
      merchantMultiplier: 1.0,
      allowResale: true,
    });
    env.merchantPortal.addTeamGrant(chRoot.id, uMid.user.id, uRoot.user.id);

    const chMid = env.repo.createChannel({
      name: 'Mid Wrapper B',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      ownerMerchantId: mMid.id,
      visibility: 'team',
      sourceType: 'official_payg',
      merchantMultiplier: 1.5,
      allowResale: true,
      upstreamChannelId: chRoot.id,
    });
    env.merchantPortal.addTeamGrant(chMid.id, uEntry.user.id, uMid.user.id);

    const chEntry = env.repo.createChannel({
      name: 'Entry Wrapper C',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      channelGroup: 'entry-resale',
      ownerMerchantId: mEntry.id,
      visibility: 'public',
      sourceType: 'official_payg',
      merchantMultiplier: 2.0,
      allowResale: true,
      upstreamChannelId: chMid.id,
    });

    // 1. Mystery shopper automatic probe MUST skip resale wrapper channels
    const skippedResaleProbe = await env.mysteryShopper.runProbe({
      channelId: chEntry.id,
      triggerType: 'scheduled',
      bypassBudget: true,
    });
    expect(skippedResaleProbe.skipped).toBe(true);
    expect(skippedResaleProbe.skipReason).toBe('resale_channel_skipped');

    // 2. Execute a 3-hop request from buyer -> base=2.0, hop2(root)=2.0, hop1(mid)=3.0, hop0(entry)=6.0
    const proxyRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'suspected fake response' }],
        }),
      },
    );
    expect(proxyRes.status).toBe(200);
    const reqId = proxyRes.headers.get('x-flash-studio-request-id')!;
    expect(getLedgerGlobalSum(env.db)).toBe(0);

    // Check pre-complaint state:
    // hop 2 (mRoot): margin=2.0 -> pending 1.80
    // hop 1 (mMid):  margin=1.0 -> pending 0.90
    // hop 0 (mEntry): margin=3.0 -> T+0 wallet earned 2.70!
    expect(env.identity.getMerchantById(mRoot.id)!.pendingEarningCny).toBe(1.8);
    expect(env.identity.getMerchantById(mMid.id)!.pendingEarningCny).toBe(0.9);
    expect(env.repo.getMemberById(uEntry.wallet.id)!.earnedCny).toBe(2.7);

    // 3. Self-complaint check: uEntry owns hop 0 -> routing via entry-resale group hits [mEntry, mMid, mRoot]
    // and cannot complain about a 3-hop chain they participate in!
    const { plaintextKey: entryScopedKey } = env.repo.createApiKey({
      name: 'Entry Self Scoped Key',
      ownerUserId: uEntry.user.id,
      memberId: uEntry.wallet.id,
      allowedGroups: ['entry-resale'],
    });
    const entrySelfRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${entryScopedKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'self order' }],
        }),
      },
    );
    expect(entrySelfRes.status).toBe(200);
    const selfReqId = entrySelfRes.headers.get('x-flash-studio-request-id')!;
    const selfCmpRes = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: authHeaders(uEntry.cookie),
      body: JSON.stringify({
        requestId: selfReqId,
        reasonCode: 'suspected_fake_model',
      }),
    });
    expect(selfCmpRes.status).toBe(400);
    expect(((await selfCmpRes.json()) as { error: string }).error).toBe(
      'self_complaint_forbidden',
    );

    // 4. Buyer files complaint on the 3-hop request -> freezes ALL hops' holds & attributes to mRoot/chRoot
    const cmpCreateRes = await env.app.request(
      'http://127.0.0.1/api/complaints',
      {
        method: 'POST',
        headers: authHeaders(buyer.cookie),
        body: JSON.stringify({
          requestId: reqId,
          reasonCode: 'suspected_fake_model',
          userEvidence: 'Returned wrong model',
          runFollowupSync: false,
        }),
      },
    );
    expect(cmpCreateRes.status).toBe(201);
    const complaintId = (
      (await cmpCreateRes.json()) as { complaint: { id: string } }
    ).complaint.id;

    // Verify DB attribution & frozen holds on ALL pending hops
    const cmpRow = env.db.raw
      .prepare('SELECT merchant_id, channel_id FROM complaints WHERE id = ?')
      .get(complaintId) as { merchant_id: string; channel_id: string };
    expect(cmpRow.merchant_id).toBe(mRoot.id);
    expect(cmpRow.channel_id).toBe(chRoot.id);

    const frozenHolds = env.db.raw
      .prepare('SELECT status FROM settlement_holds WHERE request_id = ?')
      .all(reqId) as Array<{ status: string }>;
    expect(frozenHolds).toHaveLength(2);
    expect(frozenHolds.every((h) => h.status === 'frozen')).toBe(true);

    // 5. Operator resolves as upheld_fraud_4x
    const resolveRes = await env.app.request(
      `http://127.0.0.1/api/complaints/${complaintId}/resolve`,
      {
        method: 'POST',
        headers: authHeaders(opAdmin.cookie),
        body: JSON.stringify({
          decision: 'upheld_fraud_4x',
          resolutionNote: 'Confirmed fake model on underlying physical node',
        }),
      },
    );
    expect(resolveRes.status).toBe(200);
    const resolveJson = (await resolveRes.json()) as {
      refundCny: number;
      compensationCny: number;
    };
    // 1x refund = 6.00; 3x compensation = 18.00
    expect(resolveJson.refundCny).toBe(6);
    expect(resolveJson.compensationCny).toBe(18);

    // Verify all pending holds reversed (both mRoot & mMid)
    const afterHolds = env.db.raw
      .prepare('SELECT status FROM settlement_holds WHERE request_id = ?')
      .all(reqId) as Array<{ status: string }>;
    expect(afterHolds.every((h) => h.status === 'reversed')).toBe(true);

    // Verify T+0 hop 0 (mEntry) earnings were clawed back from uEntry's wallet
    // (Note: uEntry also earned 2.70 from selfReqId, so remaining earnedCny after clawing back reqId's 2.70 should be 2.70)
    const entryWalletAfter = env.repo.getMemberById(uEntry.wallet.id)!;
    expect(roundMicroCny(entryWalletAfter.earnedCny)).toBe(2.7);

    // Verify 3x punitive deposit slash (18.00) hit ONLY mRoot (100 -> 82), NOT mMid or mEntry!
    expect(env.identity.getMerchantById(mRoot.id)!.depositBalanceCny).toBe(82);
    expect(env.identity.getMerchantById(mMid.id)!.depositBalanceCny).toBe(100);
    expect(env.identity.getMerchantById(mEntry.id)!.depositBalanceCny).toBe(
      100,
    );

    // Verify -25 reputation penalty recorded strictly on mRoot & chRoot
    const repEvents = env.db.raw
      .prepare(
        "SELECT merchant_id, channel_id, penalty_points FROM reputation_events WHERE ref_id = ? AND event_type = 'complaint_upheld'",
      )
      .all(complaintId) as Array<{
      merchant_id: string;
      channel_id: string;
      penalty_points: number;
    }>;
    expect(repEvents).toEqual([
      { merchant_id: mRoot.id, channel_id: chRoot.id, penalty_points: 25 },
    ]);

    // Verify global ledger invariant SUM(amount_cny) === 0 at 6-decimal precision!
    expect(getLedgerGlobalSum(env.db)).toBe(0);
  });

  it('enforces 3-hop C_mid restrictions on /v1/quota, cascades /api/market/reputation immediately, holds/releases C_root slots + pendingCost on failure, and supports upheld_refund_1x multi-hop reversal', async () => {
    const env = setupEnv();

    let upstreamBehavior: 'ok' | 'fail500' = 'ok';
    const observedDuringRequest: Array<{
      rootActive: number;
      entryActive: number;
      pendingCost: number;
    }> = [];
    let observeIds: { rootId: string; entryId: string; walletId: string } | null =
      null;
    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      if (observeIds) {
        observedDuringRequest.push({
          rootActive: env.runtime.getActiveCount(observeIds.rootId),
          entryActive: env.runtime.getActiveCount(observeIds.entryId),
          pendingCost: env.runtime.getMemberPendingCost(observeIds.walletId),
        });
      }
      if (upstreamBehavior === 'fail500') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'boom' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_m3_reg',
          object: 'chat.completion',
          model: 'claude-3-5-sonnet-20241022',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Root 3-hop OK' },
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
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', () => resolve()),
    );
    openServers.push(upstream);
    const addr = upstream.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to start upstream server');
    }
    const baseUrl = __regMockOrigin(`http://127.0.0.1:${addr.port}`);

    const uRoot = await env.createLoggedInUser('m3_reg_root', {
      initialBalanceCny: 200,
    });
    const uMid = await env.createLoggedInUser('m3_reg_mid', {
      initialBalanceCny: 200,
    });
    const uEntry = await env.createLoggedInUser('m3_reg_entry', {
      initialBalanceCny: 200,
    });
    const buyer = await env.createLoggedInUser('m3_reg_buyer', {
      initialBalanceCny: 200,
    });
    const opAdmin = await env.createLoggedInUser('m3_reg_op', {
      role: 'operator',
      initialBalanceCny: 200,
    });

    const mRoot = env.identity.createMerchant({
      ownerUserId: uRoot.user.id,
      name: 'M3 Reg Root',
      requiredDepositCny: 50,
      settlementDelayDays: 7,
    });
    env.settlement.lockMerchantDeposit({ merchantId: mRoot.id, amountCny: 100 });
    const mMid = env.identity.createMerchant({
      ownerUserId: uMid.user.id,
      name: 'M3 Reg Mid',
      requiredDepositCny: 50,
      settlementDelayDays: 0,
    });
    env.settlement.lockMerchantDeposit({ merchantId: mMid.id, amountCny: 100 });
    const mEntry = env.identity.createMerchant({
      ownerUserId: uEntry.user.id,
      name: 'M3 Reg Entry',
      requiredDepositCny: 50,
      settlementDelayDays: 0,
    });
    env.settlement.lockMerchantDeposit({ merchantId: mEntry.id, amountCny: 100 });

    // Root supports both claude-* and deepseek-* and is 'team' granted ONLY to uMid (never directly visible to opAdmin/buyer)
    const chRoot = env.repo.createChannel({
      name: 'M3 Reg Root Physical',
      providerPreset: 'custom',
      baseUrl,
      apiKey: 'sk-reg-root',
      upstreamModel: '*',
      modelPatterns: ['claude-*', 'deepseek-*'],
      protocols: ['openai-chat'],
      ownerMerchantId: mRoot.id,
      visibility: 'team',
      allowResale: true,
      maxConcurrency: 2,
    });
    env.merchantPortal.addTeamGrant(chRoot.id, uMid.user.id, uRoot.user.id);

    // Mid is 'team' granted to uEntry ONLY, and narrows patterns to ['claude-*'] with a C_mid modelMap alias
    const chMid = env.repo.createChannel({
      name: 'M3 Reg Mid Reseller',
      providerPreset: 'custom',
      baseUrl: 'https://invalid.resale.placeholder',
      apiKey: 'resale',
      upstreamModel: '*',
      modelPatterns: ['claude-*'],
      modelMap: { 'alias-mid-claude': 'claude-3-5-sonnet-20241022' },
      protocols: ['openai-chat'],
      ownerMerchantId: mMid.id,
      visibility: 'team',
      upstreamChannelId: chRoot.id,
      merchantMultiplier: 1.5,
      allowResale: true,
      maxConcurrency: 5,
    });
    const midGrant = env.merchantPortal.addTeamGrant(
      chMid.id,
      uEntry.user.id,
      uMid.user.id,
    );

    // Entry leaves modelPatterns empty (inherits C_mid narrowing!) and is public 2.0x -> compound 3.0x
    const chEntry = env.repo.createChannel({
      name: 'M3 Reg Entry Public',
      providerPreset: 'custom',
      baseUrl: 'https://invalid.resale.placeholder',
      apiKey: 'resale',
      upstreamModel: '*',
      modelPatterns: [],
      protocols: ['openai-chat'],
      ownerMerchantId: mEntry.id,
      visibility: 'public',
      upstreamChannelId: chMid.id,
      merchantMultiplier: 2.0,
      allowResale: false,
      maxConcurrency: 5,
    });

    // 1. /v1/quota (operator key) restricted to deepseek-* must NOT match chEntry (because C_mid restricts to claude-*)
    const { plaintextKey: dsOnlyKey } = env.repo.createApiKey({
      name: 'DeepSeek Only Key',
      ownerUserId: opAdmin.user.id,
      memberId: opAdmin.wallet.id,
      allowedModels: ['deepseek-*'],
      exposeUpstreamQuota: true,
    });
    const quotaDsRes = await env.app.request('http://127.0.0.1/v1/quota', {
      headers: { Authorization: `Bearer ${dsOnlyKey}` },
    });
    expect(quotaDsRes.status).toBe(200);
    const quotaDsJson = (await quotaDsRes.json()) as {
      upstreamPool: { channels: unknown[] };
    };
    expect(quotaDsJson.upstreamPool.channels).toHaveLength(0); // chEntry blocked by C_mid narrowing!

    const { plaintextKey: aliasKey } = env.repo.createApiKey({
      name: 'C_mid ModelMap Alias Key',
      ownerUserId: opAdmin.user.id,
      memberId: opAdmin.wallet.id,
      allowedModels: ['alias-mid-claude'],
      exposeUpstreamQuota: true,
    });
    const quotaAliasJson = (await (
      await env.app.request('http://127.0.0.1/v1/quota', {
        headers: { Authorization: `Bearer ${aliasKey}` },
      })
    ).json()) as { upstreamPool: { channels: unknown[] } };
    expect(quotaAliasJson.upstreamPool.channels).toHaveLength(1); // Matches chEntry via C_mid.modelMap!

    const { plaintextKey: claudeOnlyKey } = env.repo.createApiKey({
      name: 'Claude Only Key',
      ownerUserId: opAdmin.user.id,
      memberId: opAdmin.wallet.id,
      allowedModels: ['claude-*'],
      exposeUpstreamQuota: true,
    });
    const quotaClRes = await env.app.request('http://127.0.0.1/v1/quota', {
      headers: { Authorization: `Bearer ${claudeOnlyKey}` },
    });
    const quotaClJson = (await quotaClRes.json()) as {
      upstreamPool: { channels: unknown[] };
    };
    expect(quotaClJson.upstreamPool.channels).toHaveLength(1); // chEntry!

    const { plaintextKey: buyerClaudeKey } = env.repo.createApiKey({
      name: 'Buyer Claude Only Key',
      ownerUserId: buyer.user.id,
      memberId: buyer.wallet.id,
      allowedModels: ['claude-*'],
    });

    // 2. Verify /api/market/reputation hides mEntry resale card when midGrant is revoked, chRoot becomes private, or public chRoot loses deposit
    const marketBefore = (await (
      await env.app.request('http://127.0.0.1/api/market/reputation')
    ).json()) as { items: Array<{ merchantId: string; isResale: boolean }> };
    expect(
      marketBefore.items.find((i) => i.merchantId === mEntry.id)?.isResale,
    ).toBe(true);

    expect(env.merchantPortal.removeTeamGrant(chMid.id, midGrant.id)).toBe(
      true,
    );
    const marketRevoked = (await (
      await env.app.request('http://127.0.0.1/api/market/reputation')
    ).json()) as { items: Array<{ merchantId: string }> };
    expect(
      marketRevoked.items.find((i) => i.merchantId === mEntry.id),
    ).toBeUndefined();
    const quotaAfterRevoke = (await (
      await env.app.request('http://127.0.0.1/v1/quota', {
        headers: { Authorization: `Bearer ${claudeOnlyKey}` },
      })
    ).json()) as { upstreamPool: { channels: unknown[] } };
    expect(quotaAfterRevoke.upstreamPool.channels).toHaveLength(0);

    // Re-grant & switch chRoot to private -> market hides mEntry immediately; switch to public -> visible; drop deposit -> hidden; restore team
    env.merchantPortal.addTeamGrant(chMid.id, uEntry.user.id, uMid.user.id);
    env.repo.updateChannel(chRoot.id, { visibility: 'private' });
    const marketPrivRoot = (await (
      await env.app.request('http://127.0.0.1/api/market/reputation')
    ).json()) as { items: Array<{ merchantId: string }> };
    expect(
      marketPrivRoot.items.find((i) => i.merchantId === mEntry.id),
    ).toBeUndefined();

    env.repo.updateChannel(chRoot.id, { visibility: 'public' });
    env.identity.updateMerchant(mRoot.id, { requiredDepositCny: 200 }); // 100 < 200
    const marketLowDep = (await (
      await env.app.request('http://127.0.0.1/api/market/reputation')
    ).json()) as { items: Array<{ merchantId: string }> };
    expect(
      marketLowDep.items.find((i) => i.merchantId === mEntry.id),
    ).toBeUndefined();
    env.identity.updateMerchant(mRoot.id, { requiredDepositCny: 50 }); // restore 50 <= 100
    env.repo.updateChannel(chRoot.id, { visibility: 'team' });

    // 3. Test upstream 500 failure releases C_root slot & pendingCost (zero leak)
    observeIds = {
      rootId: chRoot.id,
      entryId: chEntry.id,
      walletId: buyer.wallet.id,
    };
    upstreamBehavior = 'fail500';
    const failRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${buyerClaudeKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-3-5-sonnet-20241022',
          messages: [{ role: 'user', content: 'fail once' }],
        }),
      },
    );
    expect(failRes.status).toBe(500);
    expect(observedDuringRequest.length).toBeGreaterThanOrEqual(1);
    expect(observedDuringRequest[0]!.rootActive).toBe(1);
    expect(observedDuringRequest[0]!.entryActive).toBe(0);
    expect(observedDuringRequest[0]!.pendingCost).toBeGreaterThan(0);
    expect(env.runtime.getActiveCount(chRoot.id)).toBe(0);
    expect(env.runtime.getActiveCount(chEntry.id)).toBe(0);
    expect(env.runtime.getMemberPendingCost(buyer.wallet.id)).toBe(0);

    // Clear cooldown put on C_root by the 500 above, then run successful 3-hop request
    env.runtime.clearCooldown(chRoot.id);
    observedDuringRequest.length = 0;

    // 4. Test successful 3-hop request binds sticky on C_root.id, then resolve as upheld_refund_1x
    upstreamBehavior = 'ok';
    const okRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${buyerClaudeKey}`,
          'content-type': 'application/json',
          'x-flash-session': 'sticky-3hop-check',
        },
        body: JSON.stringify({
          model: 'claude-3-5-sonnet-20241022',
          messages: [{ role: 'user', content: 'ok request' }],
        }),
      },
    );
    expect(okRes.status).toBe(200);
    const reqId = okRes.headers.get('x-flash-studio-request-id')!;
    expect(observedDuringRequest).toHaveLength(1);
    expect(observedDuringRequest[0]!.rootActive).toBe(1);
    expect(observedDuringRequest[0]!.entryActive).toBe(0);
    expect(env.runtime.getActiveCount(chRoot.id)).toBe(0);
    expect(env.runtime.getActiveCount(chEntry.id)).toBe(0);
    expect(env.runtime.getMemberPendingCost(buyer.wallet.id)).toBe(0);

    // Sticky binding must store physical C_root.id (never wrapper chEntry.id)
    expect(env.runtime.evictStickyForChannel(chEntry.id)).toBe(0);
    expect(env.runtime.evictStickyForChannel(chRoot.id)).toBe(1);

    // File complaint & resolve upheld_refund_1x -> reverses ALL hops (pending mRoot hold + settled T+0 uEntry wallet + settled T+0 uMid wallet) zero-sum!
    const cmpRes = await env.app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: authHeaders(buyer.cookie),
      body: JSON.stringify({
        requestId: reqId,
        reasonCode: 'garbled_or_truncated',
        runFollowupSync: false,
      }),
    });
    expect(cmpRes.status).toBe(201);
    const complaintId = (
      (await cmpRes.json()) as { complaint: { id: string } }
    ).complaint.id;
    const res1x = await env.app.request(
      `http://127.0.0.1/api/complaints/${complaintId}/resolve`,
      {
        method: 'POST',
        headers: authHeaders(opAdmin.cookie),
        body: JSON.stringify({
          decision: 'upheld_refund_1x',
          resolutionNote: '1x multi-hop refund check',
        }),
      },
    );
    expect(res1x.status).toBe(200);
    const res1xJson = (await res1x.json()) as {
      refundCny: number;
      compensationCny: number;
    };
    expect(res1xJson.refundCny).toBe(6);
    expect(res1xJson.compensationCny).toBe(0);

    expect(roundMicroCny(env.repo.getMemberById(uEntry.wallet.id)!.earnedCny)).toBe(0);
    expect(roundMicroCny(env.repo.getMemberById(uMid.wallet.id)!.earnedCny)).toBe(0);
    // mRoot deposit untouched on 1x refund
    expect(env.identity.getMerchantById(mRoot.id)!.depositBalanceCny).toBe(100);
    expect(getLedgerGlobalSum(env.db)).toBe(0);
  });
});
