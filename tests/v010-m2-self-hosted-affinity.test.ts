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
import type { AppConfig } from '../server/config.js';
import { extractAffinityFingerprints } from '../server/core/fingerprint.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import type { SelfHostedTelemetrySnapshot } from '../server/core/self-hosted-poller.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

interface MockServerHandle {
  url: string;
  close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  __clearMockOrigins();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startMockServer(
  handler: http.RequestListener,
): Promise<MockServerHandle> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const handle: MockServerHandle = {
    url: __regMockOrigin(`http://127.0.0.1:${port}`),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  cleanups.push(() => handle.close());
  return handle;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function setupGateway() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v010-m2-'));
  const dbPath = path.join(dir, 'flash.sqlite');
  const db = new FlashDatabase(dbPath);
  const config: AppConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath,
    webDistDir: path.join(dir, 'web-dist'),
    secret: 'test-secret-v010-m2',
    envAdminPassword: '',
    maxBodyBytes: 10 * 1024 * 1024,
    shutdownTimeoutMs: 5000,
    trustProxy: false,
  };
  const repo = new FlashRepository(db, config.secret);
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    startedAt: Date.now(),
  });
  const { plaintextKey: adminKey } = repo.createApiKey({
    name: 'Operator Key',
    ownerUserId: repo.getBootstrapAdminUserId(),
  });

  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { db, repo, runtime, app, adminKey };
}

function makeTelemetry(
  overrides: Partial<SelfHostedTelemetrySnapshot> = {},
): SelfHostedTelemetrySnapshot {
  return {
    engineType: 'vllm',
    engineVersion: '0.8.2',
    metricsSupported: true,
    runningReqs: 0,
    waitingReqs: 0,
    kvCacheUsageRatio: 0.25,
    engineCacheHitRate: 0.65,
    preemptionsTotal: 0,
    totalSlots: null,
    modelLoaded: true,
    vramRatio: null,
    effectiveMaxConcurrency: 8,
    loadFactor: 0.86,
    loadSaturated: false,
    fetchedAt: Date.now(),
    error: '',
    ...overrides,
  };
}

