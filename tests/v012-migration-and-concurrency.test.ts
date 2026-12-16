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
import {
  computeBillingChain,
  roundMicroCny,
} from '../server/core/billing-chain.js';
import { RuntimeState } from '../server/core/runtime-state.js';
import { SettlementService } from '../server/core/settlement-worker.js';
import { IdentityRepository } from '../server/db/identity-repo.js';
import { MerchantPortalRepository } from '../server/db/merchant-portal-repo.js';
import {
  FlashRepository,
  getWalletSpendable,
  type BillingHopLogRecord,
} from '../server/db/repositories.js';
import { encryptSecret } from '../server/db/crypto.js';
import {
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];
const openServers: http.Server[] = [];

function createTempDir(prefix = 'flash-studio-v012-mig-race-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function getUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as
    | { user_version?: number }
    | undefined;
  return Number(row?.user_version ?? 0);
}

function getLedgerFloatSum(db: DatabaseSync): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(amount_cny), 0) AS total FROM ledger_entries')
    .get() as { total: number };
  return Number(row.total ?? 0);
}

function getLedgerMicroSum(db: DatabaseSync, requestId?: string): number {
  const row = (
    requestId
      ? db
          .prepare(
            'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS micro_sum FROM ledger_entries WHERE request_id = ?',
          )
          .get(requestId)
      : db
          .prepare(
            'SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS micro_sum FROM ledger_entries',
          )
          .get()
  ) as { micro_sum: number };
  return Math.round(Number(row.micro_sum ?? 0));
}

