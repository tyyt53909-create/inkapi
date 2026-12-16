import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { resolveDeadLetterPath } from '../server/core/proxy/dead-letter-logs.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { hashPassword } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { DatabaseCommitError, FlashDatabase } from '../server/db/sqlite.js';
import { SESSION_COOKIE_NAME } from '../server/routes/auth.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openRawDbs: DatabaseSync[] = [];
const openServers: http.Server[] = [];

function createTempDir(prefix = 'flash-r2-closeout-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockUpstream(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string,
  ) => void,
): Promise<{ baseUrl: string; hits: () => number; lastPath: () => string }> {
  let hitCount = 0;
  let lastUrl = '';
  const server = http.createServer((req, res) => {
    hitCount += 1;
    lastUrl = req.url ?? '';
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  openServers.push(server);
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  registerTestLoopbackOrigin(baseUrl);
  return { baseUrl, hits: () => hitCount, lastPath: () => lastUrl };
}

function createHarness(opts?: {
  webDistDir?: string;
  siteDir?: string;
  useMemoryDb?: boolean;
}) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    ...(opts?.webDistDir ? { webDistDir: opts.webDistDir } : {}),
    ...(opts?.siteDir ? { siteDir: opts.siteDir } : {}),
  });
  const db = new FlashDatabase(opts?.useMemoryDb ? ':memory:' : config.dbPath);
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
    startedAt: Date.now() - 5_000,
  });
  return { dataDir, config, db, repo, identity, runtime, app };
}

