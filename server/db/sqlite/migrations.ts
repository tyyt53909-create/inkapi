import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  HOURLY_STATS_TABLE_SQL,
  backfillHourlyStatsFromRequestLogs,
  installHourlyStatsTrigger,
} from '../../core/hourly-stats.js';
import {
  DEFAULT_MODEL_PRICING,
  computeSampleCost,
  sanitizePricingRules,
} from '../../core/pricing.js';
import {
  BOOTSTRAP_ADMIN_USERNAME,
  PLATFORM_MERCHANT_ID,
} from './settings-types.js';
import {
  P2A_PAYMENTS_LEGACY_VERSION,
  P2A_PAYMENTS_MIGRATION_DESCRIPTION,
  P2A_PAYMENTS_MIGRATION_ID,
  probeP2aPaymentsMigrationApplied,
  runP2aPaymentsMigration,
} from './migrations-p2a-payments.js';
import {
  P2A_PLANS_MIGRATION_ID,
  hasP2aSubscriptionTables,
  migrateP2aSubscriptionPlansAndBuckets,
} from './migrations-p2a-plans.js';
import {
  P2A_OAUTH_REFERRAL_MIGRATION_DESC,
  P2A_OAUTH_REFERRAL_MIGRATION_ID,
  createP2aAuditR1OauthMigrationStep,
  migrateP2aOauthAndReferralRewards,
  probeP2aOauthReferralMigrationApplied,
} from './migrations-p2a-oauth-referral.js';
import {
  P2A_CODING_AGENT_MIGRATION_ID,
  migrateP2aCodingAgentParams,
  probeP2aCodingAgentParamsApplied,
} from './migrations-p2a-agent.js';
import { createP2bAuditR1HourlyStatsByokTriggerMigrationStep, createP2bOrgsMigrationStep } from './migrations-p2b-orgs.js';
import { createP2cPaymentsWithdrawalsMigrationStep } from './migrations-p2c-payments-withdrawals.js';
import { createP2dHostingPromoMigrationStep } from './migrations-p2d-hosting-promo.js';
import { createV019M2MigrationStep } from './migrations-v019-m2.js';
import { createV019M3MigrationStep } from './migrations-v019-m3.js';
import { createV019M4MigrationStep } from './migrations-v019-m4.js';
import { createV019M5MigrationStep } from './migrations-v019-m5.js';
import { createV019M6MigrationStep } from './migrations-v019-m6.js';
import { createMagpiePluginsMigrationStep } from './migrations-magpie-plugins.js';
import { createCatalogAndOrgRolesMigrationStep } from './migrations-catalog-org-roles.js';
import { createSupportChatMigrationStep } from './migrations-support-chat.js';
import { createMediaM2MigrationStep } from './migrations-media-m2.js';
import { createMediaM3MigrationStep } from './migrations-media-m3.js';
import { createMediaM4MigrationStep } from './migrations-media-m4.js';

import {
  getTableColumns,
  hasTable,
  listSchemaMigrations,
  type SchemaMigrationRecord,
} from './migration-helpers.js';

export { listSchemaMigrations, type SchemaMigrationRecord };

export interface MigrationDbHandle {
  readonly raw: DatabaseSync;
  getSchemaVersion(): number;
  getSettingRaw<T>(key: string): T | undefined;
  withSavepoint<T>(name: string, fn: () => T): T;
}

