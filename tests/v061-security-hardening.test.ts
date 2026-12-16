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
import { APP_VERSION, createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { AlertNotifier } from '../server/core/notifier.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v061-'));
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

function setupApp(overrides: { trustProxy?: boolean } = {}) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    trustProxy: overrides.trustProxy ?? false,
    allowedDevOrigins: ['http://127.0.0.1:5173'],
  });
  const db = new FlashDatabase(config.dbPath);
  db.updateSystemSettings({
    verification: {
      ...db.getSystemSettings().verification,
      tokenAuditEnabled: false,
    },
  });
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

describe('v0.6.1 Security hardening, hot-path cache, failover latency & routing fixes', () => {
  it('blocks cross-site, untrusted Origin, and non-JSON Content-Type on admin APIs while allowing loopback & bodyless POST', async () => {
    const { db, app } = setupApp();
    try {
      // 1. Sec-Fetch-Site: cross-site -> 403 csrf_blocked
      const crossSiteRes = await app.request('/api/channels', {
        method: 'POST',
        headers: {
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'Evil' }),
      });
      expect(crossSiteRes.status).toBe(403);
      expect(((await crossSiteRes.json()) as { error: string }).error).toBe(
        'csrf_blocked',
      );

      // 2. Origin: https://evil.example -> 403 csrf_blocked
      const evilOriginRes = await app.request('/api/auth/password', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3456',
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ newPassword: 'hacked-password' }),
      });
      expect(evilOriginRes.status).toBe(403);
      expect(((await evilOriginRes.json()) as { error: string }).error).toBe(
        'csrf_blocked',
      );

      // 3. Origin: null -> 403 csrf_blocked
      const nullOriginRes = await app.request('/api/channels', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3456',
          origin: 'null',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'NullOrigin' }),
      });
      expect(nullOriginRes.status).toBe(403);
      expect(((await nullOriginRes.json()) as { error: string }).error).toBe(
        'csrf_blocked',
      );

      // 4. Content-Type: text/plain -> 415 unsupported_media_type
      const textChannelsRes = await app.request('/api/channels', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3456',
          origin: 'http://127.0.0.1:3456',
          'content-type': 'text/plain',
        },
        body: '{"name":"Plain"}',
      });
      expect(textChannelsRes.status).toBe(415);
      expect(((await textChannelsRes.json()) as { error: string }).error).toBe(
        'unsupported_media_type',
      );

      const textPwdRes = await app.request('/api/auth/password', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3456',
          'content-type': 'text/plain',
        },
        body: '{"newPassword":"password123"}',
      });
      expect(textPwdRes.status).toBe(415);

      // 5. Unlisted cross-port loopback origin is blocked 403; explicit allowedDevOrigins & same-origin pass
      const unlistedPortRes = await app.request('/api/channels', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3456',
          origin: 'http://127.0.0.1:9999',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'CrossPortBlocked' }),
      });
      expect(unlistedPortRes.status).toBe(403);

      const viteOriginRes = await app.request('/api/channels', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3456',
          origin: 'http://127.0.0.1:5173',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Loopback Valid',
          providerPreset: 'custom',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'k-valid',
          upstreamModel: 'deepseek-v4.1-flash',
          protocols: ['openai-chat'],
        }),
      });
      expect(viteOriginRes.status).toBe(201);

      const sameOriginSettings = await app.request('/api/settings', {
        method: 'PATCH',
        headers: {
          host: 'localhost:3456',
          origin: 'http://localhost:3456',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ stickyTtlSeconds: 1800 }),
      });
      expect(sameOriginSettings.status).toBe(200);

      // 6. Bodyless POST /api/auth/logout without Content-Type passes
      const logoutRes = await app.request('/api/auth/logout', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3456',
          origin: 'http://127.0.0.1:3456',
        },
      });
      expect(logoutRes.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it('prevents X-Forwarded-For spoofing on login rate-limiting when trustProxy is false', async () => {
    const { db, app } = setupApp({ trustProxy: false });
    try {
      // Configure admin password from loopback first
      const setPwdRes = await app.request('/api/auth/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ newPassword: 'super-secret-password' }),
      });
      expect(setPwdRes.status).toBe(200);

      const remoteSocketEnv = {
        incoming: { socket: { remoteAddress: '198.51.100.77' } },
      } as never;

      // 8 failed attempts rotating X-Forwarded-For on every request must still share the real socket IP bucket
      for (let i = 0; i < 8; i++) {
        const res = await app.request(
          '/api/auth/login',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': `203.0.113.${i + 1}`,
            },
            body: JSON.stringify({ password: 'wrong-password' }),
          },
          remoteSocketEnv,
        );
        expect(res.status).toBe(401);
      }

      // 9th attempt even with correct password and a fresh X-Forwarded-For is still blocked with 429
      const blocked = await app.request(
        '/api/auth/login',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '203.0.113.250',
          },
          body: JSON.stringify({ password: 'super-secret-password' }),
        },
        remoteSocketEnv,
      );
      expect(blocked.status).toBe(429);
      expect(((await blocked.json()) as { error: string }).error).toBe(
        'too_many_attempts',
      );
    } finally {
      db.close();
    }
  });

  it('isolates non-stream failover latency so slow primary failures do not downweight fast backup channel', async () => {
    const slowFailingPrimary = await startMockServer(async (_req, res) => {
      await new Promise((r) => setTimeout(r, 560));
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Slow upstream 502' } }));
    });
    const fastBackup = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fast',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'fast-ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });

    const { db, repo, runtime, app } = setupApp();
    try {
      db.updateSystemSettings({
        adaptiveRouting: {
          enabled: true,
          slowP95Ms: 500,
          minSamples: 1,
          minWeightFactor: 0.25,
        },
      });

      repo.createChannel({
        name: 'Slow Failing Primary',
        providerPreset: 'custom',
        baseUrl: `${slowFailingPrimary.url}/v1`,
        apiKey: 'k-slow',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
        weight: 200,
      });
      const backupCh = repo.createChannel({
        name: 'Fast Backup',
        providerPreset: 'custom',
        baseUrl: `${fastBackup.url}/v1`,
        apiKey: 'k-fast',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
        weight: 100,
      });

      const { plaintextKey } = repo.createApiKey({ name: 'test-client' });

      const resp = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(resp.status).toBe(200);
      expect(resp.headers.get('x-flash-studio-attempts')).toBe('2');

      const settings = db.getSystemSettings();
      const backupLatency = runtime.getChannelRecentLatency(
        backupCh.id,
        settings.adaptiveRouting,
      );
      expect(backupLatency.samples).toBe(1);
      expect(backupLatency.p95Ms).not.toBeNull();
      expect(backupLatency.p95Ms!).toBeLessThan(300);
      expect(backupLatency.adaptiveFactor).toBe(1);
    } finally {
      db.close();
    }
  });

  it('avoids false fallback_tier alerts across dedicated models and spares key RPM when channels are at max concurrency', async () => {
    const receivedEvents: Array<{ text?: string; event?: string }> = [];
    const hookServer = await startMockServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) {
        chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      }
      receivedEvents.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    const reasonerUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-reasoner',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'deepseek-reasoner',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'reasoned' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
      );
    });

    const { db, repo, runtime, app } = setupApp();
    try {
      db.updateSystemSettings({
        webhook: {
          enabled: true,
          provider: 'generic',
          url: `${hookServer.url}/hook`,
          telegramChatId: '',
          minIntervalSec: 60,
          events: {
            allUnavailable: true,
            fallbackTier: true,
            channelCooldown: false,
            quotaGuard: true,
            budgetAlert: true,
            channelErrorRate: true,
          },
        },
      });

      // Tier 1 handles only default flash pool
      repo.createChannel({
        name: 'Tier 1 Flash Only',
        providerPreset: 'opencode-go',
        baseUrl: `${reasonerUpstream.url}/v1`,
        apiKey: 'k-t1',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
      });

      // Tier 2 exclusively handles deepseek-reasoner
      const reasonerCh = repo.createChannel({
        name: 'Tier 2 Reasoner Dedicated',
        providerPreset: 'deepseek-official',
        baseUrl: `${reasonerUpstream.url}/v1`,
        apiKey: 'k-t2',
        upstreamModel: 'deepseek-reasoner',
        modelPatterns: ['deepseek-reasoner'],
        protocols: ['openai-chat'],
        tier: 2,
        maxConcurrency: 1,
      });

      const { record: keyRecord, plaintextKey } = repo.createApiKey({
        name: 'rpm-protected-key',
        rpmLimit: 2,
      });

      // 1. Requesting deepseek-reasoner on Tier 2 must NOT trigger fallback_tier
      const reasonerRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-reasoner',
          stream: false,
          messages: [{ role: 'user', content: 'solve' }],
        }),
      });
      expect(reasonerRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
      expect(receivedEvents.some((e) => e.event === 'fallback_tier')).toBe(
        false,
      );

      // 2. Saturate reasonerCh maxConcurrency=1; next request must return 429 without consuming key RPM or firing all_unavailable
      const rpmBefore = runtime.getKeyRpm(keyRecord.id);
      expect(rpmBefore).toBe(1);
      expect(runtime.tryAcquire(reasonerCh.id, 1)).toBe(true);

      const busyRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-reasoner',
          stream: false,
          messages: [{ role: 'user', content: 'busy' }],
        }),
      });
      expect(busyRes.status).toBe(429);
      const busyText = await busyRes.text();
      expect(busyText).toContain('max concurrency');
      expect(runtime.getKeyRpm(keyRecord.id)).toBe(1);
      await new Promise((r) => setTimeout(r, 50));
      expect(receivedEvents.some((e) => e.event === 'all_unavailable')).toBe(
        false,
      );

      runtime.release(reasonerCh.id);
    } finally {
      db.close();
    }
  });

  it('keeps hot-path channel, pricing & daily budget caches consistent across updates and consecutive requests', async () => {
    let seenModel = '';
    const mockUpstream = await startMockServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) {
        chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
      };
      seenModel = body.model;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-cache',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 400_000,
            completion_tokens: 200_000,
            total_tokens: 600_000,
          },
        }),
      );
    });

    const { db, repo, app } = setupApp();
    try {
      const ch = repo.createChannel({
        name: 'Cache Test Channel',
        providerPreset: 'deepseek-official',
        baseUrl: `${mockUpstream.url}/v1`,
        apiKey: 'k-cache',
        upstreamModel: 'model-v1',
        protocols: ['openai-chat'],
        tier: 2,
      });

      const { record: apiKey, plaintextKey } = repo.createApiKey({
        name: 'Budget Key',
        dailyCostSoftLimitCny: 0.5,
        enforceDailyCostLimit: true,
      });

      // Warm channel & todayUsage cache
      expect(repo.listChannels().length).toBe(1);
      expect(repo.getApiKeyTodayTokens(apiKey.id)).toBe(0);

      // Update channel upstreamModel -> cache must invalidate immediately
      const patchChRes = await app.request(`/api/channels/${ch.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ upstreamModel: 'model-v2' }),
      });
      expect(patchChRes.status).toBe(200);

      // Request 1 succeeds (uses model-v2) and incrementally updates todayUsageCache
      const req1 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(req1.status).toBe(200);
      expect(seenModel).toBe('model-v2');
      expect(repo.getApiKeyTodayTokens(apiKey.id)).toBe(600_000);

      // Request 2 hits incremental budget limit (400k*1 + 200k*4 = 1.2 CNY peak or 0.6 CNY off-peak > 0.5 CNY) -> blocked with 429
      const req2 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'hi again' }],
        }),
      });
      expect(req2.status).toBe(429);

      // Raising pricing or raising budget / switching pricing rules takes effect immediately
      const invalidImportRes = await app.request('/api/settings/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'replace',
          bundle: {
            channels: [
              {
                name: 'Bad Header',
                baseUrl: 'https://api.deepseek.com',
                upstreamModel: 'deepseek-chat',
                protocols: ['openai-chat'],
                extraHeaders: { 'Bad Header\r\nName': 'oops' },
              },
            ],
          },
        }),
      });
      expect(invalidImportRes.status).toBe(400);
      expect(repo.listChannels().length).toBe(1);

      // Single-scan Magpie snapshot reflects today/7d/5h metrics & channel stats accurately
      const snapRes = await app.request('/api/stats/magpie-snapshot');
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as {
        version: string;
        today: { requests: number; totalTokens: number };
        last7d: { requests: number; totalTokens: number };
        byApiKey7d: Array<{ name: string; requests: number; totalTokens: number }>;
        channels: Array<{ requests5h: number; tokens5h: number; p95TtftMs5h: number | null }>;
      };
      expect(snap.version).toBe(APP_VERSION);
      expect(snap.today.requests).toBe(2);
      expect(snap.today.totalTokens).toBe(600_000);
      expect(snap.last7d.requests).toBe(2);
      expect(snap.byApiKey7d[0]?.name).toBe('Budget Key');
      expect(snap.channels[0]?.requests5h).toBe(1);
      expect(snap.channels[0]?.tokens5h).toBe(600_000);
      expect(snap.channels[0]?.p95TtftMs5h).not.toBeNull();
    } finally {
      db.close();
    }
  });
});
