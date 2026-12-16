import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  estimatePendingCostCny,
  resolveEstimatedOutputTokens,
  resolveExplicitMaxOutputTokens,
  resolveThinkingBudgetAccountingMode,
  resolveThinkingBudgetTokens,
} from '../server/core/proxy/budget-estimator.js';
import { sanitizeUpstreamParams } from '../server/core/proxy/param-sanitizer.js';
import {
  MAX_ANTHROPIC_CACHE_BREAKPOINTS,
  applyPromptCacheStickyHrw,
  countAnthropicCacheControlBreakpoints,
  injectAnthropicPromptCache,
} from '../server/core/proxy/prompt-cache-injector.js';
import {
  applyReasoningSuffixToUpstreamBody,
  resolveReasoningSuffix,
} from '../server/core/proxy/reasoning-suffix.js';
import {
  MODEL_DIAL_CATALOG_SIZE,
  invalidatePublicStatusCache,
} from '../server/core/public-status.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { LATEST_LEGACY_SCHEMA_VERSION } from '../server/db/sqlite/migrations.js';
import { P2A_CODING_AGENT_MIGRATION_ID } from '../server/db/sqlite/migrations-p2a-agent.js';
import {
  MonthlySavingsReportCard,
  buildMonthlySavingsMarkdown,
  buildMonthlySavingsPlainText,
  buildMonthlySavingsPosterSvg,
  deriveMonthlySavingsMetrics,
} from '../web/src/components/user-workspace/MonthlySavingsReportCard';
import { SavingsTransparencyCard } from '../web/src/components/user-workspace/SavingsTransparencyCard';
import { StatusPage } from '../web/src/pages/StatusPage';
import { normalizePublicStatusResponse } from '../web/src/api/phase1-ux-api';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  clearTestLoopbackOrigins();
  vi.restoreAllMocks();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2a-l4-'));
  tempDirs.push(dir);
  const config = loadConfig({
    dataDir: dir,
    secret: 'p2a-l4-coding-agent-secret-0123456789abcdef',
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    startedAt: Date.now(),
  });
  return { dir, config, db, repo, identity, runtime, app };
}