const SCHEMA_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);
`;

function pickUniqueName(
  raw: DatabaseSync,
  table: 'members' | 'merchants',
  baseName: string,
): string {
  const checkStmt = raw.prepare(
    `SELECT 1 FROM ${table} WHERE name = ? LIMIT 1`,
  );
  if (!checkStmt.get(baseName)) {
    return baseName;
  }
  let suffix = 2;
  while (checkStmt.get(`${baseName}-${suffix}`)) {
    suffix += 1;
  }
  return `${baseName}-${suffix}`;
}

function backfillApiKeyLedger(db: MigrationDbHandle): void {
  const rules = sanitizePricingRules(
    db.getSettingRaw('modelPricing'),
    DEFAULT_MODEL_PRICING,
  );
  const rows = db.raw
    .prepare(
      `SELECT
        l.id,
        l.api_key_id,
        l.created_at,
        l.outcome,
        l.input_tokens,
        l.cache_read_tokens,
        l.cache_write_tokens,
        l.output_tokens,
        l.request_model,
        l.upstream_model,
        l.cost_cny,
        c.tier AS channel_tier
       FROM request_logs l
       LEFT JOIN channels c ON c.id = l.channel_id
       WHERE l.api_key_id IS NOT NULL AND l.attempts > 0`,
    )
    .all() as Array<{
    id: string;
    api_key_id: string;
    created_at: number;
    outcome: string;
    input_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens?: number;
    output_tokens: number;
    request_model: string;
    upstream_model: string;
    cost_cny: number;
    channel_tier: number | null;
  }>;

  if (rows.length === 0) return;

  const agg = new Map<
    string,
    { usedCostCny: number; usedTokens: number; usedRequests: number }
  >();
  const logCostUpdates: Array<{ id: string; costCny: number }> = [];

  for (const r of rows) {
    const inputTokens = Math.max(0, Number(r.input_tokens || 0));
    const outputTokens = Math.max(0, Number(r.output_tokens || 0));
    const cacheReadTokens = Math.max(0, Number(r.cache_read_tokens || 0));
    const cacheWriteTokens = Math.max(0, Number(r.cache_write_tokens || 0));
    const entry = agg.get(r.api_key_id) ?? {
      usedCostCny: 0,
      usedTokens: 0,
      usedRequests: 0,
    };
    entry.usedRequests += 1;
    entry.usedTokens += inputTokens + outputTokens;

    let rowCost = Number(r.cost_cny || 0);
    if (
      rowCost <= 0 &&
      (r.outcome === 'success' || r.outcome === 'failover_success') &&
      (inputTokens > 0 || outputTokens > 0)
    ) {
      const computed = computeSampleCost(
        {
          createdAt: Number(r.created_at),
          inputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          outputTokens,
          tier:
            r.channel_tier !== null && r.channel_tier !== undefined
              ? Number(r.channel_tier)
              : null,
          requestModel: r.request_model,
          upstreamModel: r.upstream_model,
        },
        rules,
      );
      rowCost =
        Math.round(
          (computed.estimatedPaygCostCny + computed.monthlySavedCny) *
            1_000_000,
        ) / 1_000_000;
      if (rowCost > 0) {
        logCostUpdates.push({ id: r.id, costCny: rowCost });
      }
    }
    if (rowCost > 0) {
      entry.usedCostCny += rowCost;
    }
    agg.set(r.api_key_id, entry);
  }

  const updateKeyStmt = db.raw.prepare(
    'UPDATE api_keys SET used_cost_cny = ?, used_tokens = ?, used_requests = ? WHERE id = ?',
  );
  const updateLogStmt = db.raw.prepare(
    'UPDATE request_logs SET cost_cny = ? WHERE id = ? AND cost_cny = 0',
  );

  db.withSavepoint('sp_ledger_backfill', () => {
    for (const [keyId, stats] of agg.entries()) {
      updateKeyStmt.run(
        Math.round(stats.usedCostCny * 1_000_000) / 1_000_000,
        stats.usedTokens,
        stats.usedRequests,
        keyId,
      );
    }
    for (const item of logCostUpdates) {
      updateLogStmt.run(item.costCny, item.id);
    }
  });
}

export function runLegacyMigrations(db: MigrationDbHandle): void {
  const { raw } = db;
  const channelCols = getTableColumns(raw, 'channels');
  if (!channelCols.has('rpm_limit')) {
    raw.exec('ALTER TABLE channels ADD COLUMN rpm_limit INTEGER;');
  }
  if (!channelCols.has('quota_guard_percent')) {
    raw.exec('ALTER TABLE channels ADD COLUMN quota_guard_percent INTEGER;');
    raw
      .prepare(
        "UPDATE channels SET quota_guard_percent = 85 WHERE provider_preset = 'opencode-go' AND quota_guard_percent IS NULL",
      )
      .run();
  }

  if (!channelCols.has('model_patterns_json')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN model_patterns_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
  if (!channelCols.has('channel_group')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN channel_group TEXT NOT NULL DEFAULT 'default';",
    );
  }
  if (!channelCols.has('model_map_json')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN model_map_json TEXT NOT NULL DEFAULT '{}';",
    );
  }
  if (!channelCols.has('quota_probe_type')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN quota_probe_type TEXT NOT NULL DEFAULT 'auto';",
    );
    raw
      .prepare(
        "UPDATE channels SET quota_probe_type = 'opencode-go' WHERE provider_preset = 'opencode-go'",
      )
      .run();
    raw
      .prepare(
        "UPDATE channels SET quota_probe_type = 'deepseek-balance' WHERE provider_preset = 'deepseek-official'",
      )
      .run();
  }
  if (!channelCols.has('low_balance_guard_cny')) {
    raw.exec('ALTER TABLE channels ADD COLUMN low_balance_guard_cny REAL;');
  }

  const keyCols = getTableColumns(raw, 'api_keys');
  if (!keyCols.has('enforce_daily_token_limit')) {
    raw.exec(
      'ALTER TABLE api_keys ADD COLUMN enforce_daily_token_limit INTEGER NOT NULL DEFAULT 0;',
    );
  }
  if (!keyCols.has('max_concurrency')) {
    raw.exec('ALTER TABLE api_keys ADD COLUMN max_concurrency INTEGER;');
  }
  if (!keyCols.has('rpm_limit')) {
    raw.exec('ALTER TABLE api_keys ADD COLUMN rpm_limit INTEGER;');
  }
  if (!keyCols.has('allowed_models_json')) {
    raw.exec(
      "ALTER TABLE api_keys ADD COLUMN allowed_models_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
  if (!keyCols.has('daily_cost_soft_limit_cny')) {
    raw.exec('ALTER TABLE api_keys ADD COLUMN daily_cost_soft_limit_cny REAL;');
  }
  if (!keyCols.has('enforce_daily_cost_limit')) {
    raw.exec(
      'ALTER TABLE api_keys ADD COLUMN enforce_daily_cost_limit INTEGER NOT NULL DEFAULT 0;',
    );
  }

  let needsLedgerBackfill = false;
  if (!keyCols.has('member_id')) {
    raw.exec('ALTER TABLE api_keys ADD COLUMN member_id TEXT;');
  }
  if (!keyCols.has('total_cost_limit_cny')) {
    raw.exec('ALTER TABLE api_keys ADD COLUMN total_cost_limit_cny REAL;');
  }
  if (!keyCols.has('enforce_total_cost_limit')) {
    raw.exec(
      'ALTER TABLE api_keys ADD COLUMN enforce_total_cost_limit INTEGER NOT NULL DEFAULT 0;',
    );
  }
  if (!keyCols.has('used_cost_cny')) {
    raw.exec(
      'ALTER TABLE api_keys ADD COLUMN used_cost_cny REAL NOT NULL DEFAULT 0;',
    );
    needsLedgerBackfill = true;
  }
  if (!keyCols.has('used_tokens')) {
    raw.exec(
      'ALTER TABLE api_keys ADD COLUMN used_tokens INTEGER NOT NULL DEFAULT 0;',
    );
    needsLedgerBackfill = true;
  }
  if (!keyCols.has('used_requests')) {
    raw.exec(
      'ALTER TABLE api_keys ADD COLUMN used_requests INTEGER NOT NULL DEFAULT 0;',
    );
    needsLedgerBackfill = true;
  }
  if (!keyCols.has('price_multiplier')) {
    raw.exec(
      'ALTER TABLE api_keys ADD COLUMN price_multiplier REAL NOT NULL DEFAULT 1.0;',
    );
  }
  if (!keyCols.has('expires_at')) {
    raw.exec('ALTER TABLE api_keys ADD COLUMN expires_at INTEGER;');
  }
  if (!keyCols.has('allowed_groups_json')) {
    raw.exec(
      "ALTER TABLE api_keys ADD COLUMN allowed_groups_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
  if (!keyCols.has('expose_upstream_quota')) {
    raw.exec(
      'ALTER TABLE api_keys ADD COLUMN expose_upstream_quota INTEGER NOT NULL DEFAULT 1;',
    );
  }

  const logCols = getTableColumns(raw, 'request_logs');
  if (!logCols.has('attempt_trace_json')) {
    raw.exec(
      "ALTER TABLE request_logs ADD COLUMN attempt_trace_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
  if (!logCols.has('cost_cny')) {
    raw.exec(
      'ALTER TABLE request_logs ADD COLUMN cost_cny REAL NOT NULL DEFAULT 0;',
    );
  }

  raw.exec(
    'CREATE INDEX IF NOT EXISTS idx_channels_group ON channels(channel_group);',
  );
  raw.exec(
    'CREATE INDEX IF NOT EXISTS idx_api_keys_member_id ON api_keys(member_id);',
  );
  raw.exec(`
    CREATE TABLE IF NOT EXISTS quota_adjustments (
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
    CREATE INDEX IF NOT EXISTS idx_quota_adjustments_target_created
      ON quota_adjustments(target_type, target_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_quota_adjustments_created
      ON quota_adjustments(created_at DESC);
  `);

  if (needsLedgerBackfill) {
    backfillApiKeyLedger(db);
  }
}

function migrateToV1(raw: DatabaseSync): void {
  const now = Date.now();

  raw.exec(`
    CREATE TABLE IF NOT EXISTS users (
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

    CREATE TABLE IF NOT EXISTS sessions (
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
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS merchants (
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

    CREATE TABLE IF NOT EXISTS ledger_entries (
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
    CREATE INDEX IF NOT EXISTS idx_ledger_account
      ON ledger_entries(account_type, account_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_ledger_request
      ON ledger_entries(request_id);
  `);

  const channelCols = getTableColumns(raw, 'channels');
  if (!channelCols.has('owner_merchant_id')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN owner_merchant_id TEXT NOT NULL DEFAULT 'mch_platform';",
    );
  }
  if (!channelCols.has('visibility')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public';",
    );
  }
  const addedSourceType = !channelCols.has('source_type');
  if (addedSourceType) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN source_type TEXT NOT NULL DEFAULT 'official_payg';",
    );
  }
  if (!channelCols.has('merchant_multiplier')) {
    raw.exec(
      'ALTER TABLE channels ADD COLUMN merchant_multiplier REAL NOT NULL DEFAULT 1.0;',
    );
  }

  const keyCols = getTableColumns(raw, 'api_keys');
  if (!keyCols.has('owner_user_id')) {
    raw.exec('ALTER TABLE api_keys ADD COLUMN owner_user_id TEXT;');
  }

  const logCols = getTableColumns(raw, 'request_logs');
  if (!logCols.has('merchant_id')) {
    raw.exec('ALTER TABLE request_logs ADD COLUMN merchant_id TEXT;');
  }
  if (!logCols.has('merchant_earning_cny')) {
    raw.exec(
      'ALTER TABLE request_logs ADD COLUMN merchant_earning_cny REAL NOT NULL DEFAULT 0;',
    );
  }
  if (!logCols.has('platform_commission_cny')) {
    raw.exec(
      'ALTER TABLE request_logs ADD COLUMN platform_commission_cny REAL NOT NULL DEFAULT 0;',
    );
  }

  const adjCols = getTableColumns(raw, 'quota_adjustments');
  if (!adjCols.has('actor_user_id')) {
    raw.exec('ALTER TABLE quota_adjustments ADD COLUMN actor_user_id TEXT;');
  }

  const memberCols = getTableColumns(raw, 'members');
  if (!memberCols.has('earned_cny')) {
    raw.exec(
      'ALTER TABLE members ADD COLUMN earned_cny REAL NOT NULL DEFAULT 0;',
    );
  }

  const existingAdmin = raw
    .prepare(
      'SELECT id, wallet_member_id FROM users WHERE username = ? COLLATE NOCASE LIMIT 1',
    )
    .get(BOOTSTRAP_ADMIN_USERNAME) as
    | { id: string; wallet_member_id: string | null }
    | undefined;

  let adminId: string;
  let adminWalletId: string | null;

  if (existingAdmin) {
    adminId = existingAdmin.id;
    adminWalletId = existingAdmin.wallet_member_id ?? null;
  } else {
    adminId = `usr_${crypto.randomBytes(6).toString('hex')}`;
    adminWalletId = null;
    raw
      .prepare(
        `INSERT INTO users (
          id, username, display_name, password_hash, role, status,
          wallet_member_id, must_change_password, created_at, updated_at, last_login_at
        ) VALUES (?, ?, ?, '', 'operator', 'active', NULL, 0, ?, ?, NULL)`,
      )
      .run(adminId, BOOTSTRAP_ADMIN_USERNAME, '平台运营', now, now);
  }

  const walletExists =
    adminWalletId !== null &&
    Boolean(
      raw
        .prepare('SELECT 1 FROM members WHERE id = ? LIMIT 1')
        .get(adminWalletId),
    );

  if (!walletExists) {
    const walletId = `mem_${crypto.randomBytes(6).toString('hex')}`;
    const walletName = pickUniqueName(raw, 'members', '平台运营');
    raw
      .prepare(
        `INSERT INTO members (
          id, name, enabled, daily_cost_limit_cny, total_cost_limit_cny,
          enforce_daily_cost_limit, enforce_total_cost_limit,
          used_cost_cny, used_tokens, used_requests, earned_cny,
          allowed_groups_json, allowed_models_json, notes, created_at, updated_at
        ) VALUES (?, ?, 1, NULL, NULL, 0, 1, 0, 0, 0, 0, '[]', '[]', ?, ?, ?)`,
      )
      .run(walletId, walletName, '平台运营方默认钱包', now, now);

    raw
      .prepare('UPDATE users SET wallet_member_id = ?, updated_at = ? WHERE id = ?')
      .run(walletId, now, adminId);
  }

  const existingPlatformMerchant = raw
    .prepare('SELECT id FROM merchants WHERE id = ? LIMIT 1')
    .get(PLATFORM_MERCHANT_ID) as { id: string } | undefined;

  if (!existingPlatformMerchant) {
    const merchantName = pickUniqueName(raw, 'merchants', '平台自营');
    raw
      .prepare(
        `INSERT INTO merchants (
          id, owner_user_id, name, status, commission_rate,
          earned_total_cny, notes, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', NULL, 0, ?, ?, ?)`,
      )
      .run(PLATFORM_MERCHANT_ID, adminId, merchantName, '平台自营渠道', now, now);
  }

  raw
    .prepare(
      "UPDATE channels SET owner_merchant_id = ? WHERE owner_merchant_id IS NULL OR TRIM(owner_merchant_id) = ''",
    )
    .run(PLATFORM_MERCHANT_ID);

  raw
    .prepare(
      "UPDATE channels SET visibility = 'public' WHERE visibility IS NULL OR TRIM(visibility) = ''",
    )
    .run();

  if (addedSourceType) {
    raw
      .prepare(
        "UPDATE channels SET source_type = CASE WHEN tier = 1 THEN 'subscription_relay' ELSE 'official_payg' END",
      )
      .run();
  } else {
    raw
      .prepare(
        "UPDATE channels SET source_type = CASE WHEN tier = 1 THEN 'subscription_relay' ELSE 'official_payg' END WHERE source_type IS NULL OR TRIM(source_type) = ''",
      )
      .run();
  }

  raw
    .prepare(
      'UPDATE channels SET merchant_multiplier = 1.0 WHERE merchant_multiplier IS NULL OR merchant_multiplier <= 0',
    )
    .run();

  raw
    .prepare(
      `UPDATE api_keys
       SET owner_user_id = COALESCE(
         (
           SELECT u.id
           FROM users u
           WHERE u.wallet_member_id IS NOT NULL
             AND u.wallet_member_id = api_keys.member_id
           ORDER BY u.created_at ASC, u.id ASC
           LIMIT 1
         ),
         ?
       )
       WHERE owner_user_id IS NULL OR TRIM(owner_user_id) = ''`,
    )
    .run(adminId);
}

function migrateToV2(raw: DatabaseSync): void {
  const userCols = getTableColumns(raw, 'users');
  if (!userCols.has('allowed_source_types_json')) {
    raw.exec(
      "ALTER TABLE users ADD COLUMN allowed_source_types_json TEXT NOT NULL DEFAULT '[]';",
    );
  }

  const memberCols = getTableColumns(raw, 'members');
  if (!memberCols.has('allowed_source_types_json')) {
    raw.exec(
      "ALTER TABLE members ADD COLUMN allowed_source_types_json TEXT NOT NULL DEFAULT '[]';",
    );
  }

  const keyCols = getTableColumns(raw, 'api_keys');
  if (!keyCols.has('allowed_source_types_json')) {
    raw.exec(
      "ALTER TABLE api_keys ADD COLUMN allowed_source_types_json TEXT NOT NULL DEFAULT '[]';",
    );
  }

  raw.exec(`
    CREATE INDEX IF NOT EXISTS idx_api_keys_owner
      ON api_keys(owner_user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS redeem_codes (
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
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_kind_created
      ON redeem_codes(kind, created_at DESC);

    CREATE TABLE IF NOT EXISTS redeem_code_usages (
      id TEXT PRIMARY KEY,
      code_id TEXT NOT NULL,
      code_snapshot TEXT NOT NULL,
      user_id TEXT NOT NULL,
      wallet_member_id TEXT NOT NULL,
      credit_cny REAL NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(code_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_redeem_usages_user
      ON redeem_code_usages(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_redeem_usages_code
      ON redeem_code_usages(code_id, created_at DESC);
  `);
}

function migrateToV3(raw: DatabaseSync): void {
  const logCols = getTableColumns(raw, 'request_logs');
  if (!logCols.has('platform_input_tokens')) {
    raw.exec(
      'ALTER TABLE request_logs ADD COLUMN platform_input_tokens INTEGER NOT NULL DEFAULT 0;',
    );
  }
  if (!logCols.has('platform_output_tokens')) {
    raw.exec(
      'ALTER TABLE request_logs ADD COLUMN platform_output_tokens INTEGER NOT NULL DEFAULT 0;',
    );
  }
  if (!logCols.has('usage_audit_status')) {
    raw.exec(
      "ALTER TABLE request_logs ADD COLUMN usage_audit_status TEXT NOT NULL DEFAULT 'verified_ok';",
    );
  }

  const channelCols = getTableColumns(raw, 'channels');
  if (!channelCols.has('reputation_score')) {
    raw.exec(
      'ALTER TABLE channels ADD COLUMN reputation_score REAL NOT NULL DEFAULT 80.0;',
    );
  }
  if (!channelCols.has('verification_status')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unverified';",
    );
  }
  if (!channelCols.has('last_probed_at')) {
    raw.exec('ALTER TABLE channels ADD COLUMN last_probed_at INTEGER;');
  }

  const merchantCols = getTableColumns(raw, 'merchants');
  if (!merchantCols.has('reputation_score')) {
    raw.exec(
      'ALTER TABLE merchants ADD COLUMN reputation_score REAL NOT NULL DEFAULT 80.0;',
    );
  }
  if (!merchantCols.has('deposit_balance_cny')) {
    raw.exec(
      'ALTER TABLE merchants ADD COLUMN deposit_balance_cny REAL NOT NULL DEFAULT 0;',
    );
  }
  if (!merchantCols.has('required_deposit_cny')) {
    raw.exec(
      'ALTER TABLE merchants ADD COLUMN required_deposit_cny REAL NOT NULL DEFAULT 50.0;',
    );
  }
  if (!merchantCols.has('pending_earning_cny')) {
    raw.exec(
      'ALTER TABLE merchants ADD COLUMN pending_earning_cny REAL NOT NULL DEFAULT 0;',
    );
  }
  if (!merchantCols.has('settlement_delay_days')) {
    raw.exec(
      'ALTER TABLE merchants ADD COLUMN settlement_delay_days INTEGER NOT NULL DEFAULT 7;',
    );
  }
  if (!merchantCols.has('settlement_frozen')) {
    raw.exec(
      'ALTER TABLE merchants ADD COLUMN settlement_frozen INTEGER NOT NULL DEFAULT 0;',
    );
  }

  raw
    .prepare(
      `UPDATE merchants
       SET required_deposit_cny = 0,
           settlement_delay_days = 0,
           reputation_score = 95.0
       WHERE id = ?`,
    )
    .run(PLATFORM_MERCHANT_ID);

  const memberCols = getTableColumns(raw, 'members');
  if (!memberCols.has('locked_cny')) {
    raw.exec(
      'ALTER TABLE members ADD COLUMN locked_cny REAL NOT NULL DEFAULT 0;',
    );
  }

  raw.exec(`
    CREATE TABLE IF NOT EXISTS settlement_holds (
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
    CREATE INDEX IF NOT EXISTS idx_holds_due
      ON settlement_holds(status, matures_at);
    CREATE INDEX IF NOT EXISTS idx_holds_request
      ON settlement_holds(request_id);
    CREATE INDEX IF NOT EXISTS idx_holds_merchant
      ON settlement_holds(merchant_id, status);

    CREATE TABLE IF NOT EXISTS verification_probes (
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
    CREATE INDEX IF NOT EXISTS idx_probes_channel_created
      ON verification_probes(channel_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_probes_created
      ON verification_probes(created_at DESC);

    CREATE TABLE IF NOT EXISTS complaints (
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
    CREATE INDEX IF NOT EXISTS idx_complaints_status_created
      ON complaints(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_complaints_merchant
      ON complaints(merchant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_complaints_user
      ON complaints(complainant_user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS reputation_events (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      merchant_id TEXT NOT NULL,
      channel_id TEXT,
      event_type TEXT NOT NULL,
      penalty_points REAL NOT NULL,
      ref_id TEXT,
      summary TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rep_events_merchant
      ON reputation_events(merchant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_rep_events_channel
      ON reputation_events(channel_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_logs_channel_audit_created
      ON request_logs(channel_id, usage_audit_status, created_at DESC);
  `);
}

function migrateToV4(raw: DatabaseSync): void {
  const channelCols = getTableColumns(raw, 'channels');
  if (!channelCols.has('engine_type')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN engine_type TEXT NOT NULL DEFAULT 'auto';",
    );
  }
  if (!channelCols.has('max_context_tokens')) {
    raw.exec('ALTER TABLE channels ADD COLUMN max_context_tokens INTEGER;');
  }
  if (!channelCols.has('concurrency_mode')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN concurrency_mode TEXT NOT NULL DEFAULT 'manual';",
    );
  }
  if (!channelCols.has('min_concurrency')) {
    raw.exec(
      'ALTER TABLE channels ADD COLUMN min_concurrency INTEGER NOT NULL DEFAULT 1;',
    );
  }
  if (!channelCols.has('keep_warm')) {
    raw.exec(
      'ALTER TABLE channels ADD COLUMN keep_warm INTEGER NOT NULL DEFAULT 0;',
    );
  }
  if (!channelCols.has('protection_policy_json')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN protection_policy_json TEXT NOT NULL DEFAULT '{}';",
    );
  }
  if (!channelCols.has('health_status')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN health_status TEXT NOT NULL DEFAULT 'healthy';",
    );
  }
  if (!channelCols.has('quarantine_reason')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN quarantine_reason TEXT NOT NULL DEFAULT '';",
    );
  }
  if (!channelCols.has('quarantined_at')) {
    raw.exec('ALTER TABLE channels ADD COLUMN quarantined_at INTEGER;');
  }

  raw.exec(`
    CREATE INDEX IF NOT EXISTS idx_channels_source_health
      ON channels(source_type, health_status, enabled);
  `);
}