describe('v0.10.0 M2B: Self-Hosted AIMD, Prefix-Cache Affinity & Elastic +1 Sticky Slot', () => {
  it('maintains 20-turn affinity across 3 vLLM replicas with SSE first-byte sticky lock, client_aborted retention, +1 elastic slot, KV>=92% non-overwriting overflow, and 503 failover rebind', async () => {
    interface ReplicaController {
      id: string;
      hits: number;
      lastSessionHeader: string;
      fail503: boolean;
      holdStreamGate: (() => void) | null;
      holdNextStream: boolean;
      holdNextNonStream: boolean;
      nonStreamGate: (() => void) | null;
      nonStreamArrived: (() => void) | null;
      server?: MockServerHandle;
    }

    const replicas: ReplicaController[] = ['R1', 'R2', 'R3'].map((id) => ({
      id,
      hits: 0,
      lastSessionHeader: '',
      fail503: false,
      holdStreamGate: null,
      holdNextStream: false,
      holdNextNonStream: false,
      nonStreamGate: null,
      nonStreamArrived: null,
    }));

    for (const r of replicas) {
      r.server = await startMockServer(async (req, res) => {
        const raw = await readBody(req);
        r.hits += 1;
        r.lastSessionHeader = String(req.headers['x-session-id'] ?? '');
        const body = JSON.parse(raw || '{}') as { stream?: boolean };

        if (r.fail503) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Engine overloaded' } }));
          return;
        }

        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              id: `sse-${r.id}-${r.hits}`,
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: `first-${r.id}` } }],
            })}\n\n`,
          );
          if (r.holdNextStream) {
            r.holdNextStream = false;
            await new Promise<void>((resolve) => {
              r.holdStreamGate = resolve;
              req.on('close', resolve);
            });
          }
          if (!res.writableEnded) {
            res.write(
              `data: ${JSON.stringify({
                id: `sse-${r.id}-${r.hits}`,
                object: 'chat.completion.chunk',
                choices: [
                  {
                    index: 0,
                    delta: { content: '-done' },
                    finish_reason: 'stop',
                  },
                ],
                usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
              })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
          }
          return;
        }

        if (r.holdNextNonStream) {
          r.holdNextNonStream = false;
          const gate = new Promise<void>((resolve) => {
            r.nonStreamGate = resolve;
          });
          r.nonStreamArrived?.();
          r.nonStreamArrived = null;
          await gate;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chat-${r.id}-${r.hits}`,
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `reply-${r.id}` },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
          }),
        );
      });
    }

    const { repo, runtime, app, adminKey } = setupGateway();
    const channels = replicas.map((r, idx) =>
      repo.createChannel({
        name: `vLLM-${r.id}`,
        providerPreset: 'vllm',
        baseUrl: r.server!.url,
        apiKey: '',
        authType: 'none',
        upstreamModel: 'qwen-32b',
        modelPatterns: ['qwen-32b'],
        protocols: ['openai-chat'],
        tier: 1,
        weight: 100,
        concurrencyMode: 'manual',
        maxConcurrency: 1,
        minConcurrency: 1,
      }),
    );

    const sessionId = 'session-vllm-20turn-001';
    const sendTurn = (
      turn: number,
      opts?: { stream?: boolean; sid?: string },
    ) =>
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminKey}`,
          'content-type': 'application/json',
          'x-session-id': opts?.sid ?? sessionId,
        },
        body: JSON.stringify({
          model: 'qwen-32b',
          stream: opts?.stream ?? false,
          messages: [{ role: 'user', content: `Turn ${turn}` }],
        }),
      });

    // Turn 1 (Streaming): lock sticky immediately on first byte BEFORE stream finishes!
    replicas[0]!.holdNextStream = true;
    const t1Res = await sendTurn(1, { stream: true });
    expect(t1Res.status).toBe(200);
    const pinnedName = decodeURIComponent(
      t1Res.headers.get('x-flash-studio-channel') ?? '',
    );
    const pinnedIdx = channels.findIndex((c) => c.name === pinnedName);
    expect(pinnedIdx).toBeGreaterThanOrEqual(0);
    const pinnedChannel = channels[pinnedIdx]!;
    const pinnedReplica = replicas[pinnedIdx]!;

    // Verify sticky is ALREADY locked while the SSE stream is still open!
    expect(runtime.getStickyCount()).toBe(1);
    expect(pinnedReplica.lastSessionHeader).toBe(sessionId);

    // Release rest of Turn 1 stream and drain
    pinnedReplica.holdStreamGate?.();
    const t1Body = await t1Res.text();
    expect(t1Body).toContain(`first-${pinnedReplica.id}`);

    // Turn 2 (Streaming client_aborted): abort mid-stream and verify sticky is RETAINED!
    pinnedReplica.holdNextStream = true;
    const t2Res = await sendTurn(2, { stream: true });
    expect(t2Res.status).toBe(200);
    expect(t2Res.headers.get('x-flash-studio-sticky')).toBe('1');
    const reader = t2Res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    pinnedReplica.holdStreamGate?.();
    await new Promise((r) => setTimeout(r, 30));

    // Verify client_aborted logged & Turn 3 still hits pinnedChannel with sticky=1!
    const logsAfterAbort = repo.queryRequestLogs({ limit: 5 }).items;
    expect(logsAfterAbort.some((l) => l.outcome === 'client_aborted')).toBe(
      true,
    );

    const t3Res = await sendTurn(3);
    expect(t3Res.status).toBe(200);
    expect(t3Res.headers.get('x-flash-studio-sticky')).toBe('1');
    expect(
      decodeURIComponent(t3Res.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(pinnedChannel.name);

    // Turns 4..18: steady-state 15 turns all stick to pinnedChannel
    for (let turn = 4; turn <= 18; turn += 1) {
      const r = await sendTurn(turn);
      expect(r.status).toBe(200);
      expect(r.headers.get('x-flash-studio-sticky')).toBe('1');
      expect(
        decodeURIComponent(r.headers.get('x-flash-studio-channel') ?? ''),
      ).toBe(pinnedChannel.name);
    }

    // Turn 19: Elastic +1 sticky slot when active === effectiveMax (1) AND KV < 90%
    runtime.setSelfHostedTelemetry(
      pinnedChannel.id,
      makeTelemetry({ kvCacheUsageRatio: 0.45, waitingReqs: 0 }),
      pinnedChannel,
    );
    // Hold 1 active slot on pinnedChannel (active === effectiveMax === 1)
    expect(runtime.tryAcquire(pinnedChannel.id, 1, null)).toBe(true);
    expect(runtime.getActiveCount(pinnedChannel.id)).toBe(1);

    // Sticky Turn 19 borrows the +1 elastic slot on pinnedChannel!
    // While Turn 19 is in-flight (active === 2, elastic slot in use), verify a 2nd concurrent
    // sticky request overflows to another replica without overwriting sticky!
    pinnedReplica.holdNextNonStream = true;
    const arrivedElastic = new Promise<void>((resolve) => {
      pinnedReplica.nonStreamArrived = resolve;
    });
    const t19Promise = sendTurn(19);
    await arrivedElastic;
    expect(runtime.getActiveCount(pinnedChannel.id)).toBe(2);
    expect(runtime.isElasticSlotInUse(pinnedChannel.id)).toBe(true);

    // 2nd concurrent sticky turn while elastic slot is already occupied overflows cleanly
    const t19bRes = await sendTurn(191);
    expect(t19bRes.status).toBe(200);
    expect(
      decodeURIComponent(t19bRes.headers.get('x-flash-studio-channel') ?? ''),
    ).not.toBe(pinnedChannel.name);

    // Release Turn 19 and the held normal slot
    pinnedReplica.nonStreamGate?.();
    pinnedReplica.nonStreamGate = null;
    const t19Res = await t19Promise;
    expect(t19Res.status).toBe(200);
    expect(t19Res.headers.get('x-flash-studio-sticky')).toBe('1');
    expect(
      decodeURIComponent(t19Res.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(pinnedChannel.name);
    runtime.release(pinnedChannel.id);
    expect(runtime.getActiveCount(pinnedChannel.id)).toBe(0);
    expect(runtime.isElasticSlotInUse(pinnedChannel.id)).toBe(false);

    // Temporary overflow when KV >= 92% and active === effectiveMax: overflows WITHOUT overwriting sticky!
    runtime.setSelfHostedTelemetry(
      pinnedChannel.id,
      makeTelemetry({ kvCacheUsageRatio: 0.93, waitingReqs: 0 }),
      pinnedChannel,
    );
    expect(runtime.tryAcquire(pinnedChannel.id, 1, null)).toBe(true);

    const overflowRes = await sendTurn(20);
    expect(overflowRes.status).toBe(200);
    expect(overflowRes.headers.get('x-flash-studio-sticky')).toBe('0');
    const overflowChannelName = decodeURIComponent(
      overflowRes.headers.get('x-flash-studio-channel') ?? '',
    );
    expect(overflowChannelName).not.toBe(pinnedChannel.name);

    // Release pinnedChannel slot and drop KV back to healthy -> next turn MUST return to pinnedChannel!
    runtime.release(pinnedChannel.id);
    runtime.setSelfHostedTelemetry(
      pinnedChannel.id,
      makeTelemetry({ kvCacheUsageRatio: 0.3, waitingReqs: 0 }),
      pinnedChannel,
    );
    const backRes = await sendTurn(21);
    expect(backRes.status).toBe(200);
    expect(backRes.headers.get('x-flash-studio-sticky')).toBe('1');
    expect(
      decodeURIComponent(backRes.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe(pinnedChannel.name);

    // Replica 503 failover: seamlessly fails over to Replica #2 AND rebinds sticky!
    pinnedReplica.fail503 = true;
    const failoverRes = await sendTurn(22);
    expect(failoverRes.status).toBe(200);
    expect(failoverRes.headers.get('x-flash-studio-attempts')).toBe('2');
    const newPinnedName = decodeURIComponent(
      failoverRes.headers.get('x-flash-studio-channel') ?? '',
    );
    expect(newPinnedName).not.toBe(pinnedChannel.name);

    // Next turn stays sticky on the newly bound replica!
    const afterFailoverRes = await sendTurn(23);
    expect(afterFailoverRes.status).toBe(200);
    expect(afterFailoverRes.headers.get('x-flash-studio-sticky')).toBe('1');
    expect(
      decodeURIComponent(
        afterFailoverRes.headers.get('x-flash-studio-channel') ?? '',
      ),
    ).toBe(newPinnedName);
  });

  it('clusters cold-start sessions sharing >1KB system+tools via Bounded-Load HRW and distributes coarse metadata.user_id workspaces', async () => {
    const hitCounts = new Map<string, number>();
    const servers: MockServerHandle[] = [];
    for (const label of ['Replica-A', 'Replica-B', 'Replica-C']) {
      hitCounts.set(label, 0);
      const srv = await startMockServer(async (req, res) => {
        await readBody(req);
        hitCounts.set(label, (hitCounts.get(label) ?? 0) + 1);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chat-${label}`,
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: label },
                finish_reason: 'stop',
              },
            ],
          }),
        );
      });
      servers.push(srv);
    }

    const { repo, runtime, app } = setupGateway();
    const chs = servers.map((srv, idx) =>
      repo.createChannel({
        name: `Replica-${String.fromCharCode(65 + idx)}`,
        providerPreset: 'vllm',
        baseUrl: srv.url,
        apiKey: '',
        authType: 'none',
        upstreamModel: 'qwen-coder',
        modelPatterns: ['qwen-coder'],
        protocols: ['openai-chat'],
        tier: 1,
        weight: 100,
        concurrencyMode: 'manual',
        maxConcurrency: 8,
      }),
    );

    const sharedSystem =
      'You are an expert TypeScript compiler engineer working on a monorepo. '.repeat(
        25,
      );
    const sharedTools = [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Reads a file from disk with line bounds.',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      },
    ];

    // 1. 8 distinct new users (distinct API keys & distinct first user msgs) with identical >1KB system+tools
    const chosenReplicas = new Set<string>();
    for (let i = 0; i < 8; i += 1) {
      const { plaintextKey } = repo.createApiKey({
        name: `Dev Key ${i}`,
        ownerUserId: repo.getBootstrapAdminUserId(),
      });
      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'qwen-coder',
          messages: [
            { role: 'system', content: sharedSystem },
            { role: 'user', content: `Unique cold-start task #${i}` },
          ],
          tools: sharedTools,
        }),
      });
      expect(res.status).toBe(200);
      chosenReplicas.add(
        decodeURIComponent(res.headers.get('x-flash-studio-channel') ?? ''),
      );
    }
    // All 8 cold-start sessions with identical prefix co-located onto the exact same HRW replica!
    expect(chosenReplicas.size).toBe(1);

    // 2. Bounded-load overflow: if that winning replica has heavy activeLoad (> 1.25x avg), new session spills over!
    const winnerName = Array.from(chosenReplicas)[0]!;
    const winnerCh = chs.find((c) => c.name === winnerName)!;
    for (let k = 0; k < 5; k += 1) {
      runtime.tryAcquire(winnerCh.id, 8, null);
    }
    const { plaintextKey: spillKey } = repo.createApiKey({
      name: 'Spillover Key',
      ownerUserId: repo.getBootstrapAdminUserId(),
    });
    const spillRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${spillKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-coder',
        messages: [
          { role: 'system', content: sharedSystem },
          { role: 'user', content: 'Overloaded spillover cold-start task' },
        ],
        tools: sharedTools,
      }),
    });
    expect(spillRes.status).toBe(200);
    expect(
      decodeURIComponent(spillRes.headers.get('x-flash-studio-channel') ?? ''),
    ).not.toBe(winnerName);
    for (let k = 0; k < 5; k += 1) {
      runtime.release(winnerCh.id);
    }

    // 3. Plain metadata.user_id across 3 workspaces produces distinct sessionKeys and distributes across replicas
    const wsKeys = new Set<string>();
    const wsTargets = new Set<string>();
    const { plaintextKey: multiWsKey, record: multiWsRec } = repo.createApiKey({
      name: 'Multi Workspace Key',
      ownerUserId: repo.getBootstrapAdminUserId(),
    });
    for (let w = 0; w < 9; w += 1) {
      const wsBody = {
        model: 'qwen-coder',
        metadata: { user_id: 'alice_dev' },
        messages: [
          {
            role: 'system',
            content:
              `Workspace #${w} dedicated instructions for repo-${w * 17}: ` +
              'A'.repeat(1200 + w * 31),
          },
          { role: 'user', content: `Refactor module ${w}` },
        ],
      };
      const fp = extractAffinityFingerprints({
        apiKeyId: multiWsRec.id,
        protocol: 'openai-chat',
        model: 'qwen-coder',
        headers: new Headers(),
        body: wsBody,
      });
      wsKeys.add(fp.sessionKey);

      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${multiWsKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(wsBody),
      });
      expect(res.status).toBe(200);
      wsTargets.add(
        decodeURIComponent(res.headers.get('x-flash-studio-channel') ?? ''),
      );
    }
    expect(wsKeys.size).toBe(9);
    expect(wsTargets.size).toBeGreaterThanOrEqual(2);
  });

  it('pre-filters channels exceeding maxContextTokens (95% margin) and returns 400 when all compatible channels exceed context', async () => {
    let smallHits = 0;
    let largeHits = 0;
    const smallSrv = await startMockServer(async (req, res) => {
      await readBody(req);
      smallHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'small',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'small' }, finish_reason: 'stop' }],
        }),
      );
    });
    const largeSrv = await startMockServer(async (req, res) => {
      await readBody(req);
      largeHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'large',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'large' }, finish_reason: 'stop' }],
        }),
      );
    });

    const { repo, app, adminKey } = setupGateway();
    const smallCh = repo.createChannel({
      name: 'Local-16K',
      providerPreset: 'vllm',
      baseUrl: smallSrv.url,
      apiKey: '',
      authType: 'none',
      upstreamModel: 'qwen-ctx',
      modelPatterns: ['qwen-ctx'],
      protocols: ['openai-chat'],
      tier: 1,
      maxContextTokens: 16_384,
    });
    const largeCh = repo.createChannel({
      name: 'Cloud-128K',
      providerPreset: 'custom',
      baseUrl: largeSrv.url,
      apiKey: 'sk-large',
      upstreamModel: 'qwen-ctx',
      modelPatterns: ['qwen-ctx'],
      protocols: ['openai-chat'],
      tier: 2,
      sourceType: 'official_payg',
      maxContextTokens: 128_000,
    });

    // ~24K token prompt (~74K chars with punctuation) skips Local-16K cleanly and routes to Cloud-128K
    const longPrompt =
      'Please review this file, refactor the error handling, and add unit tests. '.repeat(
        1_000,
      );
    const res1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-ctx',
        messages: [{ role: 'user', content: longPrompt }],
      }),
    });
    expect(res1.status).toBe(200);
    expect(
      decodeURIComponent(res1.headers.get('x-flash-studio-channel') ?? ''),
    ).toBe('Cloud-128K');
    expect(smallHits).toBe(0);
    expect(largeHits).toBe(1);

    // Disable Cloud-128K -> all compatible channels exceed context -> clear 400 invalid_request_error
    repo.updateChannel(largeCh.id, { enabled: false });
    const res2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-ctx',
        messages: [{ role: 'user', content: longPrompt }],
      }),
    });
    expect(res2.status).toBe(400);
    const errJson = (await res2.json()) as {
      error: { type: string; message: string };
    };
    expect(errJson.error.type).toBe('invalid_request_error');
    expect(errJson.error.message).toContain('context_length_exceeded');
    expect(smallHits).toBe(0);
    expect(smallCh.maxContextTokens).toBe(16_384);
  });

  it('tunes self-hosted concurrency via AIMD (additive increase under healthy load, multiplicative decrease on KV>=92%, preemption, and 503)', () => {
    const { repo, runtime } = setupGateway();
    const ch = repo.createChannel({
      name: 'vLLM-AIMD',
      providerPreset: 'vllm',
      baseUrl: 'http://127.0.0.1:8000',
      apiKey: '',
      authType: 'none',
      upstreamModel: 'qwen-32b',
      protocols: ['openai-chat'],
      concurrencyMode: 'auto',
      minConcurrency: 2,
      maxConcurrency: 12,
    });

    const t0 = 1_760_000_000_000;
    // Initial seed for vLLM auto mode is clamp(8, min=2, max=12) = 8
    expect(runtime.getEffectiveMaxConcurrency(ch, t0)).toBe(8);

    // Initialize telemetry at low load -> stays 8
    runtime.setSelfHostedTelemetry(
      ch.id,
      makeTelemetry({ runningReqs: 2, kvCacheUsageRatio: 0.3, preemptionsTotal: 0 }),
      ch,
      undefined,
      t0,
    );
    expect(runtime.getEffectiveMaxConcurrency(ch, t0)).toBe(8);

    // High external runningReqs alone (0 gateway active slots) must NOT increase idle gateway concurrency
    runtime.setSelfHostedTelemetry(
      ch.id,
      makeTelemetry({ runningReqs: 7, kvCacheUsageRatio: 0.5, waitingReqs: 0, preemptionsTotal: 0 }),
      ch,
      undefined,
      t0 + 5_000,
    );
    expect(runtime.getEffectiveMaxConcurrency(ch, t0 + 5_000)).toBe(8);

    // Gateway-observed high healthy load (7 active slots >= ceil(0.8 * 8) = 7, KV=0.5, waiting=0, 0 errors) -> +1 to 9
    for (let i = 0; i < 7; i += 1) {
      expect(runtime.tryAcquire(ch.id, 8, null, t0 + 6_000)).toBe(true);
    }
    for (let i = 0; i < 7; i += 1) {
      runtime.release(ch.id);
    }
    runtime.setSelfHostedTelemetry(
      ch.id,
      makeTelemetry({ runningReqs: 7, kvCacheUsageRatio: 0.5, waitingReqs: 0, preemptionsTotal: 0 }),
      ch,
      undefined,
      t0 + 10_000,
    );
    expect(runtime.getEffectiveMaxConcurrency(ch, t0 + 10_000)).toBe(9);

    // Within 30s increase interval -> does NOT increase again prematurely
    for (let i = 0; i < 8; i += 1) {
      expect(runtime.tryAcquire(ch.id, 9, null, t0 + 20_000)).toBe(true);
    }
    for (let i = 0; i < 8; i += 1) {
      runtime.release(ch.id);
    }
    runtime.setSelfHostedTelemetry(
      ch.id,
      makeTelemetry({ runningReqs: 8, kvCacheUsageRatio: 0.5, waitingReqs: 0, preemptionsTotal: 0 }),
      ch,
      undefined,
      t0 + 25_000,
    );
    expect(runtime.getEffectiveMaxConcurrency(ch, t0 + 25_000)).toBe(9);

    // After 30s -> increases +1 to 10
    runtime.setSelfHostedTelemetry(
      ch.id,
      makeTelemetry({ runningReqs: 8, kvCacheUsageRatio: 0.5, waitingReqs: 0, preemptionsTotal: 0 }),
      ch,
      undefined,
      t0 + 41_000,
    );
    expect(runtime.getEffectiveMaxConcurrency(ch, t0 + 41_000)).toBe(10);

    // KV >= 92% -> immediate multiplicative decrease floor(10 * 0.7) = 7
    runtime.setSelfHostedTelemetry(
      ch.id,
      makeTelemetry({ runningReqs: 9, kvCacheUsageRatio: 0.93, waitingReqs: 0, preemptionsTotal: 0 }),
      ch,
      undefined,
      t0 + 45_000,
    );
    expect(runtime.getEffectiveMaxConcurrency(ch, t0 + 45_000)).toBe(7);

    // Within 15s decrease cooldown -> no double cut
    runtime.setSelfHostedTelemetry(
      ch.id,
      makeTelemetry({ runningReqs: 7, kvCacheUsageRatio: 0.94, waitingReqs: 0, preemptionsTotal: 1 }),
      ch,
      undefined,
      t0 + 50_000,
    );
    expect(runtime.getEffectiveMaxConcurrency(ch, t0 + 50_000)).toBe(7);

    // After 15s cooldown -> preemption delta (1 -> 3) triggers floor(7 * 0.7) = 4
    runtime.setSelfHostedTelemetry(
      ch.id,
      makeTelemetry({ runningReqs: 5, kvCacheUsageRatio: 0.7, waitingReqs: 0, preemptionsTotal: 3 }),
      ch,
      undefined,
      t0 + 62_000,
    );
    expect(runtime.getEffectiveMaxConcurrency(ch, t0 + 62_000)).toBe(4);

    // Upstream 503 after 15s cooldown -> floor(4 * 0.7) = 2 (clamped at minConcurrency=2)
    runtime.recordSelfHostedError(ch, 503, t0 + 80_000);
    expect(runtime.getEffectiveMaxConcurrency(ch, t0 + 80_000)).toBe(2);

    // Another 503 after cooldown -> never drops below minConcurrency=2
    runtime.recordSelfHostedError(ch, 503, t0 + 100_000);
    expect(runtime.getEffectiveMaxConcurrency(ch, t0 + 100_000)).toBe(2);
  });

  it('injects keep_alive: "30m" for Ollama keepWarm channels and uses engine-aware zero-token recovery probes', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    let ollamaVersionProbes = 0;
    const ollamaSrv = await startMockServer(async (req, res) => {
      if (req.url === '/api/version') {
        ollamaVersionProbes += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '0.6.2' }));
        return;
      }
      const raw = await readBody(req);
      capturedBody = JSON.parse(raw || '{}') as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'ollama-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'warm ollama' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });

    let llamaReady = false;
    let llamaHealthProbes = 0;
    const llamaSrv = await startMockServer(async (req, res) => {
      if (req.url === '/health') {
        llamaHealthProbes += 1;
        res.writeHead(llamaReady ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: llamaReady ? 'ok' : 'loading model' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { db, repo, runtime, app, adminKey } = setupGateway();
    const ollamaCh = repo.createChannel({
      name: 'Local Ollama',
      providerPreset: 'ollama',
      baseUrl: `${ollamaSrv.url}/v1`,
      apiKey: '',
      authType: 'none',
      upstreamModel: 'qwen2.5-coder:32b',
      modelPatterns: ['qwen2.5-coder:32b'],
      protocols: ['openai-chat'],
      keepWarm: true,
    });
    const llamaCh = repo.createChannel({
      name: 'Local llama.cpp',
      providerPreset: 'llamacpp',
      baseUrl: `${llamaSrv.url}/v1`,
      apiKey: '',
      authType: 'none',
      upstreamModel: 'llama-3-8b',
      modelPatterns: ['llama-3-8b'],
      protocols: ['openai-chat'],
    });

    // 1. Ollama keepWarm injects keep_alive: "30m"
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen2.5-coder:32b',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(res.status).toBe(200);
    expect(capturedBody?.keep_alive).toBe('30m');

    // 2. Engine-aware recovery probes
    const maintenance = new BackgroundMaintenance(db, repo, runtime);
    const ollamaProbe = await maintenance.probeChannelRecovery(ollamaCh);
    expect(ollamaProbe.ok).toBe(true);
    expect(ollamaVersionProbes).toBe(1);

    // llama.cpp 503 loading model MUST NOT recover
    const llamaProbeLoading = await maintenance.probeChannelRecovery(llamaCh);
    expect(llamaProbeLoading.ok).toBe(false);
    expect(llamaProbeLoading.recovered).toBe(false);
    expect(llamaHealthProbes).toBe(1);

    // Once llama.cpp returns 200 on /health, it recovers cleanly
    llamaReady = true;
    const llamaProbeReady = await maintenance.probeChannelRecovery(llamaCh);
    expect(llamaProbeReady.ok).toBe(true);
    expect(llamaProbeReady.recovered).toBe(true);
    expect(llamaHealthProbes).toBe(2);
  });

  it('guarantees zero slot, elastic-slot, key-slot, and pendingCost reservation leaks across 400 context/upstream errors, body timeouts, SSE interruptions, and failovers', async () => {
    let srv1Mode: 'ok' | 'err400' | 'err503' | 'body_timeout' | 'sse_drop' = 'ok';
    const srv1 = await startMockServer(async (req, res) => {
      await readBody(req);
      if (srv1Mode === 'err400') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { type: 'invalid_request_error', message: 'Bad parameter' },
          }),
        );
        return;
      }
      if (srv1Mode === 'err503') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Overloaded' } }));
        return;
      }
      if (srv1Mode === 'body_timeout') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"id":"partial"');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 400);
          req.on('close', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        if (!res.writableEnded) res.end();
        return;
      }
      if (srv1Mode === 'sse_drop') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          'data: {"id":"drop-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
        );
        await new Promise((r) => setTimeout(r, 20));
        res.socket?.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'ok-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok-1' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
        }),
      );
    });

    const srv2 = await startMockServer(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'ok-2',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok-2' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
        }),
      );
    });

    const { db, repo, runtime, app } = setupGateway();
    db.updateSystemSettings({ streamTimeoutMs: 60 });

    const wallet = repo.createMember({
      name: 'Leak Guard Wallet',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey, record: keyRec } = repo.createApiKey({
      name: 'Leak Guard Key',
      memberId: wallet.id,
      ownerUserId: repo.getBootstrapAdminUserId(),
      maxConcurrency: 1,
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });

    const ch1 = repo.createChannel({
      name: 'Leak-Replica-1',
      providerPreset: 'vllm',
      baseUrl: srv1.url,
      apiKey: '',
      authType: 'none',
      upstreamModel: 'qwen-leak',
      modelPatterns: ['qwen-leak'],
      protocols: ['openai-chat'],
      tier: 1,
      weight: 200,
      concurrencyMode: 'manual',
      maxConcurrency: 1,
      maxContextTokens: 4096,
    });
    const ch2 = repo.createChannel({
      name: 'Leak-Replica-2',
      providerPreset: 'vllm',
      baseUrl: srv2.url,
      apiKey: '',
      authType: 'none',
      upstreamModel: 'qwen-leak',
      modelPatterns: ['qwen-leak'],
      protocols: ['openai-chat'],
      tier: 2,
      weight: 100,
      concurrencyMode: 'manual',
      maxConcurrency: 1,
      maxContextTokens: 4096,
    });

    const assertZeroLeaks = () => {
      expect(runtime.getActiveCount(ch1.id)).toBe(0);
      expect(runtime.getActiveCount(ch2.id)).toBe(0);
      expect(runtime.isElasticSlotInUse(ch1.id)).toBe(false);
      expect(runtime.isElasticSlotInUse(ch2.id)).toBe(false);
      expect(runtime.getKeyActiveCount(keyRec.id)).toBe(0);
      expect(runtime.getKeyPendingCost(keyRec.id)).toBe(0);
      expect(runtime.getMemberPendingCost(wallet.id)).toBe(0);
    };

    // 1. allContextExceeded 400
    const rCtx = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-leak',
        messages: [
          {
            role: 'user',
            content:
              'Please review this file, refactor the error handling, and add unit tests. '.repeat(
                1000,
              ),
          },
        ],
      }),
    });
    expect(rCtx.status).toBe(400);
    assertZeroLeaks();

    // 2. Non-retryable upstream 400
    srv1Mode = 'err400';
    const r400 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-leak',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(r400.status).toBe(400);
    assertZeroLeaks();

    // 3. Non-stream body read timeout -> fails over to ch2 cleanly
    srv1Mode = 'body_timeout';
    const rTimeout = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-leak',
        messages: [{ role: 'user', content: 'timeout check' }],
      }),
    });
    expect(rTimeout.status).toBe(200);
    assertZeroLeaks();
    runtime.clearCooldown(ch1.id);

    // 4. Pre-first-byte 503 failover from ch1 -> ch2
    srv1Mode = 'err503';
    const rFailover = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-leak',
        messages: [{ role: 'user', content: '503 check' }],
      }),
    });
    expect(rFailover.status).toBe(200);
    assertZeroLeaks();
    runtime.clearCooldown(ch1.id);

    // 5. Mid-stream SSE socket drop (stream_interrupted)
    srv1Mode = 'sse_drop';
    const rSseDrop = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-leak',
        stream: true,
        messages: [{ role: 'user', content: 'sse drop' }],
      }),
    });
    expect(rSseDrop.status).toBe(200);
    await rSseDrop.text();
    await new Promise((r) => setTimeout(r, 25));
    assertZeroLeaks();

    // Extra release() never drives activeCount negative
    runtime.release(ch1.id);
    runtime.release(ch1.id);
    expect(runtime.getActiveCount(ch1.id)).toBe(0);
  });

  it('calibrates ASCII context estimation without adding output max_tokens reserve against maxContextTokens', async () => {
    const upstreamSrv = await startMockServer(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-ctx',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'fit-8k-ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 3000, completion_tokens: 5 },
        }),
      );
    });

    const { repo, app } = setupGateway();

    repo.createChannel({
      name: 'Local-8K-Context',
      providerPreset: 'vllm',
      baseUrl: upstreamSrv.url,
      apiKey: 'local',
      upstreamModel: 'qwen-8k',
      modelPatterns: ['qwen-8k'],
      protocols: ['openai-chat'],
      sourceType: 'self_hosted',
      maxContextTokens: 8192,
    });
    const { plaintextKey } = repo.createApiKey({ name: 'ctx-key' });

    // ~12,000 ASCII chars -> ~3,000 calibrated tokens (+ 256 reserve = 3,256 <= 8,192 * 0.95)
    // Even with max_tokens: 4096 output limit, the prompt fits without false 400/context overflow!
    const asciiPrompt = 'A'.repeat(12_000);
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-8k',
        max_tokens: 4096,
        messages: [{ role: 'user', content: asciiPrompt }],
      }),
    });
    expect(res.status).toBe(200);
  });
});
