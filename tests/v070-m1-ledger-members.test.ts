import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { FlashRepository } from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v070-m1-'));
  tempDirs.push(dir);
  return dir;
}

function setupApp() {
  const dataDir = createTempDir();
  const config = loadConfig({ dataDir, allowInProcessLoopback: true });
  const db = new FlashDatabase(config.dbPath);
  const repo = new FlashRepository(db, config.secret);
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    runtime,
    startedAt: Date.now(),
  });
  return { config, db, repo, runtime, app };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.7.0 M1: permanent ledger, members wallet, channel groups & relayQuota', () => {
  it('migrates legacy v0.6 SQLite schema losslessly and backfills api_keys ledger exactly once', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'legacy.sqlite');

    // Create a legacy v0.6.1 database without v0.7.0 tables/columns
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE channels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider_preset TEXT NOT NULL DEFAULT 'custom',
        provider_label TEXT NOT NULL DEFAULT '',
        base_url TEXT NOT NULL,
        api_key_enc TEXT NOT NULL DEFAULT '',
        auth_type TEXT NOT NULL DEFAULT 'bearer',
        auth_header_name TEXT NOT NULL DEFAULT '',
        upstream_model TEXT NOT NULL,
        model_patterns_json TEXT NOT NULL DEFAULT '[]',
        protocols_json TEXT NOT NULL DEFAULT '["openai-chat"]',
        endpoint_overrides_json TEXT NOT NULL DEFAULT '{}',
        extra_headers_json TEXT NOT NULL DEFAULT '{}',
        tier INTEGER NOT NULL DEFAULT 1,
        weight INTEGER NOT NULL DEFAULT 100,
        max_concurrency INTEGER NOT NULL DEFAULT 6,
        rpm_limit INTEGER,
        quota_guard_percent INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        daily_token_soft_limit INTEGER,
        daily_cost_soft_limit_cny REAL,
        enforce_daily_token_limit INTEGER NOT NULL DEFAULT 0,
        enforce_daily_cost_limit INTEGER NOT NULL DEFAULT 0,
        max_concurrency INTEGER,
        rpm_limit INTEGER,
        allowed_models_json TEXT NOT NULL DEFAULT '[]',
        last_used_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE request_logs (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        api_key_id TEXT,
        channel_id TEXT,
        client_protocol TEXT NOT NULL,
        upstream_protocol TEXT NOT NULL DEFAULT '',
        translated INTEGER NOT NULL DEFAULT 0,
        request_model TEXT NOT NULL,
        upstream_model TEXT NOT NULL DEFAULT '',
        stream INTEGER NOT NULL DEFAULT 0,
        status_code INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        sticky_hit INTEGER NOT NULL DEFAULT 0,
        ttft_ms INTEGER,
        duration_ms INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        error_summary TEXT NOT NULL DEFAULT '',
        attempt_trace_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    // Peak time (2026-12-01 14:00 Beijing = 2026-12-01 06:00 UTC)
    const peakMs = Date.UTC(2026, 11, 1, 6, 0, 0);
    legacy
      .prepare(
        `INSERT INTO channels (id, name, provider_preset, base_url, upstream_model, tier, created_at, updated_at)
         VALUES ('ch_legacy', 'DeepSeek Legacy', 'deepseek-official', 'https://api.deepseek.com', 'deepseek-flash', 2, ?, ?)`,
      )
      .run(peakMs, peakMs);
    legacy
      .prepare(
        `INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at)
         VALUES ('key_legacy', 'Legacy User', 'hash_legacy_1', 'fs_leg', ?)`,
      )
      .run(peakMs);
    legacy
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, client_protocol, request_model, upstream_model,
          status_code, outcome, duration_ms, input_tokens, cache_read_tokens, output_tokens
        ) VALUES ('req_1', ?, 'key_legacy', 'ch_legacy', 'openai-chat', 'deepseek-v4.1-flash', 'deepseek-flash',
          200, 'success', 400, 1000000, 0, 250000)`,
      )
      .run(peakMs);
    legacy.close();

    // Open with v0.7.0 FlashDatabase -> runs migration & backfills ledger once
    const db1 = new FlashDatabase(dbPath);
    try {
      const repo1 = new FlashRepository(db1, 'test-secret');
      const ch = repo1.getChannelById('ch_legacy')!;
      expect(ch.channelGroup).toBe('default');
      expect(ch.quotaProbeType).toBe('deepseek-balance');
      expect(ch.modelMap).toEqual({});
      expect(ch.lowBalanceGuardCny).toBeNull();

      const key1 = repo1.getApiKeyById('key_legacy')!;
      expect(key1.usedTokens).toBe(1_250_000);
      expect(key1.usedRequests).toBe(1);
      // 1M * 1.0 + 0.25M * 4.0 = 2.0 CNY
      expect(key1.usedCostCny).toBeCloseTo(2.0, 4);
      expect(key1.priceMultiplier).toBe(1.0);
      expect(key1.exposeUpstreamQuota).toBe(true);
    } finally {
      db1.close();
    }

    // Re-open database -> must NOT double-count historical ledger
    const db2 = new FlashDatabase(dbPath);
    try {
      const repo2 = new FlashRepository(db2, 'test-secret');
      const key2 = repo2.getApiKeyById('key_legacy')!;
      expect(key2.usedTokens).toBe(1_250_000);
      expect(key2.usedRequests).toBe(1);
      expect(key2.usedCostCny).toBeCloseTo(2.0, 4);
    } finally {
      db2.close();
    }
  });

  it('locks cost_cny with priceMultiplier, updates caches immediately, and survives log pruning & pricing changes', () => {
    const { db, repo } = setupApp();
    try {
      const ch = repo.createChannel({
        name: 'Relay Pool',
        providerPreset: 'openai-relay',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-relay',
        upstreamModel: '*',
        protocols: ['openai-chat', 'anthropic'],
        channelGroup: 'relay-vip',
        modelMap: { 'claude-3-7-sonnet': 'claude-sonnet-4' },
        quotaProbeType: 'openai-billing',
        lowBalanceGuardCny: 25.5,
        tier: 2,
      });

      const dup = repo.duplicateChannel(ch.id)!;
      expect(dup.channelGroup).toBe('relay-vip');
      expect(dup.modelMap).toEqual({ 'claude-3-7-sonnet': 'claude-sonnet-4' });
      expect(dup.quotaProbeType).toBe('openai-billing');
      expect(dup.lowBalanceGuardCny).toBe(25.5);

      const member = repo.createMember({
        name: 'Design Team',
        totalCostLimitCny: 100,
        dailyCostLimitCny: 20,
        allowedGroups: ['relay-vip'],
      });

      const { record: keyRec, plaintextKey } = repo.createApiKey({
        name: 'Alice Key',
        memberId: member.id,
        totalCostLimitCny: 50,
        enforceTotalCostLimit: true,
        priceMultiplier: 1.5,
        allowedGroups: ['relay-vip'],
      });

      // Warm caches before request
      const warmKey = repo.verifyClientApiKey(plaintextKey)!;
      expect(warmKey.usedCostCny).toBe(0);
      expect(repo.getMemberById(member.id)!.usedCostCny).toBe(0);
      expect(repo.getApiKeyTodayEstimatedCost(keyRec.id).estimatedCostCny).toBe(0);
      expect(repo.getMemberTodayEstimatedCost(member.id).estimatedCostCny).toBe(0);

      // Insert request log with explicit locked cost (e.g. 3.0 CNY)
      repo.insertRequestLog({
        apiKeyId: keyRec.id,
        channelId: ch.id,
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
        ttftMs: 120,
        durationMs: 300,
        inputTokens: 500_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100_000,
        costCny: 3.0,
      });

      // Hot-path caches must reflect updated usedCostCny immediately without manual invalidation
      const hotKey = repo.verifyClientApiKey(plaintextKey)!;
      expect(hotKey.usedCostCny).toBeCloseTo(3.0, 4);
      expect(hotKey.usedTokens).toBe(600_000);
      expect(hotKey.usedRequests).toBe(1);

      const hotMember = repo.getMemberById(member.id)!;
      expect(hotMember.usedCostCny).toBeCloseTo(3.0, 4);
      expect(hotMember.usedTokens).toBe(600_000);
      expect(hotMember.usedRequests).toBe(1);

      expect(repo.getApiKeyTodayEstimatedCost(keyRec.id).estimatedCostCny).toBeCloseTo(
        3.0,
        4,
      );
      expect(repo.getMemberTodayEstimatedCost(member.id).estimatedCostCny).toBeCloseTo(
        3.0,
        4,
      );

      // Second request computes cost automatically using priceMultiplier = 1.5
      repo.insertRequestLog({
        apiKeyId: keyRec.id,
        channelId: ch.id,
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
        ttftMs: 100,
        durationMs: 250,
        inputTokens: 1_000_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      });

      const afterSecondCost = repo.getApiKeyById(keyRec.id)!.usedCostCny;
      expect(afterSecondCost).toBeGreaterThan(3.0);

      // Changing model pricing later must NOT alter locked today cost or permanent ledger
      db.updateSystemSettings({
        modelPricing: [
          {
            pattern: '*',
            label: 'Expensive',
            inputPerM: 999,
            cacheReadPerM: 999,
            outputPerM: 999,
            offPeakDiscount: false,
          },
        ],
      });
      expect(repo.getApiKeyTodayEstimatedCost(keyRec.id).estimatedCostCny).toBeCloseTo(
        afterSecondCost,
        4,
      );

      // Pruning ALL request logs must NOT shrink permanent ledger on api_keys or members
      const deletedLogs = repo.pruneLogsOlderThan(0);
      expect(deletedLogs).toBe(2);

      const keyView = repo.getApiKeyWithUsageById(keyRec.id)!;
      expect(keyView.usedCostCny).toBeCloseTo(afterSecondCost, 4);
      expect(keyView.totalEstimatedCostCny).toBeCloseTo(afterSecondCost, 4);
      expect(keyView.usedTokens).toBe(1_600_000);
      expect(keyView.totalTokens).toBe(1_600_000);
      expect(keyView.usedRequests).toBe(2);
      expect(keyView.totalRequests).toBe(2);

      const memberView = repo.getMemberWithUsageById(member.id)!;
      expect(memberView.usedCostCny).toBeCloseTo(afterSecondCost, 4);
      expect(memberView.usedTokens).toBe(1_600_000);
      expect(memberView.usedRequests).toBe(2);
      expect(memberView.keyCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it('supports members, keys, channels, and settings HTTP routes with validation & export/import', async () => {
    const { db, app } = setupApp();
    try {
      // 1. Update relayQuota settings (including default exposeUpstreamPoolByDefault = false)
      const patchSettingsRes = await app.request('/api/settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          relayQuota: {
            usdToCnyRate: 7.35,
            publicQuotaPageEnabled: false,
            exposeUpstreamPoolByDefault: false,
          },
        }),
      });
      expect(patchSettingsRes.status).toBe(200);
      const settingsJson = (await patchSettingsRes.json()) as {
        settings: {
          relayQuota: {
            usdToCnyRate: number;
            publicQuotaPageEnabled: boolean;
            exposeUpstreamPoolByDefault: boolean;
          };
        };
      };
      expect(settingsJson.settings.relayQuota).toEqual({
        usdToCnyRate: 7.35,
        publicQuotaPageEnabled: false,
        exposeUpstreamPoolByDefault: false,
      });

      // 2. Create openai-relay channel with passthrough model '*' and modelMap
      const chRes = await app.request('/api/channels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'One-API Relay',
          providerPreset: 'openai-relay',
          baseUrl: 'https://newapi.example.com/v1',
          apiKey: 'sk-123',
          upstreamModel: '',
          protocols: ['openai-chat', 'anthropic'],
          channelGroup: 'relay',
          modelMap: { 'gpt-4o-mini': 'deepseek-v4.1-flash' },
          lowBalanceGuardCny: 10,
        }),
      });
      expect(chRes.status).toBe(201);
      const chJson = (await chRes.json()) as {
        channel: {
          id: string;
          upstreamModel: string;
          channelGroup: string;
          quotaProbeType: string;
          modelMap: Record<string, string>;
          lowBalanceGuardCny: number;
        };
      };
      expect(chJson.channel.upstreamModel).toBe('');
      expect(chJson.channel.channelGroup).toBe('relay');
      expect(chJson.channel.quotaProbeType).toBe('openai-billing');
      expect(chJson.channel.modelMap).toEqual({
        'gpt-4o-mini': 'deepseek-v4.1-flash',
      });
      expect(chJson.channel.lowBalanceGuardCny).toBe(10);

      // 3. Members CRUD + 409 conflict + adjust-usage
      const memRes = await app.request('/api/members', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Engineering',
          totalCostLimitCny: 80,
          allowedGroups: ['relay'],
        }),
      });
      expect(memRes.status).toBe(201);
      const { member } = (await memRes.json()) as {
        member: { id: string; name: string; totalCostLimitCny: number };
      };

      const dupMemRes = await app.request('/api/members', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Engineering' }),
      });
      expect(dupMemRes.status).toBe(409);

      const adjMemRes = await app.request(`/api/members/${member.id}/adjust-usage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ addTotalLimitCny: 20, setUsedCostCny: 12.5 }),
      });
      expect(adjMemRes.status).toBe(200);
      const adjMemJson = (await adjMemRes.json()) as {
        member: { totalCostLimitCny: number; usedCostCny: number };
      };
      expect(adjMemJson.member.totalCostLimitCny).toBe(100);
      expect(adjMemJson.member.usedCostCny).toBe(12.5);

      // 4. Create API key linked to member; inherits exposeUpstreamPoolByDefault = false
      const keyRes = await app.request('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Dev Key',
          memberId: member.id,
          totalCostLimitCny: 30,
          enforceTotalCostLimit: true,
          priceMultiplier: 2,
          expiresAt: Date.now() + 86_400_000,
          allowedGroups: ['relay'],
        }),
      });
      expect(keyRes.status).toBe(201);
      const keyJson = (await keyRes.json()) as {
        key: {
          id: string;
          memberId: string | null;
          memberName: string | null;
          exposeUpstreamQuota: boolean;
          priceMultiplier: number;
          totalCostLimitCny: number;
        };
      };
      expect(keyJson.key.memberId).toBe(member.id);
      expect(keyJson.key.memberName).toBe('Engineering');
      expect(keyJson.key.exposeUpstreamQuota).toBe(false);
      expect(keyJson.key.priceMultiplier).toBe(2);

      // Adjust key usage
      const adjKeyRes = await app.request(
        `/api/keys/${keyJson.key.id}/adjust-usage`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ addTotalLimitCny: 15, addUsedCostCny: 4.25 }),
        },
      );
      expect(adjKeyRes.status).toBe(200);
      const adjKeyJson = (await adjKeyRes.json()) as {
        key: { totalCostLimitCny: number; usedCostCny: number };
      };
      expect(adjKeyJson.key.totalCostLimitCny).toBe(45);
      expect(adjKeyJson.key.usedCostCny).toBe(4.25);

      // 5. Delete member -> unlinks api_keys.member_id to NULL
      const delMemRes = await app.request(`/api/members/${member.id}`, {
        method: 'DELETE',
      });
      expect(delMemRes.status).toBe(200);

      const keysListRes = await app.request('/api/keys');
      const keysList = (await keysListRes.json()) as {
        keys: Array<{ id: string; memberId: string | null; memberName: string | null }>;
      };
      expect(keysList.keys[0].memberId).toBeNull();
      expect(keysList.keys[0].memberName).toBeNull();

      // 6. Export and re-import preserves new channel fields & relayQuota
      const expRes = await app.request('/api/settings/export');
      expect(expRes.status).toBe(200);
      const exported = (await expRes.json()) as {
        settings: { relayQuota: { usdToCnyRate: number } };
        channels: Array<{
          channelGroup: string;
          quotaProbeType: string;
          modelMap: Record<string, string>;
          lowBalanceGuardCny: number;
        }>;
      };
      expect(exported.settings.relayQuota.usdToCnyRate).toBe(7.35);
      expect(exported.channels[0].channelGroup).toBe('relay');
      expect(exported.channels[0].quotaProbeType).toBe('openai-billing');
      expect(exported.channels[0].modelMap).toEqual({
        'gpt-4o-mini': 'deepseek-v4.1-flash',
      });
      expect(exported.channels[0].lowBalanceGuardCny).toBe(10);

      const impRes = await app.request('/api/settings/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'replace',
          dryRun: false,
          bundle: exported,
        }),
      });
      expect(impRes.status).toBe(200);
      const channelsAfter = (await (
        await app.request('/api/channels')
      ).json()) as {
        channels: Array<{
          channelGroup: string;
          quotaProbeType: string;
          modelMap: Record<string, string>;
          lowBalanceGuardCny: number;
        }>;
      };
      expect(channelsAfter.channels[0].channelGroup).toBe('relay');
      expect(channelsAfter.channels[0].quotaProbeType).toBe('openai-billing');
      expect(channelsAfter.channels[0].modelMap).toEqual({
        'gpt-4o-mini': 'deepseek-v4.1-flash',
      });
      expect(channelsAfter.channels[0].lowBalanceGuardCny).toBe(10);
    } finally {
      db.close();
    }
  });
});