function authHeaders(cookie: string, json = true): Record<string, string> {
  return {
    cookie,
    origin: 'http://127.0.0.1',
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

const MIGRATION_TEST_SECRET = 'migration-test-secret';

/**
 * Seeds a realistic SQLite database at PRAGMA user_version = 2 (v0.9.0),
 * 3 (v0.10.0), or 4 (v0.11.0), containing zero v5 tables or v5 columns.
 */
function seedLegacyDatabase(dbPath: string, targetVersion: 2 | 3 | 4): void {
  const raw = new DatabaseSync(dbPath);
  const now = 1_755_000_000_000;

  // Base v2 (v0.9.0) DDL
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

  // Seed legacy data common across v2/v3/v4
  raw
    .prepare(
      `INSERT INTO members (
         id, name, total_cost_limit_cny, used_cost_cny, used_tokens, used_requests,
         earned_cny, created_at, updated_at
       ) VALUES
         ('mem_admin', '平台运营', NULL, 0, 0, 0, 0, ?, ?),
         ('mem_legacy_alice', 'Legacy Alice Wallet', 120.5, 15.25, 25000, 42, 3.75, ?, ?),
         ('mem_legacy_merchant', 'Legacy Merchant Wallet', 250.0, 0, 0, 0, 13.725, ?, ?)`,
    )
    .run(now, now, now, now, now, now);

  raw
    .prepare(
      `INSERT INTO users (id, username, display_name, role, wallet_member_id, created_at, updated_at) VALUES
         ('usr_admin', 'admin', '平台运营', 'operator', 'mem_admin', ?, ?),
         ('usr_legacy_alice', 'legacy_alice', 'Legacy Alice', 'user', 'mem_legacy_alice', ?, ?),
         ('usr_legacy_merchant', 'legacy_merchant', 'Legacy Merchant', 'user', 'mem_legacy_merchant', ?, ?)`,
    )
    .run(now, now, now, now, now, now);

  raw
    .prepare(
      `INSERT INTO merchants (id, owner_user_id, name, status, commission_rate, earned_total_cny, created_at, updated_at) VALUES
         (?, 'usr_admin', '平台自营', 'active', NULL, 0, ?, ?),
         ('mch_legacy_seller', 'usr_legacy_merchant', 'Legacy Seller Co', 'active', 0.1, 13.725, ?, ?)`,
    )
    .run(PLATFORM_MERCHANT_ID, now, now, now, now);

  // Operator OpenCode Go channel + legacy PAYG channel (real AES-256-GCM encrypted keys)
  const encOpenCodeKey = encryptSecret(
    'sk-legacy-opencode-go-secret',
    MIGRATION_TEST_SECRET,
  );
  const encDeepSeekKey = encryptSecret(
    'sk-legacy-deepseek-secret',
    MIGRATION_TEST_SECRET,
  );
  raw
    .prepare(
      `INSERT INTO channels (
         id, name, provider_preset, provider_label, base_url, api_key_enc, auth_type,
         upstream_model, model_patterns_json, protocols_json, quota_probe_type,
         tier, weight, max_concurrency, quota_guard_percent, enabled,
         owner_merchant_id, visibility, source_type, merchant_multiplier, created_at, updated_at
       ) VALUES
         ('ch_opencode_go', 'OpenCode Go Primary', 'opencode-go', 'OpenCode Go',
          'https://opencode.ai/zen/go/v1', ?, 'bearer',
          'deepseek-v4.1-flash', '["deepseek-v4.1-flash"]', '["openai-chat","anthropic"]',
          'opencode-go', 1, 100, 6, 85, 1, ?, 'public', 'subscription_relay', 1.0, ?, ?),
         ('ch_legacy_payg', 'Legacy Official DeepSeek', 'deepseek-official', 'DeepSeek',
          'https://api.deepseek.com', ?, 'bearer',
          'deepseek-chat', '["deepseek-chat"]', '["openai-chat"]',
          'deepseek-balance', 2, 80, 10, NULL, 1, 'mch_legacy_seller', 'public', 'official_payg', 1.2, ?, ?)`,
    )
    .run(
      encOpenCodeKey,
      PLATFORM_MERCHANT_ID,
      now,
      now,
      encDeepSeekKey,
      now,
      now,
    );

  raw
    .prepare(
      `INSERT INTO api_keys (
         id, name, key_hash, key_prefix, enabled, member_id, owner_user_id,
         total_cost_limit_cny, enforce_total_cost_limit, used_cost_cny, used_tokens,
         used_requests, price_multiplier, created_at
       ) VALUES (
         'key_legacy_alice', 'Legacy Alice Key', 'sha256_legacy_alice_key_hash_v090',
         'sk-fs-leg1', 1, 'mem_legacy_alice', 'usr_legacy_alice',
         120.5, 1, 15.25, 25000, 42, 1.0, ?
       )`,
    )
    .run(now);

  raw
    .prepare(
      `INSERT INTO request_logs (
         id, created_at, api_key_id, channel_id, client_protocol, upstream_protocol,
         request_model, upstream_model, status_code, outcome, duration_ms,
         input_tokens, output_tokens, cost_cny, merchant_id,
         merchant_earning_cny, platform_commission_cny
       ) VALUES
         ('req_legacy_og', ?, 'key_legacy_alice', 'ch_opencode_go', 'openai-chat', 'openai-chat',
          'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 200, 'success', 410,
          12000, 3000, 0, ?, 0, 0),
         ('req_legacy_payg', ?, 'key_legacy_alice', 'ch_legacy_payg', 'openai-chat', 'openai-chat',
          'deepseek-chat', 'deepseek-chat', 200, 'success', 530,
          8000, 2000, 15.25, 'mch_legacy_seller', 13.725, 1.525)`,
    )
    .run(now, PLATFORM_MERCHANT_ID, now);

  // Strictly zero-sum ledger entries:
  // Recharge: +120.5 wallet, -120.5 platform
  // Usage:    -15.25 wallet, +13.725 merchant wallet, +1.525 platform
  raw
    .prepare(
      `INSERT INTO ledger_entries (
         id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note
       ) VALUES
         ('led_topup_in', ?, NULL, 'wallet', 'mem_legacy_alice', 'topup', 120.5, NULL, 0, 'legacy topup'),
         ('led_topup_out', ?, NULL, 'platform', 'platform', 'topup', -120.5, NULL, 0, 'legacy topup contra'),
         ('led_usage_charge', ?, 'req_legacy_payg', 'wallet', 'mem_legacy_alice', 'usage_charge', -15.25, NULL, 0, 'legacy usage'),
         ('led_mch_earn', ?, 'req_legacy_payg', 'wallet', 'mem_legacy_merchant', 'merchant_earning', 13.725, 'mch_legacy_seller', 0, 'legacy earn'),
         ('led_plat_comm', ?, 'req_legacy_payg', 'platform', 'platform', 'platform_commission', 1.525, 'mch_legacy_seller', 0, 'legacy comm')`,
    )
    .run(now, now, now, now, now);

  if (targetVersion >= 3) {
    // v3 (v0.10.0) Stage 4 schema additions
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
        `UPDATE merchants
         SET required_deposit_cny = 0, settlement_delay_days = 0, reputation_score = 95.0
         WHERE id = ?`,
      )
      .run(PLATFORM_MERCHANT_ID);

    raw
      .prepare(
        `UPDATE merchants
         SET deposit_balance_cny = 80.0, pending_earning_cny = 6.25, reputation_score = 91.0
         WHERE id = 'mch_legacy_seller'`,
      )
      .run();
    raw
      .prepare(
        `UPDATE members SET locked_cny = 80.0 WHERE id = 'mem_legacy_merchant'`,
      )
      .run();
    raw
      .prepare(
        `UPDATE channels
         SET reputation_score = 92.5, verification_status = 'verified', last_probed_at = ?
         WHERE id = 'ch_opencode_go'`,
      )
      .run(now);

    raw
      .prepare(
        `INSERT INTO ledger_entries (
           id, created_at, request_id, account_type, account_id, kind, amount_cny, merchant_id, hop, note
         ) VALUES
           ('led_dep_out', ?, NULL, 'wallet', 'mem_legacy_merchant', 'deposit_lock', -80.0, 'mch_legacy_seller', 0, 'legacy deposit'),
           ('led_dep_in', ?, NULL, 'merchant_deposit', 'mch_legacy_seller', 'deposit_lock', 80.0, 'mch_legacy_seller', 0, 'legacy deposit')`,
      )
      .run(now, now);

    raw
      .prepare(
        `INSERT INTO settlement_holds (
           id, ledger_entry_id, request_id, merchant_id, hop, amount_cny, status, created_at, matures_at
         ) VALUES (
           'hold_legacy_1', 'led_mch_earn', 'req_legacy_payg', 'mch_legacy_seller', 0, 6.25,
           'pending', ?, ?
         )`,
      )
      .run(now, now + 7 * 86_400_000);

    raw
      .prepare(
        `INSERT INTO complaints (
           id, created_at, request_id, complainant_user_id, complainant_wallet_id,
           merchant_id, channel_id, reason_code, user_evidence, request_snapshot_json, status
         ) VALUES (
           'cmp_legacy_1', ?, 'req_legacy_payg', 'usr_legacy_alice', 'mem_legacy_alice',
           'mch_legacy_seller', 'ch_legacy_payg', 'model_mismatch',
           'Suspected legacy mismatch', '{"model":"deepseek-chat"}', 'open'
         )`,
      )
      .run(now);
  }

  if (targetVersion >= 4) {
    // v4 (v0.11.0) Stage 3 channel columns
    raw.exec(`
      ALTER TABLE channels ADD COLUMN engine_type TEXT NOT NULL DEFAULT 'auto';
      ALTER TABLE channels ADD COLUMN max_context_tokens INTEGER;
      ALTER TABLE channels ADD COLUMN concurrency_mode TEXT NOT NULL DEFAULT 'manual';
      ALTER TABLE channels ADD COLUMN min_concurrency INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE channels ADD COLUMN keep_warm INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE channels ADD COLUMN protection_policy_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE channels ADD COLUMN health_status TEXT NOT NULL DEFAULT 'healthy';
      ALTER TABLE channels ADD COLUMN quarantine_reason TEXT NOT NULL DEFAULT '';
      ALTER TABLE channels ADD COLUMN quarantined_at INTEGER;
      CREATE INDEX idx_channels_source_health ON channels(source_type, health_status, enabled);
    `);

    raw
      .prepare(
        `UPDATE channels
         SET protection_policy_json = '{"preset":"custom","stripGatewayUserAgent":true,"minIntervalMs":250}',
             health_status = 'healthy'
         WHERE id = 'ch_opencode_go'`,
      )
      .run();
  }

  raw.exec(`PRAGMA user_version = ${targetVersion};`);
  expect(getUserVersion(raw)).toBe(targetVersion);
  expect(getLedgerMicroSum(raw)).toBe(0);
  raw.close();
}

function setupLiveApp() {
  const dataDir = createTempDir();
  const config = loadConfig({
    dataDir,
    allowInProcessLoopback: true,
    allowPrivateUpstreamForMerchants: true,
  });
  const db = new FlashDatabase(config.dbPath);
  openDbs.push(db);
  db.updateSystemSettings({
    platformCommissionRate: 0.1,
    merchantOnboarding: 'approval',
    featureFlags: {
      multiHopResale: true,
      merchantSelfService: true,
      fraudArbitration3x: true,
      publicMarket: true,
    },
    modelPricing: [
      {
        pattern: '*',
        label: 'Stress Flat Pricing',
        inputPerM: 10.0,
        cacheReadPerM: 1.0,
        outputPerM: 20.0,
        offPeakDiscount: false,
      },
    ],
    verification: {
      ...db.getSystemSettings().verification,
      tokenAuditEnabled: false,
      defaultDepositCny: 50,
      defaultSettlementDelayDays: 7,
    },
  });

  const repo = new FlashRepository(db, config.secret);
  const identity = new IdentityRepository(db);
  const merchantPortal = new MerchantPortalRepository(db, identity);
  const settlement = new SettlementService(db, repo, identity);
  const runtime = new RuntimeState();
  const app = createApp({
    config,
    db,
    repo,
    identity,
    merchantPortal,
    runtime,
    startedAt: Date.now(),
  });

  const createLoggedInUser = async (
    username: string,
    opts?: {
      role?: 'operator' | 'user';
      initialBalanceCny?: number;
      priceMultiplier?: number;
    },
  ) => {
    const wallet = repo.createMember({
      name: `${username} Wallet`,
      totalCostLimitCny: opts?.initialBalanceCny ?? 500,
      enforceTotalCostLimit: true,
    });
    const user = await identity.createUser({
      username,
      password: 'password123',
      role: opts?.role ?? 'user',
      walletMemberId: wallet.id,
    });
    const { rawToken } = identity.createSession({
      userId: user.id,
      ttlMs: 24 * 60 * 60 * 1000,
      ip: '127.0.0.1',
      userAgent: 'vitest-suite',
    });
    const cookie = `flash_studio_session=${rawToken}`;
    const { plaintextKey, record: apiKey } = repo.createApiKey({
      name: `${username} Key`,
      ownerUserId: user.id,
      memberId: wallet.id,
      priceMultiplier: opts?.priceMultiplier ?? 1.0,
    });
    return { user, wallet, cookie, plaintextKey, apiKey };
  };

  return {
    config,
    db,
    repo,
    identity,
    merchantPortal,
    settlement,
    runtime,
    app,
    createLoggedInUser,
  };
}

interface TriProtocolUpstreamHit {
  url: string;
  protocol: 'openai-chat' | 'anthropic' | 'openai-responses';
  authHeader: string;
  model: string;
}

async function startTriProtocolMockUpstream(usage: {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}): Promise<{
  baseUrl: string;
  hits: TriProtocolUpstreamHit[];
}> {
  const hits: TriProtocolUpstreamHit[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawUrl = req.url ?? '';
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      model?: string;
      stream?: boolean;
    };
    const model = parsed.model ?? 'tri-proto-3hop-v1';
    const authHeader = String(
      req.headers.authorization ?? req.headers['x-api-key'] ?? '',
    );

    if (rawUrl.includes('/messages')) {
      hits.push({ url: rawUrl, protocol: 'anthropic', authHeader, model });
      // For Anthropic, Flash Studio computes total logical input = input_tokens + cache_read_input_tokens
      const uncachedInput = Math.max(0, usage.inputTokens - usage.cacheReadTokens);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `msg_3hop_${hits.length}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: `Anthropic 3-hop OK (${model})` }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: uncachedInput,
            cache_read_input_tokens: usage.cacheReadTokens,
            output_tokens: usage.outputTokens,
          },
        }),
      );
      return;
    }

    if (rawUrl.includes('/responses')) {
      hits.push({
        url: rawUrl,
        protocol: 'openai-responses',
        authHeader,
        model,
      });
      if (parsed.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
        });
        res.write(
          `event: response.created\ndata: ${JSON.stringify({
            type: 'response.created',
            response: { id: `resp_stream_${hits.length}`, model },
          })}\n\n`,
        );
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: `Responses SSE 3-hop OK (${model})`,
          })}\n\n`,
        );
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: `resp_stream_${hits.length}`,
              object: 'response',
              status: 'completed',
              model,
              usage: {
                input_tokens: usage.inputTokens,
                input_tokens_details: { cached_tokens: usage.cacheReadTokens },
                output_tokens: usage.outputTokens,
                total_tokens: usage.inputTokens + usage.outputTokens,
              },
            },
          })}\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `resp_3hop_${hits.length}`,
          object: 'response',
          status: 'completed',
          model,
          output: [
            {
              id: `msg_out_${hits.length}`,
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: `Responses 3-hop OK (${model})`,
                  annotations: [],
                },
              ],
            },
          ],
          usage: {
            input_tokens: usage.inputTokens,
            input_tokens_details: { cached_tokens: usage.cacheReadTokens },
            output_tokens: usage.outputTokens,
            total_tokens: usage.inputTokens + usage.outputTokens,
          },
        }),
      );
      return;
    }

    hits.push({ url: rawUrl, protocol: 'openai-chat', authHeader, model });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `chatcmpl_3hop_${hits.length}`,
        object: 'chat.completion',
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: `Chat 3-hop OK (${model})`,
            },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: usage.inputTokens,
          prompt_tokens_details: { cached_tokens: usage.cacheReadTokens },
          completion_tokens: usage.outputTokens,
          total_tokens: usage.inputTokens + usage.outputTokens,
        },
      }),
    );
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to start tri-protocol mock upstream');
  }
  return { baseUrl: __regMockOrigin(`http://127.0.0.1:${addr.port}`), hits };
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

