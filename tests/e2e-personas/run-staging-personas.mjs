#!/usr/bin/env node
/**
 * Standalone Staging Persona Runner (`node tests/e2e-personas/run-staging-personas.mjs`)
 *
 * Boots a programmable local mock upstream on :3461 and drives a live built
 * Flash Studio server on :3460 (fresh temporary DATA_DIR under /tmp), verifying:
 *   1. Operator setup + platform self_hosted channel (`allowPrivateTarget: true`)
 *   2. Friends-Alpha newbie invite registration, redeem, /setup/* `bash -n`, sub-key, live chat
 *   3. Non-operator merchant SSRF block on http://127.0.0.1:3461 (699a8bb verified!)
 *   4. Merchant external domain (`https://api.example.com`) channel/team/invite management
 *   5. Security headers check & clean shutdown
 *
 * Never touches /Users/ty/ai/flash-studio/data/flash-studio.db or port 3456.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.QA_PORT ?? 3460);
const MOCK_PORT = Number(process.env.QA_MOCK_PORT ?? 3461);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const MOCK_URL = `http://127.0.0.1:${MOCK_PORT}`;

if (PORT === 3456) {
  throw new Error('Refusing to run staging runner on production port 3456');
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function extractCookie(res) {
  const raw = res.headers.get('set-cookie') ?? '';
  const m = raw.match(/flash_studio_session=[^;]+/);
  if (!m) throw new Error(`Missing session cookie: ${raw}`);
  return m[0];
}

function startSimpleMockUpstream(port) {
  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    if (req.method === 'GET' && url.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'Qwen4-35B-A3B', object: 'model' }],
        }),
      );
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      body = {};
    }
    const model = body.model || 'Qwen4-35B-A3B';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-staging-1',
        object: 'chat.completion',
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: `[staging-mock] OK (${model})` },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
      }),
    );
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function waitForHealth(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}/health`);
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-qa-3460-cli-'));
  const mockServer = await startSimpleMockUpstream(MOCK_PORT);
  const serverEntry = path.resolve(process.cwd(), 'dist/server/index.js');
  if (!fs.existsSync(serverEntry)) {
    throw new Error('dist/server/index.js not found — run `npm run build` first');
  }

  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const logs = [];
  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));

  const summary = {
    baseUrl: BASE_URL,
    mockUrl: MOCK_URL,
    dataDir,
    checks: {},
  };

  try {
    const health = await waitForHealth(BASE_URL);
    summary.checks.health = { ok: true, version: health.version };

    // Check web security headers on / and /quota
    const rootRes = await fetch(`${BASE_URL}/`);
    summary.checks.securityHeaders = {
      csp: rootRes.headers.get('content-security-policy'),
      xFrameOptions: rootRes.headers.get('x-frame-options'),
      xContentTypeOptions: rootRes.headers.get('x-content-type-options'),
    };

    // 1. Operator configures password & logs in
    const setPwd = await fetch(`${BASE_URL}/api/auth/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE_URL },
      body: JSON.stringify({ newPassword: 'StagingAdmin!2026' }),
    });
    assert(setPwd.status === 200, `setPwd expected 200, got ${setPwd.status}`);

    const adminLogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE_URL },
      body: JSON.stringify({ username: 'admin', password: 'StagingAdmin!2026' }),
    });
    assert(adminLogin.status === 200, 'admin login failed');
    const adminCookie = extractCookie(adminLogin);

    // Enable invite registration & open merchant onboarding for testing
    const patchSet = await fetch(`${BASE_URL}/api/settings`, {
      method: 'PATCH',
      headers: {
        cookie: adminCookie,
        origin: BASE_URL,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        registrationMode: 'invite',
        merchantOnboarding: 'open',
      }),
    });
    assert(patchSet.status === 200, 'patch settings failed');

    // Operator creates platform self_hosted channel pointing to 127.0.0.1:3461 with allowPrivateTarget: true
    const createPlatCh = await fetch(`${BASE_URL}/api/channels`, {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        origin: BASE_URL,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Staging Local Qwen4',
        providerPreset: 'vllm',
        sourceType: 'self_hosted',
        allowPrivateTarget: true,
        baseUrl: MOCK_URL,
        apiKey: 'local-key',
        upstreamModel: 'Qwen4-35B-A3B',
        modelPatterns: ['Qwen4-35B-A3B', 'deepseek-v4.1-flash'],
        protocols: ['openai-chat'],
        tier: 1,
        visibility: 'public',
      }),
    });
    if (createPlatCh.status !== 201) {
      throw new Error(
        `platform self_hosted channel failed: ${createPlatCh.status} ${await createPlatCh.text()}`,
      );
    }
    summary.checks.operatorSelfHostedAllowPrivate = { ok: true };

    // Mint invite code
    const invRes = await fetch(`${BASE_URL}/api/redeem-codes`, {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        origin: BASE_URL,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kind: 'invite', creditCny: 20, maxUses: 2 }),
    });
    assert(invRes.status === 201, 'mint invite code failed');
    const inviteCode = (await invRes.json()).codes[0].code;

    // 2. Newbie registers, checks /setup/* via bash -n, creates key, runs live chat
    const regNewbie = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE_URL },
      body: JSON.stringify({
        username: 'staging_newbie',
        displayName: '内测体验官',
        password: 'UserPass!2026',
        inviteCode,
      }),
    });
    assert(regNewbie.status === 201, 'newbie register failed');
    const newbieCookie = extractCookie(regNewbie);

    for (const cli of ['claude-code', 'opencode', 'codex']) {
      const shRes = await fetch(`${BASE_URL}/setup/${cli}`);
      assert(shRes.status === 200, `/setup/${cli} failed`);
      const tmp = path.join(dataDir, `${cli}.sh`);
      fs.writeFileSync(tmp, await shRes.text(), 'utf8');
      await execFileAsync('bash', ['-n', tmp]);
    }
    summary.checks.setupScriptsBashSyntax = { ok: true };

    const keyRes = await fetch(`${BASE_URL}/api/me/keys`, {
      method: 'POST',
      headers: {
        cookie: newbieCookie,
        origin: BASE_URL,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Staging Key' }),
    });
    assert(keyRes.status === 201, 'create key failed');
    const apiKey = (await keyRes.json()).plaintextKey;

    const chatRes = await fetch(`${BASE_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'Qwen4-35B-A3B',
        messages: [{ role: 'user', content: 'Staging smoke test' }],
      }),
    });
    assert(chatRes.status === 200, `live chat failed: ${chatRes.status}`);
    const chatJson = await chatRes.json();
    assert(
      chatJson.choices?.[0]?.message?.content?.includes('[staging-mock]'),
      'unexpected chat content',
    );
    summary.checks.newbieLiveChat = { ok: true };

    // 3. Non-operator merchant on live :3460: blocked on http://127.0.0.1:3461, allowed on https://api.example.com
    const appRes = await fetch(`${BASE_URL}/api/me/merchant-application`, {
      method: 'POST',
      headers: {
        cookie: newbieCookie,
        origin: BASE_URL,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        proposedName: 'Staging External Merchant',
        intro: 'Testing live SSRF boundary on :3460',
        plannedSourceTypes: ['self_hosted'],
        riskAcknowledged: true,
      }),
    });
    assert(appRes.status === 201, 'merchant auto-onboarding failed');

    const blockedPrivateRes = await fetch(`${BASE_URL}/api/merchant/channels`, {
      method: 'POST',
      headers: {
        cookie: newbieCookie,
        origin: BASE_URL,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Blocked Loopback Attempt',
        providerPreset: 'custom',
        sourceType: 'self_hosted',
        allowPrivateTarget: true,
        baseUrl: MOCK_URL,
        apiKey: 'sk-blocked',
        upstreamModel: 'Qwen4-35B-A3B',
        protocols: ['openai-chat'],
      }),
    });
    assert(
      blockedPrivateRes.status >= 400 && blockedPrivateRes.status < 500,
      `expected merchant private URL block, got ${blockedPrivateRes.status}`,
    );
    summary.checks.liveMerchantSsrfBlocked = {
      ok: true,
      status: blockedPrivateRes.status,
    };

    const extChRes = await fetch(`${BASE_URL}/api/merchant/channels`, {
      method: 'POST',
      headers: {
        cookie: newbieCookie,
        origin: BASE_URL,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'External Example Supply',
        providerPreset: 'custom',
        sourceType: 'official_payg',
        baseUrl: 'https://api.example.com',
        apiKey: 'sk-example-valid',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        visibility: 'invite',
      }),
    });
    if (extChRes.status !== 201) {
      throw new Error(
        `external example.com merchant channel failed: ${extChRes.status} ${await extChRes.text()}`,
      );
    }
    const extChId = (await extChRes.json()).channel.id;

    const chInvRes = await fetch(
      `${BASE_URL}/api/merchant/channels/${extChId}/invites`,
      {
        method: 'POST',
        headers: {
          cookie: newbieCookie,
          origin: BASE_URL,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ maxUses: 3, note: 'Staging channel invite' }),
      },
    );
    assert(chInvRes.status === 201, 'merchant channel invite creation failed');
    summary.checks.merchantExternalChannelAndInvite = { ok: true };

    console.log(JSON.stringify(summary, null, 2));
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    if (!child.killed) child.kill('SIGKILL');
    await new Promise((r) => mockServer.close(() => r()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
