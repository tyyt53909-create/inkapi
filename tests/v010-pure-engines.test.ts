import { describe, expect, it } from 'vitest';
import {
  computeHrwScore,
  rankNodesByHrw,
  selectBoundedLoadHrw,
  type HrwNode,
} from '../server/core/consistent-hash.js';
import {
  extractAffinityFingerprints,
  extractSessionFingerprint,
  resolveOpenCodeSessionId,
} from '../server/core/fingerprint.js';
import {
  classifySubscriptionError,
  OutageCorrelationTracker,
} from '../server/core/ban-detector.js';
import {
  PROTECTION_PRESET_DEFAULTS,
  evaluateSubscriptionWindowGuard,
  isValidQuietHoursRange,
  isWithinBeijingQuietHours,
  normalizeProtectionPolicy,
  sampleHumanJitterDelayMs,
  sanitizeSubscriptionUserAgent,
} from '../server/core/account-protector.js';
import {
  isOllamaModelLoaded,
  parseOpenMetricsForEngine,
} from '../server/core/self-hosted-poller.js';

describe('v0.10.0 M2A: consistent-hash (Bounded-Load HRW)', () => {
  it('computes deterministic, finite, positive scores and respects weight=0', () => {
    const s1 = computeHrwScore('prefix-abc', 'node-1', 100);
    const s2 = computeHrwScore('prefix-abc', 'node-1', 100);
    const sDefault = computeHrwScore('prefix-abc', 'node-1');

    expect(s1).toBe(s2);
    expect(s1).toBe(sDefault);
    expect(Number.isFinite(s1)).toBe(true);
    expect(s1).toBeGreaterThan(0);

    expect(computeHrwScore('prefix-abc', 'node-1', 0)).toBe(0);
    expect(computeHrwScore('prefix-abc', 'node-1', -10)).toBe(0);
  });

  it('preserves minimal disruption (< 35% key movement) when adding a 4th node to a 3-node cluster', () => {
    const baseNodes: HrwNode[] = [
      { id: 'gpu-1', weight: 100, activeLoad: 0 },
      { id: 'gpu-2', weight: 100, activeLoad: 0 },
      { id: 'gpu-3', weight: 100, activeLoad: 0 },
    ];
    const expandedNodes: HrwNode[] = [
      ...baseNodes,
      { id: 'gpu-4', weight: 100, activeLoad: 0 },
    ];

    const totalKeys = 2000;
    let moved = 0;
    for (let i = 0; i < totalKeys; i++) {
      const key = `model:openai-chat:pg:prompt-${i}`;
      const before = selectBoundedLoadHrw(key, baseNodes);
      const after = selectBoundedLoadHrw(key, expandedNodes);
      expect(before).not.toBeNull();
      expect(after).not.toBeNull();
      if (before !== after) {
        moved++;
        // Minimal disruption property: moved keys should only move to the new node
        expect(after).toBe('gpu-4');
      }
    }

    const movedRatio = moved / totalKeys;
    expect(movedRatio).toBeGreaterThan(0.18);
    expect(movedRatio).toBeLessThan(0.35);
  });

  it('distributes keys proportionally to node weights', () => {
    const nodes: HrwNode[] = [
      { id: 'heavy', weight: 300, activeLoad: 0 },
      { id: 'light', weight: 100, activeLoad: 0 },
    ];

    let heavyWins = 0;
    const totalKeys = 4000;
    for (let i = 0; i < totalKeys; i++) {
      const picked = selectBoundedLoadHrw(`weight-key-${i}`, nodes);
      if (picked === 'heavy') heavyWins++;
    }

    const heavyRatio = heavyWins / totalKeys;
    // Expected 75% (300 / 400)
    expect(heavyRatio).toBeGreaterThan(0.71);
    expect(heavyRatio).toBeLessThan(0.79);
  });

  it('enforces 1.25x bounded-load cap under extreme hot-key skew', () => {
    const nodes: HrwNode[] = [
      { id: 'r1', weight: 100, activeLoad: 0 },
      { id: 'r2', weight: 100, activeLoad: 0 },
      { id: 'r3', weight: 100, activeLoad: 0 },
      { id: 'r4', weight: 100, activeLoad: 0 },
    ];

    const hotKey = 'shared-claude-code-system-prompt-v1';
    const totalRequests = 100;

    for (let i = 0; i < totalRequests; i++) {
      const pickedId = selectBoundedLoadHrw(hotKey, nodes, 1.25);
      expect(pickedId).not.toBeNull();
      const target = nodes.find((n) => n.id === pickedId)!;
      target.activeLoad += 1;
    }

    const maxLoad = Math.max(...nodes.map((n) => n.activeLoad));
    const minLoad = Math.min(...nodes.map((n) => n.activeLoad));
    const maxAllowed = Math.ceil((totalRequests / nodes.length) * 1.25); // ceil(25 * 1.25) = 32

    expect(maxLoad).toBeLessThanOrEqual(maxAllowed);
    // Hot key concentrates onto top-ranked replicas up to 1.25x cap and spills across all 4 replicas
    expect(minLoad).toBeGreaterThanOrEqual(1);
    expect(nodes.filter((n) => n.activeLoad >= 30).length).toBeGreaterThanOrEqual(2);
    expect(nodes.reduce((sum, n) => sum + n.activeLoad, 0)).toBe(totalRequests);
  });

  it('respects optional hard maxCapacity and handles empty/full edge cases', () => {
    expect(selectBoundedLoadHrw('', [{ id: 'a', weight: 100, activeLoad: 0 }])).toBeNull();
    expect(selectBoundedLoadHrw('k', [])).toBeNull();
    expect(rankNodesByHrw('', [{ id: 'a', weight: 100, activeLoad: 0 }])).toEqual([]);
    expect(rankNodesByHrw('k', [])).toEqual([]);

    const nodes: HrwNode[] = [
      { id: 'n1', weight: 100, activeLoad: 2, maxCapacity: 2 },
      { id: 'n2', weight: 100, activeLoad: 1, maxCapacity: 2 },
    ];
    expect(selectBoundedLoadHrw('any-key', nodes)).toBe('n2');

    // All nodes at hard cap -> returns null
    const allFull: HrwNode[] = [
      { id: 'n1', weight: 100, activeLoad: 2, maxCapacity: 2 },
      { id: 'n2', weight: 100, activeLoad: 3, maxCapacity: 3 },
    ];
    expect(selectBoundedLoadHrw('any-key', allFull)).toBeNull();

    // Fallback ordering does not mutate input
    const input: HrwNode[] = [
      { id: 'z', weight: 100, activeLoad: 0 },
      { id: 'a', weight: 100, activeLoad: 0 },
      { id: 'm', weight: 100, activeLoad: 0 },
    ];
    const ranked = rankNodesByHrw('order-key', input);
    expect(ranked).toHaveLength(3);
    expect(input.map((n) => n.id)).toEqual(['z', 'a', 'm']);
  });

  it('handles NaN, Infinity, negative loads, and extreme weights safely without NaN/Infinity scores', () => {
    expect(computeHrwScore('k', 'n1', Number.NaN)).toBeGreaterThan(0);
    expect(Number.isFinite(computeHrwScore('k', 'n1', Number.NaN))).toBe(true);
    expect(Number.isFinite(computeHrwScore('k', 'n1', Number.POSITIVE_INFINITY))).toBe(true);
    expect(computeHrwScore('k', 'n1', Number.NEGATIVE_INFINITY)).toBe(0);
    expect(Number.isFinite(computeHrwScore('k', 'n1', 1e305))).toBe(true);

    // Negative / NaN activeLoad is normalized to 0, while +Infinity load is avoided in favor of finite nodes
    const nodes: HrwNode[] = [
      { id: 'saturated', weight: 1000, activeLoad: Number.POSITIVE_INFINITY },
      { id: 'healthy-neg', weight: 10, activeLoad: -5 },
      { id: 'healthy-nan', weight: 10, activeLoad: Number.NaN },
    ];
    for (let i = 0; i < 50; i++) {
      const picked = selectBoundedLoadHrw(`edge-load-${i}`, nodes);
      expect(['healthy-neg', 'healthy-nan']).toContain(picked);
    }
  });
});

