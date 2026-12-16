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
import { computeSavingsBreakdown } from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  getBeijingDateKey,
  getBeijingDayStartMs,
  getBeijingHHMM,
} from '../server/core/time.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v04-'));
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

describe('v0.4.0 Multi-model pricing, trends, CSV export, daily digest & Magpie integration', () => {
  it('computes Beijing UTC+8 natural day boundaries consistently', () => {
    // 2026-12-03T00:30:00+08:00 === 2026-12-02T16:30:00Z
    const ts = Date.parse('2026-12-02T16:30:00Z');
    expect(getBeijingDateKey(ts)).toBe('2026-12-03');
    expect(getBeijingHHMM(ts)).toBe('00:30');
    expect(getBeijingDayStartMs(ts)).toBe(Date.parse('2026-12-02T16:00:00Z'));

    // 2026-12-02T23:59:00+08:00 === 2026-12-02T15:59:00Z
    const prev = Date.parse('2026-12-02T15:59:00Z');
    expect(getBeijingDateKey(prev)).toBe('2026-12-02');
    expect(getBeijingHHMM(prev)).toBe('23:59');
  });

  it('applies custom multi-model pricing rules and produces byModel breakdown', () => {
    // Peak hour in Beijing: 14:00+08:00 === 06:00Z
    const peakTs = Date.parse('2026-12-03T06:00:00Z');
    const breakdown = computeSavingsBreakdown(
      [
        {
          createdAt: peakTs,
          inputTokens: 1_000_000,
          cacheReadTokens: 500_000,
          outputTokens: 250_000,
          tier: 1,
          requestModel: 'deepseek-v4.1-flash',
        },
        {
          createdAt: peakTs,
          inputTokens: 1_000_000,
          cacheReadTokens: 0,
          outputTokens: 500_000,
          tier: 2,
          requestModel: 'deepseek-v4-pro',
        },
      ],
      [
        {
          pattern: '*flash*',
          label: 'Flash',
          inputPerM: 1,
          cacheReadPerM: 0.02,
          outputPerM: 4,
          offPeakDiscount: true,
        },
        {
          pattern: '*pro*',
          label: 'Pro',
          inputPerM: 10,
          cacheReadPerM: 2,
          outputPerM: 30,
          offPeakDiscount: false,
        },
      ],
    );

    // Flash baseline: 1*1 + 0.25*4 = 2.0 CNY, Tier 1 -> payg 0, saved 2.0
    // Pro baseline: 1*10 + 0.5*30 = 25.0 CNY, Tier 2 -> payg 25.0, saved 0
    expect(breakdown.baselineCostCny).toBe(27);
    expect(breakdown.estimatedPaygCostCny).toBe(25);
    expect(breakdown.totalSavedCny).toBe(2);
    expect(breakdown.byModel).toHaveLength(2);
    expect(breakdown.byModel[0].model).toBe('deepseek-v4-pro');
    expect(breakdown.byModel[0].pricingLabel).toBe('Pro');
    expect(breakdown.byModel[1].model).toBe('deepseek-v4.1-flash');
    expect(breakdown.byModel[1].totalSavedCny).toBe(2);
  });

  it('exposes magpie-local preset and supports creating a Magpie upstream channel', async () => {
    const { app, db } = setupApp();

    const presetsRes = await app.request('/api/presets');
    expect(presetsRes.status).toBe(200);
    const presetsJson = (await presetsRes.json()) as {
      presets: Array<{ id: string; defaultBaseUrl: string; defaultAuthType: string }>;
    };
    const magpiePreset = presetsJson.presets.find((p) => p.id === 'magpie-local');
    expect(magpiePreset).toBeDefined();
    expect(magpiePreset?.defaultBaseUrl).toBe('http://127.0.0.1:3425');
    expect(magpiePreset?.defaultAuthType).toBe('none');

    const createRes = await app.request('/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Magpie 本机兜底',
        providerPreset: 'magpie-local',
        providerLabel: 'Magpie',
        baseUrl: 'http://127.0.0.1:3425',
        authType: 'none',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat', 'anthropic', 'openai-responses'],
        tier: 2,
        allowPrivateTarget: true,
      }),
    });
    expect(createRes.status).toBe(201);
    db.close();
  });

  it('returns multi-day trends, redacted Magpie snapshot, and safe BOM CSV export', async () => {
    const { app, db, repo } = setupApp();

    const ch1 = repo.createChannel({
      name: 'Go 主池',
      providerPreset: 'opencode-go',
      providerLabel: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'super-secret-upstream-key-999',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat', 'anthropic'],
      tier: 1,
    });
    const key1 = repo.createApiKey({ name: '研发团队 A' });

    db.updateSystemSettings({
      webhook: {
        enabled: true,
        provider: 'generic',
        url: 'https://secret-webhook.example.com/hook/token-xyz',
        telegramChatId: '',
        minIntervalSec: 60,
        events: {
          allUnavailable: true,
          fallbackTier: true,
          channelCooldown: false,
          quotaGuard: true,
        },
      },
    });

    repo.insertRequestLog({
      apiKeyId: key1.record.id,
      channelId: ch1.id,
      clientProtocol: 'anthropic',
      upstreamProtocol: 'anthropic',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: true,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: true,
      ttftMs: 420,
      durationMs: 1200,
      inputTokens: 100_000,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 0,
      outputTokens: 20_000,
      errorSummary: '',
    });

    repo.insertRequestLog({
      apiKeyId: key1.record.id,
      channelId: ch1.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4-pro',
      upstreamModel: 'deepseek-v4-pro',
      stream: false,
      statusCode: 500,
      outcome: 'error',
      attempts: 1,
      stickyHit: false,
      ttftMs: null,
      durationMs: 300,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      errorSummary: '=HYPERLINK("http://evil.test","boom")',
    });

    // 1. Trends endpoint
    const trendsRes = await app.request('/api/stats/trends?days=7');
    expect(trendsRes.status).toBe(200);
    const trends = (await trendsRes.json()) as {
      days: number;
      daily: Array<{ requests: number }>;
      byChannel: Array<{ channelName: string; requests: number }>;
      byApiKey: Array<{ apiKeyName: string; requests: number }>;
      byModel: Array<{ model: string; requests: number }>;
      totals: { requests: number; totalSavedCny: number };
    };
    expect(trends.days).toBe(7);
    expect(trends.daily).toHaveLength(7);
    expect(trends.totals.requests).toBe(2);
    expect(trends.totals.totalSavedCny).toBeGreaterThan(0);
    expect(trends.byChannel[0].channelName).toBe('Go 主池');
    expect(trends.byApiKey[0].apiKeyName).toBe('研发团队 A');
    expect(trends.byModel[0].model).toBe('deepseek-v4.1-flash');

    // 2. Redacted Magpie snapshot
    const snapRes = await app.request('/api/stats/magpie-snapshot');
    expect(snapRes.status).toBe(200);
    const snapText = await snapRes.text();
    expect(snapText).not.toContain('super-secret-upstream-key-999');
    expect(snapText).not.toContain('secret-webhook.example.com');
    expect(snapText).not.toContain(key1.plaintextKey);
    const snapJson = JSON.parse(snapText) as {
      redacted: boolean;
      daily7d: unknown[];
      channels: Array<{ name: string }>;
    };
    expect(snapJson.redacted).toBe(true);
    expect(snapJson.daily7d).toHaveLength(7);
    expect(snapJson.channels[0].name).toBe('Go 主池');

    // 3. CSV export with BOM & formula neutralization
    const csvRes = await app.request('/api/logs/export.csv');
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    const csvBuf = new Uint8Array(await csvRes.arrayBuffer());
    expect(Array.from(csvBuf.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csvText = new TextDecoder('utf-8').decode(csvBuf);
    expect(csvText).toContain('时间(北京时间)');
    expect(csvText).toContain('研发团队 A');
    // Formula injection cell must be neutralized with leading single quote
    expect(csvText).toContain("'=HYPERLINK");

    db.close();
  });

  it('tracks webhook delivery status and dispatches daily digest once per Beijing day', async () => {
    const received: Array<Record<string, unknown>> = [];
    const hookServer = await startMockServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    const { app, db, repo, runtime, notifier } = setupApp();

    // Update webhook & dailyReport via API
    const patchRes = await app.request('/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        webhook: {
          enabled: true,
          provider: 'generic',
          url: hookServer.url,
          minIntervalSec: 10,
        },
        dailyReport: {
          enabled: true,
          timeHHMM: '09:00',
        },
      }),
    });
    expect(patchRes.status).toBe(200);

    // Dry-run preview does not hit webhook
    const previewRes = await app.request('/api/settings/daily-report/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      ok: boolean;
      dryRun: boolean;
      summary: { title: string; message: string };
    };
    expect(previewJson.ok).toBe(true);
    expect(previewJson.dryRun).toBe(true);
    expect(previewJson.summary.title).toContain('每日健康巡检日报');
    expect(received).toHaveLength(0);

    // Scheduled check before 09:00 Beijing time (08:30+08 = 00:30Z) -> skipped
    const maintenance = new BackgroundMaintenance(db, repo, runtime, notifier);
    const earlySent = await maintenance.runDailyReportCheck(
      Date.parse('2026-12-03T00:30:00Z'),
    );
    expect(earlySent).toBe(false);
    expect(received).toHaveLength(0);

    // Scheduled check at 09:05 Beijing time (01:05Z) -> sent once
    const firstSent = await maintenance.runDailyReportCheck(
      Date.parse('2026-12-03T01:05:00Z'),
    );
    expect(firstSent).toBe(true);
    expect(received).toHaveLength(1);
    expect(received[0].event).toBe('daily_report');

    // Second check same Beijing day -> deduplicated by lastSentDate
    const secondSent = await maintenance.runDailyReportCheck(
      Date.parse('2026-12-03T03:00:00Z'),
    );
    expect(secondSent).toBe(false);
    expect(received).toHaveLength(1);

    // Last delivery status is exposed on GET /api/settings
    const getSettingsRes = await app.request('/api/settings');
    const settingsJson = (await getSettingsRes.json()) as {
      settings: { dailyReport: { lastSentDate: string } };
      webhookDelivery: { ok: boolean; event: string; statusCode: number } | null;
    };
    expect(settingsJson.settings.dailyReport.lastSentDate).toBe('2026-12-03');
    expect(settingsJson.webhookDelivery?.ok).toBe(true);
    expect(settingsJson.webhookDelivery?.event).toBe('daily_report');
    expect(settingsJson.webhookDelivery?.statusCode).toBe(200);

    db.close();
  });
});
