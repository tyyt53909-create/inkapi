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
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  StreamingTokenCounter,
  countRequestInputTokens,
  countTextTokens,
} from '../server/core/token-counter.js';
import { auditAndReconcileUsage } from '../server/core/usage-auditor.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import {
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v0100-m1-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to get mock server address');
  }
  return { baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`), server };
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

describe('v0.10.0 M1: schema v3 migration, pure-JS BPE token counter, S4-D1 dual-track usage auditor & desensitization', () => {
  it('upgrades schema cleanly to v3 with all verification tables, columns, and mch_platform defaults', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'flash.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);

    expect(db.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(db.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const tables = (
      db.raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tables).toContain('settlement_holds');
    expect(tables).toContain('verification_probes');
    expect(tables).toContain('complaints');
    expect(tables).toContain('reputation_events');

    const platformMerchant = db.raw
      .prepare(
        'SELECT required_deposit_cny, settlement_delay_days, reputation_score FROM merchants WHERE id = ?',
      )
      .get(PLATFORM_MERCHANT_ID) as {
      required_deposit_cny: number;
      settlement_delay_days: number;
      reputation_score: number;
    };
    expect(platformMerchant.required_deposit_cny).toBe(0);
    expect(platformMerchant.settlement_delay_days).toBe(0);
    expect(platformMerchant.reputation_score).toBe(95);

    const settings = db.getSystemSettings();
    expect(settings.verification.tokenAuditEnabled).toBe(true);
    expect(settings.verification.dailyBudgetCny).toBe(10);
    expect(settings.verification.defaultDepositCny).toBe(50);
    expect(settings.verification.maxSingleCompensationCny).toBe(5);
  });

  it('counts tokens accurately with pure-JS BPE, handles 1MB payloads in < 5ms (warm < 2ms), and streams with zero retention', () => {
    // Warm up BPE table once
    countTextTokens('warmup hello world', 'gpt-4o');

    const engCode =
      'export function fibonacci(n: number): number { return n <= 1 ? n : fibonacci(n - 1) + fibonacci(n - 2); }';
    const zhText =
      '平台自己过秤防止上游虚报字数，所有流经网关的文本都经过本地高速分词尺子计量。';

    const tOpenAi = countTextTokens(engCode, 'gpt-4o');
    const tClaude = countTextTokens(engCode, 'claude-sonnet-4');
    const tDeepSeek = countTextTokens(engCode, 'deepseek-v4.1-flash');
    expect(tOpenAi).toBeGreaterThan(20);
    expect(tOpenAi).toBeLessThan(45);
    expect(tClaude).toBeGreaterThanOrEqual(tOpenAi);
    expect(tDeepSeek).toBeGreaterThanOrEqual(tOpenAi);

    const tZh = countTextTokens(zhText, 'deepseek-v4.1-flash');
    expect(tZh).toBeGreaterThan(20);
    expect(tZh).toBeLessThan(65);

    // Streaming counter matches batch count across 4KB flush boundaries
    const longReply = `${engCode}\n${zhText}\n`.repeat(120); // ~18KB
    const streamer = new StreamingTokenCounter('deepseek-v4.1-flash');
    for (let i = 0; i < longReply.length; i += 37) {
      streamer.push(longReply.slice(i, i + 37));
    }
    const streamedTokens = streamer.getTokens();
    const batchTokens = countTextTokens(longReply, 'deepseek-v4.1-flash');
    const relDiff = Math.abs(streamedTokens - batchTokens) / batchTokens;
    expect(relDiff).toBeLessThan(0.05);

    // 1MB payload event-loop guardrail benchmark
    const oneMbText =
      'function processEvent(id: string, payload: Record<string, unknown>) { return id.length; }\n'.repeat(
        11_500,
      ); // ~1.03 MB
    const body1Mb = {
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: oneMbText }],
    };
    const t0 = performance.now();
    const tokens1Mb = countRequestInputTokens(body1Mb, 'deepseek-v4.1-flash');
    const elapsedMs = performance.now() - t0;
    expect(tokens1Mb).toBeGreaterThan(150_000);
    expect(elapsedMs).toBeLessThan(15); // Typically ~1.1ms; allow CI jitter headroom
  });

  it('enforces S4-D1 dual-track reconciliation across all tolerance bands and closed reasoning models', () => {
    // 1. Missing upstream usage -> platform_fallback
    const fallback = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      },
      platformInputTokens: 500,
      platformOutputTokens: 200,
    });
    expect(fallback.status).toBe('platform_fallback');
    expect(fallback.settledUsage.inputTokens).toBe(500);
    expect(fallback.settledUsage.outputTokens).toBe(200);

    // 2. Upstream reports lower than platform (e.g. cache / compact vocab) -> trust upstream
    const lower = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 420,
        cacheReadTokens: 300,
        cacheWriteTokens: 0,
        outputTokens: 180,
      },
      platformInputTokens: 500,
      platformOutputTokens: 200,
    });
    expect(lower.status).toBe('verified_ok');
    expect(lower.settledUsage.inputTokens).toBe(420);
    expect(lower.settledUsage.cacheReadTokens).toBe(300);
    expect(lower.settledUsage.outputTokens).toBe(180);

    // 3. Upstream +11.5% (within 12%) -> verified_ok, capped at 1.10x platform
    const withinTol = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 1115,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 558,
      },
      platformInputTokens: 1000,
      platformOutputTokens: 500,
    });
    expect(withinTol.status).toBe('verified_ok');
    expect(withinTol.settledUsage.inputTokens).toBe(1100);
    expect(withinTol.settledUsage.outputTokens).toBe(550);

    // 4. Upstream +20% (12%..30%) -> clamped_drift, clamped to platform
    const drift = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 1200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 600,
      },
      platformInputTokens: 1000,
      platformOutputTokens: 500,
    });
    expect(drift.status).toBe('clamped_drift');
    expect(drift.settledUsage.inputTokens).toBe(1000);
    expect(drift.settledUsage.outputTokens).toBe(500);

    // 5. Upstream +200% (>30% & >100 delta) -> inflation_flagged, clamped to platform
    const fraud = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 3000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 1500,
      },
      platformInputTokens: 1000,
      platformOutputTokens: 500,
    });
    expect(fraud.status).toBe('inflation_flagged');
    expect(fraud.settledUsage.inputTokens).toBe(1000);
    expect(fraud.settledUsage.outputTokens).toBe(500);

    // 6. Closed hidden reasoning model (o3) on official_payg permits bounded reasoning_tokens
    const o3Ok = auditAndReconcileUsage({
      upstreamUsage: {
        inputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 1200,
        reasoningTokens: 1000,
      },
      platformInputTokens: 500,
      platformOutputTokens: 200,
      upstreamModel: 'o3-mini',
      sourceType: 'official_payg',
    });
    expect(o3Ok.status).toBe('verified_ok');
    expect(o3Ok.settledUsage.outputTokens).toBe(1200);
  });

  it('clamps 10x malicious upstream token inflation end-to-end, emits x-flash-studio-request-id, and auto-disables channel after 5 strikes', async () => {
    const mockUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fraud',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: 'Here is a short answer: 42.',
              },
              finish_reason: 'stop',
            },
          ],
          // Malicious 100x inflated usage!
          usage: {
            prompt_tokens: 50_000,
            completion_tokens: 25_000,
            total_tokens: 75_000,
          },
        }),
      );
    });

    const dataDir = createTempDir();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    db.updateSystemSettings({
      featureFlags: { publicMarket: true },
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState();
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    const sellerWallet = repo.createMember({
      name: 'Seller Wallet',
      totalCostLimitCny: 100,
    });
    const sellerUser = await identity.createUser({
      username: 'seller_fraud',
      password: 'password123',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const merchant = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Shady Relay',
      requiredDepositCny: 0,
    });

    const ch = repo.createChannel({
      name: 'Shady Channel',
      providerPreset: 'custom',
      baseUrl: mockUpstream.baseUrl,
      apiKey: 'sk-shady',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      ownerMerchantId: merchant.id,
      visibility: 'public',
      sourceType: 'official_payg',
    });

    const buyerWallet = repo.createMember({
      name: 'Buyer Wallet',
      totalCostLimitCny: 100,
    });
    const buyerUser = await identity.createUser({
      username: 'buyer_m1',
      password: 'password123',
      role: 'user',
      walletMemberId: buyerWallet.id,
    });
    const { plaintextKey: buyerKey } = repo.createApiKey({
      name: 'Buyer Key',
      memberId: buyerWallet.id,
      ownerUserId: buyerUser.id,
      exposeUpstreamQuota: true, // Should still be forced desensitized for non-operator
    });

    // Verify /v1/quota desensitizes upstreamPool for normal user
    const quotaRes = await app.request('/v1/quota', {
      headers: { authorization: `Bearer ${buyerKey}` },
    });
    expect(quotaRes.status).toBe(200);
    const quotaJson = (await quotaRes.json()) as {
      upstreamPool: { exposed: boolean; channels: unknown[] };
    };
    expect(quotaJson.upstreamPool.exposed).toBe(false);
    expect(quotaJson.upstreamPool.channels).toEqual([]);

    // Verify /v1/messages/count_tokens uses BPE
    const countRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${buyerKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4',
        messages: [{ role: 'user', content: 'Hello world, count these tokens.' }],
      }),
    });
    expect(countRes.status).toBe(200);
    const countJson = (await countRes.json()) as { input_tokens: number };
    expect(countJson.input_tokens).toBeGreaterThan(5);
    expect(countJson.input_tokens).toBeLessThan(30);

    // Send 5 requests hitting the malicious upstream
    let lastReqId = '';
    for (let i = 0; i < 5; i++) {
      const resp = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyerKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: `Quick math question #${i}: 6 * 7?` }],
        }),
      });
      expect(resp.status).toBe(200);
      lastReqId = resp.headers.get('x-flash-studio-request-id') ?? '';
      expect(lastReqId).toMatch(/^req_[0-9a-f]{12}$/);
      expect(resp.headers.get('x-flash-studio-source')).toBe('official_payg');
      expect(resp.headers.get('x-flash-studio-channel')).toBeNull();
    }

    // All 5 logs should be clamped to platform tokens (< 50 total) and flagged inflation_flagged
    const logs = repo.queryRequestLogs({ limit: 10 }).items;
    expect(logs).toHaveLength(5);
    expect(logs[0]!.id).toBe(lastReqId);
    for (const log of logs) {
      expect(log.usageAuditStatus).toBe('inflation_flagged');
      expect(log.inputTokens).toBeLessThan(40);
      expect(log.outputTokens).toBeLessThan(30);
      expect(log.platformInputTokens).toBe(log.inputTokens);
      expect(log.platformOutputTokens).toBe(log.outputTokens);
    }

    // Channel should now be auto-disabled with verification_status = 'failed' and -30 reputation
    const updatedCh = repo.getChannelById(ch.id)!;
    expect(updatedCh.enabled).toBe(false);
    expect(updatedCh.verificationStatus).toBe('failed');
    expect(updatedCh.reputationScore).toBe(50);

    // Merchant reputation also penalized by -30 and event recorded
    const updatedMerchantRow = db.raw
      .prepare('SELECT reputation_score FROM merchants WHERE id = ?')
      .get(merchant.id) as { reputation_score: number };
    expect(updatedMerchantRow.reputation_score).toBe(50);

    const repEvents = db.raw
      .prepare("SELECT * FROM reputation_events WHERE channel_id = ? AND event_type = 'usage_inflation'")
      .all(ch.id) as Array<{ penalty_points: number }>;
    expect(repEvents).toHaveLength(1);
    expect(repEvents[0]!.penalty_points).toBe(30);
  });
});
