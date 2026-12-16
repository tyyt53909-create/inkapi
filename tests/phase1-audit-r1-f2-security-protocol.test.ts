import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  attachFlashGuideToErrorPayload,
  getFlashErrorGuideByCode,
  redactSensitiveUpstreamErrorText,
  resolveFlashErrorGuide,
} from '../server/core/proxy/error-guide.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
} from '../server/core/ssrf.js';
import { hashPassword } from '../server/db/crypto.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import { SESSION_COOKIE_NAME } from '../server/routes/auth.js';
import { resetKeyTestRateLimiters } from '../server/routes/key-test.js';
import {
  buildWindowsPowerShellRollbackScript,
  buildWindowsPowerShellSetupScript,
  hasDangerousPowerShellChars,
  psSingleQuote,
  validateSetupBaseUrlParam,
  validateSetupKeyParam,
  validateSetupModelParam,
} from '../server/routes/setup-ps1.js';
import { buildRollbackScript } from '../server/routes/setup.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

function createTempDir(prefix = 'flash-r1-f2-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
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
  allowedSetupHosts?: string[];
  envAdminPassword?: string;
}) {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    ...(opts?.webDistDir ? { webDistDir: opts.webDistDir } : {}),
    ...(opts?.siteDir ? { siteDir: opts.siteDir } : {}),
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
    startedAt: Date.now() - 5_000,
  });
  return { dataDir, config, db, repo, identity, runtime, app };
}

