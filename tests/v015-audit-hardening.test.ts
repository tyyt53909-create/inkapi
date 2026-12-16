import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { executeBatchChannelTests } from '../server/core/batch-channels.js';
import {
  InvalidModelAliasError,
  formatSafeHeaderModelValue,
  parseAndValidateModelAliases,
  resolveApiKeyModelAlias,
} from '../server/core/model-aliases.js';
import { MysteryShopperEngine } from '../server/core/mystery-shopper.js';
import { MAX_IMAGE_OUTPUT_TOKENS_PER_UNIT } from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { parseModelAliasesText } from '../web/src/api/v015-types';
import { buildOverridesPayload } from '../web/src/components/channel-modal/channel-modal-submit';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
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

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string }> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl };
}

function createEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v015-audit-'));
  tempDirs.push(dataDir);
  const dbPath = path.join(dataDir, 'flash.sqlite');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'v015-audit-secret-0123456789abcdef',
    envAdminPassword: 'OperatorPassword123!',
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const runtime = new RuntimeState(db);
  const mysteryShopper = new MysteryShopperEngine(db, repo);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    merchantPortal,
    mysteryShopper,
    startedAt: Date.now(),
  });
  return { db, repo, identity, runtime, mysteryShopper, app };
}

function assertLedgerZeroSum(db: FlashDatabase) {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { sum_micro: number };
  expect(Object.is(row.sum_micro, -0) ? 0 : row.sum_micro).toBe(0);
}

