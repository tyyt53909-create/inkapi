import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import React from '../web/node_modules/react/index.js';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  DEFAULT_MODEL_PRICING,
  MAINSTREAM_RELAY_PRICING_PRESETS,
} from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { resetUxCorpusCache } from '../server/core/ux-corpus.js';
import { hashPassword } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, PLATFORM_MERCHANT_ID } from '../server/db/sqlite.js';
import { SESSION_COOKIE_NAME } from '../server/routes/auth.js';
import {
  normalizePublicFaqResponse,
  normalizePublicStatusResponse,
  type PublicStatusResponse,
} from '../web/src/api/phase1-ux-api';
import {
  psSingleQuote,
  resolveQuickCopyBaseUrl,
} from '../web/src/components/OnboardingGuide';
import { StatusPage } from '../web/src/pages/StatusPage';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-r1-f3-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createHarness() {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'r1-f3.sqlite');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    modelPricing: [
      ...MAINSTREAM_RELAY_PRICING_PRESETS,
      ...DEFAULT_MODEL_PRICING,
    ],
  });
  const config = loadConfig({
    dataDir,
    dbPath,
    secret: 'r1-f3-csp-contracts-secret-0123456789',
    envAdminPassword: 'OperatorPassword!2026',
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const runtime = new RuntimeState(db);
  const app = createApp({
    config,
    db,
    repo,
    identity,
    runtime,
    startedAt: Date.now() - 5_000,
  });
  return { dataDir, config, db, repo, identity, runtime, app };
}

afterEach(() => {
  resetUxCorpusCache();
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Round 1 F3: Frontend CSP External Theme Script, 4 API Contracts & Docs/Copy Sync', () => {
  it('1. [P1-3] externalizes theme-init.js with zero inline <script> in web/index.html and serves it under CONSOLE_CSP', async () => {
    const rootDir = process.cwd();
    const indexHtmlPath = path.join(rootDir, 'web', 'index.html');
    const publicScriptPath = path.join(
      rootDir,
      'web',
      'public',
      'assets',
      'theme-init.js',
    );
    const builtScriptPath = path.join(
      rootDir,
      'dist',
      'web',
      'assets',
      'theme-init.js',
    );

    const html = fs.readFileSync(indexHtmlPath, 'utf8');
    const scriptTags = Array.from(
      html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi),
    );
    expect(scriptTags.length).toBeGreaterThanOrEqual(2);
    for (const [, attrs, body] of scriptTags) {
      expect(attrs).toMatch(/\bsrc\s*=\s*["'][^"']+["']/i);
      expect(body.trim()).toBe('');
    }
    expect(html).toContain('<script src="/assets/theme-init.js"></script>');

    expect(fs.existsSync(publicScriptPath)).toBe(true);
    const scriptSrc = fs.readFileSync(publicScriptPath, 'utf8');
    expect(scriptSrc).toContain('flash-studio-theme');
    expect(scriptSrc).toContain('prefers-color-scheme: dark');
    expect(scriptSrc).toContain('dataset.theme');
    expect(scriptSrc).toContain('colorScheme');

    expect(fs.existsSync(builtScriptPath)).toBe(true);
    expect(fs.readFileSync(builtScriptPath, 'utf8')).toContain(
      'flash-studio-theme',
    );

    const env = createHarness();
    const assetRes = await env.app.request(
      'http://127.0.0.1/assets/theme-init.js',
    );
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toContain('javascript');
    const csp = assetRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(await assetRes.text()).toContain('flash-studio-theme');
  });

  it('2. [P1-6 #1] GET /api/me/stats returns owner-scoped savings breakdown (cache, BPE, off-peak) and safe zeroes when empty', async () => {
    const env = createHarness();

    const ch = env.repo.createChannel({
      name: 'Official DeepSeek',
      providerPreset: 'custom',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-upstream-secret-key',
      upstreamModel: 'deepseek-v4.1-flash',
      modelPatterns: ['deepseek-v4.1-flash'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    const wallet = env.repo.createMember({
      name: 'Shared Savings Wallet',
      totalCostLimitCny: 200,
    });
    const alice = await env.identity.createUser({
      username: 'alice_savings',
      passwordHash: await hashPassword('AlicePass!2026'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const bob = await env.identity.createUser({
      username: 'bob_savings',
      passwordHash: await hashPassword('BobPass!2026'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const emptyUser = await env.identity.createUser({
      username: 'charlie_empty',
      passwordHash: await hashPassword('CharliePass!2026'),
      role: 'user',
      walletMemberId: wallet.id,
    });

    const aliceKey = env.repo.createApiKey({
      name: 'Alice Key',
      memberId: wallet.id,
      ownerUserId: alice.id,
      priceMultiplier: 1.0,
    }).record;
    const bobKey = env.repo.createApiKey({
      name: 'Bob Key',
      memberId: wallet.id,
      ownerUserId: bob.id,
      priceMultiplier: 1.0,
    }).record;

    // Choose a recent Beijing off-peak timestamp (02:00 CST = 18:00 UTC yesterday)
    const now = Date.now();
    const d = new Date(now - 24 * 60 * 60 * 1000);
    const beijingOffPeakMs = Date.UTC(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate(),
      18,
      0,
      0,
    );

    // Insert Alice's request: 1M input (800k cache read), 100k output, BPE inflation_flagged during off-peak
    env.db.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, client_protocol, upstream_protocol,
          translated, request_model, upstream_model, stream, status_code, outcome,
          attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens,
          cache_write_tokens, output_tokens, request_units, platform_input_tokens,
          platform_output_tokens, usage_audit_status, cost_cny, error_summary, attempt_trace_json
        ) VALUES (?, ?, ?, ?, 'openai-chat', 'openai-chat', 0, 'deepseek-v4.1-flash', 'deepseek-v4.1-flash',
          1, 200, 'success', 1, 1, 220, 1400, 1000000, 800000, 0, 100000, 1,
          1000000, 100000, 'inflation_flagged', 0.308, '', '[]')`,
      )
      .run('req_alice_offpeak_bpe', beijingOffPeakMs, aliceKey.id, ch.id);

    // Insert Bob's request on the same shared wallet to verify strict owner_user_id isolation
    env.db.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, client_protocol, upstream_protocol,
          translated, request_model, upstream_model, stream, status_code, outcome,
          attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens,
          cache_write_tokens, output_tokens, request_units, platform_input_tokens,
          platform_output_tokens, usage_audit_status, cost_cny, error_summary, attempt_trace_json
        ) VALUES (?, ?, ?, ?, 'openai-chat', 'openai-chat', 0, 'deepseek-v4.1-flash', 'deepseek-v4.1-flash',
          1, 200, 'success', 1, 1, 250, 1200, 500000, 400000, 0, 50000, 1,
          500000, 50000, 'clamped_drift', 0.25, '', '[]')`,
      )
      .run('req_bob_isolated', beijingOffPeakMs, bobKey.id, ch.id);

    const aliceSession = env.identity.createSession({ userId: alice.id });
    const emptySession = env.identity.createSession({ userId: emptyUser.id });

    const aliceRes = await env.app.request(
      'http://127.0.0.1/api/me/stats?days=30',
      {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${aliceSession.rawToken}` },
      },
    );
    expect(aliceRes.status).toBe(200);
    const aliceBody = (await aliceRes.json()) as {
      savings: {
        cacheSavedCny: number;
        bpeSavedTokens: number;
        bpeSavedCny: number;
        bpeClampedCount: number;
        offPeakSavedCny: number;
      };
    };
    expect(aliceBody.savings).toBeDefined();
    // 800k cache read * (1.0 - 0.02) / 1M = 0.784 CNY
    expect(aliceBody.savings.cacheSavedCny).toBeCloseTo(0.784, 3);
    // With cache peak = 0.2*1 + 0.8*0.02 + 0.1*4 = 0.616 -> 50% off-peak saves 0.308 CNY
    expect(aliceBody.savings.offPeakSavedCny).toBeCloseTo(0.308, 3);
    // Only Alice's 1 clamped request counted (Bob's clamped_drift is isolated out)
    expect(aliceBody.savings.bpeClampedCount).toBe(1);
    expect(aliceBody.savings.bpeSavedTokens).toBeGreaterThan(0);
    expect(aliceBody.savings.bpeSavedCny).toBeGreaterThan(0);

    // User with zero requests gets safe zeroes
    const emptyRes = await env.app.request(
      'http://127.0.0.1/api/me/stats?days=7',
      {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${emptySession.rawToken}` },
      },
    );
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as {
      savings: {
        cacheSavedCny: number;
        bpeSavedTokens: number;
        bpeSavedCny: number;
        bpeClampedCount: number;
        offPeakSavedCny: number;
      };
    };
    expect(emptyBody.savings).toEqual({
      cacheSavedCny: 0,
      bpeSavedTokens: 0,
      bpeSavedCny: 0,
      bpeClampedCount: 0,
      offPeakSavedCny: 0,
    });
  });

  it('3. [P1-6 #2] GET /api/public/faq preserves errorType, static matchPatterns & err_scope_not_allowed and frontend normalizer retains them', async () => {
    const env = createHarness();
    const res = await env.app.request('http://127.0.0.1/api/public/faq');
    expect(res.status).toBe(200);
    const rawPayload = (await res.json()) as {
      errorGuides: Array<{
        code: string;
        httpStatus: number;
        errorType: string;
        matchPatterns: string[];
        title: string;
      }>;
    };

    expect(rawPayload.errorGuides.length).toBe(19);
    for (const guide of rawPayload.errorGuides) {
      expect(typeof guide.errorType).toBe('string');
      expect(guide.errorType.length).toBeGreaterThan(0);
      expect(Array.isArray(guide.matchPatterns)).toBe(true);
      expect(guide.matchPatterns.length).toBeGreaterThan(0);
    }

    const scopeGuide = rawPayload.errorGuides.find(
      (g) => g.code === 'err_scope_not_allowed',
    );
    expect(scopeGuide).toBeDefined();
    expect(scopeGuide?.httpStatus).toBe(403);
    expect(scopeGuide?.errorType).toBe('permission_error');
    expect(scopeGuide?.matchPatterns).toContain('scope_not_allowed');

    const normalized = normalizePublicFaqResponse(rawPayload);
    const mappedScope = normalized.errorMappings.find(
      (m) => m.id === 'err_scope_not_allowed',
    );
    expect(mappedScope).toBeDefined();
    expect(mappedScope?.errorType).toBe('permission_error');
    expect(mappedScope?.matchPatterns).toContain('scope_not_allowed');
  });

  it('4. [P1-6 #3] GET /api/me/logs matches errorGuide from pre-redaction rawError without leaking secrets and includes safe billing fields', async () => {
    const env = createHarness();

    const ch = env.repo.createChannel({
      name: 'Secret Internal Relay',
      providerPreset: 'custom',
      baseUrl: 'https://secret-relay.internal/v1',
      apiKey: 'sk-upstream-super-secret-999',
      upstreamModel: 'internal-private-upstream-model-v9',
      modelPatterns: ['deepseek-v4.1-flash'],
      protocols: ['openai-chat'],
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    const wallet = env.repo.createMember({
      name: 'Log Buyer Wallet',
      totalCostLimitCny: 50,
    });
    const user = await env.identity.createUser({
      username: 'alice_logs',
      passwordHash: await hashPassword('AlicePass!2026'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const key = env.repo.createApiKey({
      name: 'Aliased Key',
      memberId: wallet.id,
      ownerUserId: user.id,
      priceMultiplier: 1.25,
      modelAliases: {
        'claude-*': 'deepseek-v4.1-flash',
      },
    }).record;

    // 1) Upstream failure whose raw error has both upstream URL/key and insufficient_quota
    const now = Date.now();
    env.db.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, client_protocol, upstream_protocol,
          translated, request_model, upstream_model, stream, status_code, outcome,
          attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens,
          cache_write_tokens, output_tokens, request_units, platform_input_tokens,
          platform_output_tokens, usage_audit_status, cost_cny, error_summary, attempt_trace_json
        ) VALUES (?, ?, ?, ?, 'openai-chat', 'openai-chat', 0, 'claude-sonnet-4-6', 'internal-private-upstream-model-v9',
          1, 502, 'error', 1, 0, NULL, 310, 0, 0, 0, 0, 0, 0, 0, 'verified_ok', 0, ?, '[]')`,
      )
      .run(
        'req_err_quota_secret',
        now,
        key.id,
        ch.id,
        'Upstream https://secret-relay.internal/v1 rejected bearer sk-upstream-super-secret-999: insufficient_quota',
      );

    // 2) Successful off-peak request (Beijing 02:30 CST = 18:30 UTC)
    const d = new Date(now - 24 * 60 * 60 * 1000);
    const offPeakMs = Date.UTC(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate(),
      18,
      30,
      0,
    );
    env.db.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, client_protocol, upstream_protocol,
          translated, request_model, upstream_model, stream, status_code, outcome,
          attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens,
          cache_write_tokens, output_tokens, request_units, platform_input_tokens,
          platform_output_tokens, usage_audit_status, cost_cny, error_summary, attempt_trace_json
        ) VALUES (?, ?, ?, ?, 'anthropic', 'openai-chat', 1, 'claude-sonnet-4-6', 'internal-private-upstream-model-v9',
          1, 200, 'success', 1, 1, 180, 950, 1200, 600, 0, 300, 1, 1200, 300, 'verified_ok', 0.002, '', '[]')`,
      )
      .run('req_ok_offpeak', offPeakMs, key.id, ch.id);

    const session = env.identity.createSession({ userId: user.id });
    const res = await env.app.request('http://127.0.0.1/api/me/logs?limit=10', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: Array<Record<string, unknown>>;
    };

    const errItem = body.items.find((i) => i.id === 'req_err_quota_secret');
    expect(errItem).toBeDefined();
    // errorGuide accurately matched from pre-redaction rawError
    expect((errItem?.errorGuide as { code?: string } | null)?.code).toBe(
      'err_upstream_quota_depleted',
    );
    // errorSummary strictly desensitized — zero leak of URL, upstream key, or upstream model
    const summaryText = String(errItem?.errorSummary ?? '');
    expect(summaryText).not.toContain('secret-relay.internal');
    expect(summaryText).not.toContain('sk-upstream-super-secret-999');
    expect(summaryText).not.toContain('insufficient_quota');
    expect(errItem).not.toHaveProperty('upstreamModel');
    expect(errItem).not.toHaveProperty('channelId');

    const okItem = body.items.find((i) => i.id === 'req_ok_offpeak');
    expect(okItem).toBeDefined();
    // Safe billing fields populated without leaking upstreamModel
    expect(okItem?.resolvedModel).toBe('deepseek-v4.1-flash');
    expect(okItem?.resolvedModel).not.toBe('internal-private-upstream-model-v9');
    expect(okItem?.offPeakApplied).toBe(true);
    expect(okItem?.priceMultiplier).toBe(1.25);
    expect(okItem).not.toHaveProperty('upstreamModel');
    expect(okItem).not.toHaveProperty('channelId');
  });

  it('5. [P1-6 #4] aligns StatusPage announcement warning level and renders safe external linkUrl/linkLabel', () => {
    const normalized = normalizePublicStatusResponse({
      generatedAt: 1730000900000,
      cacheTtlSec: 20,
      overallStatus: 'operational',
      summary: {
        availability24hPct: 99.9,
        sampleCount24h: 100,
        publicModelCount: 1,
        healthyModelCount: 1,
      },
      models: [],
      announcements: [
        {
          id: 'ann_warn_backend',
          level: 'warning',
          title: '计划维护通知',
          body: '今晚 03:00 进行 5 分钟线路割接。',
          linkUrl: 'https://status.example.com/maintenance-1',
          linkLabel: '查看维护详情',
          updatedAt: 1730000880000,
        },
        {
          id: 'ann_warn_legacy',
          level: 'warn',
          title: '兼容告警',
          body: '旧级别 warn 自动归一为 warning。',
          linkUrl: 'javascript:alert(1)',
          linkLabel: '恶意链接',
          updatedAt: 1730000890000,
        },
      ],
    });

    expect(normalized.announcements[0]?.level).toBe('warning');
    expect(normalized.announcements[0]?.linkUrl).toBe(
      'https://status.example.com/maintenance-1',
    );
    expect(normalized.announcements[0]?.linkLabel).toBe('查看维护详情');

    expect(normalized.announcements[1]?.level).toBe('warning');
    expect(normalized.announcements[1]?.linkUrl).toBeUndefined();

    const html = renderToStaticMarkup(
      React.createElement(StatusPage, {
        initialStatus: normalized as PublicStatusResponse,
      }),
    );
    expect(html).toContain('p1-status-announcement warn warning');
    expect(html).toContain('href="https://status.example.com/maintenance-1"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('查看维护详情');
    expect(html).not.toContain('javascript:alert(1)');
  });

  it('6. [P2-4 + P0-3] keeps docs/corpus synced with native PS1 support, FLASH_KEY prefix, quick-copy URLs & Unicode quote escaping', () => {
    const rootDir = process.cwd();
    const corpusText = fs.readFileSync(
      path.join(rootDir, 'shared', 'ux-corpus.json'),
      'utf8',
    );
    const userGuideText = fs.readFileSync(
      path.join(rootDir, 'docs', 'guides', '用户上手指南.md'),
      'utf8',
    );
    const propagationGuideText = fs.readFileSync(
      path.join(rootDir, 'docs', 'guides', '口碑传播指南-3篇合集.md'),
      'utf8',
    );

    expect(corpusText).not.toContain('尚无原生');
    expect(corpusText).not.toContain('尚未提供原生');
    expect(corpusText).toContain('?os=win');
    expect(corpusText).toContain('err_scope_not_allowed');

    expect(userGuideText).not.toContain('尚无原生');
    expect(userGuideText).not.toContain('尚未提供原生');
    expect(userGuideText).toContain('?os=win');
    expect(userGuideText).toContain('$env:FLASH_KEY=');

    expect(propagationGuideText).toContain("$env:FLASH_KEY='fs-sk-你的密钥'; ");

    // OnboardingGuide quick-copy Base URL: no /v1 for gemini-cli, goose, claude-code, cherry-studio
    const origin = 'https://gateway.example.com';
    expect(resolveQuickCopyBaseUrl('gemini-cli', origin)).toBe(origin);
    expect(resolveQuickCopyBaseUrl('goose', origin)).toBe(origin);
    expect(resolveQuickCopyBaseUrl('claude-code', origin)).toBe(origin);
    expect(resolveQuickCopyBaseUrl('cherry-studio', origin)).toBe(origin);
    expect(resolveQuickCopyBaseUrl('codex', origin)).toBe(`${origin}/v1`);
    expect(resolveQuickCopyBaseUrl('opencode', origin)).toBe(`${origin}/v1`);
    expect(resolveQuickCopyBaseUrl('aider', origin)).toBe(`${origin}/v1`);

    // PowerShell single-quote escaping handles ASCII + Unicode curly quotes & strips control chars
    expect(psSingleQuote("foo'bar")).toBe("'foo''bar'");
    expect(psSingleQuote('a\u2018b\u2019c\u201ad\u201be')).toBe(
      "'a\u2018\u2018b\u2019\u2019c\u201a\u201ad\u201b\u201be'",
    );
    expect(psSingleQuote('fs-sk-abc\r\n\x00\x1f\x7fdef')).toBe(
      "'fs-sk-abcdef'",
    );
  });
});
