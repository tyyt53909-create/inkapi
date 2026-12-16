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
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig, type ConfigOverrides } from '../server/config.js';
import { AlertNotifier } from '../server/core/notifier.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  closeUpstreamAgents,
  readResponseTextLimited,
  upstreamRequest,
} from '../server/core/upstream-fetch.js';
import { UsagePoller } from '../server/core/usage-poller.js';
import { hashPassword, verifyPassword } from '../server/db/crypto.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { SseUsageObserver } from '../server/protocols/translator.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-studio-v072-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; port: number; server: http.Server }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to get mock server address');
  }
  return {
    baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`),
    port: addr.port,
    server,
  };
}

function setupGateway(
  configOverrides: ConfigOverrides = {},
  appOverrides: { isShuttingDown?: () => boolean } = {},
) {
  const dataDir = configOverrides.dataDir ?? createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    envAdminPassword: null,
    ...configOverrides,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const runtime = new RuntimeState();
  const notifier = new AlertNotifier(db);
  const usagePoller = new UsagePoller(repo, runtime, notifier, db);
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    notifier,
    usagePoller,
    startedAt: Date.now(),
    isShuttingDown: appOverrides.isShuttingDown,
  });
  return { config, db, repo, runtime, notifier, usagePoller, app };
}

async function waitForLogCount(
  repo: FlashRepository,
  expectedCount: number,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (repo.queryRequestLogs({ limit: 50 }).total >= expectedCount) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(
    `Timed out waiting for ${expectedCount} request logs (actual: ${repo.queryRequestLogs({ limit: 50 }).total})`,
  );
}

function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function cleanupResources(): Promise<void> {
  closeUpstreamAgents();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    s.closeAllConnections?.();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // Ignore already closed DB
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
}

afterEach(async () => {
  __clearMockOrigins();
  vi.restoreAllMocks();
  await cleanupResources();
});

afterAll(async () => {
  await cleanupResources();
});

describe('v0.7.2 M3: 高并发预算预扣冻结防击穿与异常释放', () => {
  it('blocks concurrent burst requests with 429 via in-flight pending cost reservation and releases to 0 after completion (Key tight limit)', async () => {
    let upstreamHits = 0;
    let observedInFlightKeyPending = 0;
    let observedInFlightMemberPending = 0;

    let trackedKeyId = '';
    let trackedMemberId = '';
    let trackedRuntime: RuntimeState | null = null;

    const upstream = await startMockServer(async (_req, res) => {
      upstreamHits += 1;
      if (trackedRuntime && trackedKeyId && trackedMemberId) {
        observedInFlightKeyPending = Math.max(
          observedInFlightKeyPending,
          trackedRuntime.getKeyPendingCost(trackedKeyId),
        );
        observedInFlightMemberPending = Math.max(
          observedInFlightMemberPending,
          trackedRuntime.getMemberPendingCost(trackedMemberId),
        );
      }
      await new Promise((r) => setTimeout(r, 150));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-burst-${upstreamHits}`,
          object: 'chat.completion',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          },
        }),
      );
    });

    const { app, db, repo, runtime } = setupGateway();
    trackedRuntime = runtime;

    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*gpt-4o*',
          label: 'GPT-4o',
          inputPerM: 18,
          cacheReadPerM: 9,
          outputPerM: 72,
          offPeakDiscount: false,
        },
        ...db.getSystemSettings().modelPricing,
      ],
    });

    repo.createChannel({
      name: 'Slow Mock Relay',
      providerPreset: 'openai-relay',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-up-slow',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o*'],
      protocols: ['openai-chat'],
      tier: 2,
      maxConcurrency: 20,
    });

    const member = repo.createMember({
      name: 'Burst Guard Member',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const { record: apiKey, plaintextKey } = repo.createApiKey({
      name: 'Tight Budget Key',
      memberId: member.id,
      totalCostLimitCny: 0.2,
      enforceTotalCostLimit: true,
      priceMultiplier: 1.0,
    });
    trackedKeyId = apiKey.id;
    trackedMemberId = member.id;

    const sendOne = (idx: number) =>
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${plaintextKey}`,
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          max_tokens: 2048,
          stream: false,
          messages: [
            { role: 'user', content: `Concurrent burst probe #${idx}` },
          ],
        }),
      });

    const responses = await Promise.all([0, 1, 2, 3, 4].map(sendOne));
    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);

    // Exactly 1 request penetrates while in-flight reservation freezes budget; 4 get 429 immediately
    expect(statuses).toEqual([200, 429, 429, 429, 429]);
    expect(upstreamHits).toBe(1);
    expect(observedInFlightKeyPending).toBeGreaterThan(0.002);
    expect(observedInFlightMemberPending).toBeGreaterThan(0.002);

    // After all requests settle, in-flight pending costs return precisely to 0
    expect(runtime.getKeyPendingCost(apiKey.id)).toBe(0);
    expect(runtime.getMemberPendingCost(member.id)).toBe(0);
  });

  it('enforces shared Member totalCostLimitCny across multiple API keys under concurrency and resets pending cost to 0', async () => {
    let upstreamHits = 0;
    const upstream = await startMockServer(async (_req, res) => {
      upstreamHits += 1;
      await new Promise((r) => setTimeout(r, 150));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-member-burst',
          object: 'chat.completion',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'member ok' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          },
        }),
      );
    });

    const { app, db, repo, runtime } = setupGateway();
    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*gpt-4o*',
          label: 'GPT-4o',
          inputPerM: 18,
          cacheReadPerM: 9,
          outputPerM: 72,
          offPeakDiscount: false,
        },
        ...db.getSystemSettings().modelPricing,
      ],
    });

    repo.createChannel({
      name: 'Member Burst Relay',
      providerPreset: 'openai-relay',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-up-member',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o*'],
      protocols: ['openai-chat'],
      tier: 2,
      maxConcurrency: 20,
    });

    const member = repo.createMember({
      name: 'Tight Shared Team',
      totalCostLimitCny: 0.2,
      enforceTotalCostLimit: true,
    });
    const keyA = repo.createApiKey({
      name: 'Team Key A',
      memberId: member.id,
    });
    const keyB = repo.createApiKey({
      name: 'Team Key B',
      memberId: member.id,
    });

    const keys = [
      keyA.plaintextKey,
      keyB.plaintextKey,
      keyA.plaintextKey,
      keyB.plaintextKey,
      keyA.plaintextKey,
    ];
    const responses = await Promise.all(
      keys.map((token, idx) =>
        app.request('/v1/chat/completions', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            model: 'gpt-4o',
            max_tokens: 2048,
            messages: [{ role: 'user', content: `Shared member burst ${idx}` }],
          }),
        }),
      ),
    );

    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 429, 429, 429, 429]);
    expect(upstreamHits).toBe(1);
    expect(runtime.getMemberPendingCost(member.id)).toBe(0);
    expect(runtime.getKeyPendingCost(keyA.record.id)).toBe(0);
    expect(runtime.getKeyPendingCost(keyB.record.id)).toBe(0);
  });

  it('releases in-flight pending cost cleanly to 0 on upstream HTTP errors and mid-stream interruptions', async () => {
    let mode: 'error_500' | 'stream_break' = 'error_500';
    let inFlightPendingOnError = 0;
    let inFlightPendingOnStream = 0;

    let trackedKeyId = '';
    let trackedMemberId = '';
    let trackedRuntime: RuntimeState | null = null;

    const upstream = await startMockServer(async (_req, res) => {
      if (mode === 'error_500') {
        if (trackedRuntime) {
          inFlightPendingOnError = trackedRuntime.getKeyPendingCost(trackedKeyId);
        }
        await new Promise((r) => setTimeout(r, 40));
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ error: { message: 'Internal upstream explosion' } }),
        );
        return;
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'sse-break',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'partial ' } }],
        })}\n\n`,
      );
      setTimeout(() => {
        if (trackedRuntime) {
          inFlightPendingOnStream =
            trackedRuntime.getKeyPendingCost(trackedKeyId);
        }
        // Abruptly sever TCP connection mid-stream
        res.socket?.destroy();
      }, 40);
    });

    const { app, db, repo, runtime } = setupGateway();
    trackedRuntime = runtime;

    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*gpt-4o*',
          label: 'GPT-4o',
          inputPerM: 18,
          cacheReadPerM: 9,
          outputPerM: 72,
          offPeakDiscount: false,
        },
        ...db.getSystemSettings().modelPricing,
      ],
    });

    const ch = repo.createChannel({
      name: 'Flaky Release Relay',
      providerPreset: 'openai-relay',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-flaky',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o*'],
      protocols: ['openai-chat'],
      tier: 2,
    });

    const member = repo.createMember({
      name: 'Release Check Team',
      totalCostLimitCny: 5,
      enforceTotalCostLimit: true,
    });
    const { record: apiKey, plaintextKey } = repo.createApiKey({
      name: 'Release Check Key',
      memberId: member.id,
      totalCostLimitCny: 5,
      enforceTotalCostLimit: true,
    });
    trackedKeyId = apiKey.id;
    trackedMemberId = member.id;

    // 1. Upstream HTTP 500 error releases pending reservation cleanly
    mode = 'error_500';
    const errRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'Trigger 500 error' }],
      }),
    });
    expect(errRes.status).toBe(500);
    expect(inFlightPendingOnError).toBeGreaterThan(0);
    expect(runtime.getKeyPendingCost(trackedKeyId)).toBe(0);
    expect(runtime.getMemberPendingCost(trackedMemberId)).toBe(0);

    // 2. Clear cooldown and verify mid-stream interruption also releases pending reservation to 0
    runtime.clearCooldown(ch.id);
    mode = 'stream_break';
    const streamRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        max_tokens: 1024,
        stream: true,
        messages: [{ role: 'user', content: 'Trigger stream break' }],
      }),
    });
    expect(streamRes.status).toBe(200);
    const sseText = await streamRes.text();
    expect(sseText).toContain('stream_interrupted');

    await waitForLogCount(repo, 2);
    expect(inFlightPendingOnStream).toBeGreaterThan(0);
    expect(runtime.getKeyPendingCost(trackedKeyId)).toBe(0);
    expect(runtime.getMemberPendingCost(trackedMemberId)).toBe(0);
  });
});

describe('v0.7.2 M1: 流式热路径、长连接出站与容错隔离', () => {
  it('upstreamRequest transparently decompresses gzip & brotli responses and strips content-encoding & content-length', async () => {
    const savedProxyEnv = {
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      http_proxy: process.env.http_proxy,
      https_proxy: process.env.https_proxy,
    };
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.http_proxy;
    delete process.env.https_proxy;

    try {
      const payload = JSON.stringify({
        ok: true,
        message: 'Compressed payload verification '.repeat(40),
      });
      const gzipped = zlib.gzipSync(Buffer.from(payload, 'utf8'));
      const brotlied = zlib.brotliCompressSync(Buffer.from(payload, 'utf8'));

      const server = await startMockServer((req, res) => {
        if (req.url === '/gzip') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
            'content-length': String(gzipped.byteLength),
            'x-custom': 'from-gzip',
          });
          res.end(gzipped);
          return;
        }
        if (req.url === '/br') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-encoding': 'br',
            'content-length': String(brotlied.byteLength),
            'x-custom': 'from-br',
          });
          res.end(brotlied);
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const gzipResp = await upstreamRequest(`${server.baseUrl}/gzip`, {
        method: 'GET',
      });
      expect(gzipResp.status).toBe(200);
      expect(gzipResp.headers.get('content-encoding')).toBeNull();
      expect(gzipResp.headers.get('content-length')).toBeNull();
      expect(gzipResp.headers.get('x-custom')).toBe('from-gzip');
      expect(await gzipResp.text()).toBe(payload);

      const brResp = await upstreamRequest(`${server.baseUrl}/br`, {
        method: 'GET',
      });
      expect(brResp.status).toBe(200);
      expect(brResp.headers.get('content-encoding')).toBeNull();
      expect(brResp.headers.get('content-length')).toBeNull();
      expect(brResp.headers.get('x-custom')).toBe('from-br');
      expect(await brResp.text()).toBe(payload);
    } finally {
      for (const [k, v] of Object.entries(savedProxyEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it('upstreamRequest follows 307 cross-origin redirect preserving POST + body while stripping sensitive auth headers', async () => {
    const savedProxyEnv = {
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      http_proxy: process.env.http_proxy,
      https_proxy: process.env.https_proxy,
    };
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.http_proxy;
    delete process.env.https_proxy;

    try {
      let targetMethod = '';
      let targetBody = '';
      let targetAuth: string | string[] | undefined;
      let targetApiKey: string | string[] | undefined;
      let targetCustom: string | string[] | undefined;

      const targetServer = await startMockServer(async (req, res) => {
        targetMethod = req.method ?? '';
        targetAuth = req.headers.authorization;
        targetApiKey = req.headers['x-api-key'];
        targetCustom = req.headers['x-trace-id'];
        targetBody = (await readBodyBuffer(req)).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ redirected: true, received: targetBody }));
      });

      const sourceServer = await startMockServer((req, res) => {
        // Consume body before responding 307 to a different origin (different port)
        req.resume();
        res.writeHead(307, {
          location: `${targetServer.baseUrl}/final-endpoint`,
        });
        res.end();
      });

      const requestBody = JSON.stringify({
        model: 'gpt-4o',
        payload: 'preserve-me-on-307',
      });
      const resp = await upstreamRequest(`${sourceServer.baseUrl}/start`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer top-secret-token',
          'x-api-key': 'sk-ant-secret',
          'x-trace-id': 'trace-307',
        },
        body: requestBody,
      });

      expect(resp.status).toBe(200);
      const data = (await resp.json()) as { redirected: boolean; received: string };
      expect(data.redirected).toBe(true);
      expect(targetMethod).toBe('POST');
      expect(targetBody).toBe(requestBody);
      expect(targetAuth).toBeUndefined();
      expect(targetApiKey).toBeUndefined();
      expect(targetCustom).toBe('trace-307');
    } finally {
      for (const [k, v] of Object.entries(savedProxyEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it('readResponseTextLimited truncates 256KB oversized error body at 64KB without throwing', async () => {
    const chunkSize = 4096;
    const totalChunks = 64; // 256KB total
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(chunkSize).fill(0x45); // 'E'
        for (let i = 0; i < totalChunks; i += 1) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const resp = new Response(stream, {
      status: 500,
      headers: { 'content-type': 'text/plain' },
    });

    const text = await readResponseTextLimited(resp, 65_536);
    expect(Buffer.byteLength(text, 'utf8')).toBe(65_536);
    expect(text).toBe('E'.repeat(65_536));
  });

  it('SseUsageObserver handles cursor-based split lines and safely drops >2MB newline-less garbage without OOM', () => {
    const observer = new SseUsageObserver('openai-chat');

    // 1. Split JSON line across multiple chunks + normal multi-line batch
    const line1 = `data: ${JSON.stringify({
      id: 'c1',
      choices: [{ index: 0, delta: { content: 'Hello ' } }],
    })}`;
    const line2 = `data: ${JSON.stringify({
      id: 'c1',
      choices: [{ index: 0, delta: { content: 'World!' } }],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 30,
        prompt_tokens_details: { cached_tokens: 40 },
      },
    })}`;

    observer.observe(line1.slice(0, 20));
    observer.observe(`${line1.slice(20)}\n\n${line2.slice(0, 15)}`);
    observer.observe(`${line2.slice(15)}\n`);

    expect(observer.getObservedOutputChars()).toBe('Hello World!'.length);
    expect(observer.usage.inputTokens).toBe(120);
    expect(observer.usage.outputTokens).toBe(30);
    expect(observer.usage.cacheReadTokens).toBe(40);

    // 2. Feed >2MB newline-less data (exceeds MAX_SSE_BUFFER_CHARS = 2 MiB) -> must drop safely without throwing
    const oversizedGarbage = 'x'.repeat(2 * 1024 * 1024 + 8192);
    expect(() => observer.observe(oversizedGarbage)).not.toThrow();
    expect(
      (observer as unknown as { buffer: string }).buffer.length,
    ).toBe(0);

    // 3. Subsequent valid SSE line after garbage drop is still parsed cleanly via flush()
    const line3 = `data: ${JSON.stringify({
      id: 'c2',
      choices: [{ index: 0, delta: { content: 'Recovered' } }],
      usage: { prompt_tokens: 200, completion_tokens: 55 },
    })}`;
    observer.observe(line3);
    observer.flush();

    expect(observer.getObservedOutputChars()).toBe(
      'Hello World!Recovered'.length,
    );
    expect(observer.usage.inputTokens).toBe(200);
    expect(observer.usage.outputTokens).toBe(55);
  });

  it('POST /v1/messages/count_tokens enforces config.maxBodyBytes and returns 413 for oversized bodies', async () => {
    const { app, repo } = setupGateway({ maxBodyBytes: 1024 });
    const { plaintextKey } = repo.createApiKey({ name: 'Count Tokens Key' });

    // Small payload succeeds
    const okRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': plaintextKey,
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { input_tokens: number };
    expect(okBody.input_tokens).toBeGreaterThan(0);

    // Oversized payload with Content-Length returns 413
    const oversizedPayload = JSON.stringify({
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'A'.repeat(2048) }],
    });
    const tooLargeRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': plaintextKey,
        'content-length': String(Buffer.byteLength(oversizedPayload, 'utf8')),
      },
      body: oversizedPayload,
    });
    expect(tooLargeRes.status).toBe(413);
    const errJson = (await tooLargeRes.json()) as {
      type: string;
      error: { type: string };
    };
    expect(errJson.type).toBe('error');
    expect(errJson.error.type).toBe('invalid_request_error');

    // Oversized streamed body without Content-Length also returns 413
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('{"content":"'));
        controller.enqueue(encoder.encode('B'.repeat(1500)));
        controller.enqueue(encoder.encode('"}'));
        controller.close();
      },
    });
    const reqInit: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': plaintextKey,
      },
      body: streamBody,
      duplex: 'half',
    };
    const chunkedTooLargeRes = await app.request(
      '/v1/messages/count_tokens',
      reqInit,
    );
    expect(chunkedTooLargeRes.status).toBe(413);
  });

  it('isolates recordLog DB failure so non-streaming 200 response succeeds without cooling down or failing over healthy channel', async () => {
    let primaryHits = 0;
    let backupHits = 0;

    const primaryUpstream = await startMockServer((_req, res) => {
      primaryHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-log-fail-ok',
          object: 'chat.completion',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Still 200 OK!' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
      );
    });

    const backupUpstream = await startMockServer((_req, res) => {
      backupHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-backup',
          object: 'chat.completion',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Backup response' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });

    const { app, repo, runtime } = setupGateway();

    const primaryCh = repo.createChannel({
      name: 'Primary Healthy',
      providerPreset: 'openai-relay',
      baseUrl: primaryUpstream.baseUrl,
      apiKey: 'sk-primary',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o*'],
      protocols: ['openai-chat'],
      tier: 1,
      weight: 100,
    });

    repo.createChannel({
      name: 'Backup Tier2',
      providerPreset: 'openai-relay',
      baseUrl: backupUpstream.baseUrl,
      apiKey: 'sk-backup',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o*'],
      protocols: ['openai-chat'],
      tier: 2,
      weight: 100,
    });

    const { plaintextKey } = repo.createApiKey({ name: 'Log Failure Key' });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const insertSpy = vi
      .spyOn(repo, 'insertRequestLog')
      .mockImplementation(() => {
        throw new Error('SQLITE_BUSY: simulated disk lock');
      });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Log error isolation test' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-flash-studio-attempts')).toBe('1');
    const json = (await res.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(json.choices[0]?.message.content).toBe('Still 200 OK!');

    // P1-3 retries transient SQLITE_BUSY up to 3 times (4 total calls) then falls back to dead-letter,
    // without failing over to backup or marking primary channel as cooling.
    expect(insertSpy).toHaveBeenCalledTimes(4);
    expect(errorSpy).toHaveBeenCalled();
    expect(primaryHits).toBe(1);
    expect(backupHits).toBe(0);
    expect(runtime.isInCooldown(primaryCh.id)).toBe(false);
    expect(runtime.getChannelSnapshot(primaryCh.id).consecutiveFailures).toBe(0);
  });

  it('upstreamRequest safely sanitizes non-Latin-1 / control-char statusMessage and normalizes out-of-range status codes without throwing', async () => {
    const savedProxyEnv = {
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      http_proxy: process.env.http_proxy,
      https_proxy: process.env.https_proxy,
    };
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.http_proxy;
    delete process.env.https_proxy;

    const rawServer = net.createServer((socket) => {
      socket.once('data', (buf) => {
        const reqLine = buf.toString('utf8').split('\r\n')[0] ?? '';
        if (reqLine.includes('/utf8-reason')) {
          const body = JSON.stringify({ ok: true });
          socket.end(
            Buffer.concat([
              Buffer.from('HTTP/1.1 200 \u6210\u529f OK\x7F\r\n', 'utf8'),
              Buffer.from(
                `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
                'utf8',
              ),
            ]),
          );
          return;
        }
        if (reqLine.includes('/out-of-range')) {
          const body = 'invalid status body';
          socket.end(
            `HTTP/1.1 600 Weird Upstream\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
          return;
        }
        socket.end(
          'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
        );
      });
    });

    await new Promise<void>((resolve) => {
      rawServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = rawServer.address();
    if (!addr || typeof addr === 'string') {
      rawServer.close();
      throw new Error('Failed to bind raw TCP server');
    }
    const baseUrl = __regMockOrigin(`http://127.0.0.1:${addr.port}`);

    try {
      // 1. Non-ASCII / control-char statusMessage on wire must not throw TypeError in new Response
      const utf8Resp = await upstreamRequest(`${baseUrl}/utf8-reason`, {
        method: 'GET',
      });
      expect(utf8Resp.status).toBe(200);
      expect(utf8Resp.statusText).toContain('OK');
      expect(await utf8Resp.json()).toEqual({ ok: true });

      // 2. Out-of-range status code (600) must be normalized safely to 502 instead of throwing RangeError
      const invalidStatusResp = await upstreamRequest(
        `${baseUrl}/out-of-range`,
        { method: 'GET' },
      );
      expect(invalidStatusResp.status).toBe(502);
      expect(await invalidStatusResp.text()).toBe('invalid status body');

      // 3. Direct non-Latin-1 (>0xFF) statusMessage injected on IncomingMessage is also sanitized safely
      const origRequest = http.request.bind(http);
      vi.spyOn(http, 'request').mockImplementation(((
        url: unknown,
        options: unknown,
        cb?: (res: http.IncomingMessage) => void,
      ) => {
        const wrappedCb =
          typeof cb === 'function'
            ? (res: http.IncomingMessage) => {
                res.statusMessage = '网关成功 OK';
                cb(res);
              }
            : undefined;
        return origRequest(
          url as URL,
          options as http.RequestOptions,
          wrappedCb,
        );
      }) as typeof http.request);

      const unicodeReasonResp = await upstreamRequest(`${baseUrl}/utf8-reason`, {
        method: 'GET',
      });
      expect(unicodeReasonResp.status).toBe(200);
      expect(unicodeReasonResp.statusText).toBe('OK');
      expect(await unicodeReasonResp.json()).toEqual({ ok: true });
    } finally {
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
      for (const [k, v] of Object.entries(savedProxyEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });
});

describe('v0.7.2 M2: 后台单飞去重、告警缓存上限、分批清理与异步安全', () => {
  it('UsagePoller deduplicates concurrent refreshChannel calls for the same channel (single-flight)', async () => {
    let upstreamHits = 0;
    const upstream = await startMockServer(async (req, res) => {
      if (req.url === '/user/balance') {
        upstreamHits += 1;
        await new Promise((r) => setTimeout(r, 80));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            is_available: true,
            balance_infos: [{ currency: 'CNY', total_balance: '88.50' }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { db, repo, runtime, notifier } = setupGateway();
    const poller = new UsagePoller(repo, runtime, notifier, db);

    const ch = repo.createChannel({
      name: 'DeepSeek SingleFlight',
      providerPreset: 'deepseek-official',
      baseUrl: `${upstream.baseUrl}/v1`,
      apiKey: 'sk-ds-test',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-*'],
      protocols: ['openai-chat'],
      quotaProbeType: 'deepseek-balance',
      tier: 2,
    });

    const results = await Promise.all([
      poller.refreshChannel(ch),
      poller.refreshChannel(ch),
      poller.refreshChannel(ch),
      poller.refreshChannel(ch),
      poller.refreshChannel(ch),
    ]);

    expect(upstreamHits).toBe(1);
    for (const snap of results) {
      expect(snap).not.toBeNull();
      expect(snap?.source).toBe('deepseek-balance');
      expect(snap?.balance?.remaining).toBe(88.5);
      expect(snap?.error).toBe('');
    }

    // After in-flight promise settles, a new refresh triggers a fresh upstream request
    const nextSnap = await poller.refreshChannel(ch);
    expect(upstreamHits).toBe(2);
    expect(nextSnap?.balance?.remaining).toBe(88.5);
  });

  it('AlertNotifier strictly bounds lastSentByKey to <= 500 entries under >500 unique dedupeKeys', () => {
    const { db } = setupGateway();
    db.updateSystemSettings({
      webhook: {
        enabled: true,
        provider: 'generic',
        url: 'http://127.0.0.1:9/noop-webhook',
        telegramChatId: '',
        minIntervalSec: 600,
        events: {
          allUnavailable: true,
          fallbackTier: true,
          channelCooldown: true,
          quotaGuard: true,
          budgetAlert: true,
          channelErrorRate: true,
        },
      },
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('ok', { status: 200 }),
    );

    const notifier = new AlertNotifier(db);
    const baseNow = Date.now();

    for (let i = 0; i < 650; i += 1) {
      const sent = notifier.notify(
        {
          event: 'all_unavailable',
          title: `Alert #${i}`,
          message: `Dedupe stress test ${i}`,
          dedupeKey: `random-key-${i}-${Math.random().toString(36).slice(2)}`,
        },
        baseNow + i,
      );
      expect(sent).toBe(true);
    }

    const dedupeMap = (
      notifier as unknown as { lastSentByKey: Map<string, number> }
    ).lastSentByKey;
    expect(dedupeMap.size).toBeLessThanOrEqual(500);
    expect(dedupeMap.size).toBe(500);
  });

  it('pruneLogsOlderThanBatched removes expired logs across multiple batches while preserving recent logs', async () => {
    const { db, repo } = setupGateway();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const oldTs = now - 45 * dayMs;
    const recentTs = now - 2 * dayMs;

    const insertStmt = db.raw.prepare(`
      INSERT INTO request_logs (
        id, created_at, api_key_id, channel_id, client_protocol, upstream_protocol,
        translated, request_model, upstream_model, stream, status_code, outcome,
        attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens,
        cache_write_tokens, output_tokens, cost_cny, error_summary, attempt_trace_json
      ) VALUES (
        ?, ?, NULL, NULL, 'openai-chat', 'openai-chat',
        0, 'gpt-4o', 'gpt-4o', 0, 200, 'success',
        1, 0, 50, 100, 10, 0,
        0, 5, 0.001, '', '[]'
      )
    `);

    const expiredCount = 260;
    const recentCount = 25;
    db.raw.exec('BEGIN');
    try {
      for (let i = 0; i < expiredCount; i += 1) {
        insertStmt.run(`req_old_${i}`, oldTs - i * 1000);
      }
      for (let i = 0; i < recentCount; i += 1) {
        insertStmt.run(`req_new_${i}`, recentTs + i * 1000);
      }
      db.raw.exec('COMMIT');
    } catch (err) {
      db.raw.exec('ROLLBACK');
      throw err;
    }

    // Batch size 100 forces 3 iterations (100 + 100 + 60)
    const deleted = await repo.pruneLogsOlderThanBatched(30, now, 100);
    expect(deleted).toBe(expiredCount);

    const remaining = repo.queryRequestLogs({ limit: 100 });
    expect(remaining.total).toBe(recentCount);
    expect(remaining.items.every((item) => item.id.startsWith('req_new_'))).toBe(
      true,
    );
  });

  it('serveWebStatic sends etag and gzip encoding for >=1KB static text and replies 304 Not Modified for matching if-none-match', async () => {
    const dir = createTempDir('flash-studio-v072-static-');
    const webDir = path.join(dir, 'web-dist');
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });

    const htmlContent = `<!doctype html><html><body>${'<p>Flash Studio Static Cache & Gzip Test</p>'.repeat(50)}</body></html>`;
    const jsContent = `export const banner = ${JSON.stringify('Flash Studio v0.7.2 static asset payload. '.repeat(80))};\n`;
    expect(Buffer.byteLength(jsContent, 'utf8')).toBeGreaterThanOrEqual(1024);

    fs.writeFileSync(path.join(webDir, 'index.html'), htmlContent, 'utf8');
    fs.writeFileSync(
      path.join(webDir, 'assets', 'bundle-AbCd1234.js'),
      jsContent,
      'utf8',
    );

    const { app } = setupGateway({
      dataDir: path.join(dir, 'data'),
      webDistDir: webDir,
    });

    // 1. Request >=1KB JS asset with Accept-Encoding: gzip
    const res1 = await app.request('/assets/bundle-AbCd1234.js', {
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    });
    expect(res1.status).toBe(200);
    const etag = res1.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(res1.headers.get('content-encoding')).toBe('gzip');
    expect(res1.headers.get('vary')).toBe('accept-encoding');
    expect(res1.headers.get('cache-control')).toContain('immutable');

    const compressedBytes = Buffer.from(await res1.arrayBuffer());
    const inflated = zlib.gunzipSync(compressedBytes).toString('utf8');
    expect(inflated).toBe(jsContent);

    // 2. Conditional GET with matching If-None-Match returns 304 Not Modified
    const res304 = await app.request('/assets/bundle-AbCd1234.js', {
      headers: {
        'accept-encoding': 'gzip',
        'if-none-match': etag!,
      },
    });
    expect(res304.status).toBe(304);
    expect(res304.headers.get('etag')).toBe(etag);
    expect(res304.headers.get('vary')).toBe('accept-encoding');
    expect(await res304.text()).toBe('');

    // 3. Representation-specific ETags: gzip vs identity get distinct ETags and independent 304 hits
    const resPlain = await app.request('/assets/bundle-AbCd1234.js');
    expect(resPlain.status).toBe(200);
    expect(resPlain.headers.get('content-encoding')).toBeNull();
    const plainEtag = resPlain.headers.get('etag');
    expect(plainEtag).toBeTruthy();
    expect(etag).not.toBe(plainEtag);
    expect(etag).toBe(plainEtag!.replace(/"$/, '-gzip"'));
    expect(await resPlain.text()).toBe(jsContent);

    // Matching plain ETag without gzip -> 304
    const resPlain304 = await app.request('/assets/bundle-AbCd1234.js', {
      headers: { 'if-none-match': plainEtag! },
    });
    expect(resPlain304.status).toBe(304);
    expect(resPlain304.headers.get('etag')).toBe(plainEtag);
    expect(resPlain304.headers.get('vary')).toBe('accept-encoding');

    // Sending plain ETag with Accept-Encoding: gzip must NOT falsely match 304
    const resMismatch = await app.request('/assets/bundle-AbCd1234.js', {
      headers: {
        'accept-encoding': 'gzip',
        'if-none-match': plainEtag!,
      },
    });
    expect(resMismatch.status).toBe(200);
    expect(resMismatch.headers.get('etag')).toBe(etag);

    // 4. Missing /assets/missing.js returns 404 (no HTML fallback / immutable cache),
    // while SPA fallback routes return index.html with no-cache (not immutable)
    const resMissingAsset = await app.request('/assets/missing.js');
    expect(resMissingAsset.status).toBe(404);
    expect(resMissingAsset.headers.get('cache-control') ?? '').not.toContain(
      'immutable',
    );

    const resSpaFallback = await app.request('/app/nonexistent-view');
    expect(resSpaFallback.status).toBe(200);
    expect(resSpaFallback.headers.get('content-type')).toContain('text/html');
    expect(resSpaFallback.headers.get('cache-control')).toBe('no-cache');
    expect(resSpaFallback.headers.get('cache-control')).not.toContain(
      'immutable',
    );
  });

  it('GET /api/stats/overview exposes channelGroup & quotaProbeType on channels and DELETE /api/logs/prune runs batched pruning', async () => {
    const { app, repo } = setupGateway();

    const ch = repo.createChannel({
      name: 'Overview Meta Channel',
      providerPreset: 'deepseek-official',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-meta-test',
      upstreamModel: 'deepseek-chat',
      modelPatterns: ['deepseek-*'],
      protocols: ['openai-chat'],
      channelGroup: 'vip-pool',
      quotaProbeType: 'deepseek-balance',
      tier: 2,
    });

    const overviewRes = await app.request('/api/stats/overview');
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      channels: Array<{
        id: string;
        channelGroup: string;
        quotaProbeType: string;
      }>;
    };
    const found = overview.channels.find((item) => item.id === ch.id);
    expect(found).toBeDefined();
    expect(found?.channelGroup).toBe('vip-pool');
    expect(found?.quotaProbeType).toBe('deepseek-balance');

    const batchedSpy = vi.spyOn(repo, 'pruneLogsOlderThanBatched');
    const pruneRes = await app.request('/api/logs/prune?days=0', {
      method: 'DELETE',
    });
    expect(pruneRes.status).toBe(200);
    expect(batchedSpy).toHaveBeenCalledWith(0);
  });

  it('async hashPassword / verifyPassword accepts correct password and rejects wrong or malformed inputs', async () => {
    const secret = 'Fl@shStud1o-v0.7.2-AsyncScrypt!';
    const storedHash = await hashPassword(secret);

    expect(storedHash.startsWith('scrypt:v1:')).toBe(true);
    expect(await verifyPassword(secret, storedHash)).toBe(true);
    expect(await verifyPassword('WrongPassword123', storedHash)).toBe(false);
    expect(await verifyPassword(secret, 'invalid-hash-format')).toBe(false);
  });

  it('POST /api/stats/magpie-snapshot/sync writes snapshot file asynchronously and returns snapshot in response body', async () => {
    const { app, config } = setupGateway();

    const res = await app.request('/api/stats/magpie-snapshot/sync', {
      method: 'POST',
    });
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      ok: boolean;
      filePath: string;
      bytes: number;
      syncedAt: number;
      snapshot: {
        schemaVersion: number;
        service: string;
        redacted: boolean;
        generatedAt: string;
      };
    };

    expect(body.ok).toBe(true);
    expect(body.bytes).toBeGreaterThan(0);
    expect(typeof body.syncedAt).toBe('number');
    expect(body.snapshot).toBeDefined();
    expect(body.snapshot.service).toBe('flash-studio');
    expect(body.snapshot.schemaVersion).toBe(3);
    expect(body.snapshot.redacted).toBe(true);

    const expectedPath = path.join(config.dataDir, 'magpie-snapshot.json');
    expect(body.filePath).toBe(expectedPath);
    expect(fs.existsSync(expectedPath)).toBe(true);

    const diskJson = JSON.parse(fs.readFileSync(expectedPath, 'utf8')) as {
      service: string;
      generatedAt: string;
    };
    expect(diskJson.service).toBe('flash-studio');
    expect(diskJson.generatedAt).toBe(body.snapshot.generatedAt);
  });
});

describe('v0.7.2 M3: 优雅停机门控与数据库幂等关闭', () => {
  it('returns 503 with shutting_down status on /health and 503 + connection: close on all proxy & billing routes when shutting down', async () => {
    let shuttingDown = false;
    const { app, repo } = setupGateway({}, { isShuttingDown: () => shuttingDown });
    const { plaintextKey } = repo.createApiKey({ name: 'Shutdown Gate Key' });

    // Before shutdown, /health returns 200 ok
    const healthyRes = await app.request('/health');
    expect(healthyRes.status).toBe(200);
    expect(((await healthyRes.json()) as { status: string }).status).toBe('ok');

    // Flip shutdown state
    shuttingDown = true;

    const healthDown = await app.request('/health');
    expect(healthDown.status).toBe(503);
    const healthBody = (await healthDown.json()) as { status: string };
    expect(healthBody.status).toBe('shutting_down');

    const chatRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(chatRes.status).toBe(503);
    expect(chatRes.headers.get('connection')).toBe('close');

    const msgRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': plaintextKey,
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(msgRes.status).toBe(503);
    expect(msgRes.headers.get('connection')).toBe('close');
    const msgBody = (await msgRes.json()) as {
      type: string;
      error: { type: string };
    };
    expect(msgBody.type).toBe('error');
    expect(msgBody.error.type).toBe('overloaded_error');

    const quotaRes = await app.request('/v1/quota', {
      headers: { authorization: `Bearer ${plaintextKey}` },
    });
    expect(quotaRes.status).toBe(503);
    expect(quotaRes.headers.get('connection')).toBe('close');

    const billingRes = await app.request('/dashboard/billing/subscription', {
      headers: { authorization: `Bearer ${plaintextKey}` },
    });
    expect(billingRes.status).toBe(503);
    expect(billingRes.headers.get('connection')).toBe('close');
  });

  it('FlashDatabase.close() is idempotent when called multiple times consecutively', () => {
    const dir = createTempDir('flash-studio-v072-dbclose-');
    const fileDb = new FlashDatabase(path.join(dir, 'idempotent.db'));
    expect(fileDb.ping()).toBe(true);
    expect(() => {
      fileDb.close();
      fileDb.close();
    }).not.toThrow();
    expect(fileDb.ping()).toBe(false);

    const memDb = new FlashDatabase(':memory:');
    expect(memDb.ping()).toBe(true);
    expect(() => {
      memDb.close();
      memDb.close();
    }).not.toThrow();
    expect(memDb.ping()).toBe(false);
  });
});
