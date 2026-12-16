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
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  UsagePoller,
  buildOpenCodeUsageUrl,
} from '../server/core/usage-poller.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import {
  computeSavingsBreakdown,
  isBeijingOffPeak,
} from '../server/routes/stats.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v02-ops-'));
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
  const usagePoller = new UsagePoller(repo, runtime);
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    usagePoller,
    startedAt: Date.now(),
  });
  return { config, db, repo, runtime, usagePoller, app };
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

describe('v0.2.0 Ops, migration export/import, savings, prober & auth security', () => {
  it('supports redacted & full export, dry-run preview, and merge import preserving local keys', async () => {
    const { db, repo, app } = setupApp();
    repo.createChannel({
      name: 'Main OpenCode',
      providerPreset: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'secret-live-key-1234',
      upstreamModel: 'opencode-go/deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
      weight: 100,
    });

    // 1. Default export is redacted
    const expRes = await app.request('/api/settings/export');
    expect(expRes.status).toBe(200);
    const expJson = (await expRes.json()) as {
      redacted: boolean;
      channels: Array<{ name: string; apiKey: string; hasApiKey: boolean }>;
      settings: Record<string, unknown>;
    };
    expect(expJson.redacted).toBe(true);
    expect(expJson.channels[0].apiKey).toBe('');
    expect(expJson.channels[0].hasApiKey).toBe(true);

    // 2. Dry-run merge import with redacted key preserves existing key
    const dryRes = await app.request('/api/settings/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'merge',
        dryRun: true,
        bundle: {
          schemaVersion: 1,
          settings: { publicModelId: 'deepseek-v4.1-flash', stickyTtlSeconds: 2400 },
          channels: [
            {
              name: 'Main OpenCode',
              providerPreset: 'opencode-go',
              baseUrl: 'https://opencode.ai/zen/go/v1',
              apiKey: '',
              upstreamModel: 'opencode-go/deepseek-v4.1-flash',
              protocols: ['openai-chat'],
              tier: 1,
              weight: 150,
            },
            {
              name: 'New Backup',
              providerPreset: 'deepseek-official',
              baseUrl: 'https://api.deepseek.com',
              apiKey: 'sk-backup-999',
              upstreamModel: 'deepseek-chat',
              protocols: ['openai-chat'],
              tier: 2,
              weight: 80,
            },
          ],
        },
      }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson = (await dryRes.json()) as {
      summary: { toCreate: number; toUpdate: number; preservedKeys: number };
    };
    expect(dryJson.summary.toCreate).toBe(1);
    expect(dryJson.summary.toUpdate).toBe(1);
    expect(dryJson.summary.preservedKeys).toBe(1);

    // 3. Apply merge import and verify local encrypted key was preserved
    const impRes = await app.request('/api/settings/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'merge',
        dryRun: false,
        bundle: {
          schemaVersion: 1,
          settings: { stickyTtlSeconds: 2400 },
          channels: [
            {
              name: 'Main OpenCode',
              providerPreset: 'opencode-go',
              baseUrl: 'https://opencode.ai/zen/go/v1',
              apiKey: '',
              upstreamModel: 'opencode-go/deepseek-v4.1-flash',
              protocols: ['openai-chat'],
              tier: 1,
              weight: 150,
            },
            {
              name: 'New Backup',
              providerPreset: 'deepseek-official',
              baseUrl: 'https://api.deepseek.com',
              apiKey: 'sk-backup-999',
              upstreamModel: 'deepseek-chat',
              protocols: ['openai-chat'],
              tier: 2,
              weight: 80,
            },
          ],
        },
      }),
    });
    expect(impRes.status).toBe(200);
    const channels = repo.listChannels();
    expect(channels.length).toBe(2);
    const main = channels.find((c) => c.name === 'Main OpenCode')!;
    expect(main.apiKey).toBe('secret-live-key-1234');
    expect(main.weight).toBe(150);
    expect(db.getSystemSettings().stickyTtlSeconds).toBe(2400);
    db.close();
  });

  it('calculates Beijing off-peak windows and cache + monthly savings accurately', () => {
    // 2026-12-01 02:00 Beijing = 2026-11-30 18:00 UTC -> off-peak
    const offPeakMs = Date.UTC(2026, 10, 30, 18, 0, 0);
    // 2026-12-01 14:00 Beijing = 2026-12-01 06:00 UTC -> peak
    const peakMs = Date.UTC(2026, 11, 1, 6, 0, 0);
    expect(isBeijingOffPeak(offPeakMs)).toBe(true);
    expect(isBeijingOffPeak(peakMs)).toBe(false);

    const breakdown = computeSavingsBreakdown([
      {
        createdAt: peakMs,
        inputTokens: 1_000_000,
        cacheReadTokens: 800_000,
        outputTokens: 100_000,
        tier: 1, // monthly subscription
      },
      {
        createdAt: offPeakMs,
        inputTokens: 1_000_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        tier: 2, // PAYG during off-peak (50% off -> 0.5 CNY)
      },
    ]);

    // Baseline: (1M*1 + 0.1M*4) + (1M*1) = 1.4 + 1.0 = 2.4 CNY
    expect(breakdown.baselineCostCny).toBeCloseTo(2.4, 3);
    // Cache saved on sample 1: 0.8M * (1 - 0.02) = 0.784 CNY
    expect(breakdown.cacheSavedCny).toBeCloseTo(0.784, 3);
    // Off-peak saved on sample 2: 0.5 CNY
    expect(breakdown.offPeakSavedCny).toBeCloseTo(0.5, 3);
    // Monthly saved on sample 1: (0.2 + 0.016 + 0.4) = 0.616 CNY
    expect(breakdown.monthlySavedCny).toBeCloseTo(0.616, 3);
    // Actual PAYG cost on sample 2: 0.5 CNY
    expect(breakdown.estimatedPaygCostCny).toBeCloseTo(0.5, 3);
    // Total saved: 2.4 - 0.5 = 1.9 CNY
    expect(breakdown.totalSavedCny).toBeCloseTo(1.9, 3);
    expect(breakdown.offPeakRequestRatio).toBe(0.5);
  });

  it('auto-recovers expired failed channels via low-frequency recovery probe', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }] }));
    });

    const { db, repo, runtime } = setupApp();
    const ch = repo.createChannel({
      name: 'Recoverable Channel',
      providerPreset: 'custom',
      baseUrl: mock.url,
      apiKey: 'k1',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
    });

    const t0 = Date.now() - 60_000;
    runtime.markFailure(ch.id, {
      statusCode: 429,
      error: 'Rate limited',
      retryAfterMs: 10_000,
      now: t0,
    });
    expect(runtime.isInCooldown(ch.id, Date.now())).toBe(false);
    expect(runtime.getExpiredFailedChannelIds(Date.now())).toContain(ch.id);

    const maintenance = new BackgroundMaintenance(db, repo, runtime);
    const results = await maintenance.runRecoveryProbePass(Date.now());
    expect(results.length).toBe(1);
    expect(results[0].ok).toBe(true);
    expect(results[0].recovered).toBe(true);

    const snap = runtime.getChannelSnapshot(ch.id);
    expect(snap.consecutiveFailures).toBe(0);
    expect(snap.probe?.lastProbeOk).toBe(true);
    expect(snap.probe?.autoRecoveredAt).not.toBeNull();
    db.close();
  });

  it('preserves previous OpenCode Go quota meters on transient fetch failure and supports reverse-proxy prefixes', async () => {
    expect(
      buildOpenCodeUsageUrl({
        baseUrl: 'https://proxy.example.com/team/zen/go/v1',
      }),
    ).toBe('https://proxy.example.com/team/inference/go/v1/usage');

    let failUsage = false;
    const mock = await startMockServer((_req, res) => {
      if (failUsage) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Temporary gateway blip' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          usage: {
            rolling: { status: 'ok', percent: 91, resetsAt: null },
            weekly: { status: 'ok', percent: 40, resetsAt: null },
            monthly: { status: 'ok', percent: 25, resetsAt: null },
          },
        }),
      );
    });

    const { db, repo, runtime, usagePoller } = setupApp();
    const ch = repo.createChannel({
      name: 'OpenCode Proxy',
      providerPreset: 'opencode-go',
      baseUrl: `${mock.url}/zen/go/v1`,
      apiKey: 'oc-key',
      upstreamModel: 'opencode-go/deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      quotaGuardPercent: 85,
    });

    await usagePoller.refreshChannel(ch);
    expect(runtime.evaluateQuotaGuard(ch.id, 85).guarded).toBe(true);

    // Transient failure should preserve 91% meter so guard stays active
    failUsage = true;
    const afterBlip = await usagePoller.refreshChannel(ch);
    expect(afterBlip?.error).toContain('502');
    expect(afterBlip?.rolling?.percent).toBe(91);
    expect(runtime.evaluateQuotaGuard(ch.id, 85).guarded).toBe(true);
    db.close();
  });

  it('rate-limits brute-force logins and invalidates old session cookies after password change', async () => {
    const { db, app } = setupApp();

    // Set initial admin password (loopback bypass enabled)
    const setRes = await app.request('/api/auth/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ newPassword: 'password-one' }),
    });
    expect(setRes.status).toBe(200);
    const cookie1 = setRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie1).toContain('flash_studio_session=');

    // Cookie 1 works before password change
    const me1 = await app.request('/api/auth/me', {
      headers: { cookie: cookie1 },
    });
    expect(((await me1.json()) as { authenticated: boolean }).authenticated).toBe(
      true,
    );

    // Change password -> cookie 1 must become invalid
    const changeRes = await app.request('/api/auth/password', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookie1,
      },
      body: JSON.stringify({
        currentPassword: 'password-one',
        newPassword: 'password-two',
      }),
    });
    expect(changeRes.status).toBe(200);
    const cookie2 = changeRes.headers.get('set-cookie')?.split(';')[0] ?? '';

    const meOld = await app.request('/api/auth/me', {
      headers: { cookie: cookie1 },
    });
    expect(((await meOld.json()) as { authenticated: boolean }).authenticated).toBe(
      false,
    );
    const meNew = await app.request('/api/auth/me', {
      headers: { cookie: cookie2 },
    });
    expect(((await meNew.json()) as { authenticated: boolean }).authenticated).toBe(
      true,
    );

    // Brute-force login from an IP triggers 429 after 8 failures
    for (let i = 0; i < 8; i++) {
      const bad = await app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.9',
        },
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      expect(bad.status).toBe(401);
    }
    const throttled = await app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.9',
      },
      body: JSON.stringify({ password: 'password-two' }),
    });
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThan(0);
    db.close();
  });
});
