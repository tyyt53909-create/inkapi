import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  PLAN_BUCKET_MS,
  PLAN_WINDOW_5H_MS,
  alignBucketStartMs,
  getSubscriptionBucketTracker,
} from '../server/core/subscriptions/bucket-tracker.js';
import {
  SUBSCRIPTION_POOL_ACCOUNT_ID,
  computeDualTrackSettlement,
  evaluateDualTrackAdmission,
} from '../server/core/subscriptions/dual-track-billing.js';
import {
  DEFAULT_CODING_MONTHLY_PLANS,
  calculateTopupBonus,
  getOffPeakWindowStatus,
} from '../server/core/subscriptions/plans-catalog.js';
import { DAY_MS } from '../server/core/time.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { hashPassword } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import {
  FlashRepository,
  getWalletSpendableMicro,
  toMicroCnyInt,
} from '../server/db/repositories.js';
import { FlashDatabase, LATEST_SCHEMA_VERSION } from '../server/db/sqlite.js';
import { P2A_PLANS_MIGRATION_ID } from '../server/db/sqlite/migrations-p2a-plans.js';
import {
  activateUserSubscriptionFromOrder,
  getSubscriptionRepository,
} from '../server/db/subscription-repo.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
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

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getGlobalLedgerMicroSum(db: FlashDatabase): number {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { sum_micro: number };
  return Object.is(row.sum_micro, -0) ? 0 : Math.round(row.sum_micro);
}

function getAccountLedgerMicroSum(
  db: FlashDatabase,
  accountType: string,
  accountId: string,
): number {
  const row = db.raw
    .prepare(
      `SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro
       FROM ledger_entries
       WHERE account_type = ? AND account_id = ?`,
    )
    .get(accountType, accountId) as { sum_micro: number };
  return Object.is(row.sum_micro, -0) ? 0 : Math.round(row.sum_micro);
}

async function startMockOpenAiUpstream(usage: {
  prompt_tokens: number;
  completion_tokens: number;
}): Promise<string> {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl_p2a_l2',
        object: 'chat.completion',
        model: 'test-model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: usage.prompt_tokens,
          completion_tokens: usage.completion_tokens,
          total_tokens: usage.prompt_tokens + usage.completion_tokens,
        },
      }),
    );
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return baseUrl;
}

