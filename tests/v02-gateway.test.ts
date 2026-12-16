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
import {
  AnthropicToOpenAiSseTranslator,
  ChatToResponsesSseTranslator,
  OpenAiToAnthropicSseTranslator,
  chatToResponsesResponse,
  openAiToAnthropicRequest,
  responsesToChatRequest,
} from '../server/protocols/translator.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v02-gw-'));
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
  const createdKey = repo.createApiKey({ name: 'test-client' });
  return { config, db, repo, runtime, app, apiKey: createdKey.plaintextKey };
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

describe('v0.2.0 Gateway stability & protocol hardening', () => {
  it('fails over seamlessly when primary SSE upstream stalls after 200 headers', async () => {
    const stalled = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      // Deliberately send no bytes so first-byte timeout triggers
      setTimeout(() => {
        if (!res.writableEnded) res.end();
      }, 2000);
    });

    const healthy = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Recovered"},"finish_reason":"stop"}]}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const { db, repo, runtime, app, apiKey } = setupGateway();
    db.updateSystemSettings({ firstByteTimeoutMs: 250 });

    const primary = repo.createChannel({
      name: 'Stalled SSE Primary',
      providerPreset: 'custom',
      baseUrl: stalled.url,
      apiKey: 'k1',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
      weight: 100,
    });
    repo.createChannel({
      name: 'Healthy Backup',
      providerPreset: 'custom',
      baseUrl: healthy.url,
      apiKey: 'k2',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      weight: 100,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(decodeURIComponent(res.headers.get('x-flash-studio-channel') ?? '')).toBe(
      'Healthy Backup',
    );
    expect(res.headers.get('x-flash-studio-attempts')).toBe('2');
    const bodyText = await res.text();
    expect(bodyText).toContain('Recovered');

    const primarySnap = runtime.getChannelSnapshot(primary.id);
    expect(primarySnap.inCooldown).toBe(true);
    expect(primarySnap.lastError).toMatch(/first-byte timeout/i);
    db.close();
  });

  it('marks channel failed and emits protocol error frame on mid-stream interruption', async () => {
    const flaky = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Half"}}]}\n\n',
      );
      // Stall mid-stream beyond idle timeout
      setTimeout(() => {
        if (!res.writableEnded) res.end();
      }, 2000);
    });

    const { db, repo, runtime, app, apiKey } = setupGateway();
    db.updateSystemSettings({ firstByteTimeoutMs: 1000, streamTimeoutMs: 200 });

    const ch = repo.createChannel({
      name: 'Flaky Mid-Stream',
      providerPreset: 'custom',
      baseUrl: flaky.url,
      apiKey: 'k1',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        stream: true,
        messages: [{ role: 'user', content: 'long answer' }],
      }),
    });

    expect(res.status).toBe(200);
    const sseText = await res.text();
    expect(sseText).toContain('Half');
    expect(sseText).toContain('stream_interrupted');
    expect(sseText).not.toContain('data: [DONE]');

    const snap = runtime.getChannelSnapshot(ch.id);
    expect(snap.inCooldown).toBe(true);
    expect(snap.lastError).toMatch(/idle timeout/i);

    const logs = repo.queryRequestLogs({ limit: 5 }).items;
    expect(logs[0]?.outcome).toBe('stream_interrupted');
    db.close();
  });

  it('fails over on 401 unauthorized, reports accurate mixed unavailability, and recovers sticky back to Tier 1', async () => {
    let tier1ShouldFail = true;
    const tier1Server = await startMockServer((_req, res) => {
      if (tier1ShouldFail) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Revoked key' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 't1',
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'From Tier 1' }, finish_reason: 'stop' },
          ],
        }),
      );
    });

    const tier2Server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 't2',
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'From Tier 2' }, finish_reason: 'stop' },
          ],
        }),
      );
    });

    const { db, repo, runtime, app, apiKey } = setupGateway();
    const ch1 = repo.createChannel({
      name: 'Tier1 Monthly',
      providerPreset: 'custom',
      baseUrl: tier1Server.url,
      apiKey: 'k1',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
      sourceType: 'official_payg',
      rpmLimit: 10,
    });
    const ch2 = repo.createChannel({
      name: 'Tier2 PayAsYouGo',
      providerPreset: 'custom',
      baseUrl: tier2Server.url,
      apiKey: 'k2',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      rpmLimit: 1,
    });

    const reqHeaders = {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      'x-session-id': 'sticky-session-1',
    };
    const payload = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'turn 1' }],
    });

    // Turn 1: Tier 1 returns 401 -> cools down and fails over to Tier 2
    const r1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: reqHeaders,
      body: payload,
    });
    expect(r1.status).toBe(200);
    expect(decodeURIComponent(r1.headers.get('x-flash-studio-channel') ?? '')).toBe(
      'Tier2 PayAsYouGo',
    );
    expect(runtime.getChannelSnapshot(ch1.id).inCooldown).toBe(true);

    // Mixed unavailability: ch1 is cooling AND ch2 hit rpmLimit=1
    const rMixed = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: reqHeaders,
      body: payload,
    });
    expect(rMixed.status).toBe(429);
    const mixedJson = (await rMixed.json()) as { error: { message: string } };
    expect(mixedJson.error.message).toContain('cooling');
    expect(mixedJson.error.message).toContain('RPM limit');
    expect(mixedJson.error.message).not.toContain('supports protocol');

    // Recover Tier 1: session previously stuck on Tier 2 should automatically return to Tier 1
    tier1ShouldFail = false;
    runtime.clearCooldown(ch1.id);
    // Also release ch2 RPM window by setting rpmLimit higher so both are healthy
    repo.updateChannel(ch2.id, { rpmLimit: 10 });

    const r2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: reqHeaders,
      body: payload,
    });
    expect(r2.status).toBe(200);
    expect(decodeURIComponent(r2.headers.get('x-flash-studio-channel') ?? '')).toBe(
      'Tier1 Monthly',
    );
    db.close();
  });

  it('translators handle parallel tool results, sequential tool_use closes, Anthropic SSE errors, and Responses tool calls', () => {
    // 1. OpenAI -> Anthropic parallel tool_results merged into single user message + tool_choice
    const anthReq = openAiToAnthropicRequest(
      {
        messages: [
          { role: 'user', content: 'run two tools' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } },
              { id: 'c2', type: 'function', function: { name: 'b', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'c1', content: 'res1' },
          { role: 'tool', tool_call_id: 'c2', content: 'res2' },
        ],
        tools: [
          { type: 'function', function: { name: 'a', parameters: { type: 'object' } } },
        ],
        tool_choice: { type: 'function', function: { name: 'a' } },
      },
      'deepseek-v4.1-flash',
    );
    const anthMsgs = anthReq.messages as Array<{ role: string; content: unknown }>;
    expect(anthMsgs.length).toBe(3);
    expect(anthMsgs[2].role).toBe('user');
    expect(Array.isArray(anthMsgs[2].content)).toBe(true);
    expect((anthMsgs[2].content as unknown[]).length).toBe(2);
    expect(anthReq.tool_choice).toEqual({ type: 'tool', name: 'a' });

    // 2. OpenAI -> Anthropic SSE closes tool_use 0 before starting tool_use 1
    const oa2anth = new OpenAiToAnthropicSseTranslator('deepseek-v4.1-flash');
    const chunkOut = oa2anth.pushTextChunk(
      [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"a","arguments":"{\\"x\\":1}"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"c2","function":{"name":"b","arguments":"{\\"y\\":2}"}}]}}]}',
        'data: [DONE]',
        '',
      ].join('\n'),
    );
    const stopIdx0 = chunkOut.indexOf('"type":"content_block_stop","index":0');
    const startIdx1 = chunkOut.indexOf('"type":"content_block_start","index":1');
    expect(stopIdx0).toBeGreaterThan(-1);
    expect(startIdx1).toBeGreaterThan(stopIdx0);

    // 3. Anthropic -> OpenAI SSE forwards error event without faking [DONE]
    const anth2oa = new AnthropicToOpenAiSseTranslator('deepseek-v4.1-flash');
    const errOut =
      anth2oa.pushTextChunk(
        'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n',
      ) + anth2oa.finish();
    expect(errOut).toContain('Overloaded');
    expect(errOut).not.toContain('data: [DONE]');

    // 4. Responses API <-> Chat Completions tool calls + reasoning
    const chatReq = responsesToChatRequest(
      {
        input: [
          { role: 'user', content: [{ type: 'input_text', text: 'check' }] },
          { type: 'function_call', call_id: 'fc_1', name: 'get_time', arguments: '{}' },
          { type: 'function_call_output', call_id: 'fc_1', output: '12:00' },
        ],
        tool_choice: { type: 'function', name: 'get_time' },
      },
      'deepseek-v4.1-flash',
    );
    const chatMsgs = chatReq.messages as Array<Record<string, unknown>>;
    expect(chatMsgs.length).toBe(3);
    expect(chatMsgs[1].role).toBe('assistant');
    expect(Array.isArray(chatMsgs[1].tool_calls)).toBe(true);
    expect(chatMsgs[2].role).toBe('tool');
    expect(chatReq.tool_choice).toEqual({
      type: 'function',
      function: { name: 'get_time' },
    });

    const respJson = chatToResponsesResponse(
      {
        choices: [
          {
            message: {
              role: 'assistant',
              reasoning_content: 'thinking...',
              content: '',
              tool_calls: [
                { id: 'call_9', type: 'function', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } },
              ],
            },
          },
        ],
      },
      'deepseek-v4.1-flash',
    );
    const outItems = respJson.output as Array<Record<string, unknown>>;
    expect(outItems.some((i) => i.type === 'reasoning')).toBe(true);
    expect(outItems.some((i) => i.type === 'function_call' && i.name === 'get_time')).toBe(true);

    const sseTr = new ChatToResponsesSseTranslator('deepseek-v4.1-flash');
    const respSse = sseTr.pushTextChunk(
      [
        'data: {"choices":[{"delta":{"reasoning_content":"step 1"}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"lookup","arguments":"{\\"q\\":\\"ok\\"}"}}]}}]}',
        'data: [DONE]',
        '',
      ].join('\n'),
    );
    expect(respSse).toContain('response.reasoning_summary_text.delta');
    expect(respSse).toContain('response.function_call_arguments.delta');
    expect(respSse).toContain('response.completed');
    expect(respSse).toContain('"type":"function_call"');
  });
});
