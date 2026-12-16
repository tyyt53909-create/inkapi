import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  getCachedPublicStatus,
  invalidatePublicStatusCache,
} from '../server/core/public-status.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import {
  loadUxCorpus,
  resolveUxCorpusPath,
} from '../server/core/ux-corpus.js';
import { hashPassword } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { SESSION_COOKIE_NAME } from '../server/routes/auth.js';
import { resetKeyTestRateLimiters } from '../server/routes/key-test.js';
import { psSingleQuote } from '../server/routes/setup-ps1.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

function createTempDir(prefix = 'flash-m2a-ux-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockUpstream(
  handler?: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; hits: () => number }> {
  let hitCount = 0;
  const server = http.createServer((req, res) => {
    hitCount += 1;
    if (handler) {
      handler(req, res);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl_m2a_ping',
        object: 'chat.completion',
        model: 'deepseek-v4.1-flash',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'OK' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }),
    );
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  openServers.push(server);
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl, hits: () => hitCount };
}

function createHarness(opts?: {
  publicBaseUrl?: string | null;
  allowedSetupHosts?: string[];
  envAdminPassword?: string;
}) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    ...(opts?.publicBaseUrl !== undefined
      ? { publicBaseUrl: opts.publicBaseUrl }
      : {}),
    ...(opts?.allowedSetupHosts
      ? { allowedSetupHosts: opts.allowedSetupHosts }
      : {}),
    ...(opts?.envAdminPassword
      ? { envAdminPassword: opts.envAdminPassword }
      : {}),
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
    startedAt: Date.now() - 10_000,
  });
  return { dataDir, config, db, repo, identity, runtime, app };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  resetKeyTestRateLimiters();
  vi.restoreAllMocks();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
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