async function createOperatorCookie(
  identity: IdentityRepository,
): Promise<string> {
  const op = await identity.createUser({
    username: `op_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    displayName: 'Operator',
    role: 'operator',
    passwordHash: await hashPassword('StrongOpPass!2026'),
  });
  const session = identity.createSession({ userId: op.id });
  return `${SESSION_COOKIE_NAME}=${session.rawToken}`;
}

afterEach(async () => {
  vi.restoreAllMocks();
  clearTestLoopbackOrigins();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (openRawDbs.length > 0) {
    try {
      openRawDbs.pop()!.close();
    } catch {
      // ignore
    }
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

describe('Audit Round 2 Closeout (P1-R1, P1-R2, P1-R3, P2-1/2/3)', () => {
  it('P1-R1: rethrows on synchronous flushGroupCommit COMMIT failure, returns 500 on /api/* writes (route & middleware), flushes before normal response, and keeps background/close non-throwing', async () => {
    const env = createHarness();
    const cookie = await createOperatorCookie(env.identity);
    const csrfHeaders = {
      cookie,
      origin: 'http://127.0.0.1',
      'content-type': 'application/json',
    };

    // 1. Direct flushGroupCommit({ rethrow: true }) throws DatabaseCommitError on COMMIT failure,
    //    while default flushGroupCommit() and close() swallow and do not throw uncaught exceptions.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const originalExec = env.db.raw.exec.bind(env.db.raw);
    let failNextCommit = false;
    vi.spyOn(env.db.raw, 'exec').mockImplementation((sql: string) => {
      if (failNextCommit && sql.trim().toUpperCase() === 'COMMIT') {
        failNextCommit = false;
        throw new Error('SQLITE_IOERR: simulated disk write failure');
      }
      return originalExec(sql);
    });

    // Trigger an active group-commit transaction (same path as /v1/* request log writes)
    env.db.withGroupCommitSavepoint('sp_test_default_no_throw', () => {
      env.db.setSettingRaw('r2_p1_default_key', 'should_rollback');
    });
    failNextCommit = true;
    expect(() => env.db.flushGroupCommit()).not.toThrow();
    expect(env.db.getSettingRaw('r2_p1_default_key')).toBeUndefined();

    // Direct rethrow: true throws sanitized DatabaseCommitError and rolls back
    env.db.withGroupCommitSavepoint('sp_test_rethrow', () => {
      env.db.setSettingRaw('r2_p1_rethrow_key', 'should_rollback');
    });
    failNextCommit = true;
    expect(() => env.db.flushGroupCommit({ rethrow: true })).toThrow(
      DatabaseCommitError,
    );
    expect(env.db.getSettingRaw('r2_p1_rethrow_key')).toBeUndefined();

    // 2. Explicit route flush path (POST /api/members calls flushGroupCommit({ rethrow: true }))
    env.db.withGroupCommitSavepoint('sp_open_for_members', () => {
      env.db.setSettingRaw('r2_p1_pending_1', '1');
    });
    failNextCommit = true;
    const memberRes = await env.app.request('http://127.0.0.1/api/members', {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ name: 'ShouldNotCommitMember' }),
    });
    expect(memberRes.status).toBe(500);
    const memberBody = (await memberRes.json()) as {
      error: string;
      message: string;
    };
    expect(memberBody.error).toBe('database_commit_failed');
    expect(env.repo.getMemberByName('ShouldNotCommitMember')).toBeUndefined();

    // 3. Global /api/* middleware flush path (POST /api/admin-keys does NOT explicitly call flushGroupCommit)
    env.db.withGroupCommitSavepoint('sp_open_for_admin_keys', () => {
      env.db.setSettingRaw('r2_p1_pending_2', '2');
    });
    failNextCommit = true;
    const adminKeyFailRes = await env.app.request(
      'http://127.0.0.1/api/admin-keys',
      {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          name: 'ShouldNotCommitAdminKey',
          scopes: ['stats:read'],
        }),
      },
    );
    expect(adminKeyFailRes.status).toBe(500);
    const adminKeyFailBody = (await adminKeyFailRes.json()) as {
      error: string;
      message: string;
    };
    expect(adminKeyFailBody.error).toBe('database_commit_failed');
    const leakedAdminKey = env.db.raw
      .prepare('SELECT name FROM admin_api_keys WHERE name = ?')
      .get('ShouldNotCommitAdminKey');
    expect(leakedAdminKey).toBeUndefined();

    // 4. Normal /api/* write flushes synchronously before response returns (visible immediately on another DB handle)
    env.db.withGroupCommitSavepoint('sp_open_for_normal_commit', () => {
      env.db.setSettingRaw('r2_p1_committed', 'yes');
    });
    const adminKeyOkRes = await env.app.request(
      'http://127.0.0.1/api/admin-keys',
      {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          name: 'CommittedAdminKeyNow',
          scopes: ['stats:read'],
        }),
      },
    );
    expect(adminKeyOkRes.status).toBe(201);

    const reader = new DatabaseSync(env.config.dbPath, { readOnly: true });
    openRawDbs.push(reader);
    const persistedKey = reader
      .prepare('SELECT name FROM admin_api_keys WHERE name = ?')
      .get('CommittedAdminKeyNow') as { name?: string } | undefined;
    expect(persistedKey?.name).toBe('CommittedAdminKeyNow');
    const persistedSetting = reader
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('r2_p1_committed') as { value_json?: string } | undefined;
    expect(JSON.parse(persistedSetting?.value_json ?? 'null')).toBe('yes');

    // 5. db.close() with failing COMMIT never throws uncaught errors
    env.db.withGroupCommitSavepoint('sp_open_for_close', () => {
      env.db.setSettingRaw('r2_p1_close', 'x');
    });
    failNextCommit = true;
    expect(() => env.db.close()).not.toThrow();
    expect(errSpy).toHaveBeenCalled();
  });

  it('P1-R2: redacts sensitive upstream URLs/IPs/keys and wraps non-operator 4xx errors with flash_guide for embeddings, rerank, and images', async () => {
    const upstreamSecret = 'sk-upstream-super-secret-987654321';
    const sensitiveUpstreamMsg =
      `maximum context length exceeded at https://internal-gpu.corp:8443/v1/backend (10.20.30.40:9000) using Bearer ${upstreamSecret}`;

    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            type: 'sk-secret-internal-type',
            code: 'sk-secret-internal-code',
            message: sensitiveUpstreamMsg,
          },
        }),
      );
    });

    const env = createHarness();
    const buyerWallet = env.repo.createMember({
      name: 'BuyerWalletR2',
      totalCostLimitCny: 100,
    });
    const buyerUser = await env.identity.createUser({
      username: 'buyer_r2_bypass',
      displayName: 'Buyer R2',
      role: 'user',
      walletMemberId: buyerWallet.id,
      passwordHash: await hashPassword('BuyerPass!2026'),
    });
    const { plaintextKey: buyerKey } = env.repo.createApiKey({
      name: 'Buyer Bypass Key',
      memberId: buyerWallet.id,
      ownerUserId: buyerUser.id,
    });

    // Create channels for embeddings, rerank, and images
    env.repo.createChannel({
      name: 'SecretEmbedUpstream',
      providerPreset: 'custom-openai',
      protocols: ['openai-embeddings'],
      baseUrl: upstream.baseUrl,
      apiKey: upstreamSecret,
      models: ['text-embedding-3-small'],
      sourceType: 'official_payg',
    });
    env.repo.createChannel({
      name: 'SecretRerankUpstream',
      providerPreset: 'custom-openai',
      protocols: ['openai-rerank'],
      baseUrl: upstream.baseUrl,
      apiKey: upstreamSecret,
      models: ['bge-reranker-v2-m3'],
      sourceType: 'official_payg',
    });
    env.repo.createChannel({
      name: 'SecretImagesUpstream',
      providerPreset: 'custom-openai',
      protocols: ['openai-images'],
      baseUrl: upstream.baseUrl,
      apiKey: upstreamSecret,
      models: ['gpt-image-1'],
      sourceType: 'official_payg',
    });

    const endpoints: Array<{ path: string; body: Record<string, unknown> }> = [
      {
        path: '/v1/embeddings',
        body: { model: 'text-embedding-3-small', input: 'hello world' },
      },
      {
        path: '/v1/rerank',
        body: {
          model: 'bge-reranker-v2-m3',
          query: 'flash studio',
          documents: ['doc a', 'doc b'],
        },
      },
      {
        path: '/v1/images/generations',
        body: { model: 'gpt-image-1', prompt: 'a warm paper desk' },
      },
    ];

    for (const ep of endpoints) {
      const res = await env.app.request(`http://127.0.0.1${ep.path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyerKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(ep.body),
      });
      expect(res.status, `${ep.path} status`).toBe(400);
      expect(res.headers.get('x-flash-studio-channel')).toBeNull();
      expect(res.headers.get('x-flash-studio-request-id')).toBeTruthy();

      const rawBody = await res.text();
      expect(rawBody, `${ep.path} no secret key`).not.toContain(upstreamSecret);
      expect(rawBody, `${ep.path} no internal url`).not.toContain(
        'internal-gpu.corp',
      );
      expect(rawBody, `${ep.path} no private ip`).not.toContain('10.20.30.40');
      expect(rawBody, `${ep.path} no raw upstream baseUrl`).not.toContain(
        upstream.baseUrl,
      );

      const parsed = JSON.parse(rawBody) as {
        error: {
          message: string;
          type: string;
          code: string;
          flash_guide?: { code: string; title: string; actions: string[] };
        };
      };
      expect(parsed.error).toBeDefined();
      expect(parsed.error.type).toBe('invalid_request_error');
      expect(parsed.error.code).toBe('invalid_request_error');
      expect(parsed.error.message).toContain('[redacted-url]');
      expect(parsed.error.message).toContain('[redacted-host]');
      expect(parsed.error.message).toContain('[REDACTED_KEY]');
      expect(parsed.error.flash_guide?.code).toBe(
        'err_payload_too_large_or_context_overflow',
      );
      expect(parsed.error.flash_guide?.actions.length).toBeGreaterThan(0);
    }
  });

  it('P1-R3: cleans plaintext flash-studio.ps1 / flash-studio.env across all 3 rollback branches for codex, gemini-cli, and goose on Windows and Unix (Node & Python)', async () => {
    const env = createHarness();
    const targetClients = ['codex', 'gemini-cli', 'goose'] as const;

    // 1. Windows PowerShell (?os=win) script structure check across all 3 clients & 3 branches
    for (const client of targetClients) {
      const res = await env.app.request(
        `http://127.0.0.1/setup/${client}/rollback?os=win`,
      );
      expect(res.status, `win rollback ${client}`).toBe(200);
      const ps1 = await res.text();
      expect(ps1).toContain("if ($Client -in @('codex', 'gemini-cli', 'goose'))");
      expect(ps1).toContain("$EnvFile = Join-Path $Dir 'flash-studio.ps1'");
      expect(ps1).toContain('Remove-Item -LiteralPath $EnvFile -Force');
      // Must call Remove-FlashEnvScript in all 3 branches: .bak restore, target-missing early exit, in-place strip
      const callCount = (ps1.match(/^\s*Remove-FlashEnvScript\s*$/gm) ?? [])
        .length;
      expect(callCount, `win rollback ${client} branch calls`).toBe(3);
    }

    // 2. Unix rollback execution: test Node runner AND Python3 fallback across all 3 clients x 3 branches
    let hasPython3 = false;
    try {
      execFileSync('python3', ['--version'], { stdio: 'pipe' });
      hasPython3 = true;
    } catch {
      hasPython3 = false;
    }
    const runners: Array<'node' | 'python'> = hasPython3
      ? ['node', 'python']
      : ['node'];

    for (const client of targetClients) {
      const res = await env.app.request(
        `http://127.0.0.1/setup/${client}/rollback`,
      );
      expect(res.status, `unix rollback ${client}`).toBe(200);
      const baseScript = await res.text();

      for (const runner of runners) {
        const script =
          runner === 'python'
            ? baseScript.replace('command -v node >/dev/null 2>&1', 'false')
            : baseScript;

        const resolvePaths = (root: string) => {
          const xdg = path.join(root, '.config');
          if (client === 'codex') {
            const dir = path.join(root, '.codex');
            return { dir, target: path.join(dir, 'config.toml'), xdg };
          }
          if (client === 'gemini-cli') {
            const dir = path.join(root, '.gemini');
            return { dir, target: path.join(dir, '.env'), xdg };
          }
          const dir = path.join(xdg, 'goose');
          return { dir, target: path.join(dir, 'config.yaml'), xdg };
        };

        // Branch 1: .bak exists -> restore .bak AND delete flash-studio.env
        {
          const home = createTempDir(`rb-${client}-${runner}-b1-`);
          const { dir, target, xdg } = resolvePaths(home);
          fs.mkdirSync(dir, { recursive: true });
          const originalContent = '# original user config\nkeep = true\n';
          fs.writeFileSync(
            path.join(dir, `${path.basename(target)}.bak.1700000001`),
            originalContent,
            'utf8',
          );
          fs.writeFileSync(target, '# modified by flash studio\n', 'utf8');
          const envFile = path.join(dir, 'flash-studio.env');
          fs.writeFileSync(envFile, "export SECRET_KEY='fs-sk-secret'\n", 'utf8');

          execFileSync('sh', ['-c', script], {
            env: {
              ...process.env,
              HOME: home,
              XDG_CONFIG_HOME: xdg,
              CODEX_HOME: path.join(home, '.codex'),
            },
            stdio: 'pipe',
          });
          expect(fs.readFileSync(target, 'utf8')).toBe(originalContent);
          expect(
            fs.existsSync(envFile),
            `${client}/${runner}/branch1 env removed`,
          ).toBe(false);
        }

        // Branch 2: no .bak AND target missing (early-exit) -> still delete flash-studio.env
        {
          const home = createTempDir(`rb-${client}-${runner}-b2-`);
          const { dir, xdg } = resolvePaths(home);
          fs.mkdirSync(dir, { recursive: true });
          const envFile = path.join(dir, 'flash-studio.env');
          fs.writeFileSync(envFile, "export SECRET_KEY='fs-sk-secret'\n", 'utf8');

          execFileSync('sh', ['-c', script], {
            env: {
              ...process.env,
              HOME: home,
              XDG_CONFIG_HOME: xdg,
              CODEX_HOME: path.join(home, '.codex'),
            },
            stdio: 'pipe',
          });
          expect(
            fs.existsSync(envFile),
            `${client}/${runner}/branch2 env removed`,
          ).toBe(false);
        }

        // Branch 3: no .bak AND target exists (in-place strip) -> strip block AND delete flash-studio.env
        {
          const home = createTempDir(`rb-${client}-${runner}-b3-`);
          const { dir, target, xdg } = resolvePaths(home);
          fs.mkdirSync(dir, { recursive: true });
          const injected = [
            'USER_KEEP=1',
            '',
            '# >>> flash-studio >>>',
            'FLASH_INJECTED=1',
            '# <<< flash-studio <<<',
            '',
          ].join('\n');
          fs.writeFileSync(target, injected, 'utf8');
          const envFile = path.join(dir, 'flash-studio.env');
          fs.writeFileSync(envFile, "export SECRET_KEY='fs-sk-secret'\n", 'utf8');

          execFileSync('sh', ['-c', script], {
            env: {
              ...process.env,
              HOME: home,
              XDG_CONFIG_HOME: xdg,
              CODEX_HOME: path.join(home, '.codex'),
            },
            stdio: 'pipe',
          });
          const after = fs.readFileSync(target, 'utf8');
          expect(after).toContain('USER_KEEP=1');
          expect(after).not.toContain('FLASH_INJECTED=1');
          expect(
            fs.existsSync(envFile),
            `${client}/${runner}/branch3 env removed`,
          ).toBe(false);
        }
      }
    }
  });

  it('P2: fuses live runtime latency in routing-phase, gates immutable caching to hashed /assets/*, prevents hidden-reasoning BPE overcount, and binds createApp deadLetterPath', async () => {
    // 1. P2-2: static-files.ts immutable cache only for hashed Vite /assets/* files
    const webDir = createTempDir('flash-r2-web-');
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!doctype html><div id="root"></div>',
      'utf8',
    );
    fs.writeFileSync(
      path.join(webDir, 'assets', 'theme-init.js'),
      'window.__flashTheme = "warm";',
      'utf8',
    );
    fs.writeFileSync(
      path.join(webDir, 'assets', 'index-AbCd1234.js'),
      'console.log("hashed-bundle");',
      'utf8',
    );

    // 2. P2-3b: createApp binds db.deadLetterPath to config.dataDir even for :memory: DB
    const env = createHarness({ webDistDir: webDir, useMemoryDb: true });
    expect(env.db.getDeadLetterPath()).toBe(
      resolveDeadLetterPath(env.config.dataDir),
    );

    const themeRes = await env.app.request('http://127.0.0.1/assets/theme-init.js');
    expect(themeRes.status).toBe(200);
    expect(themeRes.headers.get('cache-control')).toBe('no-cache');
    const themeEtag = themeRes.headers.get('etag');
    expect(themeEtag).toBeTruthy();
    const theme304 = await env.app.request(
      'http://127.0.0.1/assets/theme-init.js',
      { headers: { 'if-none-match': themeEtag! } },
    );
    expect(theme304.status).toBe(304);
    expect(theme304.headers.get('cache-control')).toBe('no-cache');

    const hashedRes = await env.app.request(
      'http://127.0.0.1/assets/index-AbCd1234.js',
    );
    expect(hashedRes.status).toBe(200);
    expect(hashedRes.headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );

    // 3. P2-3a: me-stats.ts does not inflate bpeSavedTokens / bpeSavedCny when hidden reasoning model has settledOut > platOut
    const walletA = env.repo.createMember({
      name: 'HiddenReasoningOnlyWallet',
      totalCostLimitCny: 100,
    });
    const userA = await env.identity.createUser({
      username: 'hidden_reasoning_only',
      displayName: 'Hidden Reasoning Only',
      role: 'user',
      walletMemberId: walletA.id,
      passwordHash: await hashPassword('UserPass!2026'),
    });
    const { record: keyA } = env.repo.createApiKey({
      name: 'Hidden Reasoning Key A',
      memberId: walletA.id,
      ownerUserId: userA.id,
    });

    const walletB = env.repo.createMember({
      name: 'HiddenReasoningWithClampedInWallet',
      totalCostLimitCny: 100,
    });
    const userB = await env.identity.createUser({
      username: 'hidden_reasoning_mixed',
      displayName: 'Hidden Reasoning Mixed',
      role: 'user',
      walletMemberId: walletB.id,
      passwordHash: await hashPassword('UserPass!2026'),
    });
    const { record: keyB } = env.repo.createApiKey({
      name: 'Hidden Reasoning Key B',
      memberId: walletB.id,
      ownerUserId: userB.id,
    });

    const ch = env.repo.createChannel({
      name: 'O3OfficialChannel',
      providerPreset: 'custom-openai',
      protocols: ['openai-chat'],
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-o3-test-0001',
      models: ['o3'],
      sourceType: 'official_payg',
    });

    const nowMs = Date.now() - 60_000;
    // User A: o3 with settledOut (5000) >> platOut (100), input = 0 -> must NOT report 4900 saved tokens!
    env.db.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, client_protocol, upstream_protocol,
          translated, request_model, upstream_model, stream, status_code, outcome,
          attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens,
          cache_write_tokens, output_tokens, request_units, platform_input_tokens,
          platform_output_tokens, usage_audit_status, cost_cny, error_summary, attempt_trace_json
        ) VALUES (?, ?, ?, ?, 'openai-chat', 'openai-chat', 0, 'o3', 'o3',
          0, 200, 'success', 1, 0, 500, 1500, 0, 0, 0, 5000, 1,
          0, 100, 'clamped_drift', 0.5, '', '[]')`,
      )
      .run('req_o3_hidden_only', nowMs, keyA.id, ch.id);

    // User B: o3 with input clamped (1000 == 1000) AND hidden reasoning settledOut (5000) > platOut (100)
    // Must only estimate from input (1000 * 12% = 120), NEVER adding 5000 - 100 = 4900 output tokens!
    env.db.raw
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, client_protocol, upstream_protocol,
          translated, request_model, upstream_model, stream, status_code, outcome,
          attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens,
          cache_write_tokens, output_tokens, request_units, platform_input_tokens,
          platform_output_tokens, usage_audit_status, cost_cny, error_summary, attempt_trace_json
        ) VALUES (?, ?, ?, ?, 'openai-chat', 'openai-chat', 0, 'o3', 'o3',
          0, 200, 'success', 1, 0, 500, 1500, 1000, 0, 0, 5000, 1,
          1000, 100, 'clamped_drift', 0.5, '', '[]')`,
      )
      .run('req_o3_hidden_mixed', nowMs, keyB.id, ch.id);

    const sessionA = env.identity.createSession({ userId: userA.id });
    const statsARes = await env.app.request(
      'http://127.0.0.1/api/me/stats?days=7',
      {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionA.rawToken}` },
      },
    );
    expect(statsARes.status).toBe(200);
    const statsA = (await statsARes.json()) as {
      savings: {
        bpeSavedTokens: number;
        bpeSavedCny: number;
        bpeClampedCount: number;
      };
    };
    expect(statsA.savings.bpeClampedCount).toBe(1);
    expect(statsA.savings.bpeSavedTokens).toBe(0);
    expect(statsA.savings.bpeSavedCny).toBe(0);

    const sessionB = env.identity.createSession({ userId: userB.id });
    const statsBRes = await env.app.request(
      'http://127.0.0.1/api/me/stats?days=7',
      {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionB.rawToken}` },
      },
    );
    expect(statsBRes.status).toBe(200);
    const statsB = (await statsBRes.json()) as {
      savings: {
        bpeSavedTokens: number;
        bpeSavedCny: number;
        bpeClampedCount: number;
      };
    };
    expect(statsB.savings.bpeClampedCount).toBe(1);
    expect(statsB.savings.bpeSavedTokens).toBe(120);
    expect(statsB.savings.bpeSavedTokens).toBeLessThan(500);

    // 4. P2-1: routing-phase passes { runtime: deps.runtime } to buildCostQualityStats so live latency drives selection
    const slowUpstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-slow',
          object: 'chat.completion',
          model: 'cq-live-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'from-slow' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
    const fastUpstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fast',
          object: 'chat.completion',
          model: 'cq-live-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'from-fast' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });

    const cqEnv = createHarness();
    const chSlow = cqEnv.repo.createChannel({
      name: 'CQ-Channel-A',
      providerPreset: 'custom-openai',
      protocols: ['openai-chat'],
      baseUrl: slowUpstream.baseUrl,
      apiKey: 'sk-cq-a-0001',
      models: ['cq-live-model'],
      priority: 10,
      sourceType: 'official_payg',
    });
    const chFast = cqEnv.repo.createChannel({
      name: 'CQ-Channel-B',
      providerPreset: 'custom-openai',
      protocols: ['openai-chat'],
      baseUrl: fastUpstream.baseUrl,
      apiKey: 'sk-cq-b-0002',
      models: ['cq-live-model'],
      priority: 10,
      sourceType: 'official_payg',
    });
    // Seed identical hourly_stats so ONLY live runtime latency distinguishes them
    const hourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const dateKey = new Date(hourStart).toISOString().slice(0, 10);
    const insertHourly = cqEnv.db.raw.prepare(
      `INSERT INTO hourly_stats (
        hour_start_ms, date_key, channel_id, request_model, upstream_model,
        requests, success_requests, input_tokens, output_tokens, cache_read_tokens,
        cost_cny, ttft_sum_ms, ttft_count
      ) VALUES (?, ?, ?, 'cq-live-model', 'cq-live-model', 50, 50, 5000, 2500, 0, 1.0, 25000, 50)`,
    );
    insertHourly.run(hourStart, dateKey, chSlow.id);
    insertHourly.run(hourStart, dateKey, chFast.id);

    // Feed live latency into RuntimeState: chSlow = 3500ms, chFast = 120ms
    const sampleNow = Date.now();
    for (let i = 0; i < 6; i++) {
      cqEnv.runtime.recordChannelLatency(chSlow.id, 3500, sampleNow);
      cqEnv.runtime.recordChannelLatency(chFast.id, 120, sampleNow);
    }

    cqEnv.db.updateSystemSettings({
      costQualityRouting: {
        enabled: true,
        priceWeight: 0,
        latencyWeight: 1,
        reliabilityWeight: 0,
      },
    });

    const { plaintextKey: cqKey } = cqEnv.repo.createApiKey({
      name: 'CQ Routing Test Key',
    });
    const cqRes = await cqEnv.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cqKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'cq-live-model',
          messages: [{ role: 'user', content: 'ping' }],
        }),
      },
    );
    expect(cqRes.status).toBe(200);
    const cqJson = (await cqRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(cqJson.choices[0]?.message.content).toBe('from-fast');
    expect(fastUpstream.hits()).toBe(1);
    expect(slowUpstream.hits()).toBe(0);
  });
});