// ============================================================================
// Suite 1: Multi-Generation SQLite Upgrade Fidelity (v2 -> v5, v3 -> v5, v4 -> v5)
// ============================================================================
describe('Suite 1: Multi-Generation SQLite Upgrade Fidelity (v2..v4 -> v5 + Idempotent Re-Open)', () => {
  it.each([
    { fromVersion: 2 as const, label: 'v2 (v0.9.0) -> v5' },
    { fromVersion: 3 as const, label: 'v3 (v0.10.0) -> v5' },
    { fromVersion: 4 as const, label: 'v4 (v0.11.0) -> v5' },
  ])(
    'upgrades $label cleanly, preserves legacy OpenCode Go / wallets / keys / zero-sum ledger, and re-opens idempotently',
    ({ fromVersion }) => {
      const dir = createTempDir(`flash-studio-mig-v${fromVersion}-`);
      const dbPath = path.join(dir, `legacy-v${fromVersion}.sqlite`);
      seedLegacyDatabase(dbPath, fromVersion);

      // Verify pre-upgrade state has NO v5 tables or columns
      const preCheck = new DatabaseSync(dbPath);
      expect(getUserVersion(preCheck)).toBe(fromVersion);
      const preTables = getTableSet(preCheck);
      expect(preTables.has('merchant_applications')).toBe(false);
      expect(preTables.has('channel_team_grants')).toBe(false);
      expect(preTables.has('channel_invites')).toBe(false);
      expect(preTables.has('channel_invite_grants')).toBe(false);
      const preChannelCols = getColumnSet(preCheck, 'channels');
      expect(preChannelCols.has('upstream_channel_id')).toBe(false);
      expect(preChannelCols.has('allow_resale')).toBe(false);
      const preLogCols = getColumnSet(preCheck, 'request_logs');
      expect(preLogCols.has('billing_hops_json')).toBe(false);
      preCheck.close();

      // 1st open -> runs sequential migrations up to v5
      const db1 = new FlashDatabase(dbPath);
      openDbs.push(db1);

      expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
      expect(db1.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      expect(getUserVersion(db1.raw)).toBe(LATEST_SCHEMA_VERSION);

      const assertV5Integrity = (db: FlashDatabase) => {
        expect(db.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);

        // v5 tables
        const tables = getTableSet(db.raw);
        for (const tbl of [
          'merchant_applications',
          'channel_team_grants',
          'channel_invites',
          'channel_invite_grants',
          'settlement_holds',
          'verification_probes',
          'complaints',
          'reputation_events',
        ]) {
          expect(tables.has(tbl)).toBe(true);
        }

        // v5 columns on channels & request_logs
        const chCols = getColumnSet(db.raw, 'channels');
        for (const col of [
          'upstream_channel_id',
          'allow_resale',
          'risk_acknowledged_at',
          'engine_type',
          'health_status',
          'reputation_score',
        ]) {
          expect(chCols.has(col)).toBe(true);
        }

        const logCols = getColumnSet(db.raw, 'request_logs');
        for (const col of [
          'served_channel_id',
          'underlying_merchant_id',
          'billing_hops_json',
          'usage_audit_status',
        ]) {
          expect(logCols.has(col)).toBe(true);
        }

        // v5 indexes
        const indexes = getIndexSet(db.raw);
        for (const idx of [
          'idx_merchant_apps_status_created',
          'idx_channel_team_grants_channel',
          'idx_channel_invites_channel',
          'idx_channel_invite_grants_user',
          'idx_channels_upstream',
          'idx_channels_owner_merchant',
        ]) {
          expect(indexes.has(idx)).toBe(true);
        }

        // Legacy OpenCode Go channel preserved intact & repository exposes isResale === false
        const repo = new FlashRepository(db, MIGRATION_TEST_SECRET);
        const openCodeCh = repo.getChannelById('ch_opencode_go');
        expect(openCodeCh).toBeDefined();
        expect(openCodeCh!.name).toBe('OpenCode Go Primary');
        expect(openCodeCh!.providerPreset).toBe('opencode-go');
        expect(openCodeCh!.baseUrl).toBe('https://opencode.ai/zen/go/v1');
        expect(openCodeCh!.apiKey).toBe('sk-legacy-opencode-go-secret');
        expect(openCodeCh!.ownerMerchantId).toBe(PLATFORM_MERCHANT_ID);
        expect(openCodeCh!.tier).toBe(1);
        expect(openCodeCh!.sourceType).toBe('subscription_relay');
        expect(openCodeCh!.quotaGuardPercent).toBe(85);
        expect(openCodeCh!.allowResale).toBe(true);
        expect(openCodeCh!.upstreamChannelId).toBeNull();

        const pubView = repo.toPublicChannel(openCodeCh!);
        expect(pubView.isResale).toBe(false);
        expect(pubView.allowResale).toBe(true);

        if (fromVersion >= 4) {
          expect(openCodeCh!.protectionPolicy.stripGatewayUserAgent).toBe(true);
          expect(openCodeCh!.protectionPolicy.minIntervalMs).toBe(250);
          expect(openCodeCh!.healthStatus).toBe('healthy');
        }

        // Legacy wallet balances preserved intact
        const aliceWallet = repo.getMemberById('mem_legacy_alice');
        expect(aliceWallet).toBeDefined();
        expect(aliceWallet!.totalCostLimitCny).toBe(120.5);
        expect(aliceWallet!.usedCostCny).toBe(15.25);
        expect(aliceWallet!.earnedCny).toBe(3.75);

        const mchWallet = repo.getMemberById('mem_legacy_merchant');
        expect(mchWallet).toBeDefined();
        expect(mchWallet!.totalCostLimitCny).toBe(250);
        expect(mchWallet!.earnedCny).toBe(13.725);
        expect(mchWallet!.lockedCny).toBe(fromVersion >= 3 ? 80 : 0);

        // Legacy user & API key preserved intact
        const identity = new IdentityRepository(db);
        const aliceUser = identity.getUserById('usr_legacy_alice');
        expect(aliceUser?.username).toBe('legacy_alice');
        expect(aliceUser?.walletMemberId).toBe('mem_legacy_alice');

        const keyRow = db.raw
          .prepare(
            'SELECT key_hash, used_cost_cny, used_tokens, used_requests, member_id, owner_user_id FROM api_keys WHERE id = ?',
          )
          .get('key_legacy_alice') as {
          key_hash: string;
          used_cost_cny: number;
          used_tokens: number;
          used_requests: number;
          member_id: string;
          owner_user_id: string;
        };
        expect(keyRow).toEqual({
          key_hash: 'sha256_legacy_alice_key_hash_v090',
          used_cost_cny: 15.25,
          used_tokens: 25000,
          used_requests: 42,
          member_id: 'mem_legacy_alice',
          owner_user_id: 'usr_legacy_alice',
        });

        // Legacy logs preserved with default billing_hops_json = '[]'
        const logRow = db.raw
          .prepare(
            'SELECT id, channel_id, cost_cny, billing_hops_json FROM request_logs WHERE id = ?',
          )
          .get('req_legacy_payg') as {
          id: string;
          channel_id: string;
          cost_cny: number;
          billing_hops_json: string;
        };
        expect(logRow).toEqual({
          id: 'req_legacy_payg',
          channel_id: 'ch_legacy_payg',
          cost_cny: 15.25,
          billing_hops_json: '[]',
        });

        // v3/v4 merchant deposit, holds & complaints preserved intact
        if (fromVersion >= 3) {
          const sellerMerchant = identity.getMerchantById('mch_legacy_seller');
          expect(sellerMerchant).toBeDefined();
          expect(sellerMerchant!.depositBalanceCny).toBe(80);
          expect(sellerMerchant!.pendingEarningCny).toBe(6.25);
          expect(sellerMerchant!.reputationScore).toBe(91);

          const complaintRow = db.raw
            .prepare(
              'SELECT id, merchant_id, channel_id, reason_code, status FROM complaints WHERE id = ?',
            )
            .get('cmp_legacy_1') as {
            id: string;
            merchant_id: string;
            channel_id: string;
            reason_code: string;
            status: string;
          };
          expect(complaintRow).toEqual({
            id: 'cmp_legacy_1',
            merchant_id: 'mch_legacy_seller',
            channel_id: 'ch_legacy_payg',
            reason_code: 'model_mismatch',
            status: 'open',
          });
        }

        // Strict zero-sum ledger invariant
        expect(Math.abs(getLedgerFloatSum(db.raw))).toBeLessThan(1e-9);
        expect(getLedgerMicroSum(db.raw)).toBe(0);
      };

      assertV5Integrity(db1);

      // Snapshot row counts before idempotent re-open
      const countsBefore = {
        users: (
          db1.raw.prepare('SELECT COUNT(*) AS c FROM users').get() as {
            c: number;
          }
        ).c,
        members: (
          db1.raw.prepare('SELECT COUNT(*) AS c FROM members').get() as {
            c: number;
          }
        ).c,
        merchants: (
          db1.raw.prepare('SELECT COUNT(*) AS c FROM merchants').get() as {
            c: number;
          }
        ).c,
        channels: (
          db1.raw.prepare('SELECT COUNT(*) AS c FROM channels').get() as {
            c: number;
          }
        ).c,
        ledger: (
          db1.raw.prepare('SELECT COUNT(*) AS c FROM ledger_entries').get() as {
            c: number;
          }
        ).c,
      };

      db1.close();

      // 2nd open -> must be 100% idempotent with 0 errors and zero row drift
      const db2 = new FlashDatabase(dbPath);
      openDbs.push(db2);

      assertV5Integrity(db2);
      expect({
        users: (
          db2.raw.prepare('SELECT COUNT(*) AS c FROM users').get() as {
            c: number;
          }
        ).c,
        members: (
          db2.raw.prepare('SELECT COUNT(*) AS c FROM members').get() as {
            c: number;
          }
        ).c,
        merchants: (
          db2.raw.prepare('SELECT COUNT(*) AS c FROM merchants').get() as {
            c: number;
          }
        ).c,
        channels: (
          db2.raw.prepare('SELECT COUNT(*) AS c FROM channels').get() as {
            c: number;
          }
        ).c,
        ledger: (
          db2.raw.prepare('SELECT COUNT(*) AS c FROM ledger_entries').get() as {
            c: number;
          }
        ).c,
      }).toEqual(countsBefore);
    },
  );
});

// ============================================================================
// Suite 2: High-Concurrency Race Safety (Promise.all Bursts via app.request)
// ============================================================================
describe('Suite 2: High-Concurrency Race Safety (Invite maxUses & Deposit Lock/Unlock Bursts)', () => {
  it('enforces exact maxUses = 3 when 20 distinct authenticated users redeem the same CH-... invite code concurrently via Promise.all', async () => {
    const env = setupLiveApp();
    const seller = await env.createLoggedInUser('race_inv_seller');
    const merchant = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: 'Invite Race Merchant',
      requiredDepositCny: 0,
    });
    env.repo.invalidateCaches();

    const inviteChannel = env.repo.createChannel({
      name: 'Scarce Invite Pool',
      providerPreset: 'custom',
      baseUrl: 'http://127.0.0.1:19999',
      apiKey: 'sk-invite-race',
      upstreamModel: 'scarce-invite-model',
      modelPatterns: ['scarce-invite-model'],
      protocols: ['openai-chat'],
      ownerMerchantId: merchant.id,
      visibility: 'invite',
      sourceType: 'official_payg',
    });

    // Generate CH-... code with maxUses = 3 via merchant portal HTTP route
    const createInvRes = await env.app.request(
      `http://127.0.0.1/api/merchant/channels/${inviteChannel.id}/invites`,
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({
          count: 1,
          maxUses: 3,
          expiresInDays: 7,
          note: 'Concurrency race test',
        }),
      },
    );
    expect(createInvRes.status).toBe(201);
    const createdPayload = (await createInvRes.json()) as {
      invites: Array<{ id: string; code: string; maxUses: number }>;
    };
    const invite = createdPayload.invites[0]!;
    expect(invite.code).toMatch(/^CH-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(invite.maxUses).toBe(3);

    // Prepare 20 distinct logged-in users
    const contenders = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        env.createLoggedInUser(`race_contender_${i + 1}`),
      ),
    );

    // Fire 20 simultaneous redemption requests
    const responses = await Promise.all(
      contenders.map((u) =>
        env.app.request('http://127.0.0.1/api/me/channel-invites/redeem', {
          method: 'POST',
          headers: authHeaders(u.cookie),
          body: JSON.stringify({ code: invite.code }),
        }),
      ),
    );

    const winners: typeof contenders = [];
    const losers: typeof contenders = [];
    const failureStatuses: number[] = [];

    for (let i = 0; i < responses.length; i += 1) {
      const res = responses[i]!;
      if (res.status === 200) {
        winners.push(contenders[i]!);
      } else {
        losers.push(contenders[i]!);
        failureStatuses.push(res.status);
      }
    }

    expect(winners).toHaveLength(3);
    expect(losers).toHaveLength(17);
    // Exhausted invite code returns 410 Gone (or 400/409 in conflict/validation edge cases), never 500
    for (const status of failureStatuses) {
      expect([400, 409, 410]).toContain(status);
    }

    // DB assertions: used_count === 3 and exact 3 grant rows
    const inviteRow = env.db.raw
      .prepare('SELECT used_count, max_uses FROM channel_invites WHERE id = ?')
      .get(invite.id) as { used_count: number; max_uses: number };
    expect(inviteRow).toEqual({ used_count: 3, max_uses: 3 });

    const grantCountRow = env.db.raw
      .prepare(
        'SELECT COUNT(*) AS cnt FROM channel_invite_grants WHERE channel_id = ?',
      )
      .get(inviteChannel.id) as { cnt: number };
    expect(grantCountRow.cnt).toBe(3);

    // Visibility parity: all 3 winners see the model on /v1/models; all 17 losers do not
    for (const w of winners) {
      const mRes = await env.app.request('http://127.0.0.1/v1/models', {
        headers: { authorization: `Bearer ${w.plaintextKey}` },
      });
      expect(mRes.status).toBe(200);
      const ids = (
        (await mRes.json()) as { data: Array<{ id: string }> }
      ).data.map((d) => d.id);
      expect(ids).toContain('scarce-invite-model');
    }
    for (const l of losers) {
      const mRes = await env.app.request('http://127.0.0.1/v1/models', {
        headers: { authorization: `Bearer ${l.plaintextKey}` },
      });
      expect(mRes.status).toBe(200);
      const ids = (
        (await mRes.json()) as { data: Array<{ id: string }> }
      ).data.map((d) => d.id);
      expect(ids).not.toContain('scarce-invite-model');
    }

    // Re-redeeming concurrently by an existing winner must also fail cleanly without inflating counts
    const dupBurst = await Promise.all(
      Array.from({ length: 5 }, () =>
        env.app.request('http://127.0.0.1/api/me/channel-invites/redeem', {
          method: 'POST',
          headers: authHeaders(winners[0]!.cookie),
          body: JSON.stringify({ code: invite.code }),
        }),
      ),
    );
    for (const r of dupBurst) {
      expect([409, 410]).toContain(r.status);
    }
    expect(
      (
        env.db.raw
          .prepare('SELECT used_count FROM channel_invites WHERE id = ?')
          .get(invite.id) as { used_count: number }
      ).used_count,
    ).toBe(3);
  });

  it('maintains strict non-negative deposit, locked_cny, wallet spendable, and zero-sum ledger under concurrent lock/unlock bursts', async () => {
    const env = setupLiveApp();
    const operatorUser = await env.createLoggedInUser('race_dep_op', {
      role: 'operator',
      initialBalanceCny: 500,
    });
    const seller = await env.createLoggedInUser('race_dep_seller', {
      initialBalanceCny: 100.0,
    });
    const merchant = env.identity.createMerchant({
      ownerUserId: seller.user.id,
      name: 'Deposit Burst Merchant',
      requiredDepositCny: 0,
      settlementDelayDays: 0,
    });
    env.repo.invalidateCaches();

    // Seed initial deposit = 40.00 CNY (spendable = 60.00, locked = 40.00)
    const seedRes = await env.app.request(
      'http://127.0.0.1/api/merchant/deposit/lock',
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({ amountCny: 40.0, note: 'initial lock' }),
      },
    );
    expect(seedRes.status).toBe(200);

    // Interleaved burst of 32 concurrent lock/unlock requests across both merchant portal & operator endpoints
    // Total requested locks and unlocks both deliberately exceed available spendable & deposit bounds.
    const ops: Array<{
      kind: 'lock' | 'unlock';
      amountCny: number;
      via: 'merchant' | 'operator';
    }> = [
      { kind: 'lock', amountCny: 25.123456, via: 'merchant' },
      { kind: 'unlock', amountCny: 18.654321, via: 'merchant' },
      { kind: 'lock', amountCny: 30.0, via: 'operator' },
      { kind: 'unlock', amountCny: 22.5, via: 'operator' },
      { kind: 'lock', amountCny: 40.0, via: 'merchant' },
      { kind: 'unlock', amountCny: 35.0, via: 'merchant' },
      { kind: 'lock', amountCny: 15.777777, via: 'merchant' },
      { kind: 'unlock', amountCny: 12.222222, via: 'operator' },
      { kind: 'lock', amountCny: 50.0, via: 'operator' },
      { kind: 'unlock', amountCny: 45.0, via: 'merchant' },
      { kind: 'lock', amountCny: 20.000001, via: 'merchant' },
      { kind: 'unlock', amountCny: 19.999999, via: 'merchant' },
      { kind: 'lock', amountCny: 33.333333, via: 'operator' },
      { kind: 'unlock', amountCny: 28.111111, via: 'operator' },
      { kind: 'lock', amountCny: 60.0, via: 'merchant' },
      { kind: 'unlock', amountCny: 55.0, via: 'merchant' },
      { kind: 'lock', amountCny: 10.5, via: 'merchant' },
      { kind: 'unlock', amountCny: 10.5, via: 'operator' },
      { kind: 'lock', amountCny: 45.0, via: 'operator' },
      { kind: 'unlock', amountCny: 40.0, via: 'merchant' },
      { kind: 'lock', amountCny: 12.345678, via: 'merchant' },
      { kind: 'unlock', amountCny: 7.654322, via: 'merchant' },
      { kind: 'lock', amountCny: 80.0, via: 'operator' },
      { kind: 'unlock', amountCny: 70.0, via: 'operator' },
      { kind: 'lock', amountCny: 9.999999, via: 'merchant' },
      { kind: 'unlock', amountCny: 15.0, via: 'merchant' },
      { kind: 'lock', amountCny: 25.0, via: 'operator' },
      { kind: 'unlock', amountCny: 25.0, via: 'operator' },
      { kind: 'lock', amountCny: 17.25, via: 'merchant' },
      { kind: 'unlock', amountCny: 17.25, via: 'merchant' },
      { kind: 'lock', amountCny: 50.0, via: 'merchant' },
      { kind: 'unlock', amountCny: 50.0, via: 'operator' },
    ];

    const results = await Promise.all(
      ops.map(async (op) => {
        const url =
          op.via === 'merchant'
            ? `http://127.0.0.1/api/merchant/deposit/${op.kind}`
            : `http://127.0.0.1/api/merchants/${merchant.id}/deposit/${op.kind}`;
        const cookie =
          op.via === 'merchant' ? seller.cookie : operatorUser.cookie;
        const res = await env.app.request(url, {
          method: 'POST',
          headers: authHeaders(cookie),
          body: JSON.stringify({
            amountCny: op.amountCny,
            note: `burst-${op.kind}-${op.amountCny}`,
          }),
        });
        return { op, status: res.status };
      }),
    );

    let succeededLocksMicro = 0;
    let succeededUnlocksMicro = 0;
    let okCount = 0;
    let rejectedCount = 0;

    for (const r of results) {
      // Must cleanly succeed (200) or reject with 400 — zero 500s
      expect([200, 400]).toContain(r.status);
      if (r.status === 200) {
        okCount += 1;
        const micro = Math.round(r.op.amountCny * 1_000_000);
        if (r.op.kind === 'lock') {
          succeededLocksMicro += micro;
        } else {
          succeededUnlocksMicro += micro;
        }
      } else {
        rejectedCount += 1;
      }
    }

    expect(okCount).toBeGreaterThan(0);
    expect(rejectedCount).toBeGreaterThan(0);

    // Check final merchant deposit, wallet locked_cny, and spendable invariants
    const finalMerchant = env.identity.getMerchantById(merchant.id)!;
    const finalWallet = env.repo.getMemberById(seller.wallet.id)!;
    const finalSpendable = getWalletSpendable(finalWallet);

    const expectedDepositCny = roundMicroCny(
      (40_000_000 + succeededLocksMicro - succeededUnlocksMicro) / 1_000_000,
    );

    expect(finalMerchant.depositBalanceCny).toBeGreaterThanOrEqual(0);
    expect(finalWallet.lockedCny).toBeGreaterThanOrEqual(0);
    expect(finalSpendable).not.toBeNull();
    expect(finalSpendable!).toBeGreaterThanOrEqual(0);
    expect(finalMerchant.depositBalanceCny).toBe(expectedDepositCny);
    expect(finalWallet.lockedCny).toBe(expectedDepositCny);
    expect(roundMicroCny(finalSpendable! + finalWallet.lockedCny)).toBe(100);

    // Strict ledger zero-sum & per-account balance conservation
    expect(Math.abs(getLedgerFloatSum(env.db.raw))).toBeLessThan(1e-9);
    expect(getLedgerMicroSum(env.db.raw)).toBe(0);

    const depositAccountSum = (
      env.db.raw
        .prepare(
          "SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS s FROM ledger_entries WHERE account_type = 'merchant_deposit' AND account_id = ?",
        )
        .get(merchant.id) as { s: number }
    ).s;
    expect(Math.round(depositAccountSum) / 1_000_000).toBe(
      finalMerchant.depositBalanceCny,
    );

    const walletAccountSum = (
      env.db.raw
        .prepare(
          "SELECT COALESCE(SUM(ROUND(amount_cny * 1000000)), 0) AS s FROM ledger_entries WHERE account_type = 'wallet' AND account_id = ?",
        )
        .get(seller.wallet.id) as { s: number }
    ).s;
    expect(Math.round(walletAccountSum) / 1_000_000).toBe(
      roundMicroCny(100 - finalWallet.lockedCny),
    );

    // 1 micro-CNY over-limit lock & unlock must both reject cleanly with 400
    const overLockRes = await env.app.request(
      'http://127.0.0.1/api/merchant/deposit/lock',
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({
          amountCny: roundMicroCny(finalSpendable! + 0.000001),
        }),
      },
    );
    expect(overLockRes.status).toBe(400);

    const overUnlockRes = await env.app.request(
      'http://127.0.0.1/api/merchant/deposit/unlock',
      {
        method: 'POST',
        headers: authHeaders(seller.cookie),
        body: JSON.stringify({
          amountCny: roundMicroCny(finalMerchant.depositBalanceCny + 0.000001),
        }),
      },
    );
    expect(overUnlockRes.status).toBe(400);
    expect(getLedgerMicroSum(env.db.raw)).toBe(0);
  });
});