describe('Milestone 2A: Docs/Corpus, Public FAQ, Windows PS1 Setup, Key Test, Error Guide & Public Status', () => {
  it('1. lands warm-paper operational manuals, valid shared/ux-corpus.json, and serves GET /api/public/faq without auth with ETag', async () => {
    const userGuidePath = path.resolve(
      process.cwd(),
      'docs/guides/用户上手指南.md',
    );
    const opsManualPath = path.resolve(
      process.cwd(),
      'docs/guides/运营手册.md',
    );
    expect(fs.existsSync(userGuidePath)).toBe(true);
    expect(fs.existsSync(opsManualPath)).toBe(true);
    expect(fs.readFileSync(userGuidePath, 'utf8')).toContain('暖纸新版');
    expect(fs.readFileSync(opsManualPath, 'utf8')).toContain('暖纸新版');

    const corpusPath = resolveUxCorpusPath();
    expect(corpusPath.endsWith(path.join('shared', 'ux-corpus.json'))).toBe(
      true,
    );
    const corpus = loadUxCorpus();
    expect(corpus.errorMappings.length).toBe(19);
    expect(corpus.faqItems.length).toBe(11);

    const env = createHarness({ envAdminPassword: 'StrictPassword!2026' });
    // Even with admin password configured and no cookies, /api/public/faq succeeds
    const res1 = await env.app.request('http://127.0.0.1/api/public/faq');
    expect(res1.status).toBe(200);
    const etag = res1.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(res1.headers.get('cache-control')).toContain('max-age=60');
    const body = (await res1.json()) as {
      schemaVersion: string;
      categories: string[];
      faqItems: Array<{ id: string; question: string }>;
      errorGuides: Array<{
        code: string;
        title: string;
        explanation: string;
        actions: string[];
        matchPatterns?: unknown;
      }>;
    };
    expect(body.schemaVersion).toBe('1.0.0');
    expect(body.faqItems.length).toBe(11);
    expect(body.errorGuides.length).toBe(19);
    expect(body.categories.length).toBeGreaterThan(0);
    // Static errorType & matchPatterns from corpus are preserved for FAQ search
    expect(Array.isArray(body.errorGuides[0]?.matchPatterns)).toBe(true);
    expect((body.errorGuides[0]?.matchPatterns as string[]).length).toBeGreaterThan(0);

    // Conditional ETag returns 304 Not Modified
    const res304 = await env.app.request('http://127.0.0.1/api/public/faq', {
      headers: { 'if-none-match': etag! },
    });
    expect(res304.status).toBe(304);

    // User with mustChangePassword=true can still read /api/public/faq
    const user = await env.identity.createUser({
      username: 'must_change_faq_user',
      passwordHash: await hashPassword('TempPass123!'),
      role: 'user',
      mustChangePassword: true,
    });
    const { rawToken } = env.identity.createSession({ userId: user.id });
    const resMustChange = await env.app.request(
      'http://127.0.0.1/api/public/faq',
      { headers: { cookie: `${SESSION_COOKIE_NAME}=${rawToken}` } },
    );
    expect(resMustChange.status).toBe(200);
  });

  it('2. generates safe Windows PowerShell (?os=win) setup & rollback scripts for all 6 clients and blocks injection payloads', async () => {
    const env = createHarness({
      allowedSetupHosts: ['gateway.example.com'],
    });
    const clients = [
      'claude-code',
      'opencode',
      'codex',
      'gemini-cli',
      'aider',
      'goose',
    ] as const;

    for (const client of clients) {
      const setupRes = await env.app.request(
        `http://127.0.0.1/setup/${client}?os=win&model=deepseek-v4.1-flash`,
      );
      expect(setupRes.status, `setup ${client}`).toBe(200);
      expect(setupRes.headers.get('content-type')).toContain('text/plain');
      const script = await setupRes.text();
      expect(script).toContain("$ErrorActionPreference = 'Stop'");
      expect(script).toContain('UTF8Encoding($false)');
      expect(script).toContain('Backup-ConfigFile');
      expect(script).toContain("$FlashOrigin = 'http://127.0.0.1'");
      expect(script).toContain("'deepseek-v4.1-flash'");

      const rbRes = await env.app.request(
        `http://127.0.0.1/setup/${client}/rollback?os=win`,
      );
      expect(rbRes.status, `rollback ${client}`).toBe(200);
      const rbScript = await rbRes.text();
      expect(rbScript).toContain("$ErrorActionPreference = 'Stop'");
      expect(rbScript).toContain(`$Client = '${client}'`);
      expect(rbScript).toContain('.bak.');
    }

    // PowerShell single-quote escaping helper test
    expect(psSingleQuote("foo'bar")).toBe("'foo''bar'");
    expect(() => psSingleQuote('line1\nline2')).toThrow();

    // Injection payloads in key, model, baseUrl must be rejected with 400
    const badPayloads = [
      'http://127.0.0.1/setup/claude-code?os=win&key=' +
        encodeURIComponent("fs-sk-1'; calc.exe; #"),
      'http://127.0.0.1/setup/claude-code?os=win&key=' +
        encodeURIComponent('fs-sk-$(whoami)'),
      'http://127.0.0.1/setup/claude-code?os=win&key=' +
        encodeURIComponent('fs-sk-`id`'),
      'http://127.0.0.1/setup/claude-code?os=win&model=' +
        encodeURIComponent('gpt-4o; Remove-Item -Recurse C:\\'),
      'http://127.0.0.1/setup/claude-code?os=win&model=' +
        encodeURIComponent('gpt-4o\nWrite-Host pwn'),
      'http://127.0.0.1/setup/claude-code?os=win&baseUrl=' +
        encodeURIComponent('https://evil.attacker.com'),
      'http://127.0.0.1/setup/claude-code?os=bogus',
    ];
    for (const url of badPayloads) {
      const r = await env.app.request(url);
      expect(r.status, `should reject ${url}`).toBe(400);
    }

    // Host header poisoning must NOT embed attacker host in PowerShell script
    const hostileHostRes = await env.app.request(
      'http://127.0.0.1/setup/claude-code?os=win',
      { headers: { host: 'evil.attacker.invalid' } },
    );
    expect(hostileHostRes.status).toBe(200);
    const hostileText = await hostileHostRes.text();
    expect(hostileText).not.toContain('evil.attacker.invalid');
    expect(hostileText).toContain("$FlashOrigin = 'http://127.0.0.1'");

    // Valid allowed baseUrl & key work safely with single-quoted literals
    const validCustomRes = await env.app.request(
      'http://127.0.0.1/setup/codex?os=win&key=fs-sk-test_123&baseUrl=https%3A%2F%2Fgateway.example.com',
    );
    expect(validCustomRes.status).toBe(200);
    const validCustomText = await validCustomRes.text();
    expect(validCustomText).toContain("$FlashOrigin = 'https://gateway.example.com'");
    expect(validCustomText).toContain("$FlashKey = 'fs-sk-test_123'");
  });

  it('3. enforces auth, ownership, preflight, real ping & rate limits on key connectivity test endpoints', async () => {
    const upstream = await startMockUpstream();
    const env = createHarness({ envAdminPassword: 'OperatorPassword!2026' });

    env.repo.createChannel({
      name: 'Public Ping Upstream',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-upstream-secret',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
      visibility: 'public',
    });

    const walletA = env.repo.createMember({
      name: 'wallet-alice',
      totalCostLimitCny: 50,
    });
    const alice = await env.identity.createUser({
      username: 'alice_test',
      passwordHash: await hashPassword('AlicePass!123'),
      role: 'user',
      walletMemberId: walletA.id,
    });
    const bob = await env.identity.createUser({
      username: 'bob_test',
      passwordHash: await hashPassword('BobPass!123'),
      role: 'user',
      walletMemberId: env.repo.createMember({ name: 'wallet-bob', totalCostLimitCny: 50 }).id,
    });
    const aliceSession = env.identity.createSession({ userId: alice.id });
    const bobSession = env.identity.createSession({ userId: bob.id });
    const aliceCookie = `${SESSION_COOKIE_NAME}=${aliceSession.rawToken}`;
    const bobCookie = `${SESSION_COOKIE_NAME}=${bobSession.rawToken}`;

    const aliceKey = env.repo.createApiKey({
      name: 'alice-primary',
      memberId: walletA.id,
      ownerUserId: alice.id,
    });

    // Unauthenticated call rejected with 401
    const unauth = await env.app.request(
      `http://127.0.0.1/api/me/keys/${aliceKey.record.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
        },
        body: JSON.stringify({ mode: 'preflight' }),
      },
    );
    expect(unauth.status).toBe(401);

    // Bob cannot test Alice's key by id or plaintext
    const bobTryId = await env.app.request(
      `http://127.0.0.1/api/me/keys/${aliceKey.record.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: bobCookie,
        },
        body: JSON.stringify({ mode: 'preflight' }),
      },
    );
    expect(bobTryId.status).toBe(404);

    const bobTryPlain = await env.app.request(
      'http://127.0.0.1/api/me/keys/test',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: bobCookie,
        },
        body: JSON.stringify({ apiKey: aliceKey.plaintextKey, mode: 'preflight' }),
      },
    );
    expect(bobTryPlain.status).toBe(404);

    // Alice preflight via plaintext key passes without hitting upstream
    const preflightRes = await env.app.request(
      'http://127.0.0.1/api/me/keys/test',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: aliceCookie,
        },
        body: JSON.stringify({ apiKey: aliceKey.plaintextKey, mode: 'preflight' }),
      },
    );
    expect(preflightRes.status).toBe(200);
    const preflightJson = (await preflightRes.json()) as {
      ok: boolean;
      mode: string;
      availableModelCount: number;
      eligibleChannelCount: number;
      checks: Record<string, { ok: boolean }>;
      ping: null;
    };
    expect(preflightJson.ok).toBe(true);
    expect(preflightJson.mode).toBe('preflight');
    expect(preflightJson.availableModelCount).toBeGreaterThan(0);
    expect(preflightJson.eligibleChannelCount).toBe(1);
    expect(preflightJson.ping).toBeNull();
    expect(upstream.hits()).toBe(0);

    // Alice ping mode runs real proxy request through handleProxyRequest
    const pingRes = await env.app.request(
      `http://127.0.0.1/api/me/keys/${aliceKey.record.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: aliceCookie,
        },
        body: JSON.stringify({ mode: 'ping' }),
      },
    );
    expect(pingRes.status).toBe(200);
    const pingJson = (await pingRes.json()) as {
      ok: boolean;
      ping: { ok: boolean; httpStatus: number; replyPreview: string | null };
    };
    expect(pingJson.ok).toBe(true);
    expect(pingJson.ping.ok).toBe(true);
    expect(pingJson.ping.httpStatus).toBe(200);
    expect(pingJson.ping.replyPreview).toBe('OK');
    expect(upstream.hits()).toBe(1);

    // Rate limiting on ping mode triggers 429 + Retry-After after 6 calls in 60s
    let rateLimitedStatus = 0;
    let retryAfter = '';
    for (let i = 0; i < 8; i += 1) {
      const r = await env.app.request(
        `http://127.0.0.1/api/me/keys/${aliceKey.record.id}/test`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://127.0.0.1',
            cookie: aliceCookie,
          },
          body: JSON.stringify({ mode: 'ping' }),
        },
      );
      if (r.status === 429) {
        rateLimitedStatus = r.status;
        retryAfter = r.headers.get('retry-after') ?? '';
        break;
      }
    }
    expect(rateLimitedStatus).toBe(429);
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);

    // Operator can test any key via POST /api/keys/:id/test
    resetKeyTestRateLimiters();
    const adminUser = env.identity.getUserByUsername('admin')!;
    const adminSess = env.identity.createSession({ userId: adminUser.id });
    const opRes = await env.app.request(
      `http://127.0.0.1/api/keys/${aliceKey.record.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie: `${SESSION_COOKIE_NAME}=${adminSess.rawToken}`,
        },
        body: JSON.stringify({ mode: 'preflight' }),
      },
    );
    expect(opRes.status).toBe(200);
    expect(((await opRes.json()) as { ok: boolean }).ok).toBe(true);
  });

  it('4. enriches OpenAI, Anthropic & Gemini errors with standard fields + error.flash_guide, handles /v1/v1 typos, and exposes sanitized errorGuide in logs', async () => {
    const failingUpstream = await startMockUpstream((_req, res) => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message:
              'Secret upstream http://10.88.99.1/v1 key sk-secret-vendor-999 overloaded',
          },
        }),
      );
    });

    const env = createHarness();
    env.repo.createChannel({
      name: 'Secret Vendor Relay',
      providerPreset: 'custom',
      baseUrl: failingUpstream.baseUrl,
      apiKey: 'sk-secret-vendor-999',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat', 'anthropic', 'gemini'],
      sourceType: 'subscription_relay',
      visibility: 'public',
    });

    const wallet = env.repo.createMember({
      name: 'guide-wallet',
      totalCostLimitCny: 100,
    });
    const user = await env.identity.createUser({
      username: 'guide_user',
      passwordHash: await hashPassword('GuidePass!123'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const userSess = env.identity.createSession({ userId: user.id });
    const userCookie = `${SESSION_COOKIE_NAME}=${userSess.rawToken}`;

    // 4a. Invalid key across OpenAI, Anthropic, Gemini keeps standard schema + flash_guide
    const oa401 = await env.app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer fs-sk-invalid',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [] }),
    });
    expect(oa401.status).toBe(401);
    const oa401Body = (await oa401.json()) as {
      error: {
        message: string;
        type: string;
        code: string;
        flash_guide: { code: string; title: string; explanation: string; actions: string[] };
      };
    };
    expect(oa401Body.error.type).toBe('authentication_error');
    expect(oa401Body.error.code).toBe('authentication_error');
    expect(oa401Body.error.flash_guide.code).toBe('err_invalid_api_key');
    expect(oa401Body.error.flash_guide.actions.length).toBeGreaterThan(0);

    const ant401 = await env.app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': 'fs-sk-invalid',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [] }),
    });
    expect(ant401.status).toBe(401);
    const ant401Body = (await ant401.json()) as {
      type: string;
      error: { type: string; message: string; flash_guide: { code: string } };
    };
    expect(ant401Body.type).toBe('error');
    expect(ant401Body.error.type).toBe('authentication_error');
    expect(ant401Body.error.flash_guide.code).toBe('err_invalid_api_key');

    const gem401 = await env.app.request(
      'http://127.0.0.1/v1beta/models/deepseek-v4.1-flash:generateContent',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': 'fs-sk-invalid',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ contents: [] }),
      },
    );
    expect(gem401.status).toBe(401);
    const gem401Body = (await gem401.json()) as {
      error: {
        code: number;
        status: string;
        message: string;
        flash_guide: { code: string };
      };
    };
    expect(gem401Body.error.code).toBe(401);
    expect(gem401Body.error.status).toBe('UNAUTHENTICATED');
    expect(gem401Body.error.flash_guide.code).toBe('err_invalid_api_key');

    // 4b. Double /v1/v1 path typos return structured JSON + flash_guide
    const doubleV1 = await env.app.request(
      'http://127.0.0.1/v1/v1/chat/completions',
      { method: 'POST', body: '{}' },
    );
    expect(doubleV1.status).toBe(404);
    const doubleV1Json = (await doubleV1.json()) as {
      error: { flash_guide: { code: string } };
    };
    expect(doubleV1Json.error.flash_guide.code).toBe('err_double_v1_path_404');

    const antDoubleV1 = await env.app.request(
      'http://127.0.0.1/v1/v1/messages',
      { method: 'POST', body: '{}' },
    );
    expect(antDoubleV1.status).toBe(404);
    const antDoubleV1Json = (await antDoubleV1.json()) as {
      type: string;
      error: { flash_guide: { code: string } };
    };
    expect(antDoubleV1Json.type).toBe('error');
    expect(antDoubleV1Json.error.flash_guide.code).toBe(
      'err_anthropic_trailing_v1',
    );

    // 4c. Source preference conflict, model whitelist & key daily budget errors
    const strictSourceKey = env.repo.createApiKey({
      name: 'official-only-key',
      memberId: wallet.id,
      ownerUserId: user.id,
      allowedSourceTypes: ['official_payg'],
    });
    const srcRes = await env.app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${strictSourceKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(srcRes.status).toBe(403);
    expect(
      ((await srcRes.json()) as { error: { flash_guide: { code: string } } })
        .error.flash_guide.code,
    ).toBe('err_source_pref_filtered_all');

    const restrictedModelKey = env.repo.createApiKey({
      name: 'model-limited-key',
      memberId: wallet.id,
      ownerUserId: user.id,
      allowedModels: ['gpt-4o'],
    });
    const modelDenyRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${restrictedModelKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(modelDenyRes.status).toBe(403);
    expect(
      (
        (await modelDenyRes.json()) as {
          error: { flash_guide: { code: string } };
        }
      ).error.flash_guide.code,
    ).toBe('err_key_model_not_permitted');

    // 4d. Trigger upstream 502 failure and verify errorGuide in operator & user logs (zero leak!)
    const regularKey = env.repo.createApiKey({
      name: 'regular-key',
      memberId: wallet.id,
      ownerUserId: user.id,
    });
    const upFailRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${regularKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(upFailRes.status).toBe(502);
    expect(
      (
        (await upFailRes.json()) as {
          error: { flash_guide: { code: string } };
        }
      ).error.flash_guide.code,
    ).toBe('err_all_upstream_failed');

    // Check operator logs /api/logs
    const opLogsRes = await env.app.request('http://127.0.0.1/api/logs?limit=10');
    expect(opLogsRes.status).toBe(200);
    const opLogs = (await opLogsRes.json()) as {
      items: Array<{ statusCode: number; errorGuide: { code: string } | null }>;
    };
    const opFailed = opLogs.items.find((i) => i.statusCode === 502);
    expect(opFailed?.errorGuide?.code).toBe('err_all_upstream_failed');

    // Check buyer desensitized logs /api/me/logs: has errorGuide AND zero upstream URL/key/channel leak
    const meLogsRes = await env.app.request(
      'http://127.0.0.1/api/me/logs?limit=10',
      { headers: { cookie: userCookie } },
    );
    expect(meLogsRes.status).toBe(200);
    const meLogsRaw = await meLogsRes.text();
    expect(meLogsRaw).not.toContain('10.88.99.1');
    expect(meLogsRaw).not.toContain('sk-secret-vendor-999');
    expect(meLogsRaw).not.toContain('Secret Vendor Relay');
    const meLogs = JSON.parse(meLogsRaw) as {
      items: Array<{ statusCode: number; errorGuide: { code: string } | null }>;
    };
    const meFailed = meLogs.items.find((i) => i.statusCode === 502);
    expect(meFailed?.errorGuide?.code).toBe('err_all_upstream_failed');
  });

  it('5. serves GET /api/public/status without auth, caches within TTL, aggregates TTFT/ModelDial/announcements, and leaks ZERO secrets/topology', async () => {
    const env = createHarness({ envAdminPassword: 'StrictPassword!2026' });
    const now = Date.now();

    const pubCh = env.repo.createChannel({
      name: 'TOP-SECRET-PUBLIC-NODE-ALPHA',
      providerPreset: 'custom',
      baseUrl: 'https://secret-upstream-node.internal.example/v1',
      apiKey: 'sk-super-secret-upstream-key-888',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
      visibility: 'public',
      notes: 'PRIVATE-OPS-NOTE-DO-NOT-LEAK',
    });

    const privateCh = env.repo.createChannel({
      name: 'PRIVATE-VIP-NODE',
      providerPreset: 'custom',
      baseUrl: 'https://private-vip.example/v1',
      apiKey: 'sk-private-vip-key-777',
      upstreamModel: 'secret-private-model-only',
      modelPatterns: ['secret-private-model-only'],
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
      visibility: 'private',
    });

    const quarantinedCh = env.repo.createChannel({
      name: 'QUARANTINED-NODE',
      providerPreset: 'custom',
      baseUrl: 'https://quarantined.example/v1',
      apiKey: 'sk-quarantined-key',
      upstreamModel: 'quarantined-only-model',
      modelPatterns: ['quarantined-only-model'],
      protocols: ['openai-chat'],
      sourceType: 'subscription_relay',
      visibility: 'public',
    });
    env.repo.quarantineChannel(quarantinedCh.id, 'ban_detected');

    // Insert verification probe for public channel -> verified badge
    env.db.raw
      .prepare(
        `INSERT INTO verification_probes
         (id, created_at, channel_id, merchant_id, trigger_type, suite_mask, target_model, verdict, score, probe_cost_cny, evidence_json)
         VALUES ('prb_status_1', ?, ?, 'mch_platform', 'manual', 'P1', 'deepseek-v4.1-flash', 'pass', 98, 0, '{"secret":"evidence"}')`,
      )
      .run(now - 5_000, pubCh.id);

    // Insert 24h logs for public channel (fast TTFT 320ms, 100% success)
    env.repo.insertRequestLog({
      channelId: pubCh.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: true,
      statusCode: 200,
      outcome: 'success',
      attempts: 1,
      stickyHit: false,
      ttftMs: 320,
      durationMs: 900,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
    });

    // Enable an active public announcement
    env.db.updateSystemSettings({
      announcement: {
        enabled: true,
        level: 'highlight',
        title: '晚间谷时半价已开启',
        content: '每天 00:30-08:30 自动半价结算',
        linkUrl: 'https://status.example.com/notice',
        linkLabel: '查看详情',
        expiresAt: now + 3_600_000,
      },
    });

    invalidatePublicStatusCache(env.db);

    const res1 = await env.app.request('http://127.0.0.1/api/public/status');
    expect(res1.status).toBe(200);
    expect(res1.headers.get('x-flash-cache')).toBe('MISS');
    const rawText = await res1.text();

    // Strict zero-leakage audit assertions
    expect(rawText).not.toContain('secret-upstream-node.internal.example');
    expect(rawText).not.toContain('sk-super-secret-upstream-key-888');
    expect(rawText).not.toContain('TOP-SECRET-PUBLIC-NODE-ALPHA');
    expect(rawText).not.toContain('PRIVATE-OPS-NOTE-DO-NOT-LEAK');
    expect(rawText).not.toContain(pubCh.id);
    expect(rawText).not.toContain(privateCh.id);
    expect(rawText).not.toContain('secret-private-model-only');
    expect(rawText).not.toContain('quarantined-only-model');
    expect(rawText).not.toContain('mch_platform');

    const statusJson = JSON.parse(rawText) as {
      generatedAt: number;
      cacheTtlSec: number;
      overallStatus: string;
      summary: {
        availability24hPct: number | null;
        sampleCount24h: number;
        publicModelCount: number;
        healthyModelCount: number;
      };
      models: Array<{
        modelId: string;
        status: string;
        availability24hPct: number | null;
        sampleCount24h: number;
        ttftTier: string;
        ttftP50Ms: number | null;
        ttftP95Ms: number | null;
        verificationBadge: { status: string; lastCheckedAt: number | null };
      }>;
      announcements: Array<{
        id: string;
        level: string;
        title: string;
        body: string;
        linkUrl: string;
      }>;
    };

    expect(statusJson.cacheTtlSec).toBe(20);
    expect(statusJson.overallStatus).toBe('operational');
    // publicModelId + default modelAliases (deepseek-flash, deepseek-v4-flash)
    expect(statusJson.summary.publicModelCount).toBe(3);
    expect(statusJson.summary.healthyModelCount).toBe(3);
    expect(statusJson.summary.availability24hPct).toBe(100);
    const primaryModel = statusJson.models.find(
      (m) => m.modelId === 'deepseek-v4.1-flash',
    );
    expect(primaryModel).toMatchObject({
      modelId: 'deepseek-v4.1-flash',
      status: 'operational',
      availability24hPct: 100,
      sampleCount24h: 1,
      ttftTier: 'fast',
      ttftP50Ms: 320,
      ttftP95Ms: 320,
      verificationBadge: {
        status: 'verified',
      },
    });
    expect(primaryModel!.verificationBadge.lastCheckedAt).toBeGreaterThan(0);
    expect(statusJson.announcements).toHaveLength(1);
    expect(statusJson.announcements[0]!.title).toBe('晚间谷时半价已开启');

    // Second request within TTL hits cache with 0 SQL queries
    const prepareSpy = vi.spyOn(env.db.raw, 'prepare');
    const cached = getCachedPublicStatus(
      { db: env.db, repo: env.repo, runtime: env.runtime },
      Date.now() + 1_000,
    );
    expect(cached.cacheHit).toBe(true);
    expect(prepareSpy).not.toHaveBeenCalled();

    const res2 = await env.app.request('http://127.0.0.1/api/public/status');
    expect(res2.status).toBe(200);
    expect(res2.headers.get('x-flash-cache')).toBe('HIT');
  });
});
