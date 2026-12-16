import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { executeBatchChannelTests } from '../server/core/batch-channels.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import {
  DEFAULT_MODEL_PRICING,
  MAINSTREAM_RELAY_PRICING_PRESETS,
} from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { DAY_MS } from '../server/core/time.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import {
  FlashRepository,
  InvalidChannelFieldError,
} from '../server/db/repositories.js';
import {
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';
import { computeTrendsData } from '../server/routes/stats.js';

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
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string }> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl };
}

describe('v0.16.0 M1: Schema v9, hourly_stats Rollup Engine & Custom Health Probes', () => {
  it('1. upgrades v8 -> v9 with hourly_stats backfill, preserves 30-day trends after raw request_logs pruning, and serves GET /api/stats/hourly', async () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(11);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v016-m1-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'upgrade-v9.sqlite');

    const db1 = new FlashDatabase(dbPath);
    db1.updateSystemSettings({
      modelPricing: [
        ...MAINSTREAM_RELAY_PRICING_PRESETS,
        ...DEFAULT_MODEL_PRICING,
      ],
    });
    const repo1 = new FlashRepository(db1, 'v016-m1-secret-0123456789abcdef');
    const ch = repo1.createChannel({
      name: 'Primary Flash Node',
      providerPreset: 'deepseek-official',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-test-1',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat', 'openai-images'],
      tier: 2,
      sourceType: 'official_payg',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });
    const wallet = repo1.createMember({
      name: 'Team Alpha',
      totalCostLimitCny: 100,
    });
    const { record: key } = repo1.createApiKey({
      name: 'Alpha Key',
      memberId: wallet.id,
    });

    const now = Date.now();
    const twentyDaysAgo = now - 20 * DAY_MS;

    // Insert historical log at T - 20d
    db1.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, client_protocol, upstream_protocol,
          translated, request_model, upstream_model, stream, status_code, outcome,
          attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens,
          cache_write_tokens, output_tokens, request_units, cost_cny
        ) VALUES (?, ?, ?, ?, 'openai-chat', 'openai-chat', 0, 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 1, 200, 'success', 1, 0, 140, 600, 10000, 2000, 0, 5000, 1, 0.03)`,
      )
      .run('lg_hist_20d', twentyDaysAgo, key.id, ch.id);
    db1.close();

    // Simulate a pre-v9 (v8) database where hourly_stats was empty and user_version = 8
    const rawPre = new DatabaseSync(dbPath);
    rawPre.exec(
      'DROP TRIGGER IF EXISTS trg_request_logs_hourly_stats; DROP TABLE IF EXISTS hourly_stats; PRAGMA user_version = 8;',
    );
    rawPre.close();

    // Reopen -> runs migrateToV9 -> backfills hourly_stats + reinstalls trigger!
    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    expect(db2.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v016-m1-secret-0123456789abcdef',
    });
    const repo2 = new FlashRepository(db2, config.secret);
    const identity = new IdentityRepository(db2);
    const merchantPortal = new MerchantPortalRepository(db2, identity);
    const runtime = new RuntimeState(db2);
    const app = createApp({
      config,
      db: db2,
      repo: repo2,
      identity,
      runtime,
      merchantPortal,
      startedAt: now,
    });

    // Record a fresh multi-unit image request (n = 3 -> 3 * 0.28 = 0.84 CNY) via repo.insertRequestLog
    repo2.insertRequestLog({
      apiKeyId: key.id,
      channelId: ch.id,
      clientProtocol: 'openai-images',
      upstreamProtocol: 'openai-images',
      translated: false,
      requestModel: 'dall-e-3',
      upstreamModel: 'dall-e-3',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 420,
      durationMs: 450,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      requestUnits: 3,
    });

    const trendsBeforePrune = computeTrendsData(db2, 30, now);
    expect(trendsBeforePrune.totals.requests).toBe(2);
    const dalleModelRow = trendsBeforePrune.byModel.find(
      (m) => m.model === 'dall-e-3',
    );
    expect(dalleModelRow?.baselineCostCny).toBe(0.84);

    // Prune raw request_logs older than 14 days (deletes lg_hist_20d from request_logs!)
    const deletedCount = await repo2.pruneLogsOlderThanBatched(14);
    expect(deletedCount).toBe(1);

    // 30-day trends STILL retain the 20-day-old historical request, tokens, and costs via hourly_stats!
    const trendsAfterPrune = computeTrendsData(db2, 30, now);
    expect(trendsAfterPrune.totals.requests).toBe(2);
    expect(trendsAfterPrune.totals.totalTokens).toBe(15_000);
    expect(trendsAfterPrune.byChannel[0]?.requests).toBe(2);
    expect(trendsAfterPrune.byApiKey[0]?.requests).toBe(2);

    // GET /api/stats/hourly?hours=24 returns continuous 24 hourly buckets
    const adminUser = identity.getUserByUsername('admin')!;
    const { rawToken } = identity.createSession({ userId: adminUser.id });
    const opCookie = `flash_studio_session=${rawToken}`;
    const hourlyRes = await app.request(
      'http://127.0.0.1/api/stats/hourly?hours=24',
      { headers: { Cookie: opCookie } },
    );
    expect(hourlyRes.status).toBe(200);
    const hourlyBody = (await hourlyRes.json()) as {
      hours: number;
      points: Array<{ requests: number; costCny: number }>;
    };
    expect(hourlyBody.hours).toBe(24);
    expect(hourlyBody.points).toHaveLength(24);
    expect(hourlyBody.points[23]?.requests).toBe(1);
    expect(hourlyBody.points[23]?.costCny).toBe(0.84);
  });

  it('2. enforces SSRF-safe relative healthProbePath & expectedStatus rules and uses them in recovery prober, batch tester, and export/import', async () => {
    const seenPaths: string[] = [];
    const upstream = await startMockServer((req, res) => {
      seenPaths.push(req.url || '');
      if (req.url === '/custom-ping') {
        res.writeHead(204);
        res.end();
        return;
      }
      // Standard /v1/models fails with 500 on this private gateway
      res.writeHead(500);
      res.end('models endpoint unsupported');
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v016-probe-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'probe.sqlite');
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);
    const config = loadConfig({
      dataDir: dir,
      dbPath,
      secret: 'v016-probe-secret-0123456789abcdef',
    });
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState(db);
    const maintenance = new BackgroundMaintenance(db, repo, runtime);

    // Reject SSRF / traversal / invalid status specs
    expect(() =>
      repo.createChannel({
        name: 'Bad Full URL Probe',
        providerPreset: 'custom',
        baseUrl: `${upstream.baseUrl}/v1`,
        protocols: ['openai-chat'],
        healthProbePath: 'http://169.254.169.254/latest/meta-data',
      }),
    ).toThrow(InvalidChannelFieldError);
    expect(() =>
      repo.createChannel({
        name: 'Bad Protocol Relative Probe',
        providerPreset: 'custom',
        baseUrl: `${upstream.baseUrl}/v1`,
        protocols: ['openai-chat'],
        healthProbePath: '//evil.example.com/health',
      }),
    ).toThrow(InvalidChannelFieldError);
    expect(() =>
      repo.createChannel({
        name: 'Bad Traversal Probe',
        providerPreset: 'custom',
        baseUrl: `${upstream.baseUrl}/v1`,
        protocols: ['openai-chat'],
        healthProbePath: '/../secret',
      }),
    ).toThrow(InvalidChannelFieldError);
    expect(() =>
      repo.createChannel({
        name: 'Bad Expected Status',
        providerPreset: 'custom',
        baseUrl: `${upstream.baseUrl}/v1`,
        protocols: ['openai-chat'],
        healthProbeExpectedStatus: '200;DROP',
      }),
    ).toThrow(InvalidChannelFieldError);

    // Valid custom probe: /custom-ping returning 204 matched against "200, 204"
    const ch = repo.createChannel({
      name: 'Custom Probe Gateway',
      providerPreset: 'custom',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-custom',
      protocols: ['openai-chat'],
      healthProbePath: '/custom-ping',
      healthProbeExpectedStatus: '200, 204',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });
    expect(ch.healthProbePath).toBe('/custom-ping');
    expect(ch.healthProbeExpectedStatus).toBe('200,204');

    // Recovery probe hits /custom-ping (not /v1/models) and marks channel auto-recovered on 204!
    runtime.markFailure(ch.id, { statusCode: 502, error: 'transient' });
    const recRes = await maintenance.probeChannelRecovery(
      ch,
      Date.now() + 120_000,
    );
    expect(recRes.ok).toBe(true);
    expect(recRes.recovered).toBe(true);
    expect(recRes.statusCode).toBe(204);
    expect(seenPaths).toContain('/custom-ping');

    // Batch channel tester also honors custom probe path & expected status
    const batchRes = await executeBatchChannelTests({
      repo,
      actor: { mode: 'operator' },
      channelIds: [ch.id],
    });
    expect(batchRes.summary.passed).toBe(1);
    expect(batchRes.results[0]?.statusCode).toBe(204);

    // Export/import round-trip preserves healthProbePath & healthProbeExpectedStatus
    const identity2 = new IdentityRepository(db);
    const admin2 = identity2.getUserByUsername('admin')!;
    const { rawToken: opTok2 } = identity2.createSession({ userId: admin2.id });
    const app = createApp({
      config,
      db,
      repo,
      identity: identity2,
      runtime,
      startedAt: Date.now(),
    });
    const expRes = await app.request(
      'http://127.0.0.1/api/settings/export?includeSecrets=true',
      { headers: { Cookie: `flash_studio_session=${opTok2}` } },
    );
    expect(expRes.status).toBe(200);
    const bundle = (await expRes.json()) as {
      channels: Array<{
        healthProbePath: string;
        healthProbeExpectedStatus: string;
      }>;
    };
    expect(bundle.channels[0]?.healthProbePath).toBe('/custom-ping');
    expect(bundle.channels[0]?.healthProbeExpectedStatus).toBe('200,204');
  });
});