afterEach(async () => {
  clearTestLoopbackOrigins();
  resetKeyTestRateLimiters();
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

describe('Round 1 F2: Security & Protocol Remediation', () => {
  it('P0-3: escapes Unicode smart single quotes, blocks control/line-break chars, validates settings.publicModelId, and emits hardened PS1 guards', async () => {
    // 1. psSingleQuote doubles ASCII and all Unicode single-quote delimiters (\u2018-\u201b)
    expect(psSingleQuote("a'b\u2018c\u2019d\u201ae\u201bf")).toBe(
      "'a''b\u2018\u2018c\u2019\u2019d\u201a\u201ae\u201b\u201bf'",
    );

    // 2. psSingleQuote throws on control chars and Unicode line separators
    for (const bad of [
      'abc\x00def',
      'abc\ndef',
      'abc\rdef',
      'abc\x1fdef',
      'abc\x7fdef',
      'abc\u0085def',
      'abc\u2028def',
      'abc\u2029def',
    ]) {
      expect(() => psSingleQuote(bad), `should reject ${JSON.stringify(bad)}`).toThrow();
      expect(hasDangerousPowerShellChars(bad)).toBe(true);
    }

    // 3. Parameter validators reject Unicode smart single quotes & control chars
    for (const badQuote of ['\u2018', '\u2019', '\u201a', '\u201b']) {
      expect(hasDangerousPowerShellChars(`fs-sk${badQuote};calc`)).toBe(true);
      expect(validateSetupKeyParam(`fs-sk${badQuote}1`).ok).toBe(false);
      expect(validateSetupModelParam(`deepseek${badQuote};calc`).ok).toBe(false);
      expect(
        validateSetupBaseUrlParam(
          `https://gateway.example.com/${badQuote}`,
          () => true,
        ).ok,
      ).toBe(false);
    }
    expect(
      validateSetupBaseUrlParam('\nhttps://gateway.example.com', () => true).ok,
    ).toBe(false);
    expect(
      validateSetupBaseUrlParam('https://gateway.example.com\u0085', () => true).ok,
    ).toBe(false);

    // 4. HTTP endpoints reject Unicode smart quotes & control chars with 400
    const env = createHarness({ allowedSetupHosts: ['gateway.example.com'] });
    const badUrls = [
      `http://127.0.0.1/setup/claude-code?os=win&key=${encodeURIComponent('fs-sk-\u2019; calc.exe')}`,
      `http://127.0.0.1/setup/claude-code?os=win&key=${encodeURIComponent('fs-sk-\u2018test')}`,
      `http://127.0.0.1/setup/claude-code?os=win&model=${encodeURIComponent('model\u201a;whoami')}`,
      `http://127.0.0.1/setup/claude-code?os=win&model=${encodeURIComponent('model\u201b;whoami')}`,
      `http://127.0.0.1/setup/claude-code?os=win&model=${encodeURIComponent('model\x00evil')}`,
      `http://127.0.0.1/setup/claude-code?os=win&model=${encodeURIComponent('model\u2028evil')}`,
      `http://127.0.0.1/setup/claude-code?os=win&model=${encodeURIComponent('model\u0085evil')}`,
    ];
    for (const url of badUrls) {
      const res = await env.app.request(url);
      expect(res.status, `should reject ${url}`).toBe(400);
    }

    // 5. Polluted settings.publicModelId safely falls back to built-in default model
    env.db.updateSystemSettings({
      publicModelId: "deepseek\u2019; Start-Process calc.exe #",
    });
    const winRes = await env.app.request(
      'http://127.0.0.1/setup/claude-code?os=win',
    );
    expect(winRes.status).toBe(200);
    const ps1 = await winRes.text();
    expect(ps1).not.toContain('Start-Process calc.exe');
    expect(ps1).toContain("'deepseek-v4.1-flash'");
    expect(ps1).toContain(
      `[regex]::Replace($Value, "['\\u2018-\\u201B]", '$0$0')`,
    );
    expect(ps1).toContain(
      `if ([regex]::IsMatch($FlashKey, '[\\x00-\\x1f\\x7f\\u0085\\u2028\\u2029]'))`,
    );
    expect(ps1).toContain(
      `if ([regex]::IsMatch($FlashModel, '[\\x00-\\x1f\\x7f\\u0085\\u2028\\u2029]'))`,
    );

    const gemRes = await env.app.request(
      'http://127.0.0.1/setup/gemini-cli?os=win',
    );
    expect(gemRes.status).toBe(200);
    const gemPs1 = await gemRes.text();
    expect(gemPs1).toContain("'gemini-2.5-flash'");
    expect(gemPs1).not.toContain('Start-Process');

    const unixRes = await env.app.request(
      'http://127.0.0.1/setup/claude-code',
    );
    expect(unixRes.status).toBe(200);
    const sh = await unixRes.text();
    expect(sh).toContain("FLASH_MODEL='deepseek-v4.1-flash'");
    expect(sh).not.toContain('Start-Process');
  });

  it('P0-4: preserves arrays with return ,$arr in PS1 ConvertTo-DeepHashtable and cleans Codex no-.bak rollback artifacts on Windows and Unix', () => {
    // 1. Both setup and rollback PS1 scripts use `return ,$arr` (never bare `return $arr`)
    const setupPs1 = buildWindowsPowerShellSetupScript({
      client: 'claude-code',
      origin: 'http://127.0.0.1:3456',
      defaultModel: 'deepseek-v4.1-flash',
    });
    const rollbackPs1 = buildWindowsPowerShellRollbackScript('codex');

    expect(setupPs1).toContain('return ,$arr');
    expect(setupPs1).not.toMatch(/return \$arr\b/);
    expect(rollbackPs1).toContain('return ,$arr');
    expect(rollbackPs1).not.toMatch(/return \$arr\b/);

    // 2. Windows Codex rollback script cleans top-level model_provider/model, section & flash-studio.ps1
    expect(rollbackPs1).toContain("elseif ($Client -eq 'codex')");
    expect(rollbackPs1).toContain('model_provider');
    expect(rollbackPs1).toContain('flash_studio');
    expect(rollbackPs1).toContain('flash-studio.ps1');
    expect(rollbackPs1).toContain('Remove-Item -LiteralPath $EnvFile -Force');

    // 3. Execute Unix Codex no-.bak rollback script (Node runner) and verify exact cleanup
    const unixRollback = buildRollbackScript('codex');
    const codexHomeNode = createTempDir('flash-codex-node-');
    const configPathNode = path.join(codexHomeNode, 'config.toml');
    const envPathNode = path.join(codexHomeNode, 'flash-studio.env');
    const sampleToml = [
      'model_provider = "flash_studio"',
      'model = "deepseek-v4.1-flash"',
      'approval_policy = "on-request"',
      '',
      '[profiles.work]',
      'model_provider = "openai"',
      'model = "gpt-5"',
      '',
      '# >>> flash-studio >>>',
      '[model_providers.flash_studio]',
      'name = "Flash Studio"',
      'base_url = "http://127.0.0.1:3456/v1"',
      'env_key = "FLASH_STUDIO_API_KEY"',
      'wire_api = "responses"',
      '# <<< flash-studio <<<',
      '',
    ].join('\n');
    fs.writeFileSync(configPathNode, sampleToml, 'utf8');
    fs.writeFileSync(
      envPathNode,
      "export FLASH_STUDIO_API_KEY='fs-sk-secret-codex'\n",
      'utf8',
    );

    execFileSync('sh', ['-c', unixRollback], {
      env: { ...process.env, HOME: codexHomeNode, CODEX_HOME: codexHomeNode },
      stdio: 'pipe',
    });

    const cleanedNode = fs.readFileSync(configPathNode, 'utf8');
    expect(cleanedNode).not.toContain('model_provider = "flash_studio"');
    expect(cleanedNode).not.toContain('model = "deepseek-v4.1-flash"');
    expect(cleanedNode).not.toContain('[model_providers.flash_studio]');
    expect(cleanedNode).toContain('approval_policy = "on-request"');
    expect(cleanedNode).toContain('[profiles.work]');
    expect(cleanedNode).toContain('model_provider = "openai"');
    expect(cleanedNode).toContain('model = "gpt-5"');
    expect(fs.existsSync(envPathNode)).toBe(false);

    // 4. Execute Python fallback branch directly when python3 is available
    let hasPython3 = false;
    try {
      execFileSync('python3', ['--version'], { stdio: 'pipe' });
      hasPython3 = true;
    } catch {
      hasPython3 = false;
    }
    if (hasPython3) {
      const codexHomePy = createTempDir('flash-codex-py-');
      const configPathPy = path.join(codexHomePy, 'config.toml');
      const envPathPy = path.join(codexHomePy, 'flash-studio.env');
      fs.writeFileSync(configPathPy, sampleToml, 'utf8');
      fs.writeFileSync(
        envPathPy,
        "export FLASH_STUDIO_API_KEY='fs-sk-secret-codex-py'\n",
        'utf8',
      );
      // Force fallback to python3 by replacing node check with false
      const pyOnlyScript = unixRollback.replace(
        'command -v node >/dev/null 2>&1',
        'false',
      );
      execFileSync('sh', ['-c', pyOnlyScript], {
        env: { ...process.env, HOME: codexHomePy, CODEX_HOME: codexHomePy },
        stdio: 'pipe',
      });
      const cleanedPy = fs.readFileSync(configPathPy, 'utf8');
      expect(cleanedPy).not.toContain('model_provider = "flash_studio"');
      expect(cleanedPy).not.toContain('model = "deepseek-v4.1-flash"');
      expect(cleanedPy).not.toContain('[model_providers.flash_studio]');
      expect(cleanedPy).toContain('approval_policy = "on-request"');
      expect(cleanedPy).toContain('model_provider = "openai"');
      expect(cleanedPy).toContain('model = "gpt-5"');
      expect(fs.existsSync(envPathPy)).toBe(false);
    }
  });

  it('P1-2: blocks null bytes (400), dotfiles (404), symlink escapes via realpathSync (403), and missing /assets/* (404 without HTML fallback)', async () => {
    const root = createTempDir('flash-static-p12-');
    const webDir = path.join(root, 'web-dist');
    const siteDir = path.join(root, 'site');
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(webDir, '.git'), { recursive: true });
    fs.mkdirSync(siteDir, { recursive: true });

    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!doctype html><title>SPA</title><div id="root"></div>',
    );
    fs.writeFileSync(
      path.join(webDir, 'assets', 'app.js'),
      'console.log("ok");',
    );
    fs.writeFileSync(path.join(webDir, '.env'), 'SECRET_ENV=1');
    fs.writeFileSync(path.join(webDir, '.git', 'config'), '[core]\nsecret=1');
    fs.writeFileSync(path.join(webDir, '.secret'), 'DOT_SECRET');
    fs.writeFileSync(
      path.join(siteDir, 'index.html'),
      '<!doctype html><title>Site</title>',
    );
    fs.writeFileSync(path.join(siteDir, '.hidden'), 'HIDDEN_SITE_SECRET');

    const outsideSecret = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'OUTSIDE_SYMLINK_SECRET');
    fs.symlinkSync(outsideSecret, path.join(webDir, 'escape-link.txt'));
    fs.symlinkSync(outsideSecret, path.join(webDir, 'assets', 'evil-link.js'));
    fs.symlinkSync(outsideSecret, path.join(siteDir, 'site-escape.txt'));

    const env = createHarness({ webDistDir: webDir, siteDir });

    // 1. Null byte -> 400
    for (const nullPath of ['/%00', '/assets/app%00.js', '/site/index%00.html']) {
      const res = await env.app.request(`http://127.0.0.1${nullPath}`);
      expect(res.status, `null byte ${nullPath}`).toBe(400);
    }

    // 2. Dotfiles -> 404 (never leak contents)
    for (const dotPath of [
      '/.env',
      '/.git/config',
      '/.secret',
      '/site/.hidden',
      '/assets/.env',
    ]) {
      const res = await env.app.request(`http://127.0.0.1${dotPath}`);
      expect(res.status, `dotfile ${dotPath}`).toBe(404);
      const body = await res.text();
      expect(body).not.toContain('SECRET');
    }

    // 3. Symlink escape -> 403 (never leak target file)
    for (const linkPath of [
      '/escape-link.txt',
      '/assets/evil-link.js',
      '/site/site-escape.txt',
    ]) {
      const res = await env.app.request(`http://127.0.0.1${linkPath}`);
      expect(res.status, `symlink ${linkPath}`).toBe(403);
      expect(await res.text()).not.toContain('OUTSIDE_SYMLINK_SECRET');
    }

    // 4. Missing /assets/* -> 404 (never falls back to index.html)
    const missingAsset = await env.app.request(
      'http://127.0.0.1/assets/nonexistent.js',
    );
    expect(missingAsset.status).toBe(404);
    expect(await missingAsset.text()).not.toContain('<!doctype html>');

    // 5. Valid asset & SPA routes remain functional
    const validAsset = await env.app.request('http://127.0.0.1/assets/app.js');
    expect(validAsset.status).toBe(200);
    expect(await validAsset.text()).toContain('console.log("ok")');

    const spaRoute = await env.app.request('http://127.0.0.1/app/keys');
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain('<title>SPA</title>');
  });

  it('P1-5a: redacts non-operator upstream 4xx errors and wraps in standard OpenAI / Anthropic / Gemini envelopes with flash_guide', async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message:
              'maximum context length exceeded at https://10.88.99.5:8443/v1/chat/completions with Bearer sk-vendor-secret-999 and fs-sk-leak-888 and AIzaSySecretKey123456',
          },
        }),
      );
    });

    const env = createHarness({ envAdminPassword: 'OperatorPassword!2026' });
    env.repo.createChannel({
      name: 'Upstream Sensitive Node',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-channel-secret-token-777',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat', 'anthropic', 'gemini'],
      sourceType: 'official_payg',
      visibility: 'public',
    });

    const wallet = env.repo.createMember({
      name: 'buyer-wallet-p15',
      totalCostLimitCny: 100,
    });
    const buyer = await env.identity.createUser({
      username: 'buyer_p15',
      passwordHash: await hashPassword('BuyerPass!123'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const buyerKey = env.repo.createApiKey({
      name: 'buyer-p15-key',
      memberId: wallet.id,
      ownerUserId: buyer.id,
    });

    // OpenAI protocol
    const oaRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyerKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(oaRes.status).toBe(400);
    const oaRaw = await oaRes.text();
    expect(oaRaw).not.toContain('10.88.99.5');
    expect(oaRaw).not.toContain('sk-vendor-secret-999');
    expect(oaRaw).not.toContain('fs-sk-leak-888');
    expect(oaRaw).not.toContain('AIzaSySecretKey123456');
    const oaJson = JSON.parse(oaRaw) as {
      error: {
        message: string;
        type: string;
        code: string;
        flash_guide: { code: string };
      };
    };
    expect(oaJson.error.type).toBe('invalid_request_error');
    expect(oaJson.error.code).toBe('invalid_request_error');
    expect(oaJson.error.flash_guide.code).toBe(
      'err_payload_too_large_or_context_overflow',
    );

    // Anthropic protocol
    const antRes = await env.app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': buyerKey.plaintextKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(antRes.status).toBe(400);
    const antRaw = await antRes.text();
    expect(antRaw).not.toContain('10.88.99.5');
    expect(antRaw).not.toContain('sk-vendor-secret-999');
    expect(antRaw).not.toContain('AIzaSySecretKey123456');
    const antJson = JSON.parse(antRaw) as {
      type: string;
      error: {
        type: string;
        message: string;
        flash_guide: { code: string };
      };
    };
    expect(antJson.type).toBe('error');
    expect(antJson.error.type).toBe('invalid_request_error');
    expect(antJson.error.flash_guide.code).toBe(
      'err_payload_too_large_or_context_overflow',
    );

    // Gemini protocol
    const gemRes = await env.app.request(
      'http://127.0.0.1/v1beta/models/deepseek-v4.1-flash:generateContent',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': buyerKey.plaintextKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        }),
      },
    );
    expect(gemRes.status).toBe(400);
    const gemRaw = await gemRes.text();
    expect(gemRaw).not.toContain('10.88.99.5');
    expect(gemRaw).not.toContain('sk-vendor-secret-999');
    expect(gemRaw).not.toContain('AIzaSySecretKey123456');
    const gemJson = JSON.parse(gemRaw) as {
      error: {
        code: number;
        status: string;
        message: string;
        flash_guide: { code: string };
      };
    };
    expect(typeof gemJson.error.code).toBe('number');
    expect(gemJson.error.code).toBe(400);
    expect(gemJson.error.status).toBe('INVALID_ARGUMENT');
    expect(gemJson.error.flash_guide.code).toBe(
      'err_payload_too_large_or_context_overflow',
    );

    // Direct helper unit assertions
    expect(
      redactSensitiveUpstreamErrorText(
        'Call http://internal.local:8080/v1?api_key=abc123 Bearer sk-secret-1 AIzaSy9999999',
      ),
    ).not.toMatch(/internal\.local|abc123|sk-secret-1|AIzaSy9999999/);

    const directAnt = JSON.parse(
      attachFlashGuideToErrorPayload('prompt is too long on https://10.0.0.1/v1', {
        status: 400,
        protocol: 'anthropic',
        fallbackSummary: 'HTTP 400',
        redactSensitive: true,
      }),
    ) as { type: string; error: { message: string; flash_guide: { code: string } } };
    expect(directAnt.type).toBe('error');
    expect(directAnt.error.message).not.toContain('10.0.0.1');
    expect(directAnt.error.flash_guide.code).toBe(
      'err_payload_too_large_or_context_overflow',
    );
  });

  it('P1-5b: adapts key-test ping protocol to apiKey.scopes (anthropic/responses/gemini) and returns err_scope_not_allowed for non-inference scopes', async () => {
    const requestedPaths: string[] = [];
    const upstream = await startMockUpstream((req, res) => {
      const reqUrl = req.url ?? '';
      requestedPaths.push(reqUrl);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (reqUrl.includes('/messages')) {
        res.end(
          JSON.stringify({
            id: 'msg_ping_1',
            type: 'message',
            role: 'assistant',
            model: 'deepseek-v4.1-flash',
            content: [{ type: 'text', text: 'OK' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 6, output_tokens: 2 },
          }),
        );
        return;
      }
      if (reqUrl.includes('/responses')) {
        res.end(
          JSON.stringify({
            id: 'resp_ping_1',
            object: 'response',
            status: 'completed',
            model: 'deepseek-v4.1-flash',
            output_text: 'OK',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'OK' }],
              },
            ],
            usage: { input_tokens: 6, output_tokens: 2, total_tokens: 8 },
          }),
        );
        return;
      }
      if (reqUrl.includes(':generateContent')) {
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'OK' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 6,
              candidatesTokenCount: 2,
              totalTokenCount: 8,
            },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: 'chatcmpl_ping_1',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'OK' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 },
        }),
      );
    });

    const env = createHarness({ envAdminPassword: 'OperatorPassword!2026' });
    env.repo.createChannel({
      name: 'Multi-Protocol Channel',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-multi-proto-key',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat', 'anthropic', 'openai-responses', 'gemini'],
      sourceType: 'official_payg',
      visibility: 'public',
    });

    const wallet = env.repo.createMember({
      name: 'scopes-wallet',
      totalCostLimitCny: 100,
    });
    const user = await env.identity.createUser({
      username: 'scopes_user',
      passwordHash: await hashPassword('ScopesPass!123'),
      role: 'user',
      walletMemberId: wallet.id,
    });
    const sess = env.identity.createSession({ userId: user.id });
    const cookie = `${SESSION_COOKIE_NAME}=${sess.rawToken}`;

    // 1. Anthropic-only sub-key pings via /v1/messages and succeeds
    const antKey = env.repo.createApiKey({
      name: 'anthropic-only-key',
      memberId: wallet.id,
      ownerUserId: user.id,
      scopes: ['anthropic'],
    });
    const antPingRes = await env.app.request(
      `http://127.0.0.1/api/me/keys/${antKey.record.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie,
        },
        body: JSON.stringify({ mode: 'ping' }),
      },
    );
    expect(antPingRes.status).toBe(200);
    const antPingJson = (await antPingRes.json()) as {
      ok: boolean;
      ping: {
        ok: boolean;
        httpStatus: number;
        replyPreview: string | null;
        protocol?: string;
      } | null;
    };
    expect(antPingJson.ok).toBe(true);
    expect(antPingJson.ping?.ok).toBe(true);
    expect(antPingJson.ping?.httpStatus).toBe(200);
    expect(antPingJson.ping?.protocol).toBe('anthropic');
    expect(antPingJson.ping?.replyPreview).toBe('OK');
    expect(requestedPaths[requestedPaths.length - 1]).toContain('/messages');

    // 2. OpenAI Responses-only sub-key pings via /v1/responses and succeeds
    const respKey = env.repo.createApiKey({
      name: 'responses-only-key',
      memberId: wallet.id,
      ownerUserId: user.id,
      scopes: ['openai-responses'],
    });
    const respPingRes = await env.app.request(
      `http://127.0.0.1/api/me/keys/${respKey.record.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie,
        },
        body: JSON.stringify({ mode: 'ping' }),
      },
    );
    expect(respPingRes.status).toBe(200);
    const respPingJson = (await respPingRes.json()) as {
      ok: boolean;
      ping: { ok: boolean; replyPreview: string | null; protocol?: string } | null;
    };
    expect(respPingJson.ok).toBe(true);
    expect(respPingJson.ping?.ok).toBe(true);
    expect(respPingJson.ping?.protocol).toBe('openai-responses');
    expect(respPingJson.ping?.replyPreview).toBe('OK');

    // 3. Gemini-only sub-key pings via :generateContent and succeeds
    const gemKey = env.repo.createApiKey({
      name: 'gemini-only-key',
      memberId: wallet.id,
      ownerUserId: user.id,
      scopes: ['gemini'],
    });
    const gemPingRes = await env.app.request(
      `http://127.0.0.1/api/me/keys/${gemKey.record.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie,
        },
        body: JSON.stringify({ mode: 'ping' }),
      },
    );
    expect(gemPingRes.status).toBe(200);
    const gemPingJson = (await gemPingRes.json()) as {
      ok: boolean;
      ping: { ok: boolean; replyPreview: string | null; protocol?: string } | null;
    };
    expect(gemPingJson.ok).toBe(true);
    expect(gemPingJson.ping?.ok).toBe(true);
    expect(gemPingJson.ping?.protocol).toBe('gemini');
    expect(gemPingJson.ping?.replyPreview).toBe('OK');

    // 4. Non-inference scope sub-key (embeddings only) returns scope_not_allowed + err_scope_not_allowed guide
    const hitsBeforeEmb = upstream.hits();
    const embOnlyKey = env.repo.createApiKey({
      name: 'embeddings-only-key',
      memberId: wallet.id,
      ownerUserId: user.id,
      scopes: ['openai-embeddings'],
    });
    const embPingRes = await env.app.request(
      `http://127.0.0.1/api/me/keys/${embOnlyKey.record.id}/test`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie,
        },
        body: JSON.stringify({ mode: 'ping' }),
      },
    );
    expect(embPingRes.status).toBe(200);
    const embPingJson = (await embPingRes.json()) as {
      ok: boolean;
      checks: { modelRouting: { ok: boolean; code: string } };
      ping: null;
      errorGuide: { code: string; title: string; actions: string[] } | null;
    };
    expect(embPingJson.ok).toBe(false);
    expect(embPingJson.checks.modelRouting.ok).toBe(false);
    expect(embPingJson.checks.modelRouting.code).toBe('scope_not_allowed');
    expect(embPingJson.ping).toBeNull();
    expect(embPingJson.errorGuide?.code).toBe('err_scope_not_allowed');
    expect(embPingJson.errorGuide?.actions.length).toBeGreaterThan(0);
    expect(upstream.hits()).toBe(hitsBeforeEmb);

    // 5. Direct proxy scope violation also attaches err_scope_not_allowed guide
    const directDenied = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${antKey.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(directDenied.status).toBe(403);
    const directDeniedJson = (await directDenied.json()) as {
      error: { type: string; flash_guide: { code: string } };
    };
    expect(directDeniedJson.error.type).toBe('scope_not_allowed');
    expect(directDeniedJson.error.flash_guide.code).toBe('err_scope_not_allowed');

    // Error guide lookup checks corpus first with built-in fallback
    expect(getFlashErrorGuideByCode('err_scope_not_allowed')?.code).toBe(
      'err_scope_not_allowed',
    );
    expect(
      resolveFlashErrorGuide({ status: 403, errorType: 'scope_not_allowed' })
        ?.code,
    ).toBe('err_scope_not_allowed');
  });
});