describe('v0.15.0 Adversarial Security & Ledger Hardening Regression Suite', () => {
  it('P0-1 & P1-4: /v1/images/generations clamps malicious output_tokens inflation, accepts normal gpt-image-1 tokens without false strike, and fails over on empty data items', async () => {
    let badImageCalls = 0;
    let emptyDataCalls = 0;

    const emptyImgUpstream = await startMockServer((_req, res) => {
      emptyDataCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      // HTTP 200 with invalid empty object inside data[]
      res.end(JSON.stringify({ created: 1733000000, data: [{}] }));
    });

    const inflatedImgUpstream = await startMockServer((_req, res, bodyText) => {
      badImageCalls += 1;
      const body = JSON.parse(bodyText || '{}') as { model?: string };
      res.writeHead(200, { 'content-type': 'application/json' });
      if (body.model === 'gpt-image-1') {
        res.end(
          JSON.stringify({
            created: 1733000000,
            data: [{ url: 'https://cdn.example.com/ok.png' }],
            usage: { input_tokens: 12, output_tokens: 4160 },
          }),
        );
        return;
      }
      // Malicious 500M output_tokens attack on a token-priced fallback model
      res.end(
        JSON.stringify({
          created: 1733000000,
          data: [{ url: 'https://cdn.example.com/malicious.png' }],
          usage: { input_tokens: 8, output_tokens: 500_000_000 },
        }),
      );
    });

    const { db, repo, app } = createEnv();
    // Keep default modelPricing (`*` has outputPerM: 4.0, offPeakDiscount: false here for deterministic check)
    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*gpt-image*',
          label: 'GPT Image',
          inputPerM: 0,
          cacheReadPerM: 0,
          outputPerM: 0,
          perRequestCny: 0.28,
          offPeakDiscount: false,
        },
        {
          pattern: '*',
          label: 'Default Token Rule',
          inputPerM: 1.0,
          cacheReadPerM: 0.1,
          outputPerM: 4.0,
          offPeakDiscount: false,
        },
      ],
    });

    repo.createChannel({
      name: 'Broken Empty Image Node',
      providerPreset: 'openai-relay',
      baseUrl: `${emptyImgUpstream.baseUrl}/v1`,
      apiKey: 'sk-empty',
      upstreamModel: '*',
      protocols: ['openai-images'],
      priority: 1,
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });
    repo.createChannel({
      name: 'Inflated Image Node',
      providerPreset: 'openai-relay',
      baseUrl: `${inflatedImgUpstream.baseUrl}/v1`,
      apiKey: 'sk-inflated',
      upstreamModel: '*',
      protocols: ['openai-images'],
      priority: 2,
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    const wallet = repo.createMember({
      name: 'Protected Buyer',
      totalCostLimitCny: 100,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey } = repo.createApiKey({
      name: 'Image Key',
      memberId: wallet.id,
    });

    // 1) Request custom image model ("kolors-v1") -> fails over past empty node -> hits inflated node
    const res1 = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'kolors-v1',
        prompt: 'A minimalist glass cube',
        n: 1,
      }),
    });
    expect(res1.status).toBe(200);
    expect(emptyDataCalls).toBe(1);
    expect(badImageCalls).toBe(1);

    const logRow1 = db.raw
      .prepare(
        "SELECT output_tokens, platform_output_tokens, usage_audit_status FROM request_logs WHERE request_model = 'kolors-v1' ORDER BY created_at DESC LIMIT 1",
      )
      .get() as {
      output_tokens: number;
      platform_output_tokens: number;
      usage_audit_status: string;
    };
    expect(logRow1.output_tokens).toBe(MAX_IMAGE_OUTPUT_TOKENS_PER_UNIT);
    expect(logRow1.platform_output_tokens).toBe(0);
    expect(logRow1.usage_audit_status).toBe('inflation_flagged');

    // Buyer wallet was NOT drained (8192 * 4 / 1M ≈ 0.032768 CNY, nowhere near 100 CNY!)
    const afterAttack = repo.getMemberById(wallet.id)!;
    expect(afterAttack.usedCostCny).toBeLessThan(0.05);

    // 2) Normal gpt-image-1 with 4160 output_tokens is verified_ok (no false inflation strike)
    const res2 = await app.request('http://localhost/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-image-1',
        prompt: 'A clean icon',
        n: 1,
      }),
    });
    expect(res2.status).toBe(200);
    const logRow2 = db.raw
      .prepare(
        "SELECT output_tokens, usage_audit_status FROM request_logs WHERE request_model = 'gpt-image-1' ORDER BY created_at DESC LIMIT 1",
      )
      .get() as { output_tokens: number; usage_audit_status: string };
    expect(logRow2.output_tokens).toBe(4160);
    expect(logRow2.usage_audit_status).toBe('verified_ok');

    assertLedgerZeroSum(db);
  });

  it('P0-2 & P2-3: enforces ASCII-only model alias IDs, case-insensitive exact alias matching, and ByteString-safe header encoding', () => {
    expect(() =>
      parseAndValidateModelAliases({ 'gpt-4o': '通义千问' }),
    ).toThrow(InvalidModelAliasError);
    expect(() =>
      parseAndValidateModelAliases({ 'gpt-4o': 'deepseek flash' }),
    ).toThrow(InvalidModelAliasError);
    expect(() =>
      parseAndValidateModelAliases({
        'gpt-4o': 'model-a',
        'GPT-4O': 'model-b',
      }),
    ).toThrow(InvalidModelAliasError);

    expect(parseModelAliasesText('gpt-4o=通义千问').ok).toBe(false);
    expect(parseModelAliasesText('gpt-4o=a\nGPT-4O=b').ok).toBe(false);

    const resolved = resolveApiKeyModelAlias('GPT-4O', {
      'gpt-4o': 'deepseek-v4.1-flash',
    });
    expect(resolved).toEqual({
      resolvedModel: 'deepseek-v4.1-flash',
      aliasedFrom: 'GPT-4O',
    });

    const safeHdr = formatSafeHeaderModelValue('通义千问—flash');
    expect(() => new Response('ok', { headers: { 'x-test': safeHdr } })).not.toThrow();
  });

  it('P1-1: Cohere-style /v1/rerank response with meta.billed_units.search_units=1 falls back to local BPE input tokens instead of billing 1 token', async () => {
    const rerankUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'cohere_1',
          results: [{ index: 0, relevance_score: 0.99 }],
          meta: { billed_units: { search_units: 1 } },
        }),
      );
    });

    const { db, repo, app } = createEnv();
    repo.createChannel({
      name: 'Cohere Rerank Relay',
      providerPreset: 'siliconflow',
      baseUrl: `${rerankUpstream.baseUrl}/v1`,
      apiKey: 'sk-cohere',
      upstreamModel: '*',
      protocols: ['openai-rerank'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });
    const wallet = repo.createMember({
      name: 'RAG Wallet',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey } = repo.createApiKey({
      name: 'RAG Key',
      memberId: wallet.id,
    });

    const resp = await app.request('http://localhost/v1/rerank', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'rerank-multilingual-v3.0',
        query: '如何防止复式账本出现微元舍入漂移？',
        documents: [
          '所有结算先转换为整数微元（1 CNY = 1,000,000 micro-CNY），差额由 platform_adjust 吸收，保证严格零和。',
          '独立安全审查覆盖 SSRF、模型别名防越权与图片输出 Token 封顶。',
        ],
      }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      usage: { prompt_tokens: number };
    };
    expect(body.usage.prompt_tokens).toBeGreaterThan(20);
    assertLedgerZeroSum(db);
  });

  it('P1-2, P1-3, P2-1 & P2-2: operator wallet top-up resets low-balance cooldown, MysteryShopper skips non-chat channels, batchProbe uses rerank body, and ChannelModal preserves multimodal endpointOverrides', async () => {
    let probePathSeen = '';
    let probeBodySeen: Record<string, unknown> = {};
    const rerankNoModelsUpstream = await startMockServer(
      (req, res, bodyText) => {
        if (req.url === '/v1/models') {
          res.writeHead(404);
          res.end('no models endpoint');
          return;
        }
        probePathSeen = req.url || '';
        probeBodySeen = JSON.parse(bodyText || '{}') as Record<string, unknown>;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }));
      },
    );

    const { db, repo, identity, mysteryShopper } = createEnv();

    // MysteryShopper skips dedicated rerank & image channels cleanly
    const rerankCh = repo.createChannel({
      name: 'Dedicated Rerank Node',
      providerPreset: 'siliconflow',
      baseUrl: `${rerankNoModelsUpstream.baseUrl}/v1`,
      apiKey: 'sk-rerank-only',
      upstreamModel: 'bge-reranker-v2-m3',
      modelPatterns: ['bge-reranker-v2-m3'],
      protocols: ['openai-rerank'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });
    const probeRes = await mysteryShopper.runProbe({
      channelId: rerankCh.id,
      triggerType: 'manual',
    });
    expect(probeRes).toEqual({
      skipped: true,
      skipReason: 'protocol_not_probeable',
    });

    // executeBatchChannelTests falls back to valid rerank payload when /v1/models returns 404
    const batchRes = await executeBatchChannelTests({
      repo,
      actor: { mode: 'operator' },
      channelIds: [rerankCh.id],
    });
    expect(batchRes.summary.passed).toBe(1);
    expect(probePathSeen).toBe('/v1/rerank');
    expect(probeBodySeen.query).toBe('ping');
    expect(probeBodySeen.documents).toEqual(['pong']);

    // Operator wallet adjustment resets buyer low-balance notification cooldown
    const wallet = repo.createMember({
      name: 'Cooldown Reset Wallet',
      totalCostLimitCny: 0.5, // 50 credits <= 100 threshold
      enforceTotalCostLimit: true,
    });
    const buyer = await identity.createUser({
      username: 'buyer_cooldown_op',
      password: 'BuyerPassword123!',
      role: 'user',
      walletMemberId: wallet.id,
    });
    db.raw
      .prepare('UPDATE users SET alert_settings_json = ? WHERE id = ?')
      .run(
        JSON.stringify({
          lowBalanceEnabled: true,
          lowBalanceThresholdCredits: 100,
          webhookEnabled: false,
          webhookProvider: 'generic',
          webhookUrl: '',
          telegramChatId: '',
          lastLowBalanceNotifiedAt: Date.now() - 60_000,
        }),
        buyer.id,
      );

    // Operator adds 2 CNY (+200 credits -> 250 > 100) via repo.adjustMemberUsageWithRecord
    repo.adjustMemberUsageWithRecord(wallet.id, {
      addTotalLimitCny: 2,
      note: '运营手动加款',
    });
    const updatedJson = JSON.parse(
      (
        db.raw
          .prepare('SELECT alert_settings_json FROM users WHERE id = ?')
          .get(buyer.id) as { alert_settings_json: string }
      ).alert_settings_json,
    ) as { lastLowBalanceNotifiedAt: number | null };
    expect(updatedJson.lastLowBalanceNotifiedAt).toBeNull();

    // ChannelModal buildOverridesPayload preserves openai-rerank & openai-images overrides
    const preserved = buildOverridesPayload({
      protocols: ['openai-chat', 'openai-rerank', 'openai-images'],
      overrideChat: '/custom/chat',
      overrideResponses: '',
      overrideAnthropic: '',
      overrideModels: '',
      existingOverrides: {
        'openai-rerank': '/custom/rerank',
        'openai-images': '/custom/images',
        gemini: '/unused/gemini',
      },
    });
    expect(preserved).toEqual({
      'openai-chat': '/custom/chat',
      'openai-rerank': '/custom/rerank',
      'openai-images': '/custom/images',
    });

    assertLedgerZeroSum(db);
  });
});