describe('v0.10.0 M2A: fingerprint (Dual-Layer Session + Prefix Group)', () => {
  it('prioritizes explicit session headers and keeps extractSessionFingerprint 100% backward-compatible', () => {
    const opts = {
      apiKeyId: 'key_1',
      protocol: 'openai-chat' as const,
      model: 'Qwen2.5-Coder-32B',
      headers: new Headers({ 'x-session-id': 'ses-explicit-999' }),
      body: {
        metadata: { user_id: 'user_42' },
        messages: [
          { role: 'system', content: 'S'.repeat(1500) },
          { role: 'user', content: 'hello' },
        ],
      },
    };

    const dual = extractAffinityFingerprints(opts);
    const legacy = extractSessionFingerprint(opts);

    expect(legacy).toBe(dual.sessionKey);
    expect(dual.sessionKey).toMatch(/^key_1:m=qwen2\.5-coder-32b:hdr:[0-9a-f]{24}$/);
    expect(dual.prefixGroupKey).toMatch(/^qwen2\.5-coder-32b:openai-chat:pg:[0-9a-f]{24}$/);

    expect(resolveOpenCodeSessionId('custom-hdr', dual.sessionKey)).toBe('custom-hdr');
    expect(resolveOpenCodeSessionId(null, dual.sessionKey)).toMatch(/^ses_[0-9a-f]{24}$/);
  });

  it('supports metadata.session_id and metadata.conversation_id', () => {
    const fp1 = extractAffinityFingerprints({
      apiKeyId: 'key_1',
      protocol: 'anthropic',
      model: 'claude-sonnet',
      headers: new Headers(),
      body: {
        metadata: { session_id: 'chat-session-alpha' },
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    const fp2 = extractAffinityFingerprints({
      apiKeyId: 'key_1',
      protocol: 'anthropic',
      model: 'claude-sonnet',
      headers: new Headers(),
      body: {
        metadata: { conversation_id: 'chat-session-alpha' },
        messages: [{ role: 'user', content: 'different turn' }],
      },
    });

    expect(fp1.sessionKey).toMatch(/^key_1:m=claude-sonnet:mses:[0-9a-f]{24}$/);
    expect(fp1.sessionKey).toBe(fp2.sessionKey);
  });

  it('fixes metadata.user_id multi-workspace collision while keeping session-scoped user_id sticky', () => {
    // 1. Session-scoped metadata.user_id (Claude Code style or embedded UUID) stays per-session
    const claudeCodeTurn1 = extractAffinityFingerprints({
      apiKeyId: 'key_1',
      protocol: 'anthropic',
      model: 'claude-sonnet-4',
      headers: new Headers(),
      body: {
        metadata: {
          user_id: 'user_abc123_account_01_session_550e8400-e29b-41d4-a716-446655440000',
        },
        messages: [{ role: 'user', content: 'Fix auth bug' }],
      },
    });
    const claudeCodeTurn2 = extractAffinityFingerprints({
      apiKeyId: 'key_1',
      protocol: 'anthropic',
      model: 'claude-sonnet-4',
      headers: new Headers(),
      body: {
        metadata: {
          user_id: 'user_abc123_account_01_session_550e8400-e29b-41d4-a716-446655440000',
        },
        messages: [
          { role: 'user', content: 'Compacted summary' },
          { role: 'assistant', content: 'Sure' },
        ],
      },
    });
    expect(claudeCodeTurn1.sessionKey).toMatch(/:meta:[0-9a-f]{24}$/);
    expect(claudeCodeTurn1.sessionKey).toBe(claudeCodeTurn2.sessionKey);

    // 2. Coarse metadata.user_id ("user_42") across 3 parallel IDE conversations -> 3 DISTINCT sessionKeys
    const sharedSys = 'You are a helpful coding assistant.';
    const ws1Turn1 = extractAffinityFingerprints({
      apiKeyId: 'key_1',
      protocol: 'openai-chat',
      model: 'qwen-coder',
      headers: new Headers(),
      body: {
        metadata: { user_id: 'user_42' },
        messages: [
          { role: 'system', content: sharedSys },
          { role: 'user', content: 'Workspace A: refactor router.ts' },
        ],
      },
    });
    const ws1Turn2 = extractAffinityFingerprints({
      apiKeyId: 'key_1',
      protocol: 'openai-chat',
      model: 'qwen-coder',
      headers: new Headers(),
      body: {
        metadata: { user_id: 'user_42' },
        messages: [
          { role: 'system', content: sharedSys },
          { role: 'user', content: 'Workspace A: refactor router.ts' },
          { role: 'assistant', content: 'Looking at router.ts...' },
          { role: 'user', content: 'Now run vitest' },
        ],
      },
    });
    const ws2 = extractAffinityFingerprints({
      apiKeyId: 'key_1',
      protocol: 'openai-chat',
      model: 'qwen-coder',
      headers: new Headers(),
      body: {
        metadata: { user_id: 'user_42' },
        messages: [
          { role: 'system', content: sharedSys },
          { role: 'user', content: 'Workspace B: write SQL migration' },
        ],
      },
    });
    const ws3 = extractAffinityFingerprints({
      apiKeyId: 'key_1',
      protocol: 'openai-chat',
      model: 'qwen-coder',
      headers: new Headers(),
      body: {
        metadata: { user_id: 'user_42' },
        messages: [
          { role: 'system', content: sharedSys },
          { role: 'user', content: 'Workspace C: debug CSS layout' },
        ],
      },
    });

    // Multi-turn stability within Workspace A
    expect(ws1Turn1.sessionKey).toBe(ws1Turn2.sessionKey);
    expect(ws1Turn1.sessionKey).toMatch(/:mu:[0-9a-f]{24}$/);

    // Distinct across the 3 parallel workspaces
    expect(new Set([ws1Turn1.sessionKey, ws2.sessionKey, ws3.sessionKey]).size).toBe(3);

    // Coarse metadata.user_id with empty messages falls back to :meta:
    const emptyMsgCoarse = extractAffinityFingerprints({
      apiKeyId: 'key_1',
      protocol: 'openai-chat',
      headers: new Headers(),
      body: { metadata: { user_id: 'user_12345' } },
    });
    expect(emptyMsgCoarse.sessionKey).toMatch(/^key_1:meta:[0-9a-f]{24}$/);
  });

  it('is sensitive to tools schema changes across OpenAI, Responses, and Anthropic formats', () => {
    const baseMessages = [
      { role: 'system', content: 'S'.repeat(1200) },
      { role: 'user', content: 'Inspect repo' },
    ];

    const withToolV1 = extractAffinityFingerprints({
      apiKeyId: 'k1',
      protocol: 'openai-chat',
      model: 'coder',
      headers: new Headers(),
      body: {
        messages: baseMessages,
        tools: [
          {
            type: 'function',
            function: {
              name: 'read_file',
              description: 'Read a file from disk',
              parameters: {
                type: 'object',
                properties: { path: { type: 'string' } },
                required: ['path'],
              },
            },
          },
        ],
      },
    });

    const withToolV2 = extractAffinityFingerprints({
      apiKeyId: 'k1',
      protocol: 'openai-chat',
      model: 'coder',
      headers: new Headers(),
      body: {
        messages: baseMessages,
        tools: [
          {
            type: 'function',
            function: {
              name: 'read_file',
              description: 'Read a file from disk',
              parameters: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  lineRange: { type: 'string' },
                },
                required: ['path'],
              },
            },
          },
        ],
      },
    });

    expect(withToolV1.sessionKey).not.toBe(withToolV2.sessionKey);
    expect(withToolV1.prefixGroupKey).not.toBe(withToolV2.prefixGroupKey);

    // Anthropic tool schema works and contributes to prefixGroupKey >= 1024 chars
    const anthropicTools = Array.from({ length: 12 }, (_, idx) => ({
      name: `mcp_tool_${idx}`,
      description: 'Execute structured repository inspection command with bounded arguments.',
      input_schema: {
        type: 'object',
        properties: { target: { type: 'string' }, limit: { type: 'number' } },
        required: ['target'],
      },
    }));
    const anth = extractAffinityFingerprints({
      apiKeyId: 'k2',
      protocol: 'anthropic',
      model: 'claude-3-7',
      headers: new Headers(),
      body: {
        system: 'Short system prompt',
        tools: anthropicTools,
        messages: [{ role: 'user', content: 'hello' }],
      },
    });
    expect(anth.prefixGroupKey).toMatch(/^claude-3-7:anthropic:pg:[0-9a-f]{24}$/);
  });

  it('emits prefixGroupKey only when shared prefix >= 1024 chars and shares it across teammates/users', () => {
    const shortFp = extractAffinityFingerprints({
      apiKeyId: 'key_a',
      protocol: 'openai-chat',
      model: 'qwen-32b',
      headers: new Headers(),
      body: {
        messages: [
          { role: 'system', content: 'x'.repeat(1023) },
          { role: 'user', content: 'Task 1' },
        ],
      },
    });
    expect(shortFp.prefixGroupKey).toBe('');

    const longSystem = 'You are an expert software architect. '.repeat(40); // > 1024 chars
    const teammateA = extractAffinityFingerprints({
      apiKeyId: 'key_alice',
      protocol: 'openai-chat',
      model: 'qwen-32b',
      headers: new Headers(),
      body: {
        messages: [
          { role: 'system', content: longSystem },
          { role: 'user', content: 'Alice asks about billing.ts' },
        ],
      },
    });
    const teammateB = extractAffinityFingerprints({
      apiKeyId: 'key_bob',
      protocol: 'openai-chat',
      model: 'qwen-32b',
      headers: new Headers(),
      body: {
        messages: [
          { role: 'system', content: longSystem },
          { role: 'user', content: 'Bob asks about router.ts' },
        ],
      },
    });

    // Different sessions, identical shared prefix group!
    expect(teammateA.sessionKey).not.toBe(teammateB.sessionKey);
    expect(teammateA.prefixGroupKey).not.toBe('');
    expect(teammateA.prefixGroupKey).toBe(teammateB.prefixGroupKey);

    // Multi-turn stability: adding assistant/user turns preserves prefixGroupKey
    const teammateAMultiTurn = extractAffinityFingerprints({
      apiKeyId: 'key_alice',
      protocol: 'openai-chat',
      model: 'qwen-32b',
      headers: new Headers(),
      body: {
        messages: [
          { role: 'system', content: longSystem },
          { role: 'user', content: 'Alice asks about billing.ts' },
          { role: 'assistant', content: 'Let me inspect billing.ts' },
          { role: 'user', content: 'Now check settlement' },
        ],
      },
    });
    expect(teammateAMultiTurn.prefixGroupKey).toBe(teammateA.prefixGroupKey);
    expect(teammateAMultiTurn.sessionKey).toBe(teammateA.sessionKey);
  });

  it('extracts 200-tool (~500KB+) MCP schema digests in bounded O(N) sub-millisecond time and detects tail schema changes', () => {
    const makeBigTools = (tailPropName: string) =>
      Array.from({ length: 200 }, (_, i) => ({
        type: 'function',
        function: {
          name: `mcp_tool_${i}`,
          description: `Tool description ${'x'.repeat(450)}`,
          parameters: {
            type: 'object',
            properties: Object.fromEntries(
              Array.from({ length: 20 }, (__, j) => [
                i === 199 && j === 0 ? tailPropName : `prop_${j}`,
                { type: 'string', description: 'y'.repeat(60) },
              ]),
            ),
            required: ['prop_0'],
          },
        },
      }));

    const toolsA = makeBigTools('prop_0');
    const toolsB = makeBigTools('prop_changed_tail');
    const bodyA = {
      messages: [
        { role: 'system', content: 'System '.repeat(200) },
        { role: 'user', content: 'run tool' },
      ],
      tools: toolsA,
    };
    const bodyB = { ...bodyA, tools: toolsB };
    const headers = new Headers();

    // Warmup
    for (let i = 0; i < 20; i++) {
      extractAffinityFingerprints({
        apiKeyId: 'k1',
        protocol: 'openai-chat',
        model: 'qwen-32b',
        headers,
        body: bodyA,
      });
    }

    const start = performance.now();
    const iterations = 200;
    for (let i = 0; i < iterations; i++) {
      extractAffinityFingerprints({
        apiKeyId: 'k1',
        protocol: 'openai-chat',
        model: 'qwen-32b',
        headers,
        body: bodyA,
      });
    }
    const avgMs = (performance.now() - start) / iterations;
    expect(avgMs).toBeLessThan(0.5);

    const fpA = extractAffinityFingerprints({
      apiKeyId: 'k1',
      protocol: 'openai-chat',
      model: 'qwen-32b',
      headers,
      body: bodyA,
    });
    const fpB = extractAffinityFingerprints({
      apiKeyId: 'k1',
      protocol: 'openai-chat',
      model: 'qwen-32b',
      headers,
      body: bodyB,
    });
    expect(fpA.prefixGroupKey).not.toBe('');
    expect(fpA.prefixGroupKey).not.toBe(fpB.prefixGroupKey);
    expect(fpA.sessionKey).not.toBe(fpB.sessionKey);
  });
});

describe('v0.10.0 M2A: ban-detector (L1/L2/L3 + OutageCorrelationTracker)', () => {
  it('classifies L3 quarantined, L2 risk_probation, L1 transient_limit, and avoids 400 false positives', () => {
    // L3: 401 auth / revocation
    expect(
      classifySubscriptionError({
        statusCode: 401,
        bodyText: '{"error":{"type":"authentication_error","message":"invalid x-api-key"}}',
      }).level,
    ).toBe('quarantined');
    expect(
      classifySubscriptionError({
        statusCode: 401,
        bodyText: '{"error":{"code":"token_revoked"}}',
      }),
    ).toMatchObject({ level: 'quarantined', code: 'token_revoked' });
    expect(
      classifySubscriptionError({
        statusCode: 401,
        bodyText: '{"error":{"code":"oauth_token_expired"}}',
      }),
    ).toMatchObject({ level: 'quarantined', code: 'oauth_token_expired' });

    // L3: 402 subscription / billing
    expect(
      classifySubscriptionError({
        statusCode: 402,
        bodyText: '{"error":{"code":"subscription_expired","message":"Plan expired"}}',
      }),
    ).toMatchObject({ level: 'quarantined', code: 'subscription_expired' });
    expect(
      classifySubscriptionError({
        statusCode: 402,
        bodyText: '{"error":{"code":"billing_hard_limit"}}',
      }),
    ).toMatchObject({ level: 'quarantined', code: 'billing_hard_limit' });

    // L3: 403 & 400 explicit ban / deactivation
    expect(
      classifySubscriptionError({
        statusCode: 403,
        bodyText: '{"error":{"code":"account_deactivated","message":"Account deactivated"}}',
      }),
    ).toMatchObject({ level: 'quarantined', code: 'account_deactivated' });
    expect(
      classifySubscriptionError({
        statusCode: 400,
        bodyText: '{"error":{"message":"This organization has been disabled for violating our terms"}}',
      }).level,
    ).toBe('quarantined');

    // CRITICAL: Normal 400 validation / context errors must NOT false-positive as L3!
    expect(
      classifySubscriptionError({
        statusCode: 400,
        bodyText: '{"error":{"type":"invalid_request_error","code":"context_length_exceeded","message":"max_tokens exceeded"}}',
      }).level,
    ).toBe('none');
    expect(
      classifySubscriptionError({
        statusCode: 400,
        bodyText: '{"error":{"type":"invalid_request_error","message":"messages.2.content: tool_use_id not found"}}',
      }).level,
    ).toBe('none');

    // L2: 403 Cloudflare HTML / WAF challenge
    const waf = classifySubscriptionError({
      statusCode: 403,
      bodyText: '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>cf-chl-bypass</body></html>',
      headers: { 'content-type': 'text/html; charset=UTF-8' },
    });
    expect(waf).toMatchObject({
      level: 'risk_probation',
      code: 'waf_challenge',
      recommendedCooldownMs: 60 * 60_000,
    });

    // L2: 429 unusual_activity takes precedence over L1 429
    const risk429 = classifySubscriptionError({
      statusCode: 429,
      bodyText: '{"error":{"code":"unusual_activity","message":"Verification required"}}',
    });
    expect(risk429).toMatchObject({
      level: 'risk_probation',
      code: 'unusual_activity',
      recommendedCooldownMs: 60 * 60_000,
    });

    // L1: normal 429 & 5xx/529
    expect(
      classifySubscriptionError({
        statusCode: 429,
        bodyText: '{"error":{"type":"rate_limit_error","message":"Too many requests"}}',
      }),
    ).toMatchObject({ level: 'transient_limit', code: 'rate_limit' });
    expect(
      classifySubscriptionError({ statusCode: 529, bodyText: 'Overloaded' }),
    ).toMatchObject({ level: 'transient_limit', code: 'upstream_overloaded' });
    expect(
      classifySubscriptionError({ statusCode: 503, bodyText: 'Service Unavailable' }).level,
    ).toBe('transient_limit');

    // None: 404 / 422
    expect(classifySubscriptionError({ statusCode: 404, bodyText: 'model_not_found' }).level).toBe('none');
    expect(classifySubscriptionError({ statusCode: 422, bodyText: 'unprocessable' }).level).toBe('none');

    // Bounded inspection: markers beyond first 4096 chars are ignored
    const hugeBody = `${'a'.repeat(4200)} account_deactivated`;
    expect(classifySubscriptionError({ statusCode: 400, bodyText: hugeBody }).level).toBe('none');
  });

  it('prevents mass false-quarantine during upstream outages (3/4 in 5 min) while allowing isolated quarantine (1/4)', () => {
    const tracker = new OutageCorrelationTracker();
    const t0 = 1_700_000_000_000;

    // 1/4 fails -> allow quarantine
    const d1 = tracker.evaluateQuarantineDecision({
      groupKey: 'claude-sub-relay',
      channelId: 'ch-1',
      totalEnabledInGroup: 4,
      now: t0,
    });
    expect(d1).toEqual({
      allowQuarantine: true,
      outageDetected: false,
      affectedCount: 1,
      fallbackCooldownMs: 0,
    });

    // Repeated failure on same channel does not double-count
    const d1Dup = tracker.evaluateQuarantineDecision({
      groupKey: 'claude-sub-relay',
      channelId: 'ch-1',
      totalEnabledInGroup: 4,
      now: t0 + 5_000,
    });
    expect(d1Dup.affectedCount).toBe(1);
    expect(d1Dup.allowQuarantine).toBe(true);

    // 2/4 fails (50%, < 3) -> still allow quarantine
    const d2 = tracker.evaluateQuarantineDecision({
      groupKey: 'claude-sub-relay',
      channelId: 'ch-2',
      totalEnabledInGroup: 4,
      now: t0 + 10_000,
    });
    expect(d2.allowQuarantine).toBe(true);
    expect(d2.outageDetected).toBe(false);
    expect(d2.affectedCount).toBe(2);

    // 3/4 fails (75% > 50% AND >= 3) -> outage detected! Degrade to 15-min cooldown
    const d3 = tracker.evaluateQuarantineDecision({
      groupKey: 'claude-sub-relay',
      channelId: 'ch-3',
      totalEnabledInGroup: 4,
      now: t0 + 20_000,
    });
    expect(d3).toEqual({
      allowQuarantine: false,
      outageDetected: true,
      affectedCount: 3,
      fallbackCooldownMs: 15 * 60_000,
    });

    // After 5-minute window expires, single channel failure is allowed to quarantine again
    const dAfterWindow = tracker.evaluateQuarantineDecision({
      groupKey: 'claude-sub-relay',
      channelId: 'ch-4',
      totalEnabledInGroup: 4,
      now: t0 + 5 * 60_000 + 30_000,
    });
    expect(dAfterWindow).toEqual({
      allowQuarantine: true,
      outageDetected: false,
      affectedCount: 1,
      fallbackCooldownMs: 0,
    });

    // Risk strike sliding window (15 min)
    expect(tracker.recordRiskStrike('ch-risk', t0)).toBe(1);
    expect(tracker.recordRiskStrike('ch-risk', t0 + 60_000)).toBe(2);
    // Exactly 15 min after strike #2 -> strike #1 expired, strike #2 still in window
    expect(tracker.recordRiskStrike('ch-risk', t0 + 16 * 60_000)).toBe(2);
    // Past 15 min from strike #3 -> previous strikes expire
    expect(tracker.recordRiskStrike('ch-risk', t0 + 32 * 60_000)).toBe(1);

    tracker.clearChannel('ch-risk');
    expect(tracker.recordRiskStrike('ch-risk', t0 + 32 * 60_000 + 1000)).toBe(1);
  });

  it('prevents 400 invalid_request_error prompt-echo false positives and prunes stale tracker entries', () => {
    // Echoed user prompts containing "banned", "account is banned", "account_deactivated",
    // "terms of service", or "disabled due to" inside 400 invalid_request_error MUST NOT quarantine.
    expect(
      classifySubscriptionError({
        statusCode: 400,
        bodyText:
          '{"error":{"type":"invalid_request_error","message":"Invalid prompt near: \\"This account is banned and account_deactivated\\""}}',
      }).level,
    ).toBe('none');

    expect(
      classifySubscriptionError({
        statusCode: 400,
        bodyText:
          '{"error":{"type":"invalid_request_error","param":"messages","message":"messages[0]: banned word detected"}}',
      }).level,
    ).toBe('none');

    expect(
      classifySubscriptionError({
        statusCode: 400,
        bodyText:
          '{"error":{"message":"Feature prompt_caching is disabled due to unsupported terms of service config"}}',
      }).level,
    ).toBe('none');

    // Explicit structured 400 error.code still triggers L3 quarantined
    expect(
      classifySubscriptionError({
        statusCode: 400,
        bodyText: '{"error":{"type":"invalid_request_error","code":"account_deactivated","message":"Account deactivated"}}',
      }),
    ).toMatchObject({ level: 'quarantined', code: 'account_deactivated' });

    // Stale groups & risk-strike channels are pruned so memory stays bounded
    const tracker = new OutageCorrelationTracker({
      outageWindowMs: 5 * 60_000,
      riskStrikeWindowMs: 15 * 60_000,
    });
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 80; i++) {
      tracker.evaluateQuarantineDecision({
        groupKey: `old-group-${i}`,
        channelId: `old-ch-${i}`,
        totalEnabledInGroup: 4,
        now: t0,
      });
      tracker.recordRiskStrike(`old-risk-${i}`, t0);
    }
    expect(tracker.getStats().trackedGroups).toBe(80);
    expect(tracker.getStats().trackedRiskChannels).toBe(80);

    // Advance beyond both windows -> opportunistic prune removes all stale entries
    tracker.evaluateQuarantineDecision({
      groupKey: 'active-group',
      channelId: 'active-ch',
      totalEnabledInGroup: 4,
      now: t0 + 20 * 60_000,
    });
    expect(tracker.getStats()).toEqual({
      trackedGroups: 1,
      trackedRiskChannels: 0,
    });
  });
});

