import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { isClientIpAllowed } from '../server/core/key-pool-and-ip.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { SESSION_COOKIE_NAME } from '../server/routes/auth.js';
import {
  UserModelsAndPlaygroundTab,
  filterPlaygroundChatModelIds,
} from '../web/src/components/user-workspace/UserModelsAndPlaygroundTab';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v014-audit-'));
  tempDirs.push(dir);
  return dir;
}

function createHarness(opts?: { trustProxy?: boolean }) {
  const dir = createTempDir();
  const dbPath = path.join(dir, 'flash.sqlite');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);

  const config = loadConfig({
    dataDir: dir,
    dbPath,
    secret: 'v014-hydrogen-audit-secret-0123456789abcdef',
    envAdminPassword: 'OperatorAuditPassword123!',
    trustProxy: opts?.trustProxy ?? false,
    allowInProcessLoopback: true,
  });

  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const runtime = new RuntimeState(db);

  const app = createApp({
    config,
    db,
    repo,
    identity,
    merchantPortal,
    runtime,
    startedAt: Date.now() - 10_000,
  });

  const adminUser = identity.getUserByUsername('admin')!;
  const { rawToken: adminToken } = identity.createSession({ userId: adminUser.id });
  const adminCookie = `${SESSION_COOKIE_NAME}=${adminToken}`;

  return {
    dir,
    db,
    config,
    repo,
    identity,
    merchantPortal,
    runtime,
    app,
    adminUser,
    adminCookie,
  };
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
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
    throw new Error('Failed to bind test HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl };
}

