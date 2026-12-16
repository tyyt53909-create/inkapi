import {
  clearTestLoopbackOrigins as __clearMockOrigins,
  registerTestLoopbackOrigin as __registerMockOrigin,
} from '../server/core/ssrf.js';
function __regMockOrigin(origin: string): string {
  __registerMockOrigin(origin);
  return origin;
}
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { LedgerRepository } from '../server/db/ledger-repo.js';
import { FlashRepository } from '../server/db/repositories.js';
import {
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

function createTempDir(prefix = 'flash-studio-v011-unified-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
  return { baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`), server };
}

function getColumnSet(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function getTableSet(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getIndexSet(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

/**
 * Builds a clean v0.9.0 (user_version = 2) SQLite database with NO v3 (Stage 4)
 * and NO v4 (Stage 3) tables or columns, seeded with representative existing rows.
 */
function createV090SchemaDb(dbPath: string): void {
  const raw = new DatabaseSync(dbPath);
  const now = 1_750_000_000_000;
  raw.exec(`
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
      earned_cny REAL NOT NULL DEFAULT 0,
      allowed_groups_json TEXT NOT NULL DEFAULT '[]',
      allowed_models_json TEXT NOT NULL DEFAULT '[]',
      allowed_source_types_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user',
      status TEXT NOT NULL DEFAULT 'active',
      wallet_member_id TEXT,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      allowed_source_types_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_login_at INTEGER
    );

    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      revoked_at INTEGER,
      ip TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE merchants (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      name TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'active',
      commission_rate REAL,
      earned_total_cny REAL NOT NULL DEFAULT 0,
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
      model_patterns_json TEXT NOT NULL DEFAULT '[]',
      protocols_json TEXT NOT NULL DEFAULT '["openai-chat"]',
      endpoint_overrides_json TEXT NOT NULL DEFAULT '{}',
      extra_headers_json TEXT NOT NULL DEFAULT '{}',
      channel_group TEXT NOT NULL DEFAULT 'default',
      model_map_json TEXT NOT NULL DEFAULT '{}',
      quota_probe_type TEXT NOT NULL DEFAULT 'auto',
      low_balance_guard_cny REAL,
      tier INTEGER NOT NULL DEFAULT 1,
      weight INTEGER NOT NULL DEFAULT 100,
      max_concurrency INTEGER NOT NULL DEFAULT 6,
      rpm_limit INTEGER,
      quota_guard_percent INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1,
      notes TEXT NOT NULL DEFAULT '',
      owner_merchant_id TEXT NOT NULL DEFAULT 'mch_platform',
      visibility TEXT NOT NULL DEFAULT 'public',
      source_type TEXT NOT NULL DEFAULT 'official_payg',
      merchant_multiplier REAL NOT NULL DEFAULT 1.0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      member_id TEXT,
      owner_user_id TEXT,
      daily_token_soft_limit INTEGER,
      daily_cost_soft_limit_cny REAL,
      total_cost_limit_cny REAL,
      enforce_daily_token_limit INTEGER NOT NULL DEFAULT 0,
      enforce_daily_cost_limit INTEGER NOT NULL DEFAULT 0,
      enforce_total_cost_limit INTEGER NOT NULL DEFAULT 0,
      used_cost_cny REAL NOT NULL DEFAULT 0,
      used_tokens INTEGER NOT NULL DEFAULT 0,
      used_requests INTEGER NOT NULL DEFAULT 0,
      price_multiplier REAL NOT NULL DEFAULT 1.0,
      expires_at INTEGER,
      max_concurrency INTEGER,
      rpm_limit INTEGER,
      allowed_models_json TEXT NOT NULL DEFAULT '[]',
      allowed_groups_json TEXT NOT NULL DEFAULT '[]',
      allowed_source_types_json TEXT NOT NULL DEFAULT '[]',
      expose_upstream_quota INTEGER NOT NULL DEFAULT 1,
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
      cost_cny REAL NOT NULL DEFAULT 0,
      merchant_id TEXT,
      merchant_earning_cny REAL NOT NULL DEFAULT 0,
      platform_commission_cny REAL NOT NULL DEFAULT 0,
      error_summary TEXT NOT NULL DEFAULT '',
      attempt_trace_json TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE ledger_entries (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      request_id TEXT,
      account_type TEXT NOT NULL,
      account_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      amount_cny REAL NOT NULL,
      merchant_id TEXT,
      hop INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE quota_adjustments (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      target_name TEXT NOT NULL,
      action TEXT NOT NULL,
      delta_total_limit_cny REAL,
      delta_used_cost_cny REAL,
      before_total_limit_cny REAL,
      after_total_limit_cny REAL,
      before_used_cost_cny REAL NOT NULL,
      after_used_cost_cny REAL NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      actor_user_id TEXT
    );

    CREATE TABLE redeem_codes (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE COLLATE NOCASE,
      kind TEXT NOT NULL DEFAULT 'credits',
      credit_cny REAL NOT NULL DEFAULT 0,
      max_uses INTEGER NOT NULL DEFAULT 1,
      used_count INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1,
      note TEXT NOT NULL DEFAULT '',
      created_by_user_id TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE redeem_code_usages (
      id TEXT PRIMARY KEY,
      code_id TEXT NOT NULL,
      code_snapshot TEXT NOT NULL,
      user_id TEXT NOT NULL,
      wallet_member_id TEXT NOT NULL,
      credit_cny REAL NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(code_id, user_id)
    );
  `);

  raw
    .prepare(
      `INSERT INTO members (id, name, total_cost_limit_cny, created_at, updated_at)
       VALUES ('mem_admin', '平台运营', NULL, ?, ?)`,
    )
    .run(now, now);
  raw
    .prepare(
      `INSERT INTO users (id, username, display_name, role, wallet_member_id, created_at, updated_at)
       VALUES ('usr_admin', 'admin', '平台运营', 'operator', 'mem_admin', ?, ?)`,
    )
    .run(now, now);
  raw
    .prepare(
      `INSERT INTO merchants (id, owner_user_id, name, status, created_at, updated_at)
       VALUES (?, 'usr_admin', '平台自营', 'active', ?, ?)`,
    )
    .run(PLATFORM_MERCHANT_ID, now, now);
  raw
    .prepare(
      `INSERT INTO merchants (id, owner_user_id, name, status, created_at, updated_at)
       VALUES ('mch_legacy', 'usr_admin', '历史商家', 'active', ?, ?)`,
    )
    .run(now, now);
  raw
    .prepare(
      `INSERT INTO channels (
         id, name, provider_preset, base_url, upstream_model, owner_merchant_id,
         visibility, source_type, tier, created_at, updated_at
       ) VALUES (
         'ch_v090', 'Legacy v0.9 Channel', 'deepseek-official', 'https://api.deepseek.com',
         'deepseek-chat', 'mch_legacy', 'public', 'official_payg', 2, ?, ?
       )`,
    )
    .run(now, now);
  raw
    .prepare(
      `INSERT INTO request_logs (
         id, created_at, channel_id, client_protocol, request_model, status_code,
         outcome, duration_ms, input_tokens, output_tokens, cost_cny
       ) VALUES (
         'req_v090', ?, 'ch_v090', 'openai-chat', 'deepseek-v4.1-flash', 200,
         'success', 320, 100, 50, 0.012
       )`,
    )
    .run(now);
  raw
    .prepare(
      `INSERT INTO settings (key, value_json, updated_at) VALUES ('webhook', ?, ?)`,
    )
    .run(
      JSON.stringify({
        enabled: true,
        provider: 'generic',
        url: 'https://hooks.example.com/legacy',
        telegramChatId: '',
        minIntervalSec: 300,
        events: {
          allUnavailable: true,
          fallbackTier: true,
          channelCooldown: false,
          quotaGuard: true,
          budgetAlert: true,
          channelErrorRate: true,
        },
      }),
      now,
    );

  raw.exec('PRAGMA user_version = 2;');
  raw.close();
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

describe('v0.11.0 Unified Merge: sequential Schema v2 -> v3 -> v4 migration & combined Stage 3 + Stage 4 runtime', () => {
  it('upgrades a v0.9.0 (user_version = 2) database sequentially 2 -> 3 -> 4 with ALL Stage 4 and Stage 3 objects intact', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'v090-to-v4.sqlite');
    createV090SchemaDb(dbPath);

    const db = new FlashDatabase(dbPath);
    openDbs.push(db);

    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
    expect(db.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    // Stage 4 tables
    const tables = getTableSet(db.raw);
    for (const tbl of [
      'settlement_holds',
      'verification_probes',
      'complaints',
      'reputation_events',
    ]) {
      expect(tables.has(tbl)).toBe(true);
    }

    // Stage 4 columns
    const logCols = getColumnSet(db.raw, 'request_logs');
    for (const col of [
      'platform_input_tokens',
      'platform_output_tokens',
      'usage_audit_status',
    ]) {
      expect(logCols.has(col)).toBe(true);
    }

    const merchantCols = getColumnSet(db.raw, 'merchants');
    for (const col of [
      'reputation_score',
      'deposit_balance_cny',
      'required_deposit_cny',
      'pending_earning_cny',
      'settlement_delay_days',
      'settlement_frozen',
    ]) {
      expect(merchantCols.has(col)).toBe(true);
    }

    const memberCols = getColumnSet(db.raw, 'members');
    expect(memberCols.has('locked_cny')).toBe(true);

    // Both Stage 4 AND Stage 3 columns on channels
    const channelCols = getColumnSet(db.raw, 'channels');
    for (const col of [
      'reputation_score',
      'verification_status',
      'last_probed_at',
      'engine_type',
      'max_context_tokens',
      'concurrency_mode',
      'min_concurrency',
      'keep_warm',
      'protection_policy_json',
      'health_status',
      'quarantine_reason',
      'quarantined_at',
    ]) {
      expect(channelCols.has(col)).toBe(true);
    }

    // Both Stage 4 and Stage 3 indexes
    const indexes = getIndexSet(db.raw);
    expect(indexes.has('idx_logs_channel_audit_created')).toBe(true);
    expect(indexes.has('idx_channels_source_health')).toBe(true);

    // Settings have BOTH Stage 4 verification and Stage 3 channelQuarantined
    const settings = db.getSystemSettings();
    expect(settings.verification.enabled).toBe(true);
    expect(settings.verification.tokenAuditEnabled).toBe(true);
    expect(settings.webhook.events.channelQuarantined).toBe(true);

    // Existing data preserved
    const repo = new FlashRepository(db, 'test-secret-v011');
    const ch = repo.getChannelById('ch_v090');
    expect(ch).toBeDefined();
    expect(ch!.name).toBe('Legacy v0.9 Channel');
    expect(ch!.reputationScore).toBe(80);
    expect(ch!.verificationStatus).toBe('unverified');
    expect(ch!.engineType).toBe('auto');
    expect(ch!.healthStatus).toBe('healthy');
    expect(ch!.concurrencyMode).toBe('manual');

    const platformMerchant = db.raw
      .prepare(
        'SELECT required_deposit_cny, settlement_delay_days, reputation_score FROM merchants WHERE id = ?',
      )
      .get(PLATFORM_MERCHANT_ID) as {
      required_deposit_cny: number;
      settlement_delay_days: number;
      reputation_score: number;
    };
    expect(platformMerchant.required_deposit_cny).toBe(0);
    expect(platformMerchant.settlement_delay_days).toBe(0);
    expect(platformMerchant.reputation_score).toBe(95);
  });

  it('upgrades a live Stage-4-only (user_version = 3) database cleanly to v4 without losing existing channels, merchants, holds, or logs', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'live-v3-stage4.sqlite');
    createV090SchemaDb(dbPath);

    // Simulate a live production DB that already ran Stage 4 migrateToV3 (user_version = 3)
    // and therefore has ALL Stage 4 tables/columns, but NONE of Stage 3's 9 channel columns.
    const raw = new DatabaseSync(dbPath);
    const now = 1_750_001_000_000;
    raw.exec(`
      ALTER TABLE request_logs ADD COLUMN platform_input_tokens INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE request_logs ADD COLUMN platform_output_tokens INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE request_logs ADD COLUMN usage_audit_status TEXT NOT NULL DEFAULT 'verified_ok';

      ALTER TABLE channels ADD COLUMN reputation_score REAL NOT NULL DEFAULT 80.0;
      ALTER TABLE channels ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unverified';
      ALTER TABLE channels ADD COLUMN last_probed_at INTEGER;

      ALTER TABLE merchants ADD COLUMN reputation_score REAL NOT NULL DEFAULT 80.0;
      ALTER TABLE merchants ADD COLUMN deposit_balance_cny REAL NOT NULL DEFAULT 0;
      ALTER TABLE merchants ADD COLUMN required_deposit_cny REAL NOT NULL DEFAULT 50.0;
      ALTER TABLE merchants ADD COLUMN pending_earning_cny REAL NOT NULL DEFAULT 0;
      ALTER TABLE merchants ADD COLUMN settlement_delay_days INTEGER NOT NULL DEFAULT 7;
      ALTER TABLE merchants ADD COLUMN settlement_frozen INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE members ADD COLUMN locked_cny REAL NOT NULL DEFAULT 0;

      CREATE TABLE settlement_holds (
        id TEXT PRIMARY KEY,
        ledger_entry_id TEXT NOT NULL UNIQUE,
        request_id TEXT NOT NULL,
        merchant_id TEXT NOT NULL,
        hop INTEGER NOT NULL DEFAULT 0,
        amount_cny REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        matures_at INTEGER NOT NULL,
        resolved_at INTEGER,
        resolution_note TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE verification_probes (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        channel_id TEXT NOT NULL,
        merchant_id TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        suite_mask TEXT NOT NULL,
        target_model TEXT NOT NULL,
        verdict TEXT NOT NULL,
        score REAL NOT NULL,
        ttft_ms INTEGER,
        tpot_ms REAL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        probe_cost_cny REAL NOT NULL DEFAULT 0,
        evidence_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE complaints (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        complainant_user_id TEXT NOT NULL,
        complainant_wallet_id TEXT NOT NULL,
        merchant_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        reason_code TEXT NOT NULL,
        user_evidence TEXT NOT NULL DEFAULT '',
        request_snapshot_json TEXT NOT NULL,
        followup_probe_id TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        resolved_by_user_id TEXT,
        resolved_at INTEGER,
        resolution_note TEXT NOT NULL DEFAULT '',
        refund_cny REAL NOT NULL DEFAULT 0,
        compensation_cny REAL NOT NULL DEFAULT 0
      );
      CREATE TABLE reputation_events (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        merchant_id TEXT NOT NULL,
        channel_id TEXT,
        event_type TEXT NOT NULL,
        penalty_points REAL NOT NULL,
        ref_id TEXT,
        summary TEXT NOT NULL
      );
    `);

    raw
      .prepare(
        `UPDATE channels
         SET reputation_score = 91.5, verification_status = 'verified', last_probed_at = ?
         WHERE id = 'ch_v090'`,
      )
      .run(now);
    raw
      .prepare(
        `UPDATE merchants
         SET deposit_balance_cny = 120.0, pending_earning_cny = 4.5, reputation_score = 89.0
         WHERE id = 'mch_legacy'`,
      )
      .run();
    raw
      .prepare(
        `INSERT INTO settlement_holds (
           id, ledger_entry_id, request_id, merchant_id, hop, amount_cny,
           status, created_at, matures_at
         ) VALUES (
           'hold_live_1', 'led_live_1', 'req_v090', 'mch_legacy', 0, 4.5,
           'pending', ?, ?
         )`,
      )
      .run(now, now + 7 * 86_400_000);
    raw.exec('PRAGMA user_version = 3;');

    // Sanity check before upgrade: Stage 3 columns do NOT exist yet
    const colsBefore = getColumnSet(raw, 'channels');
    expect(colsBefore.has('engine_type')).toBe(false);
    expect(colsBefore.has('health_status')).toBe(false);
    expect(colsBefore.has('reputation_score')).toBe(true);
    raw.close();

    // Open with unified FlashDatabase -> runs ONLY v3 -> v4!
    const db = new FlashDatabase(dbPath);
    openDbs.push(db);

    expect(db.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

    const colsAfter = getColumnSet(db.raw, 'channels');
    for (const col of [
      'engine_type',
      'max_context_tokens',
      'concurrency_mode',
      'min_concurrency',
      'keep_warm',
      'protection_policy_json',
      'health_status',
      'quarantine_reason',
      'quarantined_at',
    ]) {
      expect(colsAfter.has(col)).toBe(true);
    }
    expect(getIndexSet(db.raw).has('idx_channels_source_health')).toBe(true);
    expect(db.getSystemSettings().webhook.events.channelQuarantined).toBe(true);

    // Verify ALL pre-existing Stage 4 records are preserved intact
    const repo = new FlashRepository(db, 'test-secret-v011');
    const ch = repo.getChannelById('ch_v090')!;
    expect(ch.reputationScore).toBe(91.5);
    expect(ch.verificationStatus).toBe('verified');
    expect(ch.lastProbedAt).toBe(now);
    expect(ch.healthStatus).toBe('healthy');
    expect(ch.engineType).toBe('auto');

    const mchRow = db.raw
      .prepare(
        'SELECT deposit_balance_cny, pending_earning_cny, reputation_score FROM merchants WHERE id = ?',
      )
      .get('mch_legacy') as {
      deposit_balance_cny: number;
      pending_earning_cny: number;
      reputation_score: number;
    };
    expect(mchRow.deposit_balance_cny).toBe(120);
    expect(mchRow.pending_earning_cny).toBe(4.5);
    expect(mchRow.reputation_score).toBe(89);

    const holdRow = db.raw
      .prepare('SELECT amount_cny, status FROM settlement_holds WHERE id = ?')
      .get('hold_live_1') as { amount_cny: number; status: string };
    expect(holdRow).toEqual({ amount_cny: 4.5, status: 'pending' });

    const logRow = db.raw
      .prepare('SELECT id, cost_cny, usage_audit_status FROM request_logs WHERE id = ?')
      .get('req_v090') as { id: string; cost_cny: number; usage_audit_status: string };
    expect(logRow).toEqual({
      id: 'req_v090',
      cost_cny: 0.012,
      usage_audit_status: 'verified_ok',
    });
  });

  it('runs combined Stage 3 routing/UA-scrubbing/quarantine AND Stage 4 reputation/BPE-audit/T+7-holds with strictly zero-sum ledger', async () => {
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
    const runtime = new RuntimeState();
    const app = createApp({
      config,
      db,
      repo,
      identity,
      runtime,
      startedAt: Date.now(),
    });

    let lowRepHits = 0;
    const lowRepUpstream = await startMockServer((_req, res) => {
      lowRepHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-lowrep',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'should-not-hit' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });

    let subSeenUa = '';
    let subSeenForwardedFor: string | undefined;
    const subUpstream = await startMockServer((req, res) => {
      subSeenUa = String(req.headers['user-agent'] ?? '');
      subSeenForwardedFor = req.headers['x-forwarded-for'] as
        | string
        | undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      // Deliberately return wildly inflated token counts to trigger Stage 4 BPE audit!
      res.end(
        JSON.stringify({
          id: 'chatcmpl-sub-inflated',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Hello from subscription relay!' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 50_000,
            completion_tokens: 50_000,
            total_tokens: 100_000,
          },
        }),
      );
    });

    let selfHostedHits = 0;
    const selfHostedUpstream = await startMockServer((_req, res) => {
      selfHostedHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-selfhosted',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: 'Accurate response from self-hosted vLLM node.',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
        }),
      );
    });

    // Create third-party merchant with deposit + buyer user/wallet
    const merchantWallet = repo.createMember({
      name: 'Merchant Unified Wallet',
      totalCostLimitCny: 200,
      enforceTotalCostLimit: true,
    });
    const merchantUser = await identity.createUser({
      username: 'unified_merchant',
      password: 'password123',
      walletMemberId: merchantWallet.id,
    });
    const merchant = identity.createMerchant({
      ownerUserId: merchantUser.id,
      name: 'Unified Merchant',
      commissionRate: 0.1,
    });
    db.raw
      .prepare(
        'UPDATE merchants SET deposit_balance_cny = 100, settlement_delay_days = 7 WHERE id = ?',
      )
      .run(merchant.id);
    db.invalidateMerchantCache();

    const buyerWallet = repo.createMember({
      name: 'Unified Buyer Wallet',
      totalCostLimitCny: 50,
      enforceTotalCostLimit: true,
    });
    const buyerUser = await identity.createUser({
      username: 'unified_buyer',
      password: 'password123',
      walletMemberId: buyerWallet.id,
    });
    const { plaintextKey: buyerKey } = repo.createApiKey({
      name: 'Unified Buyer Key',
      memberId: buyerWallet.id,
      ownerUserId: buyerUser.id,
    });

    // 1. Tier 1 low-reputation public subscription channel (< 60 -> excluded by Stage 4)
    const chLowRep = repo.createChannel({
      name: 'Sub-LowRep-Excluded',
      providerPreset: 'custom',
      baseUrl: lowRepUpstream.baseUrl,
      apiKey: 'sk-lowrep',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
      weight: 200,
      sourceType: 'subscription_relay',
      ownerMerchantId: merchant.id,
      visibility: 'public',
    });
    db.raw
      .prepare('UPDATE channels SET reputation_score = 45 WHERE id = ?')
      .run(chLowRep.id);
    repo.invalidateCaches();

    // 2. Tier 1 healthy subscription channel with UA-scrubbing enabled (Stage 3)
    const chSub = repo.createChannel({
      name: 'Sub-Healthy-Scrubbed',
      providerPreset: 'custom',
      baseUrl: subUpstream.baseUrl,
      apiKey: 'sk-sub',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 1,
      weight: 100,
      sourceType: 'subscription_relay',
      ownerMerchantId: merchant.id,
      visibility: 'public',
      protectionPolicy: {
        stripGatewayUserAgent: true,
        minIntervalMs: 0,
        jitterMs: 0,
      },
    });

    // 3. Tier 2 self_hosted vLLM channel owned by third-party merchant (Stage 3 + Stage 4 T+7)
    const chSelf = repo.createChannel({
      name: 'SelfHosted-vLLM-Node',
      providerPreset: 'vllm',
      baseUrl: selfHostedUpstream.baseUrl,
      apiKey: 'sk-vllm',
      upstreamModel: 'deepseek-v4.1-flash',
      protocols: ['openai-chat'],
      tier: 2,
      sourceType: 'self_hosted',
      engineType: 'vllm',
      maxContextTokens: 8192,
      concurrencyMode: 'auto',
      minConcurrency: 1,
      maxConcurrency: 4,
      ownerMerchantId: merchant.id,
      visibility: 'public',
    });

    // Request 1: bypasses low-rep Tier 1 -> hits chSub -> Stage 3 UA scrubbed + Stage 4 BPE flags inflation
    const res1 = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${buyerKey}`,
        'content-type': 'application/json',
        'user-agent': 'flash-studio/0.11.0-client',
        'x-forwarded-for': '203.0.113.42',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'Say hello briefly.' }],
      }),
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('x-flash-studio-source')).toBe('subscription_relay');
    const req1Id = res1.headers.get('x-flash-studio-request-id');
    expect(req1Id).toBeTruthy();

    // Stage 4 reputation excluded chLowRep
    expect(lowRepHits).toBe(0);
    // Stage 3 UA-scrubbing stripped flash-studio UA and x-forwarded-for
    expect(subSeenUa.toLowerCase()).not.toContain('flash-studio');
    expect(subSeenForwardedFor).toBeUndefined();

    // Stage 4 BPE token auditor detected inflation and clamped settled tokens
    const log1 = db.raw
      .prepare(
        `SELECT channel_id, input_tokens, output_tokens, platform_input_tokens,
                platform_output_tokens, usage_audit_status
         FROM request_logs WHERE id = ?`,
      )
      .get(req1Id!) as {
      channel_id: string;
      input_tokens: number;
      output_tokens: number;
      platform_input_tokens: number;
      platform_output_tokens: number;
      usage_audit_status: string;
    };
    expect(log1.channel_id).toBe(chSub.id);
    expect(log1.usage_audit_status).toBe('inflation_flagged');
    expect(log1.platform_input_tokens).toBeGreaterThan(0);
    expect(log1.platform_output_tokens).toBeGreaterThan(0);
    expect(log1.input_tokens).toBeLessThan(1000);
    expect(log1.output_tokens).toBeLessThan(1000);

    // Quarantine chSub (Stage 3) -> Request 2 must skip chLowRep (reputation) & chSub (quarantined) and hit chSelf
    repo.quarantineChannel(chSub.id, '403 subscription suspended');
    const res2 = await app.request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${buyerKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'Confirm self-hosted routing.' }],
      }),
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get('x-flash-studio-source')).toBe('self_hosted');
    const req2Id = res2.headers.get('x-flash-studio-request-id');
    expect(req2Id).toBeTruthy();
    expect(selfHostedHits).toBe(1);

    const log2 = db.raw
      .prepare(
        `SELECT channel_id, platform_input_tokens, platform_output_tokens,
                usage_audit_status, cost_cny
         FROM request_logs WHERE id = ?`,
      )
      .get(req2Id!) as {
      channel_id: string;
      platform_input_tokens: number;
      platform_output_tokens: number;
      usage_audit_status: string;
      cost_cny: number;
    };
    expect(log2.channel_id).toBe(chSelf.id);
    expect(log2.platform_input_tokens).toBeGreaterThan(0);
    expect(log2.platform_output_tokens).toBeGreaterThan(0);
    expect(log2.usage_audit_status).toBe('verified_ok');
    expect(log2.cost_cny).toBeGreaterThan(0);

    // Stage 4 T+7 settlement holds created for third-party merchant
    const holds = db.raw
      .prepare(
        'SELECT request_id, merchant_id, amount_cny, status FROM settlement_holds WHERE merchant_id = ?',
      )
      .all(merchant.id) as Array<{
      request_id: string;
      merchant_id: string;
      amount_cny: number;
      status: string;
    }>;
    expect(holds.length).toBeGreaterThanOrEqual(2);
    expect(holds.every((h) => h.status === 'pending' && h.amount_cny > 0)).toBe(
      true,
    );

    // Strictly zero-sum double-entry ledger across ALL entries
    const sumRow = db.raw
      .prepare(
        'SELECT ROUND(COALESCE(SUM(amount_cny), 0), 6) AS net_sum FROM ledger_entries',
      )
      .get() as { net_sum: number };
    expect(Math.abs(sumRow.net_sum)).toBe(0);
    expect(ledger.getSummary().totals.netBalanceCny).toBe(0);
  });
});
