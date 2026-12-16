import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  buildCacheStats,
  computeCacheHitRate,
  loadCacheSparklines,
  parseCacheDays,
} from '../server/core/cache-stats.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  DAY_MS,
  getBeijingDateKey,
  getBeijingDayStartMs,
} from '../server/core/time.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import type { MeUsageStatsResponse } from '../server/routes/me-stats.js';

const HOUR_MS = 60 * 60 * 1000;
const TEST_SECRET = 'cache-insights-test-secret-0123456789abcdef';

const openDbs: FlashDatabase[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
});

function createMemoryDb(): FlashDatabase {
  const db = new FlashDatabase(':memory:');
  openDbs.push(db);
  return db;
}

function createHarness() {
  const db = createMemoryDb();
  const config = loadConfig({
    dataDir: os.tmpdir(),
    dbPath: ':memory:',
    secret: TEST_SECRET,
    envAdminPassword: 'CacheInsightsAdmin123!',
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
  return { db, config, repo, identity, runtime, app };
}

function createBuyer(
  repo: FlashRepository,
  identity: IdentityRepository,
  username: string,
  memberId?: string,
) {
  const member =
    memberId !== undefined
      ? repo.getMemberById(memberId)!
      : repo.createMember({ name: `${username} wallet` });
  const user = identity.createUserWithHashSync({
    username,
    passwordHash: '',
    role: 'user',
    walletMemberId: member.id,
  });
  return { member, user };
}

function authHeaders(
  identity: IdentityRepository,
  userId: string,
): Record<string, string> {
  const { rawToken } = identity.createSession({ userId });
  return {
    Cookie: `flash_studio_session=${rawToken}`,
    host: 'localhost:3456',
  };
}

/** Beijing-day aligned timestamp, `hour` is within that Beijing day. */
function dayAt(now: number, daysAgo: number, hour = 12): number {
  return getBeijingDayStartMs(now) - daysAgo * DAY_MS + hour * HOUR_MS;
}

function insertHourlyRow(
  db: FlashDatabase,
  params: {
    keyId: string;
    model: string;
    atMs: number;
    requests?: number;
    inputTokens?: number;
    cacheReadTokens?: number;
    outputTokens?: number;
    costCny?: number;
  },
): void {
  const requests = params.requests ?? 1;
  const hourStart = Math.floor(params.atMs / HOUR_MS) * HOUR_MS;
  db.raw
    .prepare(
      `INSERT INTO hourly_stats (
        hour_start_ms,
        is_off_peak,
        date_key,
        channel_id,
        api_key_id,
        request_model,
        upstream_model,
        requests,
        success_requests,
        input_tokens,
        cache_read_tokens,
        output_tokens,
        cost_cny
      ) VALUES (?, 0, ?, '', ?, ?, '', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      hourStart,
      getBeijingDateKey(params.atMs),
      params.keyId,
      params.model,
      requests,
      requests,
      params.inputTokens ?? 0,
      params.cacheReadTokens ?? 0,
      params.outputTokens ?? 0,
      params.costCny ?? 0,
    );
}

/**
 * Raw request_logs insert so the hourly_stats trigger derives the bucket from
 * the chosen created_at. FlashRepository.insertRequestLog always stamps rows
 * with Date.now(), which makes historical fixtures awkward.
 */
function insertRequestLogAt(
  db: FlashDatabase,
  params: {
    keyId: string;
    model: string;
    atMs: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens?: number;
    costCny?: number;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO request_logs (
        id,
        created_at,
        api_key_id,
        channel_id,
        client_protocol,
        upstream_protocol,
        translated,
        request_model,
        upstream_model,
        stream,
        status_code,
        outcome,
        attempts,
        sticky_hit,
        ttft_ms,
        duration_ms,
        input_tokens,
        cache_read_tokens,
        cache_write_tokens,
        output_tokens,
        cost_cny,
        error_summary
      ) VALUES (?, ?, ?, NULL, 'openai-chat', 'openai-chat', 0, ?, '', 0, 200, 'success', 1, 0, 10, 100, ?, ?, 0, ?, ?, '')`,
    )
    .run(
      `req_${randomUUID()}`,
      params.atMs,
      params.keyId,
      params.model,
      params.inputTokens,
      params.cacheReadTokens,
      params.outputTokens ?? 0,
      params.costCny ?? 0,
    );
}

interface ScopeFixture {
  memberA: { id: string };
  memberB: { id: string };
  alice: { id: string };
  bob: { id: string };
  kA1: { id: string; name: string; keyPrefix: string };
  kA2: { id: string; name: string; keyPrefix: string };
  kA3: { id: string; name: string; keyPrefix: string };
  kB1: { id: string; name: string; keyPrefix: string };
}

/**
 * Members / keys / rows used by the pure buildCacheStats and sparkline tests.
 *
 * Alice owns kA1 + kA2 in memberA and kA3 in memberB.
 * Bob owns kB1 in memberB.
 */
function seedScopeFixture(db: FlashDatabase, now: number): ScopeFixture {
  const repo = new FlashRepository(db, TEST_SECRET);
  const identity = new IdentityRepository(db);

  const memberA = repo.createMember({ name: 'Member Alpha' });
  const memberB = repo.createMember({ name: 'Member Beta' });
  const alice = identity.createUserWithHashSync({
    username: 'cache_scope_alice',
    passwordHash: '',
    role: 'user',
    walletMemberId: memberA.id,
  });
  const bob = identity.createUserWithHashSync({
    username: 'cache_scope_bob',
    passwordHash: '',
    role: 'user',
    walletMemberId: memberB.id,
  });

  const { record: kA1 } = repo.createApiKey({
    name: 'Alice Key One',
    memberId: memberA.id,
    ownerUserId: alice.id,
  });
  const { record: kA2 } = repo.createApiKey({
    name: 'Alice Key Two',
    memberId: memberA.id,
    ownerUserId: alice.id,
  });
  const { record: kA3 } = repo.createApiKey({
    name: 'Alice Key In Beta Wallet',
    memberId: memberB.id,
    ownerUserId: alice.id,
  });
  const { record: kB1 } = repo.createApiKey({
    name: 'Bob Key One',
    memberId: memberB.id,
    ownerUserId: bob.id,
  });

  // kA1: today + 6 days ago (inside 7d), 29 days ago (inside 30d),
  // 30 days ago (outside built-in 30d window).
  insertHourlyRow(db, {
    keyId: kA1.id,
    model: 'model-a',
    atMs: dayAt(now, 0),
    requests: 2,
    inputTokens: 1000,
    cacheReadTokens: 600,
  });
  insertHourlyRow(db, {
    keyId: kA1.id,
    model: 'model-a',
    atMs: dayAt(now, 6),
    requests: 1,
    inputTokens: 200,
    cacheReadTokens: 100,
  });
  insertHourlyRow(db, {
    keyId: kA1.id,
    model: 'model-a',
    atMs: dayAt(now, 29),
    requests: 1,
    inputTokens: 500,
    cacheReadTokens: 250,
  });
  insertHourlyRow(db, {
    keyId: kA1.id,
    model: 'model-a',
    atMs: dayAt(now, 30),
    requests: 1,
    inputTokens: 900,
    cacheReadTokens: 900,
  });

  // kA2: today + 10 days ago (inside 30d only).
  insertHourlyRow(db, {
    keyId: kA2.id,
    model: 'model-b',
    atMs: dayAt(now, 0),
    requests: 1,
    inputTokens: 300,
    cacheReadTokens: 300,
  });
  insertHourlyRow(db, {
    keyId: kA2.id,
    model: 'model-b',
    atMs: dayAt(now, 10),
    requests: 1,
    inputTokens: 400,
    cacheReadTokens: 100,
  });

  // kA3: Alice's key in memberB, 2 days ago.
  insertHourlyRow(db, {
    keyId: kA3.id,
    model: 'model-c',
    atMs: dayAt(now, 2),
    requests: 1,
    inputTokens: 200,
    cacheReadTokens: 50,
  });

  // kB1: Bob only, must never leak into Alice/memberA scopes.
  insertHourlyRow(db, {
    keyId: kB1.id,
    model: 'model-bob',
    atMs: dayAt(now, 0),
    requests: 1,
    inputTokens: 10_000,
    cacheReadTokens: 9_000,
  });

  return { memberA, memberB, alice, bob, kA1, kA2, kA3, kB1 };
}

describe('cache hit-rate primitives', () => {
  it('clamps computeCacheHitRate to 0..1, rounds to 4 decimals and treats input<=0 as 0', () => {
    expect(computeCacheHitRate(0, 0)).toBe(0);
    expect(computeCacheHitRate(500, 0)).toBe(0);
    expect(computeCacheHitRate(500, -1000)).toBe(0);
    expect(computeCacheHitRate(0, 1000)).toBe(0);
    expect(computeCacheHitRate(250, 1000)).toBe(0.25);
    expect(computeCacheHitRate(1000, 1000)).toBe(1);
    expect(computeCacheHitRate(1500, 1000)).toBe(1);
    expect(computeCacheHitRate(1, 3)).toBe(0.3333);
    expect(computeCacheHitRate(2, 3)).toBe(0.6667);
    expect(computeCacheHitRate(-100, 1000)).toBe(0);
    expect(computeCacheHitRate(100, Number.NaN)).toBe(0);
    expect(computeCacheHitRate(Number.POSITIVE_INFINITY, 1000)).toBe(1);
  });

  it('parses only 7 / 30 and defaults empty input to 7', () => {
    expect(parseCacheDays(undefined)).toBe(7);
    expect(parseCacheDays(null)).toBe(7);
    expect(parseCacheDays('')).toBe(7);
    expect(parseCacheDays('   ')).toBe(7);
    expect(parseCacheDays('7')).toBe(7);
    expect(parseCacheDays('30')).toBe(30);

    for (const invalid of ['14', '0', '-7', '7.0', '07', '30d', 'abc', ' 7 ']) {
      expect(parseCacheDays(invalid)).toBeNull();
    }
  });
});

describe('buildCacheStats', () => {
  const NOW = Date.UTC(2026, 2, 15, 4, 30, 0); // 2026-03-15 12:30 Beijing

  it('builds correct 7d buckets, fills missing days with zeros and filters by member scope', () => {
    const db = createMemoryDb();
    const fixture = seedScopeFixture(db, NOW);

    const stats = buildCacheStats({
      db,
      scope: { kind: 'member', memberId: fixture.memberA.id },
      days: 7,
      now: NOW,
    });

    expect(stats.days).toBe(7);
    expect(stats.rangeStartDate).toBe(getBeijingDateKey(dayAt(NOW, 6)));
    expect(stats.rangeEndDate).toBe(getBeijingDateKey(dayAt(NOW, 0)));
    expect(stats.daily).toHaveLength(7);
    expect(stats.daily.map((point) => point.date)).toEqual([
      getBeijingDateKey(dayAt(NOW, 6)),
      getBeijingDateKey(dayAt(NOW, 5)),
      getBeijingDateKey(dayAt(NOW, 4)),
      getBeijingDateKey(dayAt(NOW, 3)),
      getBeijingDateKey(dayAt(NOW, 2)),
      getBeijingDateKey(dayAt(NOW, 1)),
      getBeijingDateKey(dayAt(NOW, 0)),
    ]);

    // kA1 (today + 6d) + kA2 (today); kA3 is in memberB, kB1 is Bob's.
    expect(stats.totals).toEqual({
      requests: 4,
      inputTokens: 1500,
      cacheReadTokens: 1000,
      cacheHitRate: 0.6667,
    });

    expect(stats.daily[0]).toMatchObject({
      requests: 1,
      inputTokens: 200,
      cacheReadTokens: 100,
      cacheHitRate: 0.5,
    });
    expect(
      stats.daily
        .slice(1, 6)
        .every(
          (point) =>
            point.requests === 0 &&
            point.inputTokens === 0 &&
            point.cacheReadTokens === 0 &&
            point.cacheHitRate === 0,
        ),
    ).toBe(true);
    expect(stats.daily[6]).toMatchObject({
      requests: 3,
      inputTokens: 1300,
      cacheReadTokens: 900,
      cacheHitRate: 0.6923,
    });

    expect(stats.byKey.map((row) => row.id)).toEqual([
      fixture.kA1.id,
      fixture.kA2.id,
    ]);
    expect(stats.byKey[0]).toMatchObject({
      name: 'Alice Key One',
      prefix: fixture.kA1.keyPrefix,
      requests: 3,
      inputTokens: 1200,
      cacheReadTokens: 700,
      cacheHitRate: 0.5833,
    });
    expect(stats.byKey[1]).toMatchObject({
      name: 'Alice Key Two',
      prefix: fixture.kA2.keyPrefix,
      requests: 1,
      inputTokens: 300,
      cacheReadTokens: 300,
      cacheHitRate: 1,
    });

    expect(stats.byModel.map((row) => row.name)).toEqual([
      'model-a',
      'model-b',
    ]);
    expect(stats.byModel[0]).toMatchObject({
      requests: 3,
      inputTokens: 1200,
      cacheReadTokens: 700,
      cacheHitRate: 0.5833,
    });
    expect(stats.byModel[1]).toMatchObject({
      requests: 1,
      inputTokens: 300,
      cacheReadTokens: 300,
      cacheHitRate: 1,
    });
  });

  it('builds 30d buckets and excludes rows older than the inclusive 30-day window', () => {
    const db = createMemoryDb();
    const fixture = seedScopeFixture(db, NOW);

    const stats = buildCacheStats({
      db,
      scope: { kind: 'member', memberId: fixture.memberA.id },
      days: 30,
      now: NOW,
    });

    expect(stats.days).toBe(30);
    expect(stats.daily).toHaveLength(30);
    expect(stats.rangeStartDate).toBe(getBeijingDateKey(dayAt(NOW, 29)));
    expect(stats.rangeEndDate).toBe(getBeijingDateKey(dayAt(NOW, 0)));

    // Includes kA1 at day-29 and kA2 at day-10, excludes the day-30 row.
    expect(stats.totals).toEqual({
      requests: 6,
      inputTokens: 2400,
      cacheReadTokens: 1350,
      cacheHitRate: 0.5625,
    });

    expect(stats.daily[0]).toMatchObject({
      requests: 1,
      inputTokens: 500,
      cacheReadTokens: 250,
      cacheHitRate: 0.5,
    });
    expect(stats.daily[19]).toMatchObject({
      requests: 1,
      inputTokens: 400,
      cacheReadTokens: 100,
      cacheHitRate: 0.25,
    });
    expect(stats.daily[23]).toMatchObject({
      requests: 1,
      inputTokens: 200,
      cacheReadTokens: 100,
      cacheHitRate: 0.5,
    });
    expect(stats.daily[29]).toMatchObject({
      requests: 3,
      inputTokens: 1300,
      cacheReadTokens: 900,
      cacheHitRate: 0.6923,
    });
    expect(stats.daily.reduce((sum, point) => sum + point.inputTokens, 0)).toBe(
      stats.totals.inputTokens,
    );

    expect(stats.byKey.map((row) => row.id)).toEqual([
      fixture.kA1.id,
      fixture.kA2.id,
    ]);
    expect(stats.byKey[0]).toMatchObject({
      requests: 4,
      inputTokens: 1700,
      cacheReadTokens: 950,
      cacheHitRate: 0.5588,
    });
    expect(stats.byKey[1]).toMatchObject({
      requests: 2,
      inputTokens: 700,
      cacheReadTokens: 400,
      cacheHitRate: 0.5714,
    });
  });

  it('filters key scope to a single key and leaves byKey empty for key views', () => {
    const db = createMemoryDb();
    const fixture = seedScopeFixture(db, NOW);

    const seven = buildCacheStats({
      db,
      scope: { kind: 'key', keyId: fixture.kA1.id },
      days: 7,
      now: NOW,
    });
    expect(seven.totals).toEqual({
      requests: 3,
      inputTokens: 1200,
      cacheReadTokens: 700,
      cacheHitRate: 0.5833,
    });
    expect(seven.daily).toHaveLength(7);
    expect(seven.byKey).toEqual([]);
    expect(seven.byModel.map((row) => row.name)).toEqual(['model-a']);

    const thirty = buildCacheStats({
      db,
      scope: { kind: 'key', keyId: fixture.kA1.id },
      days: 30,
      now: NOW,
    });
    expect(thirty.totals).toEqual({
      requests: 4,
      inputTokens: 1700,
      cacheReadTokens: 950,
      cacheHitRate: 0.5588,
    });
  });

  it('filters owner scope across wallets and excludes other owners', () => {
    const db = createMemoryDb();
    const fixture = seedScopeFixture(db, NOW);

    const stats = buildCacheStats({
      db,
      scope: { kind: 'owner', ownerUserId: fixture.alice.id },
      days: 7,
      now: NOW,
    });

    // kA1 + kA2 in memberA and kA3 in memberB, but never Bob's kB1.
    expect(stats.totals).toEqual({
      requests: 5,
      inputTokens: 1700,
      cacheReadTokens: 1050,
      cacheHitRate: 0.6176,
    });
    expect(stats.byKey.map((row) => row.id)).toEqual([
      fixture.kA1.id,
      fixture.kA2.id,
      fixture.kA3.id,
    ]);
    expect(stats.byKey.map((row) => row.id)).not.toContain(fixture.kB1.id);
    expect(stats.byModel.map((row) => row.name)).toEqual([
      'model-a',
      'model-b',
      'model-c',
    ]);

    const bobStats = buildCacheStats({
      db,
      scope: { kind: 'owner', ownerUserId: fixture.bob.id },
      days: 7,
      now: NOW,
    });
    expect(bobStats.totals).toEqual({
      requests: 1,
      inputTokens: 10_000,
      cacheReadTokens: 9_000,
      cacheHitRate: 0.9,
    });
    expect(bobStats.byKey.map((row) => row.id)).toEqual([fixture.kB1.id]);
  });

  it('clamps cacheRead > input at totals / daily / byKey / byModel levels and keeps input=0 at rate 0', () => {
    const db = createMemoryDb();
    const repo = new FlashRepository(db, TEST_SECRET);
    const { member, user } = createBuyer(
      repo,
      new IdentityRepository(db),
      'cache_clamp_user',
    );
    const { record: clampKey } = repo.createApiKey({
      name: 'Clamp Key',
      memberId: member.id,
      ownerUserId: user.id,
    });
    const { record: zeroInputKey } = repo.createApiKey({
      name: 'Zero Input Key',
      memberId: member.id,
      ownerUserId: user.id,
    });

    // Direct hourly_stats insert bypasses the trigger's cache_read <= input clamp,
    // proving buildCacheStats itself clamps the reported ratio.
    insertHourlyRow(db, {
      keyId: clampKey.id,
      model: 'model-clamp',
      atMs: dayAt(NOW, 0),
      requests: 1,
      inputTokens: 100,
      cacheReadTokens: 250,
    });
    insertHourlyRow(db, {
      keyId: zeroInputKey.id,
      model: 'model-zero',
      atMs: dayAt(NOW, 0),
      requests: 1,
      inputTokens: 0,
      cacheReadTokens: 50,
    });

    const stats = buildCacheStats({
      db,
      scope: { kind: 'member', memberId: member.id },
      days: 7,
      now: NOW,
    });
    expect(stats.totals).toEqual({
      requests: 2,
      inputTokens: 100,
      cacheReadTokens: 300,
      cacheHitRate: 1,
    });
    expect(stats.daily[6]).toMatchObject({
      requests: 2,
      inputTokens: 100,
      cacheReadTokens: 300,
      cacheHitRate: 1,
    });

    const byKey = new Map(stats.byKey.map((row) => [row.id, row]));
    expect(byKey.get(clampKey.id)).toMatchObject({
      requests: 1,
      inputTokens: 100,
      cacheReadTokens: 250,
      cacheHitRate: 1,
    });
    expect(byKey.get(zeroInputKey.id)).toMatchObject({
      requests: 1,
      inputTokens: 0,
      cacheReadTokens: 50,
      cacheHitRate: 0,
    });

    const byModel = new Map(stats.byModel.map((row) => [row.name, row]));
    expect(byModel.get('model-clamp')?.cacheHitRate).toBe(1);
    expect(byModel.get('model-zero')).toMatchObject({
      inputTokens: 0,
      cacheReadTokens: 50,
      cacheHitRate: 0,
    });

    const zeroStats = buildCacheStats({
      db,
      scope: { kind: 'key', keyId: zeroInputKey.id },
      days: 7,
      now: NOW,
    });
    expect(zeroStats.totals).toEqual({
      requests: 1,
      inputTokens: 0,
      cacheReadTokens: 50,
      cacheHitRate: 0,
    });
    expect(zeroStats.daily[6]?.cacheHitRate).toBe(0);
  });
});

describe('loadCacheSparklines', () => {
  const NOW = Date.UTC(2026, 2, 15, 4, 30, 0); // 2026-03-15 12:30 Beijing

  it('returns one 7-point sparkline per entity with aggregated hit rate (member scope)', () => {
    const db = createMemoryDb();
    const fixture = seedScopeFixture(db, NOW);

    const sparklines = loadCacheSparklines({
      db,
      scope: 'member',
      days: 7,
      now: NOW,
    });

    const alpha = sparklines.get(fixture.memberA.id);
    expect(alpha).toBeDefined();
    expect(alpha!.inputTokens).toBe(1500);
    expect(alpha!.cacheReadTokens).toBe(1000);
    expect(alpha!.hitRate).toBe(0.6667);
    expect(alpha!.spark).toHaveLength(7);
    expect(alpha!.spark).toEqual([0.5, 0, 0, 0, 0, 0, 0.6923]);

    const beta = sparklines.get(fixture.memberB.id);
    expect(beta).toBeDefined();
    // kB1 + Alice's kA3 row (kA3 belongs to memberB even though Alice owns it).
    expect(beta!.inputTokens).toBe(10_200);
    expect(beta!.cacheReadTokens).toBe(9050);
    expect(beta!.hitRate).toBe(0.8873);
    expect(beta!.spark).toEqual([0, 0, 0, 0, 0.25, 0, 0.9]);
  });

  it('returns key-scoped 7-point and 30-point sparklines with the right totals', () => {
    const db = createMemoryDb();
    const fixture = seedScopeFixture(db, NOW);

    const seven = loadCacheSparklines({
      db,
      scope: 'key',
      days: 7,
      now: NOW,
    });
    const kA1 = seven.get(fixture.kA1.id);
    expect(kA1).toBeDefined();
    expect(kA1!.inputTokens).toBe(1200);
    expect(kA1!.cacheReadTokens).toBe(700);
    expect(kA1!.hitRate).toBe(0.5833);
    expect(kA1!.spark).toHaveLength(7);
    expect(kA1!.spark).toEqual([0.5, 0, 0, 0, 0, 0, 0.6]);

    const kB1 = seven.get(fixture.kB1.id);
    expect(kB1).toBeDefined();
    expect(kB1!.hitRate).toBe(0.9);
    expect(kB1!.spark).toEqual([0, 0, 0, 0, 0, 0, 0.9]);

    const thirty = loadCacheSparklines({
      db,
      scope: 'key',
      days: 30,
      now: NOW,
    });
    const kA1Thirty = thirty.get(fixture.kA1.id);
    expect(kA1Thirty).toBeDefined();
    expect(kA1Thirty!.spark).toHaveLength(30);
    expect(kA1Thirty!.inputTokens).toBe(1700);
    expect(kA1Thirty!.cacheReadTokens).toBe(950);
    expect(kA1Thirty!.hitRate).toBe(0.5588);
    expect(kA1Thirty!.spark[0]).toBe(0.5); // day-29
    expect(kA1Thirty!.spark[29]).toBe(0.6); // today (daily, not 7d aggregate)
  });
});

interface RouteFixture {
  memberA: { id: string };
  memberB: { id: string };
  alice: { id: string };
  bob: { id: string };
  kA1: { id: string; name: string };
  kA2: { id: string; name: string };
  kB1: { id: string; name: string };
}

function seedRouteFixture(db: FlashDatabase, now: number): RouteFixture {
  const repo = new FlashRepository(db, TEST_SECRET);
  const identity = new IdentityRepository(db);

  const memberA = repo.createMember({ name: 'Route Alpha Wallet' });
  const memberB = repo.createMember({ name: 'Route Beta Wallet' });
  const alice = identity.createUserWithHashSync({
    username: 'cache_route_alice',
    passwordHash: '',
    role: 'user',
    walletMemberId: memberA.id,
  });
  const bob = identity.createUserWithHashSync({
    username: 'cache_route_bob',
    passwordHash: '',
    role: 'user',
    walletMemberId: memberB.id,
  });

  const { record: kA1 } = repo.createApiKey({
    name: 'Route Alice Key One',
    memberId: memberA.id,
    ownerUserId: alice.id,
  });
  const { record: kA2 } = repo.createApiKey({
    name: 'Route Alice Key Two',
    memberId: memberA.id,
    ownerUserId: alice.id,
  });
  const { record: kB1 } = repo.createApiKey({
    name: 'Route Bob Secret Key',
    memberId: memberB.id,
    ownerUserId: bob.id,
  });

  insertHourlyRow(db, {
    keyId: kA1.id,
    model: 'model-a',
    atMs: dayAt(now, 0),
    requests: 2,
    inputTokens: 1000,
    cacheReadTokens: 700,
  });
  insertHourlyRow(db, {
    keyId: kA1.id,
    model: 'model-a',
    atMs: dayAt(now, 3),
    requests: 1,
    inputTokens: 500,
    cacheReadTokens: 100,
  });
  insertHourlyRow(db, {
    keyId: kA2.id,
    model: 'model-b',
    atMs: dayAt(now, 0),
    requests: 1,
    inputTokens: 300,
    cacheReadTokens: 300,
  });
  insertHourlyRow(db, {
    keyId: kB1.id,
    model: 'model-bob',
    atMs: dayAt(now, 0),
    requests: 1,
    inputTokens: 8000,
    cacheReadTokens: 100,
  });

  return { memberA, memberB, alice, bob, kA1, kA2, kB1 };
}

describe('cache routes', () => {
  it('serves operator member/key cache stats, validates days and 404s missing entities', async () => {
    const { db, identity, app } = createHarness();
    const fixture = seedRouteFixture(db, Date.now());
    const admin = identity.getUserByUsername('admin')!;
    const adminHeaders = authHeaders(identity, admin.id);

    const memberRes = await app.request(
      `http://localhost:3456/api/members/${fixture.memberA.id}/cache?days=7`,
      { headers: adminHeaders },
    );
    expect(memberRes.status).toBe(200);
    const memberStats = (await memberRes.json()) as ReturnType<
      typeof buildCacheStats
    >;
    expect(memberStats.days).toBe(7);
    expect(memberStats.daily).toHaveLength(7);
    expect(memberStats.totals).toEqual({
      requests: 4,
      inputTokens: 1800,
      cacheReadTokens: 1100,
      cacheHitRate: 0.6111,
    });
    expect(memberStats.daily[3]).toMatchObject({
      requests: 1,
      inputTokens: 500,
      cacheReadTokens: 100,
      cacheHitRate: 0.2,
    });
    expect(memberStats.daily[6]).toMatchObject({
      requests: 3,
      inputTokens: 1300,
      cacheReadTokens: 1000,
      cacheHitRate: 0.7692,
    });
    expect(memberStats.byKey.map((row) => row.id)).toEqual([
      fixture.kA1.id,
      fixture.kA2.id,
    ]);

    const member30Res = await app.request(
      `http://localhost:3456/api/members/${fixture.memberA.id}/cache?days=30`,
      { headers: adminHeaders },
    );
    expect(member30Res.status).toBe(200);
    const member30 = (await member30Res.json()) as ReturnType<
      typeof buildCacheStats
    >;
    expect(member30.days).toBe(30);
    expect(member30.daily).toHaveLength(30);

    const badMemberDays = await app.request(
      `http://localhost:3456/api/members/${fixture.memberA.id}/cache?days=14`,
      { headers: adminHeaders },
    );
    expect(badMemberDays.status).toBe(400);
    expect((await badMemberDays.json()) as { error: string }).toMatchObject({
      error: 'invalid_request',
    });

    const missingMember = await app.request(
      'http://localhost:3456/api/members/mem_does_not_exist/cache',
      { headers: adminHeaders },
    );
    expect(missingMember.status).toBe(404);

    const missingMemberBadDays = await app.request(
      'http://localhost:3456/api/members/mem_does_not_exist/cache?days=14',
      { headers: adminHeaders },
    );
    expect(missingMemberBadDays.status).toBe(404);

    const keyRes = await app.request(
      `http://localhost:3456/api/keys/${fixture.kA1.id}/cache?days=7`,
      { headers: adminHeaders },
    );
    expect(keyRes.status).toBe(200);
    const keyStats = (await keyRes.json()) as ReturnType<
      typeof buildCacheStats
    >;
    expect(keyStats.totals).toEqual({
      requests: 3,
      inputTokens: 1500,
      cacheReadTokens: 800,
      cacheHitRate: 0.5333,
    });
    expect(keyStats.byKey).toEqual([]);
    expect(keyStats.byModel.map((row) => row.name)).toEqual(['model-a']);

    const badKeyDays = await app.request(
      `http://localhost:3456/api/keys/${fixture.kA1.id}/cache?days=7d`,
      { headers: adminHeaders },
    );
    expect(badKeyDays.status).toBe(400);

    const missingKey = await app.request(
      'http://localhost:3456/api/keys/key_does_not_exist/cache',
      { headers: adminHeaders },
    );
    expect(missingKey.status).toBe(404);

    const nonOperator = authHeaders(identity, fixture.alice.id);
    const forbiddenMember = await app.request(
      `http://localhost:3456/api/members/${fixture.memberA.id}/cache`,
      { headers: nonOperator },
    );
    expect(forbiddenMember.status).toBe(403);
  });

  it('serves buyer /api/me/cache scoped to owned keys and rejects invalid days / anonymous requests', async () => {
    const { db, identity, app } = createHarness();
    const fixture = seedRouteFixture(db, Date.now());
    const aliceHeaders = authHeaders(identity, fixture.alice.id);

    const res = await app.request('http://localhost:3456/api/me/cache?days=7', {
      headers: aliceHeaders,
    });
    expect(res.status).toBe(200);
    const payloadText = await res.text();
    expect(payloadText).not.toContain('Route Bob Secret Key');
    expect(payloadText).not.toContain('Route Beta Wallet');
    const payload = JSON.parse(payloadText) as ReturnType<typeof buildCacheStats>;
    expect(payload.totals).toEqual({
      requests: 4,
      inputTokens: 1800,
      cacheReadTokens: 1100,
      cacheHitRate: 0.6111,
    });
    expect(payload.byKey.map((row) => row.id)).toEqual([
      fixture.kA1.id,
      fixture.kA2.id,
    ]);

    const badDays = await app.request(
      'http://localhost:3456/api/me/cache?days=14',
      { headers: aliceHeaders },
    );
    expect(badDays.status).toBe(400);

    const anonymous = await app.request(
      'http://localhost:3456/api/me/cache?days=7',
    );
    expect(anonymous.status).toBe(401);

    const bobRes = await app.request(
      'http://localhost:3456/api/me/cache?days=7',
      { headers: authHeaders(identity, fixture.bob.id) },
    );
    expect(bobRes.status).toBe(200);
    const bobPayload = (await bobRes.json()) as ReturnType<
      typeof buildCacheStats
    >;
    expect(bobPayload.totals).toEqual({
      requests: 1,
      inputTokens: 8000,
      cacheReadTokens: 100,
      cacheHitRate: 0.0125,
    });
    expect(bobPayload.byKey.map((row) => row.id)).toEqual([fixture.kB1.id]);
  });

  it('serves buyer key cache only for owned keys and returns 404 for teammates / other owners', async () => {
    const { db, identity, app } = createHarness();
    const fixture = seedRouteFixture(db, Date.now());
    const aliceHeaders = authHeaders(identity, fixture.alice.id);

    const ownRes = await app.request(
      `http://localhost:3456/api/me/keys/${fixture.kA1.id}/cache?days=7`,
      { headers: aliceHeaders },
    );
    expect(ownRes.status).toBe(200);
    const ownPayload = (await ownRes.json()) as ReturnType<
      typeof buildCacheStats
    >;
    expect(ownPayload.totals).toEqual({
      requests: 3,
      inputTokens: 1500,
      cacheReadTokens: 800,
      cacheHitRate: 0.5333,
    });
    expect(ownPayload.byKey).toEqual([]);

    const ownBadDays = await app.request(
      `http://localhost:3456/api/me/keys/${fixture.kA1.id}/cache?days=30d`,
      { headers: aliceHeaders },
    );
    expect(ownBadDays.status).toBe(400);

    const crossOwner = await app.request(
      `http://localhost:3456/api/me/keys/${fixture.kB1.id}/cache?days=7`,
      { headers: aliceHeaders },
    );
    expect(crossOwner.status).toBe(404);

    // Same-wallet teammate: Alice and Bob are in different wallets here, but
    // the ownership rule still applies to the key, not the wallet.
    const teammate = identity.createUserWithHashSync({
      username: 'cache_route_teammate',
      passwordHash: '',
      role: 'user',
      walletMemberId: fixture.memberA.id,
    });
    const repoForTeammate = new FlashRepository(db, TEST_SECRET);
    const { record: aliceTeammateKey } = repoForTeammate.createApiKey({
      name: 'Teammate Key',
      memberId: fixture.memberA.id,
      ownerUserId: teammate.id,
    });
    const crossTeammate = await app.request(
      `http://localhost:3456/api/me/keys/${aliceTeammateKey.id}/cache?days=7`,
      { headers: aliceHeaders },
    );
    expect(crossTeammate.status).toBe(404);

    const missing = await app.request(
      'http://localhost:3456/api/me/keys/key_does_not_exist/cache?days=7',
      { headers: aliceHeaders },
    );
    expect(missing.status).toBe(404);

    const anonymous = await app.request(
      `http://localhost:3456/api/me/keys/${fixture.kA1.id}/cache?days=7`,
    );
    expect(anonymous.status).toBe(401);
  });
});

describe('/api/me/stats cache fields', () => {
  it('accumulates input/cache tokens and hit rate per model and per key for the owner only', async () => {
    const { db, identity, app } = createHarness();
    const fixture = seedRouteFixture(db, Date.now());
    const aliceHeaders = authHeaders(identity, fixture.alice.id);

    const res = await app.request(
      'http://localhost:3456/api/me/stats?days=7',
      { headers: aliceHeaders },
    );
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain('model-bob');
    expect(raw).not.toContain('Route Bob Secret Key');
    const stats = JSON.parse(raw) as MeUsageStatsResponse;

    expect(stats.totals).toMatchObject({
      requests: 4,
      successRequests: 4,
      inputTokens: 1800,
      cacheReadTokens: 1100,
      cacheHitRate: 0.6111,
      totalTokens: 1800,
    });

    const byModel = new Map(stats.byModel.map((row) => [row.model, row]));
    expect(byModel.get('model-a')).toMatchObject({
      requests: 3,
      inputTokens: 1500,
      cacheReadTokens: 800,
      cacheHitRate: 0.5333,
    });
    expect(byModel.get('model-b')).toMatchObject({
      requests: 1,
      inputTokens: 300,
      cacheReadTokens: 300,
      cacheHitRate: 1,
    });
    expect(byModel.has('model-bob')).toBe(false);

    const byKey = new Map(stats.byKey.map((row) => [row.keyId, row]));
    expect(byKey.get(fixture.kA1.id)).toMatchObject({
      keyName: 'Route Alice Key One',
      requests: 3,
      inputTokens: 1500,
      cacheReadTokens: 800,
      cacheHitRate: 0.5333,
    });
    expect(byKey.get(fixture.kA2.id)).toMatchObject({
      keyName: 'Route Alice Key Two',
      requests: 1,
      inputTokens: 300,
      cacheReadTokens: 300,
      cacheHitRate: 1,
    });
    expect(byKey.has(fixture.kB1.id)).toBe(false);

    const badDays = await app.request(
      'http://localhost:3456/api/me/stats?days=14',
      { headers: aliceHeaders },
    );
    expect(badDays.status).toBe(400);
  });
});

describe('member / key list cache fields', () => {
  it('computes today and 7d cache fields (plus 7-point sparklines) for member and key lists', async () => {
    const { db, identity, app, repo } = createHarness();
    const now = Date.now();
    const memberAUser = createBuyer(
      repo,
      identity,
      'cache_list_alice',
    );
    const memberBUser = createBuyer(
      repo,
      identity,
      'cache_list_bob',
    );
    const memberC = repo.createMember({ name: 'Cache List Empty Wallet' });

    const { record: kA1 } = repo.createApiKey({
      name: 'List Alice Key One',
      memberId: memberAUser.member.id,
      ownerUserId: memberAUser.user.id,
    });
    const { record: kA2 } = repo.createApiKey({
      name: 'List Alice Key Two',
      memberId: memberAUser.member.id,
      ownerUserId: memberAUser.user.id,
    });
    const { record: kB1 } = repo.createApiKey({
      name: 'List Bob Key One',
      memberId: memberBUser.member.id,
      ownerUserId: memberBUser.user.id,
    });

    const todayAt = dayAt(now, 0, 1);
    insertRequestLogAt(db, {
      keyId: kA1.id,
      model: 'model-a',
      atMs: todayAt,
      inputTokens: 1000,
      cacheReadTokens: 700,
      outputTokens: 100,
      costCny: 0.05,
    });
    insertRequestLogAt(db, {
      keyId: kA1.id,
      model: 'model-a',
      atMs: dayAt(now, 3, 1),
      inputTokens: 500,
      cacheReadTokens: 100,
      outputTokens: 50,
      costCny: 0.02,
    });
    insertRequestLogAt(db, {
      keyId: kA2.id,
      model: 'model-b',
      atMs: todayAt + HOUR_MS,
      inputTokens: 300,
      cacheReadTokens: 300,
      outputTokens: 10,
      costCny: 0.01,
    });
    insertRequestLogAt(db, {
      keyId: kB1.id,
      model: 'model-bob',
      atMs: todayAt + 2 * HOUR_MS,
      inputTokens: 8000,
      cacheReadTokens: 100,
      outputTokens: 100,
      costCny: 0.5,
    });

    // Trigger should have mirrored the request logs into hourly_stats.
    const hourlyCount = db.raw
      .prepare('SELECT COUNT(*) AS cnt FROM hourly_stats')
      .get() as { cnt: number };
    expect(hourlyCount.cnt).toBe(4);

    const admin = identity.getUserByUsername('admin')!;
    const adminHeaders = authHeaders(identity, admin.id);

    const membersRes = await app.request('http://localhost:3456/api/members', {
      headers: adminHeaders,
    });
    expect(membersRes.status).toBe(200);
    const membersJson = (await membersRes.json()) as {
      members: Array<{
        id: string;
        todayRequests: number;
        todayTokens: number;
        todayInputTokens: number;
        todayCacheReadTokens: number;
        todayCacheHitRate: number;
        inputTokens7d: number;
        cacheReadTokens7d: number;
        cacheHitRate7d: number;
        cacheHitSpark7d: number[];
      }>;
    };
    const alpha = membersJson.members.find(
      (member) => member.id === memberAUser.member.id,
    )!;
    expect(alpha).toMatchObject({
      todayRequests: 2,
      todayTokens: 1410,
      todayInputTokens: 1300,
      todayCacheReadTokens: 1000,
      todayCacheHitRate: 0.7692,
      inputTokens7d: 1800,
      cacheReadTokens7d: 1100,
      cacheHitRate7d: 0.6111,
    });
    expect(alpha.cacheHitSpark7d).toEqual([0, 0, 0, 0.2, 0, 0, 0.7692]);

    const beta = membersJson.members.find(
      (member) => member.id === memberBUser.member.id,
    )!;
    expect(beta).toMatchObject({
      todayRequests: 1,
      todayInputTokens: 8000,
      todayCacheReadTokens: 100,
      todayCacheHitRate: 0.0125,
      inputTokens7d: 8000,
      cacheReadTokens7d: 100,
      cacheHitRate7d: 0.0125,
    });
    expect(beta.cacheHitSpark7d).toEqual([0, 0, 0, 0, 0, 0, 0.0125]);

    const empty = membersJson.members.find(
      (member) => member.id === memberC.id,
    )!;
    expect(empty).toMatchObject({
      todayRequests: 0,
      todayInputTokens: 0,
      todayCacheReadTokens: 0,
      todayCacheHitRate: 0,
      inputTokens7d: 0,
      cacheReadTokens7d: 0,
      cacheHitRate7d: 0,
    });
    expect(empty.cacheHitSpark7d).toEqual(new Array(7).fill(0));

    const memberCacheRes = await app.request(
      `http://localhost:3456/api/members/${memberAUser.member.id}/cache?days=7`,
      { headers: adminHeaders },
    );
    expect(memberCacheRes.status).toBe(200);
    const memberCache = (await memberCacheRes.json()) as ReturnType<
      typeof buildCacheStats
    >;
    expect(memberCache.totals.inputTokens).toBe(alpha.inputTokens7d);
    expect(memberCache.totals.cacheReadTokens).toBe(alpha.cacheReadTokens7d);
    expect(memberCache.totals.cacheHitRate).toBe(alpha.cacheHitRate7d);
    expect(memberCache.daily[6]).toMatchObject({
      inputTokens: alpha.todayInputTokens,
      cacheReadTokens: alpha.todayCacheReadTokens,
      cacheHitRate: alpha.todayCacheHitRate,
    });

    const keysRes = await app.request('http://localhost:3456/api/keys', {
      headers: adminHeaders,
    });
    expect(keysRes.status).toBe(200);
    const keysJson = (await keysRes.json()) as {
      keys: Array<{
        id: string;
        todayRequests: number;
        todayInputTokens: number;
        todayCacheReadTokens: number;
        todayCacheHitRate: number;
        inputTokens7d: number;
        cacheReadTokens7d: number;
        cacheHitRate7d: number;
        cacheHitSpark7d: number[];
      }>;
    };
    const keyA1 = keysJson.keys.find((key) => key.id === kA1.id)!;
    expect(keyA1).toMatchObject({
      todayRequests: 1,
      todayInputTokens: 1000,
      todayCacheReadTokens: 700,
      todayCacheHitRate: 0.7,
      inputTokens7d: 1500,
      cacheReadTokens7d: 800,
      cacheHitRate7d: 0.5333,
    });
    expect(keyA1.cacheHitSpark7d).toEqual([0, 0, 0, 0.2, 0, 0, 0.7]);

    const keyA2 = keysJson.keys.find((key) => key.id === kA2.id)!;
    expect(keyA2).toMatchObject({
      todayRequests: 1,
      todayInputTokens: 300,
      todayCacheReadTokens: 300,
      todayCacheHitRate: 1,
      inputTokens7d: 300,
      cacheReadTokens7d: 300,
      cacheHitRate7d: 1,
    });
    expect(keyA2.cacheHitSpark7d).toEqual([0, 0, 0, 0, 0, 0, 1]);

    const keyB1 = keysJson.keys.find((key) => key.id === kB1.id)!;
    expect(keyB1).toMatchObject({
      todayInputTokens: 8000,
      todayCacheReadTokens: 100,
      todayCacheHitRate: 0.0125,
      inputTokens7d: 8000,
      cacheReadTokens7d: 100,
      cacheHitRate7d: 0.0125,
    });
    expect(keyB1.cacheHitSpark7d).toEqual([0, 0, 0, 0, 0, 0, 0.0125]);

    const aliceKeysRes = await app.request(
      'http://localhost:3456/api/me/keys',
      { headers: authHeaders(identity, memberAUser.user.id) },
    );
    expect(aliceKeysRes.status).toBe(200);
    const aliceKeysRaw = await aliceKeysRes.text();
    expect(aliceKeysRaw).not.toContain('List Bob Key One');
    const aliceKeys = JSON.parse(aliceKeysRaw) as {
      keys: Array<{
        id: string;
        inputTokens7d: number;
        cacheReadTokens7d: number;
        cacheHitRate7d: number;
        cacheHitSpark7d: number[];
      }>;
    };
    expect(aliceKeys.keys.map((key) => key.id).sort()).toEqual(
      [kA1.id, kA2.id].sort(),
    );
    const aliceKeyA1 = aliceKeys.keys.find((key) => key.id === kA1.id)!;
    expect(aliceKeyA1).toMatchObject({
      inputTokens7d: 1500,
      cacheReadTokens7d: 800,
      cacheHitRate7d: 0.5333,
    });
    expect(aliceKeyA1.cacheHitSpark7d).toEqual([0, 0, 0, 0.2, 0, 0, 0.7]);
  });
});
