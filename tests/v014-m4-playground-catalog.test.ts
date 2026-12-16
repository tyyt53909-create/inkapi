import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import {
  createCsrfGuardMiddleware,
  createSessionMiddleware,
} from '../server/routes/auth.js';
import {
  createMePlaygroundRoutes,
  type ModelsCatalogResponse,
} from '../server/routes/me-playground.js';
import { api } from '../web/src/api';
import { ChannelIdentityAndEndpointFields } from '../web/src/components/channel-modal/ChannelBasicFields';
import { OnboardingGuide } from '../web/src/components/OnboardingGuide';
import { AlertAndBackupSection } from '../web/src/components/settings-modal/AlertAndBackupSection';
import { UserWorkspace } from '../web/src/components/UserWorkspace';
import { UserModelsAndPlaygroundTab } from '../web/src/components/user-workspace/UserModelsAndPlaygroundTab';
import { LogsPage } from '../web/src/pages/LogsPage';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v014-m4-'));
  tempDirs.push(dir);
  return dir;
}

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  return match ? match[0] : '';
}

async function startMockSseServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock SSE server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl };
}

function createMountedTestApp(opts?: { trustProxy?: boolean }) {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'flash.sqlite');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);

  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'v014-m4-playground-secret-0123456789abcdef',
    envAdminPassword: 'OperatorPassword123!',
    trustProxy: opts?.trustProxy ?? true,
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const runtime = new RuntimeState(db);

  const testApp = new Hono();
  testApp.use(
    '/api/*',
    createCsrfGuardMiddleware(config.allowedDevOrigins ?? []),
  );
  testApp.use(
    '/api/*',
    createSessionMiddleware({
      config,
      db,
      identity,
    }),
  );
  testApp.route(
    '/api/me',
    createMePlaygroundRoutes({
      config,
      db,
      repo,
      identity,
      runtime,
      merchantPortal,
    }),
  );
  testApp.route(
    '/',
    createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      merchantPortal,
      startedAt: Date.now(),
    }),
  );

  return { db, config, repo, identity, merchantPortal, runtime, app: testApp };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

