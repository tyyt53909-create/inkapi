import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  computeShadowChannelCost,
  detectChannelCostCapabilities,
  extractUpstreamCostFromResponse,
  multiplierFromTargetMargin,
  normalizeChannelCostConfig,
} from '../server/core/cost-billing/adapter.js';
import {
  applyUpstreamBillResult,
  buildCostReconciliationSummary,
  listChannelCostAnomalies,
  listChannelCostRecords,
  reconcilePendingCostLookups,
  recordAttemptShadowCost,
  saveChannelCostConfig,
} from '../server/core/cost-billing/recorder.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const url = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(url);
  return url;
}

function createEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v019-m3-'));
  tempDirs.push(dataDir);
  const dbPath = path.join(dataDir, 'flash.db');
  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'v019-m3-cost-billing-test-secret-0123456',
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(dbPath, { singleMerchant: true });
  openDbs.push(db);
  db.updateSystemSettings({
    verification: {
      ...db.getSystemSettings().verification,
      tokenAuditEnabled: false,
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    startedAt: Date.now(),
  });
  return { db, repo, identity, runtime, app, config };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections();
    });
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

describe('v0.19 M3: Channel Cost Discovery, Shadow Billing & Anomaly Reconciliation', () => {
  it('computes exact shadow selling credits from purchase FX, multiplier, target margin, independent pricing, and cache discounts without being affected by recharge rate changes', () => {
    // Plan acceptance formula:
    // Purchase 100 CNY -> 10,000 upstream quota units (0.01 CNY/unit)
    // Consume 26 units -> 0.26 CNY (260,000 micro-CNY)
    // Multiplier 1.5x, saleCreditsPerCny = 100 -> 39 credits (390,000 credit-micros)
    const cfg = normalizeChannelCostConfig({
      preferredSource: 'response_actual',
      manualOverride: true,
      purchaseCnyAmount: 100,
      purchaseUpstreamUnits: 10_000,
      purchaseUnitName: 'QUOTA_UNIT',
      saleMultiplier: 1.5,
    });
    expect(cfg.purchaseFxCnyPerUnit).toBeCloseTo(0.01, 6);

    const signal = extractUpstreamCostFromResponse({
      responseBody: {
        id: 'req_up_1',
        usage: { cost_quota: 26 },
      },
      defaultUnit: 'QUOTA_UNIT',
    });
    const res = computeShadowChannelCost({
      config: cfg,
      requestModel: 'gpt-4o',
      upstreamModel: 'gpt-4o',
      inputTokens: 2_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000,
      signal,
      saleCreditsPerCny: 100,
    });
    expect(res.costState).toBe('confirmed');
    expect(res.standardizedCostMicroCny).toBe(260_000);
    expect(res.shadowSaleCredits).toBe(39);
    expect(res.shadowSaleCreditsMicro).toBe(390_000);

    // Target gross margin -> multiplier reverse calculation
    expect(multiplierFromTargetMargin(33.3333)).toBeCloseTo(1.5, 3);
    expect(multiplierFromTargetMargin(50)).toBe(2);

    // Synced price table with cache-read discount (1M total input = 800k cache_read @ 0.1 + 200k uncached @ 1.0, 100k output @ 4.0)
    const tableCfg = normalizeChannelCostConfig({
      preferredSource: 'synced_price_table',
      manualOverride: true,
      purchaseUnitName: 'CNY',
      purchaseFxCnyPerUnit: 1,
      saleMultiplier: 1.5,
      syncedPriceTable: [
        {
          pattern: 'deepseek-*',
          inputPerM: 1.0,
          cacheReadPerM: 0.1,
          outputPerM: 4.0,
          unit: 'CNY',
        },
      ],
    });
    // Raw CNY = 0.2 * 1.0 + 0.8 * 0.1 + 0.1 * 4.0 = 0.2 + 0.08 + 0.4 = 0.68 CNY -> x1.5 = 1.02 CNY -> 102 credits
    const cachedRes = computeShadowChannelCost({
      config: tableCfg,
      requestModel: 'deepseek-chat',
      upstreamModel: 'deepseek-chat',
      inputTokens: 1_000_000,
      cacheReadTokens: 800_000,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
      signal: {
        upstreamRequestId: null,
        hasExplicitCost: false,
        upstreamRawCost: null,
        upstreamUnit: null,
      },
      saleCreditsPerCny: 100,
    });
    expect(cachedRes.standardizedCostMicroCny).toBe(680_000);
    expect(cachedRes.shadowSaleCredits).toBe(102);

    // Independent pricing MUST NOT stack saleMultiplier again!
    const indepCfg = normalizeChannelCostConfig({
      independentPricing: true,
      saleMultiplier: 2.5, // must be ignored!
      independentPrices: [
        {
          pattern: 'custom-model',
          inputCreditsPerM: 100,
          cacheReadCreditsPerM: 10,
          outputCreditsPerM: 400,
        },
      ],
    });
    expect(indepCfg.saleMultiplier).toBe(1);
    const indepRes = computeShadowChannelCost({
      config: indepCfg,
      requestModel: 'custom-model',
      upstreamModel: 'custom-model',
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      signal: {
        upstreamRequestId: null,
        hasExplicitCost: false,
        upstreamRawCost: null,
        upstreamUnit: null,
      },
      saleCreditsPerCny: 100,
    });
    expect(indepRes.billingSource).toBe('independent_price');
    expect(indepRes.saleMultiplier).toBe(1);
    expect(indepRes.shadowSaleCredits).toBe(100);

    // Unpriced channel with no reliable source -> explicitly unpriced & cannot auto-sell!
    const unpricedCfg = normalizeChannelCostConfig({});
    const unpricedRes = computeShadowChannelCost({
      config: unpricedCfg,
      requestModel: 'unknown-m',
      upstreamModel: 'unknown-m',
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      signal: {
        upstreamRequestId: null,
        hasExplicitCost: false,
        upstreamRawCost: null,
        upstreamUnit: null,
      },
    });
    expect(unpricedRes.billingSource).toBe('unpriced');
    expect(unpricedRes.costState).toBe('unpriced');
    expect(unpricedRes.canAutoSell).toBe(false);
  });

  it('detects OpenRouter, New-API, price-table, and unpriced channel capabilities without triggering inference', async () => {
    let inferenceCalls = 0;

    // 1. OpenRouter mock
    const orUrl = await startMockServer((req, res) => {
      if (req.url?.includes('/chat/completions')) inferenceCalls += 1;
      if (req.url?.includes('/api/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'anthropic/claude-3.5-sonnet',
                pricing: {
                  prompt: '0.000003',
                  completion: '0.000015',
                  input_cache_read: '0.0000003',
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    const orDet = await detectChannelCostCapabilities({
      baseUrl: `${orUrl}/api/v1`,
      apiKey: 'sk-or-test',
      providerPreset: 'openrouter',
    });
    expect(orDet.providerKind).toBe('openrouter');
    expect(orDet.recommendedSource).toBe('response_actual');
    expect(orDet.supportedSources).toContain('async_generation_lookup');
    expect(orDet.syncedPriceTable).toHaveLength(1);
    expect(orDet.syncedPriceTable[0]!.inputPerM).toBeCloseTo(3, 5);
    expect(orDet.balanceDeltaAuditOnly).toBe(true);

    // 2. New-API mock with per-request log lookup + /api/pricing
    const newApiUrl = await startMockServer((req, res) => {
      if (req.url?.includes('/chat/completions')) inferenceCalls += 1;
      if (req.url?.startsWith('/api/log/self')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: [] }));
        return;
      }
      if (req.url === '/api/pricing') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            data: [{ model_name: 'gpt-4o', model_ratio: 1.25, completion_ratio: 4 }],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    const naDet = await detectChannelCostCapabilities({
      baseUrl: `${newApiUrl}/v1`,
      apiKey: 'sk-newapi',
    });
    expect(naDet.providerKind).toBe('new_api');
    expect(naDet.recommendedSource).toBe('async_generation_lookup');
    expect(naDet.supportedSources).toContain('synced_price_table');
    expect(naDet.canAutoSell).toBe(true);

    // 3. Unknown channel with no pricing endpoints -> unpriced, blocked from auto-sell
    const unknownUrl = await startMockServer((req, res) => {
      if (req.url?.includes('/chat/completions')) inferenceCalls += 1;
      res.writeHead(404).end();
    });
    const unkDet = await detectChannelCostCapabilities({
      baseUrl: `${unknownUrl}/v1`,
      apiKey: 'sk-unk',
    });
    expect(unkDet.recommendedSource).toBe('unpriced');
    expect(unkDet.canAutoSell).toBe(false);
    expect(inferenceCalls).toBe(0);
  });

  it('records shadow bills for stream & non-stream, retries late bills idempotently, separates zero vs undetermined, triggers anomaly pause, and never alters user ledger', async () => {
    const env = createEnv();
    const { db, repo, identity, app } = env;

    // Mock upstream: supports OpenRouter-like chat response + delayed /api/v1/generation lookup
    let generationLookupCalls = 0;
    const upUrl = await startMockServer((req, res) => {
      if (req.url?.startsWith('/api/v1/generation')) {
        generationLookupCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        // Return $0.05 USD on lookup
        res.end(JSON.stringify({ data: { id: 'gen_late_1', total_cost: 0.05 } }));
        return;
      }
      req.resume();
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-openrouter-generation-id': 'gen_late_1',
      });
      res.end(
        JSON.stringify({
          id: 'gen_late_1',
          object: 'chat.completion',
          model: 'test-shadow-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'hi' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1_000, completion_tokens: 500, total_tokens: 1_500 },
        }),
      );
    });

    const ch = repo.createChannel({
      name: 'shadow-or',
      baseUrl: `${upUrl}/v1`,
      providerPreset: 'openrouter',
      apiKey: 'sk-or',
      protocols: ['openai-chat'],
      upstreamModel: 'test-shadow-model',
      modelPatterns: ['test-shadow-model'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
      enabled: true,
      visibility: 'public',
    });
    saveChannelCostConfig(db, ch.id, {
      preferredSource: 'async_generation_lookup',
      manualOverride: true,
      asyncLookupPath: '/api/v1/generation?id={id}',
      purchaseUnitName: 'USD',
      purchaseFxCnyPerUnit: 7.2,
      saleMultiplier: 1.5,
      fixedMonthlyCostCny: 200,
    });

    const wallet = repo.createMember({ name: 'shadow_w', totalCostLimitCny: 100 });
    const user = await identity.createUser({
      username: 'shadow_u',
      password: 'Password123!',
      role: 'user',
      walletMemberId: wallet.id,
    });
    const key = repo.createApiKey({
      name: 'shadow_k',
      memberId: wallet.id,
      ownerUserId: user.id,
    });

    // Fire real proxy request -> shadow record created as `pending_lookup` without blocking response!
    const proxyResp = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'test-shadow-model',
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 32,
      }),
    });
    expect(proxyResp.status).toBe(200);
    db.flushGroupCommit({ rethrow: true });

    const ledgerCountBeforeShadowReconcile = (
      db.raw.prepare('SELECT COUNT(*) AS cnt FROM ledger_entries').get() as {
        cnt: number;
      }
    ).cnt;
    const creditLedgerCountBefore = (
      db.raw
        .prepare('SELECT COUNT(*) AS cnt FROM credit_ledger_entries')
        .get() as { cnt: number }
    ).cnt;
    const usedCostBefore = repo.getMemberById(wallet.id)!.usedCostCny;

    // Change recharge rate to 200/CNY BEFORE late bill arrives -> shadow sale credits MUST stay locked at saleCreditsPerCny = 100!
    db.updateSystemSettings({ credits: { rechargeCreditsPerCny: 200 } });

    const pendingRecords = listChannelCostRecords(db, {
      channelId: ch.id,
      costState: 'pending_lookup',
    });
    expect(pendingRecords).toHaveLength(1);
    const pendingRec = pendingRecords[0]!;
    expect(pendingRec.upstreamRequestId).toBe('gen_late_1');

    // Reconcile pending late bill -> $0.05 * 7.2 = 0.36 CNY (360,000 micro) * 1.5 = 0.54 CNY -> 54 credits!
    const reconRes = await reconcilePendingCostLookups({
      db,
      resolveChannelCredentials: (id) => {
        const found = repo.getChannelById(id);
        return found ? { baseUrl: found.baseUrl, apiKey: found.apiKey } : null;
      },
      now: Date.now() + 10_000,
    });
    expect(reconRes.reconciled).toBe(1);
    expect(generationLookupCalls).toBe(1);

    // Duplicate late bill replay -> MUST NOT reconcile twice!
    const dupRes = applyUpstreamBillResult(db, {
      requestId: pendingRec.requestId,
      attemptNo: pendingRec.attemptNo,
      upstreamRawCost: 0.05,
      upstreamUnit: 'USD',
    });
    expect(dupRes.applied).toBe(false);
    expect(dupRes.duplicate).toBe(true);
    expect(dupRes.record?.standardizedCostMicroCny).toBe(360_000);
    expect(dupRes.record?.shadowSaleCredits).toBe(54);

    // Confirmed zero vs stream-interrupted undetermined
    const zeroRec = recordAttemptShadowCost({
      db,
      requestId: 'req_zero_1',
      attemptNo: 1,
      channel: ch,
      requestModel: 'test-shadow-model',
      upstreamModel: 'test-shadow-model',
      stream: false,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      responseBody: { id: 'gen_zero', usage: { cost: 0 } },
    });
    expect(zeroRec?.costState).toBe('confirmed_zero');

    const interruptedRec = recordAttemptShadowCost({
      db,
      requestId: 'req_cut_1',
      attemptNo: 1,
      channel: ch,
      requestModel: 'test-shadow-model',
      upstreamModel: 'test-shadow-model',
      stream: true,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      streamInterruptedWithoutUsage: true,
    });
    expect(interruptedRec?.costState).toBe('undetermined');

    // Cost anomaly spike detection: add 3 normal baseline calls ($0.05 for 1k in / 500 out), then 1 spike ($0.20 = +300%!)
    for (let i = 1; i <= 3; i += 1) {
      recordAttemptShadowCost({
        db,
        requestId: `req_base_${i}`,
        attemptNo: 1,
        channel: ch,
        requestModel: 'test-shadow-model',
        upstreamModel: 'test-shadow-model',
        stream: false,
        inputTokens: 1_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500,
        responseBody: { id: `gen_base_${i}`, usage: { cost: 0.05 } },
      });
    }
    const spikeRec = recordAttemptShadowCost({
      db,
      requestId: 'req_spike_1',
      attemptNo: 1,
      channel: ch,
      requestModel: 'test-shadow-model',
      upstreamModel: 'test-shadow-model',
      stream: false,
      inputTokens: 1_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      responseBody: { id: 'gen_spike_1', usage: { cost: 0.2 } },
    });
    expect(spikeRec?.anomalyFlag).toBe('pause');
    const anomalies = listChannelCostAnomalies(db, { channelId: ch.id });
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]!.action).toBe('pause');
    // Channel must be paused automatically on >=100% spike!
    repo.invalidateCaches();
    expect(repo.getChannelById(ch.id)?.enabled).toBe(false);

    // Reconciliation summary cleanly separates fixed cost, unattributed records, purchase cost, shadow credits, and profit
    const summary = buildCostReconciliationSummary(db, { channelId: ch.id });
    expect(summary.countsByState.confirmed).toBeGreaterThanOrEqual(5);
    expect(summary.countsByState.confirmed_zero).toBe(1);
    expect(summary.countsByState.undetermined).toBe(1);
    expect(summary.unattributedCount).toBe(1);
    expect(summary.fixedMonthlyCostCny).toBe(200);

    // CRITICAL M3 INVARIANT: shadow billing & reconciliation wrote ZERO extra entries to user wallet/ledger!
    const ledgerCountAfter = (
      db.raw.prepare('SELECT COUNT(*) AS cnt FROM ledger_entries').get() as {
        cnt: number;
      }
    ).cnt;
    const creditLedgerCountAfter = (
      db.raw
        .prepare('SELECT COUNT(*) AS cnt FROM credit_ledger_entries')
        .get() as { cnt: number }
    ).cnt;
    expect(ledgerCountAfter).toBe(ledgerCountBeforeShadowReconcile);
    expect(creditLedgerCountAfter).toBe(creditLedgerCountBefore);
    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBe(usedCostBefore);
  });
});
