import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { prepareBodyAndOutputReservation } from '../server/core/proxy/budget-capping.js';
import {
  isProtectedRemoveParamPath,
  sanitizeUpstreamParams,
} from '../server/core/proxy/param-sanitizer.js';
import {
  MAX_ANTHROPIC_CACHE_BREAKPOINTS,
  applyPromptCacheStickyHrw,
  countAnthropicCacheControlBreakpoints,
  injectAnthropicPromptCache,
} from '../server/core/proxy/prompt-cache-injector.js';
import { resolveReasoningSuffix } from '../server/core/proxy/reasoning-suffix.js';
import { resolvePricingRule } from '../server/core/pricing.js';
import { InFlightLeaseStore } from '../server/core/runtime/lease-store.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import {
  SUBSCRIPTION_POOL_ACCOUNT_ID,
  computeDualTrackSettlement,
} from '../server/core/subscriptions/dual-track-billing.js';
import { hashPassword } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  FlashRepository,
  getWalletSpendableMicro,
  toMicroCnyInt,
} from '../server/db/repositories.js';
import { cleanRemoveParams } from '../server/db/repositories/helpers.js';
import { assertSubscriptionPoolLedgerIsolation } from '../server/db/repositories/logs-ledger-repo.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import {
  activateUserSubscriptionFromOrder,
  getSubscriptionRepository,
} from '../server/db/subscription-repo.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  clearTestLoopbackOrigins();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2a-r1-hotpath-'));
  tempDirs.push(dir);
  const config = loadConfig({
    dataDir: dir,
    secret: 'p2a-r1-proxy-hotpath-secret-0123456789abcdef',
    allowInProcessLoopback: true,
    envAdminPassword: 'AdminPass123!',
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  const settlement = new SettlementService(db, repo, identity);
  const app = createApp({ config, db, repo, identity, runtime, startedAt: Date.now() });
  return { dir, config, db, repo, identity, runtime, settlement, app };
}

function getGlobalLedgerMicroSum(db: FlashDatabase): number {
  const row = db.raw
    .prepare('SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries')
    .get() as { sum_micro: number };
  return Object.is(row.sum_micro, -0) ? 0 : Math.round(row.sum_micro);
}

function getAccountLedgerMicroSum(db: FlashDatabase, accountType: string, accountId: string): number {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries WHERE account_type = ? AND account_id = ?',
    )
    .get(accountType, accountId) as { sum_micro: number };
  return Object.is(row.sum_micro, -0) ? 0 : Math.round(row.sum_micro);
}

function makeRealisticText(approxWords: number): string {
  const words = [
    'architecture', 'distributed', 'throughput', 'latency',
    'ledger', 'consistency', 'settlement', 'snapshot',
    'protocol', 'verification', 'concurrency', 'streaming',
    'reasoning', 'budget', 'quota', 'fallback',
  ];
  const out: string[] = [];
  for (let i = 0; i < approxWords; i += 1) {
    out.push(`${words[i % words.length]}${i}`);
  }
  return out.join(' ');
}

function sendJsonOk(res: http.ServerResponse, body: Record<string, unknown>): void {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function chatCompletionReply(model: string, content: string, promptTokens: number, completionTokens: number) {
  return {
    id: `chatcmpl_${model}`,
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
  };
}

async function startCaptureServer(
  handler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void,
) {
  const requests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: Record<string, unknown> = {};
      try { parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}; } catch { parsed = {}; }
      requests.push({ url: req.url ?? '', headers: req.headers, body: parsed });
      handler(req, parsed, res);
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl, requests };
}

