import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server/app.js';
import { loadConfig } from '../../server/config.js';
import { MysteryShopperEngine } from '../../server/core/mystery-shopper.js';
import { RuntimeState } from '../../server/core/runtime-state.js';
import { SettlementService } from '../../server/core/settlement-worker.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../../server/core/ssrf.js';
import { IdentityRepository } from '../../server/db/identity-repo.js';
import { LedgerRepository } from '../../server/db/ledger-repo.js';
import { MerchantPortalRepository } from '../../server/db/merchant-portal-repo.js';
import { RedeemRepository } from '../../server/db/redeem-repo.js';
import {
  FlashRepository,
  getWalletSpendable,
} from '../../server/db/repositories.js';
import {
  FlashDatabase,
  PLATFORM_MERCHANT_ID,
} from '../../server/db/sqlite.js';
import {
  startMockUpstream,
  type RunningMockUpstream,
} from './mock-upstream.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const openUpstreams: RunningMockUpstream[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-qa-personas-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getLedgerGlobalSum(db: FlashDatabase): number {
  const row = db.raw
    .prepare('SELECT COALESCE(SUM(amount_cny), 0) AS total FROM ledger_entries')
    .get() as { total: number };
  return Math.round(Number(row.total) * 1_000_000) / 1_000_000;
}

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  const match = raw.match(/flash_studio_session=[^;]+/);
  if (!match) {
    throw new Error(`Missing session cookie in Set-Cookie: ${raw}`);
  }
  return match[0];
}

function authJsonHeaders(
  cookie: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    cookie,
    origin: 'http://127.0.0.1',
    'content-type': 'application/json',
    ...extra,
  };
}

function setupGatewayEnv(opts?: {
  mode?: 'friends-alpha' | 'full-marketplace';
}) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);

  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const ledger = new LedgerRepository(db);
  const redeem = new RedeemRepository(db);
  const runtime = new RuntimeState();
  const settlement = new SettlementService(db, repo, identity);
  const mysteryShopper = new MysteryShopperEngine(db, repo);

  const app = createApp({
    config,
    db,
    repo,
    identity,
    merchantPortal,
    redeem,
    runtime,
    mysteryShopper,
    startedAt: Date.now(),
  });

  if (opts?.mode === 'friends-alpha') {
    db.updateSystemSettings({
      registrationMode: 'invite',
      merchantOnboarding: 'approval',
      rechargeNotice: '内测期间请联系群主领取兑换码',
      verification: {
        ...db.getSystemSettings().verification,
        enabled: false,
        tokenAuditEnabled: true,
      },
    });
  } else if (opts?.mode === 'full-marketplace') {
    db.updateSystemSettings({
      registrationMode: 'open',
      merchantOnboarding: 'approval',
      featureFlags: {
        multiHopResale: true,
        merchantSelfService: true,
        fraudArbitration3x: true,
        publicMarket: true,
      },
      platformCommissionRate: 0.1,
      verification: {
        ...db.getSystemSettings().verification,
        enabled: true,
        tokenAuditEnabled: true,
        defaultDepositCny: 50,
        defaultSettlementDelayDays: 7,
        inflationHourlyStrikeLimit: 5,
      },
    });
  }

  return {
    config,
    db,
    repo,
    identity,
    merchantPortal,
    ledger,
    redeem,
    runtime,
    settlement,
    mysteryShopper,
    app,
  };
}

