import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  estimateAllChannelsQuota,
  estimateChannelRemainingQuota,
  fingerprintSecretKey,
  recordRawQuotaObservation,
  setChannelQuotaPoolBinding,
} from '../server/core/quota-estimator/estimator.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { registerTestLoopbackOrigin } from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v019-m5-'));
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = loadConfig({
    dataDir,
    secret: 'flash-v019-m5-quota-estimator-secret-key',
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath, { singleMerchant: true });
  cleanups.push(() => db.close());
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  cleanups.push(() => runtime.close());
  const app = createApp({ config, db, repo, identity, runtime, startedAt: Date.now() });
  return { db, repo, identity, runtime, app };
}

function seedRequestLog(
  db: FlashDatabase,
  params: {
    id: string;
    createdAt: number;
    channelId: string;
    model: string;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens?: number;
    outputTokens: number;
  },
) {
  db.raw
    .prepare(
      `INSERT INTO request_logs (
        id, created_at, api_key_id, channel_id, served_channel_id,
        client_protocol, upstream_protocol, translated, request_model, upstream_model,
        stream, status_code, outcome, attempts, sticky_hit, ttft_ms, duration_ms,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
        request_units, platform_input_tokens, platform_output_tokens, usage_audit_status,
        cost_cny, merchant_id, underlying_merchant_id, merchant_earning_cny,
        platform_commission_cny, billing_hops_json, error_summary, attempt_trace_json
      ) VALUES (?, ?, NULL, ?, ?, 'openai-chat', 'openai-chat', 0, ?, ?, 0, 200, 'success', 1, 0, 10, 50, ?, ?, ?, ?, 1, ?, ?, 'verified_ok', 0, 'mch_platform', 'mch_platform', 0, 0, '[]', '', '[]')`,
    )
    .run(
      params.id,
      params.createdAt,
      params.channelId,
      params.channelId,
      params.model,
      params.model,
      params.inputTokens,
      params.cacheReadTokens,
      params.cacheWriteTokens ?? 0,
      params.outputTokens,
      params.inputTokens,
      params.outputTokens,
    );
}

