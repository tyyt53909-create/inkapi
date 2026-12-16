import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import type { MysteryShopperEngine } from '../server/core/mystery-shopper.js';
import { scanRequestInput } from '../server/core/proxy.js';
import {
  getPublicMarketReputation,
  invalidateReputationCache,
} from '../server/core/reputation.js';
import { countRequestInputTokens } from '../server/core/token-counter.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-p5-refactor-'));
  tempDirs.push(dir);
  return dir;
}

function createTestEnv() {
  const dataDir = createTempDir();
  const dbPath = path.join(dataDir, 'flash.db');
  const db = new FlashDatabase(dbPath);
  openDbs.push(db);
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    DB_PATH: dbPath,
    FLASH_SECRET: 'phase5-test-secret-0123456789abcdef',
  });
  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  return { dataDir, db, config, repo, identity };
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

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/flash_studio_session=[^;]+/);
  return match ? match[0] : '';
}

afterEach(() => {
  vi.restoreAllMocks();
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // Ignore already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 5A Backend Refactor & Maintainability', () => {
  it('1. enforces every .ts file under server/ is <= 1,500 lines and uses db.withSavepoint()', () => {
    const serverDir = path.resolve(process.cwd(), 'server');
    const tsFiles = collectServerTsFiles(serverDir);
    expect(tsFiles.length).toBeGreaterThan(20);

    const oversized: Array<{ file: string; lines: number }> = [];
    const manualSavepoints: string[] = [];

    for (const file of tsFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const lines = content.split(/\r?\n/).length;
      const rel = path.relative(process.cwd(), file);
      if (lines > 1500) {
        oversized.push({ file: rel, lines });
      }
      if (rel !== path.join('server', 'db', 'sqlite.ts')) {
        if (/\.exec\(\s*['"`]\s*(?:SAVEPOINT|ROLLBACK\s+TO\s+SAVEPOINT|RELEASE\s+SAVEPOINT)\b/i.test(content)) {
          manualSavepoints.push(rel);
        }
      }
    }

    expect(oversized).toEqual([]);
    expect(manualSavepoints).toEqual([]);
  });

  it('2. db.withSavepoint() handles commit, rollback, nested inner rollback, invalid names, and onInvalidateCache()', () => {
    const { db } = createTestEnv();

    // Commit path
    const committed = db.withSavepoint('sp_test_commit', () => {
      db.setSettingRaw('test_p5_commit', 'yes');
      return 42;
    });
    expect(committed).toBe(42);
    expect(db.getSettingRaw('test_p5_commit')).toBe('yes');

    // Rollback path
    expect(() =>
      db.withSavepoint('sp_test_rollback', () => {
        db.setSettingRaw('test_p5_rollback', 'should_revert');
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(db.getSettingRaw('test_p5_rollback')).toBeUndefined();

    // Nested inner rollback preserves outer savepoint writes
    db.withSavepoint('sp_test_outer', () => {
      db.setSettingRaw('test_p5_outer', 'kept');
      expect(() =>
        db.withSavepoint('sp_test_inner', () => {
          db.setSettingRaw('test_p5_inner', 'reverted');
          throw new Error('inner_fail');
        }),
      ).toThrow('inner_fail');
      db.setSettingRaw('test_p5_outer_after', 'kept_too');
    });
    expect(db.getSettingRaw('test_p5_outer')).toBe('kept');
    expect(db.getSettingRaw('test_p5_outer_after')).toBe('kept_too');
    expect(db.getSettingRaw('test_p5_inner')).toBeUndefined();

    // Invalid savepoint name rejected
    expect(() =>
      db.withSavepoint('bad-name; DROP TABLE settings;', () => 'nope'),
    ).toThrow(/Invalid SQLite savepoint name/);
    expect(() => db.withSavepoint('123invalid', () => 'nope')).toThrow(
      /Invalid SQLite savepoint name/,
    );

    // Cache invalidation listener registration
    const events: string[] = [];
    const unsubscribe = db.onInvalidateCache((reason) => {
      events.push(reason);
    });
    db.invalidateMerchantCache();
    db.invalidateSettingsCache();
    unsubscribe();
    db.invalidateMerchantCache();
    expect(events).toEqual(['merchant', 'settings']);
  });

  it('3. unified POST /api/channels/:id/probe-now and POST /api/verification/channels/:id/probe-now validate haystackBlocks consistently', async () => {
    const { db, config, repo, identity } = createTestEnv();

    const runProbeMock = vi.fn(async () => ({
      skipped: false,
      probeId: 'prb_mock_1',
      channelId: 'ch_1',
      verdict: 'pass' as const,
      score: 100,
    }));
    const fakeMysteryShopper = {
      runProbe: runProbeMock,
      listProbes: () => ({ items: [], total: 0 }),
      getTodayProbeSpentCny: () => 0,
    } as unknown as MysteryShopperEngine;

    const app = createApp({
      config,
      db,
      startedAt: Date.now(),
      repo,
      identity,
      mysteryShopper: fakeMysteryShopper,
    });

    // Seed an operator and log in so operator-guarded probe-now routes authorize
    await identity.createUser({
      username: 'op_probe_p5',
      password: 'OperatorPassword123!',
      role: 'operator',
    });
    const loginResp = await app.request('http://127.0.0.1/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'op_probe_p5',
        password: 'OperatorPassword123!',
      }),
    });
    expect(loginResp.status).toBe(200);
    const opCookie = extractSessionCookie(loginResp);
    expect(opCookie).toContain('flash_studio_session=');

    const channel = repo.createChannel({
      name: 'Probe Target',
      providerPreset: 'custom',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test-probe',
      protocols: ['openai-chat'],
      upstreamModel: 'deepseek-chat',
    });

    // Out-of-range haystackBlocks: 9999 rejected with 400 on BOTH endpoints
    const reqHeaders = {
      'content-type': 'application/json',
      origin: 'http://127.0.0.1',
      cookie: opCookie,
    };
    const respChannelsHigh = await app.request(
      `http://127.0.0.1/api/channels/${channel.id}/probe-now`,
      {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({ suite: 'P2', haystackBlocks: 9999 }),
      },
    );
    expect(respChannelsHigh.status).toBe(400);

    const respVerificationHigh = await app.request(
      `http://127.0.0.1/api/verification/channels/${channel.id}/probe-now`,
      {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({ suite: 'P2', haystackBlocks: 9999 }),
      },
    );
    expect(respVerificationHigh.status).toBe(400);

    // Below minimum (haystackBlocks: 5) also rejected consistently on BOTH endpoints
    const respChannelsLow = await app.request(
      `http://127.0.0.1/api/channels/${channel.id}/probe-now`,
      {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({ suite: 'P2', haystackBlocks: 5 }),
      },
    );
    expect(respChannelsLow.status).toBe(400);

    const respVerificationLow = await app.request(
      `http://127.0.0.1/api/verification/channels/${channel.id}/probe-now`,
      {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({ suite: 'P2', haystackBlocks: 5 }),
      },
    );
    expect(respVerificationLow.status).toBe(400);
    expect(runProbeMock).not.toHaveBeenCalled();

    // Valid haystackBlocks passes through to mysteryShopper on BOTH endpoints
    const respValid1 = await app.request(
      `http://127.0.0.1/api/channels/${channel.id}/probe-now`,
      {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({ suite: 'P2', stream: false, haystackBlocks: 24 }),
      },
    );
    expect(respValid1.status).toBe(200);

    const respValid2 = await app.request(
      `http://127.0.0.1/api/verification/channels/${channel.id}/probe-now`,
      {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({ suite: 'P2', stream: true, haystackBlocks: 32 }),
      },
    );
    expect(respValid2.status).toBe(200);
    expect(runProbeMock).toHaveBeenCalledTimes(2);
    expect(runProbeMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        channelId: channel.id,
        suite: 'P2',
        stream: false,
        haystackBlocks: 24,
      }),
    );
    expect(runProbeMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        channelId: channel.id,
        suite: 'P2',
        stream: true,
        haystackBlocks: 32,
      }),
    );
  });

  it('4. POST /api/me/keys and PATCH /api/me/keys/:id honor dailyCostLimitCny alias (QA-016)', async () => {
    const { db, config, repo, identity } = createTestEnv();
    db.updateSystemSettings({
      registrationMode: 'open',
      auth: {
        ...db.getSystemSettings().auth,
        requireLogin: true,
        allowPublicRegister: true,
      },
    });
    const app = createApp({
      config,
      db,
      startedAt: Date.now(),
      repo,
      identity,
    });

    // Seed an operator so registration is open, then register a regular user with wallet
    await identity.createUser({
      username: 'admin_qa016',
      password: 'AdminPassword123!',
      role: 'operator',
    });

    const regResp = await app.request('http://127.0.0.1/api/auth/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
      },
      body: JSON.stringify({
        username: 'alice_qa016',
        password: 'AlicePassword123!',
      }),
    });
    expect(regResp.status).toBe(201);
    const cookie = extractSessionCookie(regResp);
    expect(cookie).toContain('flash_studio_session=');

    // POST /api/me/keys using dailyCostLimitCny alias
    const createResp = await app.request('http://127.0.0.1/api/me/keys', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1',
        cookie,
      },
      body: JSON.stringify({
        name: 'Alias Key',
        dailyCostLimitCny: 12.5,
      }),
    });
    expect(createResp.status).toBe(201);
    const createdJson = (await createResp.json()) as {
      key: {
        id: string;
        dailyCostSoftLimitCny: number | null;
        enforceDailyCostLimit: boolean;
      };
    };
    expect(createdJson.key.dailyCostSoftLimitCny).toBe(12.5);
    expect(createdJson.key.enforceDailyCostLimit).toBe(true);

    // PATCH /api/me/keys/:id using dailyCostLimitCny alias
    const patchResp = await app.request(
      `http://127.0.0.1/api/me/keys/${createdJson.key.id}`,
      {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie,
        },
        body: JSON.stringify({
          dailyCostLimitCny: 25,
        }),
      },
    );
    expect(patchResp.status).toBe(200);
    const patchedJson = (await patchResp.json()) as {
      key: {
        dailyCostSoftLimitCny: number | null;
        enforceDailyCostLimit: boolean;
      };
    };
    expect(patchedJson.key.dailyCostSoftLimitCny).toBe(25);
    expect(patchedJson.key.enforceDailyCostLimit).toBe(true);

    // PATCH /api/me/keys/:id clearing via dailyCostLimitCny: null
    const clearResp = await app.request(
      `http://127.0.0.1/api/me/keys/${createdJson.key.id}`,
      {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
          cookie,
        },
        body: JSON.stringify({
          dailyCostLimitCny: null,
        }),
      },
    );
    expect(clearResp.status).toBe(200);
    const clearedJson = (await clearResp.json()) as {
      key: {
        dailyCostSoftLimitCny: number | null;
        enforceDailyCostLimit: boolean;
      };
    };
    expect(clearedJson.key.dailyCostSoftLimitCny).toBeNull();
    expect(clearedJson.key.enforceDailyCostLimit).toBe(false);
  });

  it('5. getPublicMarketReputation computes accurate aggregates without N+1 SQL and supports short TTL cache + invalidation', () => {
    const { db, repo, identity } = createTestEnv();
    const now = Date.now();

    // Seed 6 merchants with public channels, probes, request logs, and upheld complaints
    const merchantIds: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const user = identity.createUserWithHashSync({
        username: `muser_${i}`,
        passwordHash: 'hash',
        role: 'user',
      });
      const merchant = identity.createMerchant({
        ownerUserId: user.id,
        name: `Merchant ${i}`,
        status: 'active',
        commissionRate: 0.1,
        requiredDepositCny: 0,
      });
      merchantIds.push(merchant.id);
      const ch = repo.createChannel({
        name: `Public Ch ${i}`,
        providerPreset: 'custom',
        baseUrl: `https://m${i}.example.com/v1`,
        apiKey: `sk-m${i}`,
        protocols: ['openai-chat'],
        upstreamModel: 'deepseek-chat',
        ownerMerchantId: merchant.id,
        visibility: 'public',
        enabled: true,
      });

      // Insert 2 probes (1 pass, 1 fail -> 50% pass rate)
      db.raw
        .prepare(
          `INSERT INTO verification_probes
           (id, created_at, channel_id, merchant_id, trigger_type, suite_mask, target_model, verdict, score, probe_cost_cny, evidence_json)
           VALUES (?, ?, ?, ?, 'manual', 'P1', 'deepseek-chat', 'pass', 95, 0, '{}'),
                  (?, ?, ?, ?, 'manual', 'P1', 'deepseek-chat', 'fail', 20, 0, '{}')`,
        )
        .run(`prb_${i}_1`, now - 1_000, ch.id, merchant.id, `prb_${i}_2`, now - 2_000, ch.id, merchant.id);

      // Insert request log with known TTFT
      db.raw
        .prepare(
          `INSERT INTO request_logs
           (id, created_at, channel_id, client_protocol, upstream_protocol, translated, request_model, upstream_model, stream, status_code, outcome, attempts, sticky_hit, ttft_ms, duration_ms, input_tokens, cache_read_tokens, output_tokens)
           VALUES (?, ?, ?, 'openai-chat', 'openai-chat', 0, 'deepseek-chat', 'deepseek-chat', 0, 200, 'success', 1, 0, ?, 500, 100, 0, 50)`,
        )
        .run(`log_${i}`, now - 1_000, ch.id, 100 * i);

      // Insert 1 upheld complaint for even merchants
      if (i % 2 === 0) {
        db.raw
          .prepare(
            `INSERT INTO complaints
             (id, created_at, request_id, complainant_user_id, complainant_wallet_id, merchant_id, channel_id, reason_code, user_evidence, request_snapshot_json, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'wrong_model', 'evidence', '{}', 'upheld_refund_1x')`,
          )
          .run(`cmp_${i}`, now - 1_000, `log_${i}`, user.id, `mem_${i}`, merchant.id, ch.id);
      }
    }

    invalidateReputationCache(db);
    const prepareSpy = vi.spyOn(db.raw, 'prepare');

    // First call: executes constant O(1) number of bulk SQL queries (7 queries total, NOT 4 + 3*N)
    const itemsFirst = getPublicMarketReputation(db, now);
    const firstQueryCount = prepareSpy.mock.calls.length;
    expect(itemsFirst.length).toBe(6);
    expect(firstQueryCount).toBeLessThanOrEqual(8);

    // Verify metric accuracy across merchants
    const m2 = itemsFirst.find((it) => it.merchantId === merchantIds[1]);
    const m3 = itemsFirst.find((it) => it.merchantId === merchantIds[2]);
    expect(m2).toBeDefined();
    expect(m2!.probeCount7d).toBe(2);
    expect(m2!.probePassRate7d).toBe(50);
    expect(m2!.avgTtftMs7d).toBe(200);
    expect(m2!.upheldComplaintCount30d).toBe(1);
    expect(m3).toBeDefined();
    expect(m3!.avgTtftMs7d).toBe(300);
    expect(m3!.upheldComplaintCount30d).toBe(0);

    // Second call within TTL (5,000ms) hits cache with 0 SQL queries
    prepareSpy.mockClear();
    const itemsCached = getPublicMarketReputation(db, now + 1_000);
    expect(prepareSpy.mock.calls.length).toBe(0);
    expect(itemsCached).toEqual(itemsFirst);

    // Explicit invalidation forces fresh query
    invalidateReputationCache(db);
    prepareSpy.mockClear();
    const itemsAfterInvalidate = getPublicMarketReputation(db, now + 1_500);
    expect(prepareSpy.mock.calls.length).toBe(firstQueryCount);
    expect(itemsAfterInvalidate.length).toBe(6);

    // Adding a 7th merchant + channel automatically busts cache via db.onInvalidateCache
    // and keeps SQL query count IDENTICAL (confirming zero N+1 growth!)
    const u7 = identity.createUserWithHashSync({
      username: 'muser_7',
      passwordHash: 'hash',
      role: 'user',
    });
    const m7 = identity.createMerchant({
      ownerUserId: u7.id,
      name: 'Merchant 7',
      status: 'active',
      commissionRate: 0.1,
      requiredDepositCny: 0,
    });
    repo.createChannel({
      name: 'Public Ch 7',
      providerPreset: 'custom',
      baseUrl: 'https://m7.example.com/v1',
      apiKey: 'sk-m7',
      protocols: ['openai-chat'],
      upstreamModel: 'deepseek-chat',
      ownerMerchantId: m7.id,
      visibility: 'public',
      enabled: true,
    });

    prepareSpy.mockClear();
    const itemsWith7 = getPublicMarketReputation(db, now + 2_000);
    expect(itemsWith7.length).toBe(7);
    expect(prepareSpy.mock.calls.length).toBe(firstQueryCount);
  });

  it('6. single-pass scanRequestInput matches countRequestInputTokens and char/context estimates across payloads', () => {
    const payloads: Array<{
      name: string;
      model: string;
      body: Record<string, unknown>;
    }> = [
      {
        name: 'string chat messages + system',
        model: 'deepseek-chat',
        body: {
          model: 'deepseek-chat',
          system: 'You are a concise assistant. 你好世界。',
          messages: [
            { role: 'user', content: 'Explain SQLite savepoints briefly.' },
            { role: 'assistant', content: 'Savepoints provide nested transactions.' },
            { role: 'user', content: 'Give a TypeScript example with 中文注释.' },
          ],
        },
      },
      {
        name: 'responses API array input + instructions + tools',
        model: 'gpt-4o',
        body: {
          model: 'gpt-4o',
          instructions: 'Follow JSON schema strictly.',
          input: [
            {
              role: 'user',
              content: [
                { type: 'input_text', text: 'Summarize the weather in Tokyo.' },
                { type: 'input_text', text: 'Use Celsius and include 3 bullet points.' },
              ],
            },
          ],
          tools: [
            {
              type: 'function',
              name: 'get_weather',
              description: 'Fetches current weather by city name.',
              parameters: {
                type: 'object',
                properties: {
                  city: { type: 'string', description: 'City name' },
                  unit: { type: 'string', enum: ['c', 'f'] },
                },
                required: ['city'],
              },
            },
          ],
        },
      },
      {
        name: 'anthropic multimodal content with large base64 payload',
        model: 'claude-3-7-sonnet',
        body: {
          model: 'claude-3-7-sonnet',
          system: [{ type: 'text', text: 'Analyze attached image.' }],
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'What is shown in this chart? 请分析图表趋势。' },
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: 'image/png',
                    data: 'A'.repeat(5_000),
                  },
                },
              ],
            },
          ],
        },
      },
      {
        name: 'empty body',
        model: 'deepseek-v4.1-flash',
        body: { model: 'deepseek-v4.1-flash' },
      },
    ];

    for (const tc of payloads) {
      const expectedTokens = countRequestInputTokens(tc.body, tc.model);
      const scanned = scanRequestInput(tc.body, tc.model);

      expect(scanned.inputTokens, tc.name).toBe(expectedTokens);
      expect(scanned.estimatedContextTokens, tc.name).toBeGreaterThanOrEqual(256);

      if (tc.name === 'empty body') {
        expect(scanned.totalChars).toBe(0);
        expect(scanned.asciiChars).toBe(0);
        expect(scanned.nonAsciiChars).toBe(0);
        expect(scanned.estimatedContextTokens).toBe(256);
      } else {
        expect(scanned.totalChars, tc.name).toBeGreaterThan(0);
        expect(scanned.asciiChars + scanned.nonAsciiChars, tc.name).toBeGreaterThan(0);
      }
    }

    // Verify exact ASCII & non-ASCII char counts on a deterministic payload
    const simpleBody = {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Hello世界123' }],
    };
    const simpleScan = scanRequestInput(simpleBody, 'gpt-4o');
    // Keys 'role'/'content' are not counted (includeObjectKeys=false), values are 'user' (4 ASCII) + 'Hello世界123' (8 ASCII + 2 non-ASCII)
    expect(simpleScan.asciiChars).toBe(12);
    expect(simpleScan.nonAsciiChars).toBe(2);
    expect(simpleScan.totalChars).toBe(14);
    expect(simpleScan.estimatedContextTokens).toBe(
      Math.ceil(12 / 4 + 2 / 1.8) + 256,
    );
  });

  it('7. [Hydrogen P1-1] POST /api/channels/:id/duplicate enforces featureFlags.multiHopResale and validateChannelResaleMutation', async () => {
    const { dataDir, db, repo, identity } = createTestEnv();
    const config = loadConfig({
      dataDir,
      allowInProcessLoopback: true,
    });
    db.updateSystemSettings({
      merchantOnboarding: 'approval',
      featureFlags: {
        merchantSelfService: true,
        multiHopResale: true,
        publicMarket: true,
      },
    });
    const app = createApp({ config, db, repo, identity, startedAt: Date.now() });

    const sellerWallet = repo.createMember({
      name: 'dup-seller-wallet',
      totalCostLimitCny: 200,
    });
    const sellerUser = await identity.createUser({
      username: 'dup_seller',
      password: 'Password123!',
      role: 'user',
      walletMemberId: sellerWallet.id,
    });
    const sellerMch = identity.createMerchant({
      ownerUserId: sellerUser.id,
      name: 'Dup Seller Shop',
      requiredDepositCny: 0,
    });

    const rootCh = repo.createChannel({
      name: 'Root Ch',
      providerPreset: 'deepseek-official',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-root',
      upstreamModel: 'deepseek-chat',
      protocols: ['openai-chat'],
      ownerMerchantId: 'mch_platform',
      visibility: 'public',
      sourceType: 'official_payg',
      allowResale: true,
    });

    const wrapperCh = repo.createChannel({
      name: 'Wrapper Ch',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: 'deepseek-chat',
      protocols: ['openai-chat'],
      ownerMerchantId: sellerMch.id,
      visibility: 'public',
      sourceType: 'official_payg',
      upstreamChannelId: rootCh.id,
      merchantMultiplier: 1.1,
      allowResale: true,
    });

    // Turn multiHopResale OFF -> duplicating resale wrapper must be blocked with 403
    db.updateSystemSettings({ featureFlags: { multiHopResale: false } });
    const blockedFlagRes = await app.request(
      `http://127.0.0.1/api/channels/${wrapperCh.id}/duplicate`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
        },
        body: '{}',
      },
    );
    expect(blockedFlagRes.status).toBe(403);

    // Turn multiHopResale ON, but disable allowResale on root -> duplicate must fail validation (400)
    db.updateSystemSettings({ featureFlags: { multiHopResale: true } });
    repo.updateChannel(rootCh.id, { allowResale: false });
    const blockedChainRes = await app.request(
      `http://127.0.0.1/api/channels/${wrapperCh.id}/duplicate`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
        },
        body: '{}',
      },
    );
    expect(blockedChainRes.status).toBe(400);
  });

  it('8. [Hydrogen P1-2] GET /v1/quota returns accurate boundUserCount and isSharedWallet on member summary', async () => {
    const { db, config, repo, identity } = createTestEnv();
    const app = createApp({ config, db, repo, identity, startedAt: Date.now() });

    // Personal wallet whose name happens to contain "team" -> bound to 1 user -> isSharedWallet MUST be false!
    const personalWallet = repo.createMember({
      name: 'team_lead_personal_wallet',
      totalCostLimitCny: 50,
    });
    const leadUser = await identity.createUser({
      username: 'team_lead',
      password: 'Password123!',
      role: 'user',
      walletMemberId: personalWallet.id,
    });
    const leadKey = repo.createApiKey({
      name: 'lead-key',
      memberId: personalWallet.id,
      ownerUserId: leadUser.id,
    });

    const soloRes = await app.request('http://127.0.0.1/v1/quota', {
      headers: { authorization: `Bearer ${leadKey.plaintextKey}` },
    });
    expect(soloRes.status).toBe(200);
    const soloJson = (await soloRes.json()) as {
      member: { boundUserCount: number; isSharedWallet: boolean };
    };
    expect(soloJson.member.boundUserCount).toBe(1);
    expect(soloJson.member.isSharedWallet).toBe(false);

    // Bind a second user to the same wallet -> boundUserCount = 2, isSharedWallet = true!
    await identity.createUser({
      username: 'second_member',
      password: 'Password123!',
      role: 'user',
      walletMemberId: personalWallet.id,
    });

    const sharedRes = await app.request('http://127.0.0.1/v1/quota', {
      headers: { authorization: `Bearer ${leadKey.plaintextKey}` },
    });
    expect(sharedRes.status).toBe(200);
    const sharedJson = (await sharedRes.json()) as {
      member: { boundUserCount: number; isSharedWallet: boolean };
    };
    expect(sharedJson.member.boundUserCount).toBe(2);
    expect(sharedJson.member.isSharedWallet).toBe(true);
  });

  it('9. [Hydrogen P2-1] getPublicMarketReputation honors CH- invite grants on team resale parents and hides resale wrappers when multiHopResale is false', async () => {
    const { db, repo, identity } = createTestEnv();
    db.updateSystemSettings({
      featureFlags: {
        publicMarket: true,
        multiHopResale: true,
        merchantSelfService: true,
      },
    });

    const rootOwner = await identity.createUser({
      username: 'rep_root_owner',
      password: 'Password123!',
      role: 'user',
    });
    const rootMch = identity.createMerchant({
      ownerUserId: rootOwner.id,
      name: 'Root Supply Mch',
      requiredDepositCny: 0,
    });
    const teamRootCh = repo.createChannel({
      name: 'Team Root Ch',
      providerPreset: 'deepseek-official',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-team-root',
      upstreamModel: 'deepseek-chat',
      protocols: ['openai-chat'],
      ownerMerchantId: rootMch.id,
      visibility: 'team',
      sourceType: 'official_payg',
      allowResale: true,
    });

    const resellerOwner = await identity.createUser({
      username: 'rep_reseller',
      password: 'Password123!',
      role: 'user',
    });
    const resellerMch = identity.createMerchant({
      ownerUserId: resellerOwner.id,
      name: 'Public Reseller Mch',
      requiredDepositCny: 0,
    });

    // Grant access to teamRootCh via CH- invite grant (QA-011)
    db.raw
      .prepare(
        `INSERT INTO channel_invites (id, code, channel_id, merchant_id, max_uses, used_count, expires_at, enabled, note, created_at)
         VALUES ('cinv_1', 'CH-TEST-0001', ?, ?, 5, 1, NULL, 1, '', ?)`,
      )
      .run(teamRootCh.id, rootMch.id, Date.now());
    db.raw
      .prepare(
        `INSERT INTO channel_invite_grants (id, invite_id, channel_id, user_id, wallet_member_id, created_at)
         VALUES ('cigr_1', 'cinv_1', ?, ?, NULL, ?)`,
      )
      .run(teamRootCh.id, resellerOwner.id, Date.now());

    repo.createChannel({
      name: 'Public Resale Over Team Invite',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: 'deepseek-chat',
      protocols: ['openai-chat'],
      ownerMerchantId: resellerMch.id,
      visibility: 'public',
      sourceType: 'official_payg',
      upstreamChannelId: teamRootCh.id,
      merchantMultiplier: 1.1,
    });
    invalidateReputationCache(db);

    const itemsWhenMultiHopOn = getPublicMarketReputation(db);
    expect(
      itemsWhenMultiHopOn.some((it) => it.merchantId === resellerMch.id),
    ).toBe(true);

    // Disable multiHopResale -> public resale wrapper should no longer appear in market reputation
    db.updateSystemSettings({ featureFlags: { multiHopResale: false } });
    invalidateReputationCache(db);
    const itemsWhenMultiHopOff = getPublicMarketReputation(db);
    expect(
      itemsWhenMultiHopOff.some((it) => it.merchantId === resellerMch.id),
    ).toBe(false);
  });
});
