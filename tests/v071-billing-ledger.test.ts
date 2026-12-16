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
  DEFAULT_MODEL_PRICING,
  MAINSTREAM_RELAY_PRICING_PRESETS,
  computeSampleCost,
  resolvePricingRule,
  type ModelPricingRule,
} from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  countRequestInputTokens,
  countResponseOutputTokens,
  countTextTokens,
} from '../server/core/token-counter.js';
import {
  FlashRepository,
  type QuotaAdjustmentRecord,
} from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import {
  AnthropicToOpenAiSseTranslator,
  ChatToResponsesSseTranslator,
  OpenAiToAnthropicSseTranslator,
  SseUsageObserver,
  estimateRequestInputTokens,
  estimateResponseOutputChars,
  estimateTextTokensFromChars,
} from '../server/protocols/translator.js';
import { buildDailyReportSummary } from '../server/routes/stats.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-studio-v071-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; server: http.Server }> {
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
  return { baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`), server };
}

function setupGateway() {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    verification: {
      ...db.getSystemSettings().verification,
      tokenAuditEnabled: false,
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    startedAt: Date.now(),
  });
  return { config, db, repo, runtime, app };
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

afterEach(async () => {
  __clearMockOrigins();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore already closed
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.7.1 Billing Accuracy & Quota Ledger Full-Chain Regressions', () => {
  it('exposes mainstream pricingPresets via GET /api/presets and bills Claude cacheWritePerM (1.25x) accurately in computeSampleCost and /v1/messages', async () => {
    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_claude_cache_write',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Cached response ready.' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 100_000,
            cache_creation_input_tokens: 400_000,
            cache_read_input_tokens: 500_000,
            output_tokens: 50_000,
          },
        }),
      );
    });

    const { app, db, repo } = setupGateway();

    // 1. Verify GET /api/presets returns mainstream Claude / GPT / Gemini pricingPresets
    const presetsRes = await app.request('/api/presets');
    expect(presetsRes.status).toBe(200);
    const presetsBody = (await presetsRes.json()) as {
      presets: unknown[];
      pricingPresets: ModelPricingRule[];
    };
    expect(Array.isArray(presetsBody.pricingPresets)).toBe(true);
    expect(presetsBody.pricingPresets.length).toBeGreaterThanOrEqual(8);

    const patterns = presetsBody.pricingPresets.map((p) => p.pattern);
    expect(patterns).toContain('*claude*opus*');
    expect(patterns).toContain('*claude*sonnet*');
    expect(patterns).toContain('*claude*haiku*');
    expect(patterns).toContain('*gpt-5*');
    expect(patterns).toContain('*gpt-4o*');
    expect(patterns).toContain('*gemini*2.5*pro*');
    expect(patterns).toContain('*gemini*2.5*flash*');

    const sonnetPreset = presetsBody.pricingPresets.find(
      (p) => p.pattern === '*claude*sonnet*',
    )!;
    expect(sonnetPreset.inputPerM).toBe(21.6);
    expect(sonnetPreset.cacheReadPerM).toBe(2.16);
    expect(sonnetPreset.cacheWritePerM).toBe(27); // 1.25x of 21.6
    expect(sonnetPreset.outputPerM).toBe(108);
    expect(sonnetPreset.offPeakDiscount).toBe(false);

    // 2. Unit-check computeSampleCost with cacheWritePerM (1.25x)
    // regularInput = 100k, cacheWrite = 400k, cacheRead = 500k => total input = 1,000k; output = 50k
    // Cost = (100k*21.6 + 400k*27 + 500k*2.16 + 50k*108) / 1e6 = 2.16 + 10.8 + 1.08 + 5.4 = 19.44 CNY
    const sampleCost = computeSampleCost(
      {
        createdAt: Date.now(),
        inputTokens: 1_000_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 400_000,
        outputTokens: 50_000,
        tier: 2,
        requestModel: 'claude-sonnet-4-5',
        upstreamModel: 'claude-sonnet-4-5',
      },
      MAINSTREAM_RELAY_PRICING_PRESETS,
    );
    expect(sampleCost.rule.pattern).toBe('*claude*sonnet*');
    expect(sampleCost.estimatedPaygCostCny).toBeCloseTo(19.44, 6);

    // 3. Apply mainstream pricing presets via PATCH /api/settings and verify end-to-end /v1/messages billing
    const patchSettingsRes = await app.request('/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        modelPricing: [
          ...presetsBody.pricingPresets,
          ...db.getSystemSettings().modelPricing,
        ],
      }),
    });
    expect(patchSettingsRes.status).toBe(200);

    repo.createChannel({
      name: 'Claude Relay',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-ant-up',
      upstreamModel: 'claude-sonnet-4-5',
      modelPatterns: ['claude-*'],
      protocols: ['anthropic'],
      tier: 2,
    });

    const member = repo.createMember({
      name: 'Claude Team',
      totalCostLimitCny: 200,
    });
    const { record: apiKey, plaintextKey } = repo.createApiKey({
      name: 'Claude Billing Key',
      memberId: member.id,
      totalCostLimitCny: 100,
      priceMultiplier: 1.0,
    });

    const msgRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': plaintextKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 256,
        messages: [{ role: 'user', content: 'Summarize cache billing.' }],
      }),
    });
    expect(msgRes.status).toBe(200);

    const logs = repo.queryRequestLogs({ limit: 5 }).items;
    expect(logs).toHaveLength(1);
    expect(logs[0]!.inputTokens).toBe(1_000_000);
    expect(logs[0]!.cacheReadTokens).toBe(500_000);
    expect(logs[0]!.cacheWriteTokens).toBe(400_000);
    expect(logs[0]!.outputTokens).toBe(50_000);
    expect(logs[0]!.costCny).toBeCloseTo(19.44, 4);

    const updatedKey = repo.getApiKeyWithUsageById(apiKey.id)!;
    const updatedMember = repo.getMemberWithUsageById(member.id)!;
    expect(updatedKey.usedCostCny).toBeCloseTo(19.44, 4);
    expect(updatedMember.usedCostCny).toBeCloseTo(19.44, 4);
    expect(updatedKey.todayEstimatedCostCny).toBeCloseTo(19.44, 4);
    expect(updatedMember.todayEstimatedCostCny).toBeCloseTo(19.44, 4);
  });

  it('estimates input/output tokens and bills accurately when non-streaming upstream omits usage', async () => {
    const replyContent =
      'Here is a detailed non-streaming answer returned by a relay that stripped the usage object completely. '.repeat(
        12,
      );
    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-no-usage',
          object: 'chat.completion',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: replyContent,
              },
              finish_reason: 'stop',
            },
          ],
          // Intentionally NO `usage` field
        }),
      );
    });

    const { app, db, repo } = setupGateway();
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
      name: 'No-Usage Relay',
      providerPreset: 'openai-relay',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-relay',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o*'],
      protocols: ['openai-chat'],
      tier: 2,
    });

    const member = repo.createMember({ name: 'Fallback Billing Team' });
    const { record: apiKey, plaintextKey } = repo.createApiKey({
      name: 'No-Usage Key',
      memberId: member.id,
    });

    const requestBody = {
      model: 'gpt-4o',
      stream: false,
      messages: [
        {
          role: 'system',
          content:
            'You are a careful financial auditor explaining token estimation rules.',
        },
        {
          role: 'user',
          content:
            'Please provide a comprehensive breakdown of multi-model relay billing when usage fields are missing. '.repeat(
              6,
            ),
        },
      ],
    };

    const expectedInputTokens = countRequestInputTokens(requestBody, 'gpt-4o');
    const expectedOutputTokens = countResponseOutputTokens(
      'openai-chat',
      {
        choices: [{ message: { content: replyContent } }],
      },
      'gpt-4o',
    );
    expect(expectedInputTokens).toBeGreaterThan(0);
    expect(expectedOutputTokens).toBeGreaterThan(0);

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify(requestBody),
    });
    expect(res.status).toBe(200);

    const logs = repo.queryRequestLogs({ limit: 5 }).items;
    expect(logs).toHaveLength(1);
    const log = logs[0]!;
    expect(log.outcome).toBe('success');
    expect(log.inputTokens).toBe(expectedInputTokens);
    expect(log.outputTokens).toBe(expectedOutputTokens);
    expect(log.costCny).toBeGreaterThan(0);

    const expectedCost =
      (expectedInputTokens * 18 + expectedOutputTokens * 72) / 1_000_000;
    expect(log.costCny).toBeCloseTo(expectedCost, 4);

    const updatedKey = repo.getApiKeyWithUsageById(apiKey.id)!;
    const updatedMember = repo.getMemberWithUsageById(member.id)!;
    expect(updatedKey.usedCostCny).toBeCloseTo(expectedCost, 4);
    expect(updatedMember.usedCostCny).toBeCloseTo(expectedCost, 4);
  });

  it('estimates and bills streaming SSE responses when upstream emits zero usage chunks', async () => {
    const chunk1 = 'First streamed segment explaining SSE fallback billing. '.repeat(
      6,
    );
    const chunk2 = 'Second streamed segment ensuring substantial output chars. '.repeat(
      6,
    );

    // 1. Direct SseUsageObserver check: tracks observed output chars even without usage
    const observer = new SseUsageObserver('openai-chat');
    observer.observe(
      `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: chunk1 } }] })}\n\n`,
    );
    observer.observe(
      `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: chunk2 } }] })}\n\n`,
    );
    observer.observe('data: [DONE]\n\n');
    expect(observer.usage.inputTokens).toBe(0);
    expect(observer.usage.outputTokens).toBe(0);
    expect(observer.getObservedOutputChars()).toBe(chunk1.length + chunk2.length);

    // 2. End-to-end streaming proxy test with zero upstream usage
    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({ id: 'sse-no-usage', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: chunk1 } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ id: 'sse-no-usage', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: chunk2 }, finish_reason: 'stop' }] })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const { app, db, repo } = setupGateway();
    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*gpt-5*',
          label: 'GPT-5',
          inputPerM: 9,
          cacheReadPerM: 0.9,
          outputPerM: 72,
          offPeakDiscount: false,
        },
        ...db.getSystemSettings().modelPricing,
      ],
    });

    repo.createChannel({
      name: 'SSE No-Usage Relay',
      providerPreset: 'openai-relay',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-sse',
      upstreamModel: 'gpt-5',
      modelPatterns: ['gpt-5*'],
      protocols: ['openai-chat'],
      tier: 2,
    });

    const member = repo.createMember({ name: 'SSE Team' });
    const { record: apiKey, plaintextKey } = repo.createApiKey({
      name: 'SSE No-Usage Key',
      memberId: member.id,
    });

    const requestBody = {
      model: 'gpt-5',
      stream: true,
      messages: [
        {
          role: 'user',
          content: 'Stream a long answer without any upstream usage chunk. '.repeat(
            5,
          ),
        },
      ],
    };

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify(requestBody),
    });
    expect(res.status).toBe(200);
    const sseBody = await res.text();
    expect(sseBody).toContain('[DONE]');

    await waitForLogCount(repo, 1);
    const logs = repo.queryRequestLogs({ limit: 5 }).items;
    const log = logs[0]!;
    const expectedInput = countRequestInputTokens(requestBody, 'gpt-5');
    const expectedOutput = countTextTokens(chunk1 + chunk2, 'gpt-5');
    const expectedCost = (expectedInput * 9 + expectedOutput * 72) / 1_000_000;

    expect(log.outcome).toBe('success');
    expect(log.inputTokens).toBe(expectedInput);
    expect(log.outputTokens).toBe(expectedOutput);
    expect(log.costCny).toBeGreaterThan(0);
    expect(log.costCny).toBeCloseTo(expectedCost, 4);

    const updatedKey = repo.getApiKeyWithUsageById(apiKey.id)!;
    const updatedMember = repo.getMemberWithUsageById(member.id)!;
    expect(updatedKey.usedCostCny).toBeCloseTo(expectedCost, 4);
    expect(updatedMember.usedCostCny).toBeCloseTo(expectedCost, 4);
    expect(updatedKey.todayEstimatedCostCny).toBeCloseTo(expectedCost, 4);
    expect(updatedMember.todayEstimatedCostCny).toBeCloseTo(expectedCost, 4);
  });

  it('locks cost and accumulates api_key, member, and today stats on client_aborted (partial input_tokens & no usage) and stream_interrupted', async () => {
    const partialText = 'Partial streamed tokens generated before disconnect. '.repeat(
      10,
    );
    const heldResponses: http.ServerResponse[] = [];

    // Mock 1: Anthropic SSE server that sends message_start (with input_tokens=120,000, output_tokens=0)
    // + text_delta, then pauses indefinitely until client aborts
    const anthropicHoldUpstream = await startMockServer((_req, res) => {
      heldResponses.push(res);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_abort_partial',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            usage: {
              input_tokens: 120_000,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: 0,
            },
          },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: partialText },
        })}\n\n`,
      );
      // Intentionally do NOT end() — hold stream open until aborted
    });

    // Mock 2: OpenAI SSE server with NO usage that pauses after sending content deltas (for client_aborted)
    // OR destroys the socket mid-stream (for stream_interrupted)
    let openaiMode: 'abort_hold' | 'interrupt' = 'interrupt';
    const openaiStreamUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'sse-partial',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: partialText } }],
        })}\n\n`,
      );
      if (openaiMode === 'interrupt') {
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({
              id: 'sse-partial',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: partialText } }],
            })}\n\n`,
          );
          // Abruptly destroy the TCP connection without finishing chunked stream
          setTimeout(() => {
            res.socket?.destroy();
          }, 25);
        }, 20);
      } else {
        heldResponses.push(res);
      }
    });

    try {
      const { app, db, repo, runtime } = setupGateway();
      db.updateSystemSettings({
        modelPricing: [
          {
            pattern: '*claude*sonnet*',
            label: 'Claude Sonnet',
            inputPerM: 21.6,
            cacheReadPerM: 2.16,
            cacheWritePerM: 27,
            outputPerM: 108,
            offPeakDiscount: false,
          },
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
        name: 'Anthropic Hold Channel',
        providerPreset: 'custom',
        baseUrl: anthropicHoldUpstream.baseUrl,
        apiKey: 'sk-ant',
        upstreamModel: 'claude-sonnet-4-5',
        modelPatterns: ['claude-*'],
        protocols: ['anthropic'],
        tier: 2,
      });

      const openaiCh = repo.createChannel({
        name: 'OpenAI Flaky Stream Channel',
        providerPreset: 'openai-relay',
        baseUrl: openaiStreamUpstream.baseUrl,
        apiKey: 'sk-oai',
        upstreamModel: 'gpt-4o',
        modelPatterns: ['gpt-4o*'],
        protocols: ['openai-chat'],
        tier: 2,
      });

      const member = repo.createMember({
        name: 'Interrupted Stream Team',
        totalCostLimitCny: 500,
      });
      const { record: apiKey, plaintextKey } = repo.createApiKey({
        name: 'Interrupted Stream Key',
        memberId: member.id,
        totalCostLimitCny: 500,
      });

      // --- Case A: client_aborted with partial input_tokens (120,000) & zero upstream output_tokens ---
      const abortCtrlA = new AbortController();
      const resA = await app.request('/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': plaintextKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          stream: true,
          max_tokens: 1024,
          messages: [{ role: 'user', content: 'Generate a long document.' }],
        }),
        signal: abortCtrlA.signal,
      });
      expect(resA.status).toBe(200);
      const readerA = resA.body!.getReader();
      let receivedA = '';
      while (!receivedA.includes('content_block_delta')) {
        const { value, done } = await readerA.read();
        if (done) break;
        receivedA += new TextDecoder().decode(value);
      }
      abortCtrlA.abort('user cancelled');
      await readerA.cancel().catch(() => {});

      await waitForLogCount(repo, 1);
      const logA = repo.queryRequestLogs({ limit: 5 }).items[0]!;
      const expectedOutA = countTextTokens(partialText, 'claude-sonnet-4');
      const expectedCostA = (120_000 * 21.6 + expectedOutA * 108) / 1_000_000;

      expect(logA.outcome).toBe('client_aborted');
      expect(logA.inputTokens).toBe(120_000);
      expect(logA.outputTokens).toBe(expectedOutA);
      expect(logA.costCny).toBeGreaterThan(0);
      expect(logA.costCny).toBeCloseTo(expectedCostA, 4);

      const keyAfterA = repo.getApiKeyWithUsageById(apiKey.id)!;
      const memberAfterA = repo.getMemberWithUsageById(member.id)!;
      expect(keyAfterA.usedCostCny).toBeCloseTo(expectedCostA, 4);
      expect(memberAfterA.usedCostCny).toBeCloseTo(expectedCostA, 4);
      expect(keyAfterA.todayEstimatedCostCny).toBeCloseTo(expectedCostA, 4);
      expect(memberAfterA.todayEstimatedCostCny).toBeCloseTo(expectedCostA, 4);

      // --- Case B: stream_interrupted with completely NO upstream usage ---
      openaiMode = 'interrupt';
      const reqBodyB = {
        model: 'gpt-4o',
        stream: true,
        messages: [
          {
            role: 'user',
            content: 'Stream content until upstream drops connection abruptly. '.repeat(
              8,
            ),
          },
        ],
      };
      const resB = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${plaintextKey}`,
        },
        body: JSON.stringify(reqBodyB),
      });
      expect(resB.status).toBe(200);
      const bodyTextB = await resB.text();
      expect(bodyTextB).toContain('stream_interrupted');

      await waitForLogCount(repo, 2);
      const logB = repo.queryRequestLogs({ limit: 5 }).items[0]!;
      const expectedInB = countRequestInputTokens(reqBodyB, 'gpt-4o');
      const expectedOutB = countTextTokens(partialText + partialText, 'gpt-4o');
      const expectedCostB = (expectedInB * 18 + expectedOutB * 72) / 1_000_000;

      expect(logB.outcome).toBe('stream_interrupted');
      expect(logB.inputTokens).toBe(expectedInB);
      expect(logB.outputTokens).toBe(expectedOutB);
      expect(logB.costCny).toBeGreaterThan(0);
      expect(logB.costCny).toBeCloseTo(expectedCostB, 4);

      // --- Case C: client_aborted with completely NO upstream usage ---
      // Clear cooldown caused by Case B's stream_interrupted failure so the channel can serve Case C
      runtime.clearCooldown(openaiCh.id);
      openaiMode = 'abort_hold';
      const reqBodyC = {
        model: 'gpt-4o',
        stream: true,
        messages: [
          {
            role: 'user',
            content: 'Stream content with no usage and abort client side. '.repeat(
              6,
            ),
          },
        ],
      };
      const abortCtrlC = new AbortController();
      const resC = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${plaintextKey}`,
        },
        body: JSON.stringify(reqBodyC),
        signal: abortCtrlC.signal,
      });
      expect(resC.status).toBe(200);
      const readerC = resC.body!.getReader();
      let receivedC = '';
      while (!receivedC.includes('Partial streamed tokens')) {
        const { value, done } = await readerC.read();
        if (done) break;
        receivedC += new TextDecoder().decode(value);
      }
      abortCtrlC.abort('client closed tab');
      await readerC.cancel().catch(() => {});

      await waitForLogCount(repo, 3);
      const logC = repo.queryRequestLogs({ limit: 5 }).items[0]!;
      const expectedInC = countRequestInputTokens(reqBodyC, 'gpt-4o');
      const expectedOutC = countTextTokens(partialText, 'gpt-4o');
      const expectedCostC = (expectedInC * 18 + expectedOutC * 72) / 1_000_000;

      expect(logC.outcome).toBe('client_aborted');
      expect(logC.inputTokens).toBe(expectedInC);
      expect(logC.outputTokens).toBe(expectedOutC);
      expect(logC.costCny).toBeGreaterThan(0);
      expect(logC.costCny).toBeCloseTo(expectedCostC, 4);

      // Verify cumulative totals across all 3 interrupted/aborted streams in key, member, and /v1/quota
      const totalExpected = expectedCostA + expectedCostB + expectedCostC;
      const finalKey = repo.getApiKeyWithUsageById(apiKey.id)!;
      const finalMember = repo.getMemberWithUsageById(member.id)!;
      expect(finalKey.usedCostCny).toBeCloseTo(totalExpected, 4);
      expect(finalMember.usedCostCny).toBeCloseTo(totalExpected, 4);
      expect(finalKey.todayEstimatedCostCny).toBeCloseTo(totalExpected, 4);
      expect(finalMember.todayEstimatedCostCny).toBeCloseTo(totalExpected, 4);

      const quotaRes = await app.request('/v1/quota', {
        headers: { authorization: `Bearer ${plaintextKey}` },
      });
      expect(quotaRes.status).toBe(200);
      const quotaReport = (await quotaRes.json()) as {
        usage: { todayCostCny: number; totalCostCny: number };
        member: { todayCostCny: number; usedCostCny: number } | null;
      };
      expect(quotaReport.usage.todayCostCny).toBeCloseTo(totalExpected, 4);
      expect(quotaReport.usage.totalCostCny).toBeCloseTo(totalExpected, 4);
      expect(quotaReport.member?.todayCostCny).toBeCloseTo(totalExpected, 4);
      expect(quotaReport.member?.usedCostCny).toBeCloseTo(totalExpected, 4);
    } finally {
      for (const r of heldResponses) {
        try {
          r.end();
        } catch {
          // ignore
        }
      }
    }
  });

  it('completes end-to-end quota adjustment audit trail with note and preserves targetName snapshots after deleting key and member', async () => {
    const { app } = setupGateway();

    // 1. Create member & key via HTTP API
    const createMemberRes = await app.request('/api/members', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '产品研发组',
        totalCostLimitCny: 100,
      }),
    });
    expect(createMemberRes.status).toBe(201);
    const { member } = (await createMemberRes.json()) as {
      member: { id: string; name: string };
    };

    const createKeyRes = await app.request('/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice MacBook Key',
        memberId: member.id,
        totalCostLimitCny: 20,
      }),
    });
    expect(createKeyRes.status).toBe(201);
    const { key } = (await createKeyRes.json()) as {
      key: { id: string; name: string };
    };

    // 2. Adjust member with note
    const adjMemberRes = await app.request(`/api/members/${member.id}/adjust-usage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        addTotalLimitCny: 150,
        note: 'Q4 预算追加 ¥150',
      }),
    });
    expect(adjMemberRes.status).toBe(200);
    const adjMemberBody = (await adjMemberRes.json()) as {
      member: { totalCostLimitCny: number };
      adjustment: QuotaAdjustmentRecord | null;
    };
    expect(adjMemberBody.member.totalCostLimitCny).toBe(250);
    expect(adjMemberBody.adjustment).not.toBeNull();
    expect(adjMemberBody.adjustment!.targetType).toBe('member');
    expect(adjMemberBody.adjustment!.targetName).toBe('产品研发组');
    expect(adjMemberBody.adjustment!.action).toBe('limit_change');
    expect(adjMemberBody.adjustment!.deltaTotalLimitCny).toBe(150);
    expect(adjMemberBody.adjustment!.beforeTotalLimitCny).toBe(100);
    expect(adjMemberBody.adjustment!.afterTotalLimitCny).toBe(250);
    expect(adjMemberBody.adjustment!.note).toBe('Q4 预算追加 ¥150');

    // 3. Adjust API key with note (top-up + add used), then reset used with note
    const adjKeyRes1 = await app.request(`/api/keys/${key.id}/adjust-usage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        addTotalLimitCny: 50,
        addUsedCostCny: 8.5,
        note: '微信转账充值 ¥50 并补记历史消耗',
      }),
    });
    expect(adjKeyRes1.status).toBe(200);
    const adjKeyBody1 = (await adjKeyRes1.json()) as {
      key: { totalCostLimitCny: number; usedCostCny: number };
      adjustment: QuotaAdjustmentRecord | null;
    };
    expect(adjKeyBody1.key.totalCostLimitCny).toBe(70);
    expect(adjKeyBody1.key.usedCostCny).toBe(8.5);
    expect(adjKeyBody1.adjustment).not.toBeNull();
    expect(adjKeyBody1.adjustment!.action).toBe('adjust');
    expect(adjKeyBody1.adjustment!.deltaTotalLimitCny).toBe(50);
    expect(adjKeyBody1.adjustment!.deltaUsedCostCny).toBe(8.5);
    expect(adjKeyBody1.adjustment!.note).toBe('微信转账充值 ¥50 并补记历史消耗');

    const adjKeyRes2 = await app.request(`/api/keys/${key.id}/adjust-usage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        resetUsed: true,
        note: '月度清零',
      }),
    });
    expect(adjKeyRes2.status).toBe(200);
    const adjKeyBody2 = (await adjKeyRes2.json()) as {
      key: { usedCostCny: number };
      adjustment: QuotaAdjustmentRecord | null;
    };
    expect(adjKeyBody2.key.usedCostCny).toBe(0);
    expect(adjKeyBody2.adjustment?.action).toBe('reset_used');
    expect(adjKeyBody2.adjustment?.deltaUsedCostCny).toBe(-8.5);
    expect(adjKeyBody2.adjustment?.note).toBe('月度清零');

    // 4. Verify per-entity adjustment endpoints
    const keyHistRes = await app.request(`/api/keys/${key.id}/adjustments?limit=10`);
    expect(keyHistRes.status).toBe(200);
    const keyHist = (await keyHistRes.json()) as {
      adjustments: QuotaAdjustmentRecord[];
    };
    expect(keyHist.adjustments).toHaveLength(2);
    expect(keyHist.adjustments[0]!.note).toBe('月度清零');
    expect(keyHist.adjustments[1]!.note).toBe('微信转账充值 ¥50 并补记历史消耗');

    const memberHistRes = await app.request(
      `/api/members/${member.id}/adjustments?limit=10`,
    );
    expect(memberHistRes.status).toBe(200);
    const memberHist = (await memberHistRes.json()) as {
      adjustments: QuotaAdjustmentRecord[];
    };
    expect(memberHist.adjustments).toHaveLength(1);
    expect(memberHist.adjustments[0]!.note).toBe('Q4 预算追加 ¥150');

    // 5. Delete BOTH API key and member, then verify global /api/stats/adjustments still preserves snapshots
    expect(
      (await app.request(`/api/keys/${key.id}`, { method: 'DELETE' })).status,
    ).toBe(200);
    expect(
      (await app.request(`/api/members/${member.id}`, { method: 'DELETE' }))
        .status,
    ).toBe(200);

    const allLedgerRes = await app.request('/api/stats/adjustments?limit=50');
    expect(allLedgerRes.status).toBe(200);
    const allLedger = (await allLedgerRes.json()) as {
      adjustments: QuotaAdjustmentRecord[];
    };
    expect(allLedger.adjustments).toHaveLength(3);

    const memberOnlyRes = await app.request(
      '/api/stats/adjustments?targetType=member&limit=50',
    );
    expect(memberOnlyRes.status).toBe(200);
    const memberOnly = (await memberOnlyRes.json()) as {
      adjustments: QuotaAdjustmentRecord[];
    };
    expect(memberOnly.adjustments).toHaveLength(1);
    expect(memberOnly.adjustments[0]!.targetName).toBe('产品研发组');
    expect(memberOnly.adjustments[0]!.note).toBe('Q4 预算追加 ¥150');

    const keyOnlyRes = await app.request(
      '/api/stats/adjustments?targetType=api_key&limit=50',
    );
    expect(keyOnlyRes.status).toBe(200);
    const keyOnly = (await keyOnlyRes.json()) as {
      adjustments: QuotaAdjustmentRecord[];
    };
    expect(keyOnly.adjustments).toHaveLength(2);
    expect(keyOnly.adjustments.every((a) => a.targetName === 'Alice MacBook Key')).toBe(
      true,
    );
  });

  it('matches gemini-2.5-pro and gemini-2.5-flash when MAINSTREAM_RELAY_PRICING_PRESETS are prepended before DEFAULT_MODEL_PRICING', () => {
    const mergedRules = [
      ...MAINSTREAM_RELAY_PRICING_PRESETS,
      ...DEFAULT_MODEL_PRICING,
    ];
    const proRule = resolvePricingRule(
      'gemini-2.5-pro',
      'gemini-2.5-pro',
      mergedRules,
    );
    expect(proRule.pattern).toBe('*gemini*2.5*pro*');
    expect(proRule.inputPerM).toBe(9.0);
    expect(proRule.outputPerM).toBe(72);

    const flashRule = resolvePricingRule(
      'gemini-2.5-flash',
      'gemini-2.5-flash',
      mergedRules,
    );
    expect(flashRule.pattern).toBe('*gemini*2.5*flash*');
    expect(flashRule.inputPerM).toBe(1.1);
    expect(flashRule.outputPerM).toBe(4.4);
  });

  it('does not misbill HTTP 200 error payloads without usage or valid output', async () => {
    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'upstream oops' },
        }),
      );
    });

    const { app, db, repo } = setupGateway();
    db.updateSystemSettings({
      modelPricing: [
        ...MAINSTREAM_RELAY_PRICING_PRESETS,
        ...DEFAULT_MODEL_PRICING,
      ],
    });

    repo.createChannel({
      name: 'Fake-200 Error Relay',
      providerPreset: 'openai-relay',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-err',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o*'],
      protocols: ['openai-chat'],
      tier: 2,
    });

    const member = repo.createMember({ name: 'No-Misbill Team' });
    const { record: apiKey, plaintextKey } = repo.createApiKey({
      name: 'No-Misbill Key',
      memberId: member.id,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${plaintextKey}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        stream: false,
        messages: [
          {
            role: 'user',
            content: 'This prompt should not be billed on a fake 200 error body. '.repeat(
              5,
            ),
          },
        ],
      }),
    });
    expect(res.status).toBe(200);

    const logs = repo.queryRequestLogs({ limit: 5 }).items;
    expect(logs).toHaveLength(1);
    expect(logs[0]!.inputTokens).toBe(0);
    expect(logs[0]!.outputTokens).toBe(0);
    expect(logs[0]!.costCny).toBe(0);

    expect(repo.getApiKeyWithUsageById(apiKey.id)!.usedCostCny).toBe(0);
    expect(repo.getMemberWithUsageById(member.id)!.usedCostCny).toBe(0);
  });

  it('flushes trailing SSE data lines without newline in SseUsageObserver and SSE translators, and guards circular objects in estimateRequestInputTokens', () => {
    // 1. SseUsageObserver trailing frame without '\n'
    const observer = new SseUsageObserver('openai-chat');
    observer.observe(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: 'trailing text' } }],
        usage: { prompt_tokens: 123, completion_tokens: 45 },
      })}`,
    );
    expect(observer.usage.inputTokens).toBe(0);
    expect(observer.getObservedOutputChars()).toBe(0);
    observer.flush();
    expect(observer.usage.inputTokens).toBe(123);
    expect(observer.usage.outputTokens).toBe(45);
    expect(observer.getObservedOutputChars()).toBe('trailing text'.length);

    // 2. Translators flush trailing line on finish()
    const oa2ant = new OpenAiToAnthropicSseTranslator('claude-sonnet-4-5');
    oa2ant.pushTextChunk(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: 'hello' } }],
        usage: { prompt_tokens: 50, completion_tokens: 12 },
      })}`,
    );
    const antTail = oa2ant.finish();
    expect(antTail).toContain('"text":"hello"');
    expect(oa2ant.usage.inputTokens).toBe(50);
    expect(oa2ant.usage.outputTokens).toBe(12);

    const ant2oa = new AnthropicToOpenAiSseTranslator('gpt-4o');
    ant2oa.pushTextChunk(
      `data: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'world' },
      })}`,
    );
    const oaTail = ant2oa.finish();
    expect(oaTail).toContain('"content":"world"');
    expect(ant2oa.getObservedOutputChars()).toBe('world'.length);

    const chat2resp = new ChatToResponsesSseTranslator('gpt-5');
    chat2resp.pushTextChunk(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: 'resp' } }],
        usage: { prompt_tokens: 30, completion_tokens: 7 },
      })}`,
    );
    const respTail = chat2resp.finish();
    expect(respTail).toContain('"delta":"resp"');
    expect(chat2resp.usage.inputTokens).toBe(30);
    expect(chat2resp.usage.outputTokens).toBe(7);

    // 3. estimateRequestInputTokens handles circular references safely
    const circularMsg: Record<string, unknown> = {
      role: 'user',
      content: 'hello circular world',
    };
    circularMsg.self = circularMsg;
    const tokens = estimateRequestInputTokens({ messages: [circularMsg] });
    expect(tokens).toBeGreaterThan(0);
    expect(Number.isFinite(tokens)).toBe(true);
  });

  it('defaults empty ?limit= query to 50 instead of 1 and preserves micro-CNY deltaUsedCostCny precision', async () => {
    const { app, repo } = setupGateway();

    const member = repo.createMember({
      name: 'Precision Team',
      totalCostLimitCny: 100,
    });
    const { record: apiKey } = repo.createApiKey({
      name: 'Precision Key',
      memberId: member.id,
      totalCostLimitCny: 50,
    });

    // Record 3 adjustments (including 6-decimal micro-CNY delta)
    const r1 = repo.adjustApiKeyUsageWithRecord(apiKey.id, {
      setUsedCostCny: 0.000123,
      note: '微额核对 1',
    });
    expect(r1?.adjustment?.deltaUsedCostCny).toBe(0.000123);

    const r2 = repo.adjustApiKeyUsageWithRecord(apiKey.id, {
      addUsedCostCny: 0.000045,
      note: '微额核对 2',
    });
    expect(r2?.adjustment?.deltaUsedCostCny).toBe(0.000045);

    const r3 = repo.adjustMemberUsageWithRecord(member.id, {
      setUsedCostCny: 0.000789,
      note: '成员微额核对',
    });
    expect(r3?.adjustment?.deltaUsedCostCny).toBe(0.000789);

    // Empty ?limit= must default to 50 (returning all 3 records, not 1)
    const statsRes = await app.request('/api/stats/adjustments?limit=');
    expect(statsRes.status).toBe(200);
    const statsBody = (await statsRes.json()) as {
      adjustments: QuotaAdjustmentRecord[];
    };
    expect(statsBody.adjustments).toHaveLength(3);

    const keyRes = await app.request(`/api/keys/${apiKey.id}/adjustments?limit=`);
    expect(keyRes.status).toBe(200);
    const keyBody = (await keyRes.json()) as {
      adjustments: QuotaAdjustmentRecord[];
    };
    expect(keyBody.adjustments).toHaveLength(2);

    const memberRes = await app.request(
      `/api/members/${member.id}/adjustments?limit=`,
    );
    expect(memberRes.status).toBe(200);
    const memberBody = (await memberRes.json()) as {
      adjustments: QuotaAdjustmentRecord[];
    };
    expect(memberBody.adjustments).toHaveLength(1);
  });

  it('includes billed client_aborted cost in overview, trends, daily report, and magpie-snapshot while keeping successRate strictly for true successes', async () => {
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
        ...DEFAULT_MODEL_PRICING,
      ],
    });

    const ch = repo.createChannel({
      name: 'Stats Alignment Relay',
      providerPreset: 'openai-relay',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-stats',
      upstreamModel: 'gpt-4o',
      modelPatterns: ['gpt-4o*'],
      protocols: ['openai-chat'],
      tier: 2,
    });
    const { record: apiKey } = repo.createApiKey({ name: 'Stats Key' });

    // 1. Insert 1 normal success request: 100k input + 10k output => (1.8 + 0.72) = 2.52 CNY
    repo.insertRequestLog({
      apiKeyId: apiKey.id,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'gpt-4o',
      upstreamModel: 'gpt-4o',
      stream: true,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 120,
      durationMs: 400,
      inputTokens: 100_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 10_000,
    });

    // 2. Insert 1 billed client_aborted request: 200k input + 20k output => (3.6 + 1.44) = 5.04 CNY
    repo.insertRequestLog({
      apiKeyId: apiKey.id,
      channelId: ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'gpt-4o',
      upstreamModel: 'gpt-4o',
      stream: true,
      statusCode: 499,
      outcome: 'client_aborted',
      attempts: 1,
      stickyHit: false,
      ttftMs: 9999,
      durationMs: 500,
      inputTokens: 200_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 20_000,
    });

    const expectedTotalCost = 2.52 + 5.04; // 7.56 CNY

    // Check /api/stats/overview
    const overviewRes = await app.request('/api/stats/overview');
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      today: { requests: number; successRequests: number; successRate: number; avgTtftMs: number | null };
      savings: {
        today: { estimatedPaygCostCny: number };
        last7d: { estimatedPaygCostCny: number };
      };
    };
    expect(overview.today.requests).toBe(2);
    expect(overview.today.successRequests).toBe(1);
    expect(overview.today.successRate).toBeCloseTo(0.5, 4);
    expect(overview.today.avgTtftMs).toBe(120); // excludes client_aborted ttft 9999
    expect(overview.savings.today.estimatedPaygCostCny).toBeCloseTo(expectedTotalCost, 4);
    expect(overview.savings.last7d.estimatedPaygCostCny).toBeCloseTo(expectedTotalCost, 4);

    // Check /api/stats/trends
    const trendsRes = await app.request('/api/stats/trends?days=7');
    expect(trendsRes.status).toBe(200);
    const trends = (await trendsRes.json()) as {
      totals: {
        requests: number;
        successRate: number;
        p50TtftMs: number | null;
        estimatedPaygCostCny: number;
      };
      byApiKey: Array<{ apiKeyId: string; estimatedPaygCostCny: number }>;
    };
    expect(trends.totals.requests).toBe(2);
    expect(trends.totals.successRate).toBeCloseTo(0.5, 4);
    expect(trends.totals.p50TtftMs).toBe(120);
    expect(trends.totals.estimatedPaygCostCny).toBeCloseTo(expectedTotalCost, 4);
    expect(trends.byApiKey[0]?.estimatedPaygCostCny).toBeCloseTo(expectedTotalCost, 4);

    // Check daily report summary
    const daily = buildDailyReportSummary(db, repo, runtime);
    expect(daily.metrics.successRate).toBeCloseTo(0.5, 4);
    expect(daily.metrics.estimatedPaygCostCny).toBeCloseTo(expectedTotalCost, 4);

    // Check /api/stats/magpie-snapshot
    const snapRes = await app.request('/api/stats/magpie-snapshot');
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as {
      today: { successRate: number; avgTtftMs: number | null };
      savings: { today: { estimatedPaygCostCny: number }; last7d: { estimatedPaygCostCny: number } };
      totals7d: { estimatedPaygCostCny: number };
    };
    expect(snap.today.successRate).toBeCloseTo(0.5, 4);
    expect(snap.today.avgTtftMs).toBe(120);
    expect(snap.savings.today.estimatedPaygCostCny).toBeCloseTo(expectedTotalCost, 4);
    expect(snap.savings.last7d.estimatedPaygCostCny).toBeCloseTo(expectedTotalCost, 4);
    expect(snap.totals7d.estimatedPaygCostCny).toBeCloseTo(expectedTotalCost, 4);
  });
});
