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
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { AlertNotifier } from '../server/core/notifier.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { computeLatencyPercentiles } from '../server/routes/stats.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v05-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to get mock server address');
  }
  return { url: __regMockOrigin(`http://127.0.0.1:${addr.port}`), server };
}

function setupApp() {
  const dataDir = createTempDir();
  const config = loadConfig({ dataDir, allowInProcessLoopback: true });
  const db = new FlashDatabase(config.dbPath);
  const repo = new FlashRepository(db, config.secret);
  const runtime = new RuntimeState();
  const notifier = new AlertNotifier(db);
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    notifier,
    startedAt: Date.now(),
  });
  return { config, db, repo, runtime, notifier, app };
}

afterEach(async () => {
  __clearMockOrigins();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.5.0 Latency percentiles, budget/error-rate alerts, Magpie sync & Webhook resilience', () => {
  it('computes P50/P95/P99 latency percentiles accurately across overview, trends & snapshot', async () => {
    expect(computeLatencyPercentiles([])).toEqual({
      p50: null,
      p95: null,
      p99: null,
    });
    expect(computeLatencyPercentiles([420])).toEqual({
      p50: 420,
      p95: 420,
      p99: 420,
    });

    const pct = computeLatencyPercentiles([
      100, 200, 300, 400, 500, 600, 700, 800, 900, 10000,
    ]);
    expect(pct.p50).toBe(550);
    expect(pct.p95).toBeGreaterThanOrEqual(5000);
    expect(pct.p99).toBeGreaterThanOrEqual(pct.p95!);

    const { app, repo, db } = setupApp();
    try {
      const ch = repo.createChannel({
        name: 'SlowTail Channel',
        providerPreset: 'custom',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'secret-test',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
      });

      const samples = [200, 250, 300, 350, 400, 450, 500, 600, 800, 7200];
      for (const ttftMs of samples) {
        repo.insertRequestLog({
          apiKeyId: null,
          channelId: ch.id,
          clientProtocol: 'openai-chat',
          upstreamProtocol: 'openai-chat',
          translated: false,
          requestModel: 'deepseek-v4.1-flash',
          upstreamModel: 'deepseek-v4.1-flash',
          stream: true,
          statusCode: 200,
          outcome: 'success',
          attempts: 1,
          stickyHit: false,
          ttftMs,
          durationMs: ttftMs + 200,
          inputTokens: 1000,
          cacheReadTokens: 500,
          cacheWriteTokens: 0,
          outputTokens: 100,
        });
      }

      const ovResp = await app.request('/api/stats/overview');
      expect(ovResp.status).toBe(200);
      const ov = (await ovResp.json()) as {
        today: { p50TtftMs: number; p95TtftMs: number; p99TtftMs: number };
        channels: Array<{ window5h: { p95TtftMs: number } }>;
      };
      expect(ov.today.p50TtftMs).toBe(425);
      expect(ov.today.p95TtftMs).toBeGreaterThan(4000);
      expect(ov.today.p99TtftMs).toBeGreaterThanOrEqual(ov.today.p95TtftMs);
      expect(ov.channels[0]?.window5h.p95TtftMs).toBe(ov.today.p95TtftMs);

      const trResp = await app.request('/api/stats/trends?days=7');
      expect(trResp.status).toBe(200);
      const tr = (await trResp.json()) as {
        totals: { p50TtftMs: number; p95TtftMs: number; p99TtftMs: number };
        byChannel: Array<{ p50TtftMs: number; p95TtftMs: number; p99TtftMs: number }>;
      };
      expect(tr.totals.p50TtftMs).toBe(425);
      expect(tr.byChannel[0]?.p95TtftMs).toBe(ov.today.p95TtftMs);
    } finally {
      db.close();
    }
  });

  it('triggers deduplicated per-key budget alerts and channel error-rate alerts', async () => {
    const received: Array<Record<string, unknown>> = [];
    const mockWebhook = await startMockServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    const { app, db, repo, runtime, notifier } = setupApp();
    try {
      db.updateSystemSettings({
        webhook: {
          enabled: true,
          provider: 'generic',
          url: mockWebhook.url,
          telegramChatId: '',
          minIntervalSec: 600,
          events: {
            allUnavailable: true,
            fallbackTier: true,
            channelCooldown: false,
            quotaGuard: true,
            budgetAlert: true,
            channelErrorRate: true,
          },
        },
        alertThresholds: {
          keyDailyCostCny: null,
          channelErrorRatePercent: 30,
          channelErrorWindowMin: 60,
          channelErrorMinSamples: 5,
        },
      });

      const ch = repo.createChannel({
        name: 'Flaky Tier2',
        providerPreset: 'deepseek-official',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'secret-key',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 2,
      });

      const keyCreateResp = await app.request('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Budget Key',
          dailyCostSoftLimitCny: 2.0,
        }),
      });
      expect(keyCreateResp.status).toBe(201);
      const { key } = (await keyCreateResp.json()) as {
        key: { id: string; dailyCostSoftLimitCny: number };
      };
      expect(key.dailyCostSoftLimitCny).toBe(2);

      // Insert 3 high-token requests (at least ¥4 baseline / >= ¥2 even in off-peak 50%)
      for (let i = 0; i < 3; i++) {
        repo.insertRequestLog({
          apiKeyId: key.id,
          channelId: ch.id,
          clientProtocol: 'openai-chat',
          upstreamProtocol: 'openai-chat',
          translated: false,
          requestModel: 'deepseek-v4.1-flash',
          upstreamModel: 'deepseek-v4.1-flash',
          stream: false,
          statusCode: 200,
          outcome: 'success',
          attempts: 1,
          stickyHit: false,
          ttftMs: 400,
          durationMs: 900,
          inputTokens: 1_000_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 500_000,
        });
      }
      // Insert 3 error logs -> total 6 requests, 50% error rate >= 30% & >= 5 samples
      for (let i = 0; i < 3; i++) {
        repo.insertRequestLog({
          apiKeyId: key.id,
          channelId: ch.id,
          clientProtocol: 'openai-chat',
          upstreamProtocol: 'openai-chat',
          translated: false,
          requestModel: 'deepseek-v4.1-flash',
          upstreamModel: 'deepseek-v4.1-flash',
          stream: false,
          statusCode: 502,
          outcome: 'error',
          attempts: 1,
          stickyHit: false,
          ttftMs: null,
          durationMs: 250,
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          errorSummary: 'Upstream 502',
        });
      }

      // Check key view exposes todayEstimatedCostCny
      const keysResp = await app.request('/api/keys');
      const keysData = (await keysResp.json()) as {
        keys: Array<{ id: string; todayEstimatedCostCny: number }>;
      };
      const found = keysData.keys.find((k) => k.id === key.id);
      expect(found?.todayEstimatedCostCny).toBeGreaterThanOrEqual(2);

      const maintenance = new BackgroundMaintenance(db, repo, runtime, notifier);
      const now = Date.now();
      const first = maintenance.runThresholdAlertCheck(now);
      expect(first.budgetAlerts).toBe(1);
      expect(first.channelErrorAlerts).toBe(1);

      // Immediate second check is deduplicated (0 new alerts)
      const second = maintenance.runThresholdAlertCheck(now + 60_000);
      expect(second.budgetAlerts).toBe(0);
      expect(second.channelErrorAlerts).toBe(0);

      // Wait briefly for async fire-and-forget webhook posts to land
      await new Promise((r) => setTimeout(r, 120));
      const events = received.map((p) => p.event);
      expect(events).toContain('budget_alert');
      expect(events).toContain('channel_error_rate');
    } finally {
      db.close();
    }
  });

  it('atomically syncs redacted Magpie snapshot to disk and respects periodic sync interval', async () => {
    const { app, config, db, repo, runtime, notifier } = setupApp();
    try {
      repo.createChannel({
        name: 'Secret Provider',
        providerPreset: 'custom',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'sk-super-secret-value-999',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
      });

      const syncResp = await app.request('/api/stats/magpie-snapshot/sync', {
        method: 'POST',
      });
      expect(syncResp.status).toBe(200);
      const syncData = (await syncResp.json()) as {
        ok: boolean;
        filePath: string;
        bytes: number;
        syncedAt: number;
      };
      expect(syncData.ok).toBe(true);
      expect(syncData.bytes).toBeGreaterThan(100);
      expect(fs.existsSync(syncData.filePath)).toBe(true);

      const rawText = fs.readFileSync(syncData.filePath, 'utf8');
      expect(rawText).not.toContain('sk-super-secret-value-999');
      const parsed = JSON.parse(rawText) as {
        schemaVersion: number;
        redacted: boolean;
        service: string;
      };
      expect(parsed.service).toBe('flash-studio');
      expect(parsed.redacted).toBe(true);
      expect(parsed.schemaVersion).toBeGreaterThanOrEqual(2);

      // Periodic sync check honors intervalMin
      db.updateSystemSettings({
        magpieSync: {
          enabled: true,
          intervalMin: 15,
          lastSyncedAt: syncData.syncedAt,
        },
      });
      const maintenance = new BackgroundMaintenance(
        db,
        repo,
        runtime,
        notifier,
        config.dataDir,
      );
      expect(maintenance.runMagpieSyncCheck(syncData.syncedAt + 5 * 60_000)).toBe(
        false,
      );
      expect(maintenance.runMagpieSyncCheck(syncData.syncedAt + 16 * 60_000)).toBe(
        true,
      );
    } finally {
      db.close();
    }
  });

  it('backs off failed daily report retries (B1) and persists last 10 webhook deliveries (B2)', async () => {
    let webhookHits = 0;
    let shouldFail = true;
    const mockWebhook = await startMockServer((_req, res) => {
      webhookHits += 1;
      res.writeHead(shouldFail ? 500 : 200, { 'content-type': 'text/plain' });
      res.end(shouldFail ? 'downstream down' : 'ok');
    });

    const { app, db, repo, runtime, notifier } = setupApp();
    try {
      db.updateSystemSettings({
        webhook: {
          enabled: true,
          provider: 'generic',
          url: mockWebhook.url,
          telegramChatId: '',
          minIntervalSec: 10,
          events: {
            allUnavailable: true,
            fallbackTier: true,
            channelCooldown: false,
            quotaGuard: true,
            budgetAlert: true,
            channelErrorRate: true,
          },
        },
        dailyReport: {
          enabled: true,
          timeHHMM: '08:00',
          lastSentDate: '',
        },
      });

      const maintenance = new BackgroundMaintenance(db, repo, runtime, notifier);
      // 2026-12-03 09:00:00 Beijing === 2026-12-03T01:00:00Z
      const t0 = Date.parse('2026-12-03T01:00:00Z');

      // Attempt 1 fails
      expect(await maintenance.runDailyReportCheck(t0)).toBe(false);
      expect(webhookHits).toBe(1);

      // 1 minute later -> blocked by 15-minute backoff
      expect(await maintenance.runDailyReportCheck(t0 + 60_000)).toBe(false);
      expect(webhookHits).toBe(1);

      // 16 minutes later -> Attempt 2 fails
      expect(await maintenance.runDailyReportCheck(t0 + 16 * 60_000)).toBe(false);
      expect(webhookHits).toBe(2);

      // 32 minutes later -> Attempt 3 fails (max 3/day reached)
      expect(await maintenance.runDailyReportCheck(t0 + 32 * 60_000)).toBe(false);
      expect(webhookHits).toBe(3);

      // 60 minutes later -> still capped for today
      expect(await maintenance.runDailyReportCheck(t0 + 60 * 60_000)).toBe(false);
      expect(webhookHits).toBe(3);

      // B2: Trigger 10 more test deliveries (succeeding) to verify persistence & 10-entry cap
      shouldFail = false;
      for (let i = 0; i < 10; i++) {
        await notifier.sendTest();
      }

      // Fresh AlertNotifier instance reloads persisted history from SQLite
      const reloadedNotifier = new AlertNotifier(db);
      const history = reloadedNotifier.getDeliveryHistory();
      expect(history.length).toBe(10);
      expect(history[0]?.ok).toBe(true);

      const settingsResp = await app.request('/api/settings');
      expect(settingsResp.status).toBe(200);
      const settingsJson = (await settingsResp.json()) as {
        webhookDeliveryHistory: unknown[];
      };
      expect(settingsJson.webhookDeliveryHistory.length).toBe(10);
    } finally {
      db.close();
    }
  });
});
