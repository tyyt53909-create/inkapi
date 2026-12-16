import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRoutePlan } from '../server/core/router.js';
import {
  buildCostQualityStats,
  computeCostQualityMaxLogCost,
  computeCostQualityScore,
  computeP95Penalty,
  resolveCostQualityWeights,
  type CostQualityChannelStat,
} from '../server/core/router/cost-quality.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { getBeijingDateKey } from '../server/core/time.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];

afterEach(() => {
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

function assertLedgerZeroSum(db: FlashDatabase) {
  const row = db.raw
    .prepare(
      'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { sum_micro: number };
  expect(Object.is(row.sum_micro, -0) ? 0 : row.sum_micro).toBe(0);
}

function setupDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v018-m4-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'm4.sqlite');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, 'test-secret');
  const runtime = new RuntimeState();
  return { db, repo, runtime };
}

function createTierChannel(
  repo: FlashRepository,
  name: string,
  tier: number,
  suffix: string,
) {
  return repo.createChannel({
    name,
    providerPreset: 'custom',
    baseUrl: `http://127.0.0.1:9/cq-${suffix}`,
    apiKey: 'sk-test',
    upstreamModel: '*',
    protocols: ['openai-chat'],
    tier,
    weight: 100,
  });
}

const GOOD: CostQualityChannelStat = { successRate: 0.99, p50: 400, p95: 800, avgCost: 0.01 };
const BAD: CostQualityChannelStat = { successRate: 0.8, p50: 2000, p95: 4500, avgCost: 0.5 };

