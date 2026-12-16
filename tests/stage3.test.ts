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
import {
  DEFAULT_UPSTREAM_USER_AGENT,
  buildUpstreamHeaders,
  isOpenCodeGoUpstream,
} from '../server/core/upstream.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-stage3-'));
  tempDirs.push(dir);
  return dir;
}

async function readBodyJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
    string,
    unknown
  >;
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

describe('Stage 3: proxy engine, sticky routing, failover cooldown, and dual-protocol translation', () => {
  it('pins multi-turn conversations with sticky routing and fails over smoothly on 429', async () => {
    let primaryShould429 = false;
    let primaryHits = 0;
    let backupHits = 0;

    const primary = await startMockServer(async (req, res) => {
      primaryHits += 1;
      await readBodyJson(req);
      if (primaryShould429) {
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': '120',
        });
        res.end(JSON.stringify({ error: { message: '5h window limit hit' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-p1',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello ' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-p1',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: 'from primary' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 20,
            prompt_tokens_details: { cached_tokens: 850 },
          },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const backup = await startMockServer(async (req, res) => {
      backupHits += 1;
      const body = await readBodyJson(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-b1',
          object: 'chat.completion',
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Recovered by backup' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 400,
            completion_tokens: 15,
            prompt_cache_hit_tokens: 200,
          },
        }),
      );
    });

    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        tokenAuditEnabled: false,
      },
    });
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime, startedAt: Date.now() });

    try {
      const chA = repo.createChannel({
        name: 'OpenCode Go Primary',
        providerPreset: 'opencode-go',
        baseUrl: primary.url,
        apiKey: 'sk-a',
        upstreamModel: 'opencode-go/deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
        weight: 200,
        protectionPolicy: { minIntervalMs: 0, jitterMs: 0 },
      });
      const chB = repo.createChannel({
        name: 'OpenDesign Go Backup',
        providerPreset: 'opendesign-go',
        baseUrl: backup.url,
        apiKey: 'sk-b',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
        weight: 100,
        protectionPolicy: { minIntervalMs: 0, jitterMs: 0 },
      });
      const { plaintextKey } = repo.createApiKey({ name: 'dev-client' });

      // Turn 1 (streaming): should land on Primary
      const turn1 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          stream: true,
          messages: [
            { role: 'system', content: 'You are a concise coding assistant.' },
            { role: 'user', content: 'Write a greet function' },
          ],
        }),
      });
      expect(turn1.status).toBe(200);
      expect(turn1.headers.get('x-accel-buffering')).toBe('no');
      expect(decodeURIComponent(turn1.headers.get('x-flash-studio-channel')!)).toBe(
        'OpenCode Go Primary',
      );
      expect(turn1.headers.get('x-flash-studio-sticky')).toBe('0');
      const turn1Text = await turn1.text();
      expect(turn1Text).toContain('from primary');
      expect(runtime.getActiveCount(chA.id)).toBe(0);

      // Turn 2 (same conversation prefix, appended turns): sticky hit on Primary
      const turn2 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-flash',
          stream: true,
          messages: [
            { role: 'system', content: 'You are a concise coding assistant.' },
            { role: 'user', content: 'Write a greet function' },
            { role: 'assistant', content: 'Hello from primary' },
            { role: 'user', content: 'Now add tests' },
          ],
        }),
      });
      expect(turn2.status).toBe(200);
      expect(turn2.headers.get('x-flash-studio-sticky')).toBe('1');
      await turn2.text();
      expect(primaryHits).toBe(2);
      expect(backupHits).toBe(0);

      // Turn 3: Primary hits 429 -> auto cooldown -> seamless failover to Backup
      primaryShould429 = true;
      const turn3 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          stream: false,
          messages: [
            { role: 'system', content: 'You are a concise coding assistant.' },
            { role: 'user', content: 'Write a greet function' },
            { role: 'user', content: 'Retry after 429' },
          ],
        }),
      });
      expect(turn3.status).toBe(200);
      expect(turn3.headers.get('x-flash-studio-attempts')).toBe('2');
      expect(decodeURIComponent(turn3.headers.get('x-flash-studio-channel')!)).toBe(
        'OpenDesign Go Backup',
      );
      const turn3Json = (await turn3.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(turn3Json.choices[0].message.content).toBe('Recovered by backup');
      expect(runtime.isInCooldown(chA.id)).toBe(true);
      expect(runtime.getActiveCount(chA.id)).toBe(0);
      expect(runtime.getActiveCount(chB.id)).toBe(0);

      // Verify logs recorded cache read tokens and failover outcome
      const logs = repo.queryRequestLogs({ limit: 10 }).items;
      expect(logs).toHaveLength(3);
      expect(logs[0].outcome).toBe('failover_success');
      expect(logs[0].cacheReadTokens).toBe(200);
      expect(logs[2].cacheReadTokens).toBe(850);
    } finally {
      db.close();
    }
  });

  it('translates Anthropic /v1/messages (Claude Code style, streaming with thinking + tools) onto an OpenAI-only upstream', async () => {
    let seenUpstreamModel = '';
    let seenToolName = '';

    const openAiUpstream = await startMockServer(async (req, res) => {
      const body = await readBodyJson(req);
      seenUpstreamModel = String(body.model ?? '');
      const tools = body.tools as Array<{ function?: { name?: string } }> | undefined;
      seenToolName = String(tools?.[0]?.function?.name ?? '');

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-tr1',
          choices: [{ index: 0, delta: { reasoning_content: 'Let me check files.' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-tr1',
          choices: [{ index: 0, delta: { content: 'Running tool now.' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-tr1',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_read_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"README.md"}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-tr1',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: {
            prompt_tokens: 2000,
            completion_tokens: 60,
            prompt_tokens_details: { cached_tokens: 1500 },
          },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        tokenAuditEnabled: false,
      },
    });
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime, startedAt: Date.now() });

    try {
      repo.createChannel({
        name: 'Custom OpenAI Only',
        providerPreset: 'custom',
        providerLabel: 'Custom Lab',
        baseUrl: openAiUpstream.url,
        apiKey: 'sk-custom',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
      });
      const { plaintextKey } = repo.createApiKey({ name: 'claude-code' });

      // count_tokens endpoint
      const countRes = await app.request('/v1/messages/count_tokens', {
        method: 'POST',
        headers: {
          'x-api-key': plaintextKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'Hello Claude Code' }],
        }),
      });
      expect(countRes.status).toBe(200);
      const countJson = (await countRes.json()) as { input_tokens: number };
      expect(countJson.input_tokens).toBeGreaterThan(0);

      // Streaming /v1/messages with Claude alias -> translated to OpenAI Chat upstream
      const res = await app.request('/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': plaintextKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          max_tokens: 1024,
          stream: true,
          system: 'You are a helpful agent.',
          tools: [
            {
              name: 'read_file',
              description: 'Read a file',
              input_schema: {
                type: 'object',
                properties: { path: { type: 'string' } },
              },
            },
          ],
          messages: [{ role: 'user', content: 'Read README.md' }],
        }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('x-flash-studio-translated')).toBe('1');
      const sseText = await res.text();
      expect(seenUpstreamModel).toBe('deepseek-v4.1-flash');
      expect(seenToolName).toBe('read_file');
      expect(sseText).toContain('event: message_start');
      expect(sseText).toContain('"type":"thinking_delta"');
      expect(sseText).toContain('Let me check files.');
      expect(sseText).toContain('"type":"text_delta"');
      expect(sseText).toContain('Running tool now.');
      expect(sseText).toContain('"type":"tool_use"');
      expect(sseText).toContain('"type":"input_json_delta"');
      expect(sseText).toContain('"stop_reason":"tool_use"');
      expect(sseText).toContain('event: message_stop');

      const log = repo.queryRequestLogs({ limit: 1 }).items[0];
      expect(log.translated).toBe(true);
      expect(log.clientProtocol).toBe('anthropic');
      expect(log.upstreamProtocol).toBe('openai-chat');
      expect(log.cacheReadTokens).toBe(1500);
      expect(log.inputTokens).toBe(2000);
    } finally {
      db.close();
    }
  });

  it('supports OpenAI /v1/responses translation and /v1/chat/completions -> Anthropic translation + /v1/models', async () => {
    const anthropicUpstream = await startMockServer(async (req, res) => {
      const body = await readBodyJson(req);
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: 'msg_a1',
              usage: { input_tokens: 100, cache_read_input_tokens: 300, output_tokens: 0 },
            },
          })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Responses stream ok' },
          })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 12 },
          })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_a2',
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Quick thought' },
            { type: 'text', text: 'Answer from Anthropic upstream' },
          ],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 50,
            cache_read_input_tokens: 150,
            output_tokens: 25,
          },
        }),
      );
    });

    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        tokenAuditEnabled: false,
      },
    });
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime, startedAt: Date.now() });

    try {
      repo.createChannel({
        name: 'Anthropic Only Provider',
        providerPreset: 'custom',
        providerLabel: 'Anthropic Relay',
        baseUrl: anthropicUpstream.url,
        apiKey: 'sk-ant',
        authType: 'x-api-key',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['anthropic'],
      });
      const { plaintextKey } = repo.createApiKey({ name: 'codex-user' });

      // /v1/models
      const modelsRes = await app.request('/v1/models', {
        headers: { authorization: `Bearer ${plaintextKey}` },
      });
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as {
        data: Array<{ id: string }>;
      };
      expect(modelsJson.data.map((m) => m.id)).toContain('deepseek-v4.1-flash');

      // Non-stream OpenAI Chat -> Anthropic upstream
      const chatRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      });
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as {
        choices: Array<{
          message: { content: string; reasoning_content?: string };
        }>;
        usage: { prompt_tokens: number; prompt_tokens_details: { cached_tokens: number } };
      };
      expect(chatJson.choices[0].message.content).toBe(
        'Answer from Anthropic upstream',
      );
      expect(chatJson.choices[0].message.reasoning_content).toBe(
        'Quick thought',
      );
      expect(chatJson.usage.prompt_tokens).toBe(200);
      expect(chatJson.usage.prompt_tokens_details.cached_tokens).toBe(150);

      // Stream OpenAI Responses -> Anthropic upstream
      const respStream = await app.request('/v1/responses', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          stream: true,
          input: 'Say hi via responses API',
        }),
      });
      expect(respStream.status).toBe(200);
      const sse = await respStream.text();
      expect(sse).toContain('event: response.created');
      expect(sse).toContain('event: response.output_text.delta');
      expect(sse).toContain('Responses stream ok');
      expect(sse).toContain('event: response.completed');
    } finally {
      db.close();
    }
  });

  it('sends stable per-conversation x-opencode-session and User-Agent for OpenCode Go proxy and health tests', async () => {
    // Unit checks for upstream detection & header precedence
    expect(
      isOpenCodeGoUpstream({
        providerPreset: 'opencode-go',
        baseUrl: 'http://127.0.0.1:9999',
      }),
    ).toBe(true);
    expect(
      isOpenCodeGoUpstream({
        providerPreset: 'custom',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      }),
    ).toBe(true);
    expect(
      isOpenCodeGoUpstream({
        providerPreset: 'custom',
        baseUrl: 'https://api.deepseek.com',
      }),
    ).toBe(false);

    const modelsHeaders = buildUpstreamHeaders(
      {
        providerPreset: 'opencode-go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiKey: 'oc_sk_test',
        authType: 'bearer',
        authHeaderName: '',
        extraHeaders: {},
      },
      'models',
      { 'x-opencode-session': 'ses_should_skip_on_models' },
    );
    expect(modelsHeaders['x-opencode-session']).toBeUndefined();
    expect(modelsHeaders['user-agent']).toBe(DEFAULT_UPSTREAM_USER_AGENT);

    const anthropicBearerHeaders = buildUpstreamHeaders(
      {
        providerPreset: 'opencode-go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiKey: 'oc_sk_test',
        authType: 'bearer',
        authHeaderName: '',
        extraHeaders: {},
      },
      'anthropic',
      { 'x-opencode-session': 'ses_ant_1' },
    );
    expect(anthropicBearerHeaders['authorization']).toBe('Bearer oc_sk_test');
    expect(anthropicBearerHeaders['x-api-key']).toBe('oc_sk_test');
    expect(anthropicBearerHeaders['x-opencode-session']).toBe('ses_ant_1');

    const customUaHeaders = buildUpstreamHeaders(
      {
        providerPreset: 'opencode-go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiKey: 'oc_sk_test',
        authType: 'bearer',
        authHeaderName: '',
        extraHeaders: {
          'User-Agent': 'my-custom-agent/2.0',
          'X-OpenCode-Session': 'ses_manual_override',
        },
      },
      'openai-chat',
      { 'x-opencode-session': 'ses_auto' },
    );
    expect(customUaHeaders['User-Agent']).toBe('my-custom-agent/2.0');
    expect(customUaHeaders['user-agent']).toBeUndefined();
    expect(customUaHeaders['X-OpenCode-Session']).toBe('ses_manual_override');
    expect(customUaHeaders['x-opencode-session']).toBeUndefined();

    // End-to-end strict mock OpenCode Go upstream (rejects missing x-opencode-session with 400)
    const seenSessions: string[] = [];
    const seenUserAgents: string[] = [];

    const mockOpenCodeGo = await startMockServer(async (req, res) => {
      const session = String(req.headers['x-opencode-session'] ?? '').trim();
      const ua = String(req.headers['user-agent'] ?? '').trim();
      if (!session) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'MissingSessionID',
              message: 'Request is missing x-opencode-session',
            },
          }),
        );
        return;
      }
      seenSessions.push(session);
      seenUserAgents.push(ua);
      await readBodyJson(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-ocg',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'OK' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });

    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        tokenAuditEnabled: false,
      },
    });
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime, startedAt: Date.now() });

    try {
      const ch = repo.createChannel({
        name: 'OpenCode Go Strict',
        providerPreset: 'opencode-go',
        baseUrl: mockOpenCodeGo.url,
        apiKey: 'oc_sk_mock',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat', 'anthropic'],
        protectionPolicy: {
          stripGatewayUserAgent: false,
          minIntervalMs: 0,
          jitterMs: 0,
        },
      });
      const { plaintextKey } = repo.createApiKey({ name: 'ocg-tester' });

      // 1. Health test succeeds against strict OpenCode Go upstream
      const testRes = await app.request(`/api/channels/${ch.id}/test`, {
        method: 'POST',
      });
      expect(testRes.status).toBe(200);
      const testJson = (await testRes.json()) as { ok: boolean; preview: string };
      expect(testJson.ok).toBe(true);
      expect(testJson.preview).toBe('OK');
      expect(seenSessions[0]).toBe(`ses_probe_${ch.id}`);
      expect(seenUserAgents[0]).toBe(DEFAULT_UPSTREAM_USER_AGENT);

      // 2. Two turns of the same conversation produce the exact same x-opencode-session
      const turn1 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [
            { role: 'system', content: 'You are a helpful coding assistant.' },
            { role: 'user', content: 'Refactor auth middleware' },
          ],
        }),
      });
      expect(turn1.status).toBe(200);

      const turn2 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [
            { role: 'system', content: 'You are a helpful coding assistant.' },
            { role: 'user', content: 'Refactor auth middleware' },
            { role: 'assistant', content: 'OK' },
            { role: 'user', content: 'Add unit tests' },
          ],
        }),
      });
      expect(turn2.status).toBe(200);
      expect(seenSessions[1]).toMatch(/^ses_[0-9a-f]{24}$/);
      expect(seenSessions[2]).toBe(seenSessions[1]);

      // 3. A different conversation gets a distinct session ID
      const otherConv = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Explain SQLite WAL mode' }],
        }),
      });
      expect(otherConv.status).toBe(200);
      expect(seenSessions[3]).not.toBe(seenSessions[1]);

      // 4. Explicit incoming x-opencode-session is forwarded verbatim
      const explicit = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
          'x-opencode-session': 'oc_client_session_999',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Ping' }],
        }),
      });
      expect(explicit.status).toBe(200);
      expect(seenSessions[4]).toBe('oc_client_session_999');
    } finally {
      db.close();
    }
  });

  it('enforces per-key concurrency, RPM, and daily token hard limits before hitting upstream', async () => {
    let upstreamHits = 0;
    let releaseSlowRequest: (() => void) | null = null;

    const mockUpstream = await startMockServer(async (req, res) => {
      upstreamHits += 1;
      const body = await readBodyJson(req);
      const msgs = body.messages as Array<{ content?: string }> | undefined;
      if (msgs?.[0]?.content === 'HOLD') {
        await new Promise<void>((resolve) => {
          releaseSlowRequest = resolve;
        });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-guard',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'OK' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 600, completion_tokens: 500 },
        }),
      );
    });

    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        tokenAuditEnabled: false,
      },
    });
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime, startedAt: Date.now() });

    try {
      repo.createChannel({
        name: 'Primary',
        providerPreset: 'custom',
        baseUrl: mockUpstream.url,
        apiKey: 'sk-1',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        sourceType: 'official_payg',
      });

      // 1) Concurrency limit = 1
      const concKey = repo.createApiKey({
        name: 'teammate-conc',
        maxConcurrency: 1,
      });
      const firstInFlight = app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${concKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'HOLD' }],
        }),
      });
      // Wait briefly until mock upstream receives the first request
      for (let i = 0; i < 40 && !releaseSlowRequest; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(releaseSlowRequest).not.toBeNull();

      const secondBlocked = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${concKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Second' }],
        }),
      });
      expect(secondBlocked.status).toBe(429);
      expect(upstreamHits).toBe(1);

      releaseSlowRequest!();
      const firstDone = await firstInFlight;
      expect(firstDone.status).toBe(200);
      expect(runtime.getKeyActiveCount(concKey.record.id)).toBe(0);

      // 2) RPM limit = 2
      const rpmKey = repo.createApiKey({
        name: 'teammate-rpm',
        rpmLimit: 2,
      });
      for (let i = 0; i < 2; i++) {
        const okRes = await app.request('/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${rpmKey.plaintextKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'deepseek-v4.1-flash',
            messages: [{ role: 'user', content: `Turn ${i}` }],
          }),
        });
        expect(okRes.status).toBe(200);
      }
      const rpmBlocked = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${rpmKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Turn 3' }],
        }),
      });
      expect(rpmBlocked.status).toBe(429);
      expect(Number(rpmBlocked.headers.get('retry-after'))).toBeGreaterThan(0);

      // 3) Daily token hard limit = 1000 (1st request consumes 1100 tokens, 2nd is blocked)
      const tokKey = repo.createApiKey({
        name: 'teammate-daily',
        dailyTokenSoftLimit: 1000,
        enforceDailyTokenLimit: true,
      });
      const beforeHits = upstreamHits;
      const firstTok = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Consume 1100 tokens' }],
        }),
      });
      expect(firstTok.status).toBe(200);
      expect(upstreamHits).toBe(beforeHits + 1);

      const secondTokBlocked = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Should be blocked' }],
        }),
      });
      expect(secondTokBlocked.status).toBe(429);
      expect(upstreamHits).toBe(beforeHits + 1);
    } finally {
      db.close();
    }
  });

  it('proactively shifts traffic off OpenCode Go when official usage reaches quota guard threshold and handles channel RPM overflow', async () => {
    let openCodeChatHits = 0;
    let fallbackChatHits = 0;
    const futureReset = new Date(Date.now() + 3_600_000).toISOString();

    const mockOpenCode = await startMockServer(async (req, res) => {
      if (req.url === '/inference/go/v1/usage' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            usage: {
              rolling: { status: 'ok', percent: 88, resetsAt: futureReset },
              weekly: { status: 'ok', percent: 30, resetsAt: futureReset },
              monthly: { status: 'ok', percent: 15, resetsAt: futureReset },
            },
          }),
        );
        return;
      }
      openCodeChatHits += 1;
      await readBodyJson(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-oc',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'From OpenCode' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });

    const mockFallback = await startMockServer(async (req, res) => {
      fallbackChatHits += 1;
      await readBodyJson(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fb',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'From Fallback' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });

    const dir = createTempDir();
    const config = loadConfig({ dataDir: dir, allowInProcessLoopback: true });
    const db = new FlashDatabase(config.dbPath);
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        tokenAuditEnabled: false,
      },
    });
    const repo = new FlashRepository(db, config.secret);
    const runtime = new RuntimeState();
    const app = createApp({ config, db, repo, runtime, startedAt: Date.now() });

    try {
      const chGo = repo.createChannel({
        name: 'OpenCode Go Main',
        providerPreset: 'opencode-go',
        baseUrl: mockOpenCode.url,
        apiKey: 'oc_sk_live',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 1,
        rpmLimit: 1,
        quotaGuardPercent: 85,
      });
      repo.createChannel({
        name: 'DeepSeek Fallback',
        providerPreset: 'deepseek-official',
        baseUrl: mockFallback.url,
        apiKey: 'sk-ds',
        upstreamModel: 'deepseek-flash',
        protocols: ['openai-chat'],
        tier: 2,
      });
      const { plaintextKey } = repo.createApiKey({ name: 'team-member' });

      // 1. Refresh OpenCode Go usage -> rolling 88% >= 85% triggers proactive quota guard
      const refreshRes = await app.request(
        `/api/channels/${chGo.id}/refresh-usage`,
        { method: 'POST' },
      );
      expect(refreshRes.status).toBe(200);
      const refreshJson = (await refreshRes.json()) as {
        ok: boolean;
        quota: { rolling: { percent: number } };
        runtime: { quotaGuarded: boolean };
      };
      expect(refreshJson.ok).toBe(true);
      expect(refreshJson.quota.rolling.percent).toBe(88);
      expect(refreshJson.runtime.quotaGuarded).toBe(true);

      // 2. Request shifts cleanly to Tier 2 fallback without touching OpenCode Go
      const shifted = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Hello while guarded' }],
        }),
      });
      expect(shifted.status).toBe(200);
      expect(decodeURIComponent(shifted.headers.get('x-flash-studio-channel')!)).toBe(
        'DeepSeek Fallback',
      );
      expect(openCodeChatHits).toBe(0);
      expect(fallbackChatHits).toBe(1);

      // 3. Temporarily clear guard -> 1st request goes to OpenCode Go (rpmLimit=1), 2nd overflows to Fallback
      await app.request(`/api/channels/${chGo.id}/clear-cooldown`, {
        method: 'POST',
      });
      const r1 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Fresh convo A' }],
        }),
      });
      expect(r1.status).toBe(200);
      expect(decodeURIComponent(r1.headers.get('x-flash-studio-channel')!)).toBe(
        'OpenCode Go Main',
      );
      expect(openCodeChatHits).toBe(1);

      const r2 = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Fresh convo B overflows RPM' }],
        }),
      });
      expect(r2.status).toBe(200);
      expect(decodeURIComponent(r2.headers.get('x-flash-studio-channel')!)).toBe(
        'DeepSeek Fallback',
      );
      expect(fallbackChatHits).toBe(2);
    } finally {
      db.close();
    }
  });
});