describe('v0.19 M5: natural-sampling channel remaining quota estimator & operator panel API', () => {
  it('replays the exact requirements arithmetic example (week 80% / month 40% -> 16M tokens, 1,600 reqs, 75% cache hit; month 10% -> 5M tokens)', () => {
    const { db, repo } = createEnv();
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 10 * 60_000;

    const ch = repo.createChannel({
      name: 'Sub-Example',
      baseUrl: 'https://relay.example.com/v1',
      tier: 1,
      providerPreset: 'opencode-go',
      apiKey: 'sk-test-key-1',
      protocols: ['openai-chat'],
      upstreamModel: 'claude-sonnet-4',
      modelPatterns: ['claude-sonnet-4'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'subscription_relay',
      enabled: true,
    });

    // Anchor observations at t0: weekly used 15% (rem 85%), monthly used 58% (rem 42%)
    recordRawQuotaObservation(db, {
      observedAt: t0,
      channelId: ch.id,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 15,
      resetsAt: t0 + 5 * 86_400_000,
    });
    recordRawQuotaObservation(db, {
      observedAt: t0,
      channelId: ch.id,
      source: 'opencode-go',
      windowType: 'monthly',
      rawUsedPct: 58,
      resetsAt: t0 + 20 * 86_400_000,
    });

    // 100 requests totaling 1,000,000 tokens: 800,000 input (600,000 cache read + 200,000 other input) + 200,000 output
    for (let i = 0; i < 100; i += 1) {
      seedRequestLog(db, {
        id: `req_ex_${i}`,
        createdAt: t0 + (i + 1) * 5_000,
        channelId: ch.id,
        model: 'claude-sonnet-4',
        inputTokens: 8_000,
        cacheReadTokens: 6_000,
        outputTokens: 2_000,
      });
    }

    // Second observations at t1: weekly used 20% (delta -5%, rem 80%), monthly used 60% (delta -2%, rem 40%)
    recordRawQuotaObservation(db, {
      observedAt: t1,
      channelId: ch.id,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 20,
      resetsAt: t0 + 5 * 86_400_000,
    });
    recordRawQuotaObservation(db, {
      observedAt: t1,
      channelId: ch.id,
      source: 'opencode-go',
      windowType: 'monthly',
      rawUsedPct: 60,
      resetsAt: t0 + 20 * 86_400_000,
    });

    const est1 = estimateChannelRemainingQuota(db, ch.id, { now: t1 + 30_000 });
    expect(est1.state).toBe('estimated');
    expect(est1.limitingWindow).toBe('weekly');
    expect(est1.combined.estimatedRemainingTokens).toBe(16_000_000);
    expect(est1.combined.estimatedRemainingRequests).toBe(1_600);
    expect(est1.combined.projectedBreakdown).toMatchObject({
      totalTokens: 16_000_000,
      normalizedInputTokens: 12_800_000,
      cacheReadTokens: 9_600_000,
      otherInputTokens: 3_200_000,
      outputTokens: 3_200_000,
      cacheHitRate: 0.75,
    });
    // Insufficient history (<3 batches) MUST NOT display fake backtest/empirical range!
    expect(est1.combined.backtestErrorPct).toBeNull();
    expect(est1.combined.empiricalRangeTokens).toBeNull();

    // Now adjust monthly remaining to 10% (used 90%) -> monthly becomes limiting at 5,000,000 tokens (500 reqs)!
    const t2 = t1 + 10_000;
    db.raw
      .prepare(
        `UPDATE channel_quota_observations
         SET raw_used_pct = 90, raw_remaining_pct = 10
         WHERE channel_id = ? AND window_type = 'monthly' AND observed_at = ?`,
      )
      .run(ch.id, t1);
    // Keep same rate by setting t0 monthly used = 88% (delta still 2%, remaining now 10%)
    db.raw
      .prepare(
        `UPDATE channel_quota_observations
         SET raw_used_pct = 88, raw_remaining_pct = 12
         WHERE channel_id = ? AND window_type = 'monthly' AND observed_at = ?`,
      )
      .run(ch.id, t0);

    const est2 = estimateChannelRemainingQuota(db, ch.id, { now: t2 });
    expect(est2.limitingWindow).toBe('monthly');
    expect(est2.combined.estimatedRemainingTokens).toBe(5_000_000);
    expect(est2.combined.estimatedRemainingRequests).toBe(500);
  });

  it('handles shared multi-key deduplication, integer tick accumulation, single-request boundary caution, mixed models, exhaustion, resets, refills, and staleness', () => {
    const { db, repo } = createEnv();
    const t0 = 1_700_010_000_000;

    // 1. Shared account with 2 keys bound to same pool -> simultaneous observations deduplicated!
    const chA = repo.createChannel({
      name: 'Shared-A',
      baseUrl: 'https://relay.example.com/v1',
      tier: 1,
      providerPreset: 'opencode-go',
      apiKey: 'sk-shared-key-1',
      protocols: ['openai-chat'],
      upstreamModel: 'model-a',
      modelPatterns: ['model-a', 'model-b'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'subscription_relay',
      enabled: true,
    });
    setChannelQuotaPoolBinding(db, {
      channelId: chA.id,
      sharedPoolId: 'shared_team_pool_1',
      keySharingMode: 'shared_account',
      now: t0,
    });

    const fp1 = fingerprintSecretKey('sk-shared-key-1');
    const fp2 = fingerprintSecretKey('sk-shared-key-2');
    // Both keys report identical 10% at t0
    recordRawQuotaObservation(db, {
      observedAt: t0,
      channelId: chA.id,
      keyFingerprint: fp1,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 10,
      precisionDecimals: 0,
      resetsAt: t0 + 7 * 86_400_000,
    });
    recordRawQuotaObservation(db, {
      observedAt: t0 + 1_000,
      channelId: chA.id,
      keyFingerprint: fp2,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 10,
      precisionDecimals: 0,
      resetsAt: t0 + 7 * 86_400_000,
    });

    // Integer tick stay-flat at t0+2m (still 10% after 2 requests of 100k each -> accumulated!)
    seedRequestLog(db, {
      id: 'req_tick_1',
      createdAt: t0 + 60_000,
      channelId: chA.id,
      model: 'model-a',
      inputTokens: 80_000,
      cacheReadTokens: 0,
      outputTokens: 20_000,
    });
    recordRawQuotaObservation(db, {
      observedAt: t0 + 120_000,
      channelId: chA.id,
      keyFingerprint: fp1,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 10, // unmoved integer tick!
      precisionDecimals: 0,
      resetsAt: t0 + 7 * 86_400_000,
    });

    // More requests push integer tick from 10% -> 12% (+2%) at t0+4m (both keys report 12% simultaneously)
    seedRequestLog(db, {
      id: 'req_tick_2',
      createdAt: t0 + 180_000,
      channelId: chA.id,
      model: 'model-a',
      inputTokens: 240_000,
      cacheReadTokens: 0,
      outputTokens: 60_000,
    });
    recordRawQuotaObservation(db, {
      observedAt: t0 + 240_000,
      channelId: chA.id,
      keyFingerprint: fp1,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 12,
      precisionDecimals: 0,
      resetsAt: t0 + 7 * 86_400_000,
    });
    recordRawQuotaObservation(db, {
      observedAt: t0 + 241_000,
      channelId: chA.id,
      keyFingerprint: fp2,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 12,
      precisionDecimals: 0,
      resetsAt: t0 + 7 * 86_400_000,
    });

    // Mixed models interval (model-a + model-b together) pushes 12% -> 14% (+2%)
    seedRequestLog(db, {
      id: 'req_mix_1',
      createdAt: t0 + 300_000,
      channelId: chA.id,
      model: 'model-a',
      inputTokens: 150_000,
      cacheReadTokens: 0,
      outputTokens: 50_000,
    });
    seedRequestLog(db, {
      id: 'req_mix_2',
      createdAt: t0 + 310_000,
      channelId: chA.id,
      model: 'model-b',
      inputTokens: 150_000,
      cacheReadTokens: 0,
      outputTokens: 50_000,
    });
    recordRawQuotaObservation(db, {
      observedAt: t0 + 360_000,
      channelId: chA.id,
      keyFingerprint: fp1,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 14,
      precisionDecimals: 0,
      resetsAt: t0 + 7 * 86_400_000,
    });

    // Unexplained refill (14% -> 11% without reset) MUST be excluded!
    recordRawQuotaObservation(db, {
      observedAt: t0 + 420_000,
      channelId: chA.id,
      keyFingerprint: fp1,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 11,
      precisionDecimals: 0,
      resetsAt: t0 + 7 * 86_400_000,
    });

    // Period reset (resetsAt shifts by +7 days) MUST be excluded & segmented!
    recordRawQuotaObservation(db, {
      observedAt: t0 + 480_000,
      channelId: chA.id,
      keyFingerprint: fp1,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 0,
      precisionDecimals: 0,
      resetsAt: t0 + 14 * 86_400_000,
    });

    // Sync failure MUST be recorded as excluded!
    recordRawQuotaObservation(db, {
      observedAt: t0 + 540_000,
      channelId: chA.id,
      keyFingerprint: fp1,
      source: 'opencode-go',
      windowType: 'weekly',
      syncOk: false,
      errorSummary: 'HTTP 503',
    });

    const rep = estimateChannelRemainingQuota(db, chA.id, { now: t0 + 600_000 });
    // Batch 1 (pure model-a): 100k + 300k = 400k over +2% (200k/pct)
    // Batch 2 (mixed model-a + model-b): 400k over +2% (200k/pct)
    // Combined total = 800k over 4% = 200k/pct, remaining = 100% -> 20M tokens
    expect(rep.combined.sampleBatches).toBe(2);
    expect(rep.combined.estimatedRemainingTokens).toBe(20_000_000);
    // model-b NEVER gets its own single-model scenario because it ONLY appeared in the mixed interval!
    expect(rep.modelScenarios.map((s) => s.model)).toEqual(['model-a']);
    // Excluded intervals capture refill, reset, and sync failure
    const excludedReasons = rep.evidence.excludedIntervals.map((e) => e.reason);
    expect(excludedReasons).toContain('unexplained_refill');
    expect(excludedReasons).toContain('period_reset');
    expect(excludedReasons).toContain('sync_failed');

    // Stale check: 2 hours after last ok observation -> state becomes 'stale'
    const staleRep = estimateChannelRemainingQuota(db, chA.id, {
      now: t0 + 480_000 + 2 * 3_600_000,
    });
    expect(staleRep.state).toBe('stale');

    // Exhausted window check: used = 100% (remaining = 0%) -> strictly 0 tokens & 0 requests
    const chZero = repo.createChannel({
      name: 'Zero-Node',
      baseUrl: 'https://relay.example.com/v1',
      tier: 1,
      providerPreset: 'opencode-go',
      apiKey: 'sk-zero',
      protocols: ['openai-chat'],
      upstreamModel: 'model-a',
      modelPatterns: ['model-a'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'subscription_relay',
      enabled: true,
    });
    recordRawQuotaObservation(db, {
      observedAt: t0,
      channelId: chZero.id,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 100,
    });
    const zeroRep = estimateChannelRemainingQuota(db, chZero.id, { now: t0 + 1_000 });
    expect(zeroRep.combined.estimatedRemainingTokens).toBe(0);
    expect(zeroRep.combined.estimatedRemainingRequests).toBe(0);

    // Single-request integer boundary caution: 1 req causing 0% -> 1% stays insufficient_samples!
    const chInt = repo.createChannel({
      name: 'Int-Boundary',
      baseUrl: 'https://relay.example.com/v1',
      tier: 1,
      providerPreset: 'opencode-go',
      apiKey: 'sk-int',
      protocols: ['openai-chat'],
      upstreamModel: 'model-a',
      modelPatterns: ['model-a'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'subscription_relay',
      enabled: true,
    });
    recordRawQuotaObservation(db, {
      observedAt: t0,
      channelId: chInt.id,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 10,
      precisionDecimals: 0,
    });
    seedRequestLog(db, {
      id: 'req_single_int',
      createdAt: t0 + 5_000,
      channelId: chInt.id,
      model: 'model-a',
      inputTokens: 1_000,
      cacheReadTokens: 0,
      outputTokens: 500,
    });
    recordRawQuotaObservation(db, {
      observedAt: t0 + 10_000,
      channelId: chInt.id,
      source: 'opencode-go',
      windowType: 'weekly',
      rawUsedPct: 11,
      precisionDecimals: 0,
    });
    const intRep = estimateChannelRemainingQuota(db, chInt.id, { now: t0 + 15_000 });
    expect(intRep.state).toBe('insufficient_samples');
    expect(intRep.combined.estimatedRemainingTokens).toBeNull();
  });

  it('viewing/refreshing operator panel endpoints triggers ZERO inference requests and rejects normal users with 403', async () => {
    const { db, repo, identity, app } = createEnv();
    let inferenceHits = 0;
    const server = http.createServer((req, res) => {
      inferenceHits += 1;
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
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
    if (!addr || typeof addr === 'string') throw new Error('No port');
    const url = `http://127.0.0.1:${addr.port}`;
    cleanups.push(registerTestLoopbackOrigin(url));

    const ch = repo.createChannel({
      name: 'Zero-Inference-Check',
      baseUrl: url,
      tier: 1,
      providerPreset: 'vllm',
      apiKey: 'local',
      protocols: ['openai-chat'],
      upstreamModel: 'qwen-test',
      modelPatterns: ['qwen-test'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      sourceType: 'self_hosted',
      allowPrivateTarget: true,
      enabled: true,
    });

    // Enable password auth & test operator vs normal user via real `flash_studio_session` cookie
    const admin = identity.getUserByUsername('admin')!;
    await identity.setUserPassword(admin.id, 'AdminPass123!');
    const opSession = identity.createSession({ userId: admin.id });
    // Normal user session
    const member = repo.createMember({ name: 'NormalM5', totalCostLimitCny: 10 });
    const normalUser = await identity.createUser({
      username: 'normal_m5',
      password: 'UserPass123!',
      role: 'user',
      walletMemberId: member.id,
    });
    const userSession = identity.createSession({ userId: normalUser.id });

    // Normal user MUST be denied (403)
    const deniedList = await app.request('/api/channels/quota-estimates', {
      headers: { cookie: `flash_studio_session=${userSession.rawToken}` },
    });
    expect(deniedList.status).toBe(403);

    // Operator reads list (sorted) + detail multiple times -> ZERO inference requests!
    const okList = await app.request('/api/channels/quota-estimates?sort=remaining_asc', {
      headers: { cookie: `flash_studio_session=${opSession.rawToken}` },
    });
    expect(okList.status).toBe(200);
    const listJson = (await okList.json()) as {
      items: Array<{ channelId: string }>;
      usedForBillingOrFailover: boolean;
    };
    expect(listJson.usedForBillingOrFailover).toBe(false);
    expect(listJson.items.some((i) => i.channelId === ch.id)).toBe(true);

    const okDetail = await app.request(`/api/channels/${ch.id}/quota-estimate`, {
      headers: { cookie: `flash_studio_session=${opSession.rawToken}` },
    });
    expect(okDetail.status).toBe(200);
    expect(inferenceHits).toBe(0);

    // Sorting check via pure helper
    const sorted = estimateAllChannelsQuota(db, { sort: 'soonest_exhaust' });
    expect(sorted.length).toBeGreaterThanOrEqual(1);
    expect(inferenceHits).toBe(0);
  });
});