describe('v0.18 M4: cost-quality routing', () => {
  it('resolves default weights and clamps out-of-range values', () => {
    const defaults = resolveCostQualityWeights(undefined);
    expect(defaults).toEqual({
      enabled: true,
      alpha: 1.0,
      beta: 0.6,
      gamma: 0.4,
    });
    const adaptiveRouting = { enabled: true, slowP95Ms: 3500, minSamples: 5, minWeightFactor: 0.25,
      costQualityEnabled: true, costQualityAlpha: 9, costQualityBeta: -3, costQualityGamma: Number.NaN };
    const clamped = resolveCostQualityWeights({ adaptiveRouting } as never);
    expect(clamped.alpha).toBe(2);
    expect(clamped.beta).toBe(0);
    expect(clamped.gamma).toBe(0.4);
  });

  it('scores quality minus normalized cost minus p95 penalty without NaN', () => {
    const weights = resolveCostQualityWeights(undefined);
    // perfect channel, zero cost, zero max → normCost is 0, not NaN
    expect(
      computeCostQualityScore(
        { estimatedPaygCostCny: 0, successRate: 1, p50: null, p95: null },
        0,
        weights,
      ),
    ).toBe(1.0);
    expect(computeP95Penalty(null)).toBe(0);
    expect(computeP95Penalty(10_000)).toBe(1);
    expect(computeP95Penalty(2500)).toBe(0.5);
    expect(computeCostQualityMaxLogCost([])).toBe(0);
    expect(computeCostQualityMaxLogCost([0, -5, Number.NaN])).toBe(0);

    const maxLog = computeCostQualityMaxLogCost([GOOD.avgCost, BAD.avgCost]);
    const scoreA = computeCostQualityScore(
      {
        estimatedPaygCostCny: GOOD.avgCost,
        successRate: GOOD.successRate,
        p50: GOOD.p50,
        p95: GOOD.p95,
      },
      maxLog,
      weights,
    );
    const scoreB = computeCostQualityScore(
      {
        estimatedPaygCostCny: BAD.avgCost,
        successRate: BAD.successRate,
        p50: BAD.p50,
        p95: BAD.p95,
      },
      maxLog,
      weights,
    );
    expect(scoreA).toBeGreaterThan(scoreB);
  });

  it('picks cheap healthy low-p95 channel when weights tie', () => {
    const { db, repo, runtime } = setupDb();
    try {
      const settings = db.getSystemSettings();
      // B created first so legacy order is [B, A]; cost-quality must flip it.
      const chB = createTierChannel(repo, 'CQ B pricey', 2, 'b');
      const chA = createTierChannel(repo, 'CQ A cheap', 2, 'a');
      const stats = new Map<string, CostQualityChannelStat>([
        [chA.id, GOOD],
        [chB.id, BAD],
      ]);
      const base = {
        channels: [chB, chA],
        clientProtocol: 'openai-chat' as const,
        runtime,
        fingerprint: 'fp-cq-tie',
        requestModel: 'gpt-4o-mini',
        settings,
        now: Date.now(),
        usdToCnyRate: settings.relayQuota.usdToCnyRate,
      };
      const legacy = buildRoutePlan(base);
      expect(legacy.candidates.map((c) => c.channel.id)).toEqual([
        chB.id,
        chA.id,
      ]);
      const withQuality = buildRoutePlan({ ...base, costQualityStats: stats });
      expect(withQuality.candidates.map((c) => c.channel.id)).toEqual([
        chA.id,
        chB.id,
      ]);
      assertLedgerZeroSum(db);
    } finally {
      db.close();
      openDbs.splice(openDbs.indexOf(db), 1);
    }
  });

  it('keeps tier priority and sticky pinning above cost-quality', () => {
    const { db, repo, runtime } = setupDb();
    try {
      const settings = db.getSystemSettings();
      const now = Date.now();
      const chB = createTierChannel(repo, 'CQ B pricey', 2, 'b');
      const chA = createTierChannel(repo, 'CQ A cheap', 2, 'a');
      const chC = createTierChannel(repo, 'CQ C premium tier', 1, 'c');
      const stats = new Map<string, CostQualityChannelStat>([
        [chA.id, GOOD],
        [chB.id, BAD],
        [chC.id, { successRate: 0.1, p50: 8000, p95: 9000, avgCost: 5 }],
      ]);
      // Higher tier (lower number) wins even with terrible cost-quality.
      const tiered = buildRoutePlan({
        channels: [chB, chA, chC],
        clientProtocol: 'openai-chat',
        runtime,
        fingerprint: 'fp-cq-tier',
        requestModel: 'gpt-4o-mini',
        settings,
        now,
        usdToCnyRate: settings.relayQuota.usdToCnyRate,
        costQualityStats: stats,
      });
      expect(tiered.candidates[0]!.channel.id).toBe(chC.id);

      // Sticky hit stays first within the same tier despite worse cost-quality.
      runtime.setStickyChannel('fp-cq-sticky', chB.id, 1800, now);
      const sticky = buildRoutePlan({
        channels: [chB, chA],
        clientProtocol: 'openai-chat',
        runtime,
        fingerprint: 'fp-cq-sticky',
        requestModel: 'gpt-4o-mini',
        settings,
        now,
        usdToCnyRate: settings.relayQuota.usdToCnyRate,
        costQualityStats: stats,
      });
      expect(sticky.candidates[0]!.channel.id).toBe(chB.id);
      expect(sticky.candidates[0]!.stickyHit).toBe(true);
      assertLedgerZeroSum(db);
    } finally {
      db.close();
      openDbs.splice(openDbs.indexOf(db), 1);
    }
  });

  it('falls back to legacy order when disabled or stats are missing', () => {
    const { db, repo, runtime } = setupDb();
    try {
      const settings = db.getSystemSettings();
      const chB = createTierChannel(repo, 'CQ B pricey', 2, 'b');
      const chA = createTierChannel(repo, 'CQ A cheap', 2, 'a');
      const stats = new Map<string, CostQualityChannelStat>([
        [chA.id, GOOD],
        [chB.id, BAD],
      ]);
      const base = {
        channels: [chB, chA],
        clientProtocol: 'openai-chat' as const,
        runtime,
        fingerprint: 'fp-cq-fallback',
        requestModel: 'gpt-4o-mini',
        now: Date.now(),
        usdToCnyRate: settings.relayQuota.usdToCnyRate,
      };
      const legacy = buildRoutePlan({ ...base, settings });
      // disabled + stats → identical order to legacy, position by position
      const disabledSettings = {
        ...settings,
        adaptiveRouting: {
          ...settings.adaptiveRouting,
          costQualityEnabled: false,
        },
      };
      const disabled = buildRoutePlan({
        ...base,
        settings: disabledSettings,
        costQualityStats: stats,
      });
      expect(disabled.candidates.map((c) => c.channel.id)).toEqual(
        legacy.candidates.map((c) => c.channel.id),
      );
      // enabled but no stats → legacy order as well
      const noStats = buildRoutePlan({ ...base, settings });
      expect(noStats.candidates.map((c) => c.channel.id)).toEqual(
        legacy.candidates.map((c) => c.channel.id),
      );
      assertLedgerZeroSum(db);
    } finally {
      db.close();
      openDbs.splice(openDbs.indexOf(db), 1);
    }
  });

  it('builds costQualityStats from trends byChannel plus hourly_stats cost', () => {
    const { db, repo } = setupDb();
    try {
      const ch = createTierChannel(repo, 'CQ hourly', 2, 'h');
      const now = Date.now();
      const hourStartMs = Math.floor(now / 3_600_000) * 3_600_000;
      db.raw
        .prepare(
          `INSERT INTO hourly_stats
             (hour_start_ms, is_off_peak, date_key, channel_id, api_key_id,
              request_model, upstream_model, requests, success_requests, cost_cny)
           VALUES (?, 0, ?, ?, '', 'gpt-4o-mini', 'gpt-4o-mini', 10, 9, 0.5)`,
        )
        .run(hourStartMs, getBeijingDateKey(hourStartMs), ch.id);
      const stats = buildCostQualityStats(db, now);
      expect(stats).toBeDefined();
      const stat = stats!.get(ch.id);
      expect(stat).toBeDefined();
      expect(stat!.successRate).toBeCloseTo(0.9, 5);
      // hourly_stats.cost_cny / requests = 0.05
      expect(stat!.avgCost).toBeCloseTo(0.05, 5);
      assertLedgerZeroSum(db);
    } finally {
      db.close();
      openDbs.splice(openDbs.indexOf(db), 1);
    }
  });

  it('falls through to availableRatio load balancing when cost-quality scores only differ by millisecond TTFT jitter', () => {
    const { db, repo, runtime } = setupDb();
    try {
      const settings = db.getSystemSettings();
      const chA = createTierChannel(repo, 'CQ Peer A', 2, 'peer-a');
      const chB = createTierChannel(repo, 'CQ Peer B', 2, 'peer-b');
      // Simulate chA already holding active load while chB is idle.
      expect(runtime.tryAcquire(chA.id, chA.maxConcurrency)).toBe(true);
      expect(runtime.tryAcquire(chA.id, chA.maxConcurrency)).toBe(true);
      // Sub-0.01 score difference (54ms vs 56ms p95) must NOT starve chB.
      const jitterStats = new Map<string, CostQualityChannelStat>([
        [chA.id, { successRate: 1, p50: 52, p95: 54, avgCost: 0.01 }],
        [chB.id, { successRate: 1, p50: 53, p95: 56, avgCost: 0.01 }],
      ]);
      const plan = buildRoutePlan({
        channels: [chA, chB],
        clientProtocol: 'openai-chat',
        runtime,
        fingerprint: 'fp-cq-jitter',
        requestModel: 'gpt-4o-mini',
        settings,
        now: Date.now(),
        usdToCnyRate: settings.relayQuota.usdToCnyRate,
        costQualityStats: jitterStats,
      });
      expect(plan.candidates.map((c) => c.channel.id)).toEqual([chB.id, chA.id]);
    } finally {
      db.close();
      openDbs.splice(openDbs.indexOf(db), 1);
    }
  });
});