afterEach(async () => {
  vi.restoreAllMocks();
  clearTestLoopbackOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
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

describe('v0.14.0 Hydrogen Adversarial Audit Regressions', () => {
  it('1. Settings import resets channel keyPool when apiKeys change, handles >50 keys as 400, and redacts resale maskedApiKeys', async () => {
    const env = createHarness();

    const ch = env.repo.createChannel({
      name: 'pool-import-ch',
      providerPreset: 'custom',
      baseUrl: 'https://api.example.com/v1',
      apiKeys: ['sk-keep-0', 'sk-old-1'],
      upstreamModel: 'gpt-4o-mini',
      modelPatterns: ['gpt-4o-mini'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      allowResale: true,
    });

    // Put key index 1 into cooldown
    env.runtime.keyPool.markKeyFailure(ch.id, 1, 2, 429, 120_000);
    expect(env.runtime.keyPool.getPoolSummary(ch.id, 2).cooledKeys).toBe(1);

    // Import bundle keeping key 0 but rotating key 1
    const importResp = await env.app.request('http://127.0.0.1/api/settings/import', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: env.adminCookie,
      },
      body: JSON.stringify({
        mode: 'merge',
        bundle: {
          schemaVersion: 4,
          channels: [
            {
              id: ch.id,
              name: ch.name,
              providerPreset: 'custom',
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'sk-keep-0',
              apiKeys: ['sk-keep-0', 'sk-new-1'],
              authType: 'bearer',
              upstreamModel: 'gpt-4o-mini',
              modelPatterns: ['gpt-4o-mini'],
              protocols: ['openai-chat'],
              tier: 2,
              weight: 100,
              maxConcurrency: 5,
              enabled: true,
            },
          ],
        },
      }),
    });
    expect(importResp.status).toBe(200);
    expect(env.runtime.keyPool.getPoolSummary(ch.id, 2).cooledKeys).toBe(0);

    // Importing > 50 unique keys triggers InvalidChannelFieldError -> clean 400 (not 500)
    const tooManyKeys = Array.from({ length: 51 }, (_, i) => `sk-too-many-${i}`);
    const badImportResp = await env.app.request('http://127.0.0.1/api/settings/import', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: env.adminCookie,
      },
      body: JSON.stringify({
        mode: 'merge',
        bundle: {
          schemaVersion: 4,
          channels: [
            {
              name: 'too-many-keys-ch',
              providerPreset: 'custom',
              baseUrl: 'https://api2.example.com/v1',
              apiKey: tooManyKeys[0]!,
              apiKeys: tooManyKeys,
              authType: 'bearer',
              upstreamModel: 'gpt-4o-mini',
              protocols: ['openai-chat'],
            },
          ],
        },
      }),
    });
    expect(badImportResp.status).toBe(400);

    // Merchant resale channel view always zeroes apiKeyCount & maskedApiKeys
    const sellerWallet = env.repo.createMember({ name: 'seller-w', totalCostLimitCny: 200 });
    const sellerUser = await env.identity.createUser({
      username: 'resale_audit_seller',
      password: 'SellerPassword123!',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const merchant = env.identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Audit Resale Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();
    env.db.updateSystemSettings({
      featureFlags: {
        publicMarket: true,
        merchantSelfService: true,
        multiHopResale: true,
        fraudArbitration3x: true,
      },
    });
    const { rawToken: sellerTok } = env.identity.createSession({ userId: sellerUser.id });
    const sellerCookie = `${SESSION_COOKIE_NAME}=${sellerTok}`;

    const createResaleResp = await env.app.request('http://127.0.0.1/api/merchant/channels', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie: sellerCookie,
      },
      body: JSON.stringify({
        name: 'resale-audit-ch',
        upstreamChannelId: ch.id,
        merchantMultiplier: 1.2,
        visibility: 'public',
        ownerMerchantId: merchant.id,
      }),
    });
    expect(createResaleResp.status).toBe(201);
    const resaleJson = (await createResaleResp.json()) as {
      channel: {
        hasApiKey: boolean;
        apiKeyMasked: string;
        apiKeyCount: number;
        maskedApiKeys: string[];
      };
    };
    expect(resaleJson.channel.hasApiKey).toBe(false);
    expect(resaleJson.channel.apiKeyMasked).toBe('');
    expect(resaleJson.channel.apiKeyCount).toBe(0);
    expect(resaleJson.channel.maskedApiKeys).toEqual([]);
  });

  it('2. IP/CIDR boundaries (/0, /32, /128, ::ffff:) and trustProxy=false XFF bypass defense across /v1, /v1beta, /dashboard/billing, and playground', async () => {
    // Boundary checks on isClientIpAllowed
    expect(isClientIpAllowed('203.0.113.9', ['0.0.0.0/0'])).toBe(true);
    expect(isClientIpAllowed('2001:db8::1', ['::/0'])).toBe(true);
    expect(isClientIpAllowed('203.0.113.9', ['203.0.113.9/32'])).toBe(true);
    expect(isClientIpAllowed('203.0.113.10', ['203.0.113.9/32'])).toBe(false);
    expect(isClientIpAllowed('2001:db8::1', ['2001:db8::1/128'])).toBe(true);
    expect(isClientIpAllowed('2001:db8::2', ['2001:db8::1/128'])).toBe(false);
    expect(isClientIpAllowed('::ffff:192.168.1.50', ['192.168.1.0/24'])).toBe(true);
    expect(isClientIpAllowed('192.168.1.50', ['::ffff:192.168.1.0/120'])).toBe(true);
    expect(isClientIpAllowed('203.0.113.50', ['::ffff:0.0.0.0/96'])).toBe(true);
    expect(isClientIpAllowed('2001:db8::1', ['::ffff:0.0.0.0/96'])).toBe(false);

    // HTTP-level check with trustProxy=false and spoofed X-Forwarded-For
    const env = createHarness({ trustProxy: false });
    const wallet = env.repo.createMember({ name: 'ip-buyer-w', totalCostLimitCny: 50 });
    const buyer = await env.identity.createUser({
      username: 'ip_audit_buyer',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const { rawToken: buyerTok } = env.identity.createSession({ userId: buyer.id });
    const buyerCookie = `${SESSION_COOKIE_NAME}=${buyerTok}`;

    const minted = env.repo.createApiKey({
      name: 'ip-strict-key',
      memberId: wallet.id,
      ownerUserId: buyer.id,
      allowedIps: ['203.0.113.5'],
    });

    const spoofHeaders = {
      'x-forwarded-for': '203.0.113.5',
      'x-real-ip': '203.0.113.5',
    };

    const rV1 = await env.app.request('http://127.0.0.1/v1/models', {
      headers: {
        authorization: `Bearer ${minted.plaintextKey}`,
        ...spoofHeaders,
      },
    });
    expect(rV1.status).toBe(403);

    const rV1Beta = await env.app.request(
      `http://127.0.0.1/v1beta/models?key=${encodeURIComponent(minted.plaintextKey)}`,
      { headers: spoofHeaders },
    );
    expect(rV1Beta.status).toBe(403);

    const rBilling = await env.app.request(
      'http://127.0.0.1/dashboard/billing/usage',
      {
        headers: {
          authorization: `Bearer ${minted.plaintextKey}`,
          ...spoofHeaders,
        },
      },
    );
    expect(rBilling.status).toBe(403);

    const rPlayground = await env.app.request(
      'http://127.0.0.1/api/me/playground/chat',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: buyerCookie,
          ...spoofHeaders,
        },
        body: JSON.stringify({
          keyId: minted.record.id,
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
      },
    );
    expect(rPlayground.status).toBe(403);
  });

  it('3. Operator CSV export neutralizes formula injection with leading spaces/newlines, and buyer logs never leak raw error_summary on attempted logs', async () => {
    const env = createHarness();
    const wallet = env.repo.createMember({ name: 'log-audit-w', totalCostLimitCny: 50 });
    const buyer = await env.identity.createUser({
      username: 'log_audit_buyer',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const { rawToken: buyerTok } = env.identity.createSession({ userId: buyer.id });
    const buyerCookie = `${SESSION_COOKIE_NAME}=${buyerTok}`;
    const key = env.repo.createApiKey({
      name: '=cmd()',
      memberId: wallet.id,
      ownerUserId: buyer.id,
    });

    // Attempted request where channel_id happened to be null/cleared, but attempts=1 and errorSummary contains internal URL & leading-space formula
    env.repo.insertRequestLog({
      apiKeyId: key.record.id,
      channelId: null,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'secret-internal-model',
      stream: false,
      statusCode: 502,
      outcome: 'error',
      attempts: 1,
      stickyHit: false,
      ttftMs: null,
      durationMs: 120,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      errorSummary: '   =HYPERLINK("https://secret-upstream.internal","leak")',
      attemptTrace: [],
    });

    const opCsvResp = await env.app.request(
      'http://127.0.0.1/api/logs/export.csv',
      { headers: { cookie: env.adminCookie } },
    );
    expect(opCsvResp.status).toBe(200);
    const opCsvBuf = Buffer.from(await opCsvResp.arrayBuffer());
    expect(opCsvBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    const opCsv = opCsvBuf.toString('utf8');
    expect(opCsv).toContain(`,'=cmd(),`);
    expect(opCsv).toContain(`"'   =HYPERLINK(""https://secret-upstream.internal"",""leak"")"`);

    const buyerLogsResp = await env.app.request('http://127.0.0.1/api/me/logs', {
      headers: { cookie: buyerCookie },
    });
    expect(buyerLogsResp.status).toBe(200);
    const buyerLogs = (await buyerLogsResp.json()) as {
      items: Array<{ errorSummary: string }>;
    };
    expect(buyerLogs.items).toHaveLength(1);
    expect(buyerLogs.items[0]!.errorSummary).toBe('上游服务暂时繁忙 (HTTP 502)');
    expect(buyerLogs.items[0]!.errorSummary).not.toContain('secret-upstream.internal');
  });

  it('4. Multi-hop /v1/embeddings settles exact micro-CNY zero-sum ledger, scrubs ?key= on /v1beta, and filters embedding-only models in UI playground', async () => {
    const env = createHarness({ trustProxy: true });
    let capturedUpstreamUrl = '';
    const upstream = await startHttpServer(async (req, res) => {
      capturedUpstreamUrl = req.url || '';
      if (capturedUpstreamUrl.includes(':generateContent')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [
              {
                index: 0,
                content: { role: 'model', parts: [{ text: 'pong' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 2,
              totalTokenCount: 12,
            },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
          model: 'text-embedding-3-small',
          usage: { prompt_tokens: 1000, total_tokens: 1000 },
        }),
      );
    });

    env.db.updateSystemSettings({
      featureFlags: {
        publicMarket: true,
        merchantSelfService: true,
        multiHopResale: true,
        fraudArbitration3x: true,
      },
      platformCommissionRate: 0.1,
    });

    const sellerAWallet = env.repo.createMember({ name: 'sellerA', totalCostLimitCny: 100 });
    const sellerA = await env.identity.createUser({
      username: 'emb_seller_a',
      password: 'Password123!',
      role: 'user',
      walletMemberId: sellerAWallet.id,
    });
    const mchA = env.identity.createMerchant({
      ownerUserId: sellerA.id,
      name: 'Emb Root Merchant',
      requiredDepositCny: 0,
    });

    const sellerBWallet = env.repo.createMember({ name: 'sellerB', totalCostLimitCny: 100 });
    const sellerB = await env.identity.createUser({
      username: 'emb_seller_b',
      password: 'Password123!',
      role: 'user',
      walletMemberId: sellerBWallet.id,
    });
    const mchB = env.identity.createMerchant({
      ownerUserId: sellerB.id,
      name: 'Emb Resale Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    const rootCh = env.repo.createChannel({
      name: 'emb-root-ch',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-upstream-emb',
      upstreamModel: 'text-embedding-3-small',
      modelPatterns: ['text-embedding-3-small'],
      protocols: ['openai-embeddings'],
      ownerMerchantId: mchA.id,
      visibility: 'public',
      allowResale: true,
      allowPrivateTarget: false,
      merchantMultiplier: 1.0,
    });

    const resaleCh = env.repo.createChannel({
      name: 'emb-resale-ch',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: 'text-embedding-3-small',
      modelPatterns: ['text-embedding-3-small'],
      protocols: ['openai-embeddings'],
      ownerMerchantId: mchB.id,
      visibility: 'public',
      allowResale: false,
      upstreamChannelId: rootCh.id,
      merchantMultiplier: 1.5,
    });

    const buyerWallet = env.repo.createMember({ name: 'emb-buyer', totalCostLimitCny: 50 });
    const buyer = await env.identity.createUser({
      username: 'emb_buyer_u',
      password: 'Password123!',
      role: 'user',
      walletMemberId: buyerWallet.id,
    });
    const buyerKey = env.repo.createApiKey({
      name: 'emb-key',
      memberId: buyerWallet.id,
      ownerUserId: buyer.id,
    });

    const embResp = await env.app.request('http://127.0.0.1/v1/embeddings', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${buyerKey.plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: 'hello embeddings zero sum world',
      }),
    });
    expect(embResp.status).toBe(200);
    expect(capturedUpstreamUrl).toBe('/v1/embeddings');

    const sumRow = env.db.raw
      .prepare(
        'SELECT SUM(CAST(ROUND(amount_cny * 1000000) AS INTEGER)) AS sum_micro FROM ledger_entries',
      )
      .get() as { sum_micro: number };
    expect(sumRow.sum_micro).toBe(0);
    expect(resaleCh.id).toBeTruthy();

    // Verify /v1beta ?key=fs-sk-... never leaks to upstream URL
    const geminiCh = env.repo.createChannel({
      name: 'gemini-scrub-ch',
      providerPreset: 'gemini-official',
      baseUrl: upstream.baseUrl,
      apiKey: 'AIzaUpstreamSecret999',
      upstreamModel: 'gemini-2.5-pro',
      modelPatterns: ['gemini-2.5-pro'],
      protocols: ['gemini'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      sourceType: 'official_payg',
    });
    expect(geminiCh.id).toBeTruthy();

    const gemResp = await env.app.request(
      `http://127.0.0.1/v1beta/models/gemini-2.5-pro:generateContent?key=${encodeURIComponent(buyerKey.plaintextKey)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
        }),
      },
    );
    expect(gemResp.status).toBe(200);
    expect(capturedUpstreamUrl).toBe('/v1beta/models/gemini-2.5-pro:generateContent');
    expect(capturedUpstreamUrl).not.toContain(buyerKey.plaintextKey);

    // Verify UserModelsAndPlaygroundTab renders cleanly even with embedding-only models in exposedModels
    const html = renderToStaticMarkup(
      React.createElement(UserModelsAndPlaygroundTab, {
        keys: [],
        exposedModels: ['text-embedding-3-small', 'deepseek-v4.1-flash'],
        publicModelId: 'deepseek-v4.1-flash',
        effectiveCredits: { unitName: '积分', perCny: 100 },
        unitName: '积分',
        isMobile: false,
        onKeyMinted: () => {},
        onReloadBase: () => {},
        onToast: () => {},
      }),
    );
    expect(html).toContain('可用模型与单价');

    const chatModels = filterPlaygroundChatModelIds(
      [
        {
          id: 'text-embedding-3-small',
          label: 'Emb Small',
          offPeakDiscount: false,
          minMultiplier: 1,
          maxMultiplier: 1,
          inputPerMCny: 0.15,
          outputPerMCny: 0,
          cacheReadPerMCny: 0.15,
          inputPerMCredits: 15,
          outputPerMCredits: 0,
          cacheReadPerMCredits: 15,
          sourceTypes: ['official_payg'],
          protocols: ['openai-embeddings'],
          reputationScore: 90,
          successRate: 1,
          ttftMs: 50,
        },
        {
          id: 'deepseek-v4.1-flash',
          label: 'DeepSeek Flash',
          offPeakDiscount: true,
          minMultiplier: 1,
          maxMultiplier: 1,
          inputPerMCny: 1,
          outputPerMCny: 4,
          cacheReadPerMCny: 0.02,
          inputPerMCredits: 100,
          outputPerMCredits: 400,
          cacheReadPerMCredits: 2,
          sourceTypes: ['official_payg'],
          protocols: ['openai-chat'],
          reputationScore: 95,
          successRate: 1,
          ttftMs: 120,
        },
      ],
      ['text-embedding-3-small', 'deepseek-v4.1-flash'],
      'deepseek-v4.1-flash',
    );
    expect(chatModels).toEqual(['deepseek-v4.1-flash']);
  });
});