async function startCaptureServer(
  responder: (
    req: http.IncomingMessage,
    body: Record<string, unknown>,
  ) => { status?: number; json: Record<string, unknown> },
): Promise<{
  baseUrl: string;
  requests: Array<{
    url: string;
    headers: http.IncomingHttpHeaders;
    body: Record<string, unknown>;
  }>;
}> {
  const requests: Array<{
    url: string;
    headers: http.IncomingHttpHeaders;
    body: Record<string, unknown>;
  }> = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: Record<string, unknown> = {};
      try {
        parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      requests.push({
        url: req.url ?? '',
        headers: req.headers,
        body: parsed,
      });
      const out = responder(req, parsed);
      res.writeHead(out.status ?? 200, {
        'content-type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(out.json));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl, requests };
}

describe('Phase 2A Line 4: Coding Agent Experience, Prompt Cache Auto-Inject & Savings Report', () => {
  it('1. strips reasoning suffixes (-low/-medium/-high/-thinking/-xhigh/-nothinking) and translates to OpenAI/Anthropic/Gemini native params while respecting explicit suffixed models', () => {
    // OpenAI Chat
    const lowRes = resolveReasoningSuffix('gpt-5-low');
    expect(lowRes).toMatchObject({
      stripped: true,
      baseModel: 'gpt-5',
      suffix: '-low',
      level: 'low',
    });
    const oaiLow = applyReasoningSuffixToUpstreamBody(
      { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
      'openai-chat',
      lowRes,
    );
    expect(oaiLow.reasoning_effort).toBe('low');

    // OpenAI Responses
    const medRes = resolveReasoningSuffix('o3-medium');
    const oaiRespMed = applyReasoningSuffixToUpstreamBody(
      { model: 'o3', input: 'hi' },
      'openai-responses',
      medRes,
    );
    expect(oaiRespMed.reasoning).toEqual({ effort: 'medium' });

    // Anthropic Messages (-high ensures max_tokens > thinking.budget_tokens)
    const highRes = resolveReasoningSuffix('claude-sonnet-4-5-high');
    expect(highRes.baseModel).toBe('claude-sonnet-4-5');
    const anthOriginal = {
      model: 'claude-sonnet-4-5',
      max_tokens: 4096,
      messages: [{ role: 'user', content: 'solve' }],
    };
    const anthHigh = applyReasoningSuffixToUpstreamBody(
      anthOriginal,
      'anthropic',
      highRes,
    );
    expect(anthHigh.thinking).toEqual({ type: 'enabled', budget_tokens: 16384 });
    expect(Number(anthHigh.max_tokens)).toBeGreaterThan(16384);
    // Original body must remain unmutated
    expect(anthOriginal.max_tokens).toBe(4096);
    expect('thinking' in anthOriginal).toBe(false);

    // Anthropic -nothinking disables thinking cleanly
    const noThinkRes = resolveReasoningSuffix('claude-sonnet-4-5-nothinking');
    const anthOff = applyReasoningSuffixToUpstreamBody(
      { model: 'claude-sonnet-4-5', max_tokens: 2048, messages: [] },
      'anthropic',
      noThinkRes,
    );
    expect(anthOff.thinking).toEqual({ type: 'disabled' });
    expect(anthOff.max_tokens).toBe(2048);

    // Gemini /v1beta (-thinking & -xhigh)
    const thinkRes = resolveReasoningSuffix('gemini-2.5-pro-thinking');
    const gemThink = applyReasoningSuffixToUpstreamBody(
      {
        contents: [{ role: 'user', parts: [{ text: 'analyze' }] }],
        generationConfig: { maxOutputTokens: 2048 },
      },
      'gemini',
      thinkRes,
    );
    expect(
      (gemThink.generationConfig as Record<string, unknown>).thinkingConfig,
    ).toEqual({ thinkingBudget: 10240 });
    expect(
      (gemThink.generationConfig as Record<string, unknown>).maxOutputTokens,
    ).toBe(2048);

    // Explicit suffixed registration is NOT stripped
    const { repo, db } = createEnv();
    const explicitCh = repo.createChannel({
      name: 'Explicit Thinking Channel',
      providerPreset: 'custom',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-explicit',
      upstreamModel: 'qwen3-235b-thinking',
      modelPatterns: ['qwen3-235b-thinking'],
      protocols: ['openai-chat'],
    });
    const preserved = resolveReasoningSuffix('qwen3-235b-thinking', {
      entries: [
        {
          entryChannel: explicitCh,
          physicalChannel: explicitCh,
          chainChannels: [explicitCh],
          compoundMultiplier: 1,
          isResale: false,
        },
      ],
      settings: db.getSystemSettings(),
    });
    expect(preserved.stripped).toBe(false);
    expect(preserved.preservedExplicit).toBe(true);
    expect(preserved.baseModel).toBe('qwen3-235b-thinking');
  });

  it('2. budget-estimator distinguishes inclusive (Anthropic) vs additive (Gemini/OpenAI) worst-case thinking output budgets', () => {
    // Inclusive (Anthropic): max_tokens already includes thinking.budget_tokens
    const anthBody = {
      model: 'claude-sonnet-4-5',
      max_tokens: 16384,
      thinking: { type: 'enabled', budget_tokens: 8192 },
    };
    expect(resolveThinkingBudgetAccountingMode(anthBody, 'anthropic')).toBe(
      'inclusive',
    );
    expect(resolveExplicitMaxOutputTokens(anthBody, 'anthropic')).toBe(16384);
    expect(resolveEstimatedOutputTokens(anthBody, 'anthropic')).toBe(16384);

    // Inclusive edge: if thinking.budget_tokens > max_tokens, floor at budget_tokens
    const anthUndersized = {
      max_tokens: 2048,
      thinking: { type: 'enabled', budget_tokens: 8192 },
    };
    expect(resolveExplicitMaxOutputTokens(anthUndersized, 'anthropic')).toBe(
      8192,
    );

    // Disabled thinking returns visible max_tokens only
    const anthDisabled = {
      max_tokens: 2048,
      thinking: { type: 'disabled', budget_tokens: 8192 },
    };
    expect(resolveThinkingBudgetTokens(anthDisabled)).toBeNull();
    expect(resolveExplicitMaxOutputTokens(anthDisabled, 'anthropic')).toBe(2048);

    // Additive (Gemini): thinkingBudget + maxOutputTokens (NOT Math.max!)
    const geminiBody = {
      generationConfig: {
        maxOutputTokens: 4096,
        thinkingConfig: { thinkingBudget: 8192 },
      },
    };
    expect(resolveThinkingBudgetAccountingMode(geminiBody, 'gemini')).toBe(
      'additive',
    );
    expect(resolveExplicitMaxOutputTokens(geminiBody, 'gemini')).toBe(
      4096 + 8192,
    );
    // Auto-detected even when targetProtocol is omitted
    expect(resolveExplicitMaxOutputTokens(geminiBody)).toBe(12288);

    // Additive (OpenAI Chat): reasoning_effort + max_completion_tokens
    const oaiChatBody = {
      model: 'o3',
      max_completion_tokens: 4096,
      reasoning_effort: 'high',
    };
    expect(resolveThinkingBudgetAccountingMode(oaiChatBody, 'openai-chat')).toBe(
      'additive',
    );
    expect(resolveExplicitMaxOutputTokens(oaiChatBody, 'openai-chat')).toBe(
      4096 + 16384,
    );

    // Additive (OpenAI Responses): reasoning.effort + max_output_tokens
    const oaiRespBody = {
      model: 'o3',
      max_output_tokens: 2048,
      reasoning: { effort: 'medium' },
    };
    expect(
      resolveExplicitMaxOutputTokens(oaiRespBody, 'openai-responses'),
    ).toBe(2048 + 8192);

    // Pending cost estimation reflects additive worst-case output (strictly higher than visible-only)
    const { db } = createEnv();
    const pricing = db.getSystemSettings().modelPricing;
    const costAdditive = estimatePendingCostCny({
      now: Date.now(),
      fallbackInputTokens: 1000,
      body: geminiBody,
      requestModel: 'gemini-2.5-pro',
      targetProtocol: 'gemini',
      modelPricing: pricing,
      priceMultiplier: 1,
    });
    const costNoThinking = estimatePendingCostCny({
      now: Date.now(),
      fallbackInputTokens: 1000,
      body: { generationConfig: { maxOutputTokens: 4096 } },
      requestModel: 'gemini-2.5-pro',
      targetProtocol: 'gemini',
      modelPricing: pricing,
      priceMultiplier: 1,
    });
    expect(costAdditive).toBeGreaterThan(costNoThinking);
  });

  it('3. remove_params sanitizes top-level keys, dot-paths, and protocol leaks immutably without mutating original request', () => {
    const original: Record<string, unknown> = {
      model: 'gemini-2.5-pro',
      temperature: 0.7,
      top_p: 0.9,
      reasoning_effort: 'high',
      generationConfig: {
        maxOutputTokens: 4096,
        thinkingConfig: {
          thinkingBudget: 8192,
          includeThoughts: true,
        },
      },
      messages: [{ role: 'user', content: 'hello' }],
    };
    const snapshot = JSON.stringify(original);

    const sanitized = sanitizeUpstreamParams(original, {
      channelRemoveParams: [
        'temperature',
        'top_p',
        'generationConfig.thinkingConfig',
        '__proto__.polluted',
        'constructor.prototype',
      ],
      upstreamProtocol: 'gemini',
      clientUserAgent: 'Cherry-Studio/1.2.0',
    });

    expect(sanitized.payload.temperature).toBeUndefined();
    expect(sanitized.payload.top_p).toBeUndefined();
    expect(sanitized.payload.reasoning_effort).toBeUndefined();
    expect(
      (sanitized.payload.generationConfig as Record<string, unknown>)
        .thinkingConfig,
    ).toBeUndefined();
    expect(
      (sanitized.payload.generationConfig as Record<string, unknown>)
        .maxOutputTokens,
    ).toBe(4096);
    expect(sanitized.removedPaths).toContain('temperature');
    expect(sanitized.removedPaths).toContain('top_p');
    expect(sanitized.removedPaths).toContain('generationConfig.thinkingConfig');
    // Original object must be completely untouched
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it('4. Anthropic Prompt Cache auto_inject strictly obeys the 3 iron laws (Anthropic-only, <= 4 breakpoints, HRW sticky routing)', () => {
    const longSystem = 'S'.repeat(1600);
    const longToolDesc = 'T'.repeat(1400);
    const longUserHistory = 'U'.repeat(1400);

    const baseAnthropicBody: Record<string, unknown> = {
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      system: longSystem,
      tools: [
        {
          name: 'read_file',
          description: longToolDesc,
          input_schema: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
      messages: [
        { role: 'user', content: longUserHistory },
        { role: 'assistant', content: 'I reviewed the repository structure.' },
        { role: 'user', content: 'Now refactor module A.' },
      ],
    };
    const originalSnapshot = JSON.stringify(baseAnthropicBody);

    // Iron Law 1: Non-Anthropic upstreams & mode='off' MUST NEVER inject
    for (const proto of ['openai-chat', 'openai-responses', 'gemini'] as const) {
      const res = injectAnthropicPromptCache(baseAnthropicBody, {
        upstreamProtocol: proto,
        mode: 'auto_inject',
      });
      expect(res.applied).toBe(false);
      expect(res.injectedCount).toBe(0);
      expect(res.payload).toBe(baseAnthropicBody);
    }
    const offRes = injectAnthropicPromptCache(baseAnthropicBody, {
      upstreamProtocol: 'anthropic',
      mode: 'off',
    });
    expect(offRes.applied).toBe(false);
    expect(offRes.injectedCount).toBe(0);

    // Iron Law 2a: 0 existing breakpoints -> injects tools + system + history (3 <= 4) immutably
    const res0 = injectAnthropicPromptCache(baseAnthropicBody, {
      upstreamProtocol: 'anthropic',
      mode: 'auto_inject',
    });
    expect(res0.applied).toBe(true);
    expect(res0.existingCount).toBe(0);
    expect(res0.injectedCount).toBe(3);
    expect(res0.totalBreakpoints).toBe(3);
    expect(res0.totalBreakpoints).toBeLessThanOrEqual(
      MAX_ANTHROPIC_CACHE_BREAKPOINTS,
    );
    expect(countAnthropicCacheControlBreakpoints(res0.payload)).toBe(3);
    expect(JSON.stringify(baseAnthropicBody)).toBe(originalSnapshot);

    // Iron Law 2b: 2 existing breakpoints -> injects at most 2 more, total strictly <= 4
    const bodyWith2: Record<string, unknown> = {
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      system: [
        { type: 'text', text: longSystem, cache_control: { type: 'ephemeral' } },
      ],
      tools: [
        {
          name: 'search_code',
          description: longToolDesc,
          input_schema: { type: 'object', properties: {} },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: longUserHistory,
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
        { role: 'assistant', content: 'Acknowledged.' },
        { role: 'user', content: 'Continue.' },
      ],
    };
    const res2 = injectAnthropicPromptCache(bodyWith2, {
      upstreamProtocol: 'anthropic',
      mode: 'auto_inject',
    });
    expect(res2.existingCount).toBe(2);
    expect(res2.injectedCount).toBe(2);
    expect(res2.totalBreakpoints).toBe(4);
    expect(countAnthropicCacheControlBreakpoints(res2.payload)).toBe(4);

    // Iron Law 2c: 4 existing breakpoints -> strictly untouched (0 injected)
    const bodyWith4: Record<string, unknown> = {
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      system: [
        { type: 'text', text: longSystem, cache_control: { type: 'ephemeral' } },
      ],
      tools: [
        {
          name: 't1',
          description: longToolDesc,
          input_schema: { type: 'object', properties: {} },
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'turn 1', cache_control: { type: 'ephemeral' } },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'reply 1', cache_control: { type: 'ephemeral' } },
          ],
        },
        { role: 'user', content: 'turn 2' },
      ],
    };
    const res4 = injectAnthropicPromptCache(bodyWith4, {
      upstreamProtocol: 'anthropic',
      mode: 'auto_inject',
    });
    expect(res4.applied).toBe(false);
    expect(res4.existingCount).toBe(4);
    expect(res4.injectedCount).toBe(0);
    expect(res4.totalBreakpoints).toBe(4);
    expect(res4.payload).toBe(bodyWith4);

    // Iron Law 3: deterministic HRW sticky binding selects the same channel across calls
    const { repo, runtime } = createEnv();
    const chA = repo.createChannel({
      name: 'Anthropic-A',
      providerPreset: 'custom',
      baseUrl: 'https://anth-a.example.com',
      apiKey: 'sk-a',
      upstreamModel: 'claude-sonnet-4-5',
      modelPatterns: ['claude-sonnet-4-5'],
      protocols: ['anthropic'],
      promptCacheInjectMode: 'auto_inject',
      tier: 1,
      weight: 100,
    });
    const chB = repo.createChannel({
      name: 'Anthropic-B',
      providerPreset: 'custom',
      baseUrl: 'https://anth-b.example.com',
      apiKey: 'sk-b',
      upstreamModel: 'claude-sonnet-4-5',
      modelPatterns: ['claude-sonnet-4-5'],
      protocols: ['anthropic'],
      promptCacheInjectMode: 'auto_inject',
      tier: 1,
      weight: 100,
    });
    const makeCand = (ch: typeof chA) => ({
      channel: ch,
      entryChannel: ch,
      physicalChannel: ch,
      chainChannels: [ch],
      compoundMultiplier: 1,
      isResale: false,
      resolvedUpstreamModel: 'claude-sonnet-4-5',
      upstreamProtocol: 'anthropic' as const,
      translated: false,
      stickyHit: false,
    });
    const basePlan = {
      candidates: [makeCand(chA), makeCand(chB)],
      allCooling: false,
      allQuotaGuarded: false,
      allRpmLimited: false,
      allConcurrencyLimited: false,
      allContextExceeded: false,
      allPacingLimited: false,
      mixedUnavailable: false,
      coolingCount: 0,
      quotaGuardedCount: 0,
      rpmLimitedCount: 0,
      concurrencyLimitedCount: 0,
      reputationExcludedCount: 0,
      contextExceededCount: 0,
      pacingLimitedCount: 0,
      compatibleChannelCount: 2,
      modelMatchedChannelCount: 2,
      quotaGuardReason: '',
      earliestCooldownRemainingSec: 0,
      earliestPacingWaitSec: 0,
      totalEnabledChannels: 2,
    };
    const hrw1 = applyPromptCacheStickyHrw({
      plan: basePlan,
      fingerprint: 'sess-coding-agent-42',
      prefixGroupKey: 'claude-sonnet-4-5:anthropic:pg:abc123',
      apiKeyId: 'key_1',
      requestModel: 'claude-sonnet-4-5',
      body: baseAnthropicBody,
      runtime,
      now: Date.now(),
    });
    const hrw2 = applyPromptCacheStickyHrw({
      plan: { ...basePlan, candidates: [makeCand(chB), makeCand(chA)] },
      fingerprint: 'sess-coding-agent-42',
      prefixGroupKey: 'claude-sonnet-4-5:anthropic:pg:abc123',
      apiKeyId: 'key_1',
      requestModel: 'claude-sonnet-4-5',
      body: baseAnthropicBody,
      runtime,
      now: Date.now(),
    });
    expect(hrw1.hrwBoundChannelId).toBeTruthy();
    expect(hrw1.plan.candidates[0]!.physicalChannel.id).toBe(
      hrw2.plan.candidates[0]!.physicalChannel.id,
    );
  });

  it('5. end-to-end proxy wires reasoning suffix + remove_params + Anthropic auto_inject + sticky routing + operator-only cache header', async () => {
    const { repo, identity, app } = createEnv();

    const makeAnthropicReply = (tag: string) => ({
      json: {
        id: `msg_${tag}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: `ok-${tag}` }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 120,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 0,
          output_tokens: 20,
        },
      },
    });

    const upA = await startCaptureServer(() => makeAnthropicReply('A'));
    const upB = await startCaptureServer(() => makeAnthropicReply('B'));

    // Create two Anthropic channels via admin API to also test schema & persistence
    const createResA = await app.request('http://127.0.0.1/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Anthropic-Sticky-A',
        providerPreset: 'custom',
        baseUrl: upA.baseUrl,
        apiKey: 'sk-up-a',
        upstreamModel: 'claude-sonnet-4-5',
        modelPatterns: ['claude-sonnet-4-5'],
        protocols: ['anthropic'],
        removeParams: ['top_p', 'metadata.trace_tag'],
        promptCacheInjectMode: 'auto_inject',
        tier: 1,
        weight: 100,
      }),
    });
    expect(createResA.status).toBe(201);
    const createdA = (await createResA.json()) as {
      channel: { removeParams: string[]; promptCacheInjectMode: string };
    };
    expect(createdA.channel.removeParams).toEqual([
      'top_p',
      'metadata.trace_tag',
    ]);
    expect(createdA.channel.promptCacheInjectMode).toBe('auto_inject');

    const createResB = await app.request('http://127.0.0.1/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Anthropic-Sticky-B',
        providerPreset: 'custom',
        baseUrl: upB.baseUrl,
        apiKey: 'sk-up-b',
        upstreamModel: 'claude-sonnet-4-5',
        modelPatterns: ['claude-sonnet-4-5'],
        protocols: ['anthropic'],
        removeParams: ['top_p', 'metadata.trace_tag'],
        promptCacheInjectMode: 'auto_inject',
        tier: 1,
        weight: 100,
      }),
    });
    expect(createResB.status).toBe(201);

    // Operator key vs normal buyer key
    const opKey = repo.createApiKey({ name: 'op-coding-key' }).plaintextKey;
    const buyerUser = await identity.createUser({
      username: 'normal_coder',
      password: 'Password!123',
      role: 'user',
    });
    const buyerWallet = repo.createMember({
      name: 'normal_coder_wallet',
      totalCostLimitCny: 100,
      enforceTotalCostLimit: true,
    });
    identity.updateUser(buyerUser.id, { walletMemberId: buyerWallet.id });
    const buyerKey = repo.createApiKey({
      name: 'buyer-coding-key',
      ownerUserId: buyerUser.id,
      memberId: buyerWallet.id,
      allowedModels: ['claude-sonnet-4-5'],
    }).plaintextKey;

    const reqBody = {
      model: 'claude-sonnet-4-5-high',
      max_tokens: 2048,
      top_p: 0.95,
      metadata: { trace_tag: 'strip-me', user_id: 'session_abc123456' },
      system: 'R'.repeat(1500),
      messages: [{ role: 'user', content: 'Refactor the parser cleanly.' }],
    };

    // Turn 1 (operator): suffix stripped & translated, remove_params stripped, cache injected, operator header present
    const res1 = await app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': opKey,
        'content-type': 'application/json',
        'x-session-id': 'sticky-coder-session-1',
      },
      body: JSON.stringify(reqBody),
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('x-flash-studio-cache-injected')).toBe('1');

    // Turn 2 (same session): MUST hit the exact same upstream channel (sticky hit = 1)
    const res2 = await app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': opKey,
        'content-type': 'application/json',
        'x-session-id': 'sticky-coder-session-1',
      },
      body: JSON.stringify(reqBody),
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get('x-flash-studio-sticky')).toBe('1');
    expect(upA.requests.length + upB.requests.length).toBe(2);
    expect(upA.requests.length === 2 || upB.requests.length === 2).toBe(true);

    const captured = (upA.requests[0] ?? upB.requests[0])!.body;
    expect(captured.model).toBe('claude-sonnet-4-5');
    expect(captured.thinking).toEqual({ type: 'enabled', budget_tokens: 16384 });
    expect(Number(captured.max_tokens)).toBeGreaterThan(16384);
    expect(captured.top_p).toBeUndefined();
    expect((captured.metadata as Record<string, unknown>).trace_tag).toBeUndefined();
    expect((captured.metadata as Record<string, unknown>).user_id).toBe(
      'session_abc123456',
    );
    expect(countAnthropicCacheControlBreakpoints(captured)).toBe(1);

    // Normal buyer key (allowedModels=['claude-sonnet-4-5']): can call '-high' suffix,
    // and MUST NOT receive internal operator header `x-flash-studio-cache-injected`
    const buyerRes = await app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': buyerKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify(reqBody),
    });
    expect(buyerRes.status).toBe(200);
    expect(buyerRes.headers.get('x-flash-studio-cache-injected')).toBeNull();
    expect(buyerRes.headers.get('x-flash-studio-channel')).toBeNull();
  });

  it('6. /api/public/status exposes sanitized trustMetrics (82-model ModelDial + 30d BPE) with zero leakage, and UI components render cleanly in SSR', async () => {
    const { db, repo, app } = createEnv();
    const now = Date.now();

    const pubCh = repo.createChannel({
      name: 'PUBLIC-SECRET-NODE-L4',
      providerPreset: 'custom',
      baseUrl: 'https://secret-l4.internal.example/v1',
      apiKey: 'sk-l4-secret-key',
      upstreamModel: 'claude-sonnet-4-5',
      modelPatterns: ['claude-sonnet-4-5'],
      protocols: ['anthropic'],
      visibility: 'public',
    });

    db.raw
      .prepare(
        `INSERT INTO verification_probes
         (id, created_at, channel_id, merchant_id, trigger_type, suite_mask, target_model, verdict, score, probe_cost_cny, evidence_json)
         VALUES ('prb_p2a_1', ?, ?, 'mch_platform', 'manual', 'P1', 'claude-sonnet-4-5', 'pass', 99, 0, '{"secret":"do-not-leak"}')`,
      )
      .run(now - 2_000, pubCh.id);

    // Insert a BPE-clamped request log on the public channel
    repo.insertRequestLog({
      apiKeyId: null,
      channelId: pubCh.id,
      clientProtocol: 'anthropic',
      upstreamProtocol: 'anthropic',
      translated: false,
      requestModel: 'claude-sonnet-4-5',
      upstreamModel: 'claude-sonnet-4-5',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 420,
      durationMs: 1100,
      inputTokens: 1000,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      outputTokens: 500,
      platformInputTokens: 1000,
      platformOutputTokens: 500,
      usageAuditStatus: 'inflation_flagged',
    });

    invalidatePublicStatusCache(db);
    const resp = await app.request('http://127.0.0.1/api/public/status');
    expect(resp.status).toBe(200);
    const rawText = await resp.text();
    expect(rawText).not.toContain('PUBLIC-SECRET-NODE-L4');
    expect(rawText).not.toContain('secret-l4.internal.example');
    expect(rawText).not.toContain('sk-l4-secret-key');
    expect(rawText).not.toContain('do-not-leak');

    const payload = JSON.parse(rawText) as {
      trustMetrics: {
        modelDialVerifiedRatePct: number | null;
        modelDialTestedModels: number;
        modelDialCatalogSize: number;
        bpeProtectedRequests30d: number;
        bpeSavedTokens30d: number;
      };
    };
    expect(payload.trustMetrics.modelDialCatalogSize).toBe(
      MODEL_DIAL_CATALOG_SIZE,
    );
    expect(payload.trustMetrics.modelDialTestedModels).toBeGreaterThanOrEqual(1);
    expect(payload.trustMetrics.modelDialVerifiedRatePct).toBe(100);
    expect(payload.trustMetrics.bpeProtectedRequests30d).toBe(1);
    expect(payload.trustMetrics.bpeSavedTokens30d).toBeGreaterThanOrEqual(450);

    // Frontend normalizer + SSR smoke for StatusPage, MonthlySavingsReportCard & SavingsTransparencyCard
    const normalizedStatus = normalizePublicStatusResponse(payload);
    expect(normalizedStatus.trustMetrics?.modelDialCatalogSize).toBe(82);

    const statusHtml = renderToStaticMarkup(
      React.createElement(StatusPage, { initialStatus: normalizedStatus }),
    );
    expect(statusHtml).toContain('ModelDial 验真保单');
    expect(statusHtml).toContain('82 型号');
    expect(statusHtml).toContain('BPE 防虚报盾牌');

    const sampleStats = {
      days: 30 as const,
      credits: { unitName: '积分', perCny: 100 },
      totals: {
        requests: 428,
        successRequests: 425,
        errorRequests: 3,
        successRate: 99.3,
        inputTokens: 4_500_000,
        cacheReadTokens: 3_600_000,
        cacheHitRate: 0.8,
        outputTokens: 620_000,
        totalTokens: 5_120_000,
        spentCny: 68.5,
        spentCredits: 6850,
      },
      daily: [
        {
          date: '2026-12-08',
          requests: 428,
          successRequests: 425,
          errorRequests: 3,
          inputTokens: 4_500_000,
          cacheReadTokens: 3_600_000,
          outputTokens: 620_000,
          totalTokens: 5_120_000,
          spentCny: 68.5,
          spentCredits: 6850,
          avgTtftMs: 410,
        },
      ],
      byModel: [
        {
          model: 'claude-sonnet-4-5',
          requests: 300,
          successRequests: 299,
          inputTokens: 3_000_000,
          cacheReadTokens: 2_500_000,
          cacheHitRate: 0.833,
          outputTokens: 400_000,
          totalTokens: 3_400_000,
          spentCny: 50,
          spentCredits: 5000,
          shareRatio: 0.73,
        },
      ],
      byKey: [],
      savings: {
        cacheSavedCny: 54.2,
        cacheReadTokens: 3_600_000,
        bpeSavedTokens: 185_000,
        bpeSavedCny: 4.6,
        bpeClampedCount: 11,
        offPeakSavedCny: 12.8,
      },
    };

    const reportHtml = renderToStaticMarkup(
      React.createElement(MonthlySavingsReportCard, {
        stats: sampleStats,
        effectiveCredits: { unitName: '积分', perCny: 100 },
        trustMetrics: normalizedStatus.trustMetrics,
        monthLabel: '2026 年 12 月',
      }),
    );
    expect(reportHtml).toContain('FLASH STUDIO · MONTHLY SAVINGS LEDGER');
    expect(reportHtml).toContain('2026 年 12 月 省钱成绩单');
    expect(reportHtml).toContain('¥71.60');
    expect(reportHtml).toContain('50× 前缀缓存省钱');
    expect(reportHtml).toContain('BPE 防虚报拦截');
    expect(reportHtml).toContain('ModelDial 型号验真');
    expect(reportHtml).toContain('410 ms');

    const savingsCardHtml = renderToStaticMarkup(
      React.createElement(SavingsTransparencyCard, {
        effectiveCredits: { unitName: '积分', perCny: 100 },
        statsOverride: sampleStats,
        trustMetricsOverride: normalizedStatus.trustMetrics,
        defaultShowReportCard: true,
      }),
    );
    expect(savingsCardHtml).toContain('ModelDial 82 型号验真');
    expect(savingsCardHtml).toContain('收起本月省钱战报卡');
    expect(savingsCardHtml).toContain('monthly-savings-report-card');

    // Verify plain text, markdown, and light/dark SVG poster builders
    const derived = deriveMonthlySavingsMetrics({
      stats: sampleStats,
      effectiveCredits: { unitName: '积分', perCny: 100 },
      trustMetrics: normalizedStatus.trustMetrics,
      monthLabel: '2026 年 12 月',
    });
    const plain = buildMonthlySavingsPlainText(derived, {
      inviteCode: 'FLASH88',
      inviteUrl: 'https://flash.example.com/r/FLASH88',
    });
    expect(plain).toContain('¥71.60');
    expect(plain).toContain('FLASH88');

    const md = buildMonthlySavingsMarkdown(derived, {
      pricingUrl: 'https://flash.example.com/pricing',
    });
    expect(md).toContain('### 2026 年 12 月 Flash Studio 使用账单小记');
    expect(md).toContain('claude-sonnet-4-5');

    const lightSvg = buildMonthlySavingsPosterSvg(derived, 'light');
    const darkSvg = buildMonthlySavingsPosterSvg(derived, 'dark');
    expect(lightSvg).toContain('<svg');
    expect(lightSvg).toContain('#faf8f4');
    expect(darkSvg).toContain('#171513');

    // Launch announcement landed safely in docs/guides/
    const announcementPath = path.resolve(
      process.cwd(),
      'docs/guides/phase2a-launch-announcement.md',
    );
    expect(fs.existsSync(announcementPath)).toBe(true);
    const announcement = fs.readFileSync(announcementPath, 'utf8');
    expect(announcement).toContain('ModelDial 82 型号指纹验真');
    expect(announcement).toContain('Anthropic Prompt Cache 自动断点注入');
  });

  it('7. 0016_p2a_coding_agent_params migration is idempotent on cold start and upgrades legacy v12 databases cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p2a-mig-'));
    tempDirs.push(dir);

    // 7a. Cold start -> 0016 recorded & idempotent on reopen
    const coldPath = path.join(dir, 'cold.sqlite');
    const db1 = new FlashDatabase(coldPath);
    const migs1 = db1.listAppliedMigrations();
    expect(db1.getSchemaVersion()).toBe(LATEST_LEGACY_SCHEMA_VERSION);
    expect(migs1.map((m) => m.id)).toContain(P2A_CODING_AGENT_MIGRATION_ID);
    const cols1 = new Set(
      (
        db1.raw.prepare('PRAGMA table_info(channels)').all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    expect(cols1.has('remove_params_json')).toBe(true);
    expect(cols1.has('prompt_cache_inject_mode')).toBe(true);
    db1.close();

    const db2 = new FlashDatabase(coldPath);
    openDbs.push(db2);
    expect(db2.listAppliedMigrations()).toEqual(migs1);

    // 7b. Legacy v12 DB missing 0016 columns & migration row -> upgrades cleanly without data loss
    const legacyPath = path.join(dir, 'legacy-v12.sqlite');
    const seed = new FlashDatabase(legacyPath);
    const seedRepo = new FlashRepository(
      seed,
      'p2a-l4-migration-secret-0123456789abcdef',
    );
    const keptCh = seedRepo.createChannel({
      name: 'Legacy-Channel-Keep',
      providerPreset: 'custom',
      baseUrl: 'https://legacy.example.com/v1',
      apiKey: 'sk-legacy',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
    });
    seed.close();

    const raw = new DatabaseSync(legacyPath);
    raw.exec(`
      ALTER TABLE channels DROP COLUMN remove_params_json;
      ALTER TABLE channels DROP COLUMN prompt_cache_inject_mode;
      DELETE FROM schema_migrations WHERE id = '${P2A_CODING_AGENT_MIGRATION_ID}';
      PRAGMA user_version = 12;
    `);
    raw.close();

    const upgraded = new FlashDatabase(legacyPath);
    openDbs.push(upgraded);
    expect(
      upgraded.listAppliedMigrations().map((m) => m.id),
    ).toContain(P2A_CODING_AGENT_MIGRATION_ID);
    const upgradedRepo = new FlashRepository(
      upgraded,
      'p2a-l4-migration-secret-0123456789abcdef',
    );
    const loaded = upgradedRepo.getChannelById(keptCh.id);
    expect(loaded).toBeDefined();
    expect(loaded!.name).toBe('Legacy-Channel-Keep');
    expect(loaded!.removeParams).toEqual([]);
    expect(loaded!.promptCacheInjectMode).toBe('off');
  });
});
