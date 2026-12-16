import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import {
  DEFAULT_BILLING_CYCLE_MS,
  getSubscriptionBucketTracker,
} from '../server/core/subscriptions/bucket-tracker.js';
import { DAY_MS } from '../server/core/time.js';
import { hashPassword } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import {
  activateUserSubscriptionFromOrder,
  cancelSubscriptionBySourceOrder,
  getSubscriptionRepository,
  rollbackSubscriptionForOrderRefund,
} from '../server/db/subscription-repo.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openRuntimes: RuntimeState[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (openRuntimes.length > 0) {
    try {
      openRuntimes.pop()!.close();
    } catch {
      // ignore
    }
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

async function startMockOpenAiUpstream(): Promise<string> {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl_audit_r1',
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
          prompt_tokens: 200,
          completion_tokens: 200,
          total_tokens: 400,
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

describe('Phase 2A Audit R1 (Plans & Leases): P0-8, P1-6, P2-5/6/8', () => {
  it('P0-8(1)(2): same-plan renewal rollback deducts exact order duration for both initial & renewal orders without over-canceling or free-riding', () => {
    const dir = mkTempDir('flash-p08-refund-');
    const db = new FlashDatabase(path.join(dir, 'p08.sqlite'));
    openDbs.push(db);
    const subRepo = getSubscriptionRepository(db);

    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    const userId = 'usr_p08_renew';

    // Purchase initial month (30d) + renew same plan for month 2 (30d) => 60d total
    const first = activateUserSubscriptionFromOrder(db, {
      userId,
      planCode: 'plan_coding_pro',
      sourceOrderId: 'ord_m1',
      now: t0,
    });
    expect(first.subscription.expiresAt).toBe(t0 + 30 * DAY_MS);

    const second = activateUserSubscriptionFromOrder(db, {
      userId,
      planCode: 'plan_coding_pro',
      sourceOrderId: 'ord_m2',
      now: t0 + 2 * DAY_MS,
    });
    expect(second.extendedExisting).toBe(true);
    expect(second.subscription.startedAt).toBe(t0);
    expect(second.subscription.expiresAt).toBe(t0 + 60 * DAY_MS);

    // Case ①: Refund initial order `ord_m1` at t0 + 5d -> deducts 30d, keeps active with 30d left (does NOT kill paid renewal!)
    const refundFirst = rollbackSubscriptionForOrderRefund(db, {
      userId,
      sourceOrderId: 'ord_m1',
      now: t0 + 5 * DAY_MS,
    });
    expect(refundFirst.matched).toBe(true);
    expect(refundFirst.action).toBe('shortened');
    expect(refundFirst.deductedDurationMs).toBe(30 * DAY_MS);
    expect(refundFirst.previousExpiresAt).toBe(t0 + 60 * DAY_MS);
    expect(refundFirst.nextExpiresAt).toBe(t0 + 30 * DAY_MS);
    expect(refundFirst.subscription?.status).toBe('active');
    expect(refundFirst.subscription?.expiresAt).toBe(t0 + 30 * DAY_MS);

    // Superseded first row is audited as canceled, while active row remains valid
    expect(subRepo.getSubscriptionById(first.subscription.id)?.status).toBe(
      'canceled',
    );
    const activeAfterFirstRefund = subRepo.getActiveSubscriptionForUser(
      userId,
      t0 + 5 * DAY_MS,
    );
    expect(activeAfterFirstRefund?.subscription.expiresAt).toBe(t0 + 30 * DAY_MS);

    // Idempotent replay of `ord_m1` refund must NOT double-deduct
    const replayFirst = rollbackSubscriptionForOrderRefund(db, {
      userId,
      sourceOrderId: 'ord_m1',
      now: t0 + 5 * DAY_MS,
    });
    expect(replayFirst.action).toBe('idempotent_replay');
    expect(replayFirst.deductedDurationMs).toBe(0);
    expect(replayFirst.nextExpiresAt).toBe(t0 + 30 * DAY_MS);

    // Case ②: Partial refund (50%) of renewal order `ord_m2` deducts exact 15d -> expires at t0 + 15d (still active at t0 + 6d)
    const partialSecond = rollbackSubscriptionForOrderRefund(db, {
      userId,
      sourceOrderId: 'ord_m2',
      refundRatio: 0.5,
      now: t0 + 6 * DAY_MS,
    });
    expect(partialSecond.action).toBe('shortened');
    expect(partialSecond.deductedDurationMs).toBe(15 * DAY_MS);
    expect(partialSecond.nextExpiresAt).toBe(t0 + 15 * DAY_MS);
    expect(partialSecond.subscription?.status).toBe('active');

    // Refund remaining half of `ord_m2` -> nextExpiresAt = t0 <= now -> canceled cleanly!
    const fullSecond = rollbackSubscriptionForOrderRefund(db, {
      userId,
      sourceOrderId: 'ord_m2',
      refundRatio: 1,
      now: t0 + 7 * DAY_MS,
    });
    expect(fullSecond.action).toBe('canceled');
    expect(fullSecond.deductedDurationMs).toBe(15 * DAY_MS);
    expect(fullSecond.nextExpiresAt).toBe(t0);
    expect(fullSecond.subscription?.status).toBe('canceled');
    expect(subRepo.getActiveSubscriptionForUser(userId, t0 + 7 * DAY_MS)).toBeNull();

    // Case ③: 3-month renewal chain where middle renewal `ord_b2` is refunded via `cancelSubscriptionBySourceOrder`
    // (cannot free-ride even though `ord_b3` is the latest active row's source_order_id!)
    const user2 = 'usr_p08_chain3';
    activateUserSubscriptionFromOrder(db, {
      userId: user2,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_b1',
      now: t0,
    });
    activateUserSubscriptionFromOrder(db, {
      userId: user2,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_b2',
      now: t0 + DAY_MS,
    });
    const third = activateUserSubscriptionFromOrder(db, {
      userId: user2,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_b3',
      now: t0 + 2 * DAY_MS,
    });
    expect(third.subscription.expiresAt).toBe(t0 + 90 * DAY_MS);

    const midRefund = cancelSubscriptionBySourceOrder(db, 'ord_b2', {
      now: t0 + 3 * DAY_MS,
    });
    expect(midRefund.matched).toBe(true);
    expect(midRefund.action).toBe('shortened');
    expect(midRefund.deductedDurationMs).toBe(30 * DAY_MS);
    expect(midRefund.nextExpiresAt).toBe(t0 + 60 * DAY_MS);
    expect(
      subRepo.getActiveSubscriptionForUser(user2, t0 + 3 * DAY_MS)?.subscription
        .expiresAt,
    ).toBe(t0 + 60 * DAY_MS);
  });

  it('P0-8(3): monthly bucket quota resets cleanly on entering billing cycle 2 after same-plan renewal (never locks out month 2)', () => {
    const dir = mkTempDir('flash-p08-cycle-');
    const db = new FlashDatabase(path.join(dir, 'cycle.sqlite'));
    openDbs.push(db);
    const subRepo = getSubscriptionRepository(db);
    const tracker = getSubscriptionBucketTracker(db);

    const t0 = Date.parse('2026-12-01T02:00:00.000Z');
    const userId = 'usr_p08_cycle2';

    // Buy month 1 + renew month 2 (Lite monthly limit = 120_000_000 micro-CNY)
    const m1 = activateUserSubscriptionFromOrder(db, {
      userId,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_c1',
      now: t0,
    });
    // Exhaust full monthly cap on day 25 of cycle 1
    tracker.recordUsage({
      subscriptionId: m1.subscription.id,
      spentMicroCny: 120_000_000,
      requestCount: 50,
      tokens: 500_000,
      now: t0 + 25 * DAY_MS,
    });

    // Renew on day 26 -> buckets carried over for remaining days of cycle 1
    const m2 = activateUserSubscriptionFromOrder(db, {
      userId,
      planCode: 'plan_coding_lite',
      sourceOrderId: 'ord_c2',
      now: t0 + 26 * DAY_MS,
    });
    expect(m2.subscription.startedAt).toBe(t0);
    expect(m2.subscription.expiresAt).toBe(t0 + 60 * DAY_MS);

    // Day 29 (still cycle 1): monthly quota is full (120_000_000 spent, 0 remaining)
    const day29 = tracker.getWindowUsage(
      m2.subscription.id,
      m2.subscription.startedAt,
      t0 + 29 * DAY_MS,
      DEFAULT_BILLING_CYCLE_MS,
    );
    expect(day29.monthlySpentMicroCny).toBe(120_000_000);

    // Day 30 + 1h (cycle 2 begins!): month 1 day-25 spend is cleanly truncated -> monthlySpent resets to 0!
    const day30Plus = t0 + 30 * DAY_MS + 60 * 60_000;
    const cycle2Usage = tracker.getWindowUsage(
      m2.subscription.id,
      m2.subscription.startedAt,
      day30Plus,
      DEFAULT_BILLING_CYCLE_MS,
    );
    expect(cycle2Usage.monthlySpentMicroCny).toBe(0);

    const active = subRepo.getActiveSubscriptionForUser(userId, day30Plus)!;
    const detail = subRepo.getSubscriptionUsageDetail(active, day30Plus, 0);
    expect(detail.remainingMonthlyMicroCny).toBe(active.plan.monthlyLimitMicroCny);

    // New usage in cycle 2 is tracked accurately without pulling in cycle 1
    tracker.recordUsage({
      subscriptionId: m2.subscription.id,
      spentMicroCny: 2_500_000,
      requestCount: 2,
      tokens: 10_000,
      now: day30Plus,
    });
    const cycle2AfterSpend = tracker.getWindowUsage(
      m2.subscription.id,
      m2.subscription.startedAt,
      day30Plus + 10 * 60_000,
      DEFAULT_BILLING_CYCLE_MS,
    );
    expect(cycle2AfterSpend.monthlySpentMicroCny).toBe(2_500_000);
  });

  it('P1-6(1): group-commit ROLLBACK triggers SubscriptionRepository cache invalidation', () => {
    const dir = mkTempDir('flash-p16-subcache-');
    const db = new FlashDatabase(path.join(dir, 'subcache.sqlite'));
    openDbs.push(db);
    const subRepo = getSubscriptionRepository(db);

    const now = Date.now();
    const userId = 'usr_p16_rollback';
    const act = activateUserSubscriptionFromOrder(db, {
      userId,
      planCode: 'plan_coding_pro',
      sourceOrderId: 'ord_p16_1',
      now,
    });
    // Warm up SubscriptionRepository activeByUserCache
    expect(subRepo.getActiveSubscriptionForUser(userId, now)?.subscription.id).toBe(
      act.subscription.id,
    );

    // Mutate DB row directly out-of-band (so cache still holds stale active sub)
    db.raw
      .prepare("UPDATE user_subscriptions SET status = 'canceled' WHERE id = ?")
      .run(act.subscription.id);
    // Still cached before rollback
    expect(subRepo.getActiveSubscriptionForUser(userId, now)?.subscription.id).toBe(
      act.subscription.id,
    );

    // Open a WAL group-commit batch and force COMMIT to fail -> triggers ROLLBACK + rollback handlers
    db.withGroupCommitSavepoint('sp_trigger_gc', () => {
      db.raw.prepare('SELECT 1').get();
    });
    const origExec = db.raw.exec.bind(db.raw);
    let failCommitOnce = true;
    db.raw.exec = ((sql: string) => {
      if (failCommitOnce && sql.trim().toUpperCase() === 'COMMIT') {
        failCommitOnce = false;
        throw new Error('simulated COMMIT failure');
      }
      return origExec(sql);
    }) as typeof db.raw.exec;

    try {
      db.flushGroupCommit({ rethrow: false });
    } finally {
      db.raw.exec = origExec;
    }

    // Cache MUST have been invalidated on rollback -> re-reads fresh canceled status from SQLite
    expect(subRepo.getActiveSubscriptionForUser(userId, now)).toBeNull();
  });

  it('P1-6(2)(3): runtime.close() flushes dirtyDeletes before db.close() (0 ghost leases), >= ¥1 leases flush immediately, and commit rollback restores persistedIds', () => {
    const dir = mkTempDir('flash-p16-leases-');
    const dbPath = path.join(dir, 'leases.sqlite');
    const db1 = new FlashDatabase(dbPath);
    openDbs.push(db1);

    const runtime1 = new RuntimeState(db1, {
      flushIntervalMs: 5_000, // very long timer to prove explicit immediate flush & close() flush
      immediatePersistThresholdMicro: 1_000_000, // ¥1.00
    });
    openRuntimes.push(runtime1);

    // Part A: >= ¥1.00 large lease immediately flushes group-commit to WAL (visible from an independent DB handle immediately!)
    const largeId = runtime1.reservePendingCost('key_big', 'mem_big', 2.5);
    expect(largeId).toBeTruthy();
    expect(runtime1.getLeaseWriteStats().immediateLargePersists).toBe(1);
    expect(runtime1.getLeaseWriteStats().persistedLeases).toBe(1);

    const readerConn = new DatabaseSync(dbPath);
    try {
      const visibleRow = readerConn
        .prepare('SELECT id, cost_micro FROM inflight_reservations WHERE id = ?')
        .get(largeId) as { id: string; cost_micro: number } | undefined;
      expect(visibleRow).toBeDefined();
      expect(visibleRow?.cost_micro).toBe(2_500_000);
    } finally {
      readerConn.close();
    }

    // Release large lease (immediate delete + flush)
    runtime1.releasePendingCost(largeId);
    expect(runtime1.getLeaseWriteStats().persistedLeases).toBe(0);

    // Part B: Failed COMMIT during >= ¥1.00 immediate persist must NOT falsely mark persistedIds and must re-queue dirtyUpsert
    const origExec = db1.raw.exec.bind(db1.raw);
    let failCommitOnce = true;
    db1.raw.exec = ((sql: string) => {
      if (failCommitOnce && sql.trim().toUpperCase() === 'COMMIT') {
        failCommitOnce = false;
        throw new Error('simulated disk full on COMMIT');
      }
      return origExec(sql);
    }) as typeof db1.raw.exec;

    let failedLargeId = '';
    try {
      failedLargeId = runtime1.reservePendingCost('key_fail', 'mem_fail', 3.0);
    } finally {
      db1.raw.exec = origExec;
    }
    const statsAfterFail = runtime1.getLeaseWriteStats();
    expect(statsAfterFail.persistedLeases).toBe(0);
    expect(statsAfterFail.pendingDirtyUpserts).toBe(1);
    expect(
      db1.raw
        .prepare('SELECT 1 FROM inflight_reservations WHERE id = ?')
        .get(failedLargeId),
    ).toBeUndefined();

    // Release the never-persisted lease -> cleanly removed from dirtyUpserts
    runtime1.releasePendingCost(failedLargeId);
    expect(runtime1.getLeaseWriteStats().pendingDirtyUpserts).toBe(0);

    // Part C: Small lease persisted -> released (queued in dirtyDeletes) -> runtime.close() BEFORE db.close() leaves 0 ghost leases on restart!
    const smallId = runtime1.reservePendingCost('key_small', 'mem_small', 0.25);
    runtime1.flushPendingLeases();
    expect(runtime1.getLeaseWriteStats().persistedLeases).toBe(1);

    // Release queues into dirtyDeletes (timer is 5s away)
    runtime1.releasePendingCost(smallId);
    expect(runtime1.getLeaseWriteStats().pendingDirtyDeletes).toBe(1);

    // Graceful shutdown order: runtime.close() -> db.close()
    runtime1.close();
    openRuntimes.pop();
    db1.close();
    openDbs.pop();

    // Reopen DB & runtime: ZERO ghost leases!
    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    const runtime2 = new RuntimeState(db2);
    openRuntimes.push(runtime2);
    expect(runtime2.getMemberPendingCost('mem_small')).toBe(0);
    expect(runtime2.getMemberPendingCost('mem_big')).toBe(0);
    const rowCount = db2.raw
      .prepare('SELECT COUNT(*) AS cnt FROM inflight_reservations')
      .get() as { cnt: number };
    expect(rowCount.cnt).toBe(0);

    // Also verify server/index.ts invokes runtime.close() before db.close() in shutdown()
    const indexSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'server/index.ts'),
      'utf8',
    );
    const shutdownIdx = indexSrc.indexOf('function shutdown(');
    const shutdownBody = indexSrc.slice(shutdownIdx);
    const runtimeCloseIdx = shutdownBody.indexOf('runtime.close();');
    const dbCloseIdx = shutdownBody.indexOf('db.close();');
    expect(runtimeCloseIdx).toBeGreaterThan(-1);
    expect(dbCloseIdx).toBeGreaterThan(runtimeCloseIdx);
  });

  it('P2-5: BackgroundMaintenance prunes expired historical subscription usage buckets without deleting active-cycle buckets', () => {
    const dir = mkTempDir('flash-p25-prune-');
    const db = new FlashDatabase(path.join(dir, 'prune.sqlite'));
    openDbs.push(db);
    const repo = new FlashRepository(db, 'p25-test-secret-0123456789abcdef');
    const runtime = new RuntimeState(db);
    openRuntimes.push(runtime);
    const maintenance = new BackgroundMaintenance(db, repo, runtime);
    const tracker = getSubscriptionBucketTracker(db);

    const now = Date.parse('2026-12-09T04:00:00.000Z');
    const subId = 'sub_prune_test';

    // Old bucket: 90 days ago (should be pruned)
    tracker.recordUsage({
      subscriptionId: subId,
      spentMicroCny: 9_000_000,
      requestCount: 10,
      tokens: 100_000,
      now: now - 90 * DAY_MS,
    });
    // Recent bucket: 5 days ago (current cycle — must NOT be pruned!)
    tracker.recordUsage({
      subscriptionId: subId,
      spentMicroCny: 1_200_000,
      requestCount: 3,
      tokens: 15_000,
      now: now - 5 * DAY_MS,
    });

    // Warm up bucket cache
    const beforePrune = tracker.getWindowUsage(
      subId,
      now - 10 * DAY_MS,
      now,
    );
    expect(beforePrune.monthlySpentMicroCny).toBe(1_200_000);

    const deleted = maintenance.runSubscriptionBucketPrune(now);
    expect(deleted).toBe(1);

    const remainingRows = db.raw
      .prepare(
        'SELECT bucket_start_ms, spent_micro_cny FROM subscription_usage_buckets WHERE subscription_id = ?',
      )
      .all(subId) as Array<{ bucket_start_ms: number; spent_micro_cny: number }>;
    expect(remainingRows).toHaveLength(1);
    expect(remainingRows[0]!.spent_micro_cny).toBe(1_200_000);
  });

  it('P2-6(a): deleting a user cancels their active user_subscriptions and invalidates subscription cache', async () => {
    const dir = mkTempDir('flash-p26-deluser-');
    const db = new FlashDatabase(path.join(dir, 'deluser.sqlite'));
    openDbs.push(db);
    const repo = new FlashRepository(db, 'p26-deluser-secret-0123456789abc');
    const identity = new IdentityRepository(db);
    const subRepo = getSubscriptionRepository(db);

    const wallet = repo.createMember({
      name: 'Delete User Wallet',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const user = await identity.createUser({
      username: 'sub_delete_target',
      passwordHash: await hashPassword('Pass123456!'),
      role: 'user',
      walletMemberId: wallet.id,
    });

    const act = activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: wallet.id,
      planCode: 'plan_coding_pro',
      sourceOrderId: 'ord_deluser_1',
    });

    // Warm up both user & wallet caches
    expect(subRepo.getActiveSubscriptionForUser(user.id)?.subscription.id).toBe(
      act.subscription.id,
    );
    expect(
      subRepo.getActiveSubscriptionForWallet(wallet.id)?.subscription.id,
    ).toBe(act.subscription.id);

    // Delete user -> subscription must be canceled & caches invalidated immediately
    expect(identity.deleteUser(user.id)).toBe(true);
    expect(subRepo.getSubscriptionById(act.subscription.id)?.status).toBe(
      'canceled',
    );
    expect(subRepo.getActiveSubscriptionForUser(user.id)).toBeNull();
    expect(subRepo.getActiveSubscriptionForWallet(wallet.id)).toBeNull();
  });

  it('P2-6(b): upheld complaint refund on a monthly-plan request decrements subscription_usage_buckets atomically and preserves 0 micro-CNY ledger zero-sum', async () => {
    const dir = mkTempDir('flash-p26-complaint-');
    const config = loadConfig({
      dataDir: dir,
      secret: 'p26-complaint-secret-0123456789abcdef',
      envAdminPassword: 'AdminPass123!',
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath);
    openDbs.push(db);
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);
    openRuntimes.push(runtime);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    // Flat ¥0.05 (50,000 micro-CNY) per request
    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*',
          label: 'Flat 0.05',
          inputPerM: 0,
          cacheReadPerM: 0,
          outputPerM: 0,
          perRequestCny: 0.05,
          offPeakDiscount: false,
        },
      ],
    });

    const upstreamUrl = await startMockOpenAiUpstream();
    repo.createChannel({
      name: 'Complaint Plan Channel',
      providerPreset: 'custom',
      baseUrl: `${upstreamUrl}/v1`,
      apiKey: 'upstream-key',
      upstreamModel: 'test-model',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
    });

    const wallet = repo.createMember({
      name: 'Complaint Plan User Wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const user = await identity.createUser({
      username: 'plan_complainant',
      passwordHash: await hashPassword('UserPass123!'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const apiKey = repo.createApiKey({
      name: 'plan-complaint-key',
      memberId: wallet.id,
      ownerUserId: user.id,
    });

    const subRepo = getSubscriptionRepository(db);
    const act = activateUserSubscriptionFromOrder(db, {
      userId: user.id,
      walletMemberId: wallet.id,
      planCode: 'plan_coding_pro',
      sourceOrderId: 'ord_cmp_plan_1',
    });

    // 1. Execute a monthly-plan proxy request (deducts 50,000 micro-CNY from plan bucket)
    const proxyRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey.plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'test-model',
        max_tokens: 200,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(proxyRes.status).toBe(200);
    db.flushGroupCommit();

    const usageBefore = subRepo.buckets.getWindowUsage(
      act.subscription.id,
      act.subscription.startedAt,
    );
    expect(usageBefore.window5hSpentMicroCny).toBe(50_000);
    expect(usageBefore.monthlySpentMicroCny).toBe(50_000);

    const logRow = db.raw
      .prepare('SELECT id FROM request_logs ORDER BY created_at DESC LIMIT 1')
      .get() as { id: string };
    expect(logRow?.id).toBeTruthy();

    // 2. Login user & submit complaint
    const userLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'plan_complainant',
        password: 'UserPass123!',
      }),
    });
    expect(userLogin.status).toBe(200);
    const userCookie = userLogin.headers.get('set-cookie')!.split(';')[0]!;

    const cmpCreate = await app.request('/api/complaints', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userCookie },
      body: JSON.stringify({
        requestId: logRow.id,
        reasonCode: 'garbled_or_truncated',
        userEvidence: 'truncated output',
      }),
    });
    expect(cmpCreate.status).toBe(201);
    const cmpJson = (await cmpCreate.json()) as {
      complaint: { id: string };
    };

    // 3. Login operator & uphold 1x refund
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

    const resolveRes = await app.request(
      `/api/complaints/${cmpJson.complaint.id}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({
          decision: 'upheld_refund_1x',
          resolutionNote: 'Confirmed truncated response, refunding plan bucket',
        }),
      },
    );
    expect(resolveRes.status).toBe(200);

    // 4. Verify bucket usage is reversed back to 0 (both hot cache & SQLite) AND ledger remains 0 micro-CNY zero-sum
    const usageAfter = subRepo.buckets.getWindowUsage(
      act.subscription.id,
      act.subscription.startedAt,
    );
    expect(usageAfter.window5hSpentMicroCny).toBe(0);
    expect(usageAfter.dailySpentMicroCny).toBe(0);
    expect(usageAfter.monthlySpentMicroCny).toBe(0);
    expect(getGlobalLedgerMicroSum(db)).toBe(0);

    // Extra clamping guard: refunding more than spent never goes negative
    subRepo.buckets.refundUsage({
      subscriptionId: act.subscription.id,
      refundMicroCny: 999_999,
      bucketTimestampMs: Date.now(),
    });
    const usageClamped = subRepo.buckets.getWindowUsage(
      act.subscription.id,
      act.subscription.startedAt,
    );
    expect(usageClamped.window5hSpentMicroCny).toBe(0);
    expect(usageClamped.monthlySpentMicroCny).toBe(0);
  });

  it('P2-8: SubscriptionPlansPanel renders current-plan pill even when plan.badge is empty and has 0 hardcoded #1b1814', () => {
    const panelSrc = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'web/src/components/subscriptions/SubscriptionPlansPanel.tsx',
      ),
      'utf8',
    );
    const tokensSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'web/src/styles/tokens.css'),
      'utf8',
    );

    // Must NOT contain hardcoded #1b1814
    expect(panelSrc.toLowerCase()).not.toContain('#1b1814');
    // Must use semantic token --gold-on defined for both light and dark themes
    expect(panelSrc).toContain("color: 'var(--gold-on)'");
    const goldOnMatches = tokensSrc.match(/--gold-on\s*:/g) ?? [];
    expect(goldOnMatches.length).toBeGreaterThanOrEqual(2);

    // Must render current-plan pill whenever `isCurrent` is true, even if `plan.badge` is empty
    expect(panelSrc).toMatch(/\{\(isCurrent \|\| plan\.badge\) && \(/);
    expect(panelSrc).toMatch(
      /\{isCurrent\s*\?\s*(?:'当前方案'|t\('pricing\.planMetrics\.activeBadge'\))\s*:\s*plan\.badge\}/,
    );
  });
});
