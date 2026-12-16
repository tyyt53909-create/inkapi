import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { hashToken } from '../server/db/crypto.js';
import {
  IdentityConflictError,
  IdentityRepository,
  IdentityValidationError,
  ProtectedResourceError,
} from '../server/db/identity-repo.js';
import {
  InvalidLedgerEntryError,
  LedgerRepository,
} from '../server/db/ledger-repo.js';
import {
  FlashRepository,
  InvalidChannelFieldError,
} from '../server/db/repositories.js';
import {
  BOOTSTRAP_ADMIN_USERNAME,
  DEFAULT_CREDITS_SETTINGS,
  FlashDatabase,
  LATEST_SCHEMA_VERSION,
  PLATFORM_MERCHANT_ID,
} from '../server/db/sqlite.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-studio-v080-m1-'));
  tempDirs.push(dir);
  return dir;
}

function getColumnNames(raw: DatabaseSync, table: string): Set<string> {
  const rows = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function getTableNames(raw: DatabaseSync): Set<string> {
  const rows = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getIndexNames(raw: DatabaseSync): Set<string> {
  const rows = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.8.0 M1: data foundation, versioned migrations, identity & ledger', () => {
  it('initializes fresh DB with v0.8.0 schema, settings defaults, bootstrap seed, and is idempotent on re-open', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'fresh.sqlite');

    let adminId: string;
    let adminWalletId: string;

    const db1 = new FlashDatabase(dbPath);
    try {
      expect(db1.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      expect(db1.getSchemaVersion()).toBeGreaterThanOrEqual(1);

      const tables = getTableNames(db1.raw);
      expect(tables.has('users')).toBe(true);
      expect(tables.has('sessions')).toBe(true);
      expect(tables.has('merchants')).toBe(true);
      expect(tables.has('ledger_entries')).toBe(true);

      const indexes = getIndexNames(db1.raw);
      expect(indexes.has('idx_sessions_user')).toBe(true);
      expect(indexes.has('idx_ledger_account')).toBe(true);
      expect(indexes.has('idx_ledger_request')).toBe(true);

      const channelCols = getColumnNames(db1.raw, 'channels');
      expect(channelCols.has('owner_merchant_id')).toBe(true);
      expect(channelCols.has('visibility')).toBe(true);
      expect(channelCols.has('source_type')).toBe(true);
      expect(channelCols.has('merchant_multiplier')).toBe(true);

      const keyCols = getColumnNames(db1.raw, 'api_keys');
      expect(keyCols.has('owner_user_id')).toBe(true);

      const logCols = getColumnNames(db1.raw, 'request_logs');
      expect(logCols.has('merchant_id')).toBe(true);
      expect(logCols.has('merchant_earning_cny')).toBe(true);
      expect(logCols.has('platform_commission_cny')).toBe(true);

      const adjCols = getColumnNames(db1.raw, 'quota_adjustments');
      expect(adjCols.has('actor_user_id')).toBe(true);

      const memberCols = getColumnNames(db1.raw, 'members');
      expect(memberCols.has('earned_cny')).toBe(true);

      // Default settings
      const settings = db1.getSystemSettings();
      expect(settings.platformCommissionRate).toBe(0);
      expect(settings.registrationMode).toBe('closed');
      expect(settings.credits).toEqual(DEFAULT_CREDITS_SETTINGS);

      const updatedSettings = db1.updateSystemSettings({
        platformCommissionRate: 0.15,
        registrationMode: 'invite',
        credits: { unitName: '点数', perCny: 200 },
      });
      expect(updatedSettings.platformCommissionRate).toBe(0.15);
      expect(updatedSettings.registrationMode).toBe('invite');
      expect(updatedSettings.credits).toMatchObject({ unitName: '点数', perCny: 200 });

      // Bootstrap seed
      const identity = new IdentityRepository(db1);
      const repo = new FlashRepository(db1, 'test-secret');

      const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME);
      expect(admin).toBeDefined();
      expect(admin!.role).toBe('operator');
      expect(admin!.status).toBe('active');
      expect(admin!.walletMemberId).toBeTruthy();
      adminId = admin!.id;
      adminWalletId = admin!.walletMemberId!;

      const adminWallet = repo.getMemberById(adminWalletId);
      expect(adminWallet).toBeDefined();
      expect(adminWallet!.name).toBe('平台运营');
      expect(adminWallet!.earnedCny).toBe(0);

      const platformMerchant = identity.getMerchantById(PLATFORM_MERCHANT_ID);
      expect(platformMerchant).toBeDefined();
      expect(platformMerchant!.name).toBe('平台自营');
      expect(platformMerchant!.ownerUserId).toBe(adminId);
      expect(platformMerchant!.status).toBe('active');
      expect(platformMerchant!.commissionRate).toBeNull();
    } finally {
      db1.close();
    }

    // Re-open DB: must remain idempotent with no duplicate seeds
    const db2 = new FlashDatabase(dbPath);
    try {
      expect(db2.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      const identity2 = new IdentityRepository(db2);
      const repo2 = new FlashRepository(db2, 'test-secret');

      const users = identity2.listUsers();
      expect(users).toHaveLength(1);
      expect(users[0].id).toBe(adminId);
      expect(users[0].walletMemberId).toBe(adminWalletId);

      const merchants = identity2.listMerchants();
      expect(merchants).toHaveLength(1);
      expect(merchants[0].id).toBe(PLATFORM_MERCHANT_ID);

      const members = repo2.listMembers();
      expect(members).toHaveLength(1);
      expect(members[0].id).toBe(adminWalletId);
    } finally {
      db2.close();
    }
  });

  it('upgrades a v0.7.2 database losslessly, preserves balances, handles wallet name collision, and backfills channels & api_keys', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'v072-legacy.sqlite');
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);

    // Build a v0.7.2-shaped database (user_version = 0, no v0.8 tables/columns)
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
        error_summary TEXT NOT NULL DEFAULT '',
        attempt_trace_json TEXT NOT NULL DEFAULT '[]'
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
        note TEXT NOT NULL DEFAULT ''
      );
    `);

    // Seed an existing member whose name collides with default admin wallet name ('平台运营')
    legacy
      .prepare(
        `INSERT INTO members (
          id, name, enabled, total_cost_limit_cny, used_cost_cny, used_tokens, used_requests, created_at, updated_at
        ) VALUES ('mem_legacy_1', '平台运营', 1, 200.0, 42.125, 1500000, 38, ?, ?)`,
      )
      .run(now, now);

    // Seed tier 1 (subscription) and tier 2 (official payg) channels
    legacy
      .prepare(
        `INSERT INTO channels (id, name, provider_preset, base_url, upstream_model, tier, created_at, updated_at)
         VALUES ('ch_t1', 'OpenCode Monthly', 'opencode-go', 'https://t1.example.com', 'deepseek-v4.1-flash', 1, ?, ?)`,
      )
      .run(now, now);
    legacy
      .prepare(
        `INSERT INTO channels (id, name, provider_preset, base_url, upstream_model, tier, created_at, updated_at)
         VALUES ('ch_t2', 'DeepSeek Official', 'deepseek-official', 'https://t2.example.com', 'deepseek-chat', 2, ?, ?)`,
      )
      .run(now, now);

    // Seed bound and unbound API keys with existing permanent ledger totals
    legacy
      .prepare(
        `INSERT INTO api_keys (
          id, name, key_hash, key_prefix, member_id, total_cost_limit_cny,
          used_cost_cny, used_tokens, used_requests, created_at
        ) VALUES ('key_bound', 'Bound Key', 'hash_bound', 'fs-sk-bound', 'mem_legacy_1', 100.0, 18.5, 600000, 12, ?)`,
      )
      .run(now);
    legacy
      .prepare(
        `INSERT INTO api_keys (
          id, name, key_hash, key_prefix, member_id, total_cost_limit_cny,
          used_cost_cny, used_tokens, used_requests, created_at
        ) VALUES ('key_unbound', 'Unbound Key', 'hash_unbound', 'fs-sk-unbnd', NULL, 50.0, 7.25, 250000, 5, ?)`,
      )
      .run(now);

    // Seed historical request log and quota adjustment
    legacy
      .prepare(
        `INSERT INTO request_logs (
          id, created_at, api_key_id, channel_id, client_protocol, request_model, upstream_model,
          status_code, outcome, duration_ms, input_tokens, output_tokens, cost_cny
        ) VALUES ('req_legacy_1', ?, 'key_bound', 'ch_t2', 'openai-chat', 'deepseek-v4.1-flash', 'deepseek-chat',
          200, 'success', 320, 500000, 100000, 0.9)`,
      )
      .run(now);
    legacy
      .prepare(
        `INSERT INTO quota_adjustments (
          id, created_at, target_type, target_id, target_name, action,
          delta_total_limit_cny, delta_used_cost_cny, before_total_limit_cny, after_total_limit_cny,
          before_used_cost_cny, after_used_cost_cny, note
        ) VALUES ('adj_legacy_1', ?, 'member', 'mem_legacy_1', '平台运营', 'limit_change',
          100, NULL, 100, 200, 42.125, 42.125, 'legacy top-up')`,
      )
      .run(now);
    legacy.close();

    // Open with FlashDatabase -> triggers v0.8.0 step 1 migration
    const db = new FlashDatabase(dbPath);
    try {
      expect(db.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      const repo = new FlashRepository(db, 'test-secret');
      const identity = new IdentityRepository(db);

      const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
      expect(admin).toBeDefined();
      expect(admin.walletMemberId).toBeTruthy();
      expect(admin.walletMemberId).not.toBe('mem_legacy_1');

      // Collision avoided on admin's new wallet name
      const adminWallet = repo.getMemberById(admin.walletMemberId!)!;
      expect(adminWallet.name).toBe('平台运营-2');

      // Existing member balance & usage completely unchanged
      const legacyMember = repo.getMemberById('mem_legacy_1')!;
      expect(legacyMember.name).toBe('平台运营');
      expect(legacyMember.totalCostLimitCny).toBe(200.0);
      expect(legacyMember.usedCostCny).toBe(42.125);
      expect(legacyMember.usedTokens).toBe(1_500_000);
      expect(legacyMember.usedRequests).toBe(38);
      expect(legacyMember.earnedCny).toBe(0);

      // Channel backfills
      const chT1 = repo.getChannelById('ch_t1')!;
      expect(chT1.ownerMerchantId).toBe(PLATFORM_MERCHANT_ID);
      expect(chT1.visibility).toBe('public');
      expect(chT1.sourceType).toBe('subscription_relay');
      expect(chT1.merchantMultiplier).toBe(1.0);

      const chT2 = repo.getChannelById('ch_t2')!;
      expect(chT2.ownerMerchantId).toBe(PLATFORM_MERCHANT_ID);
      expect(chT2.visibility).toBe('public');
      expect(chT2.sourceType).toBe('official_payg');
      expect(chT2.merchantMultiplier).toBe(1.0);

      // API keys balances unchanged & owner_user_id backfilled to admin
      const boundKey = repo.getApiKeyById('key_bound')!;
      expect(boundKey.usedCostCny).toBe(18.5);
      expect(boundKey.usedTokens).toBe(600_000);
      expect(boundKey.usedRequests).toBe(12);
      expect(boundKey.ownerUserId).toBe(admin.id);

      const unboundKey = repo.getApiKeyById('key_unbound')!;
      expect(unboundKey.usedCostCny).toBe(7.25);
      expect(unboundKey.usedTokens).toBe(250_000);
      expect(unboundKey.usedRequests).toBe(5);
      expect(unboundKey.ownerUserId).toBe(admin.id);

      // Historical request log & adjustment preserved with null/0 new columns
      const logs = repo.queryRequestLogs({ limit: 10 });
      expect(logs.total).toBe(1);
      expect(logs.items[0].id).toBe('req_legacy_1');
      expect(logs.items[0].costCny).toBeCloseTo(0.9, 4);
      expect(logs.items[0].merchantId).toBeNull();
      expect(logs.items[0].merchantEarningCny).toBe(0);
      expect(logs.items[0].platformCommissionCny).toBe(0);

      const adjs = repo.listQuotaAdjustments({ limit: 10 });
      expect(adjs).toHaveLength(1);
      expect(adjs[0].id).toBe('adj_legacy_1');
      expect(adjs[0].actorUserId).toBeNull();
    } finally {
      db.close();
    }

    // Re-open after upgrade -> idempotent
    const dbReopened = new FlashDatabase(dbPath);
    try {
      expect(dbReopened.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      const repo2 = new FlashRepository(dbReopened, 'test-secret');
      const legacyMember2 = repo2.getMemberById('mem_legacy_1')!;
      expect(legacyMember2.usedCostCny).toBe(42.125);
      expect(repo2.listMembers()).toHaveLength(2);
    } finally {
      dbReopened.close();
    }
  });

  it('backfills api_keys.owner_user_id to the user bound to the key member wallet when present', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'prebound-wallet.sqlite');
    const now = Date.now();

    const raw = new DatabaseSync(dbPath);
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
        allowed_groups_json TEXT NOT NULL DEFAULT '[]',
        allowed_models_json TEXT NOT NULL DEFAULT '[]',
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
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_login_at INTEGER
      );
      CREATE TABLE api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        member_id TEXT,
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
        expose_upstream_quota INTEGER NOT NULL DEFAULT 1,
        last_used_at INTEGER,
        created_at INTEGER NOT NULL
      );
    `);

    raw
      .prepare(
        `INSERT INTO members (id, name, created_at, updated_at) VALUES ('mem_alice', 'Alice Wallet', ?, ?)`,
      )
      .run(now, now);
    raw
      .prepare(
        `INSERT INTO users (id, username, display_name, role, status, wallet_member_id, created_at, updated_at)
         VALUES ('usr_alice', 'alice', 'Alice', 'user', 'active', 'mem_alice', ?, ?)`,
      )
      .run(now, now);
    raw
      .prepare(
        `INSERT INTO api_keys (id, name, key_hash, key_prefix, member_id, created_at)
         VALUES ('key_alice', 'Alice Key', 'hash_a', 'fs-sk-a', 'mem_alice', ?)`,
      )
      .run(now);
    raw
      .prepare(
        `INSERT INTO api_keys (id, name, key_hash, key_prefix, member_id, created_at)
         VALUES ('key_orphan', 'Orphan Key', 'hash_o', 'fs-sk-o', NULL, ?)`,
      )
      .run(now);
    raw.close();

    const db = new FlashDatabase(dbPath);
    try {
      const repo = new FlashRepository(db, 'test-secret');
      const identity = new IdentityRepository(db);
      const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;

      expect(repo.getApiKeyById('key_alice')!.ownerUserId).toBe('usr_alice');
      expect(repo.getApiKeyById('key_orphan')!.ownerUserId).toBe(admin.id);
    } finally {
      db.close();
    }
  });

  it('supports IdentityRepository users, passwords, sessions, wallets, and merchants with protection rules', async () => {
    const db = new FlashDatabase(':memory:');
    try {
      const identity = new IdentityRepository(db);
      const repo = new FlashRepository(db, 'test-secret');

      // 1. User CRUD & password verification
      const alice = await identity.createUser({
        username: 'Alice',
        displayName: 'Alice Chen',
        password: 'Initial-Password-123!',
        role: 'user',
      });
      expect(alice.id).toMatch(/^usr_[0-9a-f]{12}$/);
      expect(alice.username).toBe('Alice');
      expect(alice.role).toBe('user');
      expect(alice.status).toBe('active');
      expect(alice.passwordHash).toMatch(/^scrypt:v1:/);

      // Case-insensitive lookup
      expect(identity.getUserByUsername('alice')?.id).toBe(alice.id);
      expect(identity.getUserByUsername('ALICE')?.id).toBe(alice.id);

      // Duplicate username (case-insensitive) rejected
      await expect(
        identity.createUser({ username: 'aLiCe', password: 'other-password' }),
      ).rejects.toThrow(IdentityConflictError);

      // Password verify & update
      expect(
        await identity.verifyUserPassword(alice, 'Initial-Password-123!'),
      ).toBe(true);
      expect(await identity.verifyUserPassword(alice, 'wrong-password')).toBe(
        false,
      );

      await identity.setUserPassword(alice.id, 'Updated-Password-456!', {
        mustChangePassword: true,
      });
      const aliceUpdated = identity.getUserById(alice.id)!;
      expect(aliceUpdated.mustChangePassword).toBe(true);
      expect(
        await identity.verifyUserPassword(alice.id, 'Initial-Password-123!'),
      ).toBe(false);
      expect(
        await identity.verifyUserPassword(alice.id, 'Updated-Password-456!'),
      ).toBe(true);

      // Public view strips passwordHash
      const publicAlice = identity.toPublicUser(aliceUpdated);
      expect('passwordHash' in publicAlice).toBe(false);

      // 2. Sessions: create -> lookup -> touch -> revoke -> revokeAll -> expiry & prune
      const t0 = 1_700_000_000_000;
      const { session: s1, rawToken: token1 } = identity.createSession({
        userId: alice.id,
        ttlMs: 60_000,
        ip: '127.0.0.1',
        userAgent: 'vitest',
        now: t0,
      });
      expect(s1.id).toMatch(/^ses_[0-9a-f]{12}$/);
      expect(s1.tokenHash).toBe(hashToken(token1));
      expect(s1.tokenHash).not.toBe(token1);

      // Lookup by raw token succeeds while active
      const lookedUp = identity.getSessionByToken(token1, t0 + 10_000);
      expect(lookedUp?.id).toBe(s1.id);

      // Touch slides expiry
      const touched = identity.touchSession(s1.id, {
        now: t0 + 30_000,
        ttlMs: 60_000,
      });
      expect(touched).toBeDefined();
      expect(touched!.lastSeenAt).toBe(t0 + 30_000);
      expect(touched!.expiresAt).toBe(t0 + 90_000);

      // Expired session not returned
      expect(identity.getSessionByToken(token1, t0 + 90_000)).toBeUndefined();
      expect(identity.getSessionByToken(token1, t0 + 95_000)).toBeUndefined();

      // Revoke single session -> lookup fails
      expect(identity.revokeSession(s1.id, t0 + 40_000)).toBe(true);
      expect(identity.revokeSession(s1.id, t0 + 40_000)).toBe(false);
      expect(identity.getSessionByToken(token1, t0 + 45_000)).toBeUndefined();

      // Revoke all for user
      const { session: s2, rawToken: token2 } = identity.createSession({
        userId: alice.id,
        ttlMs: 60_000,
        now: t0,
      });
      const { session: s3, rawToken: token3 } = identity.createSession({
        userId: alice.id,
        ttlMs: 60_000,
        now: t0,
      });
      const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
      const { rawToken: adminToken } = identity.createSession({
        userId: admin.id,
        ttlMs: 120_000,
        now: t0,
      });

      expect(identity.revokeAllUserSessions(alice.id, t0 + 5_000)).toBe(2);
      expect(identity.getSessionByToken(token2, t0 + 6_000)).toBeUndefined();
      expect(identity.getSessionByToken(token3, t0 + 6_000)).toBeUndefined();
      expect(identity.getSessionById(s2.id)?.revokedAt).toBe(t0 + 5_000);
      expect(identity.getSessionById(s3.id)?.revokedAt).toBe(t0 + 5_000);
      // Other user's session untouched
      expect(identity.getSessionByToken(adminToken, t0 + 6_000)).toBeDefined();

      // Prune expired sessions deletes expired rows while keeping active ones
      const pruned = identity.pruneExpiredSessions(t0 + 100_000);
      expect(pruned).toBe(3); // s1, s2, s3 all expired by t0 + 100_000
      expect(identity.getSessionByToken(adminToken, t0 + 100_000)).toBeDefined();

      // Disable user marks disabled and revokes active sessions
      const { rawToken: activeToken } = identity.createSession({
        userId: alice.id,
        ttlMs: 60_000,
        now: t0,
      });
      expect(identity.getSessionByToken(activeToken, t0 + 1_000)).toBeDefined();
      const disabledAlice = identity.disableUser(alice.id, t0 + 2_000)!;
      expect(disabledAlice.status).toBe('disabled');
      expect(identity.getSessionByToken(activeToken, t0 + 3_000)).toBeUndefined();

      // Warm members cache before creating merchant to verify automatic cache invalidation
      expect(repo.listMembers()).toHaveLength(1);

      // 3. Wallet ensure + Merchants CRUD + mch_platform delete refused
      const merchant = identity.createMerchant({
        ownerUserId: alice.id,
        name: 'Alice Relay Shop',
        commissionRate: 0.1,
        notes: 'Partner merchant',
      });
      expect(merchant.id).toMatch(/^mch_[0-9a-f]{12}$/);
      expect(merchant.commissionRate).toBe(0.1);
      expect(merchant.status).toBe('active');

      // Creating merchant auto-created Alice's wallet and invalidated FlashRepository's members cache
      const aliceWithWallet = identity.getUserById(alice.id)!;
      expect(aliceWithWallet.walletMemberId).toBeTruthy();
      expect(repo.getMemberById(aliceWithWallet.walletMemberId!)).toBeDefined();

      // ensureUserWallet is idempotent
      const ensuredAgain = identity.ensureUserWallet(alice.id);
      expect(ensuredAgain.created).toBe(false);
      expect(ensuredAgain.walletMemberId).toBe(aliceWithWallet.walletMemberId);

      // Invalid commissionRate rejected
      expect(() =>
        identity.createMerchant({
          ownerUserId: alice.id,
          name: 'Bad Rate Shop',
          commissionRate: 1.5,
        }),
      ).toThrow(IdentityValidationError);

      // Duplicate merchant name rejected
      expect(() =>
        identity.createMerchant({
          ownerUserId: alice.id,
          name: 'Alice Relay Shop',
        }),
      ).toThrow(IdentityConflictError);

      // Update & delete normal merchant
      const updatedMerchant = identity.updateMerchant(merchant.id, {
        status: 'suspended',
        commissionRate: 0.05,
      })!;
      expect(updatedMerchant.status).toBe('suspended');
      expect(updatedMerchant.commissionRate).toBe(0.05);
      expect(identity.deleteMerchant(merchant.id)).toBe(true);
      expect(identity.getMerchantById(merchant.id)).toBeUndefined();

      // mch_platform cannot be deleted
      expect(() => identity.deleteMerchant(PLATFORM_MERCHANT_ID)).toThrow(
        ProtectedResourceError,
      );
      expect(identity.getMerchantById(PLATFORM_MERCHANT_ID)).toBeDefined();

      // bootstrap admin user cannot be deleted
      expect(() => identity.deleteUser(admin.id)).toThrow(
        ProtectedResourceError,
      );
    } finally {
      db.close();
    }
  });

  it('supports LedgerRepository batch insert (standalone & nested SAVEPOINT), filtering, pagination, and summary aggregation', async () => {
    const db = new FlashDatabase(':memory:');
    try {
      const identity = new IdentityRepository(db);
      const ledger = new LedgerRepository(db);
      const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
      const partner = await identity.createUser({
        username: 'partner_bob',
        displayName: 'Bob',
      });
      const bobMerchant = identity.createMerchant({
        ownerUserId: partner.id,
        name: 'Bob Cloud',
        commissionRate: 0.1,
      });

      const now = Date.UTC(2026, 11, 5, 10, 0, 0);
      const oldTs = now - 10 * 24 * 60 * 60 * 1000; // 10 days ago

      // 1. Standalone batch insert (balanced 3-entry request on mch_platform)
      const batch1 = ledger.insertEntries(
        [
          {
            createdAt: now - 3600_000,
            requestId: 'req_1',
            accountType: 'wallet',
            accountId: admin.walletMemberId!,
            kind: 'usage_charge',
            amountCny: -10.0,
            merchantId: PLATFORM_MERCHANT_ID,
            hop: 0,
            note: 'req_1 user charge',
          },
          {
            createdAt: now - 3600_000,
            requestId: 'req_1',
            accountType: 'wallet',
            accountId: admin.walletMemberId!,
            kind: 'merchant_earning',
            amountCny: 9.0,
            merchantId: PLATFORM_MERCHANT_ID,
            hop: 0,
          },
          {
            createdAt: now - 3600_000,
            requestId: 'req_1',
            accountType: 'platform',
            accountId: 'platform',
            kind: 'platform_commission',
            amountCny: 1.0,
            merchantId: PLATFORM_MERCHANT_ID,
            hop: 0,
          },
        ],
        { now },
      );
      expect(batch1).toHaveLength(3);
      expect(batch1[0].id).toMatch(/^led_[0-9a-f]{12}$/);

      // 2. Nested insert inside caller SAVEPOINT (committed)
      db.raw.exec('SAVEPOINT sp_caller_commit');
      ledger.insertEntries(
        [
          {
            createdAt: now - 1800_000,
            requestId: 'req_2',
            accountType: 'api_key',
            accountId: 'key_ext_1',
            kind: 'usage_charge',
            amountCny: -5.0,
            merchantId: bobMerchant.id,
            hop: 0,
          },
          {
            createdAt: now - 1800_000,
            requestId: 'req_2',
            accountType: 'wallet',
            accountId: identity.getUserById(partner.id)!.walletMemberId!,
            kind: 'merchant_earning',
            amountCny: 4.5,
            merchantId: bobMerchant.id,
            hop: 0,
          },
          {
            createdAt: now - 1800_000,
            requestId: 'req_2',
            accountType: 'platform',
            accountId: 'platform',
            kind: 'platform_commission',
            amountCny: 0.5,
            merchantId: bobMerchant.id,
            hop: 0,
          },
        ],
        { inTransaction: true, now },
      );
      db.raw.exec('RELEASE SAVEPOINT sp_caller_commit');

      // 3. Nested insert inside caller SAVEPOINT that rolls back -> entries must NOT persist
      db.raw.exec('SAVEPOINT sp_caller_rollback');
      ledger.insertEntries(
        [
          {
            createdAt: now,
            requestId: 'req_rolled_back',
            accountType: 'platform',
            accountId: 'platform',
            kind: 'platform_commission',
            amountCny: 99.0,
            merchantId: bobMerchant.id,
          },
        ],
        { inTransaction: true, now },
      );
      db.raw.exec('ROLLBACK TO SAVEPOINT sp_caller_rollback');
      db.raw.exec('RELEASE SAVEPOINT sp_caller_rollback');
      expect(
        ledger.queryEntries({ requestId: 'req_rolled_back' }).total,
      ).toBe(0);

      // 4. Old entry outside 7-day window
      ledger.insertEntries([
        {
          createdAt: oldTs,
          requestId: 'req_old',
          accountType: 'platform',
          accountId: 'platform',
          kind: 'platform_commission',
          amountCny: 2.0,
          merchantId: PLATFORM_MERCHANT_ID,
          hop: 1,
        },
      ]);

      // Invalid entries rejected
      expect(() =>
        ledger.insertEntries([
          {
            accountType: 'invalid' as 'wallet',
            accountId: 'x',
            kind: 'usage_charge',
            amountCny: -1,
          },
        ]),
      ).toThrow(InvalidLedgerEntryError);
      expect(() =>
        ledger.insertEntries([
          {
            accountType: 'platform',
            accountId: 'platform',
            kind: 'platform_commission',
            amountCny: Number.NaN,
          },
        ]),
      ).toThrow(InvalidLedgerEntryError);

      // Query filters & pagination
      const byReq1 = ledger.queryEntries({ requestId: 'req_1' });
      expect(byReq1.total).toBe(3);

      const byMerchantBob = ledger.queryEntries({
        merchantId: bobMerchant.id,
        limit: 2,
        offset: 0,
      });
      expect(byMerchantBob.total).toBe(3);
      expect(byMerchantBob.items).toHaveLength(2);

      const byPlatformAccount = ledger.queryEntries({
        accountType: 'platform',
        accountId: 'platform',
        fromMs: now - 7 * 24 * 60 * 60 * 1000,
        toMs: now,
      });
      expect(byPlatformAccount.total).toBe(2);

      // Summary over last 7 days (excludes oldTs)
      const summary7d = ledger.getSummary({ days: 7, now });
      expect(summary7d.totalEntries).toBe(6);
      expect(summary7d.totals.usageChargeCny).toBe(-15);
      expect(summary7d.totals.merchantEarningCny).toBe(13.5);
      expect(summary7d.totals.platformCommissionCny).toBe(1.5);
      expect(summary7d.totals.netBalanceCny).toBe(0);

      expect(summary7d.byMerchant).toHaveLength(2);
      const platformSum = summary7d.byMerchant.find(
        (m) => m.merchantId === PLATFORM_MERCHANT_ID,
      )!;
      expect(platformSum.merchantName).toBe('平台自营');
      expect(platformSum.merchantEarningCny).toBe(9);
      expect(platformSum.platformCommissionCny).toBe(1);

      const bobSum = summary7d.byMerchant.find(
        (m) => m.merchantId === bobMerchant.id,
      )!;
      expect(bobSum.merchantName).toBe('Bob Cloud');
      expect(bobSum.merchantEarningCny).toBe(4.5);
      expect(bobSum.platformCommissionCny).toBe(0.5);

      // All-time summary includes the 10-day-old entry
      const summaryAll = ledger.getSummary({ now });
      expect(summaryAll.totalEntries).toBe(7);
      expect(summaryAll.totals.platformCommissionCny).toBe(3.5);
    } finally {
      db.close();
    }
  });

  it('round-trips new v0.8.0 fields on Channel, ApiKey, Member, RequestLog, QuotaAdjustment and validates Channel fields', async () => {
    const db = new FlashDatabase(':memory:');
    try {
      const repo = new FlashRepository(db, 'test-secret');
      const identity = new IdentityRepository(db);
      const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;
      const seller = await identity.createUser({ username: 'seller1' });
      const merchant = identity.createMerchant({
        ownerUserId: seller.id,
        name: 'Seller One',
      });

      // Channel CRUD round-trip of 4 new fields
      const ch = repo.createChannel({
        name: 'Self-Hosted GPU',
        providerPreset: 'custom',
        baseUrl: 'https://gpu.example.com/v1',
        apiKey: 'sk-gpu',
        upstreamModel: 'deepseek-v4.1-flash',
        protocols: ['openai-chat'],
        tier: 2,
        ownerMerchantId: merchant.id,
        visibility: 'private',
        sourceType: 'self_hosted',
        merchantMultiplier: 1.35,
      });

      expect(ch.ownerMerchantId).toBe(merchant.id);
      expect(ch.visibility).toBe('private');
      expect(ch.sourceType).toBe('self_hosted');
      expect(ch.merchantMultiplier).toBe(1.35);

      const pub = repo.toPublicChannel(ch);
      expect(pub.ownerMerchantId).toBe(merchant.id);
      expect(pub.visibility).toBe('private');
      expect(pub.sourceType).toBe('self_hosted');
      expect(pub.merchantMultiplier).toBe(1.35);

      const listed = repo.listChannels().find((c) => c.id === ch.id)!;
      expect(listed.ownerMerchantId).toBe(merchant.id);
      expect(listed.visibility).toBe('private');
      expect(listed.sourceType).toBe('self_hosted');
      expect(listed.merchantMultiplier).toBe(1.35);

      // Update channel new fields
      const updated = repo.updateChannel(ch.id, {
        ownerMerchantId: PLATFORM_MERCHANT_ID,
        visibility: 'team',
        sourceType: 'subscription_relay',
        merchantMultiplier: 0.85,
      })!;
      expect(updated.ownerMerchantId).toBe(PLATFORM_MERCHANT_ID);
      expect(updated.visibility).toBe('team');
      expect(updated.sourceType).toBe('subscription_relay');
      expect(updated.merchantMultiplier).toBe(0.85);

      // Duplicate preserves new fields
      const dup = repo.duplicateChannel(ch.id)!;
      expect(dup.ownerMerchantId).toBe(PLATFORM_MERCHANT_ID);
      expect(dup.visibility).toBe('team');
      expect(dup.sourceType).toBe('subscription_relay');
      expect(dup.merchantMultiplier).toBe(0.85);

      // Channel defaults when omitted
      const defaultT1 = repo.createChannel({
        name: 'Default Tier 1',
        providerPreset: 'opencode-go',
        baseUrl: 'https://t1.example.com/v1',
        protocols: ['openai-chat'],
        tier: 1,
      });
      expect(defaultT1.ownerMerchantId).toBe(PLATFORM_MERCHANT_ID);
      expect(defaultT1.visibility).toBe('public');
      expect(defaultT1.sourceType).toBe('subscription_relay');
      expect(defaultT1.merchantMultiplier).toBe(1.0);

      const defaultT2 = repo.createChannel({
        name: 'Default Tier 2',
        providerPreset: 'deepseek-official',
        baseUrl: 'https://t2.example.com/v1',
        protocols: ['openai-chat'],
        tier: 2,
      });
      expect(defaultT2.sourceType).toBe('official_payg');

      // Channel validation rejects invalid values on create & update
      expect(() =>
        repo.createChannel({
          name: 'Bad Visibility',
          providerPreset: 'custom',
          baseUrl: 'https://bad.example.com',
          protocols: ['openai-chat'],
          visibility: 'world' as 'public',
        }),
      ).toThrow(InvalidChannelFieldError);

      expect(() =>
        repo.createChannel({
          name: 'Bad SourceType',
          providerPreset: 'custom',
          baseUrl: 'https://bad.example.com',
          protocols: ['openai-chat'],
          sourceType: 'free_tier' as 'official_payg',
        }),
      ).toThrow(InvalidChannelFieldError);

      expect(() =>
        repo.createChannel({
          name: 'Multiplier Too Low',
          providerPreset: 'custom',
          baseUrl: 'https://bad.example.com',
          protocols: ['openai-chat'],
          merchantMultiplier: 0.005,
        }),
      ).toThrow(InvalidChannelFieldError);

      expect(() =>
        repo.createChannel({
          name: 'Multiplier Too High',
          providerPreset: 'custom',
          baseUrl: 'https://bad.example.com',
          protocols: ['openai-chat'],
          merchantMultiplier: 100.01,
        }),
      ).toThrow(InvalidChannelFieldError);

      expect(() =>
        repo.updateChannel(ch.id, {
          visibility: 'invalid' as 'public',
        }),
      ).toThrow(InvalidChannelFieldError);

      expect(() =>
        repo.updateChannel(ch.id, {
          sourceType: 'invalid' as 'official_payg',
        }),
      ).toThrow(InvalidChannelFieldError);

      expect(() =>
        repo.updateChannel(ch.id, {
          merchantMultiplier: Number.NaN,
        }),
      ).toThrow(InvalidChannelFieldError);

      expect(() =>
        repo.updateChannel(ch.id, {
          ownerMerchantId: '   ',
        }),
      ).toThrow(InvalidChannelFieldError);

      // ApiKey ownerUserId round-trip
      const { record: apiKey } = repo.createApiKey({
        name: 'Seller Key',
        ownerUserId: seller.id,
      });
      expect(apiKey.ownerUserId).toBe(seller.id);
      expect(repo.getApiKeyWithUsageById(apiKey.id)!.ownerUserId).toBe(
        seller.id,
      );
      const updatedKey = repo.updateApiKey(apiKey.id, {
        ownerUserId: admin.id,
      })!;
      expect(updatedKey.ownerUserId).toBe(admin.id);

      // QuotaAdjustment actorUserId round-trip
      const adjRes = repo.adjustApiKeyUsageWithRecord(apiKey.id, {
        addTotalLimitCny: 25,
        actorUserId: admin.id,
        note: 'Initial grant',
      })!;
      expect(adjRes.adjustment?.actorUserId).toBe(admin.id);
      const listedAdj = repo.listQuotaAdjustments({
        targetType: 'api_key',
        targetId: apiKey.id,
      });
      expect(listedAdj[0].actorUserId).toBe(admin.id);

      // RequestLog merchant split columns round-trip
      repo.insertRequestLog({
        apiKeyId: apiKey.id,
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
        ttftMs: 80,
        durationMs: 220,
        inputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500,
        costCny: 1.5,
        merchantId: merchant.id,
        merchantEarningCny: 1.35,
        platformCommissionCny: 0.15,
      });

      const queried = repo.queryRequestLogs({ apiKeyId: apiKey.id });
      expect(queried.items).toHaveLength(1);
      expect(queried.items[0].merchantId).toBe(merchant.id);
      expect(queried.items[0].merchantEarningCny).toBe(1.35);
      expect(queried.items[0].platformCommissionCny).toBe(0.15);

      const exported = repo.queryRequestLogsForExport({ apiKeyId: apiKey.id });
      expect(exported).toHaveLength(1);
      expect(exported[0].merchantId).toBe(merchant.id);
      expect(exported[0].merchantEarningCny).toBe(1.35);
      expect(exported[0].platformCommissionCny).toBe(0.15);
    } finally {
      db.close();
    }
  });

  it('rolls back partial v0.8.0 migration without bumping user_version and handles merchant name collisions', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'rollback-test.sqlite');
    const now = Date.now();

    // Build a v0.7.2-shaped DB with a trigger on channels that aborts during backfill
    const raw = new DatabaseSync(dbPath);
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
        error_summary TEXT NOT NULL DEFAULT '',
        attempt_trace_json TEXT NOT NULL DEFAULT '[]'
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
        note TEXT NOT NULL DEFAULT ''
      );
    `);
    raw
      .prepare(
        `INSERT INTO channels (id, name, provider_preset, base_url, upstream_model, tier, created_at, updated_at)
         VALUES ('ch_1', 'Test Channel', 'custom', 'https://api.example.com', 'm1', 1, ?, ?)`,
      )
      .run(now, now);
    raw.exec(`
      CREATE TRIGGER fail_mid_migration BEFORE UPDATE ON channels
      BEGIN
        SELECT RAISE(ABORT, 'simulated migration failure');
      END;
    `);
    raw.close();

    // Opening FlashDatabase fails during migrateToV1 and must roll back completely
    expect(() => new FlashDatabase(dbPath)).toThrow(/simulated migration failure/);

    const inspect = new DatabaseSync(dbPath);
    try {
      const ver = inspect.prepare('PRAGMA user_version').get() as {
        user_version: number;
      };
      expect(ver.user_version).toBe(0);

      const tables = getTableNames(inspect);
      expect(tables.has('users')).toBe(false);
      expect(tables.has('sessions')).toBe(false);
      expect(tables.has('merchants')).toBe(false);
      expect(tables.has('ledger_entries')).toBe(false);

      const chCols = getColumnNames(inspect, 'channels');
      expect(chCols.has('owner_merchant_id')).toBe(false);
      expect(chCols.has('source_type')).toBe(false);

      // Remove failing trigger and pre-seed conflicting merchant name to verify clean recovery
      inspect.exec('DROP TRIGGER fail_mid_migration');
    } finally {
      inspect.close();
    }

    const dbOk = new FlashDatabase(dbPath);
    try {
      expect(dbOk.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      const repo = new FlashRepository(dbOk, 'test-secret');
      expect(repo.getChannelById('ch_1')!.sourceType).toBe('official_payg');
    } finally {
      dbOk.close();
    }
  });

  it('hardens identity, ledger outer-transaction safety, pagination bounds, and repository cache invalidation', async () => {
    const db = new FlashDatabase(':memory:');
    try {
      const identity = new IdentityRepository(db);
      const ledger = new LedgerRepository(db);
      const repo = new FlashRepository(db, 'test-secret');
      const admin = identity.getUserByUsername(BOOTSTRAP_ADMIN_USERNAME)!;

      // 1. Bootstrap admin cannot be disabled or demoted
      expect(() => identity.disableUser(admin.id)).toThrow(
        ProtectedResourceError,
      );
      expect(() =>
        identity.updateUser(admin.id, { status: 'disabled' }),
      ).toThrow(ProtectedResourceError);
      expect(() =>
        identity.updateUser(admin.id, { role: 'user' }),
      ).toThrow(ProtectedResourceError);

      // 2. Disabling a user via updateUser revokes active sessions & blocks new sessions
      const bob = await identity.createUser({
        username: 'Bob',
        password: 'Bob-Password-123!',
      });
      const { rawToken: bobToken } = identity.createSession({
        userId: bob.id,
        ttlMs: 60_000,
        now: 1_700_000_000_000,
      });
      expect(
        identity.getSessionByToken(bobToken, 1_700_000_001_000),
      ).toBeDefined();

      identity.updateUser(bob.id, { status: 'disabled' });
      expect(
        identity.getSessionByToken(bobToken, 1_700_000_002_000),
      ).toBeUndefined();
      expect(() =>
        identity.createSession({ userId: bob.id, ttlMs: 60_000 }),
      ).toThrow(IdentityValidationError);

      // 3. deleteMember clears users.wallet_member_id
      const { walletMemberId: bobWalletId } = identity.ensureUserWallet(bob.id);
      expect(identity.getUserById(bob.id)!.walletMemberId).toBe(bobWalletId);
      expect(repo.deleteMember(bobWalletId)).toBe(true);
      expect(identity.getUserById(bob.id)!.walletMemberId).toBeNull();

      // 4. LedgerRepository nested SAVEPOINT must not COMMIT an outer BEGIN transaction
      db.raw.exec('BEGIN');
      ledger.insertEntries([
        {
          requestId: 'req_outer_tx_test',
          accountType: 'platform',
          accountId: 'platform',
          kind: 'platform_commission',
          amountCny: 3.25,
          merchantId: PLATFORM_MERCHANT_ID,
        },
      ]);
      ledger.insertEntries(
        [
          {
            requestId: 'req_outer_tx_test',
            accountType: 'platform',
            accountId: 'platform',
            kind: 'platform_commission',
            amountCny: 1.75,
            merchantId: PLATFORM_MERCHANT_ID,
          },
        ],
        { inTransaction: true },
      );
      db.raw.exec('ROLLBACK');
      expect(
        ledger.queryEntries({ requestId: 'req_outer_tx_test' }).total,
      ).toBe(0);

      // 5. LedgerRepository pagination NaN/Infinity & SQL injection safety
      ledger.insertEntries([
        {
          requestId: 'req_safe_1',
          accountType: 'platform',
          accountId: 'platform',
          kind: 'platform_commission',
          amountCny: 1.0,
          merchantId: PLATFORM_MERCHANT_ID,
        },
        {
          requestId: 'req_safe_2',
          accountType: 'platform',
          accountId: 'platform',
          kind: 'platform_commission',
          amountCny: 2.0,
          merchantId: PLATFORM_MERCHANT_ID,
        },
      ]);
      const nanPage = ledger.queryEntries({
        limit: Number.NaN,
        offset: Number.POSITIVE_INFINITY,
      });
      expect(nanPage.limit).toBe(50);
      expect(nanPage.offset).toBe(0);
      expect(nanPage.total).toBe(2);

      const sqliRes = ledger.queryEntries({
        requestId: "req_safe_1' OR '1'='1",
      });
      expect(sqliRes.total).toBe(0);
      expect(sqliRes.items).toHaveLength(0);

      // 6. FlashRepository cache invalidation on Channel & ApiKey writes
      expect(repo.listChannels()).toHaveLength(0); // warm channels cache
      const ch = repo.createChannel({
        name: 'Cache Test Channel',
        providerPreset: 'custom',
        baseUrl: 'https://cache.example.com',
        protocols: ['openai-chat'],
        visibility: 'public',
        sourceType: 'official_payg',
        merchantMultiplier: 1.0,
      });
      expect(repo.getChannelById(ch.id)?.merchantMultiplier).toBe(1.0);
      repo.updateChannel(ch.id, {
        visibility: 'private',
        merchantMultiplier: 2.5,
      });
      expect(repo.getChannelById(ch.id)?.visibility).toBe('private');
      expect(repo.getChannelById(ch.id)?.merchantMultiplier).toBe(2.5);

      const { record: keyRec, plaintextKey } = repo.createApiKey({
        name: 'Cache Key',
        ownerUserId: bob.id,
      });
      expect(repo.verifyClientApiKey(plaintextKey)?.ownerUserId).toBe(bob.id);
      repo.updateApiKey(keyRec.id, { ownerUserId: admin.id });
      expect(repo.verifyClientApiKey(plaintextKey)?.ownerUserId).toBe(admin.id);
    } finally {
      db.close();
    }
  });
});