function migrateToV5(raw: DatabaseSync): void {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS merchant_applications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      proposed_name TEXT NOT NULL,
      intro TEXT NOT NULL DEFAULT '',
      planned_source_types_json TEXT NOT NULL DEFAULT '[]',
      risk_acknowledged INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_by_user_id TEXT,
      reviewed_at INTEGER,
      review_note TEXT NOT NULL DEFAULT '',
      created_merchant_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_merchant_apps_status_created
      ON merchant_applications(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_merchant_apps_user
      ON merchant_applications(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS channel_team_grants (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      granted_by_user_id TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      UNIQUE(channel_id, target_type, target_id)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_team_grants_channel
      ON channel_team_grants(channel_id);
    CREATE INDEX IF NOT EXISTS idx_channel_team_grants_target
      ON channel_team_grants(target_type, target_id);

    CREATE TABLE IF NOT EXISTS channel_invites (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      merchant_id TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE COLLATE NOCASE,
      max_uses INTEGER NOT NULL DEFAULT 10,
      used_count INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_channel_invites_channel
      ON channel_invites(channel_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS channel_invite_grants (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      invite_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      wallet_member_id TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(channel_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_invite_grants_user
      ON channel_invite_grants(user_id);
    CREATE INDEX IF NOT EXISTS idx_channel_invite_grants_wallet
      ON channel_invite_grants(wallet_member_id);
    CREATE INDEX IF NOT EXISTS idx_channel_invite_grants_channel
      ON channel_invite_grants(channel_id);
  `);

  const channelCols = getTableColumns(raw, 'channels');
  if (!channelCols.has('allow_resale')) {
    raw.exec(
      'ALTER TABLE channels ADD COLUMN allow_resale INTEGER NOT NULL DEFAULT 1;',
    );
  }
  if (!channelCols.has('upstream_channel_id')) {
    raw.exec('ALTER TABLE channels ADD COLUMN upstream_channel_id TEXT;');
  }
  if (!channelCols.has('risk_acknowledged_at')) {
    raw.exec('ALTER TABLE channels ADD COLUMN risk_acknowledged_at INTEGER;');
  }
  raw.exec(`
    CREATE INDEX IF NOT EXISTS idx_channels_upstream
      ON channels(upstream_channel_id);
    CREATE INDEX IF NOT EXISTS idx_channels_owner_merchant
      ON channels(owner_merchant_id, created_at DESC);
  `);

  const logCols = getTableColumns(raw, 'request_logs');
  if (!logCols.has('served_channel_id')) {
    raw.exec('ALTER TABLE request_logs ADD COLUMN served_channel_id TEXT;');
  }
  if (!logCols.has('underlying_merchant_id')) {
    raw.exec(
      'ALTER TABLE request_logs ADD COLUMN underlying_merchant_id TEXT;',
    );
  }
  if (!logCols.has('billing_hops_json')) {
    raw.exec(
      "ALTER TABLE request_logs ADD COLUMN billing_hops_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
}

function migrateToV6(raw: DatabaseSync): void {
  const channelCols = getTableColumns(raw, 'channels');
  if (!channelCols.has('allow_private_target')) {
    raw.exec(
      'ALTER TABLE channels ADD COLUMN allow_private_target INTEGER NOT NULL DEFAULT 0;',
    );
  }

  raw.exec(`
    CREATE TABLE IF NOT EXISTS security_audit_logs (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      actor_user_id TEXT,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_security_audit_logs_created
      ON security_audit_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_security_audit_logs_target
      ON security_audit_logs(target_type, target_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS inflight_reservations (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      api_key_id TEXT,
      member_id TEXT,
      channel_id TEXT,
      cost_micro INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_inflight_res_kind_exp
      ON inflight_reservations(kind, expires_at);

    UPDATE channels
    SET source_type = 'official_payg'
    WHERE source_type = 'subscription_relay'
      AND provider_preset IN ('custom', 'deepseek-official', 'openai-relay')
      AND risk_acknowledged_at IS NULL
      AND (
        protection_policy_json IS NULL
        OR TRIM(protection_policy_json) IN ('', '{}')
        OR json_extract(protection_policy_json, '$.preset') = 'conservative'
      );
  `);
}

function migrateToV7(raw: DatabaseSync): void {
  const channelCols = getTableColumns(raw, 'channels');
  if (!channelCols.has('api_keys_enc_json')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN api_keys_enc_json TEXT NOT NULL DEFAULT '[]';",
    );
  }

  const keyCols = getTableColumns(raw, 'api_keys');
  if (!keyCols.has('allowed_ips_json')) {
    raw.exec(
      "ALTER TABLE api_keys ADD COLUMN allowed_ips_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
}

function migrateToV8(raw: DatabaseSync): void {
  const keyCols = getTableColumns(raw, 'api_keys');
  if (!keyCols.has('model_aliases_json')) {
    raw.exec(
      "ALTER TABLE api_keys ADD COLUMN model_aliases_json TEXT NOT NULL DEFAULT '{}';",
    );
  }

  const userCols = getTableColumns(raw, 'users');
  if (!userCols.has('alert_settings_json')) {
    raw.exec(
      "ALTER TABLE users ADD COLUMN alert_settings_json TEXT NOT NULL DEFAULT '{}';",
    );
  }
}

function migrateToV9(raw: DatabaseSync): void {
  const channelCols = getTableColumns(raw, 'channels');
  if (!channelCols.has('health_probe_path')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN health_probe_path TEXT NOT NULL DEFAULT '';",
    );
  }
  if (!channelCols.has('health_probe_expected_status')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN health_probe_expected_status TEXT NOT NULL DEFAULT '';",
    );
  }

  const logCols = getTableColumns(raw, 'request_logs');
  if (!logCols.has('request_units')) {
    raw.exec(
      'ALTER TABLE request_logs ADD COLUMN request_units INTEGER NOT NULL DEFAULT 1;',
    );
  }

  raw.exec(HOURLY_STATS_TABLE_SQL);
  backfillHourlyStatsFromRequestLogs(raw);
  installHourlyStatsTrigger(raw);
}

function migrateToV10EmailVerification(raw: DatabaseSync): void {
  const userCols = getTableColumns(raw, 'users');
  if (!userCols.has('email')) {
    raw.exec("ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT '';");
  }
  if (!userCols.has('email_verified_at')) {
    raw.exec('ALTER TABLE users ADD COLUMN email_verified_at INTEGER;');
  }
  // Case-insensitive uniqueness for non-empty emails. SQLite supports
  // expression indexes, so no separate normalized column is needed.
  raw.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
       ON users(lower(email)) WHERE email <> '';`,
  );
  raw.exec(`
    CREATE TABLE IF NOT EXISTS email_verification_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL,
      purpose TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      created_at INTEGER NOT NULL,
      ip TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_evc_email_purpose
      ON email_verification_codes(email, purpose, created_at);
    CREATE INDEX IF NOT EXISTS idx_evc_expires
      ON email_verification_codes(expires_at);
  `);
}

function migrateToV11V018SecurityAndBudget(raw: DatabaseSync): void {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS admin_api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      scopes_json TEXT NOT NULL DEFAULT '[]',
      expires_at INTEGER,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL,
      created_by_user_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_admin_api_keys_hash
      ON admin_api_keys(key_hash);
    CREATE INDEX IF NOT EXISTS idx_admin_api_keys_created
      ON admin_api_keys(created_at DESC);
  `);

  const keyCols = getTableColumns(raw, 'api_keys');
  if (!keyCols.has('scopes_json')) {
    raw.exec(
      "ALTER TABLE api_keys ADD COLUMN scopes_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
  if (!keyCols.has('monthly_cost_limit_cny')) {
    raw.exec('ALTER TABLE api_keys ADD COLUMN monthly_cost_limit_cny REAL;');
  }
  if (!keyCols.has('enforce_monthly_cost_limit')) {
    raw.exec(
      'ALTER TABLE api_keys ADD COLUMN enforce_monthly_cost_limit INTEGER NOT NULL DEFAULT 0;',
    );
  }

  const memberCols = getTableColumns(raw, 'members');
  if (!memberCols.has('monthly_cost_limit_cny')) {
    raw.exec('ALTER TABLE members ADD COLUMN monthly_cost_limit_cny REAL;');
  }
  if (!memberCols.has('enforce_monthly_cost_limit')) {
    raw.exec(
      'ALTER TABLE members ADD COLUMN enforce_monthly_cost_limit INTEGER NOT NULL DEFAULT 0;',
    );
  }

  const userCols = getTableColumns(raw, 'users');
  if (!userCols.has('totp_secret_enc')) {
    raw.exec(
      "ALTER TABLE users ADD COLUMN totp_secret_enc TEXT NOT NULL DEFAULT '';",
    );
  }
  if (!userCols.has('totp_enabled')) {
    raw.exec(
      'ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;',
    );
  }
  if (!userCols.has('totp_backup_codes_json')) {
    raw.exec(
      "ALTER TABLE users ADD COLUMN totp_backup_codes_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
  if (!userCols.has('totp_last_used_counter')) {
    // Highest TOTP time-step ever accepted for this user. Prevents replaying
    // the same 6-digit code inside the ±1 step (90s) verification window.
    raw.exec(
      'ALTER TABLE users ADD COLUMN totp_last_used_counter INTEGER NOT NULL DEFAULT -1;',
    );
  }
}

function migrateToV12M2aRateLimits(raw: DatabaseSync): void {
  const keyCols = getTableColumns(raw, 'api_keys');
  if (!keyCols.has('rpm_limit')) {
    raw.exec('ALTER TABLE api_keys ADD COLUMN rpm_limit INTEGER;');
  }
  if (!keyCols.has('tpm_limit')) {
    raw.exec('ALTER TABLE api_keys ADD COLUMN tpm_limit INTEGER;');
  }
  const memberCols = getTableColumns(raw, 'members');
  if (!memberCols.has('rpm_limit')) {
    raw.exec('ALTER TABLE members ADD COLUMN rpm_limit INTEGER;');
  }
  if (!memberCols.has('tpm_limit')) {
    raw.exec('ALTER TABLE members ADD COLUMN tpm_limit INTEGER;');
  }
}

export interface MigrationStep {
  id: string;
  legacyVersion: number;
  description: string;
  /**
   * Probes whether this migration's schema artifacts already exist on a legacy
   * database that predates the `schema_migrations` ledger. Returning `false`
   * forces the idempotent `run()` to execute even when `PRAGMA user_version`
   * is already >= `legacyVersion` (e.g. parallel branches that reused v10).
   */
  probeApplied?: (raw: DatabaseSync) => boolean;
  run: () => void;
}

export const LATEST_LEGACY_SCHEMA_VERSION = 16;

export function runVersionedMigrations(db: MigrationDbHandle): void {
  const { raw } = db;
  raw.exec(SCHEMA_MIGRATIONS_TABLE_SQL);

  const steps: MigrationStep[] = [
    {
      id: '0001_v080_foundation',
      legacyVersion: 1,
      description: 'v0.8.0-platform-foundation',
      probeApplied: (r) =>
        hasTable(r, 'users') &&
        hasTable(r, 'sessions') &&
        hasTable(r, 'merchants') &&
        hasTable(r, 'ledger_entries'),
      run: () => migrateToV1(raw),
    },
    {
      id: '0002_v090_user_workspace',
      legacyVersion: 2,
      description: 'v0.9.0-user-workspace',
      probeApplied: (r) =>
        hasTable(r, 'redeem_codes') && hasTable(r, 'redeem_code_usages'),
      run: () => migrateToV2(raw),
    },
    // Historical user_version ordering: v3 (v0.11.0 verification/reputation)
    // and v4 (v0.10.0 resource center/shield) merged in parallel. Keep legacy
    // numbers immutable for backward compatibility.
    {
      id: '0003_v011_verification_and_reputation',
      legacyVersion: 3,
      description: 'schema-v3-verification-and-reputation',
      probeApplied: (r) =>
        hasTable(r, 'settlement_holds') &&
        hasTable(r, 'verification_probes') &&
        hasTable(r, 'complaints') &&
        hasTable(r, 'reputation_events'),
      run: () => migrateToV3(raw),
    },
    {
      id: '0004_v010_resource_center_and_shield',
      legacyVersion: 4,
      description: 'schema-v4-resource-center-and-shield',
      probeApplied: (r) => {
        const cols = getTableColumns(r, 'channels');
        return cols.has('engine_type') && cols.has('health_status');
      },
      run: () => migrateToV4(raw),
    },
    {
      id: '0005_v012_merchant_portal',
      legacyVersion: 5,
      description: 'v0.12.0-merchant-portal',
      probeApplied: (r) =>
        hasTable(r, 'merchant_applications') &&
        hasTable(r, 'channel_team_grants') &&
        hasTable(r, 'channel_invites') &&
        hasTable(r, 'channel_invite_grants'),
      run: () => migrateToV5(raw),
    },
    {
      id: '0006_v0121_governance_remediation',
      legacyVersion: 6,
      description: 'v0.12.1-governance-remediation',
      probeApplied: (r) => hasTable(r, 'inflight_reservations'),
      run: () => migrateToV6(raw),
    },
    {
      id: '0007_v014_keypool_and_ip_allowlist',
      legacyVersion: 7,
      description: 'v0.14.0-keypool-and-ip-allowlist',
      probeApplied: (r) =>
        getTableColumns(r, 'channels').has('api_keys_enc_json') &&
        getTableColumns(r, 'api_keys').has('allowed_ips_json'),
      run: () => migrateToV7(raw),
    },
    {
      id: '0008_v015_model_aliases_and_user_alerts',
      legacyVersion: 8,
      description: 'v0.15.0-model-aliases-and-user-alerts',
      probeApplied: (r) =>
        getTableColumns(r, 'api_keys').has('model_aliases_json') &&
        getTableColumns(r, 'users').has('alert_settings_json'),
      run: () => migrateToV8(raw),
    },
    {
      id: '0009_v016_hourly_stats_and_custom_probes',
      legacyVersion: 9,
      description: 'v0.16.0-hourly-stats-and-custom-probes',
      probeApplied: (r) =>
        hasTable(r, 'hourly_stats') &&
        getTableColumns(r, 'channels').has('health_probe_path') &&
        getTableColumns(r, 'request_logs').has('request_units'),
      run: () => migrateToV9(raw),
    },
    {
      id: '0010_email_verification',
      legacyVersion: 10,
      description: 'email-verification-and-account-recovery',
      probeApplied: (r) => {
        const userCols = getTableColumns(r, 'users');
        return (
          hasTable(r, 'email_verification_codes') &&
          userCols.has('email') &&
          userCols.has('email_verified_at')
        );
      },
      run: () => migrateToV10EmailVerification(raw),
    },
    {
      id: '0011_v018_security_and_budget',
      legacyVersion: 11,
      description: 'v0.18.0-admin-keys-and-budget',
      probeApplied: (r) => {
        const keyCols = getTableColumns(r, 'api_keys');
        const memberCols = getTableColumns(r, 'members');
        const userCols = getTableColumns(r, 'users');
        return (
          hasTable(r, 'admin_api_keys') &&
          keyCols.has('scopes_json') &&
          keyCols.has('monthly_cost_limit_cny') &&
          keyCols.has('enforce_monthly_cost_limit') &&
          memberCols.has('monthly_cost_limit_cny') &&
          memberCols.has('enforce_monthly_cost_limit') &&
          userCols.has('totp_secret_enc') &&
          userCols.has('totp_enabled') &&
          userCols.has('totp_backup_codes_json') &&
          userCols.has('totp_last_used_counter')
        );
      },
      run: () => migrateToV11V018SecurityAndBudget(raw),
    },
    {
      id: '0012_m2a_rate_limits',
      legacyVersion: 12,
      description: 'm2a-key-and-member-rpm-tpm-limits',
      probeApplied: (r) => {
        const keyCols = getTableColumns(r, 'api_keys');
        const memberCols = getTableColumns(r, 'members');
        return (
          keyCols.has('rpm_limit') &&
          keyCols.has('tpm_limit') &&
          memberCols.has('rpm_limit') &&
          memberCols.has('tpm_limit')
        );
      },
      run: () => migrateToV12M2aRateLimits(raw),
    },
    {
      id: P2A_PAYMENTS_MIGRATION_ID,
      legacyVersion: P2A_PAYMENTS_LEGACY_VERSION,
      description: P2A_PAYMENTS_MIGRATION_DESCRIPTION,
      probeApplied: probeP2aPaymentsMigrationApplied,
      run: () => runP2aPaymentsMigration(raw),
    },
    {
      id: P2A_PLANS_MIGRATION_ID,
      legacyVersion: 14,
      description: 'p2a-subscription-plans-and-5m-usage-buckets',
      probeApplied: (r) => hasP2aSubscriptionTables(r),
      run: () => migrateP2aSubscriptionPlansAndBuckets(raw),
    },
    {
      id: P2A_OAUTH_REFERRAL_MIGRATION_ID,
      legacyVersion: 15,
      description: P2A_OAUTH_REFERRAL_MIGRATION_DESC,
      probeApplied: probeP2aOauthReferralMigrationApplied,
      run: () => migrateP2aOauthAndReferralRewards(raw),
    },
    {
      id: P2A_CODING_AGENT_MIGRATION_ID,
      legacyVersion: 16,
      description: 'p2a-coding-agent-channel-params',
      probeApplied: probeP2aCodingAgentParamsApplied,
      run: () => migrateP2aCodingAgentParams(raw),
    },
    createP2aAuditR1OauthMigrationStep(raw),
    createP2bOrgsMigrationStep(raw),
    createP2bAuditR1HourlyStatsByokTriggerMigrationStep(raw),
    createP2cPaymentsWithdrawalsMigrationStep(raw),
    createP2dHostingPromoMigrationStep(raw),
    createV019M2MigrationStep(raw),
    createV019M3MigrationStep(raw),
    createV019M4MigrationStep(raw),
    createV019M5MigrationStep(raw),
    createV019M6MigrationStep(raw),
    createMagpiePluginsMigrationStep(raw),
    createCatalogAndOrgRolesMigrationStep(raw),
    createSupportChatMigrationStep(raw),
    createMediaM2MigrationStep(raw),
    createMediaM3MigrationStep(raw),
    createMediaM4MigrationStep(raw),
  ];

  const appliedRows = raw
    .prepare('SELECT id FROM schema_migrations')
    .all() as Array<{ id: string }>;
  const appliedIds = new Set(appliedRows.map((r) => String(r.id)));
  const recordStmt = raw.prepare(
    'INSERT OR IGNORE INTO schema_migrations (id, applied_at, description) VALUES (?, ?, ?)',
  );

  let currentVersion = db.getSchemaVersion();
  const now = Date.now();

  for (const step of steps) {
    if (appliedIds.has(step.id) && currentVersion >= step.legacyVersion) {
      continue;
    }

    const alreadyPresentInLegacyDb =
      currentVersion >= step.legacyVersion &&
      (step.probeApplied ? step.probeApplied(raw) : true);

    if (alreadyPresentInLegacyDb) {
      recordStmt.run(step.id, now, step.description);
      appliedIds.add(step.id);
      continue;
    }

    db.withSavepoint(`sp_mig_${step.id}`, () => {
      step.run();
      recordStmt.run(step.id, Date.now(), step.description);
      if (currentVersion < step.legacyVersion) {
        raw.exec(`PRAGMA user_version = ${step.legacyVersion}`);
        currentVersion = step.legacyVersion;
      }
    });
    appliedIds.add(step.id);
  }

  if (currentVersion < LATEST_LEGACY_SCHEMA_VERSION) {
    raw.exec(`PRAGMA user_version = ${LATEST_LEGACY_SCHEMA_VERSION}`);
  }

  // Ensure idempotent indexes on hourly_stats exist even on already-v9 databases
  raw.exec(HOURLY_STATS_TABLE_SQL);
}
