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
import { AlertNotifier } from '../server/core/notifier.js';
import { buildRoutePlan } from '../server/core/router.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v06-'));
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

describe('v0.6.0 Adaptive P95 weight routing, per-key cost circuit-breaker & diagnostics', () => {
  it('downweights slow-P95 channels within the same tier while preserving sticky & tier priority', () => {
    const { db, repo, runtime } = setupApp();
    try {
      const slowT1 = repo.createChannel({
        name: 'Slow T1',
        providerPreset: 'custom',
        baseUrl: 'http://127.0.0.1:9991/v1',
        apiKey: 'k1',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
        weight: 120,
      });
      const fastT1 = repo.createChannel({
        name: 'Fast T1',
        providerPreset: 'custom',
        baseUrl: 'http://127.0.0.1:9992/v1',
        apiKey: 'k2',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
        weight: 100,
      });
      const fastT2 = repo.createChannel({
        name: 'Fast T2',
        providerPreset: 'deepseek-official',
        baseUrl: 'http://127.0.0.1:9993/v1',
        apiKey: 'k3',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 2,
        weight: 200,
      });

      const now = Date.now();
      for (const ms of [8000, 8500, 9000, 9500, 10000]) {
        runtime.recordChannelLatency(slowT1.id, ms, now);
      }
      for (const ms of [300, 350, 400, 420, 450]) {
        runtime.recordChannelLatency(fastT1.id, ms, now);
        runtime.recordChannelLatency(fastT2.id, ms, now);
      }

      const settings = db.getSystemSettings();
      const slowStats = runtime.getChannelRecentLatency(
        slowT1.id,
        settings.adaptiveRouting,
        now,
      );
      expect(slowStats.samples).toBe(5);
      expect(slowStats.p95Ms).toBeGreaterThanOrEqual(9000);
      expect(slowStats.adaptiveFactor).toBeLessThan(0.5);

      const channels = [slowT1, fastT1, fastT2];
      // Adaptive enabled: Fast T1 beats Slow T1 despite lower static weight (100 > 120 * ~0.35),
      // while both Tier 1 channels still outrank Tier 2!
      const planAdaptive = buildRoutePlan({
        channels,
        clientProtocol: 'openai-chat',
        runtime,
        fingerprint: 'fresh-session',
        requestModel: 'deepseek-v4.1-flash',
        settings,
        now,
      });
      expect(planAdaptive.candidates.map((c) => c.channel.id)).toEqual([
        fastT1.id,
        slowT1.id,
        fastT2.id,
      ]);

      // Sticky session on Slow T1 stays pinned to protect KV Cache
      runtime.setStickyChannel('sticky-session', slowT1.id, 1800, now);
      const planSticky = buildRoutePlan({
        channels,
        clientProtocol: 'openai-chat',
        runtime,
        fingerprint: 'sticky-session',
        requestModel: 'deepseek-v4.1-flash',
        settings,
        now,
      });
      expect(planSticky.candidates[0]?.channel.id).toBe(slowT1.id);
      expect(planSticky.candidates[0]?.stickyHit).toBe(true);

      // Disabling adaptive routing restores static weight ordering (Slow T1 weight 120 > Fast T1 weight 100)
      const disabledSettings = db.updateSystemSettings({
        adaptiveRouting: { ...settings.adaptiveRouting, enabled: false },
      });
      const planStatic = buildRoutePlan({
        channels,
        clientProtocol: 'openai-chat',
        runtime,
        fingerprint: 'fresh-session-2',
        requestModel: 'deepseek-v4.1-flash',
        settings: disabledSettings,
        now,
      });
      expect(planStatic.candidates[0]?.channel.id).toBe(slowT1.id);
    } finally {
      db.close();
    }
  });

  it('enforces per-key daily CNY cost hard circuit-breaker with 429 and releases when switched to soft', async () => {
    let upstreamHits = 0;
    const mockUpstream = await startMockServer((_req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });

    const { app, db, repo } = setupApp();
    try {
      const ch = repo.createChannel({
        name: 'Official Mock',
        providerPreset: 'deepseek-official',
        baseUrl: `${mockUpstream.url}/v1`,
        apiKey: 'upstream-key',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 2,
      });

      const createKeyResp = await app.request('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Hard Cost Key',
          dailyCostSoftLimitCny: 1.0,
          enforceDailyCostLimit: true,
        }),
      });
      expect(createKeyResp.status).toBe(201);
      const { key, plaintextKey } = (await createKeyResp.json()) as {
        key: { id: string; enforceDailyCostLimit: boolean };
        plaintextKey: string;
      };
      expect(key.enforceDailyCostLimit).toBe(true);

      // Seed logs exceeding ¥1.0 estimated cost today (even during off-peak 50% discount)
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
        ttftMs: 320,
        durationMs: 650,
        inputTokens: 1_500_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500_000,
      });

      // Hard limit active -> blocked with 429 before touching upstream
      const blockedResp = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(blockedResp.status).toBe(429);
      const blockedBody = await blockedResp.text();
      expect(blockedBody).toContain('Daily cost budget limit reached');
      expect(upstreamHits).toBe(0);

      // Switch to soft alert only -> request passes through to upstream
      const patchResp = await app.request(`/api/keys/${key.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enforceDailyCostLimit: false }),
      });
      expect(patchResp.status).toBe(200);

      const allowedResp = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi again' }],
        }),
      });
      expect(allowedResp.status).toBe(200);
      expect(upstreamHits).toBe(1);
    } finally {
      db.close();
    }
  });

  it('categorizes error causes, aggregates slow requests & exposes diagnostics in Magpie snapshot', async () => {
    const { app, db, repo } = setupApp();
    try {
      const ch = repo.createChannel({
        name: 'Diag Channel',
        providerPreset: 'custom',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'k-diag',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
      });

      const errorCases = [
        { statusCode: 429, outcome: 'error' as const, errorSummary: 'HTTP 429 rate limit' },
        { statusCode: 429, outcome: 'error' as const, errorSummary: 'Too many requests' },
        { statusCode: 401, outcome: 'error' as const, errorSummary: 'Invalid API key' },
        { statusCode: 504, outcome: 'error' as const, errorSummary: 'First-byte timeout' },
        { statusCode: 502, outcome: 'error' as const, errorSummary: 'Bad gateway' },
        { statusCode: 502, outcome: 'stream_interrupted' as const, errorSummary: 'Stream broken' },
        { statusCode: 400, outcome: 'error' as const, errorSummary: 'Invalid model parameter' },
      ];
      for (const e of errorCases) {
        repo.insertRequestLog({
          apiKeyId: null,
          channelId: ch.id,
          clientProtocol: 'openai-chat',
          upstreamProtocol: 'openai-chat',
          translated: false,
          requestModel: 'deepseek-v4.1-flash',
          upstreamModel: 'deepseek-v4.1-flash',
          stream: true,
          statusCode: e.statusCode,
          outcome: e.outcome,
          attempts: 1,
          stickyHit: false,
          ttftMs: null,
          durationMs: 300,
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          errorSummary: e.errorSummary,
        });
      }

      // 2 slow + 1 fast successful requests
      for (const ttftMs of [7500, 6200, 420]) {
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
          durationMs: ttftMs + 400,
          inputTokens: 1000,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
          outputTokens: 100,
        });
      }

      const diagResp = await app.request('/api/stats/diagnostics?days=7&slowMs=5000');
      expect(diagResp.status).toBe(200);
      const diag = (await diagResp.json()) as {
        totalRequests: number;
        totalErrors: number;
        errorCategories: Array<{ category: string; count: number }>;
        statusCodes: Array<{ statusCode: number; count: number }>;
        slowRequests: {
          thresholdMs: number;
          totalCount: number;
          topSlow: Array<{ ttftMs: number }>;
        };
      };

      expect(diag.totalRequests).toBe(10);
      expect(diag.totalErrors).toBe(7);
      const catCounts = new Map(
        diag.errorCategories.map((c) => [c.category, c.count]),
      );
      expect(catCounts.get('rate_limit')).toBe(2);
      expect(catCounts.get('auth_quota')).toBe(1);
      expect(catCounts.get('timeout')).toBe(1);
      expect(catCounts.get('upstream_5xx')).toBe(1);
      expect(catCounts.get('stream_interrupted')).toBe(1);
      expect(catCounts.get('client_4xx')).toBe(1);

      expect(diag.slowRequests.totalCount).toBe(2);
      expect(diag.slowRequests.topSlow[0]?.ttftMs).toBe(7500);
      expect(diag.slowRequests.topSlow[1]?.ttftMs).toBe(6200);

      // Magpie snapshot v3 exposes redacted diagnostics7d + channel adaptiveFactor
      const snapResp = await app.request('/api/stats/magpie-snapshot');
      expect(snapResp.status).toBe(200);
      const snap = (await snapResp.json()) as {
        schemaVersion: number;
        diagnostics7d: { totalErrors: number; slowCount: number };
        channels: Array<{ adaptiveFactor: number }>;
      };
      expect(snap.schemaVersion).toBe(3);
      expect(snap.diagnostics7d.totalErrors).toBe(7);
      expect(snap.diagnostics7d.slowCount).toBe(2);
      expect(snap.channels[0]?.adaptiveFactor).toBe(1);
    } finally {
      db.close();
    }
  });
});
