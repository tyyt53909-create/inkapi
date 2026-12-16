import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { MAINSTREAM_RELAY_PRICING_PRESETS } from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v015-m1m2-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    bodyText: string,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');
  const origin = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(origin);
  return { baseUrl: origin, server };
}

function createGateway() {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    secret: 'test-v015-m1m2-secret-0123456789abcdef',
    allowInProcessLoopback: true,
    trustProxy: true,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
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
  });
  return { db, repo, identity, runtime, app };
}

function assertLedgerZeroSum(db: FlashDatabase): void {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS micro_sum FROM ledger_entries',
    )
    .get() as { micro_sum: number };
  expect(Number(row.micro_sum)).toBe(0);
}

afterEach(async () => {
  clearTestLoopbackOrigins();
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

describe('v0.15.0 M1 & M2 — Schema v8, Sub-Key Model Aliases, Rerank & Images Billing', () => {
  it('migrates cleanly to Schema v8 with model_aliases_json and alert_settings_json columns', () => {
    const { db } = createGateway();
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(8);

    const keyCols = (
      db.raw.prepare('PRAGMA table_info(api_keys)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(keyCols).toContain('model_aliases_json');

    const userCols = (
      db.raw.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(userCols).toContain('alert_settings_json');
  });

  it('rewrites sub-key model aliases single-pass across protocols and blocks allowlist privilege escalation', async () => {
    let seenUpstreamModels: string[] = [];
    const upstream = await startMockServer((req, res, bodyText) => {
      const parsed = JSON.parse(bodyText || '{}') as { model?: string };
      seenUpstreamModels.push(`${req.url}:${parsed.model ?? ''}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_alias_1',
          object: 'chat.completion',
          model: parsed.model ?? 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'alias-ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }),
      );
    });

    const { db, repo, app } = createGateway();
    db.updateSystemSettings({
      modelPricing: [
        ...MAINSTREAM_RELAY_PRICING_PRESETS,
        ...db.getSystemSettings().modelPricing,
      ],
    });
    repo.createChannel({
      name: 'MultiModel Hub',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-up-1',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
      visibility: 'public',
    });

    const wallet = repo.createMember({
      name: 'Alias Team',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });

    // 1. Wildcard + single-pass cycle-safe alias
    const { plaintextKey, record } = repo.createApiKey({
      name: 'Cursor Key',
      memberId: wallet.id,
      allowedModels: ['deepseek-v4.1-flash'],
      modelAliases: {
        'claude-*': 'deepseek-v4.1-flash',
        'deepseek-v4.1-flash': 'claude-sonnet-4-5', // must NOT chain on second pass!
      },
    });

    const chatResp = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    });
    expect(chatResp.status).toBe(200);
    expect(chatResp.headers.get('x-flash-studio-resolved-model')).toBe(
      'deepseek-v4.1-flash',
    );
    expect(seenUpstreamModels).toContain(
      '/v1/chat/completions:deepseek-v4.1-flash',
    );

    // Also works via native Gemini /v1beta route (translated to openai-chat)
    const geminiResp = await app.request(
      `http://localhost/v1beta/models/claude-3-7-sonnet:generateContent?key=${plaintextKey}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Hello Gemini' }] }],
        }),
      },
    );
    expect(geminiResp.status).toBe(200);
    expect(geminiResp.headers.get('x-flash-studio-resolved-model')).toBe(
      'deepseek-v4.1-flash',
    );

    // 2. Privilege escalation attempt: aliasing an allowed model to a forbidden expensive model MUST return 403!
    repo.updateApiKey(record.id, {
      allowedModels: ['deepseek-v4.1-flash'],
      modelAliases: {
        'deepseek-v4.1-flash': 'claude-opus-4-6',
      },
    });
    const escResp = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'Escalate?' }],
      }),
    });
    expect(escResp.status).toBe(403);

    // 3. Invalid wildcard in target via HTTP API returns 400
    const badPatch = await app.request(`http://localhost/api/keys/${record.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        modelAliases: { 'gpt-4o': 'deepseek-*' },
      }),
    });
    expect(badPatch.status).toBe(400);

    assertLedgerZeroSum(db);
  });

  it('handles POST /v1/rerank (with BPE fallback) and POST /v1/images/generations (with perRequestCny budget & unit settlement)', async () => {
    let imageUpstreamCalls = 0;
    let returnImageCount = 2;
    const upstream = await startMockServer((req, res, bodyText) => {
      const body = JSON.parse(bodyText || '{}') as Record<string, unknown>;
      if (req.url === '/v1/rerank') {
        res.writeHead(200, { 'content-type': 'application/json' });
        // Intentionally omit usage to verify local BPE fallback billing
        res.end(
          JSON.stringify({
            id: 'rerank_mock_1',
            results: [
              { index: 1, relevance_score: 0.94 },
              { index: 0, relevance_score: 0.41 },
            ],
          }),
        );
        return;
      }
      if (req.url === '/v1/images/generations') {
        imageUpstreamCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            created: 1733000000,
            data: Array.from({ length: returnImageCount }, (_, i) => ({
              url: `https://cdn.example.com/generated-${i}.png`,
            })),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const { db, repo, app } = createGateway();
    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*bge-reranker*',
          label: 'BGE Reranker',
          inputPerM: 100, // high rate so small doc token count produces visible CNY charge
          cacheReadPerM: 100,
          outputPerM: 0,
          offPeakDiscount: false,
        },
        {
          pattern: '*dall-e-3*',
          label: 'DALL-E 3',
          inputPerM: 0,
          cacheReadPerM: 0,
          outputPerM: 0,
          perRequestCny: 0.28,
          offPeakDiscount: false,
        },
        ...db.getSystemSettings().modelPricing,
      ],
    });

    repo.createChannel({
      name: 'Multimodal Relay',
      providerPreset: 'siliconflow',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-mm-1',
      upstreamModel: '*',
      protocols: ['openai-rerank', 'openai-images'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
      visibility: 'public',
    });

    const wallet = repo.createMember({
      name: 'Multimodal Buyer',
      totalCostLimitCny: 0.50, // Can afford n=1 (0.28) after rerank, CANNOT afford n=2 (0.56)!
      enforceTotalCostLimit: true,
    });
    const { plaintextKey } = repo.createApiKey({
      name: 'RAG + Image Key',
      memberId: wallet.id,
    });

    // 1. Rerank succeeds and charges BPE fallback input tokens
    const rerankResp = await app.request('http://localhost/v1/rerank', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'BAAI/bge-reranker-v2-m3',
        query: '如何开启多 Key 自动轮询？',
        documents: [
          '支持单渠道最多 50 把加密 API Key。',
          { text: '支持子 Key IP 白名单与模型别名映射。' },
        ],
        top_n: 2,
      }),
    });
    expect(rerankResp.status).toBe(200);
    const rerankJson = (await rerankResp.json()) as {
      model: string;
      results: Array<{ index: number; relevance_score: number }>;
      usage: { prompt_tokens: number; total_tokens: number };
    };
    expect(rerankJson.model).toBe('BAAI/bge-reranker-v2-m3');
    expect(rerankJson.results).toHaveLength(2);
    expect(rerankJson.usage.prompt_tokens).toBeGreaterThan(5);

    // 2. Image generation requesting n=2 (2 * 0.28 = 0.56 CNY > ~0.49 remaining) MUST be rejected pre-flight with 429!
    const overBudgetImg = await app.request(
      'http://localhost/v1/images/generations',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'dall-e-3',
          prompt: 'A minimalist white ceramic cup on stone table',
          n: 2,
        }),
      },
    );
    expect(overBudgetImg.status).toBe(429);
    expect(imageUpstreamCalls).toBe(0); // Never touched upstream!

    // 3. Top up wallet to 1.00 CNY, request n=2 where upstream returns only 1 image -> charges 1 * 0.28 = 0.28 CNY!
    repo.adjustMemberUsageWithRecord(wallet.id, {
      addTotalLimitCny: 0.50,
      note: 'topup for image test',
    });
    returnImageCount = 1;
    const partialImg = await app.request(
      'http://localhost/v1/images/generations',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'dall-e-3',
          prompt: 'Architectural sunlight on concrete wall',
          n: 2,
        }),
      },
    );
    expect(partialImg.status).toBe(200);
    expect(imageUpstreamCalls).toBe(1);
    const logs = repo.queryRequestLogs({ protocol: 'openai-images' });
    const successImgLog = logs.items.find((l) => l.statusCode === 200);
    expect(successImgLog?.costCny).toBeCloseTo(0.28, 6);

    assertLedgerZeroSum(db);
  });
});
