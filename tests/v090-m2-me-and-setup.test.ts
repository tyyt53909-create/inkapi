import {
  clearTestLoopbackOrigins as __clearMockOrigins,
  registerTestLoopbackOrigin as __registerMockOrigin,
} from '../server/core/ssrf.js';
function __regMockOrigin(origin: string): string {
  __registerMockOrigin(origin);
  return origin;
}
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { RedeemRepository } from '../server/db/redeem-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase, LATEST_SCHEMA_VERSION } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: Array<{ close: (cb?: () => void) => void }> = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(prefix = 'flash-studio-v090-m2-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockUpstream(): Promise<{ baseUrl: string }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-m2',
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
      }),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to get mock upstream port');
  }
  return { baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`) };
}

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  const match = raw.match(/flash_studio_session=[^;]+/);
  if (!match) {
    throw new Error(`Expected session cookie in set-cookie: ${raw}`);
  }
  return match[0];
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
    merchantOnboarding: 'approval',
    featureFlags: {
      multiHopResale: true,
      merchantSelfService: true,
      fraudArbitration3x: true,
      publicMarket: true,
    },
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const ledger = new LedgerRepository(db);
  const redeem = new RedeemRepository(db);
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    identity,
    redeem,
    runtime,
    startedAt: Date.now(),
  });
  return { config, db, repo, identity, ledger, redeem, runtime, app };
}

afterEach(async () => {
  __clearMockOrigins();
  await Promise.all(
    openServers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
        }),
    ),
  );
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.9.0 M2: self-service /api/me/*, invite registration, redeem codes & /setup/:client scripts', () => {
  it('supports closed/invite/open registration modes, redeem code top-up, and balanced user ledger statement', async () => {
    const { app, ledger } = setupGateway();

    // 1. Default registrationMode is 'closed'
    const status0 = await (await app.request('/api/auth/status')).json();
    expect(status0.registrationMode).toBe('closed');

    const blockedReg = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'new_user', password: 'password123' }),
    });
    expect(blockedReg.status).toBe(403);

    // 2. Operator enables 'invite' registration + sets rechargeNotice + creates invite & credit codes
    const patchSettings = await app.request('http://127.0.0.1/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        registrationMode: 'invite',
        rechargeNotice: '内部成员可在飞书群联系 @管理员 领取积分兑换码',
      }),
    });
    expect(patchSettings.status).toBe(200);

    const createInviteRes = await app.request(
      'http://127.0.0.1/api/redeem-codes',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'invite',
          creditCny: 15,
          maxUses: 1,
          note: '内测体验邀请码',
        }),
      },
    );
    expect(createInviteRes.status).toBe(201);
    const inviteCode = (await createInviteRes.json()).codes[0].code as string;

    const createCreditsRes = await app.request(
      'http://127.0.0.1/api/redeem-codes',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'credits',
          creditCny: 30,
          maxUses: 1,
          note: '月度补充包',
        }),
      },
    );
    expect(createCreditsRes.status).toBe(201);
    const creditCode = (await createCreditsRes.json()).codes[0].code as string;

    // 3. Registering with wrong code fails (404); registering with valid invite code succeeds & auto-logs in
    const badReg = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'lin_dev',
        displayName: '小林',
        password: 'password123',
        inviteCode: 'INV-WRONG-0000',
      }),
    });
    expect(badReg.status).toBe(404);

    const okReg = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'lin_dev',
        displayName: '小林',
        password: 'password123',
        inviteCode,
      }),
    });
    expect(okReg.status).toBe(201);
    const cookie = extractSessionCookie(okReg);
    const regJson = await okReg.json();
    expect(regJson.user.role).toBe('user');
    expect(regJson.grantedCreditCny).toBe(15);

    // Reusing exhausted single-use invite code returns 410
    const reuseInvite = await app.request(
      'http://127.0.0.1/api/auth/register',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'lin_dev_2',
          password: 'password123',
          inviteCode,
        }),
      },
    );
    expect(reuseInvite.status).toBe(410);

    // 4. Logged-in user inspects /api/me and redeems credit code
    const me1 = await (
      await app.request('http://127.0.0.1/api/me', {
        headers: { cookie },
      })
    ).json();
    expect(me1.user.displayName).toBe('小林');
    expect(me1.wallet.spendableCny).toBe(15);
    expect(me1.rechargeNotice).toBe(
      '内部成员可在飞书群联系 @管理员 领取积分兑换码',
    );

    // Normal user is strictly forbidden (403) from operator redeem-codes endpoint
    const userTryAdminCodes = await app.request(
      'http://127.0.0.1/api/redeem-codes',
      {
        headers: { cookie },
      },
    );
    expect(userTryAdminCodes.status).toBe(403);

    const redeemRes = await app.request('http://127.0.0.1/api/me/redeem', {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ code: creditCode }),
    });
    expect(redeemRes.status).toBe(200);
    const redeemJson = await redeemRes.json();
    expect(redeemJson.creditCny).toBe(30);
    expect(redeemJson.wallet.spendableCny).toBe(45);

    const userLedger = await (
      await app.request('http://127.0.0.1/api/me/ledger', {
        headers: { cookie },
      })
    ).json();
    expect(userLedger.total).toBe(2);
    expect(userLedger.items.map((x: { amountCny: number }) => x.amountCny)).toEqual([
      30,
      15,
    ]);
    expect(ledger.getSummary().totals.netBalanceCny).toBe(0);
  });

  it('strictly isolates self-service keys, logs & ledger across teammates sharing a wallet and blocks privilege escalation', async () => {
    const { app, repo, identity } = setupGateway();
    const upstream = await startMockUpstream();

    repo.createChannel({
      name: 'Secret-Operator-Channel-99',
      providerPreset: 'deepseek-official',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-upstream',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      sourceType: 'official_payg',
    });

    // Shared team wallet bound to both alice and bob
    const sharedWallet = repo.createMember({
      name: 'Frontend Team Shared Wallet',
      totalCostLimitCny: 100,
      enforceTotalCostLimit: true,
    });
    await identity.createUser({
      username: 'alice',
      password: 'password123',
      walletMemberId: sharedWallet.id,
    });
    await identity.createUser({
      username: 'bob',
      password: 'password123',
      walletMemberId: sharedWallet.id,
    });

    const aliceCookie = extractSessionCookie(
      await app.request('http://127.0.0.1/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'password123' }),
      }),
    );
    const bobCookie = extractSessionCookie(
      await app.request('http://127.0.0.1/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'bob', password: 'password123' }),
      }),
    );

    // Alice tries smuggling priceMultiplier=0.01, exposeUpstreamQuota=true, memberId=fake
    const aliceCreateKey = await app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: {
        cookie: aliceCookie,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Alice MacBook',
        priceMultiplier: 0.01,
        exposeUpstreamQuota: true,
        memberId: 'mem_hacked',
        ownerUserId: 'usr_admin',
        allowedSourceTypes: ['official_payg'],
      }),
    });
    expect(aliceCreateKey.status).toBe(201);
    const aliceKeyJson = await aliceCreateKey.json();
    expect(aliceKeyJson.key.priceMultiplier).toBe(1);
    expect(aliceKeyJson.key.exposeUpstreamQuota).toBe(false);
    expect(aliceKeyJson.key.memberId).toBe(sharedWallet.id);
    expect(aliceKeyJson.key.allowedSourceTypes).toEqual(['official_payg']);
    const alicePlainKey = aliceKeyJson.plaintextKey as string;

    const bobCreateKey = await app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: {
        cookie: bobCookie,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Bob Workstation' }),
    });
    expect(bobCreateKey.status).toBe(201);
    const bobKeyJson = await bobCreateKey.json();
    const bobKeyId = bobKeyJson.key.id as string;
    const bobPlainKey = bobKeyJson.plaintextKey as string;

    // Cross-user IDOR attempts must all fail with 404
    const aliceKeysList = await (
      await app.request('http://127.0.0.1/api/me/keys', {
        headers: { cookie: aliceCookie },
      })
    ).json();
    expect(aliceKeysList.keys).toHaveLength(1);
    expect(aliceKeysList.keys[0].name).toBe('Alice MacBook');

    const alicePatchBob = await app.request(
      `http://127.0.0.1/api/me/keys/${bobKeyId}`,
      {
        method: 'PATCH',
        headers: {
          cookie: aliceCookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(alicePatchBob.status).toBe(404);

    const aliceDelBob = await app.request(
      `http://127.0.0.1/api/me/keys/${bobKeyId}`,
      {
        method: 'DELETE',
        headers: { cookie: aliceCookie },
      },
    );
    expect(aliceDelBob.status).toBe(404);

    // Both Alice and Bob send proxy requests
    const rAlice = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alicePlainKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'alice task' }],
      }),
    });
    expect(rAlice.status).toBe(200);

    const rBob = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bobPlainKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'bob task' }],
      }),
    });
    expect(rBob.status).toBe(200);

    // Alice's /api/me/logs and /api/me/ledger ONLY show Alice's own request, never Bob's!
    const aliceLogs = await (
      await app.request('http://127.0.0.1/api/me/logs', {
        headers: { cookie: aliceCookie },
      })
    ).json();
    expect(aliceLogs.total).toBe(1);
    expect(aliceLogs.items[0].apiKeyName).toBe('Alice MacBook');
    expect(aliceLogs.items[0].sourceType).toBe('official_payg');
    expect(aliceLogs.items[0].channelName).toBeUndefined();

    const aliceLedger = await (
      await app.request('http://127.0.0.1/api/me/ledger', {
        headers: { cookie: aliceCookie },
      })
    ).json();
    expect(aliceLedger.total).toBe(2);
    expect(aliceLedger.items[0].requestId).toBe(aliceLogs.items[0].id);
    expect(aliceLedger.items[1].kind).toBe('adjust');

    // Operator endpoints remain 403 for Alice
    for (const adminPath of [
      '/api/keys',
      '/api/members',
      '/api/logs',
      '/api/ledger',
      '/api/settings',
    ]) {
      const res = await app.request(`http://127.0.0.1${adminPath}`, {
        headers: { cookie: aliceCookie },
      });
      expect(res.status).toBe(403);
    }
  });

  it('executes /setup/claude-code, /setup/opencode, and /setup/codex scripts end-to-end with backup, non-destructive merge, 0600 perms & injection safety', async () => {
    const { app, repo } = setupGateway();
    const upstream = await startMockUpstream();

    repo.createChannel({
      name: 'Setup-Verify-Channel',
      providerPreset: 'deepseek-official',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-up',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat', 'openai-responses', 'anthropic'],
      tier: 1,
      sourceType: 'official_payg',
    });

    const { plaintextKey } = repo.createApiKey({
      name: 'Setup CLI Key',
    });

    // Host real HTTP server for live curl connectivity check inside setup scripts
    const liveServer = serve({
      fetch: app.fetch,
      hostname: '127.0.0.1',
      port: 0,
    });
    openServers.push(liveServer);
    const addr = await new Promise<{ port: number }>((resolve) => {
      liveServer.on('listening', () => {
        const a = liveServer.address();
        if (a && typeof a !== 'string') resolve({ port: a.port });
      });
    });
    const origin = __regMockOrigin(`http://127.0.0.1:${addr.port}`);

    // Verify hostile Host header cannot inject shell commands
    const hostileRes = await app.request('http://127.0.0.1/setup/claude-code', {
      headers: {
        host: 'evil.example.com"; echo INJECTED #',
      },
    });
    expect(hostileRes.status).toBe(200);
    const hostileScript = await hostileRes.text();
    expect(hostileScript).not.toContain('INJECTED');
    expect(hostileScript).toContain("export FLASH_ORIGIN='http://127.0.0.1'");

    // Prepare isolated fake HOME with pre-existing configs to verify backup & non-destructive merge
    const fakeHome = createTempDir('flash-fake-home-');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify(
        {
          mcpServers: { github: { command: 'npx', args: ['gh-mcp'] } },
          env: { KEEP_EXISTING_VAR: 'yes' },
        },
        null,
        2,
      ),
    );

    fs.mkdirSync(path.join(fakeHome, '.config', 'opencode'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fakeHome, '.config', 'opencode', 'opencode.json'),
      JSON.stringify(
        {
          provider: {
            'local-ollama': { options: { baseURL: 'http://localhost:11434/v1' } },
          },
        },
        null,
        2,
      ),
    );

    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.codex', 'config.toml'),
      [
        'model = "gpt-5-codex"',
        'approval_policy = "on-request"',
        '',
        '[profiles.work]',
        'model_provider = "openai"',
        '',
      ].join('\n'),
    );

    for (const client of ['claude-code', 'opencode', 'codex'] as const) {
      const scriptRes = await fetch(`${origin}/setup/${client}`);
      expect(scriptRes.status).toBe(200);
      const scriptText = await scriptRes.text();

      const { stdout: out } = await execFileAsync(
        '/bin/sh',
        ['-c', scriptText],
        {
          env: {
            ...process.env,
            HOME: fakeHome,
            FLASH_KEY: plaintextKey,
          },
          encoding: 'utf8',
        },
      );
      expect(out).toContain('已备份原配置');
      expect(out).toContain('Flash Studio 网关连通性验证通过');
    }

    // 1. Verify Claude Code settings.json preserved mcpServers & KEEP_EXISTING_VAR and has 0600 mode
    const claudePath = path.join(fakeHome, '.claude', 'settings.json');
    const claudeJson = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
    expect(claudeJson.mcpServers.github.command).toBe('npx');
    expect(claudeJson.env.KEEP_EXISTING_VAR).toBe('yes');
    expect(claudeJson.env.ANTHROPIC_BASE_URL).toBe(origin);
    expect(claudeJson.env.ANTHROPIC_AUTH_TOKEN).toBe(plaintextKey);
    expect(fs.statSync(claudePath).mode & 0o777).toBe(0o600);
    expect(
      fs
        .readdirSync(path.join(fakeHome, '.claude'))
        .some((f) => f.startsWith('settings.json.bak.')),
    ).toBe(true);

    // 2. Verify OpenCode preserved local-ollama and configured flash-studio
    const opencodePath = path.join(
      fakeHome,
      '.config',
      'opencode',
      'opencode.json',
    );
    const opencodeJson = JSON.parse(fs.readFileSync(opencodePath, 'utf8'));
    expect(opencodeJson.provider['local-ollama']).toBeDefined();
    expect(opencodeJson.provider['flash-studio'].options.baseURL).toBe(
      `${origin}/v1`,
    );
    expect(opencodeJson.provider['flash-studio'].options.apiKey).toBe(
      plaintextKey,
    );
    expect(fs.statSync(opencodePath).mode & 0o777).toBe(0o600);

    // 3. Verify Codex preserved approval_policy & [profiles.work], avoided duplicate top-level model keys, and supports re-run model switching
    const codexConfigPath = path.join(fakeHome, '.codex', 'config.toml');
    const codexToml = fs.readFileSync(codexConfigPath, 'utf8');
    expect(codexToml).toContain('approval_policy = "on-request"');
    expect(codexToml).toContain('[profiles.work]\nmodel_provider = "openai"');
    expect(codexToml).toContain('[model_providers.flash_studio]');
    expect(codexToml).toContain(`base_url = "${origin}/v1"`);
    const topSectionBeforeTable = codexToml.split(/^\s*\[/m)[0] ?? '';
    expect(topSectionBeforeTable.match(/^\s*model\s*=/gm)?.length).toBe(1);
    expect(
      topSectionBeforeTable.match(/^\s*model_provider\s*=/gm)?.length,
    ).toBe(1);

    // Re-run /setup/codex with custom FLASH_MODEL -> updates top-level model cleanly without duplicating keys
    const codexScript2 = await (await fetch(`${origin}/setup/codex`)).text();
    await execFileAsync('/bin/sh', ['-c', codexScript2], {
      env: {
        ...process.env,
        HOME: fakeHome,
        FLASH_KEY: plaintextKey,
        FLASH_MODEL: 'claude-sonnet-4-6',
      },
      encoding: 'utf8',
    });
    const codexTomlAfter = fs.readFileSync(codexConfigPath, 'utf8');
    const topAfter = codexTomlAfter.split(/^\s*\[/m)[0] ?? '';
    expect(topAfter.match(/^\s*model\s*=/gm)?.length).toBe(1);
    expect(topAfter).toContain('model = "claude-sonnet-4-6"');

    const codexEnv = fs.readFileSync(
      path.join(fakeHome, '.codex', 'flash-studio.env'),
      'utf8',
    );
    expect(codexEnv).toContain(`export FLASH_STUDIO_API_KEY='${plaintextKey}'`);
  });

  it('closes security & ledger edge cases: wallet rebind/unbind/delete isolation, user deletion key revocation, shared-wallet privacy/dedup, micro-CNY adjustments & concurrent auth limiter', async () => {
    const { app, db, repo, identity, ledger, redeem } = setupGateway();
    const upstream = await startMockUpstream();

    const mchOwner = await identity.createUser({
      username: 'mch_teammate',
      password: 'password-123',
      role: 'user',
    });
    const sharedTeamWallet = repo.createMember({
      name: 'Shared R&D Wallet',
      totalCostLimitCny: 20,
      enforceTotalCostLimit: true,
    });
    identity.updateUser(mchOwner.id, { walletMemberId: sharedTeamWallet.id });
    const teamMerchant = identity.createMerchant({
      ownerUserId: mchOwner.id,
      name: 'Teammate Merchant',
      commissionRate: 0.1,
      requiredDepositCny: 0,
    });

    repo.createChannel({
      name: 'Internal-Secret-Node-09',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-up',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
      ownerMerchantId: teamMerchant.id,
      tier: 1,
    });

    const alice = await identity.createUser({
      username: 'alice_sec',
      password: 'password-123',
      role: 'user',
      walletMemberId: sharedTeamWallet.id,
    });

    const loginUser = async (username: string) => {
      const r = await app.request('http://127.0.0.1/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'password-123' }),
      });
      expect(r.status).toBe(200);
      return extractSessionCookie(r);
    };

    const aliceCookie = await loginUser('alice_sec');
    const mchCookie = await loginUser('mch_teammate');

    // P1-2: Operator creating a key on a 2-user shared wallet must NOT auto-assign ownerUserId to a normal user
    const opSharedKeyRes = await app.request('http://127.0.0.1/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Team CI Bot',
        memberId: sharedTeamWallet.id,
      }),
    });
    expect(opSharedKeyRes.status).toBe(201);
    const opSharedKeyJson = await opSharedKeyRes.json();
    const adminUser = identity.getUserByUsername('admin')!;
    expect(opSharedKeyJson.key.ownerUserId).toBe(adminUser.id);

    // P1-1: Multi-use redeem code cannot be redeemed twice onto the same shared wallet, and note is masked
    const [multiCode] = redeem.createCodes({
      kind: 'credits',
      code: 'FS-TEAM-SECRET99',
      creditCny: 5,
      maxUses: 5,
    });
    const aliceRedeem1 = await app.request('http://127.0.0.1/api/me/redeem', {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ code: multiCode!.code }),
    });
    expect(aliceRedeem1.status).toBe(200);

    const teammateStackAttempt = await app.request(
      'http://127.0.0.1/api/me/redeem',
      {
        method: 'POST',
        headers: { cookie: mchCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ code: multiCode!.code }),
      },
    );
    expect(teammateStackAttempt.status).toBe(409);

    // Trigger merchant earning on sharedTeamWallet from an external buyer
    const externalBuyerKey = repo.createApiKey({ name: 'External Buyer' });
    const extCall = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${externalBuyerKey.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    expect(extCall.status).toBe(200);

    // P1-1: Non-merchant teammate Alice must NOT see mch_teammate's merchant_earning or unmasked redeem code
    const aliceLedger = await (
      await app.request('http://127.0.0.1/api/me/ledger', {
        headers: { cookie: aliceCookie },
      })
    ).json();
    expect(
      aliceLedger.items.some(
        (e: { kind: string }) => e.kind === 'merchant_earning',
      ),
    ).toBe(false);
    expect(JSON.stringify(aliceLedger)).not.toContain('FS-TEAM-SECRET99');
    expect(JSON.stringify(aliceLedger)).toContain('FS-TEAM***ET99');

    // Merchant owner teammate DOES see their own merchant_earning
    const mchLedger = await (
      await app.request('http://127.0.0.1/api/me/ledger', {
        headers: { cookie: mchCookie },
      })
    ).json();
    expect(
      mchLedger.items.some(
        (e: { kind: string }) => e.kind === 'merchant_earning',
      ),
    ).toBe(true);

    // P0-3: Alice creates self-service key with no sub-limit, then PATCHes totalCostLimitCny -> enforces hard cap!
    const createKeyRes = await app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alice CLI' }),
    });
    expect(createKeyRes.status).toBe(201);
    const { key: aliceKeyView, plaintextKey: alicePlain } =
      await createKeyRes.json();
    expect(aliceKeyView.enforceTotalCostLimit).toBe(false);

    const patchCapRes = await app.request(
      `http://127.0.0.1/api/me/keys/${aliceKeyView.id}`,
      {
        method: 'PATCH',
        headers: { cookie: aliceCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ totalCostLimitCny: 0 }),
      },
    );
    expect(patchCapRes.status).toBe(200);
    const patchedKeyView = (await patchCapRes.json()).key;
    expect(patchedKeyView.enforceTotalCostLimit).toBe(true);

    const cappedCall = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${alicePlain}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'blocked by cap' }],
        }),
      },
    );
    expect(cappedCall.status).toBe(429);

    // Lift per-key cap back to null so we can test wallet rebind/unbind/delete
    await app.request(`http://127.0.0.1/api/me/keys/${aliceKeyView.id}`, {
      method: 'PATCH',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ totalCostLimitCny: null }),
    });

    // P0-1a: Operator rebinds Alice to a 0-balance personal wallet -> Alice's key migrates to 0-balance wallet (429, never bills sharedTeamWallet!)
    const zeroWallet = repo.createMember({
      name: 'Alice Solo Zero Wallet',
      totalCostLimitCny: 0,
      enforceTotalCostLimit: true,
    });
    const rebindRes = await app.request(
      `http://127.0.0.1/api/users/${alice.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ walletMemberId: zeroWallet.id }),
      },
    );
    expect(rebindRes.status).toBe(200);
    expect(repo.getApiKeyById(aliceKeyView.id)?.memberId).toBe(zeroWallet.id);

    const afterRebindCall = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${alicePlain}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'cannot bill old team wallet' }],
        }),
      },
    );
    expect(afterRebindCall.status).toBe(429);

    // P0-1b: Deleting zeroWallet disables Alice's key AND prevents Alice from re-enabling it as an unlimited free key!
    const delWalletRes = await app.request(
      `http://127.0.0.1/api/members/${zeroWallet.id}`,
      { method: 'DELETE' },
    );
    expect(delWalletRes.status).toBe(200);
    expect(repo.getApiKeyById(aliceKeyView.id)?.enabled).toBe(false);

    const afterWalletDeleteCall = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${alicePlain}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'must not become free key' }],
        }),
      },
    );
    expect(afterWalletDeleteCall.status).toBe(401);

    const reenableAttempt = await app.request(
      `http://127.0.0.1/api/me/keys/${aliceKeyView.id}`,
      {
        method: 'PATCH',
        headers: { cookie: aliceCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      },
    );
    expect(reenableAttempt.status).toBe(400);

    // P1-3: Inject an upstream error log with internal channel/IP detail -> /api/me/logs sanitizes & blocks ?q= probing
    repo.insertRequestLog({
      apiKeyId: aliceKeyView.id,
      channelId: repo.listChannels()[0]!.id,
      clientProtocol: 'openai-chat',
      upstreamProtocol: 'openai-chat',
      translated: false,
      requestModel: 'deepseek-v4.1-flash',
      upstreamModel: 'deepseek-v4.1-flash',
      stream: false,
      statusCode: 502,
      outcome: 'error',
      attempts: 1,
      stickyHit: false,
      ttftMs: 12,
      durationMs: 15,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      errorSummary:
        'connect ECONNREFUSED 10.24.88.9:8000 on Internal-Secret-Node-09',
      attemptTrace: [],
    });

    const aliceLogs = await (
      await app.request('http://127.0.0.1/api/me/logs', {
        headers: { cookie: aliceCookie },
      })
    ).json();
    expect(JSON.stringify(aliceLogs)).not.toContain('10.24.88.9');
    expect(JSON.stringify(aliceLogs)).not.toContain('Internal-Secret-Node-09');

    const probeLogs = await (
      await app.request(
        'http://127.0.0.1/api/me/logs?q=Internal-Secret-Node-09',
        { headers: { cookie: aliceCookie } },
      )
    ).json();
    expect(probeLogs.total).toBe(0);

    // P0-2: Deleting a user account revokes/deletes all of their API keys immediately
    const tempWallet = repo.createMember({
      name: 'Temp User Wallet',
      totalCostLimitCny: 10,
    });
    await app.request(`http://127.0.0.1/api/users/${alice.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ walletMemberId: tempWallet.id }),
    });
    const aliceNewKeyRes = await app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: { cookie: aliceCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alice Key Before Delete' }),
    });
    const { key: aliceKey2, plaintextKey: alicePlain2 } =
      await aliceNewKeyRes.json();

    const delUserRes = await app.request(
      `http://127.0.0.1/api/users/${alice.id}`,
      { method: 'DELETE' },
    );
    expect(delUserRes.status).toBe(200);
    expect(repo.getApiKeyById(aliceKey2.id)).toBeUndefined();

    const deletedUserKeyCall = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${alicePlain2}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'deleted user' }],
        }),
      },
    );
    expect(deletedUserKeyCall.status).toBe(401);

    // P1-5: Micro-CNY precision preserved across creditWalletInTransaction + adjustMemberUsageWithRecord + zero-sum ledger
    const microWallet = repo.createMember({
      name: 'Micro Precision Wallet',
      totalCostLimitCny: 0.000123,
      enforceTotalCostLimit: true,
    });
    const adjRes = repo.adjustMemberUsageWithRecord(microWallet.id, {
      addTotalLimitCny: 10,
      note: '微元精度测试',
    });
    expect(adjRes?.member.totalCostLimitCny).toBe(10.000123);
    expect(adjRes?.adjustment?.deltaTotalLimitCny).toBe(10);
    expect(ledger.getSummary().totals.netBalanceCny).toBe(0);

    // P1-4: Concurrent burst of 12 bad logins from one IP cannot bypass the 8-attempt limiter
    const burstResponses = await Promise.all(
      Array.from({ length: 12 }, () =>
        app.request('http://127.0.0.1/api/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.77',
          },
          body: JSON.stringify({
            username: 'mch_teammate',
            password: 'wrong-password',
          }),
        }),
      ),
    );
    const statuses = burstResponses.map((r) => r.status);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(4);
    expect(db.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
  });
});
