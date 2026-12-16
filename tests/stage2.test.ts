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
import { RuntimeState } from '../server/core/runtime-state.js';
import { buildUpstreamUrl } from '../server/core/upstream.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-stage2-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to resolve mock server address');
  }
  return { url: __regMockOrigin(`http://127.0.0.1:${addr.port}`), server };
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

describe('Stage 2: channels (including custom providers), keys, stats, logs, settings', () => {
  it('builds upstream URLs smartly without duplicate /v1 and respects custom overrides', () => {
    expect(
      buildUpstreamUrl(
        { baseUrl: 'https://opencode.ai/zen/go/v1', endpointOverrides: {} },
        'openai-chat',
      ),
    ).toBe('https://opencode.ai/zen/go/v1/chat/completions');

    expect(
      buildUpstreamUrl(
        { baseUrl: 'https://amr-link.open-design.ai', endpointOverrides: {} },
        'anthropic',
      ),
    ).toBe('https://amr-link.open-design.ai/v1/messages');

    expect(
      buildUpstreamUrl(
        {
          baseUrl: 'https://custom.example.com',
          endpointOverrides: {
            'openai-chat': '/api/v3/chat/completions',
            models: '/api/v3/models',
          },
        },
        'openai-chat',
      ),
    ).toBe('https://custom.example.com/api/v3/chat/completions');
  });

  it('supports custom provider CRUD, encryption, model probing, health test, duplicate, and cooldown clearing', async () => {
    const capturedHeaders: Array<http.IncomingHttpHeaders> = [];
    const mock = await startMockServer((req, res) => {
      capturedHeaders.push(req.headers);
      if (req.url === '/api/v3/models' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'other-model' },
              { id: 'custom/deepseek-v4.1-flash' },
              { id: 'alpha-model' },
            ],
          }),
        );
        return;
      }
      if (req.url === '/api/v3/chat/completions' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'OK' },
                finish_reason: 'stop',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime, startedAt: Date.now() });

    try {
      // 1. Probe models directly before saving custom provider
      const probeRes = await app.request('/api/channels/probe-models', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseUrl: mock.url,
          apiKey: 'custom-secret-key-9999',
          authType: 'custom-header',
          authHeaderName: 'x-provider-token',
          endpointOverrides: { models: '/api/v3/models' },
          extraHeaders: { 'X-Team': 'flash-lab' },
        }),
      });
      expect(probeRes.status).toBe(200);
      const probeJson = (await probeRes.json()) as {
        ok: boolean;
        models: string[];
      };
      expect(probeJson.ok).toBe(true);
      expect(probeJson.models[0]).toBe('custom/deepseek-v4.1-flash');
      expect(capturedHeaders[0]['x-provider-token']).toBe(
        'custom-secret-key-9999',
      );
      expect(capturedHeaders[0]['x-team']).toBe('flash-lab');

      // 2. Create custom provider channel
      const createRes = await app.request('/api/channels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '自建云中转 A',
          providerPreset: 'custom',
          providerLabel: '自建网关',
          baseUrl: mock.url,
          apiKey: 'custom-secret-key-9999',
          authType: 'custom-header',
          authHeaderName: 'x-provider-token',
          upstreamModel: 'custom/deepseek-v4.1-flash',
          protocols: ['openai-chat'],
          endpointOverrides: {
            'openai-chat': '/api/v3/chat/completions',
            models: '/api/v3/models',
          },
          extraHeaders: { 'X-Team': 'flash-lab' },
          tier: 1,
          weight: 120,
          maxConcurrency: 4,
        }),
      });
      expect(createRes.status).toBe(201);
      const createdJson = (await createRes.json()) as {
        channel: { id: string; apiKeyMasked: string; providerLabel: string };
      };
      const chId = createdJson.channel.id;
      expect(createdJson.channel.providerLabel).toBe('自建网关');
      expect(createdJson.channel.apiKeyMasked).not.toContain('9999' + 'custom');
      expect(createdJson.channel.apiKeyMasked).toContain('…');

      // Verify raw DB stores encrypted key
      const rawRow = db.raw
        .prepare('SELECT api_key_enc FROM channels WHERE id = ?')
        .get(chId) as { api_key_enc: string };
      expect(rawRow.api_key_enc).toMatch(/^enc:v1:/);
      expect(rawRow.api_key_enc).not.toContain('custom-secret-key-9999');

      // 3. Cooldown & clear-cooldown + real health test
      runtime.markFailure(chId, { statusCode: 429, error: 'rate limited' });
      expect(runtime.isInCooldown(chId)).toBe(true);

      const clearRes = await app.request(
        `/api/channels/${chId}/clear-cooldown`,
        { method: 'POST' },
      );
      expect(clearRes.status).toBe(200);
      expect(runtime.isInCooldown(chId)).toBe(false);

      const testRes = await app.request(`/api/channels/${chId}/test`, {
        method: 'POST',
      });
      expect(testRes.status).toBe(200);
      const testJson = (await testRes.json()) as {
        ok: boolean;
        preview: string;
        protocol: string;
      };
      expect(testJson.ok).toBe(true);
      expect(testJson.preview).toBe('OK');
      expect(testJson.protocol).toBe('openai-chat');

      // 4. Duplicate channel
      const dupRes = await app.request(`/api/channels/${chId}/duplicate`, {
        method: 'POST',
      });
      expect(dupRes.status).toBe(201);
      const dupJson = (await dupRes.json()) as {
        channel: { id: string; name: string; hasApiKey: boolean };
      };
      expect(dupJson.channel.id).not.toBe(chId);
      expect(dupJson.channel.name).toContain('副本');
      expect(dupJson.channel.hasApiKey).toBe(true);
    } finally {
      db.close();
    }
  });

  it('manages team API keys, settings, logs, and overview stats', async () => {
    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime, startedAt: Date.now() });

    try {
      // Create key
      const createKeyRes = await app.request('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'my-claude-code',
          dailyTokenSoftLimit: 500_000,
        }),
      });
      expect(createKeyRes.status).toBe(201);
      const keyData = (await createKeyRes.json()) as {
        key: { id: string };
        plaintextKey: string;
      };
      expect(keyData.plaintextKey.startsWith('fs-sk-')).toBe(true);
      expect(repo.verifyClientApiKey(keyData.plaintextKey)?.id).toBe(
        keyData.key.id,
      );

      // Seed channel and two logs
      const ch = repo.createChannel({
        name: 'OpenCode Go',
        providerPreset: 'opencode-go',
        providerLabel: 'OpenCode Go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiKey: 'sk-test-opencode',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat', 'anthropic'],
      });

      repo.insertRequestLog({
        apiKeyId: keyData.key.id,
        channelId: ch.id,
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
        durationMs: 1800,
        inputTokens: 10_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 0,
        outputTokens: 600,
      });

      repo.insertRequestLog({
        apiKeyId: keyData.key.id,
        channelId: ch.id,
        clientProtocol: 'openai-chat',
        upstreamProtocol: 'openai-chat',
        translated: false,
        requestModel: 'deepseek-v4.1-flash',
        upstreamModel: 'deepseek-v4.1-flash',
        stream: false,
        statusCode: 502,
        outcome: 'error',
        attempts: 2,
        stickyHit: false,
        ttftMs: null,
        durationMs: 900,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        errorSummary: 'upstream 502',
      });

      // Stats overview
      const statsRes = await app.request('/api/stats/overview');
      expect(statsRes.status).toBe(200);
      const stats = (await statsRes.json()) as {
        today: {
          requests: number;
          cacheHitRate: number;
          avgTtftMs: number;
          totalTokens: number;
        };
        channels: Array<{ window5h: { requests5h: number; tokens5h: number } }>;
        recentErrors: Array<{ errorSummary: string }>;
      };
      expect(stats.today.requests).toBe(2);
      expect(stats.today.cacheHitRate).toBeCloseTo(0.8, 3);
      expect(stats.today.avgTtftMs).toBe(420);
      expect(stats.today.totalTokens).toBe(10_600);
      expect(stats.channels[0].window5h.requests5h).toBe(2);
      expect(stats.recentErrors).toHaveLength(1);

      // Logs filter & prune
      const logsRes = await app.request('/api/logs?outcome=error');
      const logsJson = (await logsRes.json()) as {
        items: Array<{ id: string }>;
        total: number;
      };
      expect(logsJson.total).toBe(1);

      const pruneRes = await app.request('/api/logs/prune?days=0', {
        method: 'DELETE',
      });
      const pruneJson = (await pruneRes.json()) as { deleted: number };
      expect(pruneJson.deleted).toBe(2);

      // Update settings
      const setRes = await app.request('/api/settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mapClaudeModels: false,
          modelAliases: ['deepseek-flash', 'my-alias'],
        }),
      });
      expect(setRes.status).toBe(200);
      const setJson = (await setRes.json()) as {
        settings: { mapClaudeModels: boolean; modelAliases: string[] };
      };
      expect(setJson.settings.mapClaudeModels).toBe(false);
      expect(setJson.settings.modelAliases).toEqual([
        'deepseek-flash',
        'my-alias',
      ]);

      // Disable key and ensure verification fails
      await app.request(`/api/keys/${keyData.key.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(repo.verifyClientApiKey(keyData.plaintextKey)).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
