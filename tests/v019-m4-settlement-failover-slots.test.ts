import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  getRequestBillingSnapshot,
  setApiKeyFailoverPricePolicy,
  setMemberFailoverPricePolicy,
  setSiteFailoverPricePolicy,
} from '../server/core/billing-v019/settlement-engine.js';
import {
  applyUpstreamBillResult,
  recordAttemptShadowCost,
  saveChannelCostConfig,
} from '../server/core/cost-billing/recorder.js';
import { runLedgerReconciliationCheck } from '../server/core/payments/reconciliation-sentinel.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { registerTestLoopbackOrigin } from '../server/core/ssrf.js';
import { getSubscriptionBucketTracker } from '../server/core/subscriptions/bucket-tracker.js';
import { activateUserSubscriptionFromOrder } from '../server/core/subscriptions/dual-track-billing.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { ScopedPromoRepository } from '../server/db/scoped-promo-repo.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { getSubscriptionRepository } from '../server/db/subscription-repo.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void | Promise<void>,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('No loopback port');
  const url = `http://127.0.0.1:${addr.port}`;
  cleanups.push(registerTestLoopbackOrigin(url));
  return url;
}

function createEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v019-m4-'));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = loadConfig({
    dataDir,
    secret: 'flash-v019-m4-settlement-test-secret-key',
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath, { singleMerchant: true });
  cleanups.push(() => db.close());
  // Exact 100 credits / ¥1 => 1 credit = ¥0.01 = 10,000 micro-CNY.
  // Model pricing: ¥10 / 1M input, ¥100 / 1M output (so 10,000 input = ¥0.10 = 10 credits; 11,000 output = ¥1.10 = 110 credits => 120 credits total!)
  db.updateSystemSettings({
    credits: {
      unitName: '积分',
      perCny: 100,
      rechargeCreditsPerCny: 100,
      saleCreditsPerCny: 100,
      upstreamUsdToCnyRate: 7.2,
      rateVersion: 1,
      roundingMode: 'floor',
    },
    modelPricing: [
      {
        pattern: '*',
        label: 'M4 Deterministic Rate',
        inputPerM: 10,
        cacheReadPerM: 1,
        outputPerM: 100,
        offPeakDiscount: false,
      },
    ],
    verification: {
      ...db.getSystemSettings().verification,
      tokenAuditEnabled: false,
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  cleanups.push(() => runtime.close());
  const app = createApp({ config, db, repo, identity, runtime, startedAt: Date.now() });
  return { db, repo, identity, runtime, app };
}

describe('v0.19 M4: 4-tier atomic settlement, failover price protection & physical GPU slots', () => {
  it('Scenario 1: deducts 120 credits in exact 4-tier order (50 scoped promo [30 expiring soonest + 20 later] -> 40 plan -> 20 general promo -> 10 paid) with 0 reconciliation diff', async () => {
    const { db, repo, identity, app } = createEnv();
    const now = Date.now();
    const url = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-m4-waterfall',
          object: 'chat.completion',
          model: 'deepseek-chat',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' },
          ],
          // 10,000 * 10/1e6 = ¥0.10 (10 credits) + 11,000 * 100/1e6 = ¥1.10 (110 credits) => ¥1.20 = 120 credits
          usage: { prompt_tokens: 10_000, completion_tokens: 11_000, total_tokens: 21_000 },
        }),
      );
    });

    const ch = repo.createChannel({
      name: 'Standard-M4',
      baseUrl: url,
      tier: 1,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      channelGroup: 'standard_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
      allowPaygAccess: true,
      allowedPlanCodes: [],
    });

    // Wallet with 20 general promo (¥0.20) + 50 paid (¥0.50) => totalCostLimitCny = ¥0.70
    // (createMember already writes the opening double-entry ledger balance)
    const member = repo.createMember({ name: 'WaterfallUser', totalCostLimitCny: 0.7 });
    db.raw
      .prepare('UPDATE members SET promo_credit_cny = 0.2 WHERE id = ?')
      .run(member.id);
    // Refresh cache
    repo.updateMember(member.id, { notes: 'waterfall-ready' });

    const user = await identity.createUser({
      username: 'wf_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = repo.createApiKey({ name: 'WF-Key', memberId: member.id, ownerUserId: user.id });

    // Monthly plan with exactly 40 credits (¥0.40 = 400,000 micro-CNY) remaining across all windows, autoFallbackWallet = true
    const subRepo = getSubscriptionRepository(db);
    subRepo.upsertPlan({
      code: 'plan_m4_40',
      name: 'M4 40-Credit Plan',
      priceMicroCny: 400_000,
      durationDays: 30,
      window5hMicroCny: 400_000,
      dailyLimitMicroCny: 400_000,
      monthlyLimitMicroCny: 400_000,
      allowedModels: ['*'],
      preferChannelGroup: 'standard_pool',
      fallbackChannelGroup: 'standard_pool',
    });
    const activeSub = activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: member.id,
      planCode: 'plan_m4_40',
      sourceOrderId: 'ord_m4_40',
      autoFallbackWallet: true,
      now,
    });

    // Two scoped promo grants totaling 50 credits: 30 expiring in 1 day + 20 expiring in 10 days
    const promoRepo = new ScopedPromoRepository(db);
    const gSoon = promoRepo.createGrant({
      userId: user.id,
      walletMemberId: member.id,
      label: 'Soon 30c',
      totalMicroCny: 300_000,
      allowedModels: ['deepseek-chat'],
      allowedChannelGroups: ['standard_pool'],
      expiresAt: now + 86_400_000,
      now,
    });
    const gLater = promoRepo.createGrant({
      userId: user.id,
      walletMemberId: member.id,
      label: 'Later 20c',
      totalMicroCny: 200_000,
      allowedModels: ['deepseek-chat'],
      allowedChannelGroups: ['standard_pool'],
      expiresAt: now + 10 * 86_400_000,
      now,
    });

    const resp = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'waterfall test' }],
        max_tokens: 11_000,
      }),
    });
    expect(resp.status).toBe(200);
    const reqId = resp.headers.get('x-flash-studio-request-id')!;
    expect(reqId).toBeTruthy();
    db.flushGroupCommit({ rethrow: true });

    // Verify exact 4-tier deductions: 50 (30+20) -> 40 -> 20 -> 10 = 120 credits (1,200,000 micro-CNY)
    const snap = getRequestBillingSnapshot(db, reqId)!;
    expect(snap).not.toBeNull();
    expect(snap.servedChannelId).toBe(ch.id);
    expect(snap.scopedPromoDeductedMicroCny).toBe(500_000); // 50 credits
    expect(snap.planDeductedMicroCny).toBe(400_000); // 40 credits
    expect(snap.generalPromoDeductedMicroCny).toBe(200_000); // 20 credits
    expect(snap.paidDeductedMicroCny).toBe(100_000); // 10 credits
    expect(snap.totalSettledMicroCny).toBe(1_200_000); // 120 credits

    // Earliest-expiring grant drained first, then second grant
    expect(snap.scopedPromoGrants.map((g) => [g.grantId, g.consumedMicroCny])).toEqual([
      [gSoon.id, 300_000],
      [gLater.id, 200_000],
    ]);
    expect(promoRepo.getById(gSoon.id)!.status).toBe('exhausted');
    expect(promoRepo.getById(gLater.id)!.status).toBe('exhausted');

    // Monthly plan bucket updated by exactly 400,000 micro-CNY
    const planUsage = getSubscriptionBucketTracker(db).getWindowUsage(
      activeSub.subscription.id,
      activeSub.subscription.startedAt,
      Date.now(),
      30 * 86_400_000,
    );
    expect(planUsage.monthlySpentMicroCny).toBe(400_000);

    // Member wallet deducted by 30 credits (¥0.30 = ¥0.20 general promo + ¥0.10 paid)
    const updatedMember = repo.getMemberById(member.id)!;
    expect(updatedMember.usedCostCny).toBeCloseTo(0.3, 6);
    expect(updatedMember.promoUsedCny).toBeCloseTo(0.2, 6);

    // Reconciliation sentinel verifies strict 0-micro-CNY zero-sum AND wallet parity!
    const recon = runLedgerReconciliationCheck({ db });
    expect(recon.allOk).toBe(true);
    expect(recon.ledgerSumMicro).toBe(0);
    expect(recon.walletMismatches).toEqual([]);
  });

  it('Scenario 2: two concurrent requests competing for the last 50-credit promo never deduct >50 from promo and never go negative', async () => {
    const { db, repo, identity, runtime, app } = createEnv();
    const now = Date.now();
    let releaseUpstream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    let arrivedCount = 0;

    const url = await startMockServer(async (_req, res) => {
      arrivedCount += 1;
      await gate;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-conc-${arrivedCount}`,
          object: 'chat.completion',
          model: 'deepseek-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          // 5,000 output tokens * ¥100/1M = ¥0.50 = 50 credits each
          usage: { prompt_tokens: 0, completion_tokens: 5_000, total_tokens: 5_000 },
        }),
      );
    });

    repo.createChannel({
      name: 'Conc-Node',
      baseUrl: url,
      tier: 1,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-chat'],
      channelGroup: 'standard_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
      allowPaygAccess: true,
    });

    // Use output-only rate for exact 50-credit deterministic arithmetic across concurrent requests
    db.updateSystemSettings({
      modelPricing: [
        { pattern: '*', label: 'Output-only 100/M', inputPerM: 0, cacheReadPerM: 0, outputPerM: 100, offPeakDiscount: false },
      ],
    });
    // Wallet has ¥0.60 (60 credits) paid balance + 1 scoped promo of 50 credits (500,000 micro-CNY)
    const member = repo.createMember({ name: 'ConcUser', totalCostLimitCny: 0.6 });
    const user = await identity.createUser({
      username: 'conc_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = repo.createApiKey({ name: 'Conc-Key', memberId: member.id, ownerUserId: user.id });

    const promoRepo = new ScopedPromoRepository(db);
    const grant = promoRepo.createGrant({
      userId: user.id,
      walletMemberId: member.id,
      label: 'Last 50c',
      totalMicroCny: 500_000,
      allowedModels: ['deepseek-chat'],
      allowedChannelGroups: ['standard_pool'],
      now,
    });

    // Fire 2 concurrent requests:
    // Req 1 allows paid fallback (reserves the 50c promo);
    // Req 2 forbids paid fallback -> sees 0 promo left (already reserved by Req 1!) -> rejected pre-upstream!
    const req1Promise = app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'r1' }],
        max_tokens: 5_000,
      }),
    });
    // Allow req1 to reach upstream and hold its scoped-promo reservation
    await new Promise((r) => setTimeout(r, 40));

    const req2NoPaid = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.plaintextKey}`,
        'content-type': 'application/json',
        'x-flash-allow-paid-fallback': 'false',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'r2' }],
        max_tokens: 5_000,
      }),
    });
    expect(req2NoPaid.status).toBe(429);

    // Also fire Req 3 WITH paid fallback concurrently -> sees 0 promo left, reserves from paid wallet (50c <= 60c)
    const req3Promise = app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'r3' }],
        max_tokens: 5_000,
      }),
    });
    await new Promise((r) => setTimeout(r, 40));
    releaseUpstream();

    const [res1, res3] = await Promise.all([req1Promise, req3Promise]);
    expect(res1.status).toBe(200);
    expect(res3.status).toBe(200);
    db.flushGroupCommit({ rethrow: true });

    // Promo deducted AT MOST 500,000 micro-CNY (never overspent), wallet deducted 500,000 (balance remains positive +10c)
    const finalGrant = promoRepo.getById(grant.id)!;
    expect(finalGrant.usedMicroCny).toBe(500_000);
    expect(finalGrant.remainingMicroCny).toBe(0);
    expect(runtime.getScopedPromoPendingMicro(grant.id)).toBe(0);

    const finalMember = repo.getMemberById(member.id)!;
    expect(finalMember.usedCostCny).toBeCloseTo(0.5, 6);
    expect((finalMember.totalCostLimitCny ?? 0) - finalMember.usedCostCny).toBeCloseTo(0.1, 6);

    const recon = runLedgerReconciliationCheck({ db });
    expect(recon.allOk).toBe(true);
  });

  it('Scenario 3: Lite user accessing high-tier model with insufficient scoped promo and no paid auth is blocked pre-upstream without touching Lite plan', async () => {
    const { db, repo, identity, app } = createEnv();
    const now = Date.now();
    let upstreamCalls = 0;
    const url = await startMockServer((_req, res) => {
      upstreamCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'should-not-run' } }] }));
    });

    repo.createChannel({
      name: 'Pro-Ultra-Node',
      baseUrl: url,
      tier: 1,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'pro-ultra-model',
      modelPatterns: ['pro-ultra-model'],
      channelGroup: 'ultra_fast_pool',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
      allowPaygAccess: true,
      allowedPlanCodes: ['plan_coding_pro'],
    });

    const member = repo.createMember({ name: 'LiteUser', totalCostLimitCny: 50 });
    const user = await identity.createUser({
      username: 'lite_user_m4',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = repo.createApiKey({ name: 'Lite-Key', memberId: member.id, ownerUserId: user.id });

    const liteSub = activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: member.id,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_lite_m4',
      autoFallbackWallet: true,
      now,
    });

    // Small 10-credit trial promo (100,000 micro-CNY), while request asks max_tokens=5000 (50 credits > 10 credits)
    const promoRepo = new ScopedPromoRepository(db);
    const grant = promoRepo.createGrant({
      userId: user.id,
      walletMemberId: member.id,
      label: 'Small 10c Ultra Trial',
      totalMicroCny: 100_000,
      allowedModels: ['pro-ultra-model'],
      allowedChannelGroups: ['ultra_fast_pool'],
      bypassPlanGate: true,
      now,
    });

    const resp = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'pro-ultra-model',
        messages: [{ role: 'user', content: 'expensive call' }],
        max_tokens: 5_000,
      }),
    });

    expect(resp.status).toBe(403);
    expect(upstreamCalls).toBe(0);
    db.flushGroupCommit({ rethrow: true });

    // Lite plan, promo, and wallet are ALL completely untouched
    const liteUsage = getSubscriptionBucketTracker(db).getWindowUsage(
      liteSub.subscription.id,
      liteSub.subscription.startedAt,
      Date.now(),
      30 * 86_400_000,
    );
    expect(liteUsage.monthlySpentMicroCny).toBe(0);
    expect(promoRepo.getById(grant.id)!.usedMicroCny).toBe(0);
    expect(repo.getMemberById(member.id)!.usedCostCny).toBe(0);
  });

  it('Scenario 4: GPU active-user slots reserve atomically, release failed attempt without evicting same-user sessions, and cover audio & SSE no-retry-after-output', async () => {
    const { db, repo, identity, runtime, app } = createEnv();
    const attempts: string[] = [];

    const primaryUrl = await startMockServer((_req, res) => {
      attempts.push('primary');
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Primary 502' } }));
    });
    const backupUrl = await startMockServer((req, res) => {
      attempts.push(`backup:${req.url}`);
      if (req.url?.includes('/audio/speech')) {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from('ID3-fake-mp3-audio-payload-bytes-1234567890'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-gpu-ok',
          object: 'chat.completion',
          model: 'gpu-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'backup ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1_000, completion_tokens: 1_000, total_tokens: 2_000 },
        }),
      );
    });

    const gpuPrimary = repo.createChannel({
      name: 'GPU-Primary',
      baseUrl: primaryUrl,
      tier: 1,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat', 'openai-audio-speech'],
      upstreamModel: 'gpu-model',
      modelPatterns: ['gpu-model'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      maxActiveUsers: 4,
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
    });
    const gpuBackup = repo.createChannel({
      name: 'GPU-Backup',
      baseUrl: backupUrl,
      tier: 2,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat', 'openai-audio-speech'],
      upstreamModel: 'gpu-model',
      modelPatterns: ['gpu-model'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      maxActiveUsers: 4,
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
    });

    const member = repo.createMember({ name: 'GpuUser', totalCostLimitCny: 100 });
    const user = await identity.createUser({
      username: 'gpu_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = repo.createApiKey({ name: 'Gpu-Key', memberId: member.id, ownerUserId: user.id });

    // 4a. Primary 502 -> Backup 200: slots must be [0, 1] and settled ONCE on backup
    const chatResp = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key.plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpu-model', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(chatResp.status).toBe(200);
    expect(runtime.activeUserSlots.getSnapshot(gpuPrimary.id, 4).activeUsers).toBe(0);
    expect(runtime.activeUserSlots.getSnapshot(gpuBackup.id, 4).activeUsers).toBe(1);
    db.flushGroupCommit({ rethrow: true });
    const logs = repo.queryRequestLogs({ limit: 10 });
    expect(logs.total).toBe(1);
    expect(logs.items[0]!.servedChannelId).toBe(gpuBackup.id);

    // 4b. Same-user session preservation: if user already has a confirmed session on gpuPrimary,
    // a subsequent failed attempt on gpuPrimary MUST NOT delete that confirmed session!
    runtime.activeUserSlots.touchUserSlot({
      channelId: gpuPrimary.id,
      userKey: user.id,
      maxActiveUsers: 4,
      idleSec: 600,
    });
    expect(runtime.activeUserSlots.getSnapshot(gpuPrimary.id, 4).activeUsers).toBe(1);
    const audioResp = await app.request('/v1/audio/speech', {
      method: 'POST',
      headers: { authorization: `Bearer ${key.plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpu-model', input: 'hello audio' }),
    });
    expect(audioResp.status).toBe(200);
    // Existing confirmed session on gpuPrimary stayed intact (not falsely deleted on failed audio attempt)!
    expect(runtime.activeUserSlots.getSnapshot(gpuPrimary.id, 4).activeUsers).toBe(1);
    expect(runtime.activeUserSlots.getSnapshot(gpuBackup.id, 4).activeUsers).toBe(1);

    // 4c. Streaming mid-stream disconnect: once output has started flowing to client,
    // DO NOT retry or fail over to another channel!
    let ssePrimaryCalls = 0;
    let sseBackupCalls = 0;
    const ssePrimaryUrl = await startMockServer((_req, res) => {
      ssePrimaryCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"id":"1","choices":[{"delta":{"content":"partial"}}]}\n\n');
      setTimeout(() => res.destroy(new Error('mid-stream reset')), 20);
    });
    const sseBackupUrl = await startMockServer((_req, res) => {
      sseBackupCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
    repo.createChannel({
      name: 'SSE-Primary',
      baseUrl: ssePrimaryUrl,
      tier: 1,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'sse-model',
      modelPatterns: ['sse-model'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
    });
    repo.createChannel({
      name: 'SSE-Backup',
      baseUrl: sseBackupUrl,
      tier: 2,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'sse-model',
      modelPatterns: ['sse-model'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      enabled: true,
      visibility: 'public',
      allowPrivateTarget: true,
    });
    const sseResp = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key.plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'sse-model', stream: true, messages: [{ role: 'user', content: 'stream' }] }),
    });
    expect(sseResp.status).toBe(200);
    try {
      await sseResp.text();
    } catch {
      // expected interrupted stream
    }
    expect(ssePrimaryCalls).toBe(1);
    expect(sseBackupCalls).toBe(0);
  });

  it('Scenario 5: failover price protection (first=100, cap=30% -> 125 allowed, 140 blocked with no multi-hop creep; strictest site/user/key policy; late-bill over-auth isolation & replay idempotency)', async () => {
    const { db, repo, identity, runtime, app } = createEnv();
    const hitChannels: string[] = [];

    const makeMock = (name: string, status: number) =>
      startMockServer((_req, res) => {
        hitChannels.push(name);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        if (status !== 200) {
          res.end(JSON.stringify({ error: { message: `${name} failed` } }));
          return;
        }
        res.end(
          JSON.stringify({
            id: `chatcmpl-${name}`,
            object: 'chat.completion',
            model: 'priced-model',
            choices: [{ index: 0, message: { role: 'assistant', content: name }, finish_reason: 'stop' }],
            // 1,000,000 output tokens? Keep simple: 100k output tokens -> ¥1.00 = 100 credits on base price ¥10/1M
            usage: { prompt_tokens: 0, completion_tokens: 100_000, total_tokens: 100_000 },
          }),
        );
      });

    const u100 = await makeMock('ch100', 502);
    const u125Ok = await makeMock('ch125', 200);
    const u140 = await makeMock('ch140', 200);

    // Base model pricing: 100,000 output tokens at ¥10/1M = ¥1.00 = 100 credits
    db.updateSystemSettings({
      modelPricing: [
        { pattern: '*', label: 'Base 10/M', inputPerM: 0, cacheReadPerM: 0, outputPerM: 10, offPeakDiscount: false },
      ],
    });

    const createPricedChannel = (name: string, baseUrl: string, tier: number, outputPerM: number) => {
      const ch = repo.createChannel({
        name,
        baseUrl,
        tier,
        providerPreset: 'vllm',
        apiKey: 'local',
        protocols: ['openai-chat'],
        upstreamModel: 'priced-model',
        modelPatterns: ['priced-model'],
        ownerMerchantId: PLATFORM_MERCHANT_ID,
        sourceType: 'official_payg',
        enabled: true,
        visibility: 'public',
      });
      saveChannelCostConfig(db, ch.id, {
        preferredSource: 'manual_base_multiplier',
        purchaseUnitName: 'CNY',
        purchaseFxCnyPerUnit: 1,
        saleMultiplier: 1,
        manualBasePrices: [
          { pattern: 'priced-model', inputPerM: 0, cacheReadPerM: 0, outputPerM, unit: 'CNY' },
        ],
      });
      return ch;
    };

    const ch100 = createPricedChannel('Ch-100', u100, 1, 10); // 100 credits for 100k output
    const ch125 = createPricedChannel('Ch-125', u125Ok, 2, 12.5); // 125 credits (+25% <= 30% OK)
    const ch140 = createPricedChannel('Ch-140', u140, 3, 14); // 140 credits (+40% > 30% BLOCKED)

    const member = repo.createMember({ name: 'FailoverUser', totalCostLimitCny: 100 });
    const user = await identity.createUser({
      username: 'fo_user',
      role: 'user',
      walletMemberId: member.id,
    });
    const key = repo.createApiKey({ name: 'FO-Key', memberId: member.id, ownerUserId: user.id });

    // Configure site=50%, member=40%, apiKey=30% -> strictest intersection MUST enforce 30%!
    setSiteFailoverPricePolicy(db, { mode: 'capped_pct', maxIncreasePct: 50 });
    setMemberFailoverPricePolicy(db, member.id, { mode: 'capped_pct', maxIncreasePct: 40 });
    setApiKeyFailoverPricePolicy(db, key.record.id, { mode: 'capped_pct', maxIncreasePct: 30 });

    // 5a. ch100 (502) -> ch125 (200) succeeds because +25% <= 30%, settled at actual served channel (125 credits = ¥1.25)!
    const r1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key.plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'priced-model',
        messages: [{ role: 'user', content: 'price cap ok' }],
        max_tokens: 100_000,
      }),
    });
    expect(r1.status).toBe(200);
    const req1Id = r1.headers.get('x-flash-studio-request-id')!;
    expect(hitChannels).toEqual(['ch100', 'ch125']);
    db.flushGroupCommit({ rethrow: true });
    const snap1 = getRequestBillingSnapshot(db, req1Id)!;
    expect(snap1.servedChannelId).toBe(ch125.id);
    expect(snap1.totalSettledMicroCny).toBe(1_250_000); // 125 credits

    // 5b. Disable ch125 & clear ch100 cooldown -> ch100 (502) -> ch140 MUST BE BLOCKED (+40% > 30%) BEFORE calling ch140!
    runtime.markSuccess(ch100.id);
    repo.updateChannel(ch125.id, { enabled: false });
    hitChannels.length = 0;
    const r2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key.plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'priced-model',
        messages: [{ role: 'user', content: 'price cap block' }],
        max_tokens: 100_000,
      }),
    });
    expect(r2.status).toBe(402);
    expect(hitChannels).toEqual(['ch100']); // ch140 was NEVER called!

    // 5c. Multi-hop no cumulative creep: re-enable ch125 as failing (502) -> ch100(502) -> ch125(502) -> ch140
    // Relative to ch125 (125), 140 is only +12%, BUT relative to FIRST quote (100), 140 is +40% > 30% -> MUST STILL BLOCK!
    runtime.markSuccess(ch100.id);
    const u125Fail = await makeMock('ch125-fail', 502);
    repo.updateChannel(ch125.id, { enabled: true, baseUrl: u125Fail });
    hitChannels.length = 0;
    const r3 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key.plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'priced-model',
        messages: [{ role: 'user', content: 'no multi-hop creep' }],
        max_tokens: 100_000,
      }),
    });
    expect(r3.status).toBe(402);
    expect(hitChannels).toEqual(['ch100', 'ch125-fail']); // ch140 blocked!

    // 5d. locked_channel mode via request header overrides capped_pct (strictest!) -> stops right after ch100
    runtime.markSuccess(ch100.id);
    runtime.markSuccess(ch125.id);
    hitChannels.length = 0;
    const r4 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.plaintextKey}`,
        'content-type': 'application/json',
        'x-flash-failover-policy': 'locked_channel',
      },
      body: JSON.stringify({
        model: 'priced-model',
        messages: [{ role: 'user', content: 'locked channel' }],
        max_tokens: 100_000,
      }),
    });
    expect(r4.status).toBe(402);
    expect(hitChannels).toEqual(['ch100']);

    // 5e. Replay idempotency: re-inserting same requestId MUST NOT double-charge wallet!
    const usedBeforeReplay = repo.getMemberById(member.id)!.usedCostCny;
    repo.insertRequestLog({
      id: req1Id,
      apiKeyId: key.record.id,
      channelId: ch125.id,
      servedChannelId: ch125.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'priced-model',
      upstreamModel: 'priced-model',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 10,
      durationMs: 20,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
      costCny: 1.25,
      errorSummary: '',
      attemptTrace: [],
    });
    db.flushGroupCommit({ rethrow: true });
    expect(repo.getMemberById(member.id)!.usedCostCny).toBeCloseTo(usedBeforeReplay, 6);

    // 5f. Late bill exceeding authorized cap isolates over-auth delta cleanly
    db.raw
      .prepare(
        'UPDATE request_billing_snapshots SET authorized_max_credits_micro = 1300000 WHERE request_id = ?',
      )
      .run(req1Id);
    saveChannelCostConfig(db, ch100.id, {
      preferredSource: 'async_generation_lookup',
      purchaseUnitName: 'CNY',
      purchaseFxCnyPerUnit: 1,
      saleMultiplier: 1,
    });
    recordAttemptShadowCost({
      db,
      requestId: req1Id,
      attemptNo: 99,
      channel: ch100,
      requestModel: 'priced-model',
      upstreamModel: 'priced-model',
      stream: false,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
      responseHeaders: { 'x-generation-id': 'gen-late-1' },
    });
    const lateRes = applyUpstreamBillResult(db, {
      requestId: req1Id,
      attemptNo: 99,
      upstreamRawCost: 1.6, // 160 credits > 130 authorized cap -> 30 credits over-auth delta!
      upstreamUnit: 'CNY',
    });
    expect(lateRes.applied).toBe(true);
    const afterLate = getRequestBillingSnapshot(db, req1Id)!;
    expect(afterLate.status).toBe('reconciled');
    expect(afterLate.overAuthDeltaCreditsMicro).toBe(300_000); // 30 credits isolated separately
    void ch140;
  });
});
