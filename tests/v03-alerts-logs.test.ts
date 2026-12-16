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
import {
  AlertNotifier,
  buildWebhookRequestBody,
} from '../server/core/notifier.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v03-ops-'));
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

describe('v0.3.0 Webhooks, multi-hop attempt traces, log search & playground', () => {
  it('formats webhook payloads, deduplicates alerts, redacts export URL, and tests endpoint', async () => {
    const feishuBody = buildWebhookRequestBody(
      { provider: 'feishu', telegramChatId: '' },
      { event: 'all_unavailable', title: 'T', message: 'M' },
      '2026-12-01T00:00:00Z',
    );
    expect(feishuBody.msg_type).toBe('text');

    const dingBody = buildWebhookRequestBody(
      { provider: 'dingtalk', telegramChatId: '' },
      { event: 'all_unavailable', title: 'T', message: 'M' },
      '2026-12-01T00:00:00Z',
    );
    expect(dingBody.msgtype).toBe('text');

    const tgBody = buildWebhookRequestBody(
      { provider: 'telegram', telegramChatId: '-100123' },
      { event: 'all_unavailable', title: 'T', message: 'M' },
      '2026-12-01T00:00:00Z',
    );
    expect(tgBody.chat_id).toBe('-100123');

    const received: Array<Record<string, unknown>> = [];
    const hookServer = await startMockServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) {
        chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      }
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    const { db, notifier, app } = setupApp();
    const patchRes = await app.request('/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        webhook: {
          enabled: true,
          provider: 'generic',
          url: `${hookServer.url}/hook?token=secret-abc`,
          minIntervalSec: 300,
          events: { allUnavailable: true, fallbackTier: true },
        },
      }),
    });
    expect(patchRes.status).toBe(200);

    // Export redacted must blank webhook.url
    const expRes = await app.request('/api/settings/export');
    const expJson = (await expRes.json()) as {
      settings: { webhook: { url: string; hasWebhookUrl: boolean } };
    };
    expect(expJson.settings.webhook.url).toBe('');
    expect(expJson.settings.webhook.hasWebhookUrl).toBe(true);

    // Test endpoint hits webhook directly
    const testRes = await app.request('/api/settings/webhook-test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const testJson = (await testRes.json()) as { ok: boolean; statusCode: number };
    expect(testJson.ok).toBe(true);
    expect(testJson.statusCode).toBe(200);

    // Deduplication within minIntervalSec
    const now = Date.now();
    expect(
      notifier.notify(
        {
          event: 'fallback_tier',
          title: 'Fallback',
          message: 'Switched to tier 2',
          dedupeKey: 'fb:1',
        },
        now,
      ),
    ).toBe(true);
    expect(
      notifier.notify(
        {
          event: 'fallback_tier',
          title: 'Fallback',
          message: 'Switched to tier 2 again',
          dedupeKey: 'fb:1',
        },
        now + 5_000,
      ),
    ).toBe(false);

    // Wait briefly for async fire-and-forget dispatch
    await new Promise((r) => setTimeout(r, 80));
    expect(received.length).toBeGreaterThanOrEqual(2);
    db.close();
  });

  it('records multi-hop attempt traces, supports log search/range, and runs full-route playground', async () => {
    const failingTier1 = await startMockServer((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Quota burst exceeded' } }));
    });
    const okTier2 = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'ok2',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'OK from backup' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }),
      );
    });

    const { db, repo, app } = setupApp();
    repo.createChannel({
      name: 'Primary Go',
      providerPreset: 'opencode-go',
      baseUrl: failingTier1.url,
      apiKey: 'k1',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
    });
    repo.createChannel({
      name: 'Official Backup',
      providerPreset: 'deepseek-official',
      baseUrl: okTier2.url,
      apiKey: 'k2',
      upstreamModel: 'deepseek-flash',
      protocols: ['openai-chat'],
      tier: 2,
    });

    // Playground run traverses Tier 1 (429) -> Tier 2 (200) and returns attemptTrace
    const playRes = await app.request('/api/playground/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        protocol: 'anthropic',
        prompt: 'Reply OK',
      }),
    });
    expect(playRes.status).toBe(200);
    const playJson = (await playRes.json()) as {
      ok: boolean;
      channelName: string;
      translated: boolean;
      attempts: number;
      replyPreview: string;
      attemptTrace: Array<{
        attempt: number;
        channelName: string;
        statusCode: number;
        ok: boolean;
      }>;
    };
    expect(playJson.ok).toBe(true);
    expect(playJson.channelName).toBe('Official Backup');
    expect(playJson.translated).toBe(true);
    expect(playJson.attempts).toBe(2);
    expect(playJson.replyPreview).toContain('OK from backup');
    expect(playJson.attemptTrace.length).toBe(2);
    expect(playJson.attemptTrace[0].channelName).toBe('Primary Go');
    expect(playJson.attemptTrace[0].statusCode).toBe(429);
    expect(playJson.attemptTrace[1].channelName).toBe('Official Backup');
    expect(playJson.attemptTrace[1].ok).toBe(true);

    // Logs endpoint returns persisted attemptTrace and supports q + range filters
    const logsRes = await app.request(
      '/api/logs?q=deepseek-flash&range=1h&limit=10',
    );
    expect(logsRes.status).toBe(200);
    const logsJson = (await logsRes.json()) as {
      total: number;
      items: Array<{ attemptTrace: unknown[]; outcome: string }>;
    };
    expect(logsJson.total).toBe(1);
    expect(logsJson.items[0].outcome).toBe('failover_success');
    expect(logsJson.items[0].attemptTrace.length).toBe(2);

    const noMatchRes = await app.request('/api/logs?q=nonexistent-needle-xyz');
    const noMatchJson = (await noMatchRes.json()) as { total: number };
    expect(noMatchJson.total).toBe(0);
    db.close();
  });
});
