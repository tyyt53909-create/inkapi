import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { FlashDatabase, LATEST_SCHEMA_VERSION } from '../server/db/sqlite.js';
import { LATEST_LEGACY_SCHEMA_VERSION } from '../server/db/sqlite/migrations.js';

const tempDirs: string[] = [];
const openDbs: FlashDatabase[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkdb(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `flash-phase0-mig-${name}-`));
  tempDirs.push(dir);
  return path.join(dir, `${name}.sqlite`);
}

function getCols(raw: DatabaseSync, table: string): Set<string> {
  const rows = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function hasTable(raw: DatabaseSync, table: string): boolean {
  return Boolean(
    raw
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table),
  );
}

function hasIndex(raw: DatabaseSync, index: string): boolean {
  return Boolean(
    raw
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(index),
  );
}

describe('Phase 0 Milestone 1: idempotent schema_migrations table & cross-branch upgrades', () => {
  it('1. cold start populates schema_migrations with all 32 IDs and stays 100% idempotent on reopen', () => {
    const dbPath = mkdb('cold-start');
    const db1 = new FlashDatabase(dbPath);
    const firstList = db1.listAppliedMigrations();
    expect(LATEST_SCHEMA_VERSION).toBe(LATEST_LEGACY_SCHEMA_VERSION);
    expect(db1.getSchemaVersion()).toBe(LATEST_LEGACY_SCHEMA_VERSION);
    expect(firstList.map((m) => m.id)).toEqual([
      '0001_v080_foundation',
      '0002_v090_user_workspace',
      '0003_v011_verification_and_reputation',
      '0004_v010_resource_center_and_shield',
      '0005_v012_merchant_portal',
      '0006_v0121_governance_remediation',
      '0007_v014_keypool_and_ip_allowlist',
      '0008_v015_model_aliases_and_user_alerts',
      '0009_v016_hourly_stats_and_custom_probes',
      '0010_email_verification',
      '0011_v018_security_and_budget',
      '0012_m2a_rate_limits',
      '0013_p2a_payments_and_high_entropy_codes',
      '0014_p2a_subscription_plans_and_buckets',
      '0015_p2a_oauth_and_referral_rewards',
      '0016_p2a_coding_agent_params',
      '0017_p2a_audit_r1_oauth_nonce_and_indexes',
      '0018_p2b_organizations_and_byok',
      '0019_p2b_audit_r1_hourly_stats_byok_trigger',
      '0020_p2c_payments_three_bucket_withdrawals',
      '0021_p2d_self_hosted_slots_tier_gate_and_scoped_promo',
      '0022_v019_m2_unified_credits_plans_permissions',
      '0023_v019_m3_channel_cost_shadow',
      '0024_v019_m4_settlement_failover',
      '0025_v019_m5_quota_estimator',
      '0026_v019_m6_calibration',
      '0027_magpie_subscription_plugins',
      '0027_media_m2_tasks_assets',
      '0027_support_chat',
      '0028_catalog_plans_packs_and_org_roles',
      '0028_media_m3_holds_settlement',
      '0029_media_m4_channel_retiring_keys',
    ]);
    expect(hasTable(db1.raw, 'topup_packs')).toBe(true);
    expect(hasTable(db1.raw, 'org_custom_roles')).toBe(true);
    expect(hasTable(db1.raw, 'magpie_plugins')).toBe(true);
    expect(hasTable(db1.raw, 'magpie_plugin_accounts')).toBe(true);
    expect(hasIndex(db1.raw, 'idx_magpie_plugin_accounts_channel')).toBe(true);
    expect(hasIndex(db1.raw, 'idx_magpie_plugin_accounts_provider')).toBe(true);
    expect(getCols(db1.raw, 'magpie_plugins')).toEqual(
      new Set([
        'id',
        'package_name',
        'display_name',
        'providers_json',
        'install_dir',
        'entry_file',
        'version',
        'enabled',
        'options_json',
        'created_at',
        'updated_at',
      ]),
    );
    expect(getCols(db1.raw, 'magpie_plugin_accounts')).toEqual(
      new Set([
        'id',
        'mode',
        'plugin_id',
        'provider_id',
        'account_label',
        'auth_type',
        'auth_enc',
        'extra_json',
        'channel_id',
        'created_at',
        'updated_at',
      ]),
    );
    db1.close();

    // Reopen twice: applied_at timestamps must not change (0 migrations re-run)
    const db2 = new FlashDatabase(dbPath);
    openDbs.push(db2);
    expect(db2.listAppliedMigrations()).toEqual(firstList);
    expect(db2.getSchemaVersion()).toBe(LATEST_LEGACY_SCHEMA_VERSION);
  });

  it('2. upgrades legacy v9 snapshot (without schema_migrations) cleanly to v11 with all tables/columns', () => {
    const dbPath = mkdb('legacy-v9');
    const seed = new FlashDatabase(dbPath);
    seed.close();

    // Simulate a legacy v9 DB: drop schema_migrations + post-v9 tables/columns and rewind user_version = 9
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS schema_migrations;
      DROP TABLE IF EXISTS email_verification_codes;
      DROP TABLE IF EXISTS admin_api_keys;
      DROP TABLE IF EXISTS magpie_plugins;
      DROP TABLE IF EXISTS magpie_plugin_accounts;
      PRAGMA user_version = 9;
    `);
    raw.close();

    const upgraded = new FlashDatabase(dbPath);
    openDbs.push(upgraded);
    expect(upgraded.getSchemaVersion()).toBe(LATEST_LEGACY_SCHEMA_VERSION);
    expect(upgraded.listAppliedMigrations()).toHaveLength(32);
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain(
      '0027_magpie_subscription_plugins',
    );
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain(
      '0028_catalog_plans_packs_and_org_roles',
    );
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain(
      '0027_media_m2_tasks_assets',
    );
    expect(hasTable(upgraded.raw, 'email_verification_codes')).toBe(true);
    expect(hasTable(upgraded.raw, 'admin_api_keys')).toBe(true);
    expect(hasTable(upgraded.raw, 'magpie_plugins')).toBe(true);
    expect(hasTable(upgraded.raw, 'magpie_plugin_accounts')).toBe(true);
    expect(hasIndex(upgraded.raw, 'idx_magpie_plugin_accounts_channel')).toBe(true);
    expect(hasIndex(upgraded.raw, 'idx_magpie_plugin_accounts_provider')).toBe(true);
    expect(getCols(upgraded.raw, 'users').has('email')).toBe(true);
    expect(getCols(upgraded.raw, 'users').has('totp_last_used_counter')).toBe(true);
  });

  it('3. upgrades legacy email-only v10 DB preserving email data and adding v0.18 + 0027 schema', () => {
    const dbPath = mkdb('email-v10');
    const seed = new FlashDatabase(dbPath);
    seed.raw
      .prepare(
        "UPDATE users SET email = 'founder@example.com', email_verified_at = 1700000000000 WHERE username = 'admin'",
      )
      .run();
    seed.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS schema_migrations;
      DROP TABLE IF EXISTS admin_api_keys;
      DROP TABLE IF EXISTS magpie_plugins;
      DROP TABLE IF EXISTS magpie_plugin_accounts;
      PRAGMA user_version = 10;
    `);
    raw.close();

    const upgraded = new FlashDatabase(dbPath);
    openDbs.push(upgraded);
    expect(upgraded.getSchemaVersion()).toBe(LATEST_LEGACY_SCHEMA_VERSION);
    expect(upgraded.listAppliedMigrations()).toHaveLength(32);
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain(
      '0027_magpie_subscription_plugins',
    );
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain(
      '0028_catalog_plans_packs_and_org_roles',
    );
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain(
      '0027_media_m2_tasks_assets',
    );
    expect(hasTable(upgraded.raw, 'admin_api_keys')).toBe(true);
    expect(hasTable(upgraded.raw, 'magpie_plugins')).toBe(true);
    expect(hasTable(upgraded.raw, 'magpie_plugin_accounts')).toBe(true);
    const admin = upgraded.raw
      .prepare("SELECT email, email_verified_at FROM users WHERE username = 'admin'")
      .get() as { email: string; email_verified_at: number };
    expect(admin.email).toBe('founder@example.com');
    expect(Number(admin.email_verified_at)).toBe(1700000000000);
  });

  it('4. upgrades legacy v0.18-only v10/v11 DB (missing email table despite user_version=10) without data loss', () => {
    const dbPath = mkdb('v018-v10-no-email');
    const seed = new FlashDatabase(dbPath);
    seed.raw
      .prepare(
        `INSERT INTO admin_api_keys (id, name, key_hash, key_prefix, scopes_json, created_at, enabled)
         VALUES ('adm_keep', 'kept-key', 'hash_keep_1', 'fs-admin-keep', '["stats:read"]', 1700000000000, 1)`,
      )
      .run();
    seed.close();

    // Simulate a DB created on the v0.18 branch before merge: user_version = 10,
    // admin_api_keys exists, but email_verification_codes & schema_migrations are absent.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS schema_migrations;
      DROP TABLE IF EXISTS email_verification_codes;
      DROP TABLE IF EXISTS magpie_plugins;
      DROP TABLE IF EXISTS magpie_plugin_accounts;
      PRAGMA user_version = 10;
    `);
    raw.close();

    const upgraded = new FlashDatabase(dbPath);
    openDbs.push(upgraded);
    expect(upgraded.getSchemaVersion()).toBe(LATEST_LEGACY_SCHEMA_VERSION);
    expect(upgraded.listAppliedMigrations()).toHaveLength(32);
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain('0010_email_verification');
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain('0011_v018_security_and_budget');
    expect(upgraded.listAppliedMigrations().map((m) => m.id)).toContain('0027_magpie_subscription_plugins');
    expect(hasTable(upgraded.raw, 'email_verification_codes')).toBe(true);
    expect(hasTable(upgraded.raw, 'magpie_plugins')).toBe(true);
    expect(hasTable(upgraded.raw, 'magpie_plugin_accounts')).toBe(true);
    const kept = upgraded.raw
      .prepare("SELECT name FROM admin_api_keys WHERE id = 'adm_keep'")
      .get() as { name: string } | undefined;
    expect(kept?.name).toBe('kept-key');
  });

  it('5. upgrades pre-0027 v16 DB cleanly, repairs missing indexes, and preserves existing rows across reopens', () => {
    const dbPath = mkdb('pre-0027-v16');
    const seed = new FlashDatabase(dbPath);
    seed.raw
      .prepare(
        "UPDATE users SET display_name = 'Legacy Operator' WHERE username = 'admin'",
      )
      .run();
    const before26 = seed
      .listAppliedMigrations()
      .filter((m) => m.id !== '0027_magpie_subscription_plugins');
    seed.close();

    // Simulate a production DB already at v16 (0001..0026 applied) before 0027 was introduced
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DELETE FROM schema_migrations WHERE id = '0027_magpie_subscription_plugins';
      DROP TABLE IF EXISTS magpie_plugins;
      DROP TABLE IF EXISTS magpie_plugin_accounts;
      PRAGMA user_version = 16;
    `);
    raw.close();

    const upgraded = new FlashDatabase(dbPath);
    expect(upgraded.getSchemaVersion()).toBe(LATEST_LEGACY_SCHEMA_VERSION);
    const afterUpgrade = upgraded.listAppliedMigrations();
    expect(afterUpgrade).toHaveLength(32);
    expect(
      afterUpgrade.filter((m) => m.id !== '0027_magpie_subscription_plugins'),
    ).toEqual(before26);
    expect(hasTable(upgraded.raw, 'magpie_plugins')).toBe(true);
    expect(hasTable(upgraded.raw, 'magpie_plugin_accounts')).toBe(true);
    expect(hasIndex(upgraded.raw, 'idx_magpie_plugin_accounts_channel')).toBe(true);
    expect(hasIndex(upgraded.raw, 'idx_magpie_plugin_accounts_provider')).toBe(true);

    const admin = upgraded.raw
      .prepare("SELECT display_name FROM users WHERE username = 'admin'")
      .get() as { display_name: string } | undefined;
    expect(admin?.display_name).toBe('Legacy Operator');

    // Insert real rows, then drop an index & migration ledger entry to prove non-destructive idempotent repair
    const now = Date.now();
    upgraded.raw
      .prepare(
        `INSERT INTO magpie_plugins (id, package_name, display_name, providers_json, install_dir, entry_file, version, enabled, options_json, created_at, updated_at)
         VALUES ('pkg_keep', '@magpie-community/keep', 'Keep Plugin', '["keep"]', '/tmp/keep', '/tmp/keep/index.mjs', '1.0.0', 1, '{}', ?, ?)`,
      )
      .run(now, now);
    upgraded.raw
      .prepare(
        `INSERT INTO magpie_plugin_accounts (id, mode, plugin_id, provider_id, account_label, auth_type, auth_enc, extra_json, channel_id, created_at, updated_at)
         VALUES ('acc_keep', 'native', 'pkg_keep', 'keep', 'Keep Account', 'oauth', 'enc_val', '{}', NULL, ?, ?)`,
      )
      .run(now, now);
    upgraded.close();

    const rawRepair = new DatabaseSync(dbPath);
    rawRepair.exec(`
      DELETE FROM schema_migrations WHERE id = '0027_magpie_subscription_plugins';
      DROP INDEX IF EXISTS idx_magpie_plugin_accounts_provider;
    `);
    rawRepair.close();

    const reopened = new FlashDatabase(dbPath);
    openDbs.push(reopened);
    expect(reopened.listAppliedMigrations()).toHaveLength(32);
    expect(hasIndex(reopened.raw, 'idx_magpie_plugin_accounts_provider')).toBe(true);
    const keptPlugin = reopened.raw
      .prepare("SELECT display_name FROM magpie_plugins WHERE id = 'pkg_keep'")
      .get() as { display_name: string } | undefined;
    const keptAcc = reopened.raw
      .prepare("SELECT account_label FROM magpie_plugin_accounts WHERE id = 'acc_keep'")
      .get() as { account_label: string } | undefined;
    expect(keptPlugin?.display_name).toBe('Keep Plugin');
    expect(keptAcc?.account_label).toBe('Keep Account');
  });
});
