import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import {
  FlashRepository,
  InvalidUsageAdjustmentError,
  type QuotaAdjustmentRecord,
} from '../server/db/repositories.js';
import { FlashDatabase } from '../server/db/sqlite.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v071-m2-'));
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

describe('v0.7.1 M2: quota_adjustments audit ledger & endpoints', () => {
  it('migrates legacy database without quota_adjustments table and creates indexes losslessly', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'legacy-v070.sqlite');

    // Create a minimal v0.7.0 database lacking quota_adjustments
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE members (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        enabled INTEGER NOT NULL DEFAULT 1,
        daily_cost_limit_cny REAL,
        total_cost_limit_cny REAL,
        enforce_daily_cost_limit INTEGER NOT NULL DEFAULT 0,
        enforce_total_cost_limit INTEGER NOT NULL DEFAULT 1,
        used_cost_cny REAL NOT NULL DEFAULT 0,
        used_tokens INTEGER NOT NULL DEFAULT 0,
        used_requests INTEGER NOT NULL DEFAULT 0,
        allowed_groups_json TEXT NOT NULL DEFAULT '[]',
        allowed_models_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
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
        protocols_json TEXT NOT NULL DEFAULT '["openai-chat"]',
        endpoint_overrides_json TEXT NOT NULL DEFAULT '{}',
        extra_headers_json TEXT NOT NULL DEFAULT '{}',
        tier INTEGER NOT NULL DEFAULT 1,
        weight INTEGER NOT NULL DEFAULT 100,
        max_concurrency INTEGER NOT NULL DEFAULT 6,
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
        max_concurrency INTEGER,
        rpm_limit INTEGER,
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
        error_summary TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    legacy.close();

    const db = new FlashDatabase(dbPath);
    try {
      const table = db.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quota_adjustments'",
        )
        .get() as { name?: string } | undefined;
      expect(table?.name).toBe('quota_adjustments');

      const indexes = db.raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'quota_adjustments'",
        )
        .all() as Array<{ name: string }>;
      const indexNames = new Set(indexes.map((idx) => idx.name));
      expect(indexNames.has('idx_quota_adjustments_target_created')).toBe(true);
      expect(indexNames.has('idx_quota_adjustments_created')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('records accurate actions, deltas, notes, skips no-ops, and preserves backward-compatible return types', () => {
    const { db, repo } = setupApp();
    try {
      const member = repo.createMember({ name: 'Platform Team' });
      const { record: apiKey } = repo.createApiKey({
        name: 'CI Runner Key',
        memberId: member.id,
        totalCostLimitCny: 20,
      });

      // 1. Backward-compatible adjustApiKeyUsage returns ApiKeyRecord & logs limit_change
      const updatedKey1 = repo.adjustApiKeyUsage(apiKey.id, {
        addTotalLimitCny: 30,
        note: '  首月充值额度  ',
      });
      expect(updatedKey1).toBeDefined();
      expect(updatedKey1!.id).toBe(apiKey.id);
      expect(updatedKey1!.totalCostLimitCny).toBe(50);

      // 2. Used cost adjustment -> action: 'adjust', trims & caps note at 200 chars
      const longNote = `  ${'A'.repeat(250)}  `;
      const keyRes2 = repo.adjustApiKeyUsageWithRecord(apiKey.id, {
        addUsedCostCny: 12.3456,
        note: longNote,
      });
      expect(keyRes2?.adjustment).not.toBeNull();
      expect(keyRes2!.adjustment!.action).toBe('adjust');
      expect(keyRes2!.adjustment!.deltaTotalLimitCny).toBeNull();
      expect(keyRes2!.adjustment!.deltaUsedCostCny).toBe(12.3456);
      expect(keyRes2!.adjustment!.beforeUsedCostCny).toBe(0);
      expect(keyRes2!.adjustment!.afterUsedCostCny).toBe(12.3456);
      expect(keyRes2!.adjustment!.note.length).toBe(200);
      expect(keyRes2!.adjustment!.note).toBe('A'.repeat(200));

      // 3. No-op adjustment (setting usedCostCny to current value) skips inserting empty audit row
      const keyResNoop = repo.adjustApiKeyUsageWithRecord(apiKey.id, {
        setUsedCostCny: 12.3456,
        note: 'should not be recorded',
      });
      expect(keyResNoop).toBeDefined();
      expect(keyResNoop!.adjustment).toBeNull();

      // 4. Reset used -> action: 'reset_used' with negative delta
      const keyResReset = repo.adjustApiKeyUsageWithRecord(apiKey.id, {
        resetUsed: true,
        note: '月底清零',
      });
      expect(keyResReset!.adjustment).not.toBeNull();
      expect(keyResReset!.adjustment!.action).toBe('reset_used');
      expect(keyResReset!.adjustment!.deltaTotalLimitCny).toBeNull();
      expect(keyResReset!.adjustment!.deltaUsedCostCny).toBe(-12.3456);
      expect(keyResReset!.adjustment!.beforeUsedCostCny).toBe(12.3456);
      expect(keyResReset!.adjustment!.afterUsedCostCny).toBe(0);
      expect(keyResReset!.adjustment!.note).toBe('月底清零');

      // 5. Reset used when already 0 still logs reset_used (resetUsed === true)
      const keyResResetAgain = repo.adjustApiKeyUsageWithRecord(apiKey.id, {
        resetUsed: true,
      });
      expect(keyResResetAgain!.adjustment).not.toBeNull();
      expect(keyResResetAgain!.adjustment!.action).toBe('reset_used');
      expect(keyResResetAgain!.adjustment!.deltaUsedCostCny).toBe(0);

      // 6. Member limit change from null -> 100, then deduct on null error
      const updatedMember = repo.adjustMemberUsage(member.id, {
        addTotalLimitCny: 100,
        note: '初始化团队预算',
      });
      expect(updatedMember).toBeDefined();
      expect(updatedMember!.id).toBe(member.id);
      expect(updatedMember!.totalCostLimitCny).toBe(100);

      // Simultaneous limit + used change -> action: 'adjust'
      const memBoth = repo.adjustMemberUsageWithRecord(member.id, {
        addTotalLimitCny: -25,
        setUsedCostCny: 10.5,
        note: '核减与校准',
      });
      expect(memBoth!.adjustment).not.toBeNull();
      expect(memBoth!.adjustment!.action).toBe('adjust');
      expect(memBoth!.adjustment!.deltaTotalLimitCny).toBe(-25);
      expect(memBoth!.adjustment!.deltaUsedCostCny).toBe(10.5);
      expect(memBoth!.adjustment!.beforeTotalLimitCny).toBe(100);
      expect(memBoth!.adjustment!.afterTotalLimitCny).toBe(75);

      // Invalid deduction on unlimited member does not write audit log
      const unlimited = repo.createMember({ name: 'Unlimited Member' });
      expect(() =>
        repo.adjustMemberUsage(unlimited.id, { addTotalLimitCny: -10 }),
      ).toThrow(InvalidUsageAdjustmentError);
      expect(
        repo.listQuotaAdjustments({
          targetType: 'member',
          targetId: unlimited.id,
        }),
      ).toHaveLength(0);

      // Verify ordering (created_at DESC, rowid DESC) and limit clamping
      const keyLogs = repo.listQuotaAdjustments({
        targetType: 'api_key',
        targetId: apiKey.id,
      });
      expect(keyLogs).toHaveLength(4);
      expect(keyLogs[0]!.action).toBe('reset_used');
      expect(keyLogs[1]!.action).toBe('reset_used');
      expect(keyLogs[2]!.action).toBe('adjust');
      expect(keyLogs[3]!.action).toBe('limit_change');
      expect(keyLogs[3]!.deltaTotalLimitCny).toBe(30);
      expect(keyLogs[3]!.deltaUsedCostCny).toBeNull();
      expect(keyLogs[3]!.note).toBe('首月充值额度');

      const memberLogs = repo.listQuotaAdjustments({
        targetType: 'member',
        targetId: member.id,
      });
      expect(memberLogs).toHaveLength(2);
      expect(memberLogs[0]!.action).toBe('adjust');
      expect(memberLogs[1]!.action).toBe('limit_change');
      expect(memberLogs[1]!.beforeTotalLimitCny).toBeNull();
      expect(memberLogs[1]!.afterTotalLimitCny).toBe(100);
      expect(memberLogs[1]!.deltaTotalLimitCny).toBe(100);

      // Limit clamp: <=0 becomes 1, >200 becomes 200
      expect(repo.listQuotaAdjustments({ limit: 0 })).toHaveLength(1);
      expect(repo.listQuotaAdjustments({ limit: 500 })).toHaveLength(6);
    } finally {
      db.close();
    }
  });

  it('exposes /api/keys/:id/adjustments, /api/members/:id/adjustments, /api/stats/adjustments and preserves snapshot after delete', async () => {
    const { db, app } = setupApp();
    try {
      // Create member & key via HTTP
      const createMemRes = await app.request('/api/members', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Design Squad', totalCostLimitCny: 60 }),
      });
      expect(createMemRes.status).toBe(201);
      const { member } = (await createMemRes.json()) as {
        member: { id: string; name: string };
      };

      const createKeyRes = await app.request('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Figma Bot Key',
          memberId: member.id,
          totalCostLimitCny: 15,
        }),
      });
      expect(createKeyRes.status).toBe(201);
      const { key } = (await createKeyRes.json()) as {
        key: { id: string; name: string };
      };

      // Note > 200 chars rejected with 400
      const tooLongNoteRes = await app.request(`/api/keys/${key.id}/adjust-usage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          addTotalLimitCny: 5,
          note: 'x'.repeat(201),
        }),
      });
      expect(tooLongNoteRes.status).toBe(400);

      // Key adjustment returns both key and adjustment
      const adjKeyRes = await app.request(`/api/keys/${key.id}/adjust-usage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          addTotalLimitCny: 10,
          note: '  临时扩容  ',
        }),
      });
      expect(adjKeyRes.status).toBe(200);
      const adjKeyJson = (await adjKeyRes.json()) as {
        key: { totalCostLimitCny: number };
        adjustment: QuotaAdjustmentRecord | null;
      };
      expect(adjKeyJson.key.totalCostLimitCny).toBe(25);
      expect(adjKeyJson.adjustment).not.toBeNull();
      expect(adjKeyJson.adjustment!.targetType).toBe('api_key');
      expect(adjKeyJson.adjustment!.targetId).toBe(key.id);
      expect(adjKeyJson.adjustment!.targetName).toBe('Figma Bot Key');
      expect(adjKeyJson.adjustment!.action).toBe('limit_change');
      expect(adjKeyJson.adjustment!.deltaTotalLimitCny).toBe(10);
      expect(adjKeyJson.adjustment!.deltaUsedCostCny).toBeNull();
      expect(adjKeyJson.adjustment!.note).toBe('临时扩容');

      // No-op adjustment returns adjustment: null
      const noopKeyRes = await app.request(`/api/keys/${key.id}/adjust-usage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ setUsedCostCny: 0 }),
      });
      expect(noopKeyRes.status).toBe(200);
      const noopKeyJson = (await noopKeyRes.json()) as {
        adjustment: QuotaAdjustmentRecord | null;
      };
      expect(noopKeyJson.adjustment).toBeNull();

      // Member adjustment returns both member and adjustment
      const adjMemRes = await app.request(`/api/members/${member.id}/adjust-usage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          addTotalLimitCny: 40,
          setUsedCostCny: 8.5,
          note: '季度调账',
        }),
      });
      expect(adjMemRes.status).toBe(200);
      const adjMemJson = (await adjMemRes.json()) as {
        member: { totalCostLimitCny: number; usedCostCny: number };
        adjustment: QuotaAdjustmentRecord | null;
      };
      expect(adjMemJson.member.totalCostLimitCny).toBe(100);
      expect(adjMemJson.member.usedCostCny).toBe(8.5);
      expect(adjMemJson.adjustment).not.toBeNull();
      expect(adjMemJson.adjustment!.targetType).toBe('member');
      expect(adjMemJson.adjustment!.targetName).toBe('Design Squad');
      expect(adjMemJson.adjustment!.action).toBe('adjust');
      expect(adjMemJson.adjustment!.deltaTotalLimitCny).toBe(40);
      expect(adjMemJson.adjustment!.deltaUsedCostCny).toBe(8.5);
      expect(adjMemJson.adjustment!.note).toBe('季度调账');

      // GET /api/keys/:id/adjustments
      const keyHistRes = await app.request(`/api/keys/${key.id}/adjustments?limit=10`);
      expect(keyHistRes.status).toBe(200);
      const keyHist = (await keyHistRes.json()) as {
        adjustments: QuotaAdjustmentRecord[];
      };
      expect(keyHist.adjustments).toHaveLength(1);
      expect(keyHist.adjustments[0]!.id).toBe(adjKeyJson.adjustment!.id);

      // GET /api/members/:id/adjustments
      const memHistRes = await app.request(
        `/api/members/${member.id}/adjustments?limit=10`,
      );
      expect(memHistRes.status).toBe(200);
      const memHist = (await memHistRes.json()) as {
        adjustments: QuotaAdjustmentRecord[];
      };
      expect(memHist.adjustments).toHaveLength(1);
      expect(memHist.adjustments[0]!.id).toBe(adjMemJson.adjustment!.id);

      // 404 for unknown key/member
      const missingKeyRes = await app.request('/api/keys/key_missing/adjustments');
      expect(missingKeyRes.status).toBe(404);
      const missingMemRes = await app.request('/api/members/mem_missing/adjustments');
      expect(missingMemRes.status).toBe(404);

      // GET /api/stats/adjustments (all + filtered + invalid targetType)
      const allStatsRes = await app.request('/api/stats/adjustments');
      expect(allStatsRes.status).toBe(200);
      const allStats = (await allStatsRes.json()) as {
        adjustments: QuotaAdjustmentRecord[];
      };
      expect(allStats.adjustments).toHaveLength(2);

      const onlyKeyStatsRes = await app.request(
        `/api/stats/adjustments?targetType=api_key&targetId=${key.id}&limit=5`,
      );
      expect(onlyKeyStatsRes.status).toBe(200);
      const onlyKeyStats = (await onlyKeyStatsRes.json()) as {
        adjustments: QuotaAdjustmentRecord[];
      };
      expect(onlyKeyStats.adjustments).toHaveLength(1);
      expect(onlyKeyStats.adjustments[0]!.targetName).toBe('Figma Bot Key');

      const badTypeRes = await app.request(
        '/api/stats/adjustments?targetType=channel',
      );
      expect(badTypeRes.status).toBe(400);

      // Delete both key & member -> historical audit ledger keeps targetName snapshot
      expect((await app.request(`/api/keys/${key.id}`, { method: 'DELETE' })).status).toBe(
        200,
      );
      expect(
        (await app.request(`/api/members/${member.id}`, { method: 'DELETE' })).status,
      ).toBe(200);

      expect((await app.request(`/api/keys/${key.id}/adjustments`)).status).toBe(404);
      expect((await app.request(`/api/members/${member.id}/adjustments`)).status).toBe(
        404,
      );

      const afterDeleteStatsRes = await app.request('/api/stats/adjustments');
      expect(afterDeleteStatsRes.status).toBe(200);
      const afterDeleteStats = (await afterDeleteStatsRes.json()) as {
        adjustments: QuotaAdjustmentRecord[];
      };
      expect(afterDeleteStats.adjustments).toHaveLength(2);
      expect(
        afterDeleteStats.adjustments.map((item) => item.targetName).sort(),
      ).toEqual(['Design Squad', 'Figma Bot Key']);
    } finally {
      db.close();
    }
  });
});
