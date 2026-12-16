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
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v03-route-'));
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

function setupGateway() {
  const dataDir = createTempDir();
  const config = loadConfig({ dataDir, allowInProcessLoopback: true });
  const db = new FlashDatabase(config.dbPath);
  const repo = new FlashRepository(db, config.secret);
  const runtime = new RuntimeState();
  const app = createApp({ config, db, repo, runtime, startedAt: Date.now() });
  return { config, db, repo, runtime, app };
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

describe('v0.3.0 Multi-model isolated routing & API key model allowlists', () => {
  it('routes flash and pro requests strictly to their matching channels with isolated sticky sessions', async () => {
    const flashUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'f1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'from-flash-pool' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });

    const proUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'p1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'from-pro-pool' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });

    const { db, repo, app } = setupGateway();
    // Default pool channel (empty modelPatterns -> serves flash)
    repo.createChannel({
      name: 'Flash Default Pool',
      providerPreset: 'opencode-go',
      baseUrl: flashUpstream.url,
      apiKey: 'k-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      modelPatterns: [],
      protocols: ['openai-chat'],
      tier: 1,
    });
    // Dedicated Pro channel (explicit modelPatterns -> only serves pro)
    repo.createChannel({
      name: 'Pro Dedicated Pool',
      providerPreset: 'deepseek-official',
      baseUrl: proUpstream.url,
      apiKey: 'k-pro',
      upstreamModel: 'deepseek-reasoner',
      modelPatterns: ['deepseek-v4-pro', 'deepseek-reasoner'],
      protocols: ['openai-chat'],
      tier: 1,
    });

    const fullKey = repo.createApiKey({ name: 'all-models' }).plaintextKey;
    const flashOnlyKey = repo.createApiKey({
      name: 'flash-only',
      allowedModels: ['deepseek-v4.1-flash', 'deepseek-flash'],
    }).plaintextKey;

    // 1. /v1/models aggregates default + dedicated channel models, filtered by key allowlist
    const modelsAllRes = await app.request('/v1/models', {
      headers: { authorization: `Bearer ${fullKey}` },
    });
    expect(modelsAllRes.status).toBe(200);
    const modelsAll = (
      (await modelsAllRes.json()) as { data: Array<{ id: string }> }
    ).data.map((m) => m.id);
    expect(modelsAll).toContain('deepseek-v4.1-flash');
    expect(modelsAll).toContain('deepseek-v4-pro');
    expect(modelsAll).toContain('deepseek-reasoner');

    const modelsRestrictedRes = await app.request('/v1/models', {
      headers: { authorization: `Bearer ${flashOnlyKey}` },
    });
    const modelsRestricted = (
      (await modelsRestrictedRes.json()) as { data: Array<{ id: string }> }
    ).data.map((m) => m.id);
    expect(modelsRestricted).toContain('deepseek-v4.1-flash');
    expect(modelsRestricted).not.toContain('deepseek-v4-pro');

    // 2. Same session header requesting flash then pro -> strictly routed without cross-leakage
    const rFlash = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
        'x-session-id': 'agent-session-42',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(rFlash.status).toBe(200);
    expect(decodeURIComponent(rFlash.headers.get('x-flash-studio-channel') ?? '')).toBe(
      'Flash Default Pool',
    );

    const rPro = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
        'x-session-id': 'agent-session-42',
      },
      body: JSON.stringify({
        model: 'deepseek-v4-pro',
        messages: [{ role: 'user', content: 'deep think' }],
      }),
    });
    expect(rPro.status).toBe(200);
    expect(decodeURIComponent(rPro.headers.get('x-flash-studio-channel') ?? '')).toBe(
      'Pro Dedicated Pool',
    );
    expect(rPro.headers.get('x-flash-studio-sticky')).toBe('0');

    // Second pro turn hits sticky on Pro Dedicated Pool
    const rPro2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fullKey}`,
        'content-type': 'application/json',
        'x-session-id': 'agent-session-42',
      },
      body: JSON.stringify({
        model: 'deepseek-v4-pro',
        messages: [{ role: 'user', content: 'turn 2' }],
      }),
    });
    expect(rPro2.status).toBe(200);
    expect(rPro2.headers.get('x-flash-studio-sticky')).toBe('1');
    expect(decodeURIComponent(rPro2.headers.get('x-flash-studio-channel') ?? '')).toBe(
      'Pro Dedicated Pool',
    );

    // 3. Restricted API key blocked with 403 when calling deepseek-v4-pro
    const rDenied = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${flashOnlyKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4-pro',
        messages: [{ role: 'user', content: 'try pro' }],
      }),
    });
    expect(rDenied.status).toBe(403);
    db.close();
  });
});
