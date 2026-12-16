import {
  clearTestLoopbackOrigins as __clearMockOrigins,
  registerTestLoopbackOrigin as __registerMockOrigin,
} from '../server/core/ssrf.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import {
  InvalidIpAllowlistError,
  isClientIpAllowed,
  parseAndValidateIpAllowlist,
} from '../server/core/key-pool-and-ip.js';
import { getPresetById } from '../server/core/presets.js';
import {
  MAINSTREAM_RELAY_PRICING_PRESETS,
  resolvePricingRule,
} from '../server/core/pricing.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import {
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';

function regMockOrigin(origin: string): string {
  __registerMockOrigin(origin);
  return origin;
}

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v014-m1-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to get mock server address');
  }
  return { baseUrl: regMockOrigin(`http://127.0.0.1:${addr.port}`), server };
}

afterEach(async () => {
  __clearMockOrigins();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.14.0 M1: Schema v7, Presets/Protocols, Multi-Key Rotation Pool & Sub-Key IP/CIDR Allowlist', () => {
  it('upgrades schema v6 -> latest idempotently and exposes new presets, protocols, pricing, and observability settings', () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(7);

    const dir = createTempDir();
    const dbPath = path.join(dir, 'upgrade.sqlite');
    const db1 = new FlashDatabase(dbPath);
    const repo1 = new FlashRepository(db1, 'master-secret-v014-test');
    const legacyCh = repo1.createChannel({
      name: 'Legacy Single Key',
      providerPreset: 'deepseek-official',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-legacy-single-9999',
      protocols: ['openai-chat'],
    });
    db1.close();

    // Simulate a v6 SQLite file where user_version = 6 and api_keys_enc_json is empty '[]'
    const raw = new DatabaseSync(dbPath);
    raw.exec("UPDATE channels SET api_keys_enc_json = '[]'; PRAGMA user_version = 6;");
    raw.close();

    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    expect(db2.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const repo2 = new FlashRepository(db2, 'master-secret-v014-test');
    const loaded = repo2.getChannelById(legacyCh.id)!;
    expect(loaded.apiKey).toBe('sk-legacy-single-9999');
    expect(loaded.apiKeys).toEqual(['sk-legacy-single-9999']);

    const settings = db2.getSystemSettings();
    expect(settings.observability).toEqual({
      metricsEnabled: false,
      metricsBearerToken: '',
    });

    expect(getPresetById('gemini-official')?.defaultProtocols).toEqual(['gemini']);
    expect(getPresetById('openrouter')?.defaultProtocols).toContain(
      'openai-embeddings',
    );
    expect(getPresetById('siliconflow')?.defaultProtocols).toContain(
      'openai-embeddings',
    );
    const embRule = resolvePricingRule(
      'text-embedding-3-small',
      'text-embedding-3-small',
      MAINSTREAM_RELAY_PRICING_PRESETS,
    );
    expect(embRule.outputPerM).toBe(0);
    expect(embRule.inputPerM).toBeGreaterThan(0);
  });

  it('validates and matches IPv4, IPv6, CIDR blocks, and IPv4-mapped IPv6 addresses accurately', () => {
    const normalized = parseAndValidateIpAllowlist([
      ' 203.0.113.42 ',
      '10.20.30.99/16',
      '::ffff:192.168.50.77/120',
      '2001:DB8:abcd::1234/48',
      '::1',
      '203.0.113.42', // duplicate
    ]);
    expect(normalized).toEqual([
      '203.0.113.42',
      '10.20.0.0/16',
      '192.168.50.0/24',
      '2001:db8:abcd::1234/48',
      '::1',
    ]);

    expect(isClientIpAllowed('9.9.9.9', [])).toBe(true);
    expect(isClientIpAllowed('203.0.113.42', normalized)).toBe(true);
    expect(isClientIpAllowed('::ffff:203.0.113.42', normalized)).toBe(true);
    expect(isClientIpAllowed('10.20.255.1:54321', normalized)).toBe(true);
    expect(isClientIpAllowed('::ffff:192.168.50.200', normalized)).toBe(true);
    expect(isClientIpAllowed('[2001:db8:abcd:ef01::9]:443', normalized)).toBe(true);
    expect(isClientIpAllowed('::1%lo0', normalized)).toBe(true);

    expect(isClientIpAllowed('203.0.113.43', normalized)).toBe(false);
    expect(isClientIpAllowed('10.21.0.1', normalized)).toBe(false);
    expect(isClientIpAllowed('unknown', normalized)).toBe(false);
    expect(isClientIpAllowed('', normalized)).toBe(false);

    expect(() => parseAndValidateIpAllowlist(['999.1.1.1'])).toThrow(
      InvalidIpAllowlistError,
    );
    expect(() => parseAndValidateIpAllowlist(['10.0.0.0/33'])).toThrow(
      InvalidIpAllowlistError,
    );
    expect(() => parseAndValidateIpAllowlist(['010.0.0.1'])).toThrow(
      InvalidIpAllowlistError,
    );
    expect(() =>
      parseAndValidateIpAllowlist(
        Array.from({ length: 33 }, (_, i) => `198.51.100.${i + 1}`),
      ),
    ).toThrow(InvalidIpAllowlistError);
  });

  it('enforces Sub-Key IP/CIDR allowlist across /v1/* routes and supports Operator + Buyer CRUD', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-ip',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'IP OK' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }),
      );
    });

    const dir = createTempDir();
    const db = new FlashDatabase(path.join(dir, 'ip.sqlite'));
    openDbs.push(db);
    const config = loadConfig({
      secret: 'test-master-secret-ip-v014',
      allowInProcessLoopback: true,
      trustProxy: true,
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);

    repo.createChannel({
      name: 'Mock Upstream',
      providerPreset: 'magpie-local',
      baseUrl: mock.baseUrl,
      sourceType: 'self_hosted',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      allowPrivateTarget: true,
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
    });

    const app = createApp({ config, db, repo, runtime, identity });

    // Invalid CIDR via POST /api/keys returns 400
    const badRes = await app.request('http://127.0.0.1/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Key',
        allowedIps: ['not-an-ip/99'],
      }),
    });
    expect(badRes.status).toBe(400);

    // Valid CIDR allowlist via POST /api/keys
    const createRes = await app.request('http://127.0.0.1/api/keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Corp Subnet Key',
        allowedIps: ['198.51.100.0/24', '2001:db8:1::/48'],
      }),
    });
    expect(createRes.status).toBe(201);
    const createData = (await createRes.json()) as {
      plaintextKey: string;
      key: { id: string; allowedIps: string[] };
    };
    expect(createData.key.allowedIps).toEqual([
      '198.51.100.0/24',
      '2001:db8:1::/48',
    ]);

    // Blocked IP on /v1/models
    const blockedModels = await app.request('http://127.0.0.1/v1/models', {
      headers: {
        authorization: `Bearer ${createData.plaintextKey}`,
        'x-forwarded-for': '203.0.113.88',
      },
    });
    expect(blockedModels.status).toBe(403);
    const blockedModelsJson = (await blockedModels.json()) as {
      error: { code: string };
    };
    expect(blockedModelsJson.error.code).toBe('ip_not_allowed');

    // Blocked IP on /v1/chat/completions (also records 403 error log)
    const blockedChat = await app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${createData.plaintextKey}`,
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.88',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    expect(blockedChat.status).toBe(403);

    // Allowed IPv4-mapped IPv6 in 198.51.100.0/24 succeeds!
    const okChat = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createData.plaintextKey}`,
        'content-type': 'application/json',
        'x-forwarded-for': '::ffff:198.51.100.77',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(okChat.status).toBe(200);
  });

  it('encrypts multi-key pool at rest, never leaks plaintext keys, rotates round-robin, and fails over across sibling keys before cooling down the channel', async () => {
    const seenAuthHeaders: string[] = [];
    let failAlphaCount = 2;
    let failAllKeys = false;

    const primaryUpstream = await startMockServer((req, res) => {
      const auth = String(req.headers.authorization ?? '');
      seenAuthHeaders.push(auth);
      if (failAllKeys || (auth === 'Bearer sk-pool-alpha-1111' && failAlphaCount > 0)) {
        if (!failAllKeys) failAlphaCount -= 1;
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': '20',
        });
        res.end(JSON.stringify({ error: { message: 'Key rate limited' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-pool',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `Served by ${auth}` },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
      );
    });

    const backupUpstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-backup',
          object: 'chat.completion',
          model: 'deepseek-v4.1-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Served by backup tier' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
      );
    });

    const dir = createTempDir();
    const db = new FlashDatabase(path.join(dir, 'pool.sqlite'));
    openDbs.push(db);
    const config = loadConfig({
      secret: 'test-master-secret-pool-v014',
      allowInProcessLoopback: true,
    });
    const repo = new FlashRepository(db, config.secret);
    const identity = new IdentityRepository(db);
    const runtime = new RuntimeState(db);
    const app = createApp({ config, db, repo, runtime, identity });

    // Create Tier 1 channel with 3-key pool via REST API
    const createChRes = await app.request('http://127.0.0.1/api/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Tier1 MultiKey Pool',
        providerPreset: 'magpie-local',
        baseUrl: primaryUpstream.baseUrl,
        authType: 'bearer',
        apiKeys: [
          'sk-pool-alpha-1111',
          'sk-pool-beta-2222',
          'sk-pool-gamma-3333',
        ],
        sourceType: 'self_hosted',
        ownerMerchantId: PLATFORM_MERCHANT_ID,
        allowPrivateTarget: true,
        tier: 1,
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
      }),
    });
    expect(createChRes.status).toBe(201);
    const createChJson = (await createChRes.json()) as {
      channel: {
        id: string;
        apiKeyCount: number;
        maskedApiKeys: string[];
        apiKey?: string;
        apiKeys?: string[];
        runtime?: {
          keyPool?: { totalKeys: number; healthyKeys: number; cooledKeys: number };
        };
      };
    };
    const poolChannelId = createChJson.channel.id;
    expect(createChJson.channel.apiKeyCount).toBe(3);
    expect(createChJson.channel.maskedApiKeys).toHaveLength(3);
    expect(createChJson.channel.apiKey).toBeUndefined();
    expect(createChJson.channel.apiKeys).toBeUndefined();
    expect(JSON.stringify(createChJson)).not.toContain('sk-pool-alpha-1111');
    expect(createChJson.channel.runtime?.keyPool).toEqual({
      totalKeys: 3,
      healthyKeys: 3,
      cooledKeys: 0,
    });

    // Verify encrypted at rest in SQLite
    const rawRow = db.raw
      .prepare('SELECT api_key_enc, api_keys_enc_json FROM channels WHERE id = ?')
      .get(poolChannelId) as { api_key_enc: string; api_keys_enc_json: string };
    expect(rawRow.api_keys_enc_json).not.toContain('sk-pool-alpha-1111');
    expect(JSON.parse(rawRow.api_keys_enc_json)).toHaveLength(3);

    // Verify redacted export does NOT leak apiKeys or metricsBearerToken
    db.updateSystemSettings({
      observability: {
        metricsEnabled: true,
        metricsBearerToken: 'super-secret-prom-token',
      },
    });
    const expRedacted = await app.request('http://127.0.0.1/api/settings/export');
    const expRedactedText = await expRedacted.text();
    expect(expRedactedText).not.toContain('sk-pool-alpha-1111');
    expect(expRedactedText).not.toContain('super-secret-prom-token');

    // Add Tier 2 backup channel
    repo.createChannel({
      name: 'Tier2 Backup',
      providerPreset: 'magpie-local',
      baseUrl: backupUpstream.baseUrl,
      authType: 'none',
      sourceType: 'self_hosted',
      ownerMerchantId: PLATFORM_MERCHANT_ID,
      allowPrivateTarget: true,
      tier: 2,
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
    });

    const wallet = repo.createMember({
      name: 'Buyer Pool Wallet',
      totalCostLimitCny: 50,
      enforceTotalCostLimit: true,
    });
    const { plaintextKey } = repo.createApiKey({
      name: 'Buyer Pool Key',
      memberId: wallet.id,
    });

    // Request 1: hits alpha (429) -> intra-channel failover to beta (200) WITHOUT cooling down Tier 1 channel!
    const r1 = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'req 1' }],
      }),
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-flash-studio-attempts')).toBe('2');
    const r1Body = (await r1.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(r1Body.choices[0]!.message.content).toContain('sk-pool-beta-2222');
    expect(runtime.isInCooldown(poolChannelId)).toBe(false);
    expect(runtime.keyPool.getPoolSummary(poolChannelId, 3)).toEqual({
      totalKeys: 3,
      healthyKeys: 2,
      cooledKeys: 1,
    });

    // Request 2 & Request 3: round-robins across healthy keys (gamma -> beta), skipping cooled alpha!
    seenAuthHeaders.length = 0;
    const r2 = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'req 2' }],
      }),
    });
    const r3 = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'req 3' }],
      }),
    });
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(seenAuthHeaders).toEqual([
      'Bearer sk-pool-gamma-3333',
      'Bearer sk-pool-beta-2222',
    ]);

    // Now force ALL remaining keys in Tier 1 pool to fail with 429 -> Tier 1 cools down & fails over to Tier 2 backup!
    failAllKeys = true;
    const r4 = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'req 4' }],
      }),
    });
    expect(r4.status).toBe(200);
    const r4Body = (await r4.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(r4Body.choices[0]!.message.content).toBe('Served by backup tier');
    expect(runtime.isInCooldown(poolChannelId)).toBe(true);
    expect(runtime.keyPool.getPoolSummary(poolChannelId, 3).healthyKeys).toBe(0);

    // Double-entry ledger zero-sum invariant check
    const ledgerSum = db.raw
      .prepare('SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS s FROM ledger_entries')
      .get() as { s: number };
    expect(Number(ledgerSum.s)).toBe(0);
  });
});