describe('v0.14.0 M4: Buyer Models Catalog, Browser Streaming Playground & UI Surfaces', () => {
  it('1. GET /api/me/models-catalog computes accurate CNY/credits pricing, 24h telemetry, invite & source filters, and leaks ZERO secrets', async () => {
    const { db, repo, identity, merchantPortal, app } = createMountedTestApp();

    db.updateSystemSettings({
      publicModelId: 'deepseek-v4.1-flash',
      registrationMode: 'open',
      credits: { unitName: '闪豆', perCny: 200, saleCreditsPerCny: 200 },
      featureFlags: {
        publicMarket: true,
        merchantSelfService: true,
        multiHopResale: true,
        fraudArbitration3x: true,
      },
      modelPricing: [
        {
          pattern: '*flash*',
          label: 'DeepSeek Flash',
          inputPerM: 1.0,
          cacheReadPerM: 0.1,
          outputPerM: 4.0,
          offPeakDiscount: true,
        },
        {
          pattern: '*coder*',
          label: 'Qwen Coder',
          inputPerM: 2.0,
          cacheReadPerM: 0.5,
          outputPerM: 8.0,
          offPeakDiscount: false,
        },
        {
          pattern: '*',
          label: '默认参考价',
          inputPerM: 1.0,
          cacheReadPerM: 0.1,
          outputPerM: 4.0,
          offPeakDiscount: false,
        },
      ],
    });

    // Seed operator + seller merchant + buyer Alice
    await identity.createUser({
      username: 'op_m4',
      password: 'OperatorPassword123!',
      role: 'operator',
    });

    // Unauthenticated call rejected with 401 once operator password is set
    const unauthResp = await app.request(
      'http://127.0.0.1/api/me/models-catalog',
    );
    expect(unauthResp.status).toBe(401);

    const sellerWallet = repo.createMember({
      name: 'Seller Wallet',
      totalCostLimitCny: 500,
    });
    const sellerUser = await identity.createUser({
      username: 'seller_m4',
      password: 'SellerPassword123!',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const sellerMerchant = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Private & Invite Seller',
      requiredDepositCny: 0,
    });
    repo.invalidateCaches();

    // 1) Public platform channel (multiplier 1.25)
    const pubChannel = repo.createChannel({
      name: 'INTERNAL_SECRET_PUBLIC_CH_NAME',
      providerPreset: 'deepseek-official',
      baseUrl: 'https://secret-upstream-node-a.internal.example/v1',
      apiKey: 'sk-SUPER-SECRET-ORIGIN-KEY-111',
      upstreamModel: 'deepseek-v4.1-flash',
      modelPatterns: ['deepseek-v4.1-flash'],
      protocols: ['openai-chat', 'anthropic'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
      merchantMultiplier: 1.25,
    });
    db.raw
      .prepare('UPDATE channels SET reputation_score = ? WHERE id = ?')
      .run(94.64, pubChannel.id);

    // 2) Invite-only self-hosted channel (multiplier 0.8)
    const inviteChannel = repo.createChannel({
      name: 'INTERNAL_INVITE_GPU_CH',
      providerPreset: 'vllm',
      baseUrl: 'https://gpu-cluster-secret.example.com/v1',
      apiKey: 'sk-INVITE-SECRET-KEY-222',
      upstreamModel: 'qwen3-coder-plus',
      modelPatterns: ['qwen3-coder-plus'],
      protocols: ['openai-chat'],
      ownerMerchantId: sellerMerchant.id,
      visibility: 'invite',
      sourceType: 'self_hosted',
      merchantMultiplier: 0.8,
    });

    // 3) Private channel on seller merchant (both private model AND shared model name)
    const privChannel = repo.createChannel({
      name: 'INTERNAL_PRIVATE_CH',
      providerPreset: 'openai-relay',
      baseUrl: 'https://private-vault.example.com/v1',
      apiKey: 'sk-PRIVATE-SECRET-KEY-333',
      upstreamModel: 'private-secret-model-x',
      modelPatterns: ['private-secret-model-x', 'deepseek-v4.1-flash'],
      protocols: ['openai-chat'],
      ownerMerchantId: sellerMerchant.id,
      visibility: 'private',
      sourceType: 'subscription_relay',
      merchantMultiplier: 0.5,
    });
    repo.invalidateCaches();

    const now = Date.now();
    const insertLog = db.raw.prepare(
      `INSERT INTO request_logs
       (id, created_at, channel_id, client_protocol, upstream_protocol, translated, request_model, upstream_model, stream, status_code, outcome, attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens, output_tokens)
       VALUES (?, ?, ?, 'openai-chat', 'openai-chat', 0, ?, ?, 1, ?, ?, 1, 0, ?, 500, 100, 0, 50)`,
    );
    // 4 logs on pubChannel: 3 success (ttft 120, 180, 300 -> median 180) + 1 502 error -> successRate 0.75
    insertLog.run('lg_pub_1', now - 5_000, pubChannel.id, 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 200, 'success', 120);
    insertLog.run('lg_pub_2', now - 4_000, pubChannel.id, 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 200, 'failover_success', 300);
    insertLog.run('lg_pub_3', now - 3_000, pubChannel.id, 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 200, 'success', 180);
    insertLog.run('lg_pub_4', now - 2_000, pubChannel.id, 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 502, 'error', null);

    // Noise on inaccessible privChannel for same model name must NOT pollute Alice's catalog!
    insertLog.run('lg_priv_1', now - 1_000, privChannel.id, 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 200, 'success', 9999);
    insertLog.run('lg_priv_2', now - 900, privChannel.id, 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 500, 'error', null);

    // Register buyer Alice
    const regResp = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'alice_m4',
        password: 'AlicePassword123!',
      }),
    });
    expect(regResp.status).toBe(201);
    const aliceCookie = extractSessionCookie(regResp);

    const catResp1 = await app.request(
      'http://127.0.0.1/api/me/models-catalog',
      { headers: { cookie: aliceCookie } },
    );
    expect(catResp1.status).toBe(200);
    const rawText1 = await catResp1.text();

    // ZERO private leak assertions
    expect(rawText1).not.toContain('INTERNAL_SECRET_PUBLIC_CH_NAME');
    expect(rawText1).not.toContain('INTERNAL_INVITE_GPU_CH');
    expect(rawText1).not.toContain('INTERNAL_PRIVATE_CH');
    expect(rawText1).not.toContain('secret-upstream-node-a');
    expect(rawText1).not.toContain('sk-SUPER-SECRET');
    expect(rawText1).not.toContain('private-secret-model-x');
    expect(rawText1).not.toContain('channelId');
    expect(rawText1).not.toContain('channelName');
    expect(rawText1).not.toContain('baseUrl');
    expect(rawText1).not.toContain('upstreamModel');

    const cat1 = JSON.parse(rawText1) as ModelsCatalogResponse;
    expect(cat1.credits).toMatchObject({ unitName: '闪豆', perCny: 200 });
    expect(cat1.models.map((m) => m.id)).toEqual(['deepseek-v4.1-flash']);

    const flashItem = cat1.models[0]!;
    expect(flashItem.minMultiplier).toBe(1.25);
    expect(flashItem.maxMultiplier).toBe(1.25);
    expect(flashItem.inputPerMCny).toBe(1.25);
    expect(flashItem.outputPerMCny).toBe(5);
    expect(flashItem.cacheReadPerMCny).toBe(0.125);
    expect(flashItem.inputPerMCredits).toBe(250);
    expect(flashItem.outputPerMCredits).toBe(1000);
    expect(flashItem.cacheReadPerMCredits).toBe(25);
    expect(flashItem.offPeakDiscount).toBe(true);
    expect(flashItem.sourceTypes).toEqual(['official_payg']);
    expect(flashItem.protocols).toEqual(['openai-chat', 'anthropic']);
    expect(flashItem.reputationScore).toBe(94.6);
    expect(flashItem.successRate).toBe(0.75);
    expect(flashItem.ttftMs).toBe(180);

    // Issue a CH- invite for inviteChannel and redeem as Alice
    const [invite] = merchantPortal.createChannelInvites(
      inviteChannel.id,
      sellerMerchant.id,
      {
        count: 1,
        maxUses: 5,
      },
    );
    const redeemInviteResp = await app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: aliceCookie,
        },
        body: JSON.stringify({ code: invite!.code }),
      },
    );
    expect(redeemInviteResp.status).toBe(200);

    const catResp2 = await app.request(
      'http://127.0.0.1/api/me/models-catalog',
      { headers: { cookie: aliceCookie } },
    );
    const cat2 = (await catResp2.json()) as ModelsCatalogResponse;
    expect(cat2.models.map((m) => m.id)).toContain('qwen3-coder-plus');
    const coderItem = cat2.models.find((m) => m.id === 'qwen3-coder-plus')!;
    expect(coderItem.minMultiplier).toBe(0.8);
    expect(coderItem.inputPerMCny).toBe(1.6);
    expect(coderItem.outputPerMCny).toBe(6.4);
    expect(coderItem.inputPerMCredits).toBe(320);
    expect(coderItem.outputPerMCredits).toBe(1280);
    expect(coderItem.sourceTypes).toEqual(['self_hosted']);
    expect(coderItem.successRate).toBeNull();
    expect(coderItem.ttftMs).toBeNull();

    // Restrict Alice's source preference to official_only -> self_hosted model disappears
    const prefResp = await app.request(
      'http://127.0.0.1/api/me/preferences',
      {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: aliceCookie,
        },
        body: JSON.stringify({ allowedSourceTypes: ['official_payg'] }),
      },
    );
    expect(prefResp.status).toBe(200);

    const catResp3 = await app.request(
      'http://127.0.0.1/api/me/models-catalog',
      { headers: { cookie: aliceCookie } },
    );
    const cat3 = (await catResp3.json()) as ModelsCatalogResponse;
    expect(cat3.models.map((m) => m.id)).toEqual(['deepseek-v4.1-flash']);
  });

  it('2. POST /api/me/playground/chat rejects unowned/disabled keys, enforces IP allowlist, streams SSE + usage, logs desensitized rows, and preserves exact micro-CNY zero-sum', async () => {
    const upstreamMock = await startMockSseServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}') as {
          stream?: boolean;
          model?: string;
        };
        if (parsed.stream === false) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-nonstream',
              object: 'chat.completion',
              model: parsed.model ?? 'deepseek-v4.1-flash',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'Non-stream reply' },
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: 24,
                completion_tokens: 12,
                total_tokens: 36,
              },
            }),
          );
          return;
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const chunks = [
          {
            id: 'chatcmpl-sse-1',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', reasoning_content: '先核对账本不变量。' },
                finish_reason: null,
              },
            ],
          },
          {
            id: 'chatcmpl-sse-1',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: { content: '你好，' },
                finish_reason: null,
              },
            ],
          },
          {
            id: 'chatcmpl-sse-1',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: { content: '流式试玩正常！' },
                finish_reason: 'stop',
              },
            ],
          },
          {
            id: 'chatcmpl-sse-1',
            object: 'chat.completion.chunk',
            choices: [],
            usage: {
              prompt_tokens: 50,
              completion_tokens: 25,
              total_tokens: 75,
            },
          },
        ];
        for (const c of chunks) {
          res.write(`data: ${JSON.stringify(c)}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    const { db, repo, identity, app } = createMountedTestApp({
      trustProxy: true,
    });
    db.updateSystemSettings({
      publicModelId: 'deepseek-v4.1-flash',
      registrationMode: 'open',
      featureFlags: {
        publicMarket: true,
        merchantSelfService: true,
        multiHopResale: true,
        fraudArbitration3x: true,
      },
    });

    await identity.createUser({
      username: 'op_pg',
      password: 'OperatorPassword123!',
      role: 'operator',
    });

    const sellerWallet = repo.createMember({
      name: 'PG Seller Wallet',
      totalCostLimitCny: 200,
    });
    const sellerUser = await identity.createUser({
      username: 'pg_seller',
      password: 'SellerPassword123!',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const sellerMerchant = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'PG Compute Shop',
      commissionRate: 0.1,
      requiredDepositCny: 0,
    });
    repo.invalidateCaches();

    repo.createChannel({
      name: 'HIDDEN_UPSTREAM_CHANNEL_NAME',
      providerPreset: 'deepseek-official',
      baseUrl: upstreamMock.baseUrl,
      apiKey: 'sk-pg-upstream-secret',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: sellerMerchant.id,
      visibility: 'public',
      sourceType: 'official_payg',
      merchantMultiplier: 1.2,
    });

    // Create Alice & Bob with funded wallets
    const regAlice = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'alice_pg',
        password: 'AlicePassword123!',
      }),
    });
    const aliceCookie = extractSessionCookie(regAlice);
    const aliceUser = identity.getUserByUsername('alice_pg')!;
    repo.adjustMemberUsage(aliceUser.walletMemberId!, {
      addTotalLimitCny: 50,
      note: 'Seed Alice credits',
    });

    const regBob = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'bob_pg',
        password: 'BobPassword123!',
      }),
    });
    const bobCookie = extractSessionCookie(regBob);
    const bobUser = identity.getUserByUsername('bob_pg')!;
    repo.adjustMemberUsage(bobUser.walletMemberId!, {
      addTotalLimitCny: 20,
      note: 'Seed Bob credits',
    });

    // Bob creates a key -> Alice trying to use Bob's keyId MUST get 404
    const bobKeyResp = await app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: bobCookie,
      },
      body: JSON.stringify({ name: 'Bob Private Key' }),
    });
    const bobKeyJson = (await bobKeyResp.json()) as { key: { id: string } };

    const unownedTry = await app.request(
      'http://127.0.0.1/api/me/playground/chat',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: aliceCookie,
        },
        body: JSON.stringify({
          keyId: bobKeyJson.key.id,
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Steal Bob credits' }],
        }),
      },
    );
    expect(unownedTry.status).toBe(404);

    // Alice creates her own key with IP allowlist 198.51.100.0/24
    const aliceKeyResp = await app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: aliceCookie,
      },
      body: JSON.stringify({
        name: 'Alice Playground Key',
        allowedIps: ['198.51.100.0/24'],
      }),
    });
    expect(aliceKeyResp.status).toBe(201);
    const aliceKeyJson = (await aliceKeyResp.json()) as { key: { id: string } };
    const aliceKeyId = aliceKeyJson.key.id;

    // Disable Alice's key -> MUST get 403
    await app.request(`http://127.0.0.1/api/me/keys/${aliceKeyId}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: aliceCookie,
      },
      body: JSON.stringify({ enabled: false }),
    });

    const disabledTry = await app.request(
      'http://127.0.0.1/api/me/playground/chat',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: aliceCookie,
        },
        body: JSON.stringify({
          keyId: aliceKeyId,
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Hello' }],
        }),
      },
    );
    expect(disabledTry.status).toBe(403);

    // Re-enable Alice's key
    await app.request(`http://127.0.0.1/api/me/keys/${aliceKeyId}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: aliceCookie,
      },
      body: JSON.stringify({ enabled: true }),
    });

    // Blocked IP outside 198.51.100.0/24 -> 403 ip_not_allowed
    const ipBlockedTry = await app.request(
      'http://127.0.0.1/api/me/playground/chat',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: aliceCookie,
          'x-forwarded-for': '203.0.113.99',
        },
        body: JSON.stringify({
          keyId: aliceKeyId,
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Hello' }],
        }),
      },
    );
    expect(ipBlockedTry.status).toBe(403);

    // Allowed IP via portalApi.streamMyPlaygroundChat -> streams real SSE + reasoning + usage!
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr =
          typeof input === 'string'
            ? input.startsWith('http')
              ? input
              : `http://127.0.0.1${input}`
            : input.toString();
        const headers = new Headers(init?.headers);
        headers.set('origin', 'http://127.0.0.1');
        headers.set('cookie', aliceCookie);
        headers.set('x-forwarded-for', '198.51.100.42');
        const req = new Request(urlStr, { ...init, headers });
        const resp = await app.fetch(req);
        expect(resp.headers.get('x-flash-studio-channel')).toBeNull();
        return resp;
      },
    );

    const streamedDeltas: string[] = [];
    const chatRes = await api.streamMyPlaygroundChat(
      {
        keyId: aliceKeyId,
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: '请流式回复' }],
        stream: true,
        temperature: 0.6,
        maxTokens: 512,
      },
      undefined,
      {
        onDelta: (d) => {
          if (d.content) streamedDeltas.push(d.content);
        },
      },
    );

    expect(streamedDeltas).toEqual(['你好，', '流式试玩正常！']);
    expect(chatRes.content).toBe('你好，流式试玩正常！');
    expect(chatRes.reasoningContent).toBe('先核对账本不变量。');
    expect(chatRes.requestId).toMatch(/^req_/);
    expect(chatRes.sourceType).toBe('official_payg');
    expect(chatRes.ttftMs).toBeGreaterThanOrEqual(1);
    expect(chatRes.durationMs).toBeGreaterThanOrEqual(1);
    expect(chatRes.tokensPerSec).toBeGreaterThan(0);
    expect(chatRes.usage?.outputTokens).toBeGreaterThan(0);

    // Buyer logs record desensitized playground turn without leaking channel name
    const myLogsResp = await app.request(
      'http://127.0.0.1/api/me/logs?limit=10',
      { headers: { cookie: aliceCookie } },
    );
    expect(myLogsResp.status).toBe(200);
    const myLogsText = await myLogsResp.text();
    expect(myLogsText).not.toContain('HIDDEN_UPSTREAM_CHANNEL_NAME');
    expect(myLogsText).not.toContain('sk-pg-upstream-secret');
    const myLogsJson = JSON.parse(myLogsText) as {
      items: Array<{ id: string; outcome: string; costCny: number }>;
    };
    const matchedLog = myLogsJson.items.find(
      (it) => it.id === chatRes.requestId,
    );
    expect(matchedLog).toBeDefined();
    expect(matchedLog!.outcome).toBe('success');
    expect(matchedLog!.costCny).toBeGreaterThan(0);

    // Micro-CNY double-entry ledger zero-sum invariant MUST hold strictly!
    const ledgerSum = db.raw
      .prepare(
        'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS s, COUNT(*) AS cnt FROM ledger_entries',
      )
      .get() as { s: number; cnt: number };
    expect(Number(ledgerSum.cnt)).toBeGreaterThan(0);
    expect(Number(ledgerSum.s)).toBe(0);
  });

  it('3. renders v0.14.0 frontend surfaces cleanly in SSR and builds accurate buyer export URLs', () => {
    expect(
      api.buildMyLogsExportUrl('csv', {
        model: 'deepseek-v4.1-flash',
        statusGroup: '5xx',
        minDurationMs: 5000,
      }),
    ).toBe(
      '/api/me/logs/export?format=csv&model=deepseek-v4.1-flash&statusGroup=5xx&minDurationMs=5000',
    );
    expect(api.buildMyLedgerExportUrl('json', { kind: 'usage_charge' })).toBe(
      '/api/me/ledger/export?format=json&kind=usage_charge',
    );

    const noop = () => {};
    const asyncNoop = async () => {};

    const wsHtml = renderToStaticMarkup(
      React.createElement(UserWorkspace, {
        user: {
          id: 'usr_1',
          username: 'alice',
          displayName: 'Alice',
          role: 'user',
          walletMemberId: 'mem_1',
          merchantIds: [],
          mustChangePassword: false,
        },
        credits: { unitName: '积分', perCny: 100 },
        onLogout: asyncNoop,
        onPasswordChanged: noop,
        onToast: noop,
      }),
    );
    expect(wsHtml).toContain('模型与试玩');

    const tabHtml = renderToStaticMarkup(
      React.createElement(UserModelsAndPlaygroundTab, {
        keys: [],
        exposedModels: ['deepseek-v4.1-flash'],
        publicModelId: 'deepseek-v4.1-flash',
        effectiveCredits: { unitName: '积分', perCny: 100 },
        unitName: '积分',
        isMobile: false,
        onKeyMinted: noop,
        onReloadBase: noop,
        onToast: noop,
      }),
    );
    expect(tabHtml).toContain('可用模型与单价');
    expect(tabHtml).toContain('在线流式试玩');

    const guideHtml = renderToStaticMarkup(
      React.createElement(OnboardingGuide, {
        publicModelId: 'gemini-2.5-pro',
        recentPlaintextKey: 'fs-sk-test-v014',
        onToast: noop,
      }),
    );
    expect(guideHtml).toContain('Gemini CLI');
    expect(guideHtml).toContain('Cursor / Cline');

    const poolFieldHtml = renderToStaticMarkup(
      React.createElement(ChannelIdentityAndEndpointFields, {
        editing: {
          id: 'ch_1',
          name: 'Pool Ch',
          providerPreset: 'openrouter',
          providerLabel: 'OpenRouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          hasApiKey: true,
          apiKeyMasked: 'sk-1***99',
          apiKeyCount: 3,
          maskedApiKeys: ['sk-a***11', 'sk-b***22', 'sk-c***33'],
          authType: 'bearer',
          authHeaderName: '',
          upstreamModel: '*',
          protocols: ['openai-chat'],
          endpointOverrides: {},
          extraHeaders: {},
          channelGroup: 'default',
          modelMap: {},
          quotaProbeType: 'none',
          lowBalanceGuardCny: null,
          tier: 1,
          weight: 100,
          maxConcurrency: 10,
          rpmLimit: null,
          quotaGuardPercent: null,
          enabled: true,
          notes: '',
          createdAt: 1,
          updatedAt: 1,
        },
        isMerchantPortal: false,
        sourceType: 'official_payg',
        presetId: 'openrouter',
        providerLabel: 'OpenRouter',
        onProviderLabelChange: noop,
        name: 'Pool Ch',
        onNameChange: noop,
        baseUrl: 'https://openrouter.ai/api/v1',
        onBaseUrlChange: noop,
        detectingEngine: false,
        detectedBannerText: '',
        onDetectEngine: noop,
        authType: 'bearer',
        onToggleAuthNone: noop,
        apiKey: '',
        onApiKeyChange: noop,
        showKey: false,
        onToggleShowKey: noop,
        keyPoolMode: 'pool',
        onKeyPoolModeChange: noop,
        apiKeysText: '',
        onApiKeysTextChange: noop,
      }),
    );
    expect(poolFieldHtml).toContain('多 Key 轮询池');
    expect(poolFieldHtml).toContain('已加密保存 3 个轮询 Key');
    expect(poolFieldHtml).toContain('sk-a***11');

    const logsPageHtml = renderToStaticMarkup(
      React.createElement(LogsPage, {
        channels: [],
        keys: [],
        onToast: noop,
      }),
    );
    expect(logsPageHtml).toContain('2xx 正常');
    expect(logsPageHtml).toContain('耗时 ≥5s');
    expect(logsPageHtml).toContain('Gemini');
    expect(logsPageHtml).toContain('Embeddings');

    const promSettingsHtml = renderToStaticMarkup(
      React.createElement(AlertAndBackupSection, {
        settings: {
          publicModelId: 'deepseek-v4.1-flash',
          modelAliases: [],
          mapClaudeModels: true,
          stickyTtlSeconds: 3600,
          firstByteTimeoutMs: 15000,
          streamTimeoutMs: 120000,
          maxFailoverAttempts: 3,
          logRetentionDays: 30,
          observability: {
            metricsEnabled: true,
            metricsBearerToken: 'fs-prom-demo-token',
          },
        },
        initialWebhookDelivery: null,
        initialWebhookHistory: [],
        onSettingsUpdated: noop,
        onReloadSettings: asyncNoop,
        onUpdated: noop,
        onToast: noop,
      }),
    );
    expect(promSettingsHtml).toContain('Prometheus 指标暴露 (/metrics)');
    expect(promSettingsHtml).toContain('prometheus.yml');
    expect(promSettingsHtml).toContain('fs-prom-demo-token');
  });
});
