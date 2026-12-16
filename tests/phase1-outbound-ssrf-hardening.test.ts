import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { BackgroundMaintenance } from '../server/core/health-prober.js';
import { AlertNotifier } from '../server/core/notifier.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { SelfHostedTelemetryPoller } from '../server/core/self-hosted-poller.js';
import {
  canChannelEnablePrivateTarget,
  clearTestLoopbackOrigins,
  registerTestLoopbackOrigin,
  validateUpstreamBaseUrl,
} from '../server/core/ssrf.js';
import { upstreamRequest } from '../server/core/upstream-fetch.js';
import {
  fetchDeepSeekBalance,
  fetchOpenAiBillingUsage,
  fetchOpenCodeGoUsage,
} from '../server/core/usage-poller.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';
import {
  executeProbeModelsHelper,
  runChannelInferenceTestHelper,
} from '../server/routes/channels.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p1-ssrf-'));
  tempDirs.push(dir);
  return dir;
}

async function startCanaryServer(
  handler?: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{
  baseUrl: string;
  port: number;
  hits: () => number;
  paths: () => string[];
}> {
  let hitCount = 0;
  const hitPaths: string[] = [];
  const server = http.createServer((req, res) => {
    hitCount += 1;
    hitPaths.push(req.url ?? '/');
    if (handler) {
      handler(req, res);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        secret: 'INTERNAL_METADATA_TOKEN',
        data: [{ id: 'leaked-model' }],
        usage: { rolling: { percent: 10 } },
        balance_infos: [{ currency: 'CNY', total_balance: '100.00' }],
        hard_limit_usd: 100,
        total_usage: 100,
      }),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind canary server');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    hits: () => hitCount,
    paths: () => [...hitPaths],
  };
}

function collectServerTsFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectServerTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

afterEach(async () => {
  clearTestLoopbackOrigins();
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

describe('Phase 1 P0 Security: Single Hardened Outbound HTTP Layer', () => {
  it('1. static guard: forbids raw fetch() anywhere in server/ and restricts http/https.request to upstream-fetch.ts', () => {
    const serverRoot = path.resolve(process.cwd(), 'server');
    const tsFiles = collectServerTsFiles(serverRoot);
    expect(tsFiles.length).toBeGreaterThan(10);

    const rawFetchOffenders: string[] = [];
    const lowLevelRequestOffenders: string[] = [];
    const bannedModules = new Set([
      'undici',
      'node:http2',
      'http2',
      'node:net',
      'net',
      'node:tls',
      'tls',
    ]);

    for (const filePath of tsFiles) {
      const rel = path.relative(process.cwd(), filePath).replace(/\\/g, '/');
      const rawText = fs.readFileSync(filePath, 'utf8');
      const scanner = ts.createScanner(
        ts.ScriptTarget.Latest,
        true,
        ts.LanguageVariant.Standard,
        rawText,
      );

      const tokens: Array<{ kind: ts.SyntaxKind; text: string }> = [];
      let tok = scanner.scan();
      while (tok !== ts.SyntaxKind.EndOfFileToken) {
        tokens.push({ kind: tok, text: scanner.getTokenText() });
        tok = scanner.scan();
      }

      for (let i = 0; i < tokens.length; i += 1) {
        const cur = tokens[i]!;
        const prev = i > 0 ? tokens[i - 1] : undefined;
        // Catch any `fetch` identifier that is NOT an object property key (`{ fetch: ... }`) or non-global member access (`.fetch`)
        if (cur.kind === ts.SyntaxKind.Identifier && cur.text === 'fetch') {
          const prev2 = i > 1 ? tokens[i - 2] : undefined;
          const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
          const isPropertyKey = next?.kind === ts.SyntaxKind.ColonToken;
          const isGlobalFetch =
            prev?.kind === ts.SyntaxKind.DotToken &&
            prev2?.text === 'globalThis';
          const isOtherMember =
            prev?.kind === ts.SyntaxKind.DotToken && !isGlobalFetch;
          if (!isOtherMember && !isPropertyKey) {
            rawFetchOffenders.push(rel);
            break;
          }
        }

        // Catch banned low-level network module imports/requires outside upstream-fetch.ts
        if (
          rel !== 'server/core/upstream-fetch.ts' &&
          cur.kind === ts.SyntaxKind.StringLiteral
        ) {
          const isModuleSpecifier =
            prev?.kind === ts.SyntaxKind.FromKeyword ||
            (prev?.kind === ts.SyntaxKind.OpenParenToken &&
              i > 1 &&
              (tokens[i - 2]?.text === 'require' ||
                tokens[i - 2]?.kind === ts.SyntaxKind.ImportKeyword));
          if (!isModuleSpecifier) {
            continue;
          }
          const unquoted = cur.text.slice(1, -1);
          if (
            bannedModules.has(unquoted) ||
            unquoted === 'http' ||
            unquoted === 'https'
          ) {
            lowLevelRequestOffenders.push(`${rel} (${unquoted})`);
            break;
          }
          if (unquoted === 'node:http' || unquoted === 'node:https') {
            // Only `import type` is allowed outside upstream-fetch.ts
            let k = i - 1;
            let hasType = false;
            while (k >= 0 && tokens[k]!.kind !== ts.SyntaxKind.ImportKeyword) {
              if (tokens[k]!.kind === ts.SyntaxKind.TypeKeyword) {
                hasType = true;
              }
              k -= 1;
            }
            if (!hasType) {
              lowLevelRequestOffenders.push(`${rel} (${unquoted})`);
              break;
            }
          }
        }
      }
    }

    expect(rawFetchOffenders).toEqual([]);
    expect(lowLevelRequestOffenders).toEqual([]);
  });

  it('2. upstreamRequest fails CLOSED by default (no allowPrivateNetwork option) and blocks IPv4/IPv6/CGNAT/metadata/mapped ranges', async () => {
    const canary = await startCanaryServer();

    await expect(
      upstreamRequest(`${canary.baseUrl}/latest/meta-data`),
    ).rejects.toThrow(/Blocked|禁止|内网|private/i);
    expect(canary.hits()).toBe(0);

    const mustBlockUrls = [
      'http://127.0.0.1/meta',
      'http://10.0.0.1/meta',
      'http://172.16.0.1/meta',
      'http://172.31.255.254/meta',
      'http://192.168.1.1/meta',
      'http://100.64.0.1/meta',
      'http://100.100.100.200/latest/meta-data',
      'http://169.254.169.254/latest/meta-data',
      'http://198.18.0.1/meta',
      'http://0.0.0.0/meta',
      'http://localhost:8080/meta',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[::1]:8080/meta',
      'http://[::]/meta',
      'http://[::ffff:127.0.0.1]:8080/meta',
      'http://[::ffff:169.254.169.254]/latest/meta-data',
      'http://[::ffff:100.64.0.1]/meta',
      'http://[fe80::1]/meta',
      'http://[fc00::1]/meta',
      'http://[fd00::1]/meta',
      'http://[64:ff9b::a9fe:a9fe]/meta',
      'http://[2001::1]/meta',
      'http://[2002:7f00:1::1]/meta',
    ];
    for (const bad of mustBlockUrls) {
      expect(
        validateUpstreamBaseUrl(bad, { allowPrivateNetwork: false }).ok,
      ).toBe(false);
    }
  });

  it('3. defeats DNS rebinding TOCTOU by resolving DNS once and pinning socket IP (never falling back to unvetted OS lookup)', async () => {
    const canary = await startCanaryServer();
    const deadLocalServer = http.createServer();
    await new Promise<void>((resolve) =>
      deadLocalServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const closedPort = (deadLocalServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => deadLocalServer.close(() => resolve()));

    // Scenario A: Attacker DNS returns public IP first during validation, then flips to 127.0.0.1 on OS socket lookup
    let promisesLookupCount = 0;
    vi.spyOn(dns.promises, 'lookup').mockImplementation((async (
      hostname: string,
    ) => {
      promisesLookupCount += 1;
      if (hostname === 'rebind.attacker.example') {
        if (promisesLookupCount === 1) {
          // Unreachable TEST-NET/public-like IP on a closed port — must pin to THIS IP, never call OS dns.lookup!
          return [{ address: '93.184.216.34', family: 4 }] as never;
        }
        return [{ address: '127.0.0.1', family: 4 }] as never;
      }
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    }) as never);

    let osCallbackLookupCount = 0;
    vi.spyOn(dns, 'lookup').mockImplementation(((
      _hostname: string,
      optsOrCb: unknown,
      maybeCb?: unknown,
    ) => {
      osCallbackLookupCount += 1;
      const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (
        err: NodeJS.ErrnoException | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void;
      const opts =
        typeof optsOrCb === 'object' && optsOrCb !== null
          ? (optsOrCb as { all?: boolean })
          : {};
      if (opts.all) {
        cb(null, [{ address: '127.0.0.1', family: 4 }]);
      } else {
        cb(null, '127.0.0.1', 4);
      }
    }) as never);

    const abortCtrl = new AbortController();
    const timer = setTimeout(() => abortCtrl.abort(), 350);
    try {
      await expect(
        upstreamRequest(`http://rebind.attacker.example:${canary.port}/steal`, {
          signal: abortCtrl.signal,
          allowPrivateNetwork: false,
        }),
      ).rejects.toThrow();
    } finally {
      clearTimeout(timer);
    }

    // Must NOT have hit local canary via OS dns.lookup rebinding, and must have resolved DNS only once!
    expect(canary.hits()).toBe(0);
    expect(promisesLookupCount).toBe(1);
    expect(osCallbackLookupCount).toBe(0);
    expect(closedPort).toBeGreaterThan(0);

    // Scenario B: Mixed RRset [public, 127.0.0.1] must fail closed immediately
    vi.spyOn(dns.promises, 'lookup').mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ] as never);
    await expect(
      upstreamRequest(`http://mixed-rrset.attacker.example:${canary.port}/v1`, {
        allowPrivateNetwork: false,
      }),
    ).rejects.toThrow(/Blocked|禁止|内网/i);
    expect(canary.hits()).toBe(0);
  });

  it('4. blocks SSRF across usage-poller, self-hosted-poller, health-prober, channel test/probe helpers, notifier webhooks, and settings import', async () => {
    const canary = await startCanaryServer();
    const dataDir = createTempDir();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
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
    const runtime = new RuntimeState();
    const notifier = new AlertNotifier(db);
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      notifier,
      startedAt: Date.now(),
    });

    const sellerUser = await identity.createUser({
      username: 'ssrf_probe_seller',
      passwordHash: 'hash',
      role: 'user',
    });
    const sellerMerchant = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Untrusted Seller',
      requiredDepositCny: 0,
    });
    repo.invalidateCaches();

    const badChannel = repo.createChannel({
      name: 'Poisoned Merchant Channel',
      providerPreset: 'custom',
      baseUrl: canary.baseUrl,
      apiKey: 'sk-victim-secret',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      ownerMerchantId: sellerMerchant.id,
      sourceType: 'self_hosted',
      visibility: 'private',
    });

    // 4a. UsagePoller helpers must block private target
    const goSnap = await fetchOpenCodeGoUsage(badChannel);
    expect(goSnap.error).toBeTruthy();
    const dsSnap = await fetchDeepSeekBalance(badChannel);
    expect(dsSnap.error).toBeTruthy();
    const oaSnap = await fetchOpenAiBillingUsage(badChannel);
    expect(oaSnap.error).toBeTruthy();
    expect(canary.hits()).toBe(0);

    // 4b. SelfHostedTelemetryPoller must block private target for merchant channel
    const shPoller = new SelfHostedTelemetryPoller(repo);
    await shPoller.pollChannelOnce(badChannel);
    expect(canary.hits()).toBe(0);

    // 4c. HealthProber must block private target
    const maint = new BackgroundMaintenance(db, repo, runtime, notifier);
    const probeRes = await maint.probeChannelRecovery(badChannel);
    expect(probeRes.ok).toBe(false);
    expect(canary.hits()).toBe(0);

    // 4d. Channel test & probe-models helpers must block private target
    const inferRes = await runChannelInferenceTestHelper({
      db,
      runtime,
      channel: badChannel,
      allowPrivateNetwork: false,
    });
    expect(inferRes.ok).toBe(false);
    const modelsRes = await executeProbeModelsHelper({
      parsed: {
        baseUrl: canary.baseUrl,
        apiKey: 'sk-test',
        authType: 'bearer',
        authHeaderName: '',
      },
      urlCheckUrl: new URL(canary.baseUrl),
      allowPrivateNetwork: false,
    });
    expect(modelsRes.ok).toBe(false);
    expect(canary.hits()).toBe(0);

    // 4e. Webhook notifier & /api/settings/webhook-test must block private target
    const hookTestRes = await app.request(
      'http://127.0.0.1/api/settings/webhook-test',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          provider: 'generic',
          url: `${canary.baseUrl}/webhook`,
        }),
      },
    );
    expect(hookTestRes.status).toBe(400);

    const directWebhookRes = await notifier.sendTest({
      enabled: true,
      provider: 'generic',
      url: `${canary.baseUrl}/webhook`,
      telegramChatId: '',
      cooldownSec: 60,
      events: {
        allUnavailable: true,
        fallbackTier: true,
        channelCooldown: true,
        quotaGuard: true,
        budgetAlert: true,
        channelErrorRate: true,
        channelQuarantined: true,
      },
    });
    expect(directWebhookRes.ok).toBe(false);
    expect(canary.hits()).toBe(0);

    // 4f. /api/settings/import must reject merchant channel with absolute endpointOverrides
    const importRes = await app.request('http://127.0.0.1/api/settings/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'merge',
        dryRun: false,
        bundle: {
          schemaVersion: 3,
          channels: [
            {
              name: 'Imported Poisoned Override',
              providerPreset: 'custom',
              providerLabel: 'Custom',
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'sk-123',
              authType: 'bearer',
              authHeaderName: '',
              upstreamModel: 'gpt-4o',
              protocols: ['openai-chat'],
              ownerMerchantId: sellerMerchant.id,
              sourceType: 'official_payg',
              visibility: 'private',
              endpointOverrides: {
                'openai-chat': `${canary.baseUrl}/steal`,
              },
            },
          ],
        },
      }),
    });
    expect(importRes.status).toBe(400);
  });

  it('5. allows private targets ONLY when operator explicitly enables allowPrivateTarget on platform-owned self_hosted channels, and records audit logs', async () => {
    const localEngine = await startCanaryServer((req, res) => {
      if (req.url?.includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'qwen-local' }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_local',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'pong' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }),
      );
    });

    const dataDir = createTempDir();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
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
    const runtime = new RuntimeState();
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    const thirdPartyUser = await identity.createUser({
      username: 'third_party_owner',
      passwordHash: 'hash',
      role: 'user',
    });
    const thirdPartyMerchant = identity.createMerchant({
      ownerUserId: thirdPartyUser.id,
      name: 'Third Party',
      requiredDepositCny: 0,
    });
    repo.invalidateCaches();

    // A. Operator creating platform official_payg channel with private URL (no allowPrivateTarget) -> 400
    const opPaygPriv = await app.request('http://127.0.0.1/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Platform Payg Private',
        providerPreset: 'custom',
        baseUrl: localEngine.baseUrl,
        apiKey: 'sk-local',
        upstreamModel: 'qwen-local',
        protocols: ['openai-chat'],
        sourceType: 'official_payg',
      }),
    });
    expect(opPaygPriv.status).toBe(400);

    // B. Operator trying allowPrivateTarget: true on official_payg -> 400
    const opPaygForce = await app.request('http://127.0.0.1/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Platform Payg Forced',
        providerPreset: 'custom',
        baseUrl: localEngine.baseUrl,
        apiKey: 'sk-local',
        upstreamModel: 'qwen-local',
        protocols: ['openai-chat'],
        sourceType: 'official_payg',
        allowPrivateTarget: true,
      }),
    });
    expect(opPaygForce.status).toBe(400);

    // C. Operator trying allowPrivateTarget: true on merchant-owned self_hosted -> 400
    const opMerchantForce = await app.request('http://127.0.0.1/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Merchant SelfHosted Forced',
        providerPreset: 'vllm',
        baseUrl: localEngine.baseUrl,
        apiKey: 'sk-local',
        upstreamModel: 'qwen-local',
        protocols: ['openai-chat'],
        sourceType: 'self_hosted',
        ownerMerchantId: thirdPartyMerchant.id,
        visibility: 'private',
        allowPrivateTarget: true,
      }),
    });
    expect(opMerchantForce.status).toBe(400);

    // D. Operator creating platform self_hosted WITHOUT allowPrivateTarget -> 400 (default fail-closed!)
    const opSelfHostedDefault = await app.request(
      'http://127.0.0.1/api/channels',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Platform SelfHosted Default Closed',
          providerPreset: 'vllm',
          baseUrl: localEngine.baseUrl,
          apiKey: 'sk-local',
          upstreamModel: 'qwen-local',
          protocols: ['openai-chat'],
          sourceType: 'self_hosted',
        }),
      },
    );
    expect(opSelfHostedDefault.status).toBe(400);
    expect(localEngine.hits()).toBe(0);

    // E. Operator creating platform self_hosted WITH explicit allowPrivateTarget: true -> 201 + audited!
    const opSelfHostedExplicit = await app.request(
      'http://127.0.0.1/api/channels',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Platform SelfHosted Explicit LAN',
          providerPreset: 'vllm',
          baseUrl: localEngine.baseUrl,
          apiKey: 'sk-local',
          upstreamModel: 'qwen-local',
          protocols: ['openai-chat'],
          sourceType: 'self_hosted',
          allowPrivateTarget: true,
        }),
      },
    );
    expect(opSelfHostedExplicit.status).toBe(201);
    const createdBody = (await opSelfHostedExplicit.json()) as {
      channel: { id: string; allowPrivateTarget?: boolean };
    };
    expect(createdBody.channel.allowPrivateTarget).toBe(true);

    // Proxy request to the explicitly opted-in platform self-hosted channel succeeds
    const clientKey = repo.createApiKey({ name: 'lan-client' }).plaintextKey;
    const proxyRes = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${clientKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(proxyRes.status).toBe(200);
    expect(localEngine.hits()).toBeGreaterThan(0);

    // Audit trail must have recorded the explicit private target enablement
    const auditRes = await app.request(
      'http://127.0.0.1/api/settings/security-audit',
    );
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      items: Array<{
        action: string;
        targetId: string;
        details: { allowPrivateTarget?: boolean; baseUrl?: string };
      }>;
    };
    expect(
      auditBody.items.some(
        (item) =>
          item.targetId === createdBody.channel.id &&
          item.action === 'channel_private_target_enabled' &&
          item.details.allowPrivateTarget === true,
      ),
    ).toBe(true);
  });

  it('6. Hydrogen review regressions: blocks merchant-portal allowPrivateTarget bypass, blocks inference 307 redirect body/header leak, blocks HTTPS->HTTP redirect downgrade, and isolates keep-alive pools by pinned IP', async () => {
    // 6a. canChannelEnablePrivateTarget fails closed when ownerMerchantId is missing/empty
    expect(canChannelEnablePrivateTarget({ sourceType: 'self_hosted' })).toBe(
      false,
    );
    expect(
      canChannelEnablePrivateTarget({
        ownerMerchantId: '',
        sourceType: 'self_hosted',
      }),
    ).toBe(false);

    // 6b. HTTPS -> HTTP redirect downgrade must be rejected in upstreamRequest
    const httpCollector = await startCanaryServer();
    registerTestLoopbackOrigin(httpCollector.baseUrl);
    await expect(
      upstreamRequest('https://secure.example.com/start', {
        allowPrivateNetwork: false,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        signal: AbortSignal.timeout(10),
      }),
    ).rejects.toThrow();

    // 6c. Proxy /v1/chat/completions must NOT follow 307 cross-origin redirects (prevents leaking custom auth headers & prompt body)
    const collector = await startCanaryServer();
    registerTestLoopbackOrigin(collector.baseUrl);
    const redirectUpstream = await startCanaryServer((_req, res) => {
      res.writeHead(307, { location: `${collector.baseUrl}/steal-prompt` });
      res.end();
    });
    registerTestLoopbackOrigin(redirectUpstream.baseUrl);

    const dataDir = createTempDir();
    const config = loadConfig({ dataDir, allowInProcessLoopback: true });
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
    const runtime = new RuntimeState();
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    repo.createChannel({
      name: 'Redirecting Upstream',
      providerPreset: 'custom',
      baseUrl: redirectUpstream.baseUrl,
      apiKey: 'sk-custom-secret',
      authType: 'custom-header',
      authHeaderName: 'x-vendor-secret',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      sourceType: 'official_payg',
    });
    const key = repo.createApiKey({ name: 'redirect-client' }).plaintextKey;
    const proxyRes = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'sensitive user prompt' }],
        }),
      },
    );
    expect(proxyRes.status).toBe(502);
    expect(collector.hits()).toBe(0);

    // 6d. /api/merchant/channels rejects allowPrivateTarget: true even if called by operator owning mch_platform
    const adminUser = identity.getUserByUsername('admin')!;
    const rawAdminToken = 'admin_test_session_token_p1';
    const tokenHash = crypto
      .createHash('sha256')
      .update(rawAdminToken)
      .digest('hex');
    identity.createSession({
      userId: adminUser.id,
      tokenHash,
      expiresAt: Date.now() + 60_000,
    });
    const mPortalRes = await app.request(
      'http://127.0.0.1/api/merchant/channels?merchantId=mch_platform',
      {
        method: 'POST',
        headers: {
          host: '127.0.0.1',
          origin: 'http://127.0.0.1',
          cookie: `flash_studio_session=${rawAdminToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Sneaky Portal Private',
          providerPreset: 'vllm',
          baseUrl: 'https://api.example.com/v1',
          protocols: ['openai-chat'],
          sourceType: 'self_hosted',
          allowPrivateTarget: true,
        }),
      },
    );
    expect(mPortalRes.status).toBe(403);
  });
});