describe('Phase 2A Line 2: Dual-Track Billing, 5m-Bucketed Monthly Plans & InFlightLeaseStore Governance', () => {
  it('1. migration 0014 is idempotent on cold start and upgrades legacy v12 DB cleanly', () => {
    const dir = mkTempDir('flash-p2a-mig-');
    const dbPath = path.join(dir, 'cold.sqlite');

    // Cold start
    const db1 = new FlashDatabase(dbPath);
    openDbs.push(db1);
    expect(db1.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    const applied1 = db1.listAppliedMigrations();
    expect(applied1.map((m) => m.id)).toContain(P2A_PLANS_MIGRATION_ID);

    const subRepo1 = getSubscriptionRepository(db1);
    const plans1 = subRepo1.listPlans({ includeDisabled: true });
    expect(plans1.map((p) => p.code)).toEqual([
      'plan_coding_lite',
      'plan_coding_pro',
      'plan_coding_max',
    ]);
    expect(plans1[0]!.priceMicroCny).toBe(59_000_000);
    expect(plans1[0]!.window5hMicroCny).toBe(3_000_000);
    expect(plans1[0]!.dailyLimitMicroCny).toBe(6_000_000);
    expect(plans1[0]!.monthlyLimitMicroCny).toBe(90_000_000);
    expect(plans1[1]!.priceMicroCny).toBe(149_000_000);
    expect(plans1[2]!.priceMicroCny).toBe(299_000_000);
    db1.close();
    openDbs.pop();

    // Idempotent reopen
    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    expect(db2.listAppliedMigrations()).toEqual(applied1);
    db2.close();
    openDbs.pop();

    // Legacy v12 DB without 0014 tables or migration record
    const legacyRaw = new DatabaseSync(dbPath);
    legacyRaw.exec(`
      DROP TABLE IF EXISTS subscription_usage_buckets;
      DROP TABLE IF EXISTS user_subscriptions;
      DROP TABLE IF EXISTS subscription_plans;
      DELETE FROM schema_migrations WHERE id = '${P2A_PLANS_MIGRATION_ID}';
      PRAGMA user_version = 12;
    `);
    legacyRaw.close();

    const upgraded = new FlashDatabase(dbPath);
    openDbs.push(upgraded);
    expect(upgraded.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain(
      P2A_PLANS_MIGRATION_ID,
    );
    expect(getSubscriptionRepository(upgraded).listPlans()).toHaveLength(
      DEFAULT_CODING_MONTHLY_PLANS.length,
    );
  });

  it('2. computes exact integer micro-CNY tiered top-up bonus and Beijing 00:30–08:30 off-peak window status', () => {
    // Newcomer ¥9.9 -> 990 credits, 0 bonus
    const t99 = calculateTopupBonus(9_900_000);
    expect(t99.baseCredits).toBe(990);
    expect(t99.bonusMicroCny).toBe(0);
    expect(t99.totalCredits).toBe(990);
    expect(t99.matchedTierId).toBe('topup_newcomer_9_9');

    // ¥500 tier -> 50,000 base + 5% (2,500 bonus) = 52,500 credits; referral base excludes bonus!
    const t500 = calculateTopupBonus(500_000_000);
    expect(t500.baseCredits).toBe(50_000);
    expect(t500.bonusRate).toBe(0.05);
    expect(t500.bonusMicroCny).toBe(25_000_000);
    expect(t500.bonusCredits).toBe(2_500);
    expect(t500.totalMicroCny).toBe(525_000_000);
    expect(t500.totalCredits).toBe(52_500);
    expect(t500.referralBaseMicroCny).toBe(500_000_000);
    expect(t500.referralBaseCredits).toBe(50_000);

    // Custom >= ¥500 amount (¥1,000) also qualifies for 5% bonus in exact integer micro-CNY
    const t1000 = calculateTopupBonus(1_000_000_000);
    expect(t1000.bonusMicroCny).toBe(50_000_000);
    expect(t1000.totalCredits).toBe(105_000);
    expect(t1000.referralBaseCredits).toBe(100_000);

    // Beijing time checks (2026-12-09 in UTC+8)
    const bj0029 = Date.parse('2026-12-08T16:29:00.000Z'); // 00:29 CST
    const s0029 = getOffPeakWindowStatus(bj0029);
    expect(s0029.isOffPeak).toBe(false);
    expect(s0029.discountMultiplier).toBe(1);
    expect(s0029.remainingOffPeakMinutes).toBe(0);
    expect(s0029.minutesUntilNextOffPeak).toBe(1);
    expect(s0029.nextOffPeakStartMs).toBe(Date.parse('2026-12-08T16:30:00.000Z'));

    const bj0030 = Date.parse('2026-12-08T16:30:00.000Z'); // 00:30 CST
    const s0030 = getOffPeakWindowStatus(bj0030);
    expect(s0030.isOffPeak).toBe(true);
    expect(s0030.discountMultiplier).toBe(0.5);
    expect(s0030.remainingOffPeakMinutes).toBe(480);
    expect(s0030.minutesUntilNextOffPeak).toBe(0);
    expect(s0030.currentOffPeakEndMs).toBe(Date.parse('2026-12-09T00:30:00.000Z'));

    const bj0830 = Date.parse('2026-12-09T00:30:00.000Z'); // 08:30 CST (exact end -> peak)
    const s0830 = getOffPeakWindowStatus(bj0830);
    expect(s0830.isOffPeak).toBe(false);
    expect(s0830.discountMultiplier).toBe(1);
    expect(s0830.minutesUntilNextOffPeak).toBe(16 * 60);
  });

  it('3. 5m-bucketed 5h sliding window + daily + monthly caps roll accurately with 0 scan of request_logs', () => {
    const dir = mkTempDir('flash-p2a-buckets-');
    const db = new FlashDatabase(path.join(dir, 'buckets.sqlite'));
    openDbs.push(db);
    const tracker = getSubscriptionBucketTracker(db);

    // Anchor at 2026-12-09 10:00:00 Beijing time (02:00:00Z)
    const t0 = Date.parse('2026-12-09T02:00:00.000Z');
    const subId = 'sub_bucket_test';

    // Record usage in 3 separate 5m buckets within the same Beijing day
    tracker.recordUsage({
      subscriptionId: subId,
      spentMicroCny: 1_500_000, // ¥1.50 at 10:00 CST
      requestCount: 2,
      tokens: 10_000,
      now: t0,
    });
    tracker.recordUsage({
      subscriptionId: subId,
      spentMicroCny: 2_000_000, // ¥2.00 at 12:00 CST
      requestCount: 3,
      tokens: 20_000,
      now: t0 + 2 * 60 * 60_000,
    });
    tracker.recordUsage({
      subscriptionId: subId,
      spentMicroCny: 1_000_000, // ¥1.00 at 14:55 CST
      requestCount: 1,
      tokens: 5_000,
      now: t0 + 4 * 60 * 60_000 + 55 * 60_000,
    });

    // At t0 + 4h59m59s: all 3 buckets are still inside the 5h sliding window
    const beforeExpiry = tracker.getWindowUsage(
      subId,
      t0,
      t0 + PLAN_WINDOW_5H_MS - 1_000,
    );
    expect(beforeExpiry.window5hSpentMicroCny).toBe(4_500_000);
    expect(beforeExpiry.dailySpentMicroCny).toBe(4_500_000);
    expect(beforeExpiry.monthlySpentMicroCny).toBe(4_500_000);
    expect(beforeExpiry.nextWindow5hReleaseAtMs).toBe(
      alignBucketStartMs(t0) + PLAN_WINDOW_5H_MS,
    );

    // At t0 + 5h00m00s: first bucket (t0) rolls cleanly out of 5h window, stays in daily & monthly!
    const afterFirstExpiry = tracker.getWindowUsage(
      subId,
      t0,
      t0 + PLAN_WINDOW_5H_MS,
    );
    expect(afterFirstExpiry.window5hSpentMicroCny).toBe(3_000_000);
    expect(afterFirstExpiry.window5hRequests).toBe(4);
    expect(afterFirstExpiry.dailySpentMicroCny).toBe(4_500_000);
    expect(afterFirstExpiry.monthlySpentMicroCny).toBe(4_500_000);
    expect(afterFirstExpiry.nextWindow5hReleaseAtMs).toBe(
      alignBucketStartMs(t0 + 2 * 60 * 60_000) + PLAN_WINDOW_5H_MS,
    );

    // Next Beijing day (t0 + 20h = next day 06:00 CST): 5h & daily are 0, monthly remains 4_500_000!
    const nextDayUsage = tracker.getWindowUsage(subId, t0, t0 + 20 * 60 * 60_000);
    expect(nextDayUsage.window5hSpentMicroCny).toBe(0);
    expect(nextDayUsage.dailySpentMicroCny).toBe(0);
    expect(nextDayUsage.monthlySpentMicroCny).toBe(4_500_000);

    // Proof of ZERO scan of request_logs: wipe request_logs AND cold-clear memory cache!
    db.raw.exec('DELETE FROM request_logs');
    tracker.clearCache();
    const afterWipe = tracker.getWindowUsage(
      subId,
      t0,
      t0 + PLAN_WINDOW_5H_MS,
    );
    expect(afterWipe.window5hSpentMicroCny).toBe(3_000_000);
    expect(afterWipe.dailySpentMicroCny).toBe(4_500_000);
    expect(afterWipe.monthlySpentMicroCny).toBe(4_500_000);

    // Second read hits memory hot cache
    const statsBefore = tracker.getCacheStats();
    tracker.getWindowUsage(subId, t0, t0 + PLAN_WINDOW_5H_MS + PLAN_BUCKET_MS);
    expect(tracker.getCacheStats().hits).toBeGreaterThan(statsBefore.hits);
  });

  it('4. end-to-end dual-track billing: plan-only, seamless plan+wallet fallback split (0 micro-CNY ledger error), hard-stop, and both-exhausted', async () => {
    const dir = mkTempDir('flash-p2a-dualtrack-');
    const config = loadConfig({
      dataDir: dir,
      secret: 'p2a-l2-test-secret-0123456789abcdef',
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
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

    // Configure deterministic per-request pricing: exact ¥0.05 (50,000 micro-CNY) per request
    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*',
          label: 'Test Flat',
          inputPerM: 0,
          cacheReadPerM: 0,
          outputPerM: 0,
          perRequestCny: 0.05,
          offPeakDiscount: false,
        },
      ],
    });

    // Upstream returns 250 input + 250 output = 500 tokens -> exact ¥0.05 (50,000 micro-CNY)
    const upstreamUrl = await startMockOpenAiUpstream({
      prompt_tokens: 250,
      completion_tokens: 250,
    });

    repo.createChannel({
      name: 'DualTrack Test Channel',
      providerPreset: 'custom',
      baseUrl: `${upstreamUrl}/v1`,
      apiKey: 'upstream-key',
      upstreamModel: 'test-model',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
    });

    // Create user with ¥0.00 permanent wallet initially (hard enforced)
    const wallet = repo.createMember({
      name: 'DualTrack User Wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const user = await identity.createUser({
      username: 'dualtrack_dev',
      passwordHash: await hashPassword('Pass123456!'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const apiKey = repo.createApiKey({
      name: 'dualtrack-key',
      memberId: wallet.id,
      ownerUserId: user.id,
    });

    // Create a compact test plan with 5h limit = ¥0.07 (70,000 micro-CNY) to exercise exact split math
    const subRepo = getSubscriptionRepository(db);
    subRepo.upsertPlan({
      code: 'plan_test_compact',
      name: '测试紧凑月卡',
      priceMicroCny: 10_000_000,
      durationDays: 30,
      window5hMicroCny: 70_000, // ¥0.07
      dailyLimitMicroCny: 200_000,
      monthlyLimitMicroCny: 1_000_000,
      enabled: true,
      sortOrder: 99,
    });

    // Activate via Line 1 integration entrypoint + verify idempotent replay
    const act1 = activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: wallet.id,
      planCode: 'plan_test_compact',
      sourceOrderId: 'ord_p2a_001',
    });
    expect(act1.idempotentReplay).toBe(false);
    expect(act1.subscription.autoFallbackWallet).toBe(true);

    const actReplay = activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: wallet.id,
      planCode: 'plan_test_compact',
      sourceOrderId: 'ord_p2a_001',
    });
    expect(actReplay.idempotentReplay).toBe(true);
    expect(actReplay.subscription.id).toBe(act1.subscription.id);

    const callProxy = () =>
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey.plaintextKey}`,
        },
        body: JSON.stringify({
          model: 'test-model',
          max_tokens: 300,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });

    // --- Phase A: Wallet is ¥0, Plan has 70,000 micro-CNY -> Request 1 (cost 50,000 micro-CNY) covered 100% by Plan! ---
    const res1 = await callProxy();
    expect(res1.status).toBe(200);
    db.flushGroupCommit();

    const walletAfter1 = repo.getMemberById(wallet.id)!;
    expect(walletAfter1.usedCostCny).toBe(0); // Permanent wallet untouched!
    expect(getWalletSpendableMicro(walletAfter1)).toBe(0);
    expect(getGlobalLedgerMicroSum(db)).toBe(0); // Exact 0 micro-CNY zero-sum!
    expect(
      getAccountLedgerMicroSum(db, 'platform', SUBSCRIPTION_POOL_ACCOUNT_ID),
    ).toBe(-50_000);
    expect(getAccountLedgerMicroSum(db, 'wallet', wallet.id)).toBe(0);

    const usageAfter1 = subRepo.buckets.getWindowUsage(
      act1.subscription.id,
      act1.subscription.startedAt,
    );
    expect(usageAfter1.window5hSpentMicroCny).toBe(50_000); // 20,000 micro-CNY remaining in 5h window

    // --- Phase B: Plan only has 20,000 micro-CNY left, Wallet still ¥0 -> Request 2 (needs ~35k est) blocked with 429 ---
    const resBlockedBoth = await callProxy();
    expect(resBlockedBoth.status).toBe(429);
    const blockedJson = (await resBlockedBoth.json()) as {
      error?: { type?: string; message?: string };
    };
    expect(blockedJson.error?.type).toBe('dual_track_budget_exhausted');

    // --- Phase C: Top up permanent wallet with ¥5.00 (5,000,000 micro-CNY) -> Request 3 seamlessly splits! ---
    repo.adjustMemberUsage(wallet.id, {
      addTotalLimitCny: 5,
      note: 'test topup',
    });

    // First verify hard-stop toggle (`autoFallbackWallet = false`) blocks and NEVER touches wallet ¥5.00!
    subRepo.setAutoFallbackWallet(act1.subscription.id, user.id, false);
    const resHardStop = await callProxy();
    expect(resHardStop.status).toBe(429);
    const hardStopJson = (await resHardStop.json()) as {
      error?: { type?: string };
    };
    expect(hardStopJson.error?.type).toBe('subscription_quota_hard_stop');
    expect(getWalletSpendableMicro(repo.getMemberById(wallet.id)!)).toBe(
      5_000_000,
    );

    // Re-enable auto-fallback -> Request 3 succeeds seamlessly with atomic split: 20,000 plan + 30,000 wallet!
    subRepo.setAutoFallbackWallet(act1.subscription.id, user.id, true);
    const resSplit = await callProxy();
    expect(resSplit.status).toBe(200);
    db.flushGroupCommit();

    const usageAfterSplit = subRepo.buckets.getWindowUsage(
      act1.subscription.id,
      act1.subscription.startedAt,
    );
    expect(usageAfterSplit.window5hSpentMicroCny).toBe(70_000); // Exact 5h cap reached (50k + 20k)

    const walletAfterSplit = repo.getMemberById(wallet.id)!;
    expect(toMicroCnyInt(walletAfterSplit.usedCostCny)).toBe(30_000); // Exact ¥0.03 fallback charged!
    expect(getWalletSpendableMicro(walletAfterSplit)).toBe(4_970_000); // ¥4.97 remaining

    // Strict zero-sum double-entry ledger audit: 0 micro-CNY drift!
    expect(getGlobalLedgerMicroSum(db)).toBe(0);
    expect(
      getAccountLedgerMicroSum(db, 'platform', SUBSCRIPTION_POOL_ACCOUNT_ID),
    ).toBe(-70_000);
    expect(getAccountLedgerMicroSum(db, 'wallet', wallet.id)).toBe(
      5_000_000 - 30_000,
    );

    // Pure function unit check for settlement & admission invariants
    const pureSplit = computeDualTrackSettlement({
      totalCostMicroCny: 123_456,
      planRemainingMicroCny: 40_000,
      autoFallbackWallet: true,
    });
    expect(pureSplit.planDeductionMicroCny).toBe(40_000);
    expect(pureSplit.walletDeductionMicroCny).toBe(83_456);
    expect(
      pureSplit.planDeductionMicroCny + pureSplit.walletDeductionMicroCny,
    ).toBe(123_456);
    expect(pureSplit.track).toBe('plan_plus_wallet_fallback');

    const pureAdmission = evaluateDualTrackAdmission({
      requestModel: 'claude-sonnet-4',
      estimatedCostMicroCny: 50_000,
      minGuaranteedInputMicroCny: 10_000,
      walletSpendableMicroCny: 100_000,
      walletHardLimitEnforced: true,
      subscription: {
        subscriptionId: 'sub_1',
        planCode: 'plan_coding_pro',
        planName: 'Coding Pro 月卡',
        autoFallbackWallet: true,
        preferChannelGroup: 'economy_pool',
        fallbackChannelGroup: 'official_pool',
        allowedModels: [],
        window5hLimitMicroCny: 12_000_000,
        dailyLimitMicroCny: 25_000_000,
        monthlyLimitMicroCny: 320_000_000,
        used5hMicroCny: 11_980_000,
        usedDailyMicroCny: 11_980_000,
        usedMonthlyMicroCny: 11_980_000,
        pendingPlanMicroCny: 0,
        nextWindow5hReleaseAtMs: Date.now() + 60_000,
      },
    });
    expect(pureAdmission.allowed).toBe(true);
    expect(pureAdmission.track).toBe('plan_plus_wallet_fallback');
    expect(pureAdmission.planReserveMicroCny).toBe(20_000);
    expect(pureAdmission.walletReserveMicroCny).toBe(30_000);
  });

  it('5. InFlightLeaseStore coalesces 500 short-lived leases to 0 disk writes while preserving crash recovery for long & large leases', async () => {
    const dir = mkTempDir('flash-p2a-leases-');
    const dbPath = path.join(dir, 'leases.sqlite');
    const db1 = new FlashDatabase(dbPath);
    openDbs.push(db1);

    const runtime1 = new RuntimeState(db1, {
      flushIntervalMs: 80,
      immediatePersistThresholdMicro: 1_000_000, // ¥1.00
    });

    // 500 rapid short-lived acquire -> extend -> release cycles (< ¥1.00) inside flush window
    for (let i = 0; i < 500; i += 1) {
      const id = runtime1.reservePendingCost('key_fast', 'mem_fast', 0.02);
      expect(id).toBeTruthy();
      runtime1.extendPendingCost(id, 0.01);
      expect(runtime1.getMemberPendingMicro('mem_fast')).toBe(30_000);
      runtime1.releasePendingCost(id);
    }

    const statsAfterFast = runtime1.getLeaseWriteStats();
    expect(statsAfterFast.totalReserves).toBe(500);
    expect(statsAfterFast.totalExtends).toBe(500);
    expect(statsAfterFast.totalReleases).toBe(500);
    expect(statsAfterFast.coalescedShortLivedCount).toBe(500);
    expect(statsAfterFast.sqliteRowsUpserted).toBe(0);
    expect(statsAfterFast.sqliteRowsDeleted).toBe(0);
    expect(runtime1.getMemberPendingMicro('mem_fast')).toBe(0);

    const rowsInDbAfterFast = db1.raw
      .prepare('SELECT COUNT(*) AS cnt FROM inflight_reservations')
      .get() as { cnt: number };
    expect(rowsInDbAfterFast.cnt).toBe(0);

    // Now simulate 1 long-lived small lease (persisted after flush window / flush())
    // AND 1 large lease (>= ¥1.00, persisted immediately without waiting)
    const longId = runtime1.reservePendingCost('key_long', 'mem_long', 0.25);
    const largeId = runtime1.reservePendingCost('key_large', 'mem_large', 5.5);

    // Large lease is already persisted before flush()
    const statsBeforeFlush = runtime1.getLeaseWriteStats();
    expect(statsBeforeFlush.immediateLargePersists).toBe(1);

    // Wait past flushIntervalMs so longId is automatically batched to SQLite
    await new Promise<void>((resolve) => setTimeout(resolve, 130));
    const statsAfterWindow = runtime1.getLeaseWriteStats();
    expect(statsAfterWindow.sqliteRowsUpserted).toBe(2);
    expect(statsAfterWindow.persistedLeases).toBe(2);

    // Simulate crash & process restart: close DB without releasing longId or largeId
    db1.close();
    openDbs.pop();

    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    const runtime2 = new RuntimeState(db2);
    expect(runtime2.getMemberPendingCost('mem_long')).toBe(0.25);
    expect(runtime2.getKeyPendingCost('key_long')).toBe(0.25);
    expect(runtime2.getMemberPendingCost('mem_large')).toBe(5.5);
    expect(runtime2.getKeyPendingCost('key_large')).toBe(5.5);

    // Release both on restarted instance and flush cleanly
    runtime2.releasePendingCost(longId);
    runtime2.releasePendingCost(largeId);
    runtime2.flushPendingLeases();
    expect(runtime2.getMemberPendingCost('mem_long')).toBe(0);
    expect(runtime2.getMemberPendingCost('mem_large')).toBe(0);

    const remainingRows = db2.raw
      .prepare('SELECT COUNT(*) AS cnt FROM inflight_reservations')
      .get() as { cnt: number };
    expect(remainingRows.cnt).toBe(0);
    runtime2.close();
  });

  it('6. HTTP routes /api/me/subscriptions and /api/subscriptions support catalog, precheck, policy toggle, activation, extension and cancel', async () => {
    const dir = mkTempDir('flash-p2a-routes-');
    const config = loadConfig({
      dataDir: dir,
      secret: 'p2a-l2-route-secret-0123456789abcdef',
      envAdminPassword: 'AdminPass123!',
    });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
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

    // Create normal user + session cookie
    const userWallet = repo.createMember({
      name: 'Route User Wallet',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });
    const normalUser = await identity.createUser({
      username: 'sub_route_user',
      passwordHash: await hashPassword('UserPass123!'),
      role: 'user',
      walletMemberId: userWallet.id,
    });
    const userLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'sub_route_user',
        password: 'UserPass123!',
      }),
    });
    expect(userLogin.status).toBe(200);
    const userCookie = userLogin.headers.get('set-cookie')!.split(';')[0]!;

    // Admin login
    const adminLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'AdminPass123!',
      }),
    });
    expect(adminLogin.status).toBe(200);
    const adminCookie = adminLogin.headers.get('set-cookie')!.split(';')[0]!;

    // User fetches overview + off-peak + topup preview + precheck
    const overviewRes = await app.request('/api/me/subscriptions', {
      headers: { cookie: userCookie },
    });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      plans: Array<{ code: string }>;
      activeSubscription: unknown;
      wallet: { spendableCredits: number };
      offPeak: { windowStart: string; windowEnd: string };
    };
    expect(overview.plans).toHaveLength(3);
    expect(overview.activeSubscription).toBeNull();
    expect(overview.wallet.spendableCredits).toBe(2000);
    expect(overview.offPeak.windowStart).toBe('00:30');
    expect(overview.offPeak.windowEnd).toBe('08:30');

    const topupRes = await app.request(
      '/api/me/subscriptions/topup-preview?amountCny=500',
      { headers: { cookie: userCookie } },
    );
    expect(topupRes.status).toBe(200);
    const topupJson = (await topupRes.json()) as {
      preview: { totalCredits: number; bonusCredits: number };
    };
    expect(topupJson.preview.totalCredits).toBe(52_500);
    expect(topupJson.preview.bonusCredits).toBe(2_500);

    const precheckRes = await app.request('/api/me/subscriptions/precheck', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userCookie },
      body: JSON.stringify({ planCode: 'plan_coding_pro' }),
    });
    expect(precheckRes.status).toBe(200);
    const precheckJson = (await precheckRes.json()) as {
      precheck: { action: string; priceCredits: number };
    };
    expect(precheckJson.precheck.action).toBe('new');
    expect(precheckJson.precheck.priceCredits).toBe(14_900);

    // Non-operator cannot access operator /api/subscriptions/activate
    const forbiddenRes = await app.request('/api/subscriptions/activate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userCookie },
      body: JSON.stringify({
        userId: normalUser.id,
        planCode: 'plan_coding_pro',
      }),
    });
    expect(forbiddenRes.status).toBe(403);

    // Operator activates plan_coding_pro for user
    const activateRes = await app.request('/api/subscriptions/activate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        userId: normalUser.id,
        planCode: 'plan_coding_pro',
        sourceOrderId: 'ord_route_pro_1',
      }),
    });
    expect(activateRes.status).toBe(201);
    const activated = (await activateRes.json()) as {
      subscription: { id: string; expiresAt: number };
    };

    // User toggles autoFallbackWallet to false
    const policyRes = await app.request('/api/me/subscriptions/policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: userCookie },
      body: JSON.stringify({ autoFallbackWallet: false }),
    });
    expect(policyRes.status).toBe(200);
    const policyJson = (await policyRes.json()) as {
      subscription: { autoFallbackWallet: boolean };
    };
    expect(policyJson.subscription.autoFallbackWallet).toBe(false);

    // Operator extends subscription by 15 days
    const extendRes = await app.request(
      `/api/subscriptions/${activated.subscription.id}/extend`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ extendDays: 15 }),
      },
    );
    expect(extendRes.status).toBe(200);
    const extended = (await extendRes.json()) as {
      subscription: { expiresAt: number };
    };
    expect(extended.subscription.expiresAt).toBe(
      activated.subscription.expiresAt + 15 * DAY_MS,
    );

    // Operator cancels subscription
    const cancelRes = await app.request(
      `/api/subscriptions/${activated.subscription.id}/cancel`,
      {
        method: 'POST',
        headers: { cookie: adminCookie },
      },
    );
    expect(cancelRes.status).toBe(200);
    const canceled = (await cancelRes.json()) as {
      subscription: { status: string };
    };
    expect(canceled.subscription.status).toBe('canceled');
  });
});
