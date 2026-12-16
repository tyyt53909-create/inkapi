import {
  clearTestLoopbackOrigins as __clearMockOrigins,
  registerTestLoopbackOrigin as __registerMockOrigin,
} from '../server/core/ssrf.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { createGeminiV1BetaRoutes } from '../server/protocols/gemini-routes.js';
import { runChannelInferenceTestHelper } from '../server/routes/channels/probe-helpers.js';

const execFileAsync = promisify(execFile);

function regMockOrigin(origin: string): string {
  __registerMockOrigin(origin);
  return origin;
}

const tempDirs: string[] = [];
const openServers: Array<{ close: (cb: () => void) => void }> = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-v014-m2-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    bodyText: string,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      void handler(req, res, text);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock server');
  }
  return { baseUrl: regMockOrigin(`http://127.0.0.1:${addr.port}`), server };
}

function createTestGateway(opts?: {
  trustProxy?: boolean;
  allowedSetupHosts?: string[];
  publicBaseUrl?: string;
}) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    secret: 'test-v014-m2-secret-0123456789abcdef',
    allowInProcessLoopback: true,
    trustProxy: opts?.trustProxy ?? true,
    allowedSetupHosts: opts?.allowedSetupHosts ?? [],
    ...(opts?.publicBaseUrl ? { publicBaseUrl: opts.publicBaseUrl } : {}),
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const runtime = new RuntimeState(db);

  const coreApp = createApp({
    config,
    db,
    repo,
    identity,
    merchantPortal,
    runtime,
    startedAt: Date.now(),
  });

  // Mount /v1beta on a wrapper Hono app (since server/app.ts is reserved for M5 merge)
  const app = new Hono();
  app.route(
    '/v1beta',
    createGeminiV1BetaRoutes({
      config,
      db,
      repo,
      runtime,
      merchantPortal,
    }),
  );
  app.route('/', coreApp);

  return { dataDir, config, db, repo, identity, merchantPortal, runtime, app };
}

function assertZeroSumLedger(db: FlashDatabase): number {
  const row = db.raw
    .prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS sum_micro FROM ledger_entries',
    )
    .get() as { cnt: number; sum_micro: number };
  expect(Number(row.sum_micro)).toBe(0);
  return Number(row.cnt);
}