describe('v0.10.0 M2A: account-protector (Policy, Quiet Hours, Jitter, Windows, UA)', () => {
  it('normalizes preset policies, JSON strings, invalid fields, and clamps bounds safely', () => {
    const conservative = normalizeProtectionPolicy(undefined, 'conservative');
    expect(conservative).toEqual(PROTECTION_PRESET_DEFAULTS.conservative);

    const fromJson = normalizeProtectionPolicy(
      JSON.stringify({
        preset: 'custom',
        maxActiveSessions: 999, // clamped to 500
        minIntervalMs: -50,     // clamped to 0
        jitterMs: 900,
        guardPercent: 120,      // clamped to 100
        quietHoursBeijing: '23:30-06:00',
        windows: {
          rolling5hMaxRequests: 120,
          rolling5hMaxTokens: 0, // <= 0 -> null
          dailyMaxRequests: null,
          weeklyMaxCostCny: 88.5,
        },
        stripGatewayUserAgent: false,
      }),
    );

    expect(fromJson.preset).toBe('custom');
    expect(fromJson.maxActiveSessions).toBe(500);
    expect(fromJson.minIntervalMs).toBe(0);
    expect(fromJson.jitterMs).toBe(900);
    expect(fromJson.guardPercent).toBe(100);
    expect(fromJson.quietHoursBeijing).toBe('23:30-06:00');
    expect(fromJson.windows).toEqual({
      rolling5hMaxRequests: 120,
      rolling5hMaxTokens: null,
      dailyMaxRequests: null,
      weeklyMaxCostCny: 88.5,
    });
    expect(fromJson.stripGatewayUserAgent).toBe(false);

    // Invalid quiet hours falls back to null
    const badQuiet = normalizeProtectionPolicy({ quietHoursBeijing: '25:99-01:00' }, 'conservative');
    expect(badQuiet.quietHoursBeijing).toBeNull();
  });

  it('evaluates same-day and cross-midnight Beijing quiet hours accurately', () => {
    const bjTime = (hour: number, minute: number) =>
      // Beijing is UTC+8: 2026-12-06 HH:MM BJT == 2026-12-06 HH:MM UTC minus 8 hours
      Date.UTC(2026, 11, 6, hour, minute) - 8 * 60 * 60 * 1000;

    // Same-day range: 02:30-06:30
    expect(isWithinBeijingQuietHours('02:30-06:30', bjTime(2, 29))).toBe(false);
    expect(isWithinBeijingQuietHours('02:30-06:30', bjTime(2, 30))).toBe(true);
    expect(isWithinBeijingQuietHours('02:30-06:30', bjTime(4, 15))).toBe(true);
    expect(isWithinBeijingQuietHours('02:30-06:30', bjTime(6, 29))).toBe(true);
    expect(isWithinBeijingQuietHours('02:30-06:30', bjTime(6, 30))).toBe(false);

    // Cross-midnight range: 23:30-06:00
    expect(isWithinBeijingQuietHours('23:30-06:00', bjTime(23, 29))).toBe(false);
    expect(isWithinBeijingQuietHours('23:30-06:00', bjTime(23, 30))).toBe(true);
    expect(isWithinBeijingQuietHours('23:30-06:00', bjTime(0, 0))).toBe(true);
    expect(isWithinBeijingQuietHours('23:30-06:00', bjTime(3, 0))).toBe(true);
    expect(isWithinBeijingQuietHours('23:30-06:00', bjTime(5, 59))).toBe(true);
    expect(isWithinBeijingQuietHours('23:30-06:00', bjTime(6, 0))).toBe(false);
    expect(isWithinBeijingQuietHours('23:30-06:00', bjTime(14, 0))).toBe(false);

    // Invalid / empty
    expect(isWithinBeijingQuietHours(null, bjTime(3, 0))).toBe(false);
    expect(isWithinBeijingQuietHours('', bjTime(3, 0))).toBe(false);
    expect(isWithinBeijingQuietHours('03:00-03:00', bjTime(3, 0))).toBe(false);
    expect(isWithinBeijingQuietHours('not-a-range', bjTime(3, 0))).toBe(false);
  });

  it('samples right-skewed human jitter strictly bounded within [minIntervalMs, minIntervalMs + jitterMs]', () => {
    expect(sampleHumanJitterDelayMs(800, 0)).toBe(800);
    expect(sampleHumanJitterDelayMs(-100, 0)).toBe(0);

    // Extreme RNG edge values stay strictly clamped and finite
    expect(sampleHumanJitterDelayMs(500, 1000, () => 0)).toBeGreaterThanOrEqual(500);
    expect(sampleHumanJitterDelayMs(500, 1000, () => 0)).toBeLessThanOrEqual(1500);
    expect(sampleHumanJitterDelayMs(500, 1000, () => 1)).toBeGreaterThanOrEqual(500);
    expect(sampleHumanJitterDelayMs(500, 1000, () => 1)).toBeLessThanOrEqual(1500);

    // Deterministic LCG to verify right-skewed distribution properties (median < mean)
    let seed = 123456789;
    const rng = () => {
      seed = (1664525 * seed + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    const samples: number[] = [];
    for (let i = 0; i < 2000; i++) {
      const delay = sampleHumanJitterDelayMs(800, 1200, rng);
      expect(delay).toBeGreaterThanOrEqual(800);
      expect(delay).toBeLessThanOrEqual(2000);
      samples.push(delay);
    }

    const sorted = [...samples].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    expect(median).toBeLessThan(mean);
  });

  it('evaluates subscription window guard across 85% new-session, 95% sticky, and 100% hard block bands', () => {
    const policy = normalizeProtectionPolicy({
      preset: 'custom',
      guardPercent: 85,
      windows: {
        rolling5hMaxRequests: 100,
        rolling5hMaxTokens: null,
        dailyMaxRequests: 500,
        weeklyMaxCostCny: null,
      },
    });

    // 70%: open to all
    const at70New = evaluateSubscriptionWindowGuard({
      policy,
      usage: { requests5h: 70, tokens5h: 0, dailyRequests: 100, weeklyCostCny: 0 },
      isStickySession: false,
    });
    expect(at70New).toMatchObject({
      hardBlocked: false,
      guardedForNewSession: false,
      highestPercent: 70,
    });

    // 88%: guarded for new session, allowed for sticky session
    const at88New = evaluateSubscriptionWindowGuard({
      policy,
      usage: { requests5h: 88, tokens5h: 0, dailyRequests: 100, weeklyCostCny: 0 },
      isStickySession: false,
    });
    expect(at88New.hardBlocked).toBe(false);
    expect(at88New.guardedForNewSession).toBe(true);
    expect(at88New.highestPercent).toBe(88);

    const at88Sticky = evaluateSubscriptionWindowGuard({
      policy,
      usage: { requests5h: 88, tokens5h: 0, dailyRequests: 100, weeklyCostCny: 0 },
      isStickySession: true,
    });
    expect(at88Sticky.hardBlocked).toBe(false);
    expect(at88Sticky.guardedForNewSession).toBe(true);

    // 95%: sticky session hits soft guard (min(95, 85 + 10) = 95) -> soft-guarded, NOT hardBlocked until 100%
    const at95Sticky = evaluateSubscriptionWindowGuard({
      policy,
      usage: { requests5h: 95, tokens5h: 0, dailyRequests: 100, weeklyCostCny: 0 },
      isStickySession: true,
    });
    expect(at95Sticky.hardBlocked).toBe(false);
    expect(at95Sticky.guardedForNewSession).toBe(true);
    expect(at95Sticky.stickySoftGuarded).toBe(true);

    // 100%: hard blocked for everyone (even via daily window)
    const at100Daily = evaluateSubscriptionWindowGuard({
      policy,
      usage: { requests5h: 10, tokens5h: 0, dailyRequests: 500, weeklyCostCny: 0 },
      isStickySession: false,
    });
    expect(at100Daily.hardBlocked).toBe(true);
    expect(at100Daily.guardedForNewSession).toBe(true);
    expect(at100Daily.highestPercent).toBe(100);

    // No limits configured -> null percent, never blocked
    const unlimitedPolicy = normalizeProtectionPolicy({
      preset: 'custom',
      windows: {
        rolling5hMaxRequests: null,
        rolling5hMaxTokens: null,
        dailyMaxRequests: null,
        weeklyMaxCostCny: null,
      },
    });
    expect(
      evaluateSubscriptionWindowGuard({
        policy: unlimitedPolicy,
        usage: { requests5h: 9999, tokens5h: 9999, dailyRequests: 9999, weeklyCostCny: 9999 },
        isStickySession: false,
      }),
    ).toEqual({
      hardBlocked: false,
      guardedForNewSession: false,
      stickySoftGuarded: false,
      highestPercent: null,
      reason: '',
    });
  });

  it('sanitizes subscription User-Agent and never leaks flash-studio/*', () => {
    expect(sanitizeSubscriptionUserAgent('claude-cli/1.0.24 (external, cli)')).toBe(
      'claude-cli/1.0.24 (external, cli)',
    );
    expect(sanitizeSubscriptionUserAgent('claude-code/0.2.1')).toBe('claude-code/0.2.1');
    expect(sanitizeSubscriptionUserAgent('opencode/0.5.0')).toBe('opencode/0.5.0');
    expect(sanitizeSubscriptionUserAgent('codex-cli/1.2.0')).toBe('codex-cli/1.2.0');
    expect(sanitizeSubscriptionUserAgent('openai-python/1.60.0')).toBe('openai-python/1.60.0');
    expect(sanitizeSubscriptionUserAgent('anthropic-sdk/0.39.0')).toBe('anthropic-sdk/0.39.0');
    expect(sanitizeSubscriptionUserAgent('Continue/1.0.0')).toBe('Continue/1.0.0');
    expect(sanitizeSubscriptionUserAgent('cursor/0.46.0')).toBe('cursor/0.46.0');

    // Strips control chars (CRLF, NUL, C1) and trims
    expect(sanitizeSubscriptionUserAgent('  claude-cli/1.0\r\n\0X-Injected: 1  ')).toBe(
      'claude-cli/1.0 X-Injected: 1',
    );

    // Rejects flash-studio (including obfuscated forms), curl, browsers, empty, and null
    expect(sanitizeSubscriptionUserAgent('flash-studio/0.10.0')).toBe('openai-node/4.77.0');
    expect(sanitizeSubscriptionUserAgent('claude-cli/1.0 flash-studio/0.10.0')).toBe(
      'openai-node/4.77.0',
    );
    expect(sanitizeSubscriptionUserAgent('claude-cli/1.0 flash\0-studio/0.10.0')).toBe(
      'openai-node/4.77.0',
    );
    expect(sanitizeSubscriptionUserAgent('claude-cli/1.0 flash_studio/0.10.0')).toBe(
      'openai-node/4.77.0',
    );
    expect(sanitizeSubscriptionUserAgent('curl/8.7.1')).toBe('openai-node/4.77.0');
    expect(sanitizeSubscriptionUserAgent('')).toBe('openai-node/4.77.0');
    expect(sanitizeSubscriptionUserAgent(null)).toBe('openai-node/4.77.0');
    expect(sanitizeSubscriptionUserAgent(undefined)).toBe('openai-node/4.77.0');

    // Non-finite timestamp in quiet hours returns false safely
    expect(isWithinBeijingQuietHours('02:30-06:30', Number.NaN)).toBe(false);

    // Whitespace-only window limits keep preset fallback
    const whitespaceWin = normalizeProtectionPolicy({
      preset: 'conservative',
      windows: { rolling5hMaxRequests: '   ' },
    });
    expect(whitespaceWin.windows.rolling5hMaxRequests).toBe(
      PROTECTION_PRESET_DEFAULTS.conservative.windows.rolling5hMaxRequests,
    );

    // Max length 160 chars
    const longValid = `claude-cli/${'1'.repeat(200)}`;
    expect(sanitizeSubscriptionUserAgent(longValid).length).toBe(160);
  });

  it('validates quiet-hours zero-span rejection, ban-detector 401/50% rules, and self-hosted ratio clamping / per-model Ollama loaded check', () => {
    expect(isValidQuietHoursRange('02:30-06:30')).toBe(true);
    expect(isValidQuietHoursRange('23:30-06:00')).toBe(true);
    expect(isValidQuietHoursRange('02:00-02:00')).toBe(false);
    expect(isValidQuietHoursRange('25:00-06:00')).toBe(false);

    // 401 JSON with "revoked" only inside auxiliary metadata (not code/type/message) must not trigger L3 token_revoked
    const auxMetadata401 = classifySubscriptionError({
      statusCode: 401,
      bodyText: JSON.stringify({
        error: {
          code: 'temporary_auth_retry',
          message: 'Upstream clock skew detected, please retry',
          metadata: { prompt_excerpt: 'certificate revoked earlier' },
        },
      }),
    });
    expect(auxMetadata401.level).toBe('none');

    // Explicit token revocation rule triggers L3
    const explicitRevoked401 = classifySubscriptionError({
      statusCode: 401,
      bodyText: JSON.stringify({
        error: {
          code: 'token_revoked',
          message: 'API key has been revoked',
        },
      }),
    });
    expect(explicitRevoked401.level).toBe('quarantined');
    expect(explicitRevoked401.code).toBe('token_revoked');

    // OutageCorrelationTracker triggers outage protection at exact 50% boundary (3 of 6)
    const tracker = new OutageCorrelationTracker(300_000);
    const now = 1_760_000_000_000;
    expect(
      tracker.evaluateQuarantineDecision({ groupKey: 'g6', channelId: 'c1', totalEnabledInGroup: 6, now }),
    ).toMatchObject({ allowQuarantine: true, outageDetected: false });
    expect(
      tracker.evaluateQuarantineDecision({ groupKey: 'g6', channelId: 'c2', totalEnabledInGroup: 6, now: now + 1000 }),
    ).toMatchObject({ allowQuarantine: true, outageDetected: false });
    expect(
      tracker.evaluateQuarantineDecision({ groupKey: 'g6', channelId: 'c3', totalEnabledInGroup: 6, now: now + 2000 }),
    ).toMatchObject({ allowQuarantine: false, outageDetected: true, affectedCount: 3 });

    // OpenMetrics ratio clamping clamps 1.5 -> 1 (not 0.015)
    const metrics = parseOpenMetricsForEngine('vllm:kv_cache_usage_perc 1.5\n', 'vllm');
    expect(metrics.kvCacheUsageRatio).toBe(1);

    // Per-model Ollama VRAM residency
    expect(
      isOllamaModelLoaded(
        { modelLoaded: true, loadedModels: ['qwen2.5:7b'] },
        '*',
        'llama3:70b',
      ),
    ).toBe(false);
    expect(
      isOllamaModelLoaded(
        { modelLoaded: true, loadedModels: ['qwen2.5:7b'] },
        '*',
        'qwen2.5:7b',
      ),
    ).toBe(true);
  });
});