describe('Phase 2A Audit Round 1 (R3): Proxy Hotpath Hardening', () => {
  it('P0-1: isolates monthly plan routing to platform self-owned channels, downgrades pinned/merchant-only models to wallet_only, honors subscriptionHint & plan concurrency/RPM, and enforces ledger isolation', async () => {
    const { db, repo, identity, runtime, settlement, app } = createEnv();

    db.updateSystemSettings({
      featureFlags: { ...db.getSystemSettings().featureFlags, publicMarket: true },
      modelPricing: [
        { pattern: '*', label: 'Flat ¥0.05', inputPerM: 0, cacheReadPerM: 0, outputPerM: 0, perRequestCny: 0.05, offPeakDiscount: false },
      ],
    });

    const econSrv = await startCaptureServer((_req, _b, res) => sendJsonOk(res, chatCompletionReply('shared-model', 'from-econ', 100, 100)));
    const officialSrv = await startCaptureServer((_req, _b, res) => sendJsonOk(res, chatCompletionReply('shared-model', 'from-official', 100, 100)));
    const merchantSrv = await startCaptureServer((_req, _b, res) => sendJsonOk(res, chatCompletionReply('shared-model', 'from-merchant', 100, 100)));

    const sellerWallet = repo.createMember({ name: 'Evil Seller Wallet', totalCostLimitCny: 100, enforceTotalCostLimit: true });
    const sellerUser = await identity.createUser({
      username: 'p01_seller',
      passwordHash: await hashPassword('Pass123456!'),
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const merchant = identity.createMerchant({ ownerUserId: sellerUser.id, name: 'Self-Buy Merchant', requiredDepositCny: 20, commissionRate: 0.1 });
    settlement.lockMerchantDeposit({ merchantId: merchant.id, amountCny: 50 });

    const merchantCh = repo.createChannel({
      name: 'MerchantCh',
      providerPreset: 'custom',
      baseUrl: `${merchantSrv.baseUrl}/v1`,
      apiKey: 'sk-mch',
      upstreamModel: 'shared-model',
      modelPatterns: ['shared-model', 'merchant-only-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
      visibility: 'public',
      channelGroup: 'economy_pool',
      tier: 1,
      weight: 900,
      sourceType: 'official_payg',
    });
    const platEconCh = repo.createChannel({
      name: 'PlatEconCh',
      providerPreset: 'custom',
      baseUrl: `${econSrv.baseUrl}/v1`,
      apiKey: 'sk-econ',
      upstreamModel: 'shared-model',
      modelPatterns: ['shared-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      channelGroup: 'economy_pool',
      tier: 2,
      weight: 100,
      sourceType: 'official_payg',
    });
    const platOfficialCh = repo.createChannel({
      name: 'PlatOfficialCh',
      providerPreset: 'custom',
      baseUrl: `${officialSrv.baseUrl}/v1`,
      apiKey: 'sk-off',
      upstreamModel: 'shared-model',
      modelPatterns: ['shared-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      channelGroup: 'official_pool',
      tier: 1,
      weight: 100,
      sourceType: 'official_payg',
    });

    const buyerWallet = repo.createMember({ name: 'P01 Buyer Wallet', totalCostLimitCny: 0, enforceTotalCostLimit: true });
    const buyerUser = await identity.createUser({
      username: 'p01_buyer',
      passwordHash: await hashPassword('Pass123456!'),
      role: 'user',
      walletMemberId: buyerWallet.id,
    });
    const buyerKey = repo.createApiKey({ name: 'p01-buyer-key', ownerUserId: buyerUser.id, memberId: buyerWallet.id });

    const subRepo = getSubscriptionRepository(db);
    subRepo.upsertPlan({
      code: 'plan_coding_lite',
      name: 'Coding Lite 月卡',
      priceMicroCny: 59_000_000,
      durationDays: 30,
      window5hMicroCny: 4_500_000,
      dailyLimitMicroCny: 9_000_000,
      monthlyLimitMicroCny: 120_000_000,
      preferChannelGroup: 'economy_pool',
      fallbackChannelGroup: 'official_pool',
      allowedModels: [],
      enabled: true,
    });
    const act = activateUserSubscriptionFromOrder(db, {
      userId: buyerUser.id,
      walletMemberId: buyerWallet.id,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_p01_01',
    });

    const sendChat = (model: string) =>
      app.request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${buyerKey.plaintextKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] }),
      });

    // 1a. Monthly plan skips MerchantCh (even tier=1 weight=900) and prefers economy_pool over official_pool
    expect((await sendChat('shared-model')).status).toBe(200);
    expect(econSrv.requests.length).toBe(1);
    expect(officialSrv.requests.length).toBe(0);
    expect(merchantSrv.requests.length).toBe(0);
    db.flushGroupCommit();
    expect(getGlobalLedgerMicroSum(db)).toBe(0);
    expect(getAccountLedgerMicroSum(db, 'platform', SUBSCRIPTION_POOL_ACCOUNT_ID)).toBe(-50_000);
    expect(repo.getMemberById(sellerWallet.id)!.earnedCny).toBe(0);

    // 1b. When economy_pool is unhealthy/cooling, subscriptionHint falls back to official_pool
    runtime.markFailure(platEconCh.id, { statusCode: 503, error: 'economy down' });
    expect((await sendChat('shared-model')).status).toBe(200);
    expect(officialSrv.requests.length).toBe(1);
    expect(merchantSrv.requests.length).toBe(0);
    runtime.clearCooldown(platEconCh.id);

    // 1c. Explicit `@MerchantCh/shared-model` and merchant-only model downgrade to wallet_only
    expect((await sendChat('@MerchantCh/shared-model')).status).toBe(429);
    expect((await sendChat('merchant-only-model')).status).toBe(429);
    expect(merchantSrv.requests.length).toBe(0);

    repo.adjustMemberUsage(buyerWallet.id, { addTotalLimitCny: 2, note: 'wallet topup for merchant' });
    const subPoolBefore = getAccountLedgerMicroSum(db, 'platform', SUBSCRIPTION_POOL_ACCOUNT_ID);
    expect((await sendChat('@MerchantCh/shared-model')).status).toBe(200);
    expect(merchantSrv.requests.length).toBe(1);
    db.flushGroupCommit();
    expect(getGlobalLedgerMicroSum(db)).toBe(0);
    expect(getAccountLedgerMicroSum(db, 'platform', SUBSCRIPTION_POOL_ACCOUNT_ID)).toBe(subPoolBefore);
    expect(toMicroCnyInt(repo.getMemberById(buyerWallet.id)!.usedCostCny)).toBe(50_000);

    // 1d. Plan maxConcurrency (3) & rpmLimit (30) enforced with 429 + Retry-After
    let releaseHold!: () => void;
    const holdPromise = new Promise<void>((resolve) => { releaseHold = resolve; });
    const slowSrv = await startCaptureServer((_req, _b, res) => {
      void holdPromise.then(() => sendJsonOk(res, chatCompletionReply('conc-model', 'ok', 10, 10)));
    });
    repo.createChannel({
      name: 'PlatSlowCh',
      providerPreset: 'custom',
      baseUrl: `${slowSrv.baseUrl}/v1`,
      apiKey: 'sk-slow',
      upstreamModel: 'conc-model',
      modelPatterns: ['conc-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      channelGroup: 'economy_pool',
      maxConcurrency: 20,
      sourceType: 'official_payg',
    });

    const p1 = sendChat('conc-model');
    const p2 = sendChat('conc-model');
    const p3 = sendChat('conc-model');
    await new Promise((r) => setTimeout(r, 40));
    const p4 = await sendChat('conc-model');
    expect(p4.status).toBe(429);
    expect(p4.headers.get('retry-after')).toBeTruthy();
    releaseHold();
    expect((await Promise.all([p1, p2, p3])).every((r) => r.status === 200)).toBe(true);

    const planRpmKey = `sub:rpm:${act.subscription.id}`;
    while (runtime.rateLimiter.buckets.tryConsume(planRpmKey, 30, 1).allowed) { /* drain */ }
    const rRpmBlocked = await sendChat('shared-model');
    expect(rRpmBlocked.status).toBe(429);
    expect(Number(rRpmBlocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    runtime.rateLimiter.buckets.deletePrefix('sub:rpm:');

    // 1e. Ledger hard assertion blocks co-settling `platform_subscription_pool` with non-platform merchant_earning and rolls back
    expect(() =>
      assertSubscriptionPoolLedgerIsolation([
        { createdAt: Date.now(), requestId: 'req_bad', accountType: 'platform', accountId: SUBSCRIPTION_POOL_ACCOUNT_ID, kind: 'usage_charge', amountCny: -0.05, merchantId: null },
        { createdAt: Date.now(), requestId: 'req_bad', accountType: 'wallet', accountId: sellerWallet.id, kind: 'merchant_earning', amountCny: 0.045, merchantId: merchant.id },
      ]),
    ).toThrow(/isolation violation/i);

    const beforeLogs = (db.raw.prepare('SELECT COUNT(*) AS cnt FROM request_logs').get() as { cnt: number }).cnt;
    const beforeSubSpent = subRepo.buckets.getWindowUsage(act.subscription.id, act.subscription.startedAt).window5hSpentMicroCny;
    expect(() =>
      repo.insertRequestLog({
        id: 'req_direct_bypass_attempt',
        apiKeyId: buyerKey.record.id,
        channelId: merchantCh.id,
        clientProtocol: 'openai-chat',
        upstreamProtocol: 'openai-chat',
        translated: false,
        requestModel: 'shared-model',
        upstreamModel: 'shared-model',
        stream: false,
        statusCode: 200,
        outcome: 'success',
        attempts: 1,
        stickyHit: false,
        ttftMs: 10,
        durationMs: 20,
        inputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
      }),
    ).toThrow(/isolation violation/i);
    expect((db.raw.prepare('SELECT COUNT(*) AS cnt FROM request_logs').get() as { cnt: number }).cnt).toBe(beforeLogs);
    expect(subRepo.buckets.getWindowUsage(act.subscription.id, act.subscription.startedAt).window5hSpentMicroCny).toBe(beforeSubSpent);
    expect(getGlobalLedgerMicroSum(db)).toBe(0);
    expect(platOfficialCh.id).toBeTruthy();
  });

  it('P0-2: eliminates monthly plan SSE ghost lock and enforces mid-stream plan lease extension, wallet fallback, and hard cutoff', async () => {
    const store = new InFlightLeaseStore();
    const pid = store.reservePlanPendingMicro('sub_unit', 30_000);
    expect(pid).toBeTruthy();
    expect(store.extendPlanPendingMicro(pid, 40_000, 80_000)).toBe(true);
    expect(store.getPlanPendingMicro('sub_unit')).toBe(70_000);
    expect(store.extendPlanPendingMicro(pid, 15_000, 80_000)).toBe(false);
    expect(store.extendPlanPendingMicro(pid, 10_000, 80_000)).toBe(true);
    expect(store.getPlanPendingMicro('sub_unit')).toBe(80_000);
    store.releasePlanPendingMicro(pid);
    expect(store.getPlanPendingMicro('sub_unit')).toBe(0);
    store.close();

    const { db, repo, identity, runtime, app } = createEnv();
    db.updateSystemSettings({
      modelPricing: [{ pattern: '*', label: 'Stream Metered', inputPerM: 0, cacheReadPerM: 0, outputPerM: 100, offPeakDiscount: false }],
    });

    let streamChunksToEmit = 1;
    let chunkWordsCount = 15;
    const sseSrv = await startCaptureServer((_req, _b, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      let sent = 0;
      const sendNext = () => {
        if (res.writableEnded || res.destroyed) return;
        if (sent >= streamChunksToEmit) {
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        sent += 1;
        const payload = {
          id: 'chatcmpl_sse',
          object: 'chat.completion.chunk',
          model: 'stream-model',
          choices: [{ index: 0, delta: { content: `${makeRealisticText(chunkWordsCount)} ` }, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
        setTimeout(sendNext, 2);
      };
      sendNext();
    });

    repo.createChannel({
      name: 'PlatSseCh',
      providerPreset: 'custom',
      baseUrl: `${sseSrv.baseUrl}/v1`,
      apiKey: 'sk-sse',
      upstreamModel: 'stream-model',
      modelPatterns: ['stream-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
      channelGroup: 'economy_pool',
      sourceType: 'official_payg',
    });

    const wallet = repo.createMember({ name: 'SSE Plan Wallet', totalCostLimitCny: 0, enforceTotalCostLimit: true });
    const user = await identity.createUser({
      username: 'p02_sse_user',
      passwordHash: await hashPassword('Pass123456!'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const apiKey = repo.createApiKey({ name: 'p02-sse-key', ownerUserId: user.id, memberId: wallet.id });

    const subRepo = getSubscriptionRepository(db);
    subRepo.upsertPlan({
      code: 'plan_sse_test',
      name: 'SSE 测试月卡',
      priceMicroCny: 10_000_000,
      durationDays: 30,
      window5hMicroCny: 300_000,
      dailyLimitMicroCny: 2_000_000,
      monthlyLimitMicroCny: 5_000_000,
      enabled: true,
    });
    const act = activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: wallet.id,
      planCode: 'plan_sse_test',
      sourceOrderId: 'ord_p02_01',
      autoFallbackWallet: false,
    });

    const callSse = (content: string) =>
      app.request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey.plaintextKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'stream-model', stream: true, messages: [{ role: 'user', content }] }),
      });

    // Case 1: Normal short SSE stream -> planReservationId releases to 0 (no ghost lock)
    streamChunksToEmit = 2;
    chunkWordsCount = 10;
    const rShort = await callSse('short sse');
    expect(rShort.status).toBe(200);
    await rShort.text();
    expect(runtime.getPlanPendingMicro(act.subscription.id)).toBe(0);
    expect(runtime.getMemberPendingMicro(wallet.id)).toBe(0);
    db.flushGroupCommit();
    expect(getGlobalLedgerMicroSum(db)).toBe(0);

    // Case 2: `plan_only` hard-stop long SSE exceeds ¥0.30 plan cap -> immediate mid-stream cutoff & 0 ghost lock
    streamChunksToEmit = 30;
    chunkWordsCount = 200;
    const rHardCut = await callSse('long runaway sse');
    expect(rHardCut.status).toBe(200);
    const hardCutBody = await rHardCut.text();
    expect(hardCutBody).toContain('stream_interrupted');
    expect(hardCutBody).not.toContain('[DONE]');
    expect(runtime.getPlanPendingMicro(act.subscription.id)).toBe(0);
    expect(runtime.getMemberPendingMicro(wallet.id)).toBe(0);
    db.flushGroupCommit();
    expect(getGlobalLedgerMicroSum(db)).toBe(0);
    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBe(0);

    // Case 3: `autoFallbackWallet=true` + funded wallet -> plan_only seamlessly leases wallet mid-stream & completes
    repo.adjustMemberUsage(wallet.id, { addTotalLimitCny: 5, note: 'wallet fallback funds' });
    subRepo.cancelSubscription(act.subscription.id);
    const act3 = activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: wallet.id,
      planCode: 'plan_sse_test',
      sourceOrderId: 'ord_p02_03',
      autoFallbackWallet: true,
    });

    streamChunksToEmit = 20;
    chunkWordsCount = 200;
    const rFallback = await callSse('long fallback sse');
    expect(rFallback.status).toBe(200);
    const fallbackBody = await rFallback.text();
    expect(fallbackBody).toContain('[DONE]');
    expect(fallbackBody).not.toContain('stream_interrupted');
    expect(runtime.getPlanPendingMicro(act3.subscription.id)).toBe(0);
    expect(runtime.getMemberPendingMicro(wallet.id)).toBe(0);
    db.flushGroupCommit();
    expect(getGlobalLedgerMicroSum(db)).toBe(0);
    expect(subRepo.buckets.getWindowUsage(act3.subscription.id, act3.subscription.startedAt).window5hSpentMicroCny).toBe(300_000);
    expect(repo.getMemberById(wallet.id)!.usedCostCny).toBeGreaterThan(0);
  });

  it('P0-3: blocks protected removeParams across Schema, DB clean, Runtime sanitizer, and restricts Merchant Portal', async () => {
    const { db, repo, identity, settlement, app } = createEnv();

    const protectedFields = [
      'model', 'MODEL', 'messages', 'input', 'contents', 'prompt', 'stream',
      'stream_options', 'stream_options.include_usage',
      'max_tokens', 'max_completion_tokens', 'max_output_tokens',
      'generationConfig', 'generationConfig.maxOutputTokens', 'generation_config.max_output_tokens',
    ];

    for (const f of protectedFields) expect(isProtectedRemoveParamPath(f)).toBe(true);
    expect(isProtectedRemoveParamPath('generationConfig.thinkingConfig')).toBe(false);
    expect(cleanRemoveParams([...protectedFields, 'top_p', 'generationConfig.thinkingConfig'])).toEqual([
      'top_p',
      'generationConfig.thinkingConfig',
    ]);

    const ch = repo.createChannel({
      name: 'DbCleanCh',
      providerPreset: 'custom',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-clean',
      upstreamModel: 'gpt-4o',
      protocols: ['openai-chat'],
      removeParams: ['top_p'],
    });
    db.raw
      .prepare('UPDATE channels SET remove_params_json = ? WHERE id = ?')
      .run(JSON.stringify(['max_tokens', 'stream_options', 'generationConfig.maxOutputTokens', 'top_p']), ch.id);
    repo.invalidateCaches();
    expect(repo.getChannelById(ch.id)!.removeParams).toEqual(['top_p']);

    const adminLogin = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPass123!' }),
    });
    const adminCookie = adminLogin.headers.get('set-cookie')!.split(';')[0]!;
    for (const field of ['model', 'max_tokens', 'stream_options', 'stream_options.include_usage', 'generationConfig', 'generationConfig.maxOutputTokens']) {
      const res = await app.request('http://127.0.0.1/api/channels', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({
          name: `BadCh-${field}`,
          providerPreset: 'custom',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-bad',
          upstreamModel: 'gpt-4o',
          protocols: ['openai-chat'],
          removeParams: [field],
        }),
      });
      expect(res.status).toBe(400);
    }

    const sanitized = sanitizeUpstreamParams(
      {
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: 1024,
        max_completion_tokens: 1024,
        max_output_tokens: 1024,
        generationConfig: { maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 512 } },
        temperature: 0.5,
      },
      { channelRemoveParams: [...protectedFields, 'temperature', 'generationConfig.thinkingConfig'] },
    );
    expect(sanitized.payload.model).toBe('gpt-4o');
    expect(sanitized.payload.stream_options).toEqual({ include_usage: true });
    expect(sanitized.payload.max_tokens).toBe(1024);
    expect(sanitized.payload.max_completion_tokens).toBe(1024);
    expect(sanitized.payload.max_output_tokens).toBe(1024);
    expect((sanitized.payload.generationConfig as Record<string, unknown>).maxOutputTokens).toBe(2048);
    expect((sanitized.payload.generationConfig as Record<string, unknown>).thinkingConfig).toBeUndefined();
    expect(sanitized.payload.temperature).toBeUndefined();

    db.updateSystemSettings({ featureFlags: { ...db.getSystemSettings().featureFlags, merchantSelfService: true } });
    const mWallet = repo.createMember({ name: 'Mch Portal Wallet', totalCostLimitCny: 100, enforceTotalCostLimit: true });
    const mUser = await identity.createUser({
      username: 'p03_merchant',
      passwordHash: await hashPassword('Pass123456!'),
      role: 'user',
      walletMemberId: mWallet.id,
    });
    const merch = identity.createMerchant({ ownerUserId: mUser.id, name: 'P03 Merchant', requiredDepositCny: 20 });
    settlement.lockMerchantDeposit({ merchantId: merch.id, amountCny: 50 });
    const mLogin = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'p03_merchant', password: 'Pass123456!' }),
    });
    const mCookie = mLogin.headers.get('set-cookie')!.split(';')[0]!;

    for (const badParam of ['max_tokens', 'thinking', 'reasoning_effort', 'top_p']) {
      const badRes = await app.request('http://127.0.0.1/api/merchant/channels', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1', cookie: mCookie },
        body: JSON.stringify({
          name: `MchBad-${badParam}`,
          providerPreset: 'custom',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-m',
          upstreamModel: 'gpt-4o',
          protocols: ['openai-chat'],
          removeParams: [badParam],
        }),
      });
      expect(badRes.status).toBe(400);
    }

    const goodRes = await app.request('http://127.0.0.1/api/merchant/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1', cookie: mCookie },
      body: JSON.stringify({
        name: 'MchGoodCh',
        providerPreset: 'custom',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-m',
        upstreamModel: 'gpt-4o',
        protocols: ['openai-chat'],
        removeParams: ['user', 'metadata.trace_tag', 'service_tier'],
      }),
    });
    expect(goodRes.status).toBe(201);
    const createdMchCh = (await goodRes.json()) as { channel: { id: string } };
    const badPatch = await app.request(`http://127.0.0.1/api/merchant/channels/${createdMchCh.channel.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1', cookie: mCookie },
      body: JSON.stringify({ removeParams: ['thinking'] }),
    });
    expect(badPatch.status).toBe(400);
  });

  it('P0-4: settles reasoning-suffixed models at base model rate, enforces additive/inclusive non-stream caps, true non-stream reserve, and max_completion_tokens on openai-chat reasoning', async () => {
    const rules = [
      { pattern: 'claude-sonnet-4-5', label: 'Claude Sonnet Exact', inputPerM: 20, cacheReadPerM: 2, outputPerM: 100, offPeakDiscount: false },
      { pattern: 'o3', label: 'OpenAI o3 Exact', inputPerM: 15, cacheReadPerM: 4, outputPerM: 60, offPeakDiscount: false },
      { pattern: '*', label: 'Cheap Catch-All', inputPerM: 0.5, cacheReadPerM: 0.1, outputPerM: 1, offPeakDiscount: false },
    ];
    expect(resolvePricingRule('claude-sonnet-4-5-high', 'opaque-deploy-1', rules).label).toBe('Claude Sonnet Exact');
    expect(resolvePricingRule('@MyCh/o3-thinking', '', rules).label).toBe('OpenAI o3 Exact');

    const { db, repo, app } = createEnv();
    db.updateSystemSettings({
      modelPricing: [
        { pattern: 'claude-sonnet-4-5', label: 'Claude Sonnet Exact', inputPerM: 0, cacheReadPerM: 0, outputPerM: 100, offPeakDiscount: false },
        { pattern: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro Exact', inputPerM: 0, cacheReadPerM: 0, outputPerM: 100, offPeakDiscount: false },
        { pattern: 'o3', label: 'OpenAI o3 Exact', inputPerM: 0, cacheReadPerM: 0, outputPerM: 100, offPeakDiscount: false },
        { pattern: '*', label: 'Cheap Catch-All', inputPerM: 0, cacheReadPerM: 0, outputPerM: 1, offPeakDiscount: false },
      ],
    });

    // Additive Gemini: budget=10240, wallet=¥1.20 (12,000 tokens) -> maxOutputTokens <= 1760
    const geminiSrv = await startCaptureServer((_req, _b, res) =>
      sendJsonOk(res, {
        candidates: [{ content: { role: 'model', parts: [{ text: 'gem ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1000, totalTokenCount: 1010 },
      }),
    );
    repo.createChannel({
      name: 'PlatGemini',
      providerPreset: 'custom',
      baseUrl: geminiSrv.baseUrl,
      apiKey: 'sk-gem',
      upstreamModel: 'gemini-2.5-pro',
      modelPatterns: ['gemini-2.5-pro'],
      protocols: ['gemini'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
    });

    const gemWallet = repo.createMember({ name: 'Gem Tight Wallet', totalCostLimitCny: 1.2, enforceTotalCostLimit: true });
    const gemKey = repo.createApiKey({ name: 'gem-key', memberId: gemWallet.id });
    const gemRes = await app.request('http://127.0.0.1/v1beta/models/gemini-2.5-pro-thinking:generateContent', {
      method: 'POST',
      headers: { authorization: `Bearer ${gemKey.plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(gemRes.status).toBe(200);
    const gemGen = geminiSrv.requests[0]!.body.generationConfig as Record<string, unknown>;
    expect(gemGen.thinkingConfig).toEqual({ thinkingBudget: 10240 });
    expect(Number(gemGen.maxOutputTokens)).toBeLessThanOrEqual(1760);

    const gemTinyWallet = repo.createMember({ name: 'Gem Tiny Wallet', totalCostLimitCny: 0.5, enforceTotalCostLimit: true });
    const gemTinyKey = repo.createApiKey({ name: 'gem-tiny-key', memberId: gemTinyWallet.id });
    const gemTinyRes = await app.request('http://127.0.0.1/v1beta/models/gemini-2.5-pro-thinking:generateContent', {
      method: 'POST',
      headers: { authorization: `Bearer ${gemTinyKey.plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(gemTinyRes.status).toBe(429);

    // Inclusive Anthropic: budget=16384, wallet=¥1.80 (18,000 tokens < 20,480) -> 16384 < max_tokens <= 18000 + settled at exact base rate
    const anthSrv = await startCaptureServer((_req, _b, res) =>
      sendJsonOk(res, {
        id: 'msg_anth',
        type: 'message',
        role: 'assistant',
        model: 'opaque-anth-deploy',
        content: [{ type: 'text', text: makeRealisticText(455) }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 1000 },
      }),
    );
    repo.createChannel({
      name: 'PlatAnth',
      providerPreset: 'custom',
      baseUrl: anthSrv.baseUrl,
      apiKey: 'sk-anth',
      upstreamModel: 'opaque-anth-deploy',
      modelPatterns: ['claude-sonnet-4-5'],
      protocols: ['anthropic'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
    });

    const anthWallet = repo.createMember({ name: 'Anth Tight Wallet', totalCostLimitCny: 1.8, enforceTotalCostLimit: true });
    const anthKey = repo.createApiKey({ name: 'anth-key', memberId: anthWallet.id });
    const anthRes = await app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': anthKey.plaintextKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5-high', max_tokens: 2048, messages: [{ role: 'user', content: 'solve' }] }),
    });
    expect(anthRes.status).toBe(200);
    const anthCaptured = anthSrv.requests[0]!.body;
    expect(anthCaptured.thinking).toEqual({ type: 'enabled', budget_tokens: 16384 });
    expect(Number(anthCaptured.max_tokens)).toBeGreaterThan(16384);
    expect(Number(anthCaptured.max_tokens)).toBeLessThanOrEqual(18_000);
    db.flushGroupCommit();
    expect(toMicroCnyInt(repo.getMemberById(anthWallet.id)!.usedCostCny)).toBe(100_000);

    // Non-stream initial reservation uses true effective output cap (10,000, not 2048) & `max_completion_tokens`
    const budgetPrep = prepareBodyAndOutputReservation({
      body: { model: 'o3', messages: [{ role: 'user', content: 'hi' }] },
      clientProtocol: 'openai-chat',
      isStream: false,
      isNonStreamSingleShot: false,
      hasAnyCostHardLimit: true,
      minRemainingHardBudgetMicro: 1_000_000,
      ignoreOffPeakDiscount: false,
      startTime: Date.now(),
      fallbackInputTokens: 10,
      requestUnits: 1,
      effectiveModelForCheck: 'o3',
      reserveCandidateModels: ['o3'],
      settings: db.getSystemSettings(),
      priceMultiplier: 1,
      maxCompoundMult: 1,
      reasoningSuffix: resolveReasoningSuffix('o3'),
    });
    expect(budgetPrep.pendingOutputTokensOverride).toBe(10_000);
    expect(budgetPrep.effectiveBody.max_completion_tokens).toBe(10_000);
    expect(budgetPrep.effectiveBody.max_tokens).toBeUndefined();

    // E2E `openai-chat` `o3-high` injects `max_completion_tokens` (20,000 - 16,384 = 3,616), never `max_tokens`
    const oaiSrv = await startCaptureServer((_req, _b, res) => sendJsonOk(res, chatCompletionReply('o3', 'o3 ok', 10, 500)));
    repo.createChannel({
      name: 'PlatO3',
      providerPreset: 'custom',
      baseUrl: `${oaiSrv.baseUrl}/v1`,
      apiKey: 'sk-o3',
      upstreamModel: 'o3',
      modelPatterns: ['o3'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'official_payg',
    });
    const o3Wallet = repo.createMember({ name: 'O3 Wallet', totalCostLimitCny: 2.0, enforceTotalCostLimit: true });
    const o3Key = repo.createApiKey({ name: 'o3-key', memberId: o3Wallet.id });
    const o3Res = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${o3Key.plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'o3-high', messages: [{ role: 'user', content: 'prove theorem' }] }),
    });
    expect(o3Res.status).toBe(200);
    expect(oaiSrv.requests[0]!.body.reasoning_effort).toBe('high');
    expect(oaiSrv.requests[0]!.body.max_tokens).toBeUndefined();
    expect(Number(oaiSrv.requests[0]!.body.max_completion_tokens)).toBe(20_000 - 16_384);
  });

  it('P1-11: counts top-level Anthropic cache_control, pins multi-key pool deterministically by fingerprint, skips auto_inject when non-sticky, and preserves non-auto_inject sticky hits', async () => {
    const longSys = 'S'.repeat(1500);
    const longTool = 'T'.repeat(1500);
    const longMsg = 'M'.repeat(1500);

    const topLevelBody: Record<string, unknown> = {
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      cache_control: { type: 'ephemeral' },
      system: longSys,
      tools: [{ name: 'read', description: longTool, input_schema: { type: 'object', properties: {} } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: longMsg, cache_control: { type: 'ephemeral' } }] },
        { role: 'assistant', content: [{ type: 'text', text: 'ack', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: [{ type: 'text', text: 'next', cache_control: { type: 'ephemeral' } }] },
      ],
    };
    expect(countAnthropicCacheControlBreakpoints(topLevelBody)).toBe(4);
    const res4 = injectAnthropicPromptCache(topLevelBody, { upstreamProtocol: 'anthropic', mode: 'auto_inject' });
    expect(res4.applied).toBe(false);
    expect(res4.existingCount).toBe(4);
    expect(res4.totalBreakpoints).toBe(4);

    const topOnlyBody: Record<string, unknown> = {
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      cache_control: { type: 'ephemeral' },
      system: longSys,
      tools: [{ name: 'read', description: longTool, input_schema: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: longMsg }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go' }],
    };
    const resTop1 = injectAnthropicPromptCache(topOnlyBody, { upstreamProtocol: 'anthropic', mode: 'auto_inject' });
    expect(resTop1.existingCount).toBe(1);
    expect(resTop1.totalBreakpoints).toBeLessThanOrEqual(MAX_ANTHROPIC_CACHE_BREAKPOINTS);

    expect(injectAnthropicPromptCache({ model: 'claude-sonnet-4-5', system: longSys, messages: [] }, { upstreamProtocol: 'anthropic', mode: 'auto_inject', stickyTtlSeconds: 0 }).applied).toBe(false);
    expect(injectAnthropicPromptCache({ model: 'claude-sonnet-4-5', system: longSys, messages: [] }, { upstreamProtocol: 'anthropic', mode: 'auto_inject', shouldWriteSticky: false }).applied).toBe(false);

    const { db, repo, runtime, app } = createEnv();
    const chNonInject = repo.createChannel({
      name: 'Anth-Off-Sticky',
      providerPreset: 'custom',
      baseUrl: 'https://off.example.com',
      apiKey: 'sk-off',
      upstreamModel: 'claude-sonnet-4-5',
      modelPatterns: ['claude-sonnet-4-5'],
      protocols: ['anthropic'],
      promptCacheInjectMode: 'off',
      tier: 1,
      weight: 100,
    });
    const chAutoInject = repo.createChannel({
      name: 'Anth-Auto-1',
      providerPreset: 'custom',
      baseUrl: 'https://auto.example.com',
      apiKey: 'sk-auto',
      upstreamModel: 'claude-sonnet-4-5',
      modelPatterns: ['claude-sonnet-4-5'],
      protocols: ['anthropic'],
      promptCacheInjectMode: 'auto_inject',
      tier: 1,
      weight: 100,
    });
    const makeCand = (ch: typeof chNonInject, stickyHit: boolean) => ({
      channel: ch,
      entryChannel: ch,
      physicalChannel: ch,
      chainChannels: [ch],
      compoundMultiplier: 1,
      isResale: false,
      resolvedUpstreamModel: 'claude-sonnet-4-5',
      upstreamProtocol: 'anthropic' as const,
      translated: false,
      stickyHit,
    });
    const hrwPreserved = applyPromptCacheStickyHrw({
      plan: {
        candidates: [makeCand(chNonInject, true), makeCand(chAutoInject, false)],
        allCooling: false, allQuotaGuarded: false, allRpmLimited: false, allConcurrencyLimited: false,
        allContextExceeded: false, allPacingLimited: false, mixedUnavailable: false,
        coolingCount: 0, quotaGuardedCount: 0, rpmLimitedCount: 0, concurrencyLimitedCount: 0,
        reputationExcludedCount: 0, contextExceededCount: 0, pacingLimitedCount: 0,
        compatibleChannelCount: 2, modelMatchedChannelCount: 2, quotaGuardReason: '',
        earliestCooldownRemainingSec: 0, earliestPacingWaitSec: 0, totalEnabledChannels: 2,
      },
      fingerprint: 'warm-non-inject-session',
      prefixGroupKey: 'pg-warm',
      apiKeyId: 'k1',
      requestModel: 'claude-sonnet-4-5',
      body: topOnlyBody,
      runtime,
      now: Date.now(),
      stickyTtlSeconds: 300,
    });
    expect(hrwPreserved.plan.candidates[0]!.physicalChannel.id).toBe(chNonInject.id);

    // E2E Multi-key deterministic affinity + stickyTtlSeconds=0 skips auto_inject
    const multiKeySrv = await startCaptureServer((_req, _b, res) =>
      sendJsonOk(res, {
        id: 'msg_mk', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
        usage: { input_tokens: 50, output_tokens: 10 },
      }),
    );
    repo.deleteChannel(chNonInject.id);
    repo.deleteChannel(chAutoInject.id);
    repo.createChannel({
      name: 'Anth-MultiKey-Pool',
      providerPreset: 'custom',
      baseUrl: multiKeySrv.baseUrl,
      apiKey: 'sk-pool-1',
      apiKeys: ['sk-pool-1', 'sk-pool-2', 'sk-pool-3', 'sk-pool-4'],
      upstreamModel: 'claude-sonnet-4-5',
      modelPatterns: ['claude-sonnet-4-5'],
      protocols: ['anthropic'],
      promptCacheInjectMode: 'auto_inject',
      tier: 1,
      weight: 100,
    });
    const opKey = repo.createApiKey({ name: 'p11-op-key' }).plaintextKey;

    const usedKeys = new Set<string>();
    for (let i = 0; i < 6; i += 1) {
      const r = await app.request('http://127.0.0.1/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': opKey, 'content-type': 'application/json', 'x-session-id': 'deterministic-cache-session-99' },
        body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 256, system: longSys, messages: [{ role: 'user', content: `turn ${i}` }] }),
      });
      expect(r.status).toBe(200);
      expect(r.headers.get('x-flash-studio-cache-injected')).toBe('1');
      usedKeys.add(String(multiKeySrv.requests[multiKeySrv.requests.length - 1]!.headers['x-api-key'] ?? ''));
    }
    expect(usedKeys.size).toBe(1);

    db.updateSystemSettings({ stickyTtlSeconds: 0 });
    const rNoSticky = await app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': opKey, 'content-type': 'application/json', 'x-session-id': 'no-sticky-session' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 256, system: longSys, messages: [{ role: 'user', content: 'turn no sticky' }] }),
    });
    expect(rNoSticky.status).toBe(200);
    expect(rNoSticky.headers.get('x-flash-studio-cache-injected')).toBeNull();
    expect(countAnthropicCacheControlBreakpoints(multiKeySrv.requests[multiKeySrv.requests.length - 1]!.body)).toBe(0);
  });

  it('P2-1 & P2-4: deducts monthly plan at peak rate during off-peak while granting 0.5x ONLY to wallet fallback remainder, and freezes monthly plan when permanent wallet is negative', async () => {
    const offPeakSplit = computeDualTrackSettlement({
      totalCostMicroCny: 50_000,
      peakTotalCostMicroCny: 100_000,
      walletOffPeakDiscountFactor: 0.5,
      planRemainingMicroCny: 40_000,
      autoFallbackWallet: true,
    });
    expect(offPeakSplit.planDeductionMicroCny).toBe(40_000);
    expect(offPeakSplit.walletDeductionMicroCny).toBe(30_000);
    expect(offPeakSplit.totalCostMicroCny).toBe(70_000);
    expect(offPeakSplit.track).toBe('plan_plus_wallet_fallback');

    const { db, repo, identity, app } = createEnv();
    const offPeakTs = Date.parse('2026-12-08T18:00:00.000Z'); // 2026-12-09 02:00 CST
    vi.spyOn(Date, 'now').mockReturnValue(offPeakTs);

    db.updateSystemSettings({
      modelPricing: [{ pattern: '*', label: 'OffPeak Eligible', inputPerM: 0, cacheReadPerM: 0, outputPerM: 100, offPeakDiscount: true }],
    });

    const srv = await startCaptureServer((_req, _b, res) =>
      sendJsonOk(res, chatCompletionReply('offpeak-model', makeRealisticText(455), 10, 1000)),
    );
    repo.createChannel({
      name: 'PlatOffPeak',
      providerPreset: 'custom',
      baseUrl: `${srv.baseUrl}/v1`,
      apiKey: 'sk-op',
      upstreamModel: 'offpeak-model',
      modelPatterns: ['offpeak-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      channelGroup: 'economy_pool',
      sourceType: 'official_payg',
    });

    const wallet = repo.createMember({ name: 'OffPeak User Wallet', totalCostLimitCny: 5, enforceTotalCostLimit: true });
    const user = await identity.createUser({
      username: 'p2_user',
      passwordHash: await hashPassword('Pass123456!'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const apiKey = repo.createApiKey({ name: 'p2-key', ownerUserId: user.id, memberId: wallet.id });

    const subRepo = getSubscriptionRepository(db);
    subRepo.upsertPlan({
      code: 'plan_offpeak_test',
      name: '谷时测试月卡',
      priceMicroCny: 10_000_000,
      durationDays: 30,
      window5hMicroCny: 140_000,
      dailyLimitMicroCny: 1_000_000,
      monthlyLimitMicroCny: 5_000_000,
      enabled: true,
    });
    const act = activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: wallet.id,
      planCode: 'plan_offpeak_test',
      sourceOrderId: 'ord_p2_01',
      autoFallbackWallet: true,
      now: offPeakTs,
    });

    const callOnce = () =>
      app.request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey.plaintextKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'offpeak-model', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] }),
      });

    // Request 1: 100% plan deducted at FULL PEAK (100,000 micro-CNY), 0 wallet
    expect((await callOnce()).status).toBe(200);
    db.flushGroupCommit();
    expect(subRepo.buckets.getWindowUsage(act.subscription.id, act.subscription.startedAt, offPeakTs).window5hSpentMicroCny).toBe(100_000);
    expect(toMicroCnyInt(repo.getMemberById(wallet.id)!.usedCostCny)).toBe(0);
    expect(getGlobalLedgerMicroSum(db)).toBe(0);

    // Request 2: 40,000 plan at peak + 30,000 wallet (0.5x on 60,000 uncovered peak)
    expect((await callOnce()).status).toBe(200);
    db.flushGroupCommit();
    expect(subRepo.buckets.getWindowUsage(act.subscription.id, act.subscription.startedAt, offPeakTs).window5hSpentMicroCny).toBe(140_000);
    expect(toMicroCnyInt(repo.getMemberById(wallet.id)!.usedCostCny)).toBe(30_000);
    expect(getAccountLedgerMicroSum(db, 'platform', SUBSCRIPTION_POOL_ACCOUNT_ID)).toBe(-140_000);
    expect(getGlobalLedgerMicroSum(db)).toBe(0);

    // P2-4: Negative permanent wallet balance freezes monthly plan until arrears are settled
    subRepo.cancelSubscription(act.subscription.id);
    activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: wallet.id,
      planCode: 'plan_offpeak_test',
      sourceOrderId: 'ord_p2_02',
      autoFallbackWallet: false,
      now: offPeakTs,
    });
    db.raw.prepare('UPDATE members SET used_cost_cny = 7.0 WHERE id = ?').run(wallet.id);
    repo.invalidateCaches();
    expect(getWalletSpendableMicro(repo.getMemberById(wallet.id)!)).toBeLessThan(0);

    const rFrozen = await callOnce();
    expect(rFrozen.status).toBe(402);
    const frozenJson = (await rFrozen.json()) as { error?: { type?: string; message?: string } };
    expect(frozenJson.error?.type).toBe('wallet_arrears_subscription_frozen');
    expect(frozenJson.error?.message).toContain('欠费');

    repo.adjustMemberUsage(wallet.id, { addTotalLimitCny: 3, note: 'settle arrears' });
    expect(getWalletSpendableMicro(repo.getMemberById(wallet.id)!)).toBeGreaterThanOrEqual(0);
    expect((await callOnce()).status).toBe(200);
    db.flushGroupCommit();
    expect(getGlobalLedgerMicroSum(db)).toBe(0);
  });
});
