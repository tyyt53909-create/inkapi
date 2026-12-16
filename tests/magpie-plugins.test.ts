import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  MagpieBridgeClient,
  probeMagpieGatewayQuota,
} from '../server/core/magpie-plugins/bridge-client.js';
import { MagpiePluginManager } from '../server/core/magpie-plugins/index.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startLocalHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; hits: () => number }> {
  let hitCount = 0;
  const server = http.createServer((req, res) => {
    hitCount += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local test HTTP server');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    hits: () => hitCount,
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeMockOpenCodePlugin(dir: string): string {
  const filePath = path.join(dir, 'mock-sub-plugin.mjs');
  const code = `
export async function MockSubPlugin(input) {
  return {
    auth: {
      provider: 'mock-sub',
      methods: [
        {
          type: 'oauth',
          label: 'Sign in with Device Code',
          async authorize() {
            return {
              url: 'https://auth.mock-sub.example/device',
              instructions: 'Enter code: ABCD-1234 to approve sign-in',
              method: 'auto',
              async callback() {
                return {
                  type: 'success',
                  access: 'tok_initial_secret_access_123',
                  refresh: 'tok_refresh_secret_456',
                  expires: Date.now() + 3600_000,
                  email: 'tester@mock-sub.example',
                };
              },
            };
          },
        },
        {
          type: 'oauth',
          label: 'Sign in with Paste Code',
          async authorize() {
            return {
              url: 'https://auth.mock-sub.example/oauth',
              instructions: 'Paste the code returned in your browser',
              method: 'code',
              async callback(code) {
                if (code !== 'VALID-CODE-999') {
                  return { type: 'failed', error: 'invalid code' };
                }
                return {
                  type: 'success',
                  access: 'tok_code_secret_789',
                  refresh: 'tok_code_refresh_000',
                  expires: Date.now() + 7200_000,
                  email: 'code-user@mock-sub.example',
                };
              },
            };
          },
        },
        {
          type: 'api',
          label: 'Direct API Key',
        },
      ],
      async loader(getAuth) {
        return {
          baseURL: 'https://magpie-plugin.local/mock-sub',
          async fetch(url, init = {}) {
            const auth = await getAuth();
            // Simulate token refresh persistence via client.auth.set
            if (auth && auth.access === 'tok_initial_secret_access_123' && input?.client?.auth?.set) {
              await input.client.auth.set({
                path: { id: 'mock-sub' },
                body: {
                  ...auth,
                  access: 'tok_refreshed_secret_999',
                },
              });
            }
            const parsedBody = init.body ? JSON.parse(String(init.body)) : {};
            const reply = {
              id: 'chatcmpl-mock-sub',
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: parsedBody.model || 'mock-sub/flash-1',
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: 'OK_FROM_MAGPIE_NATIVE_PLUGIN:' + (auth?.access ? 'AUTHED' : 'NOAUTH'),
                  },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 8, completion_tokens: 6, total_tokens: 14 },
            };
            return new Response(JSON.stringify(reply), {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'x-magpie-sign-in': 'renewed',
              },
            });
          },
        };
      },
      async usage() {
        return {
          balance: { currency: 'USD', remaining: 12.5, total: 20, used: 7.5 },
          windows: [
            { name: '5 hours', used: 22, remaining: 78, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
            { name: '7 days', used: 40, remaining: 60, resetsAt: new Date(Date.now() + 86400_000).toISOString() },
          ],
        };
      },
    },
    provider: {
      id: 'mock-sub',
      async models() {
        return {
          'mock-sub/flash-1': { id: 'mock-sub/flash-1', name: 'Mock Flash 1' },
          'mock-sub/pro-2': { id: 'mock-sub/pro-2', name: 'Mock Pro 2' },
        };
      },
    },
  };
}
export default { id: 'mock-sub', server: MockSubPlugin };
`;
  fs.writeFileSync(filePath, code, 'utf8');
  return filePath;
}

describe('Dual-mode Magpie subscription plugin system', () => {
  it('installs native OpenCode/Magpie plugin, completes OAuth/API logins, binds channel, dispatches proxy requests with token refresh, and probes quota without leaking secrets', async () => {
    const dataDir = createTempDir('flash-magpie-data-');
    const pluginSrcDir = createTempDir('flash-magpie-src-');
    const pluginFile = writeMockOpenCodePlugin(pluginSrcDir);

    const config = loadConfig({
      dataDir,
      host: '127.0.0.1',
      port: 3456,
      envAdminPassword: '',
      secret: 'test-master-secret-32-chars-minimum-1234',
      allowInProcessLoopback: true,
    });
    const db = new FlashDatabase(config.dbPath, { singleMerchant: true });
    const magpiePlugins = new MagpiePluginManager(
      db,
      config.secret,
      config.dataDir,
    );
    const app = createApp({
      config,
      db,
      startedAt: Date.now(),
      magpiePlugins,
    });

    try {
      const apiHeaders = {
        'content-type': 'application/json',
        'x-requested-with': 'FlashStudio',
        origin: 'http://localhost',
      };

      // 1. Install local mock plugin natively
      const installRes = await app.request(
        '/api/channels/magpie-plugins/install',
        {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({ mode: 'native', packageName: pluginFile }),
        },
      );
      expect(installRes.status).toBe(200);
      const installJson = (await installRes.json()) as {
        ok: boolean;
        providers: Array<{ providerId: string; methods: Array<{ label: string }> }>;
      };
      expect(installJson.ok).toBe(true);
      expect(installJson.providers[0]?.providerId).toBe('mock-sub');
      expect(installJson.providers[0]?.methods).toHaveLength(3);

      // 2. OAuth auto flow (device code)
      const startAutoRes = await app.request(
        '/api/channels/magpie-plugins/login/start',
        {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({
            mode: 'native',
            providerId: 'mock-sub',
            methodIndex: 0,
            accountLabel: 'Mock Device Sub',
          }),
        },
      );
      expect(startAutoRes.status).toBe(200);
      const startAutoJson = (await startAutoRes.json()) as {
        ok: boolean;
        session: {
          id: string;
          deviceCode?: string;
          url?: string;
          status: string;
          accountId?: string;
        };
      };
      expect(startAutoJson.session.deviceCode).toBe('ABCD-1234');
      expect(startAutoJson.session.url).toBe('https://auth.mock-sub.example/device');

      // Wait briefly for background auto callback to finish
      let polled = startAutoJson.session;
      for (let i = 0; i < 20 && polled.status === 'pending'; i++) {
        await new Promise((r) => setTimeout(r, 25));
        const pollRes = await app.request(
          `/api/channels/magpie-plugins/login/${polled.id}`,
        );
        const pollJson = (await pollRes.json()) as { session: typeof polled };
        polled = pollJson.session;
      }
      expect(polled.status).toBe('success');
      expect(polled.accountId).toBeTruthy();
      const autoAccountId = polled.accountId!;

      // 3. OAuth manual code flow
      const startCodeRes = await app.request(
        '/api/channels/magpie-plugins/login/start',
        {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({
            mode: 'native',
            providerId: 'mock-sub',
            methodIndex: 1,
          }),
        },
      );
      expect(startCodeRes.status).toBe(200);
      const startCodeJson = (await startCodeRes.json()) as {
        session: { id: string; status: string };
      };
      expect(startCodeJson.session.status).toBe('awaiting_code');

      const submitCodeRes = await app.request(
        `/api/channels/magpie-plugins/login/${startCodeJson.session.id}/code`,
        {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({ code: 'VALID-CODE-999' }),
        },
      );
      expect(submitCodeRes.status).toBe(200);
      const submitCodeJson = (await submitCodeRes.json()) as {
        session: { status: string; accountId?: string };
      };
      expect(submitCodeJson.session.status).toBe('success');

      // 4. API key flow
      const startApiRes = await app.request(
        '/api/channels/magpie-plugins/login/start',
        {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({
            mode: 'native',
            providerId: 'mock-sub',
            methodIndex: 2,
            inputs: { apiKey: 'sk-mock-secret-xyz' },
          }),
        },
      );
      expect(startApiRes.status).toBe(200);
      const startApiJson = (await startApiRes.json()) as {
        session: { status: string };
      };
      expect(startApiJson.session.status).toBe('success');

      // 5. Status must never leak raw secrets
      const statusRes = await app.request('/api/channels/magpie-plugins/status');
      expect(statusRes.status).toBe(200);
      const statusText = await statusRes.text();
      expect(statusText).not.toContain('tok_initial_secret_access_123');
      expect(statusText).not.toContain('tok_refresh_secret_456');
      expect(statusText).not.toContain('sk-mock-secret-xyz');

      // 6. Create Flash Studio channel bound to the signed-in native account
      const createChRes = await app.request('/api/channels', {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          name: 'Mock Magpie Sub Channel',
          providerPreset: 'magpie-plugin',
          providerLabel: 'Mock Sub',
          baseUrl: 'https://magpie-plugin.local/mock-sub',
          authType: 'none',
          upstreamModel: '*',
          modelPatterns: ['mock-sub/flash-1', 'mock-sub/pro-2'],
          protocols: ['openai-chat'],
          tier: 1,
          sourceType: 'subscription_relay',
          riskAcknowledged: true,
          magpiePluginAccountId: autoAccountId,
        }),
      });
      expect(createChRes.status).toBe(201);
      const createChJson = (await createChRes.json()) as {
        channel: { id: string; magpiePluginAccount?: { id: string } };
      };
      const channelId = createChJson.channel.id;
      expect(createChJson.channel.magpiePluginAccount?.id).toBe(autoAccountId);

      // 6b. Editing an existing native Magpie plugin channel (PATCH) preserves virtual URL support without weakening SSRF
      const patchNativeOk = await app.request(`/api/channels/${channelId}`, {
        method: 'PATCH',
        headers: apiHeaders,
        body: JSON.stringify({
          name: 'Mock Magpie Sub Channel Updated',
          baseUrl: 'https://magpie-plugin.local/mock-sub',
          sourceType: 'subscription_relay',
          ownerMerchantId: 'mch_platform',
          magpiePluginAccountId: autoAccountId,
        }),
      });
      expect(patchNativeOk.status).toBe(200);
      const patchNativeJson = (await patchNativeOk.json()) as {
        channel: { name: string; magpiePluginAccount?: { id: string } };
      };
      expect(patchNativeJson.channel.name).toBe(
        'Mock Magpie Sub Channel Updated',
      );
      expect(patchNativeJson.channel.magpiePluginAccount?.id).toBe(
        autoAccountId,
      );

      // Invalid magpiePluginAccountId must be rejected on PATCH
      const patchBadAcc = await app.request(`/api/channels/${channelId}`, {
        method: 'PATCH',
        headers: apiHeaders,
        body: JSON.stringify({
          magpiePluginAccountId: 'mpa_does_not_exist',
        }),
      });
      expect(patchBadAcc.status).toBe(400);

      // Non-virtual private baseUrl must still be rejected by SSRF checks on PATCH
      const patchPrivateBlocked = await app.request(
        `/api/channels/${channelId}`,
        {
          method: 'PATCH',
          headers: apiHeaders,
          body: JSON.stringify({
            baseUrl: 'http://127.0.0.1:9999',
          }),
        },
      );
      expect(patchPrivateBlocked.status).toBe(400);

      // 7. Issue a gateway key & dispatch real /v1/chat/completions through Flash Studio proxy
      const keyRes = await app.request('/api/keys', {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ name: 'test-sub-key' }),
      });
      expect(keyRes.status).toBe(201);
      const keyJson = (await keyRes.json()) as { plaintextKey: string };

      const chatRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${keyJson.plaintextKey}`,
        },
        body: JSON.stringify({
          model: 'mock-sub/flash-1',
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
      });
      expect(chatRes.status).toBe(200);
      expect(chatRes.headers.get('x-magpie-sign-in')).toBeNull();
      const chatJson = (await chatRes.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(chatJson.choices[0]?.message.content).toBe(
        'OK_FROM_MAGPIE_NATIVE_PLUGIN:AUTHED',
      );

      // Verify token refresh persisted encrypted in SQLite via client.auth.set
      const updatedAccount = magpiePlugins.repo.getAccount(autoAccountId);
      expect(updatedAccount?.auth?.access).toBe('tok_refreshed_secret_999');

      // 8. Probe quota via auth.usage
      const quotaSnap = await magpiePlugins.probeQuotaForChannel(channelId);
      expect(quotaSnap).not.toBeNull();
      expect(quotaSnap?.rolling?.percent).toBe(22);
      expect(quotaSnap?.weekly?.percent).toBe(40);
      expect(quotaSnap?.balance?.remaining).toBe(12.5);

      // 9. Bridge account import helper
      const importRes = await app.request(
        '/api/channels/magpie-plugins/bridge/import-account',
        {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({
            providerId: 'codex',
            user: 'alice@example.com',
            plan: 'plus',
            providerName: 'ChatGPT',
            models: ['codex/gpt-5'],
          }),
        },
      );
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as {
        ok: boolean;
        account: { mode: string; providerId: string };
      };
      expect(importJson.ok).toBe(true);
      expect(importJson.account.mode).toBe('bridge');
      expect(importJson.account.providerId).toBe('codex');
    } finally {
      db.close();
    }
  });

  it('enforces SSRF fail-closed across bridge-client and native-host while preserving controlled loopback Magpie bridge access', async () => {
    const canary = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ provider: 'codex', user: 'leaked', windows: [{ name: '5h', used: 99, remaining: 1 }] }],
        }),
      );
    });

    let redirectMode = false;
    const bridgeServer = await startLocalHttpServer((req, res) => {
      if (redirectMode) {
        res.writeHead(302, { location: `${canary.baseUrl}/v1/magpie/quotas` });
        res.end();
        return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ id: 'codex/gpt-5', owned_by: 'codex' }],
          }),
        );
        return;
      }
      if (req.url === '/v1/magpie/quotas') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                provider: 'claude',
                user: 'bob@example.com',
                plan: 'pro',
                windows: [{ name: '5h', used: 12, remaining: 88 }],
              },
              {
                provider: 'codex',
                user: 'alice@example.com',
                plan: 'plus',
                windows: [{ name: '5h', used: 35, remaining: 65 }],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dataDir = createTempDir('flash-magpie-ssrf-data-');
    const pluginSrcDir = createTempDir('flash-magpie-ssrf-src-');
    const db = new FlashDatabase(path.join(dataDir, 'test.sqlite'), {
      singleMerchant: true,
    });
    const manager = new MagpiePluginManager(
      db,
      'test-master-secret-32-chars-minimum-1234',
      dataDir,
    );

    try {
      // 1. Controlled loopback bridge communicates cleanly via upstreamRequest
      const bridgeClient = new MagpieBridgeClient(
        manager.repo,
        bridgeServer.baseUrl,
      );
      const bridgeStatus = await bridgeClient.getStatus();
      expect(bridgeStatus.gatewayReachable).toBe(true);
      expect(bridgeStatus.modelsByProvider.codex).toEqual(['codex/gpt-5']);
      expect(bridgeStatus.accounts.some((a) => a.provider === 'codex')).toBe(true);

      const bridgeQuota = await probeMagpieGatewayQuota(bridgeServer.baseUrl, {
        providerId: 'codex',
        trustedBridgeOrigin: bridgeServer.baseUrl,
      });
      expect(bridgeQuota?.rolling?.percent).toBe(35);

      // 1b. Unbound bridge account quota probe matches its exact provider/user rather than items[0]
      const prevBridgeEnv = process.env.MAGPIE_GATEWAY_URL;
      process.env.MAGPIE_GATEWAY_URL = bridgeServer.baseUrl;
      try {
        const bridgeMgr = new MagpiePluginManager(
          db,
          'test-master-secret-32-chars-minimum-1234',
          dataDir,
        );
        const savedCodex = bridgeMgr.bridge.saveBridgeAccount({
          providerId: 'codex',
          accountLabel: 'ChatGPT (alice@example.com)',
          user: 'alice@example.com',
          plan: 'plus',
          providerName: 'ChatGPT',
          models: ['codex/gpt-5'],
        });
        expect(savedCodex.channelId).toBeNull();
        const unboundQuota = await bridgeMgr.probeQuotaForAccount(savedCodex.id);
        expect(unboundQuota?.rolling?.percent).toBe(35);
      } finally {
        if (prevBridgeEnv === undefined) {
          delete process.env.MAGPIE_GATEWAY_URL;
        } else {
          process.env.MAGPIE_GATEWAY_URL = prevBridgeEnv;
        }
      }

      // 2. Non-bridge loopback port is rejected (0 hits to canary)
      const blockedOtherPort = await probeMagpieGatewayQuota(canary.baseUrl, {
        trustedBridgeOrigin: bridgeServer.baseUrl,
      });
      expect(blockedOtherPort).toBeNull();
      expect(canary.hits()).toBe(0);

      // 3. Explicit allowPrivateNetwork: false blocks even the matching bridge origin
      const blockedExplicit = await probeMagpieGatewayQuota(
        bridgeServer.baseUrl,
        {
          allowPrivateNetwork: false,
          trustedBridgeOrigin: bridgeServer.baseUrl,
        },
      );
      expect(blockedExplicit).toBeNull();

      // 4. Metadata / RFC1918 targets are always rejected
      const blockedMeta = await probeMagpieGatewayQuota(
        'http://169.254.169.254',
        { trustedBridgeOrigin: 'http://169.254.169.254' },
      );
      expect(blockedMeta).toBeNull();

      // 5. Redirect escape from loopback bridge is blocked (redirectMode: 'manual')
      redirectMode = true;
      const blockedRedirect = await probeMagpieGatewayQuota(
        bridgeServer.baseUrl,
        { trustedBridgeOrigin: bridgeServer.baseUrl },
      );
      expect(blockedRedirect).toBeNull();
      expect(canary.hits()).toBe(0);

      // 6. Native plugin without custom fetch falls back to fail-closed upstreamRequest
      const ssrfPluginPath = path.join(pluginSrcDir, 'no-custom-fetch-plugin.mjs');
      fs.writeFileSync(
        ssrfPluginPath,
        `
export async function SsrfFallbackPlugin() {
  return {
    auth: {
      provider: 'ssrf-fallback',
      methods: [{ type: 'api', label: 'API Key' }],
      async loader() {
        return {
          baseURL: ${JSON.stringify(canary.baseUrl)},
          apiKey: 'sk-test',
        };
      },
    },
  };
}
export default { id: 'ssrf-fallback', server: SsrfFallbackPlugin };
`,
        'utf8',
      );
      await manager.nativeHost.installPlugin(ssrfPluginPath);
      const loginSession = await manager.nativeHost.startLogin({
        providerId: 'ssrf-fallback',
        methodIndex: 0,
        inputs: { apiKey: 'sk-test' },
      });
      expect(loginSession.status).toBe('success');
      const acc = manager.repo.getAccount(loginSession.accountId!)!;

      await expect(
        manager.nativeHost.listModelsForAccount(acc.id),
      ).rejects.toThrow(/Blocked|禁止|内网|private/i);
      await expect(
        manager.nativeHost.dispatchChannelRequest(acc, {
          url: `${canary.baseUrl}/chat/completions`,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'x', messages: [] }),
          protocol: 'openai-chat',
        }),
      ).rejects.toThrow(/Blocked|禁止|内网|private/i);
      expect(canary.hits()).toBe(0);
    } finally {
      db.close();
    }
  });
});