afterEach(async () => {
  __clearMockOrigins();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // Ignore already closed
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.14.0 M2: Google Gemini /v1beta Bidirectional Protocol, /v1/embeddings & /setup/gemini-cli', () => {
  it('1. Inbound Gemini /v1beta: models discovery, ?key= query auth without leak, OpenAI Chat translation (tools + multimodal + thinking + JSON), native Gemini passthrough & zero-sum billing', async () => {
    const seenOpenAiRequests: Array<{
      url: string;
      headers: http.IncomingHttpHeaders;
      body: Record<string, unknown>;
    }> = [];
    const seenGeminiRequests: Array<{
      url: string;
      headers: http.IncomingHttpHeaders;
      body: Record<string, unknown>;
    }> = [];

    const openAiUpstream = await startMockServer((req, res, bodyText) => {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      seenOpenAiRequests.push({
        url: req.url ?? '',
        headers: req.headers,
        body: parsed,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_gem_in_1',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                reasoning_content: 'Checking weather tool parameters.',
                tool_calls: [
                  {
                    id: 'call_weather_01',
                    type: 'function',
                    function: {
                      name: 'get_weather',
                      arguments: JSON.stringify({ city: 'Tokyo', days: 3 }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 45,
            total_tokens: 165,
            prompt_tokens_details: { cached_tokens: 20 },
            completion_tokens_details: { reasoning_tokens: 15 },
          },
        }),
      );
    });

    const nativeGeminiUpstream = await startMockServer((req, res, bodyText) => {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      seenGeminiRequests.push({
        url: req.url ?? '',
        headers: req.headers,
        body: parsed,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              index: 0,
              content: {
                role: 'model',
                parts: [{ text: '{"forecast":"sunny","tempC":22}' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 30,
            thoughtsTokenCount: 10,
            cachedContentTokenCount: 25,
            totalTokenCount: 140,
          },
          modelVersion: 'gemini-2.5-pro',
        }),
      );
    });

    const { app, db, repo } = createTestGateway();

    // Channel 1: OpenAI-chat upstream serving gemini-2.5-flash (forces Gemini -> OpenAI Chat translation)
    repo.createChannel({
      name: 'OpenAI Chat Backend for Flash',
      providerPreset: 'custom',
      baseUrl: openAiUpstream.baseUrl,
      apiKey: 'sk-openai-upstream-secret',
      authType: 'bearer',
      upstreamModel: 'deepseek-v4.1-flash',
      modelMap: { 'gemini-2.5-flash': 'deepseek-v4.1-flash' },
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      tier: 1,
    });

    // Channel 2: Native Gemini upstream serving gemini-2.5-pro (passthrough)
    repo.createChannel({
      name: 'Google Gemini Official Backend',
      providerPreset: 'gemini-official',
      baseUrl: nativeGeminiUpstream.baseUrl,
      apiKey: 'AIzaSyMockUpstreamKey999',
      authType: 'x-api-key',
      upstreamModel: 'gemini-2.5-pro',
      modelPatterns: ['gemini-2.5-pro'],
      protocols: ['gemini'],
      sourceType: 'official_payg',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      tier: 1,
    });

    const wallet = repo.createMember({
      name: 'Gemini SDK Buyer Wallet',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey, record: keyRecord } = repo.createApiKey({
      name: 'Gemini SDK Key',
      memberId: wallet.id,
      allowedIps: ['198.51.100.0/24'],
    });

    // IP allowlist rejection on /v1beta returns native Gemini RPC PERMISSION_DENIED error
    const ipBlockedRes = await app.request(
      `http://127.0.0.1/v1beta/models?key=${encodeURIComponent(plaintextKey)}`,
      { headers: { 'x-forwarded-for': '203.0.113.9' } },
    );
    expect(ipBlockedRes.status).toBe(403);
    const ipBlockedJson = (await ipBlockedRes.json()) as {
      error: { code: number; status: string };
    };
    expect(ipBlockedJson.error.code).toBe(403);
    expect(ipBlockedJson.error.status).toBe('PERMISSION_DENIED');

    // GET /v1beta/models & GET /v1beta/models/:model
    const listRes = await app.request(
      `http://127.0.0.1/v1beta/models?key=${encodeURIComponent(plaintextKey)}`,
      { headers: { 'x-forwarded-for': '198.51.100.12' } },
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      models: Array<{
        name: string;
        baseModelId: string;
        supportedGenerationMethods: string[];
      }>;
    };
    expect(listJson.models.map((m) => m.name)).toContain(
      'models/gemini-2.5-flash',
    );
    expect(listJson.models.map((m) => m.name)).toContain(
      'models/gemini-2.5-pro',
    );

    const singleModelRes = await app.request(
      'http://127.0.0.1/v1beta/models/gemini-2.5-flash',
      {
        headers: {
          'x-goog-api-key': plaintextKey,
          'x-forwarded-for': '198.51.100.12',
        },
      },
    );
    expect(singleModelRes.status).toBe(200);
    expect(((await singleModelRes.json()) as { name: string }).name).toBe(
      'models/gemini-2.5-flash',
    );

    const missingModelRes = await app.request(
      'http://127.0.0.1/v1beta/models/nonexistent-model',
      {
        headers: {
          'x-goog-api-key': plaintextKey,
          'x-forwarded-for': '198.51.100.12',
        },
      },
    );
    expect(missingModelRes.status).toBe(404);

    // 1A: Inbound Gemini ?key=... -> translated to OpenAI Chat upstream
    const genRes = await app.request(
      `http://127.0.0.1/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(plaintextKey)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.12',
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: 'You are a helpful weather assistant.' }],
          },
          contents: [
            {
              role: 'user',
              parts: [
                { text: 'Check weather in this image city and Tokyo.' },
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                  },
                },
              ],
            },
            {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'lookup_coords',
                    args: { place: 'Shibuya' },
                  },
                },
              ],
            },
            {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    name: 'lookup_coords',
                    response: { lat: 35.658, lon: 139.701 },
                  },
                },
              ],
            },
          ],
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'get_weather',
                  description: 'Get forecast',
                  parameters: {
                    type: 'OBJECT',
                    properties: {
                      city: { type: 'STRING', description: 'City' },
                      days: { type: 'INTEGER' },
                      tags: { type: 'ARRAY', items: { type: 'STRING' } },
                    },
                    required: ['city'],
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.3,
            topP: 0.9,
            maxOutputTokens: 512,
            stopSequences: ['END'],
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingBudget: 256 },
          },
        }),
      },
    );
    expect(genRes.status).toBe(200);
    expect(genRes.headers.get('x-flash-studio-translated')).toBe('1');
    const genJson = (await genRes.json()) as {
      candidates: Array<{
        content: {
          role: string;
          parts: Array<{
            text?: string;
            thought?: boolean;
            functionCall?: { name: string; args: Record<string, unknown> };
          }>;
        };
        finishReason: string;
      }>;
      usageMetadata: {
        promptTokenCount: number;
        candidatesTokenCount: number;
        thoughtsTokenCount?: number;
        cachedContentTokenCount?: number;
        totalTokenCount: number;
      };
      modelVersion: string;
    };

    expect(seenOpenAiRequests).toHaveLength(1);
    const oaReq = seenOpenAiRequests[0]!;
    // CRITICAL SECURITY CHECK: ?key= must NEVER be sent upstream
    expect(oaReq.url).not.toContain(plaintextKey);
    expect(oaReq.url).not.toContain('key=');
    expect(JSON.stringify(oaReq.headers)).not.toContain(plaintextKey);

    const oaMsgs = oaReq.body.messages as Array<Record<string, unknown>>;
    expect(oaMsgs[0]).toEqual({
      role: 'system',
      content: 'You are a helpful weather assistant.',
    });
    expect(Array.isArray(oaMsgs[1]!.content)).toBe(true);
    expect(
      (oaMsgs[1]!.content as Array<Record<string, unknown>>)[1],
    ).toMatchObject({
      type: 'image_url',
      image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) },
    });
    // Assistant tool_calls + matched tool_call_id on role:'tool'
    const prevCallId = (
      (oaMsgs[2]!.tool_calls as Array<{ id: string }>)[0] ?? { id: '' }
    ).id;
    expect(prevCallId).toMatch(/^call_/);
    expect(oaMsgs[3]).toEqual({
      role: 'tool',
      tool_call_id: prevCallId,
      content: JSON.stringify({ lat: 35.658, lon: 139.701 }),
    });

    // Recursive uppercase -> lowercase schema conversion
    expect(oaReq.body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get forecast',
          parameters: {
            type: 'object',
            properties: {
              city: { type: 'string', description: 'City' },
              days: { type: 'integer' },
              tags: { type: 'array', items: { type: 'string' } },
            },
            required: ['city'],
          },
        },
      },
    ]);
    expect(oaReq.body.max_tokens).toBe(512);
    expect(oaReq.body.response_format).toEqual({ type: 'json_object' });
    expect(oaReq.body.thinking).toEqual({
      type: 'enabled',
      budget_tokens: 256,
    });

    // Response translated back to Gemini format
    expect(genJson.modelVersion).toBe('gemini-2.5-flash');
    expect(genJson.candidates[0]!.finishReason).toBe('STOP');
    expect(genJson.candidates[0]!.content.parts).toEqual([
      { text: 'Checking weather tool parameters.', thought: true },
      {
        functionCall: {
          name: 'get_weather',
          args: { city: 'Tokyo', days: 3 },
        },
      },
    ]);
    expect(genJson.usageMetadata).toEqual({
      promptTokenCount: 120,
      candidatesTokenCount: 30,
      thoughtsTokenCount: 15,
      cachedContentTokenCount: 20,
      totalTokenCount: 165,
    });

    // 1B: Inbound Gemini ?key=... -> Native Gemini upstream passthrough
    const passRes = await app.request(
      `http://127.0.0.1/v1beta/models/gemini-2.5-pro:generateContent?key=${encodeURIComponent(plaintextKey)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.12',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Return JSON weather.' }] }],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      },
    );
    expect(passRes.status).toBe(200);
    expect(passRes.headers.get('x-flash-studio-translated')).toBe('0');
    expect(seenGeminiRequests).toHaveLength(1);
    const gemReq = seenGeminiRequests[0]!;
    expect(gemReq.url).toBe('/v1beta/models/gemini-2.5-pro:generateContent');
    expect(gemReq.url).not.toContain(plaintextKey);
    expect(gemReq.headers['x-goog-api-key']).toBe('AIzaSyMockUpstreamKey999');
    expect(JSON.stringify(gemReq.headers)).not.toContain(plaintextKey);
    // Outbound Gemini passthrough payload must NOT contain top-level model/stream
    expect(gemReq.body.model).toBeUndefined();
    expect(gemReq.body.stream).toBeUndefined();

    // Verify SQLite request_logs NEVER contain plaintext client ?key=
    const rawLogsDump = JSON.stringify(
      db.raw.prepare('SELECT * FROM request_logs').all(),
    );
    expect(rawLogsDump).not.toContain(plaintextKey);

    const updatedKey = repo.getApiKeyById(keyRecord.id)!;
    expect(updatedKey.usedCostCny).toBeGreaterThan(0);
    expect(assertZeroSumLedger(db)).toBeGreaterThanOrEqual(4);
  });

  it('2. Inbound Gemini :streamGenerateContent?alt=sse translates OpenAI Chat SSE chunks into Gemini SSE chunks', async () => {
    const sseOpenAiUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      const chunks = [
        {
          id: 'chatcmpl_sse_1',
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', reasoning_content: 'Step 1. ' },
              finish_reason: null,
            },
          ],
        },
        {
          id: 'chatcmpl_sse_1',
          object: 'chat.completion.chunk',
          choices: [
            { index: 0, delta: { content: 'Hello ' }, finish_reason: null },
          ],
        },
        {
          id: 'chatcmpl_sse_1',
          object: 'chat.completion.chunk',
          choices: [
            { index: 0, delta: { content: 'Gemini CLI!' }, finish_reason: null },
          ],
        },
        {
          id: 'chatcmpl_sse_1',
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_s1',
                    type: 'function',
                    function: { name: 'run_check', arguments: '{"ok":' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: 'chatcmpl_sse_1',
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: 'true}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 30, completion_tokens: 18, total_tokens: 48 },
        },
      ];
      for (const ch of chunks) {
        res.write(`data: ${JSON.stringify(ch)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const { app, db, repo } = createTestGateway();
    repo.createChannel({
      name: 'OpenAI SSE Backend',
      providerPreset: 'custom',
      baseUrl: sseOpenAiUpstream.baseUrl,
      apiKey: 'sk-sse',
      upstreamModel: 'deepseek-v4.1-flash',
      modelMap: { 'gemini-2.5-flash': 'deepseek-v4.1-flash' },
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
    });

    const wallet = repo.createMember({
      name: 'Stream Wallet',
      totalCostLimitCny: 10,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey } = repo.createApiKey({
      name: 'Stream Key',
      memberId: wallet.id,
    });

    const res = await app.request(
      'http://127.0.0.1/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': plaintextKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Stream test' }] }],
        }),
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const rawSse = await res.text();
    expect(rawSse).not.toContain('data: [DONE]');

    const events = rawSse
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => JSON.parse(l.slice(5).trim()) as Record<string, unknown>);
    expect(events.length).toBeGreaterThanOrEqual(4);

    const allParts = events.flatMap((ev) => {
      const cands = ev.candidates as Array<{
        content: { parts: Array<Record<string, unknown>> };
      }>;
      return cands[0]!.content.parts;
    });
    expect(allParts).toContainEqual({ text: 'Step 1. ', thought: true });
    const joinedText = allParts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    expect(joinedText).toBe('Hello Gemini CLI!');
    expect(allParts).toContainEqual({
      functionCall: { name: 'run_check', args: { ok: true } },
    });

    const lastEv = events[events.length - 1] as {
      candidates: Array<{ finishReason?: string }>;
      usageMetadata?: { promptTokenCount: number; totalTokenCount: number };
    };
    expect(lastEv.candidates[0]!.finishReason).toBe('STOP');
    expect(lastEv.usageMetadata?.promptTokenCount).toBe(30);
    expect(assertZeroSumLedger(db)).toBeGreaterThan(0);
  });

  it('3. Inbound OpenAI /v1/chat/completions (non-streaming & streaming) + channel test helper route cleanly to a native gemini-only upstream channel', async () => {
    const seenUrls: string[] = [];
    const seenBodies: Array<Record<string, unknown>> = [];

    const geminiOnlyUpstream = await startMockServer((req, res, bodyText) => {
      seenUrls.push(req.url ?? '');
      seenBodies.push(JSON.parse(bodyText) as Record<string, unknown>);

      if (req.url?.includes(':streamGenerateContent')) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
        });
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                index: 0,
                content: {
                  role: 'model',
                  parts: [{ text: 'Thinking...', thought: true }],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                index: 0,
                content: {
                  role: 'model',
                  parts: [
                    { text: 'Translated from Gemini SSE!' },
                    {
                      functionCall: {
                        name: 'fetch_item',
                        args: { id: 42 },
                      },
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 25,
              candidatesTokenCount: 12,
              thoughtsTokenCount: 4,
              totalTokenCount: 41,
            },
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              index: 0,
              content: {
                role: 'model',
                parts: [
                  { text: 'Deliberating.', thought: true },
                  { text: 'Native Gemini non-stream answer.' },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 22,
            candidatesTokenCount: 10,
            thoughtsTokenCount: 3,
            totalTokenCount: 35,
          },
        }),
      );
    });

    const { app, db, repo, runtime } = createTestGateway();
    const geminiCh = repo.createChannel({
      name: 'Gemini Native Only',
      providerPreset: 'gemini-official',
      baseUrl: geminiOnlyUpstream.baseUrl,
      apiKey: 'AIzaSyNativeOnlyKey',
      authType: 'x-api-key',
      upstreamModel: 'gemini-2.5-flash',
      protocols: ['gemini'],
      sourceType: 'self_hosted',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      allowPrivateTarget: true,
    });

    // Verify channel inference probe helper works against gemini-only channel
    const probeRes = await runChannelInferenceTestHelper({
      db,
      runtime,
      channel: geminiCh,
      allowPrivateNetwork: true,
    });
    expect(probeRes.ok).toBe(true);
    expect(probeRes.protocol).toBe('gemini');
    expect(probeRes.preview).toContain('Deliberating.');

    const wallet = repo.createMember({
      name: 'OpenAI Client Wallet',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey } = repo.createApiKey({
      name: 'OpenAI Client Key',
      memberId: wallet.id,
    });

    // 3A: Non-streaming OpenAI Chat -> Gemini upstream
    const nonStreamRes = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gemini-2.5-flash',
          messages: [
            { role: 'system', content: 'Be brief.' },
            { role: 'user', content: 'Hello Gemini!' },
          ],
          max_tokens: 128,
          temperature: 0.2,
        }),
      },
    );
    expect(nonStreamRes.status).toBe(200);
    expect(nonStreamRes.headers.get('x-flash-studio-translated')).toBe('1');
    const nonStreamJson = (await nonStreamRes.json()) as {
      object: string;
      choices: Array<{
        message: { content: string; reasoning_content?: string };
        finish_reason: string;
      }>;
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(nonStreamJson.object).toBe('chat.completion');
    expect(nonStreamJson.choices[0]!.message.content).toBe(
      'Native Gemini non-stream answer.',
    );
    expect(nonStreamJson.choices[0]!.message.reasoning_content).toBe(
      'Deliberating.',
    );
    expect(nonStreamJson.usage.prompt_tokens).toBe(22);
    expect(nonStreamJson.usage.completion_tokens).toBe(13);

    // Ensure translated Gemini request body had systemInstruction & generationConfig and NO illegal model/stream fields
    const sentNonStream = seenBodies[seenBodies.length - 1]!;
    expect(sentNonStream.model).toBeUndefined();
    expect(sentNonStream.stream).toBeUndefined();
    expect(sentNonStream.systemInstruction).toEqual({
      parts: [{ text: 'Be brief.' }],
    });

    // 3B: Streaming OpenAI Chat -> Gemini upstream (:streamGenerateContent?alt=sse)
    const streamRes = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gemini-2.5-flash',
          stream: true,
          messages: [{ role: 'user', content: 'Stream from Gemini' }],
        }),
      },
    );
    expect(streamRes.status).toBe(200);
    const sseText = await streamRes.text();
    expect(sseText).toContain('data: [DONE]');
    expect(seenUrls[seenUrls.length - 1]).toBe(
      '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );

    const sseLines = sseText
      .split('\n')
      .filter((l) => l.startsWith('data:') && !l.includes('[DONE]'))
      .map((l) => JSON.parse(l.slice(5).trim()) as Record<string, unknown>);
    const deltas = sseLines.map(
      (c) =>
        ((c.choices as Array<{ delta: Record<string, unknown> }>)[0] ?? {}).delta,
    );
    expect(deltas.some((d) => d?.reasoning_content === 'Thinking...')).toBe(true);
    expect(
      deltas.some((d) => d?.content === 'Translated from Gemini SSE!'),
    ).toBe(true);
    expect(
      deltas.some(
        (d) =>
          Array.isArray(d?.tool_calls) &&
          (d.tool_calls[0] as { function: { name: string } }).function.name ===
            'fetch_item',
      ),
    ).toBe(true);

    expect(assertZeroSumLedger(db)).toBeGreaterThanOrEqual(4);
  });

  it('4. POST /v1/embeddings: single & string[] batch, never cross-translates to chat, fails over across channels, enforces IP allowlist, audits inflated tokens & settles zero-sum ledger', async () => {
    let failPrimary = false;
    let inflateSecondary = false;

    const primaryEmbUpstream = await startMockServer((_req, res, bodyText) => {
      if (failPrimary) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Primary overloaded' } }));
        return;
      }
      const parsed = JSON.parse(bodyText) as { input: string | string[] };
      const items = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: items.map((_, idx) => ({
            object: 'embedding',
            index: idx,
            embedding: [0.125, -0.25, 0.5, idx],
          })),
          model: 'text-embedding-3-small',
          usage: {
            prompt_tokens: items.length * 4,
            total_tokens: items.length * 4,
          },
        }),
      );
    });

    const secondaryEmbUpstream = await startMockServer((_req, res, bodyText) => {
      const parsed = JSON.parse(bodyText) as { input: string | string[] };
      const items = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
      const reportedTokens = inflateSecondary ? 50_000 : items.length * 5;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: items.map((_, idx) => ({
            object: 'embedding',
            index: idx,
            embedding: [0.9, 0.1, -0.4, idx],
          })),
          model: 'text-embedding-3-small',
          usage: {
            prompt_tokens: reportedTokens,
            total_tokens: reportedTokens,
          },
        }),
      );
    });

    const { app, db, repo } = createTestGateway();

    // Chat-only channel with wildcard '*' MUST NEVER be selected for /v1/embeddings
    repo.createChannel({
      name: 'Chat Wildcard Channel',
      providerPreset: 'custom',
      baseUrl: 'https://unreachable-chat.example.com/v1',
      apiKey: 'sk-chat',
      upstreamModel: '*',
      protocols: ['openai-chat'],
      tier: 1,
    });

    const wallet = repo.createMember({
      name: 'RAG Embeddings Wallet',
      totalCostLimitCny: 15,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey } = repo.createApiKey({
      name: 'RAG Sub-Key',
      memberId: wallet.id,
      allowedIps: ['10.88.0.0/16'],
    });

    // With only chat channel enabled, /v1/embeddings returns 503 (protocol incompatible)
    const noEmbChannelRes = await app.request('http://127.0.0.1/v1/embeddings', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
        'x-forwarded-for': '10.88.1.5',
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: 'hello vector world',
      }),
    });
    expect(noEmbChannelRes.status).toBe(503);

    // Add Tier 1 & Tier 2 embeddings channels
    repo.createChannel({
      name: 'Primary SiliconFlow Embeddings',
      providerPreset: 'siliconflow',
      baseUrl: primaryEmbUpstream.baseUrl,
      apiKey: 'sk-emb-1',
      upstreamModel: 'text-embedding-3-small',
      protocols: ['openai-embeddings'],
      tier: 1,
      ownerMerchantId: PLATFORM_MERCHANT_ID,
    });
    repo.createChannel({
      name: 'Secondary OpenRouter Embeddings',
      providerPreset: 'openrouter',
      baseUrl: secondaryEmbUpstream.baseUrl,
      apiKey: 'sk-emb-2',
      upstreamModel: 'text-embedding-3-small',
      protocols: ['openai-embeddings'],
      tier: 2,
      ownerMerchantId: PLATFORM_MERCHANT_ID,
    });

    // IP allowlist check on /v1/embeddings -> 403
    const badIpRes = await app.request('http://127.0.0.1/v1/embeddings', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
        'x-forwarded-for': '192.0.2.55',
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: 'blocked ip',
      }),
    });
    expect(badIpRes.status).toBe(403);

    // Validation check: empty input rejected with 400
    const emptyInputRes = await app.request('http://127.0.0.1/v1/embeddings', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
        'x-forwarded-for': '10.88.1.5',
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: '',
      }),
    });
    expect(emptyInputRes.status).toBe(400);

    // Single string embedding succeeds with x-flash-studio-request-id
    const singleRes = await app.request('http://127.0.0.1/v1/embeddings', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
        'x-forwarded-for': '10.88.1.5',
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: 'Flash Studio RAG embedding test document',
      }),
    });
    expect(singleRes.status).toBe(200);
    expect(singleRes.headers.get('x-flash-studio-request-id')).toMatch(/^req_/);
    const singleJson = (await singleRes.json()) as {
      object: string;
      data: Array<{ embedding: number[] }>;
      usage: { prompt_tokens: number; total_tokens: number };
    };
    expect(singleJson.object).toBe('list');
    expect(singleJson.data).toHaveLength(1);
    expect(singleJson.usage.prompt_tokens).toBeGreaterThan(0);

    // Failover + string[] batch + token inflation audit clamping!
    failPrimary = true;
    inflateSecondary = true;
    const batchRes = await app.request('http://127.0.0.1/v1/embeddings', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
        'x-forwarded-for': '10.88.1.5',
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: ['First chunk of knowledge base', 'Second chunk of knowledge base'],
      }),
    });
    expect(batchRes.status).toBe(200);
    expect(batchRes.headers.get('x-flash-studio-attempts')).toBe('2');
    const batchReqId = batchRes.headers.get('x-flash-studio-request-id')!;
    const batchJson = (await batchRes.json()) as {
      data: Array<{ embedding: number[] }>;
      usage: { prompt_tokens: number; total_tokens: number };
    };
    expect(batchJson.data).toHaveLength(2);
    // Inflated 50,000 prompt_tokens must be clamped down to BPE platform input tokens (< 50)!
    expect(batchJson.usage.prompt_tokens).toBeLessThan(50);

    const logRow = db.raw
      .prepare(
        'SELECT outcome, output_tokens, usage_audit_status FROM request_logs WHERE id = ?',
      )
      .get(batchReqId) as {
      outcome: string;
      output_tokens: number;
      usage_audit_status: string;
    };
    expect(logRow.outcome).toBe('failover_success');
    expect(logRow.output_tokens).toBe(0);
    expect(logRow.usage_audit_status).toBe('inflation_flagged');

    expect(assertZeroSumLedger(db)).toBeGreaterThanOrEqual(4);
  });

  it('5. GET /setup/gemini-cli serves valid POSIX setup script on allowed host (200) and rejects untrusted Host header (400)', async () => {
    const { app, repo } = createTestGateway({
      allowedSetupHosts: ['flash.internal.example:3456'],
    });

    // Untrusted Host header -> 400!
    const untrustedRes = await app.request(
      'http://127.0.0.1/setup/gemini-cli',
      {
        headers: {
          host: 'evil.attacker.example',
        },
      },
    );
    expect(untrustedRes.status).toBe(400);
    expect(await untrustedRes.text()).not.toContain('evil.attacker.example');

    // Allowed custom host -> 200 shell script configuring GEMINI_API_KEY, GOOGLE_GEMINI_BASE_URL & GEMINI_BASE_URL
    const allowedCustomRes = await app.request(
      'http://127.0.0.1/setup/gemini-cli',
      {
        headers: {
          host: 'flash.internal.example:3456',
          'x-forwarded-proto': 'https',
        },
      },
    );
    expect(allowedCustomRes.status).toBe(200);
    const customScript = await allowedCustomRes.text();
    expect(customScript).toContain(
      "export FLASH_ORIGIN='https://flash.internal.example:3456'",
    );
    expect(customScript).toContain('GEMINI_API_KEY');
    expect(customScript).toContain('GOOGLE_GEMINI_BASE_URL');
    expect(customScript).toContain('GEMINI_BASE_URL');

    // End-to-end execution of /setup/gemini-cli against live loopback server
    const { plaintextKey } = repo.createApiKey({ name: 'Gemini CLI Setup Key' });
    const liveServer = serve({
      fetch: app.fetch,
      hostname: '127.0.0.1',
      port: 0,
    });
    openServers.push(liveServer);
    const port = await new Promise<number>((resolve) => {
      liveServer.on('listening', () => {
        const addr = liveServer.address();
        if (addr && typeof addr !== 'string') resolve(addr.port);
      });
    });
    const liveOrigin = regMockOrigin(`http://127.0.0.1:${port}`);

    const fakeHome = createTempDir();
    fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.gemini', '.env'),
      'CUSTOM_USER_VAR="keep_me"\nGEMINI_API_KEY="old_key"\n',
      { mode: 0o600 },
    );

    const liveScriptRes = await app.request(`${liveOrigin}/setup/gemini-cli`, {
      headers: { host: `127.0.0.1:${port}` },
    });
    expect(liveScriptRes.status).toBe(200);
    const liveScript = await liveScriptRes.text();

    const { stdout } = await execFileAsync('/bin/sh', ['-c', liveScript], {
      env: {
        ...process.env,
        HOME: fakeHome,
        FLASH_KEY: plaintextKey,
        FLASH_MODEL: 'gemini-2.5-flash',
      },
      encoding: 'utf8',
    });

    expect(stdout).toContain('已备份原配置');
    expect(stdout).toContain('Flash Studio 网关连通性验证通过');

    const dotenvContent = fs.readFileSync(
      path.join(fakeHome, '.gemini', '.env'),
      'utf8',
    );
    expect(dotenvContent).toContain('CUSTOM_USER_VAR="keep_me"');
    expect(dotenvContent).not.toContain('old_key');
    expect(dotenvContent).toContain(`GEMINI_API_KEY="${plaintextKey}"`);
    expect(dotenvContent).toContain(`GOOGLE_GEMINI_BASE_URL="${liveOrigin}"`);
    expect(dotenvContent).toContain(`GEMINI_BASE_URL="${liveOrigin}"`);
    expect(
      fs.statSync(path.join(fakeHome, '.gemini', '.env')).mode & 0o777,
    ).toBe(0o600);
  });

  it('6. Cross-protocol bridges: Anthropic /v1/messages & OpenAI /v1/responses <-> native Gemini SSE/JSON, plus embeddings channel test helper', async () => {
    const geminiUpstream = await startMockServer((req, res) => {
      if (req.url?.includes(':streamGenerateContent')) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
        });
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                index: 0,
                content: {
                  role: 'model',
                  parts: [{ text: 'Bridged Gemini stream!' }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 16,
              candidatesTokenCount: 8,
              totalTokenCount: 24,
            },
          })}\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              index: 0,
              content: {
                role: 'model',
                parts: [{ text: 'Bridged Gemini JSON!' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 14,
            candidatesTokenCount: 6,
            totalTokenCount: 20,
          },
        }),
      );
    });

    const embUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }],
          model: 'bge-m3',
          usage: { prompt_tokens: 2, total_tokens: 2 },
        }),
      );
    });

    const { app, db, repo, runtime } = createTestGateway();
    repo.createChannel({
      name: 'Gemini Bridge Backend',
      providerPreset: 'gemini-official',
      baseUrl: geminiUpstream.baseUrl,
      apiKey: 'AIzaSyBridgeKey',
      authType: 'x-api-key',
      upstreamModel: 'gemini-2.5-flash',
      modelPatterns: ['gemini-2.5-flash'],
      protocols: ['gemini'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
    });
    const embCh = repo.createChannel({
      name: 'Embeddings Probe Backend',
      providerPreset: 'siliconflow',
      baseUrl: embUpstream.baseUrl,
      apiKey: 'sk-emb-probe',
      upstreamModel: 'bge-m3',
      modelPatterns: ['bge-m3'],
      protocols: ['openai-embeddings'],
      sourceType: 'self_hosted',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      allowPrivateTarget: true,
    });

    const embProbe = await runChannelInferenceTestHelper({
      db,
      runtime,
      channel: embCh,
      allowPrivateNetwork: true,
    });
    expect(embProbe.ok).toBe(true);
    expect(embProbe.protocol).toBe('openai-embeddings');
    expect(embProbe.preview).toContain('3 dims');

    const wallet = repo.createMember({
      name: 'Bridge Wallet',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey } = repo.createApiKey({
      name: 'Bridge Key',
      memberId: wallet.id,
    });

    // Anthropic /v1/messages (streaming) -> Gemini upstream
    const anthStream = await app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': plaintextKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-2.5-flash',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'Hello from Claude Code' }],
      }),
    });
    expect(anthStream.status).toBe(200);
    const anthSseText = await anthStream.text();
    expect(anthSseText).toContain('event: message_start');
    expect(anthSseText).toContain('Bridged Gemini stream!');
    expect(anthSseText).toContain('event: message_stop');

    // OpenAI /v1/responses (non-streaming & streaming) -> Gemini upstream
    const respJsonRes = await app.request('http://127.0.0.1/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-2.5-flash',
        input: 'Hello from Codex CLI',
      }),
    });
    expect(respJsonRes.status).toBe(200);
    const respJson = (await respJsonRes.json()) as { output_text: string };
    expect(respJson.output_text).toBe('Bridged Gemini JSON!');

    const respStreamRes = await app.request('http://127.0.0.1/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-2.5-flash',
        stream: true,
        input: 'Stream from Codex CLI',
      }),
    });
    expect(respStreamRes.status).toBe(200);
    const respSseText = await respStreamRes.text();
    expect(respSseText).toContain('response.output_text.delta');
    expect(respSseText).toContain('Bridged Gemini stream!');
    expect(respSseText).toContain('response.completed');

    expect(assertZeroSumLedger(db)).toBeGreaterThanOrEqual(6);
  });
});