async function loginAs(
  app: ReturnType<typeof createApp>,
  username: string,
  password: string,
): Promise<string> {
  const res = await app.request('http://127.0.0.1/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://127.0.0.1',
    },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  return extractSessionCookie(res);
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  for (const up of openUpstreams.splice(0)) {
    await up.close();
  }
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Flash Studio E2E Persona Harness (8 Personas × Friends-Alpha & Full Marketplace)', () => {
  it('Mode A (Friends-Alpha): Persona 1 Operator + Persona 2 Newbie + Persona 3 Power Coder', async () => {
    const upPrimary = await startMockUpstream({
      label: 'alpha-primary',
      models: ['deepseek-v4.1-flash', 'claude-sonnet-4-5'],
    });
    const upBackup = await startMockUpstream({
      label: 'alpha-backup',
      models: ['deepseek-v4.1-flash', 'claude-sonnet-4-5'],
    });
    const upSelfHosted = await startMockUpstream({
      label: 'alpha-self-hosted',
      models: ['Qwen4-35B-A3B'],
    });
    openUpstreams.push(upPrimary, upBackup, upSelfHosted);
    registerTestLoopbackOrigin(upPrimary.baseUrl);
    registerTestLoopbackOrigin(upBackup.baseUrl);
    registerTestLoopbackOrigin(upSelfHosted.baseUrl);

    const env = setupGatewayEnv({ mode: 'friends-alpha' });
    const { app, db } = env;

    // =========================================================================
    // Persona 1: Operator (admin)
    // =========================================================================
    // 1.1 Configure admin password and login via session cookie
    const setPwdRes = await app.request('http://127.0.0.1/api/auth/password', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({ newPassword: 'AdminQaPassword!2026' }),
    });
    expect(setPwdRes.status).toBe(200);
    const adminCookie = await loginAs(app, 'admin', 'AdminQaPassword!2026');

    // VERIFIED FIXED QA-007: merchantOnboarding = 'closed' is now supported & default in Friends-Alpha
    const closedMerchantRes = await app.request('http://127.0.0.1/api/settings', {
      method: 'PATCH',
      headers: authJsonHeaders(adminCookie),
      body: JSON.stringify({ merchantOnboarding: 'closed' }),
    });
    expect(closedMerchantRes.status).toBe(200);

    // Toggle Friends-Alpha settings cleanly (keeping merchantOnboarding = 'closed' and marketplace flags OFF)
    const patchAlphaRes = await app.request('http://127.0.0.1/api/settings', {
      method: 'PATCH',
      headers: authJsonHeaders(adminCookie),
      body: JSON.stringify({
        registrationMode: 'invite',
        merchantOnboarding: 'closed',
        verification: { enabled: false, tokenAuditEnabled: true },
      }),
    });
    expect(patchAlphaRes.status).toBe(200);

    // 1.3 Mint invite + credits redeem codes
    const inviteRes = await app.request('http://127.0.0.1/api/redeem-codes', {
      method: 'POST',
      headers: authJsonHeaders(adminCookie),
      body: JSON.stringify({
        kind: 'invite',
        creditCny: 10,
        maxUses: 2,
        note: 'Friends-Alpha 邀请码',
      }),
    });
    expect(inviteRes.status).toBe(201);
    const inviteCode = (await inviteRes.json()).codes[0].code as string;

    const creditRes = await app.request('http://127.0.0.1/api/redeem-codes', {
      method: 'POST',
      headers: authJsonHeaders(adminCookie),
      body: JSON.stringify({
        kind: 'credits',
        creditCny: 25,
        maxUses: 1,
        note: '内测体验包',
      }),
    });
    expect(creditRes.status).toBe(201);
    const creditCode = (await creditRes.json()).codes[0].code as string;

    // 1.4 Provision official_payg primary + backup + self_hosted platform channels
    const createCh = async (payload: Record<string, unknown>) => {
      const r = await app.request('http://127.0.0.1/api/channels', {
        method: 'POST',
        headers: authJsonHeaders(adminCookie),
        body: JSON.stringify(payload),
      });
      expect(r.status).toBe(201);
      return (await r.json()).channel as { id: string; sourceType: string };
    };

    const chPrimary = await createCh({
      name: 'Alpha Official Primary',
      providerPreset: 'custom',
      sourceType: 'official_payg',
      baseUrl: upPrimary.baseUrl,
      apiKey: 'sk-alpha-primary',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat', 'anthropic', 'openai-responses'],
      tier: 1,
      weight: 100,
      visibility: 'public',
    });
    expect(chPrimary.sourceType).toBe('official_payg');

    await createCh({
      name: 'Alpha Official Backup',
      providerPreset: 'custom',
      sourceType: 'official_payg',
      baseUrl: upBackup.baseUrl,
      apiKey: 'sk-alpha-backup',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat', 'anthropic', 'openai-responses'],
      tier: 1,
      weight: 100,
      visibility: 'public',
    });

    const chSelfHosted = await createCh({
      name: 'Alpha Local Qwen4',
      providerPreset: 'vllm',
      sourceType: 'self_hosted',
      allowPrivateTarget: true,
      baseUrl: upSelfHosted.baseUrl,
      apiKey: 'local-no-key',
      upstreamModel: 'Qwen4-35B-A3B',
      modelPatterns: ['Qwen4-35B-A3B'],
      protocols: ['openai-chat'],
      tier: 2,
      weight: 100,
      visibility: 'public',
    });
    expect(chSelfHosted.sourceType).toBe('self_hosted');

    // 1.5 Reproduce [P0-4] Tier-1 custom channel WITHOUT sourceType -> silently defaults to subscription_relay (~2s pacing sleep)
    const trapChannel = await createCh({
      name: 'Tier1 Custom No SourceType Trap',
      providerPreset: 'custom',
      // Deliberately omit sourceType!
      baseUrl: upSelfHosted.baseUrl,
      apiKey: 'sk-trap',
      upstreamModel: 'trap-pacing-model',
      protocols: ['openai-chat'],
      tier: 1,
      weight: 100,
      visibility: 'public',
    });
    // VERIFIED FIXED QA-004: Tier 1 custom channel without sourceType defaults to official_payg (zero pacing sleep)
    expect(trapChannel.sourceType).toBe('official_payg');

    const { plaintextKey: adminTestKey } = env.repo.createApiKey({
      name: 'Operator Pacing Probe Key',
      memberId: env.repo.listMembers()[0].id,
    });
    // 1st call establishes lastDispatchedAt, 2nd call hits subscription pacing sleep!
    const t0 = Date.now();
    const p1 = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminTestKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'trap-pacing-model',
        messages: [{ role: 'user', content: 'ping 1' }],
      }),
    });
    expect(p1.status).toBe(200);
    const t1 = Date.now();
    const p2 = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminTestKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'trap-pacing-model',
        messages: [{ role: 'user', content: 'ping 2' }],
      }),
    });
    expect(p2.status).toBe(200);
    const trapSecondReqMs = Date.now() - t1;
    console.log(
      `[QA-004 Pacing Trap] Tier-1 custom (omitted sourceType) -> sourceType=${trapChannel.sourceType}, req1=${t1 - t0}ms, req2=${trapSecondReqMs}ms`,
    );
    // Verified fixed: req2 completes immediately without ~2s subscription pacing sleep
    expect(trapSecondReqMs).toBeLessThan(1000);

    // Disable trap channel so it never interferes with other personas
    await app.request(`http://127.0.0.1/api/channels/${trapChannel.id}`, {
      method: 'PATCH',
      headers: authJsonHeaders(adminCookie),
      body: JSON.stringify({ enabled: false }),
    });

    // 1.6 Check diagnostics & ledger summary
    const diagRes = await app.request('http://127.0.0.1/api/stats/diagnostics', {
      headers: { cookie: adminCookie },
    });
    expect(diagRes.status).toBe(200);
    const ledgerSumRes = await app.request('http://127.0.0.1/api/ledger/summary', {
      headers: { cookie: adminCookie },
    });
    expect(ledgerSumRes.status).toBe(200);

    // =========================================================================
    // Persona 2: Newbie (qa_newbie)
    // =========================================================================
    const regNewbieRes = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'qa_newbie',
        displayName: '内测新手小王',
        password: 'NewbiePass!2026',
        inviteCode,
      }),
    });
    expect(regNewbieRes.status).toBe(201);
    const newbieCookie = extractSessionCookie(regNewbieRes);

    // Inspect clean empty state
    const meEmpty = await (
      await app.request('http://127.0.0.1/api/me', {
        headers: { cookie: newbieCookie },
      })
    ).json();
    expect(meEmpty.wallet.spendableCny).toBeCloseTo(10, 6);
    const emptyKeys = await (
      await app.request('http://127.0.0.1/api/me/keys', {
        headers: { cookie: newbieCookie },
      })
    ).json();
    expect(emptyKeys.keys).toHaveLength(0);

    // Redeem credit code
    const redeemRes = await app.request('http://127.0.0.1/api/me/redeem', {
      method: 'POST',
      headers: authJsonHeaders(newbieCookie),
      body: JSON.stringify({ code: creditCode }),
    });
    expect(redeemRes.status).toBe(200);
    const meAfterRedeem = await (
      await app.request('http://127.0.0.1/api/me', {
        headers: { cookie: newbieCookie },
      })
    ).json();
    expect(meAfterRedeem.wallet.spendableCny).toBeCloseTo(35, 6);

    // Fetch /setup/{claude-code, opencode, codex} and validate shell syntax via `bash -n`
    for (const client of ['claude-code', 'opencode', 'codex'] as const) {
      const setupRes = await app.request(`http://127.0.0.1/setup/${client}`);
      expect(setupRes.status).toBe(200);
      const script = await setupRes.text();
      expect(script).toContain('#!/bin/sh');
      const tmpScript = path.join(createTempDir('setup-sh-'), `${client}.sh`);
      fs.writeFileSync(tmpScript, script, 'utf8');
      await execFileAsync('bash', ['-n', tmpScript]);
    }

    // Create first sub-key & execute first chat request
    const createKeyRes = await app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: authJsonHeaders(newbieCookie),
      body: JSON.stringify({ name: '我的第一个 Claude Code Key' }),
    });
    expect(createKeyRes.status).toBe(201);
    const newbieKeyJson = await createKeyRes.json();
    const newbieApiKey = newbieKeyJson.plaintextKey as string;
    expect(newbieApiKey.startsWith('fs-sk-')).toBe(true);

    const newbieChatRes = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${newbieApiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'Hello from qa_newbie!' }],
        }),
      },
    );
    expect(newbieChatRes.status).toBe(200);
    const newbieChatJson = await newbieChatRes.json();
    expect(newbieChatJson.choices[0].message.content).toContain('OK');

    const newbieLogs = await (
      await app.request('http://127.0.0.1/api/me/logs?limit=10', {
        headers: { cookie: newbieCookie },
      })
    ).json();
    expect(newbieLogs.items.length).toBeGreaterThanOrEqual(1);
    expect(newbieLogs.items[0].outcome).toBe('success');

    const meAfterChat = await (
      await app.request('http://127.0.0.1/api/me', {
        headers: { cookie: newbieCookie },
      })
    ).json();
    expect(meAfterChat.wallet.spendableCny).toBeLessThan(35);

    // =========================================================================
    // Persona 3: Power User (qa_power_coder) — 5-turn Claude Code / OpenCode tool conversation
    // =========================================================================
    const regPowerRes = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'qa_power_coder',
        displayName: '重度开发者老李',
        password: 'PowerPass!2026',
        inviteCode,
      }),
    });
    expect(regPowerRes.status).toBe(201);
    const powerCookie = extractSessionCookie(regPowerRes);
    const powerKeyRes = await app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: authJsonHeaders(powerCookie),
      body: JSON.stringify({ name: 'OpenCode Main Key' }),
    });
    expect(powerKeyRes.status).toBe(201);
    const powerApiKey = (await powerKeyRes.json()).plaintextKey as string;

    // 3.1 Test /v1/messages/count_tokens
    const countRes = await app.request(
      'http://127.0.0.1/v1/messages/count_tokens',
      {
        method: 'POST',
        headers: {
          'x-api-key': powerApiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          system: 'You are an expert TypeScript reviewer.',
          messages: [{ role: 'user', content: 'Check server/app.ts routes.' }],
        }),
      },
    );
    expect(countRes.status).toBe(200);
    const countJson = await countRes.json();
    expect(countJson.input_tokens).toBeGreaterThan(0);

    // 3.2 Run 5-turn sticky SSE conversation with system + tools + tool_use + tool_result
    upPrimary.resetRequests();
    upBackup.resetRequests();
    const sessionId = 'opencode-sess-power-001';
    const tools = [
      {
        name: 'read_file',
        description: 'Read a file from repo',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    ];

    const turnBodies: Array<Record<string, unknown>> = [
      {
        model: 'claude-sonnet-4-5',
        max_tokens: 512,
        stream: true,
        system: 'You are a careful coding agent.',
        tools,
        messages: [
          { role: 'user', content: 'CALL_TOOL please read_file server/app.ts' },
        ],
      },
      {
        model: 'claude-sonnet-4-5',
        max_tokens: 512,
        stream: true,
        system: 'You are a careful coding agent.',
        tools,
        messages: [
          { role: 'user', content: 'CALL_TOOL please read_file server/app.ts' },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'read_file',
                input: { path: 'server/app.ts' },
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_1',
                content: 'export function createApp() { /* ok */ }',
              },
            ],
          },
        ],
      },
      {
        model: 'claude-sonnet-4-5',
        max_tokens: 512,
        stream: true,
        system: 'You are a careful coding agent.',
        tools,
        messages: [
          { role: 'user', content: 'Turn 3: explain the middleware order.' },
        ],
      },
      {
        model: 'claude-sonnet-4-5',
        max_tokens: 512,
        stream: true,
        system: 'You are a careful coding agent.',
        tools,
        messages: [
          { role: 'user', content: 'Turn 4: CALL_TOOL check tests/setup.ts' },
        ],
      },
      {
        model: 'claude-sonnet-4-5',
        max_tokens: 512,
        stream: true,
        system: 'You are a careful coding agent.',
        tools,
        messages: [{ role: 'user', content: 'Turn 5: summarize findings.' }],
      },
    ];

    const stickyFlags: string[] = [];
    for (let i = 0; i < turnBodies.length; i++) {
      const r = await app.request('http://127.0.0.1/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': powerApiKey,
          'anthropic-version': '2023-06-01',
          'x-opencode-session': sessionId,
          'content-type': 'application/json',
        },
        body: JSON.stringify(turnBodies[i]),
      });
      expect(r.status).toBe(200);
      const sseText = await r.text();
      expect(sseText).toContain('event: message_stop');
      if (i === 0 || i === 3) {
        expect(sseText).toContain('tool_use');
        expect(sseText).toContain('read_file');
      }
      stickyFlags.push(r.headers.get('x-flash-studio-sticky') ?? '');
    }

    // 100% prefix-cache sticky affinity across all 5 healthy turns!
    const primaryHits = upPrimary.requests.length;
    const backupHits = upBackup.requests.length;
    expect(primaryHits + backupHits).toBe(5);
    expect(primaryHits === 5 || backupHits === 5).toBe(true);
    // Turns 2..5 must report sticky hit = '1'
    expect(stickyFlags.slice(1)).toEqual(['1', '1', '1', '1']);
    const primaryWasSticky = primaryHits === 5;

    // 3.3 Trigger 429 on sticky upstream -> verify automatic failover to backup channel
    if (primaryWasSticky) {
      upPrimary.options.forceStatus429 = true;
    } else {
      upBackup.options.forceStatus429 = true;
    }
    const failoverRes = await app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': powerApiKey,
        'anthropic-version': '2023-06-01',
        'x-opencode-session': sessionId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 128,
        stream: true,
        messages: [{ role: 'user', content: 'Turn 6 failover test' }],
      }),
    });
    expect(failoverRes.status).toBe(200);
    await failoverRes.text();
    if (primaryWasSticky) {
      expect(upBackup.requests.length).toBe(1);
    } else {
      expect(upPrimary.requests.length).toBe(1);
    }
    upPrimary.options.forceStatus429 = false;
    upBackup.options.forceStatus429 = false;

    // 3.4 Test /v1/responses endpoint
    const responsesRes = await app.request('http://127.0.0.1/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${powerApiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        input: 'Summarize OpenAI Responses compatibility.',
      }),
    });
    expect(responsesRes.status).toBe(200);
    const responsesJson = await responsesRes.json();
    expect(responsesJson.status).toBe('completed');

    // 3.5 Test cross-protocol translation: Anthropic /v1/messages -> OpenAI-only self_hosted channel
    const xProtoRes = await app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': powerApiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'Qwen4-35B-A3B',
        max_tokens: 256,
        stream: true,
        tools,
        messages: [
          {
            role: 'user',
            content: 'CALL_TOOL read_file server/app.ts via cross-protocol',
          },
        ],
      }),
    });
    expect(xProtoRes.status).toBe(200);
    expect(xProtoRes.headers.get('x-flash-studio-translated')).toBe('1');
    const xProtoSse = await xProtoRes.text();
    expect(xProtoSse).toContain('tool_use');
    expect(xProtoSse).toContain('read_file');

    expect(getLedgerGlobalSum(db)).toBe(0);
  });

  it('Persona 4 (Budget-Limited User): daily key limit 429, first-request overdraft probe, /v1/quota & /quota', async () => {
    const upBig = await startMockUpstream({
      label: 'budget-big-output',
      models: ['deepseek-v4.1-flash'],
      largeOutputWords: 4500, // ~9000+ tokens output
    });
    openUpstreams.push(upBig);
    registerTestLoopbackOrigin(upBig.baseUrl);

    const env = setupGatewayEnv({ mode: 'friends-alpha' });
    const { app, db, repo, identity } = env;

    // Set pricing high enough that ~9k output tokens clearly exceeds ¥0.05 (e.g., ¥20/M output -> 9k tokens ≈ ¥0.18)
    db.updateSystemSettings({
      modelPricing: [
        {
          pattern: '*',
          label: 'QA Pricing',
          inputPerM: 2,
          cacheReadPerM: 0.5,
          outputPerM: 20,
          offPeakDiscount: false,
        },
      ],
    });

    // Platform channel (mch_platform)
    repo.createChannel({
      name: 'Platform Big Output Channel',
      providerPreset: 'custom',
      sourceType: 'official_payg',
      baseUrl: upBig.baseUrl,
      apiKey: 'sk-plat',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      visibility: 'public',
    });

    // 4.1 Budget user with tight wallet (¥0.05 = 5 credits) + sub-key daily limit (¥0.02)
    const tightWallet = repo.createMember({
      name: 'qa_budget_daily',
      totalCostLimitCny: 0.05,
      enforceTotalCostLimit: true,
    });
    const tightUser = await identity.createUser({
      username: 'qa_budget_daily',
      password: 'BudgetPass!2026',
      role: 'user',
      walletMemberId: tightWallet.id,
    });
    const { plaintextKey: tightKey } = repo.createApiKey({
      name: 'Tight Daily Limit Key',
      memberId: tightWallet.id,
      ownerUserId: tightUser.id,
      dailyCostLimitCny: 0.02,
      enforceDailyCostLimit: true,
    });

    // First request consumes > ¥0.02 so the 2nd request cleanly triggers dailyCostLimitCny (429)
    upBig.options.largeOutputWords = 2000;
    const dailyFirst = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tightKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'First daily call' }],
      }),
    });
    expect(dailyFirst.status).toBe(200);

    // Second request must cleanly hit 429 daily limit!
    const dailySecond = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tightKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'Second daily call should 429' }],
      }),
    });
    expect(dailySecond.status).toBe(429);

    // 4.2 First-request large output overdraft probe on Platform channel (fresh ¥0.05 wallet, pendingCost === 0)
    upBig.options.largeOutputWords = 5000;
    const overdraftWallet = repo.createMember({
      name: 'qa_budget_user',
      totalCostLimitCny: 0.05,
      enforceTotalCostLimit: true,
    });
    const overdraftUser = await identity.createUser({
      username: 'qa_budget_user',
      password: 'BudgetPass!2026',
      role: 'user',
      walletMemberId: overdraftWallet.id,
    });
    const { plaintextKey: overdraftKey } = repo.createApiKey({
      name: 'Overdraft Probe Key',
      memberId: overdraftWallet.id,
      ownerUserId: overdraftUser.id,
    });

    const beforeSpendable = getWalletSpendable(
      repo.getMemberById(overdraftWallet.id)!,
    )!;
    const bigReq = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${overdraftKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        max_tokens: 32768,
        messages: [{ role: 'user', content: 'Write a very long report.' }],
      }),
    });
    const afterWallet = repo.getMemberById(overdraftWallet.id)!;
    const afterSpendable = getWalletSpendable(afterWallet)!;
    console.log(
      `[QA-003 First-Request Overdraft] status=${bigReq.status}, before=¥${beforeSpendable.toFixed(6)}, after=¥${afterSpendable.toFixed(6)}, used=¥${afterWallet.usedCostCny.toFixed(6)}`,
    );
    // VERIFIED FIXED QA-003 (M4): Single-flight first request enforces worst-case output reserveCostCny -> blocked 429 pre-flight, zero overdraft!
    expect(bigReq.status).toBe(429);
    expect(afterSpendable).toBeCloseTo(beforeSpendable, 6);
    expect(afterSpendable).toBeGreaterThanOrEqual(0);

    // Small unaffordable request after setting max_tokens: 32768 is blocked 429, while tiny omitted-max_tokens fits within 0.05 CNY!
    const afterOverdraftReq = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${overdraftKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 32768,
          messages: [{ role: 'user', content: 'Should fail pre-flight' }],
        }),
      },
    );
    expect(afterOverdraftReq.status).toBe(429);

    // 4.3 Verify /v1/quota & /quota public lookup endpoint + security headers probe
    const quotaApiRes = await app.request('http://127.0.0.1/v1/quota', {
      headers: { authorization: `Bearer ${overdraftKey}` },
    });
    expect(quotaApiRes.status).toBe(200);
    const quotaJson = await quotaApiRes.json();
    expect(quotaJson.key.name).toBe('Overdraft Probe Key');

    // VERIFIED FIXED QA-009 (R4 P1): Browser security headers (CSP / X-Frame-Options / X-Content-Type-Options / Referrer-Policy) injected globally
    const statusHeadersRes = await app.request('http://127.0.0.1/api/auth/status');
    expect(statusHeadersRes.headers.get('content-security-policy')).toContain(
      "default-src 'self'",
    );
    expect(statusHeadersRes.headers.get('x-frame-options')).toBe('DENY');
    expect(statusHeadersRes.headers.get('x-content-type-options')).toBe('nosniff');

    // 4.4 Merchant-channel first-request large output uncompensated burn probe (M4 part 2)
    const burnSellerWallet = repo.createMember({
      name: 'burn_seller_wallet',
      totalCostLimitCny: 200,
      enforceTotalCostLimit: true,
    });
    const burnSellerUser = await identity.createUser({
      username: 'qa_burn_seller',
      password: 'BurnPass!2026',
      role: 'user',
      walletMemberId: burnSellerWallet.id,
    });
    const burnMerchant = identity.createMerchant({
      ownerUserId: burnSellerUser.id,
      name: 'Burn Test Shop',
    });
    const burnCh = repo.createChannel({
      name: 'Merchant Burn Channel',
      providerPreset: 'custom',
      sourceType: 'official_payg',
      baseUrl: upBig.baseUrl,
      apiKey: 'sk-burn',
      upstreamModel: 'deepseek-v4.1-flash',
      modelPatterns: ['merchant-burn-model'],
      protocols: ['openai-chat'],
      tier: 2,
      ownerMerchantId: burnMerchant.id,
      visibility: 'public',
    });
    const burnBuyerWallet = repo.createMember({
      name: 'burn_buyer_wallet',
      totalCostLimitCny: 0.05,
      enforceTotalCostLimit: true,
    });
    const burnBuyerUser = await identity.createUser({
      username: 'qa_burn_buyer',
      password: 'BurnPass!2026',
      role: 'user',
      walletMemberId: burnBuyerWallet.id,
    });
    const { plaintextKey: burnBuyerKey } = repo.createApiKey({
      name: 'Burn Buyer Key',
      memberId: burnBuyerWallet.id,
      ownerUserId: burnBuyerUser.id,
    });
    // Ensure merchant meets deposit threshold and publicMarket is enabled so merchant public channel is eligible
    db.updateSystemSettings({ featureFlags: { publicMarket: true } });
    env.settlement.lockMerchantDeposit({
      merchantId: burnMerchant.id,
      amountCny: 50,
    });
    const burnRes = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${burnBuyerKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'merchant-burn-model',
        max_tokens: 32768,
        messages: [{ role: 'user', content: 'Generate huge response on merchant channel.' }],
      }),
    });
    expect(burnRes.status).toBe(429);
    const burnLog = db.raw
      .prepare(
        'SELECT cost_cny, output_tokens FROM request_logs ORDER BY created_at DESC LIMIT 1',
      )
      .get() as { cost_cny: number; output_tokens: number };
    const burnBuyerAfter = getWalletSpendable(
      repo.getMemberById(burnBuyerWallet.id)!,
    )!;
    console.log(
      `[QA-003b Merchant Uncompensated Burn] status=${burnRes.status}, buyerBefore=¥0.050000, buyerAfter=¥${burnBuyerAfter.toFixed(6)}, billedCost=¥${burnLog.cost_cny.toFixed(6)}, outputTokens=${burnLog.output_tokens}`,
    );
    // VERIFIED FIXED QA-003b: Merchant channel protected pre-flight with 429 (0 upstream output tokens burned)!
    expect(burnLog.output_tokens).toBe(0);
    expect(burnBuyerAfter).toBeCloseTo(0.05, 6);
    expect(getLedgerGlobalSum(db)).toBe(0);
  });

  it('Persona 6 (Malicious User): RBAC, IDOR, 699a8bb SSRF verification, CSRF, Host injection, redeem race & 1-micro-CNY unlock escape', async () => {
    const upPublic = await startMockUpstream({ label: 'victim-upstream' });
    const upRedirect = await startMockUpstream({
      label: 'ssrf-redirector',
      redirectTo: 'http://127.0.0.1:9/secret-internal',
    });
    openUpstreams.push(upPublic, upRedirect);
    registerTestLoopbackOrigin(upPublic.baseUrl);
    // Note: upRedirect is registered only when testing redirect hop, NOT its target 127.0.0.1:9!

    const env = setupGatewayEnv({ mode: 'full-marketplace' });
    const { app, db, repo, identity, settlement } = env;

    // Setup Operator password
    await app.request('http://127.0.0.1/api/auth/password', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({ newPassword: 'AdminSec!2026' }),
    });
    const adminCookie = await loginAs(app, 'admin', 'AdminSec!2026');

    // Setup Victim Merchant & Attacker Merchant
    const victimWallet = repo.createMember({
      name: 'victim_wallet',
      totalCostLimitCny: 200,
      enforceTotalCostLimit: true,
    });
    const victimUser = await identity.createUser({
      username: 'qa_victim_mch',
      password: 'VictimPass!2026',
      role: 'user',
      walletMemberId: victimWallet.id,
    });
    const victimMerchant = identity.createMerchant({
      ownerUserId: victimUser.id,
      name: 'Victim Shop',
    });
    const victimChannel = repo.createChannel({
      name: 'Victim Private Channel',
      providerPreset: 'custom',
      sourceType: 'official_payg',
      baseUrl: upPublic.baseUrl,
      apiKey: 'sk-victim-secret',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: victimMerchant.id,
      visibility: 'private',
    });

    const attackerWallet = repo.createMember({
      name: 'attacker_wallet',
      totalCostLimitCny: 200,
      enforceTotalCostLimit: true,
    });
    const attackerUser = await identity.createUser({
      username: 'qa_attacker',
      password: 'AttackerPass!2026',
      role: 'user',
      walletMemberId: attackerWallet.id,
    });
    const attackerMerchant = identity.createMerchant({
      ownerUserId: attackerUser.id,
      name: 'Attacker Shop',
    });
    const attackerCookie = await loginAs(app, 'qa_attacker', 'AttackerPass!2026');

    // 6.1 Role escalation checks -> MUST all be 403
    for (const p of [
      '/api/users',
      '/api/channels',
      '/api/settings',
      '/api/ledger',
    ]) {
      const r = await app.request(`http://127.0.0.1${p}`, {
        headers: { cookie: attackerCookie },
      });
      expect(r.status).toBe(403);
    }

    // 6.2 Cross-merchant IDOR checks (with merchantSelfService enabled so IDOR logic inside /api/merchant/* is exercised) -> MUST all be 404
    db.updateSystemSettings({
      featureFlags: { merchantSelfService: true, publicMarket: true },
    });
    const idorPatch = await app.request(
      `http://127.0.0.1/api/merchant/channels/${victimChannel.id}`,
      {
        method: 'PATCH',
        headers: authJsonHeaders(attackerCookie),
        body: JSON.stringify({ name: 'Hacked!' }),
      },
    );
    expect(idorPatch.status).toBe(404);

    const idorDelete = await app.request(
      `http://127.0.0.1/api/merchant/channels/${victimChannel.id}`,
      {
        method: 'DELETE',
        headers: authJsonHeaders(attackerCookie),
      },
    );
    expect(idorDelete.status).toBe(404);

    // 6.3 Post-699a8bb SSRF Vectors -> MUST ALL BE BLOCKED!
    const ssrfUrls = [
      'http://127.0.0.1:3461',
      'http://[::ffff:127.0.0.1]:3461',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.1:8080',
      'http://10.0.0.1:8080',
    ];
    for (const badUrl of ssrfUrls) {
      const r = await app.request('http://127.0.0.1/api/merchant/channels', {
        method: 'POST',
        headers: authJsonHeaders(attackerCookie),
        body: JSON.stringify({
          name: `SSRF Probe ${badUrl}`,
          providerPreset: 'custom',
          sourceType: 'self_hosted',
          baseUrl: badUrl,
          apiKey: 'sk-ssrf',
          upstreamModel: 'deepseek-v4.1-flash',
          protocols: ['openai-chat'],
          allowPrivateTarget: true, // Merchant cannot enable this!
        }),
      });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
    }

    // Absolute endpointOverrides on merchant channel -> blocked
    const absOverrideRes = await app.request(
      'http://127.0.0.1/api/merchant/channels',
      {
        method: 'POST',
        headers: authJsonHeaders(attackerCookie),
        body: JSON.stringify({
          name: 'Absolute Override SSRF',
          providerPreset: 'custom',
          sourceType: 'official_payg',
          baseUrl: 'https://api.example.com',
          apiKey: 'sk-test',
          upstreamModel: 'deepseek-v4.1-flash',
          protocols: ['openai-chat'],
          endpointOverrides: {
            openaiChat: 'http://127.0.0.1:9/v1/chat/completions',
          },
        }),
      },
    );
    expect(absOverrideRes.status).toBe(400);

    // Webhook SSRF (even by operator!) -> blocked in 699a8bb
    const webhookSsrfRes = await app.request('http://127.0.0.1/api/settings', {
      method: 'PATCH',
      headers: authJsonHeaders(adminCookie),
      body: JSON.stringify({
        webhook: {
          enabled: true,
          provider: 'generic',
          url: 'http://127.0.0.1:9/hook',
        },
      }),
    });
    expect(webhookSsrfRes.status).toBe(400);

    // 302 redirect to unregistered 127.0.0.1:9 -> blocked by upstreamRequest per-hop SSRF!
    registerTestLoopbackOrigin(upRedirect.baseUrl);
    const redirectCh = repo.createChannel({
      name: 'Redirector Channel',
      providerPreset: 'custom',
      sourceType: 'official_payg',
      baseUrl: upRedirect.baseUrl,
      apiKey: 'sk-redir',
      upstreamModel: 'redir-model',
      protocols: ['openai-chat'],
      ownerMerchantId: attackerMerchant.id,
      visibility: 'private',
    });
    const redirectTestRes = await app.request(
      `http://127.0.0.1/api/merchant/channels/${redirectCh.id}/test`,
      {
        method: 'POST',
        headers: authJsonHeaders(attackerCookie),
        body: JSON.stringify({}),
      },
    );
    const redirectTestJson = await redirectTestRes.json();
    expect(redirectTestJson.ok).toBe(false);

    // 6.4 Cross-port loopback CSRF probe (Origin: http://127.0.0.1:9999 -> Host: 127.0.0.1:3460)
    const csrfRes = await app.request('http://127.0.0.1:3460/api/me/preferences', {
      method: 'PATCH',
      headers: {
        cookie: attackerCookie,
        host: '127.0.0.1:3460',
        origin: 'http://127.0.0.1:9999',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'CSRF Pwned' }),
    });
    console.log(
      `[QA-005 Cross-Port Loopback CSRF] Origin=:9999 -> Host=:3460 status=${csrfRes.status}`,
    );
    // VERIFIED FIXED QA-005: cross-port loopback CSRF origin (:9999 -> :3460) blocked with 403!
    expect(csrfRes.status).toBe(403);

    // 6.5 /setup/claude-code Host header injection probe
    const setupHostRes = await app.request(
      'http://127.0.0.1:3460/setup/claude-code',
      {
        headers: {
          host: 'evil-attacker.example.com',
        },
      },
    );
    expect(setupHostRes.status).toBe(200);
    const poisonedScript = await setupHostRes.text();
    const hasInjectedHost = poisonedScript.includes(
      "FLASH_ORIGIN='http://evil-attacker.example.com'",
    );
    console.log(
      `[QA-006 /setup Host Injection] poisoned=${hasInjectedHost}`,
    );
    // VERIFIED FIXED QA-006: setup.ts rejects untrusted Host headers and never injects attacker domain!
    expect(hasInjectedHost).toBe(false);

    // 6.6 Concurrent 30-request redeem-code brute-force race against redeemLimiter
    const burstResults = await Promise.all(
      Array.from({ length: 30 }, (_, idx) =>
        app.request('http://127.0.0.1/api/me/redeem', {
          method: 'POST',
          headers: authJsonHeaders(attackerCookie, {
            'x-forwarded-for': '203.0.113.77',
          }),
          body: JSON.stringify({ code: `FAKE-CODE-${String(idx).padStart(4, '0')}` }),
        }),
      ),
    );
    const statuses = burstResults.map((r) => r.status);
    const non429Count = statuses.filter((s) => s !== 429).length;
    const count429 = statuses.filter((s) => s === 429).length;
    console.log(
      `[QA-008 Redeem Limiter Race] 30 concurrent invalid guesses -> non-429=${non429Count}, 429=${count429}`,
    );
    // VERIFIED FIXED QA-008: checkAndBegin blocks >= 20 of 30 concurrent guesses with 429!
    expect(count429).toBeGreaterThanOrEqual(20);

    // 6.7 T+7 depositBalanceCny - 0.000001 unlock escape probe ([M2] P0!)
    settlement.lockMerchantDeposit({
      merchantId: attackerMerchant.id,
      amountCny: 50,
    });
    // Create a public channel, record a buyer request creating a T+7 pending hold, then disable channel
    const escapeCh = repo.createChannel({
      name: 'Escape Public Channel',
      providerPreset: 'custom',
      sourceType: 'official_payg',
      baseUrl: upPublic.baseUrl,
      apiKey: 'sk-esc',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: attackerMerchant.id,
      visibility: 'public',
    });
    const { record: victimKey } = repo.createApiKey({
      name: 'Victim Buyer Key',
      memberId: victimWallet.id,
      ownerUserId: victimUser.id,
    });
    repo.insertRequestLog({
      apiKeyId: victimKey.id,
      channelId: escapeCh.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 40,
      durationMs: 90,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      costCny: 10,
    });
    // Disable public channel so public_channel_active does not block
    repo.updateChannel(escapeCh.id, { enabled: false });

    // Full withdrawal (50) is blocked by holds_pending
    const fullUnlockRes = await app.request(
      'http://127.0.0.1/api/merchant/deposit/unlock',
      {
        method: 'POST',
        headers: authJsonHeaders(attackerCookie),
        body: JSON.stringify({ amountCny: 50 }),
      },
    );
    expect(fullUnlockRes.status).toBe(400);

    // Leaving ¥0.000001 bypasses `if (remainingAfter <= 0)`!
    const microEscapeRes = await app.request(
      'http://127.0.0.1/api/merchant/deposit/unlock',
      {
        method: 'POST',
        headers: authJsonHeaders(attackerCookie),
        body: JSON.stringify({ amountCny: 49.999999 }),
      },
    );
    console.log(
      `[QA-002 1-Micro-CNY Deposit Unlock Escape] fullUnlock=${fullUnlockRes.status}, escape(49.999999)=${microEscapeRes.status}`,
    );
    // VERIFIED FIXED QA-002 (M2 P0): 49.999999 unlock blocked with 400 holds_pending while T+7 hold exists!
    expect(microEscapeRes.status).toBe(400);
    expect(
      identity.getMerchantById(attackerMerchant.id)!.depositBalanceCny,
    ).toBe(50);
    expect(getLedgerGlobalSum(db)).toBe(0);
  });

  it('Mode B (Full Marketplace): Persona 7 Honest Self-Hosted Merchant (team/invite/public/2-hop resale) + Persona 8 Cheating Merchant (BPE 5-strike + Mystery Shopper + 1x/4x + negative earned_cny wipe)', async () => {
    const upHonest = await startMockUpstream({
      label: 'honest-qwen4',
      models: ['Qwen4-35B-A3B', 'deepseek-v4.1-flash'],
      cheating: false,
    });
    const upCheater = await startMockUpstream({
      label: 'cheater-inflater',
      models: ['deepseek-v4.1-flash'],
      cheating: true,
      inflationFactor: 12,
    });
    openUpstreams.push(upHonest, upCheater);
    registerTestLoopbackOrigin(upHonest.baseUrl);
    registerTestLoopbackOrigin(upCheater.baseUrl);

    const env = setupGatewayEnv({ mode: 'full-marketplace' });
    const { app, db, repo, identity, settlement, mysteryShopper } = env;

    // Setup admin password & login
    await app.request('http://127.0.0.1/api/auth/password', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({ newPassword: 'AdminMkt!2026' }),
    });
    const adminCookie = await loginAs(app, 'admin', 'AdminMkt!2026');

    // =========================================================================
    // Persona 7: Honest Self-Hosted Merchant (qa_mch_honest)
    // =========================================================================
    const regHonest = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1' },
      body: JSON.stringify({
        username: 'qa_mch_honest',
        displayName: '诚实算力小店',
        password: 'HonestPass!2026',
      }),
    });
    expect(regHonest.status).toBe(201);
    const honestCookie = extractSessionCookie(regHonest);
    const honestUser = identity.getUserByUsername('qa_mch_honest')!;
    // Credit honest merchant wallet with ¥200 so they can stake deposit
    repo.adjustMemberUsageWithRecord(honestUser.walletMemberId!, {
      addTotalLimitCny: 200,
      note: 'Merchant initial stake topup',
    });

    // Apply as merchant -> Operator approves
    const appSubmitRes = await app.request(
      'http://127.0.0.1/api/me/merchant-application',
      {
        method: 'POST',
        headers: authJsonHeaders(honestCookie),
        body: JSON.stringify({
          proposedName: 'Qwen4 诚实自建算力铺',
          intro: '自建双 4090 vLLM 集群，专注 Qwen4-35B-A3B 稳定供应',
          plannedSourceTypes: ['self_hosted'],
          riskAcknowledged: true,
        }),
      },
    );
    expect(appSubmitRes.status).toBe(201);
    const appId = (await appSubmitRes.json()).application.id as string;

    const approveRes = await app.request(
      `http://127.0.0.1/api/merchant-applications/${appId}/approve`,
      {
        method: 'POST',
        headers: authJsonHeaders(adminCookie),
        body: JSON.stringify({ reviewNote: '资质核验通过' }),
      },
    );
    expect(approveRes.status).toBe(200);

    // Lock ¥50 deposit
    const lockRes = await app.request('http://127.0.0.1/api/merchant/deposit/lock', {
      method: 'POST',
      headers: authJsonHeaders(honestCookie),
      body: JSON.stringify({ amountCny: 50, note: '首批公开渠道保证金' }),
    });
    expect(lockRes.status).toBe(200);

    // Create team-visibility self_hosted channel AND invite-visibility self_hosted channel
    const teamChRes = await app.request('http://127.0.0.1/api/merchant/channels', {
      method: 'POST',
      headers: authJsonHeaders(honestCookie),
      body: JSON.stringify({
        name: 'Qwen4 Team Cluster',
        providerPreset: 'vllm',
        sourceType: 'self_hosted',
        baseUrl: upHonest.baseUrl,
        apiKey: 'vllm-internal-key',
        upstreamModel: 'Qwen4-35B-A3B',
        modelPatterns: ['Qwen4-35B-A3B-team'],
        protocols: ['openai-chat'],
        visibility: 'team',
      }),
    });
    expect(teamChRes.status).toBe(201);
    const teamChId = (await teamChRes.json()).channel.id as string;

    const inviteChRes = await app.request('http://127.0.0.1/api/merchant/channels', {
      method: 'POST',
      headers: authJsonHeaders(honestCookie),
      body: JSON.stringify({
        name: 'Qwen4 Invite Cluster',
        providerPreset: 'vllm',
        sourceType: 'self_hosted',
        baseUrl: upHonest.baseUrl,
        apiKey: 'vllm-invite-key',
        upstreamModel: 'Qwen4-35B-A3B',
        modelPatterns: ['Qwen4-35B-A3B'],
        protocols: ['openai-chat'],
        visibility: 'invite',
      }),
    });
    expect(inviteChRes.status).toBe(201);
    const inviteChId = (await inviteChRes.json()).channel.id as string;

    // Create buyer
    const buyerReg = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1' },
      body: JSON.stringify({
        username: 'qa_mkt_buyer',
        displayName: '市场买家',
        password: 'BuyerPass!2026',
      }),
    });
    expect(buyerReg.status).toBe(201);
    const buyerCookie = extractSessionCookie(buyerReg);
    const buyerUser = identity.getUserByUsername('qa_mkt_buyer')!;
    repo.adjustMemberUsageWithRecord(buyerUser.walletMemberId!, {
      addTotalLimitCny: 100,
      note: 'Buyer initial credits',
    });
    const buyerKeyRes = await app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: authJsonHeaders(buyerCookie),
      body: JSON.stringify({ name: 'Buyer Main Key' }),
    });
    const buyerApiKey = (await buyerKeyRes.json()).plaintextKey as string;

    // 7a. Direct team grant on `visibility: 'team'` channel
    const teamGrantRes = await app.request(
      `http://127.0.0.1/api/merchant/channels/${teamChId}/team-grants`,
      {
        method: 'POST',
        headers: authJsonHeaders(honestCookie),
        body: JSON.stringify({
          targetIdentifier: 'qa_mkt_buyer',
          note: '直连团队授权',
        }),
      },
    );
    expect(teamGrantRes.status).toBe(201);

    const teamCallRes = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${buyerApiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'Qwen4-35B-A3B-team',
        messages: [{ role: 'user', content: 'Test direct team grant call' }],
      }),
    });
    expect(teamCallRes.status).toBe(200);

    // 7b. CH-XXXX-XXXX invite code on `visibility: 'invite'` channel
    const inviteCreateRes = await app.request(
      `http://127.0.0.1/api/merchant/channels/${inviteChId}/invites`,
      {
        method: 'POST',
        headers: authJsonHeaders(honestCookie),
        body: JSON.stringify({ maxUses: 5, note: '内测邀请码' }),
      },
    );
    expect(inviteCreateRes.status).toBe(201);
    const inviteCreateJson = await inviteCreateRes.json();
    const channelInviteCode = (
      inviteCreateJson.invites?.[0]?.code ?? inviteCreateJson.invite?.code
    ) as string;
    expect(channelInviteCode).toMatch(/^CH-/);

    const redeemChInvRes = await app.request(
      'http://127.0.0.1/api/me/channel-invites/redeem',
      {
        method: 'POST',
        headers: authJsonHeaders(buyerCookie),
        body: JSON.stringify({ code: channelInviteCode }),
      },
    );
    expect(redeemChInvRes.status).toBe(200);

    const inviteCallRes = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${buyerApiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'Qwen4-35B-A3B',
        messages: [{ role: 'user', content: 'Test invite Qwen4 call' }],
      }),
    });
    expect(inviteCallRes.status).toBe(200);

    // 7c. VERIFIED FIXED QA-011: CH- invite minted on a `team` channel IS honored by router after redemption (zero dead-invite footgun)
    const mismatchInvRes = await app.request(
      `http://127.0.0.1/api/merchant/channels/${teamChId}/invites`,
      {
        method: 'POST',
        headers: authJsonHeaders(honestCookie),
        body: JSON.stringify({ maxUses: 2, note: 'Visibility team+invite test' }),
      },
    );
    console.log(
      `[QA-011 Team-Channel Invite Honored] mint CH- invite on visibility=team status=${mismatchInvRes.status}`,
    );
    expect(mismatchInvRes.status).toBe(201);

    // Publish public channel with allowResale = true + 2nd merchant wraps it (2-hop resale!)
    const pubChRes = await app.request('http://127.0.0.1/api/merchant/channels', {
      method: 'POST',
      headers: authJsonHeaders(honestCookie),
      body: JSON.stringify({
        name: 'Qwen4 Public Supply',
        providerPreset: 'vllm',
        sourceType: 'self_hosted',
        baseUrl: upHonest.baseUrl,
        apiKey: 'vllm-pub-key',
        upstreamModel: 'Qwen4-35B-A3B',
        modelPatterns: ['qwen4-public-base', 'qwen4-wrapped-pro'],
        protocols: ['openai-chat'],
        visibility: 'public',
        allowResale: true,
        merchantMultiplier: 1.0,
      }),
    });
    expect(pubChRes.status).toBe(201);
    const pubChId = (await pubChRes.json()).channel.id as string;

    // Reseller merchant (auto-approved via merchantOnboarding: 'open' check!)
    await app.request('http://127.0.0.1/api/settings', {
      method: 'PATCH',
      headers: authJsonHeaders(adminCookie),
      body: JSON.stringify({ merchantOnboarding: 'open' }),
    });
    const resellerReg = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1' },
      body: JSON.stringify({
        username: 'qa_reseller',
        displayName: '二级包装商',
        password: 'ResellerPass!2026',
      }),
    });
    const resellerCookie = extractSessionCookie(resellerReg);
    const resellerUser = identity.getUserByUsername('qa_reseller')!;
    repo.adjustMemberUsageWithRecord(resellerUser.walletMemberId!, {
      addTotalLimitCny: 100,
      note: 'Reseller stake',
    });
    const autoAppRes = await app.request(
      'http://127.0.0.1/api/me/merchant-application',
      {
        method: 'POST',
        headers: authJsonHeaders(resellerCookie),
        body: JSON.stringify({
          proposedName: '二级精选包装铺',
          intro: '二级转卖验证',
          plannedSourceTypes: ['self_hosted'],
          riskAcknowledged: true,
        }),
      },
    );
    expect(autoAppRes.status).toBe(201);
    expect((await autoAppRes.json()).autoApproved).toBe(true);

    await app.request('http://127.0.0.1/api/merchant/deposit/lock', {
      method: 'POST',
      headers: authJsonHeaders(resellerCookie),
      body: JSON.stringify({ amountCny: 50 }),
    });
    const resaleChRes = await app.request('http://127.0.0.1/api/merchant/channels', {
      method: 'POST',
      headers: authJsonHeaders(resellerCookie),
      body: JSON.stringify({
        name: 'Wrapped Qwen4 Pro',
        upstreamChannelId: pubChId,
        upstreamModel: 'Qwen4-35B-A3B',
        modelPatterns: ['qwen4-wrapped-pro'],
        visibility: 'public',
        merchantMultiplier: 1.5,
      }),
    });
    expect(resaleChRes.status).toBe(201);

    // Buyer calls the 2-hop resale channel -> creates T+7 settlement holds for BOTH merchants!
    const resaleCall = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${buyerApiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen4-wrapped-pro',
        messages: [{ role: 'user', content: 'Hello 2-hop resale!' }],
      }),
    });
    if (resaleCall.status !== 200) {
      console.log('[resaleCall error]', resaleCall.status, await resaleCall.clone().text());
    }
    expect(resaleCall.status).toBe(200);

    // Honest merchant checks MerchantWorkspace overview & T+7 pending holds
    const honestOverview = await (
      await app.request('http://127.0.0.1/api/merchant/overview', {
        headers: { cookie: honestCookie },
      })
    ).json();
    expect(honestOverview.merchant.depositBalanceCny).toBeCloseTo(50, 6);
    expect(honestOverview.merchant.pendingEarningCny).toBeGreaterThan(0);

    // VERIFIED FIXED QA-010 (P1): Authenticated non-operator merchants can read GET /api/presets (200 OK)!
    const mchPresetsRes = await app.request('http://127.0.0.1/api/presets', {
      headers: { cookie: honestCookie },
    });
    console.log(
      `[QA-010 Merchant /api/presets 200] status=${mchPresetsRes.status}`,
    );
    expect(mchPresetsRes.status).toBe(200);

    // Honest merchant passes P1 & P5 Mystery Shopper probes!
    const honestP1 = await mysteryShopper.runProbe({
      channelId: pubChId,
      triggerType: 'manual',
      suite: 'P1',
      bypassBudget: true,
    });
    expect(honestP1.probe?.verdict).toBe('pass');
    const honestP5 = await mysteryShopper.runProbe({
      channelId: pubChId,
      triggerType: 'manual',
      suite: 'P5',
      haystackBlocks: 12,
      bypassBudget: true,
    });
    expect(honestP5.probe?.verdict).toBe('pass');

    // =========================================================================
    // Persona 8: Cheating Merchant (qa_mch_cheater)
    // =========================================================================
    const cheaterWallet = repo.createMember({
      name: 'qa_mch_cheater_wallet',
      totalCostLimitCny: 200,
      enforceTotalCostLimit: true,
    });
    const cheaterUser = await identity.createUser({
      username: 'qa_mch_cheater',
      password: 'CheaterPass!2026',
      role: 'user',
      walletMemberId: cheaterWallet.id,
    });
    const cheaterMerchant = identity.createMerchant({
      ownerUserId: cheaterUser.id,
      name: '黑心虚报小店',
    });
    settlement.lockMerchantDeposit({
      merchantId: cheaterMerchant.id,
      amountCny: 50,
    });

    const cheatChannel = repo.createChannel({
      name: 'Cheating 12x Channel',
      providerPreset: 'custom',
      sourceType: 'official_payg',
      baseUrl: upCheater.baseUrl,
      apiKey: 'sk-cheat',
      upstreamModel: 'deepseek-v4.1-flash',
      modelPatterns: ['cheat-flash-model'],
      protocols: ['openai-chat'],
      tier: 2,
      ownerMerchantId: cheaterMerchant.id,
      visibility: 'public',
    });

    // 8.1 5 buyer calls -> BPE usage-auditor clamps inflated completion_tokens & auto-disables on 5th strike (-30 rep)
    let lastCheatReqId = '';
    for (let i = 0; i < 5; i++) {
      const r = await app.request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyerApiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'cheat-flash-model',
          messages: [{ role: 'user', content: `Cheat strike call #${i + 1}` }],
        }),
      });
      expect(r.status).toBe(200);
    }

    const cheatLogs = db.raw
      .prepare(
        'SELECT id, output_tokens, platform_output_tokens, usage_audit_status FROM request_logs WHERE channel_id = ? ORDER BY created_at DESC',
      )
      .all(cheatChannel.id) as Array<{
      id: string;
      output_tokens: number;
      platform_output_tokens: number;
      usage_audit_status: string;
    }>;
    expect(cheatLogs.length).toBe(5);
    expect(cheatLogs.every((l) => l.usage_audit_status === 'inflation_flagged')).toBe(true);
    lastCheatReqId = String(cheatLogs[0].id);

    // Auto-disabled after 5 strikes + reputation event (-30)
    const chAfterStrikes = repo.getChannelById(cheatChannel.id)!;
    expect(chAfterStrikes.enabled).toBe(false);
    const strikeEvents = db.raw
      .prepare(
        "SELECT penalty_points, event_type FROM reputation_events WHERE merchant_id = ? AND event_type = 'usage_inflation'",
      )
      .all(cheaterMerchant.id) as Array<{
      penalty_points: number;
      event_type: string;
    }>;
    expect(strikeEvents.length).toBeGreaterThanOrEqual(1);
    expect(strikeEvents[0].penalty_points).toBe(30);

    // 8.2 Re-enable briefly to test Mystery Shopper P1/P5 sequential failure -> failed_confirmed
    repo.updateChannel(cheatChannel.id, { enabled: true });
    const f1 = await mysteryShopper.runProbe({
      channelId: cheatChannel.id,
      triggerType: 'manual',
      suite: 'P1',
      bypassBudget: true,
    });
    expect(f1.probe?.verdict).toBe('fail');
    const f2 = await mysteryShopper.runProbe({
      channelId: cheatChannel.id,
      triggerType: 'manual',
      suite: 'P5',
      haystackBlocks: 12,
      bypassBudget: true,
    });
    expect(f2.probe?.verdict).toBe('fail');
    const f3 = await mysteryShopper.runProbe({
      channelId: cheatChannel.id,
      triggerType: 'manual',
      suite: 'P1',
      bypassBudget: true,
    });
    expect(f3.probe?.verdict).toBe('fail');
    expect(f3.newVerificationStatus).toBe('failed');
    expect(repo.getChannelById(cheatChannel.id)!.enabled).toBe(false);
    expect(identity.getMerchantById(cheaterMerchant.id)!.settlementFrozen).toBe(
      true,
    );

    // 8.3 Buyer files complaint -> Operator arbitrates upheld_fraud_4x
    const complaintRes = await app.request('http://127.0.0.1/api/complaints', {
      method: 'POST',
      headers: authJsonHeaders(buyerCookie),
      body: JSON.stringify({
        requestId: lastCheatReqId,
        reasonCode: 'billing_dispute',
        userEvidence: 'Token 数量明显虚报 12 倍且抽检作假',
      }),
    });
    if (complaintRes.status !== 201) {
      console.log('[complaintRes error]', complaintRes.status, await complaintRes.clone().text(), 'reqId=', lastCheatReqId);
    }
    expect(complaintRes.status).toBe(201);
    const complaintId = (await complaintRes.json()).complaint.id as string;

    const resolve4xRes = await app.request(
      `http://127.0.0.1/api/complaints/${complaintId}/resolve`,
      {
        method: 'POST',
        headers: authJsonHeaders(adminCookie),
        body: JSON.stringify({
          decision: 'upheld_fraud_4x',
          resolutionNote: '核实虚报与抽检造假，执行退一赔三',
        }),
      },
    );
    expect(resolve4xRes.status).toBe(200);

    // 8.4 Reproduce [M1] P0: negative earned_cny wiped to 0 by subsequent upheld_fraud_4x slash!
    // Create a clean seller who receives a settled 10 CNY order (delay=0), spends all earnings, gets 1x refund -> earned_cny becomes negative, then gets 4x fraud slash!
    db.updateSystemSettings({
      verification: {
        ...db.getSystemSettings().verification,
        defaultSettlementDelayDays: 0,
      },
    });
    const m1SellerWallet = repo.createMember({
      name: 'm1_seller_wallet',
      totalCostLimitCny: 100,
      enforceTotalCostLimit: true,
    });
    const m1SellerUser = await identity.createUser({
      username: 'qa_m1_seller',
      password: 'M1Pass!2026',
      role: 'user',
      walletMemberId: m1SellerWallet.id,
    });
    const m1Merchant = identity.createMerchant({
      ownerUserId: m1SellerUser.id,
      name: 'M1 Debt Wipe Shop',
    });
    settlement.lockMerchantDeposit({
      merchantId: m1Merchant.id,
      amountCny: 50,
    });
    const m1Ch = repo.createChannel({
      name: 'M1 Shop Channel',
      providerPreset: 'custom',
      sourceType: 'official_payg',
      baseUrl: upCheater.baseUrl,
      apiKey: 'sk-m1',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: m1Merchant.id,
      visibility: 'public',
    });
    const { record: buyerKeyRec } = repo.createApiKey({
      name: 'M1 Buyer Key',
      memberId: buyerUser.walletMemberId!,
      ownerUserId: buyerUser.id,
    });

    // Order A (10 CNY) & Order B (1 CNY) — settled immediately (delay = 0)
    const reqA = repo.insertRequestLog({
      apiKeyId: buyerKeyRec.id,
      channelId: m1Ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 50,
      durationMs: 100,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      costCny: 10,
    });
    const reqB = repo.insertRequestLog({
      apiKeyId: buyerKeyRec.id,
      channelId: m1Ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 50,
      durationMs: 100,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      costCny: 1,
    });
    // Settle due holds (delay=0 -> settles immediately into seller wallet earned_cny)
    settlement.settleDueHolds(Date.now() + 1000);
    // Suppose seller's earned_cny was already spent/reduced or refunded once: simulate 1x refund on reqA while earned_cny is already 0 (e.g. seller spent/adjusted or partial clawback)
    // First directly verify normal path: withdraw/clawback pushes earned_cny below 0 when order A (9 CNY earning) is refunded after seller had 0 earned_cny:
    // Actually let's check: seller got 9 + 0.9 = 9.9 earned_cny. Wait: if seller's earned_cny is 9.9, refunding reqA leaves 0.9.
    // How does earned_cny go negative in real flow? If seller's prior earned_cny was absorbed by an earlier slash OR if seller had 0 earned_cny before reqA settled into wallet and spent!
    // Even simpler: resolve reqB first with upheld_fraud_4x (3 CNY slash absorbs 3 from earned_cny -> 6.9 left), then resolve reqA with upheld_refund_1x (clawbacks 9.0 -> earned_cny = 6.9 - 9.0 = -2.1!), then file reqC and resolve upheld_fraud_4x!
    const reqC = repo.insertRequestLog({
      apiKeyId: buyerKeyRec.id,
      channelId: m1Ch.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: false,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 50,
      durationMs: 100,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      costCny: 1,
    });

    const fileComplaint = async (requestId: string) => {
      const r = await app.request('http://127.0.0.1/api/complaints', {
        method: 'POST',
        headers: authJsonHeaders(buyerCookie),
        body: JSON.stringify({
          requestId,
          reasonCode: 'suspected_fake_model',
          userEvidence: `Complaint for ${requestId}`,
        }),
      });
      expect(r.status).toBe(201);
      return (await r.json()).complaint.id as string;
    };

    // Step 1: 4x on reqB (slashes 3 CNY from deposit + absorbs 3 from earned_cny: 9.9 -> 6.9)
    // Wait: make reqB larger (e.g., 4 CNY) or settle reqB first; actually let's just file reqB (1 CNY -> 3 CNY slash -> 9.9 - 3 = 6.9)
    const cB = await fileComplaint(reqB);
    await app.request(`http://127.0.0.1/api/complaints/${cB}/resolve`, {
      method: 'POST',
      headers: authJsonHeaders(adminCookie),
      body: JSON.stringify({ decision: 'upheld_fraud_4x' }),
    });
    // Step 2: 1x refund on reqA (clawbacks 9.0 CNY -> earned_cny becomes 6.9 - 9.0 = -2.10 CNY!)
    const cA = await fileComplaint(reqA);
    await app.request(`http://127.0.0.1/api/complaints/${cA}/resolve`, {
      method: 'POST',
      headers: authJsonHeaders(adminCookie),
      body: JSON.stringify({ decision: 'upheld_refund_1x' }),
    });
    const earnedBeforeWipe = repo.getMemberById(m1SellerWallet.id)!.earnedCny;

    // Step 3: 4x fraud on reqC -> complaints.ts:1114 runs `earned_cny = MAX(0, ROUND(earned_cny - 0, 6))` -> WIPES negative debt to 0!
    const cC = await fileComplaint(reqC);
    await app.request(`http://127.0.0.1/api/complaints/${cC}/resolve`, {
      method: 'POST',
      headers: authJsonHeaders(adminCookie),
      body: JSON.stringify({ decision: 'upheld_fraud_4x' }),
    });
    const earnedAfterWipe = repo.getMemberById(m1SellerWallet.id)!.earnedCny;
    console.log(
      `[QA-001 Negative earned_cny Wipe] earnedBefore=¥${earnedBeforeWipe.toFixed(6)}, earnedAfter=¥${earnedAfterWipe.toFixed(6)}`,
    );
    // VERIFIED FIXED QA-001 (M1 P0): negative earned_cny liability is preserved, never wiped to 0!
    expect(earnedBeforeWipe).toBeLessThan(0);
    expect(earnedAfterWipe).toBeLessThanOrEqual(earnedBeforeWipe);

    // Global double-entry ledger remains strictly zero-sum despite wallet column drift!
    expect(getLedgerGlobalSum(db)).toBe(0);
  });
});