// ============================================================================
// Suite 3: Multi-Protocol (openai-chat, anthropic, openai-responses) 3-Hop Live Routing
// ============================================================================
describe('Suite 3: Multi-Protocol 3-Hop Resale Live Mock-Upstream Routing & Micro-CNY Conservation', () => {
  it('routes 3-hop resale (C_root -> C_mid -> C_leaf) across /v1/chat/completions, /v1/messages, and /v1/responses with /v1/models + /v1/quota parity, headers, billing_hops_json, and exact micro-CNY ledger zero-sum', async () => {
    const env = setupLiveApp();
    // Fractional token counts to stress 6-decimal micro-CNY rounding:
    // uncached input = 10,345 @ 10/M = 0.103450
    // cache read     =  2,000 @  1/M = 0.002000
    // output         =  6,789 @ 20/M = 0.135780
    // baseCny        = 0.241230 CNY
    const usage = {
      inputTokens: 12_345,
      cacheReadTokens: 2_000,
      outputTokens: 6_789,
    };
    const upstream = await startTriProtocolMockUpstream(usage);

    const uRoot = await env.createLoggedInUser('tri_root', {
      initialBalanceCny: 300,
    });
    const uMid = await env.createLoggedInUser('tri_mid', {
      initialBalanceCny: 300,
    });
    const uLeaf = await env.createLoggedInUser('tri_leaf', {
      initialBalanceCny: 300,
    });
    const buyer = await env.createLoggedInUser('tri_buyer', {
      initialBalanceCny: 500,
      priceMultiplier: 0.9, // 10% key discount exercises platform_adjust micro-CNY conservation
    });

    // Root merchant (7% custom commission, T+7 holds)
    const mRoot = env.identity.createMerchant({
      ownerUserId: uRoot.user.id,
      name: 'Tri Root Supplier',
      commissionRate: 0.07,
      requiredDepositCny: 50,
      settlementDelayDays: 7,
    });
    env.settlement.lockMerchantDeposit({ merchantId: mRoot.id, amountCny: 60 });

    // Mid merchant (default 10% commission, T+7 holds)
    const mMid = env.identity.createMerchant({
      ownerUserId: uMid.user.id,
      name: 'Tri Mid Reseller',
      commissionRate: null,
      requiredDepositCny: 0,
      settlementDelayDays: 7,
    });

    // Leaf merchant (15% custom commission, T+0 instant settlement, deposit NOT yet locked)
    const mLeaf = env.identity.createMerchant({
      ownerUserId: uLeaf.user.id,
      name: 'Tri Leaf Storefront',
      commissionRate: 0.15,
      requiredDepositCny: 50,
      settlementDelayDays: 0,
    });
    env.repo.invalidateCaches();

    // C_root (team, multi-protocol, 1.3x, allowResale=true) -> granted to mMid via team grant
    const chRoot = env.repo.createChannel({
      name: 'Tri Root Physical',
      providerPreset: 'custom',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-tri-root-physical-secret',
      upstreamModel: 'tri-proto-3hop-v1',
      modelPatterns: ['tri-proto-3hop-v1'],
      protocols: ['openai-chat', 'anthropic', 'openai-responses'],
      ownerMerchantId: mRoot.id,
      visibility: 'team',
      sourceType: 'official_payg',
      merchantMultiplier: 1.3,
      allowResale: true,
    });
    env.merchantPortal.addTeamGrant(chRoot.id, uMid.user.id, uRoot.user.id);

    // C_mid (invite, 1.2x, allowResale=true) -> unlocked by mLeaf via CH-... invite code
    const chMid = env.repo.createChannel({
      name: 'Tri Mid Wrapper',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: '*',
      protocols: ['openai-chat', 'anthropic', 'openai-responses'],
      ownerMerchantId: mMid.id,
      visibility: 'invite',
      sourceType: 'official_payg',
      merchantMultiplier: 1.2,
      allowResale: true,
      upstreamChannelId: chRoot.id,
    });
    const midInv = env.merchantPortal.createChannelInvites(chMid.id, mMid.id, {
      count: 1,
      maxUses: 2,
    })[0]!;
    env.merchantPortal.redeemChannelInvite(
      midInv.code,
      uLeaf.user.id,
      uLeaf.wallet.id,
      env.repo,
    );

    // C_leaf (public, 1.15x, allowResale=false)
    const chLeaf = env.repo.createChannel({
      name: 'Tri Leaf Public',
      providerPreset: 'custom',
      baseUrl: '',
      apiKey: '',
      authType: 'none',
      upstreamModel: '*',
      protocols: ['openai-chat', 'anthropic', 'openai-responses'],
      ownerMerchantId: mLeaf.id,
      visibility: 'public',
      sourceType: 'official_payg',
      merchantMultiplier: 1.15,
      allowResale: false,
      upstreamChannelId: chMid.id,
    });

    const fetchModelsAndQuota = async () => {
      const mRes = await env.app.request('http://127.0.0.1/v1/models', {
        headers: { authorization: `Bearer ${buyer.plaintextKey}` },
      });
      expect(mRes.status).toBe(200);
      const modelIds = (
        (await mRes.json()) as { data: Array<{ id: string }> }
      ).data.map((d) => d.id);

      const qRes = await env.app.request('http://127.0.0.1/v1/quota', {
        headers: { authorization: `Bearer ${buyer.plaintextKey}` },
      });
      expect(qRes.status).toBe(200);
      const quotaModels = (
        (await qRes.json()) as { limits: { exposedModels: string[] } }
      ).limits.exposedModels;

      return { modelIds, quotaModels };
    };

    // Before mLeaf locks required 50 CNY deposit -> hidden from BOTH /v1/models and /v1/quota
    const beforeDeposit = await fetchModelsAndQuota();
    expect(beforeDeposit.modelIds).not.toContain('tri-proto-3hop-v1');
    expect(beforeDeposit.quotaModels).not.toContain('tri-proto-3hop-v1');

    // Lock mLeaf deposit -> visible consistently on BOTH /v1/models and /v1/quota
    env.settlement.lockMerchantDeposit({ merchantId: mLeaf.id, amountCny: 50 });
    const afterDeposit = await fetchModelsAndQuota();
    expect(afterDeposit.modelIds).toContain('tri-proto-3hop-v1');
    expect(afterDeposit.quotaModels).toContain('tri-proto-3hop-v1');

    // Expected exact 3-hop billing chain for baseCny = 0.241230 CNY
    const expectedBaseCny = roundMicroCny(
      ((usage.inputTokens - usage.cacheReadTokens) * 10.0 +
        usage.cacheReadTokens * 1.0 +
        usage.outputTokens * 20.0) /
        1_000_000,
    );
    expect(expectedBaseCny).toBe(0.24123);

    const expectedBilling = computeBillingChain({
      baseCny: expectedBaseCny,
      hops: [
        {
          merchantId: mLeaf.id,
          ownerWalletId: uLeaf.wallet.id,
          multiplier: 1.15,
          commissionRate: 0.15,
        },
        {
          merchantId: mMid.id,
          ownerWalletId: uMid.wallet.id,
          multiplier: 1.2,
          commissionRate: null,
        },
        {
          merchantId: mRoot.id,
          ownerWalletId: uRoot.wallet.id,
          multiplier: 1.3,
          commissionRate: 0.07,
        },
      ],
      keyMultiplier: 0.9,
      defaultCommissionRate: 0.1,
    });

    // 1) OpenAI Chat Completions (/v1/chat/completions)
    const chatRes = await env.app.request(
      'http://127.0.0.1/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'tri-proto-3hop-v1',
          messages: [{ role: 'user', content: '3-hop chat test' }],
        }),
      },
    );
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(chatJson.choices[0]?.message.content).toContain('Chat 3-hop OK');

    // 2) Anthropic Messages (/v1/messages)
    const anthropicRes = await env.app.request('http://127.0.0.1/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': buyer.plaintextKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'tri-proto-3hop-v1',
        max_tokens: 128,
        messages: [{ role: 'user', content: '3-hop anthropic test' }],
      }),
    });
    expect(anthropicRes.status).toBe(200);
    const anthropicJson = (await anthropicRes.json()) as {
      content: Array<{ text: string }>;
    };
    expect(anthropicJson.content[0]?.text).toContain('Anthropic 3-hop OK');

    // 3) OpenAI Responses (/v1/responses)
    const responsesRes = await env.app.request(
      'http://127.0.0.1/v1/responses',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'tri-proto-3hop-v1',
          input: '3-hop responses test',
        }),
      },
    );
    expect(responsesRes.status).toBe(200);
    const responsesJson = (await responsesRes.json()) as {
      object: string;
      output: Array<{ content: Array<{ text: string }> }>;
    };
    expect(responsesJson.object).toBe('response');
    expect(responsesJson.output[0]?.content[0]?.text).toContain(
      'Responses 3-hop OK',
    );

    // 4) OpenAI Responses SSE streaming (/v1/responses stream=true)
    const responsesStreamRes = await env.app.request(
      'http://127.0.0.1/v1/responses',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${buyer.plaintextKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'tri-proto-3hop-v1',
          stream: true,
          input: '3-hop responses stream test',
        }),
      },
    );
    expect(responsesStreamRes.status).toBe(200);
    const sseText = await responsesStreamRes.text();
    expect(sseText).toContain('Responses SSE 3-hop OK');

    // Verify all 4 requests hit physical upstream natively with C_root's secret
    expect(upstream.hits).toHaveLength(4);
    expect(upstream.hits.map((h) => h.protocol)).toEqual([
      'openai-chat',
      'anthropic',
      'openai-responses',
      'openai-responses',
    ]);
    for (const h of upstream.hits) {
      expect(h.authHeader).toContain('sk-tri-root-physical-secret');
      expect(h.model).toBe('tri-proto-3hop-v1');
    }

    // Verify headers, 3-hop billing_hops_json persistence, and per-request micro-CNY ledger zero-sum
    const executions = [
      { protocol: 'openai-chat', res: chatRes },
      { protocol: 'anthropic', res: anthropicRes },
      { protocol: 'openai-responses', res: responsesRes },
      { protocol: 'openai-responses', res: responsesStreamRes },
    ] as const;

    const reqIds: string[] = [];
    for (const { protocol, res } of executions) {
      expect(res.headers.get('x-flash-studio-resale')).toBe('true');
      expect(res.headers.get('x-flash-studio-channel')).toBeNull();
      const requestId = res.headers.get('x-flash-studio-request-id')!;
      expect(requestId).toBeTruthy();
      reqIds.push(requestId);

      const logRow = env.db.raw
        .prepare('SELECT * FROM request_logs WHERE id = ?')
        .get(requestId) as {
        client_protocol: string;
        upstream_protocol: string;
        translated: number;
        channel_id: string;
        served_channel_id: string;
        merchant_id: string;
        underlying_merchant_id: string;
        cost_cny: number;
        billing_hops_json: string;
      };

      expect(logRow.client_protocol).toBe(protocol);
      expect(logRow.upstream_protocol).toBe(protocol);
      expect(logRow.translated).toBe(0);
      expect(logRow.channel_id).toBe(chLeaf.id);
      expect(logRow.served_channel_id).toBe(chRoot.id);
      expect(logRow.merchant_id).toBe(mLeaf.id);
      expect(logRow.underlying_merchant_id).toBe(mRoot.id);
      expect(logRow.cost_cny).toBe(expectedBilling.userChargeCny);

      const persistedHops = JSON.parse(
        logRow.billing_hops_json,
      ) as BillingHopLogRecord[];
      expect(persistedHops).toHaveLength(3);
      expect(persistedHops.map((h) => h.merchantId)).toEqual([
        mLeaf.id,
        mMid.id,
        mRoot.id,
      ]);
      for (let i = 0; i < 3; i += 1) {
        expect(persistedHops[i]!.hop).toBe(i);
        expect(persistedHops[i]!.grossCny).toBe(
          expectedBilling.hops[i]!.grossCny,
        );
        expect(persistedHops[i]!.costCny).toBe(
          expectedBilling.hops[i]!.costCny,
        );
        expect(persistedHops[i]!.merchantEarningCny).toBe(
          expectedBilling.hops[i]!.merchantEarningCny,
        );
        expect(persistedHops[i]!.platformCommissionCny).toBe(
          expectedBilling.hops[i]!.platformCommissionCny,
        );
      }

      // Per-request micro-CNY ledger zero-sum conservation
      expect(getLedgerMicroSum(env.db.raw, requestId)).toBe(0);

      const reqEntries = env.db.raw
        .prepare('SELECT * FROM ledger_entries WHERE request_id = ?')
        .all(requestId) as Array<{
        kind: string;
        merchant_id: string | null;
        hop: number;
        amount_cny: number;
        account_type: string;
      }>;
      expect(
        reqEntries.find((e) => e.kind === 'usage_charge')?.amount_cny,
      ).toBe(roundMicroCny(-expectedBilling.userChargeCny));
      expect(
        reqEntries.find((e) => e.kind === 'platform_adjust')?.amount_cny,
      ).toBe(expectedBilling.platformAdjustCny);
      expect(
        reqEntries.find(
          (e) => e.kind === 'merchant_earning' && e.merchant_id === mLeaf.id,
        )?.account_type,
      ).toBe('wallet'); // T+0
      expect(
        reqEntries.find(
          (e) => e.kind === 'merchant_earning' && e.merchant_id === mMid.id,
        )?.account_type,
      ).toBe('merchant_pending'); // T+7
      expect(
        reqEntries.find(
          (e) => e.kind === 'merchant_earning' && e.merchant_id === mRoot.id,
        )?.account_type,
      ).toBe('merchant_pending'); // T+7
    }

    // Confirm /api/me/logs reflects isResale === true for all 3 requests
    const meLogsRes = await env.app.request(
      'http://127.0.0.1/api/me/logs?limit=10',
      {
        headers: authHeaders(buyer.cookie, false),
      },
    );
    expect(meLogsRes.status).toBe(200);
    const meLogs = (
      (await meLogsRes.json()) as {
        items: Array<{ id: string; isResale: boolean; clientProtocol: string }>;
      }
    ).items;
    for (const id of reqIds) {
      const item = meLogs.find((x) => x.id === id);
      expect(item).toBeDefined();
      expect(item!.isResale).toBe(true);
    }

    // Global ledger zero-sum conservation across all deposits + 3 multi-protocol 3-hop requests
    expect(Math.abs(getLedgerFloatSum(env.db.raw))).toBeLessThan(1e-9);
    expect(getLedgerMicroSum(env.db.raw)).toBe(0);

    // Turning off allowResale on C_root removes visibility consistently from BOTH /v1/models & /v1/quota
    env.repo.updateChannel(chRoot.id, { allowResale: false });
    const afterCascade = await fetchModelsAndQuota();
    expect(afterCascade.modelIds).not.toContain('tri-proto-3hop-v1');
    expect(afterCascade.quotaModels).not.toContain('tri-proto-3hop-v1');
  });
});
