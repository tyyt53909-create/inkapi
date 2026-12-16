import type { DatabaseSync } from 'node:sqlite';
import {
  HOURLY_STATS_TRIGGER_SQL,
  backfillHourlyStatsFromRequestLogs,
} from '../../core/hourly-stats.js';

export const P2B_ORGS_MIGRATION_ID = '0018_p2b_organizations_and_byok';
export const P2B_ORGS_MIGRATION_DESC =
  'p2b-l1-organizations-budget-cascade-and-byok';
export const P2B_AUDIT_R1_HOURLY_STATS_BYOK_TRIGGER_ID =
  '0019_p2b_audit_r1_hourly_stats_byok_trigger';
export const P2B_AUDIT_R1_HOURLY_STATS_BYOK_TRIGGER_DESC =
  'p2b-audit-r1-hourly-stats-byok-channel-trigger';

function hasTable(raw: DatabaseSync, table: string): boolean {
  const row = raw
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(table);
  return Boolean(row);
}

function getTableColumns(raw: DatabaseSync, table: string): Set<string> {
  if (!hasTable(raw, table)) return new Set();
  const rows = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

export function probeP2bOrgsMigrationApplied(raw: DatabaseSync): boolean {
  const requiredTables = [
    'organizations',
    'org_memberships',
    'org_projects',
    'org_byok_channels',
    'org_usage_buckets',
    'org_budget_alerts',
  ];
  for (const tbl of requiredTables) {
    if (!hasTable(raw, tbl)) return false;
  }
  const keyCols = getTableColumns(raw, 'api_keys');
  if (!keyCols.has('org_id') || !keyCols.has('org_project_id')) {
    return false;
  }
  const logCols = getTableColumns(raw, 'request_logs');
  if (
    !logCols.has('org_id') ||
    !logCols.has('org_project_id') ||
    !logCols.has('byok_channel_id')
  ) {
    return false;
  }
  return true;
}

export function migrateP2bOrgsAndByok(raw: DatabaseSync): void {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS organizations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      owner_user_id TEXT NOT NULL,
      wallet_balance_micro_cny INTEGER NOT NULL DEFAULT 0,
      used_micro_cny INTEGER NOT NULL DEFAULT 0,
      monthly_budget_micro_cny INTEGER,
      byok_strategy TEXT NOT NULL DEFAULT 'platform_fallback',
      alert_thresholds_json TEXT NOT NULL DEFAULT '[80,90]',
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_organizations_owner
      ON organizations(owner_user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS org_memberships (
      org_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      monthly_budget_micro_cny INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      invited_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_org_memberships_user_status
      ON org_memberships(user_id, status);

    CREATE TABLE IF NOT EXISTS org_projects (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      name TEXT NOT NULL,
      monthly_budget_micro_cny INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_org_projects_org_status
      ON org_projects(org_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS org_byok_channels (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      name TEXT NOT NULL,
      provider_preset TEXT NOT NULL DEFAULT 'custom',
      base_url TEXT NOT NULL,
      api_key_enc TEXT NOT NULL,
      key_prefix TEXT NOT NULL DEFAULT '',
      protocols_json TEXT NOT NULL DEFAULT '["openai-chat"]',
      models_json TEXT NOT NULL DEFAULT '["*"]',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_org_byok_channels_org_enabled
      ON org_byok_channels(org_id, enabled, created_at DESC);

    CREATE TABLE IF NOT EXISTS org_usage_buckets (
      org_id TEXT NOT NULL,
      month_key TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      spent_micro_cny INTEGER NOT NULL DEFAULT 0,
      byok_spent_micro_cny INTEGER NOT NULL DEFAULT 0,
      request_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (org_id, month_key, scope_type, scope_id)
    );

    CREATE INDEX IF NOT EXISTS idx_org_usage_buckets_org_month
      ON org_usage_buckets(org_id, month_key);

    CREATE TABLE IF NOT EXISTS org_budget_alerts (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      month_key TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      threshold_pct INTEGER NOT NULL,
      spent_micro_cny INTEGER NOT NULL DEFAULT 0,
      budget_micro_cny INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_org_budget_alerts_dedupe
      ON org_budget_alerts(org_id, month_key, scope_type, scope_id, threshold_pct);
  `);

  if (hasTable(raw, 'api_keys')) {
    const keyCols = getTableColumns(raw, 'api_keys');
    if (!keyCols.has('org_id')) {
      raw.exec('ALTER TABLE api_keys ADD COLUMN org_id TEXT;');
    }
    if (!keyCols.has('org_project_id')) {
      raw.exec('ALTER TABLE api_keys ADD COLUMN org_project_id TEXT;');
    }
    raw.exec(`
      CREATE INDEX IF NOT EXISTS idx_api_keys_org_id
        ON api_keys(org_id)
        WHERE org_id IS NOT NULL;
    `);
  }

  if (hasTable(raw, 'request_logs')) {
    const logCols = getTableColumns(raw, 'request_logs');
    if (!logCols.has('org_id')) {
      raw.exec('ALTER TABLE request_logs ADD COLUMN org_id TEXT;');
    }
    if (!logCols.has('org_project_id')) {
      raw.exec('ALTER TABLE request_logs ADD COLUMN org_project_id TEXT;');
    }
    if (!logCols.has('byok_channel_id')) {
      raw.exec('ALTER TABLE request_logs ADD COLUMN byok_channel_id TEXT;');
    }
    raw.exec(`
      CREATE INDEX IF NOT EXISTS idx_request_logs_org_created
        ON request_logs(org_id, created_at DESC)
        WHERE org_id IS NOT NULL;
    `);
  }
}

export function createP2bOrgsMigrationStep(raw: DatabaseSync) {
  return {
    id: P2B_ORGS_MIGRATION_ID,
    legacyVersion: 16,
    description: P2B_ORGS_MIGRATION_DESC,
    probeApplied: probeP2bOrgsMigrationApplied,
    run: () => migrateP2bOrgsAndByok(raw),
  };
}

export function probeP2bHourlyStatsByokTriggerApplied(
  raw: DatabaseSync,
): boolean {
  const row = raw
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_request_logs_hourly_stats' LIMIT 1",
    )
    .get() as { sql?: string | null } | undefined;
  return typeof row?.sql === 'string' && row.sql.includes('byok_channel_id');
}

export function migrateP2bHourlyStatsByokTrigger(raw: DatabaseSync): void {
  if (!hasTable(raw, 'request_logs') || !hasTable(raw, 'hourly_stats')) {
    return;
  }
  const logCols = getTableColumns(raw, 'request_logs');
  if (!logCols.has('byok_channel_id')) {
    raw.exec('ALTER TABLE request_logs ADD COLUMN byok_channel_id TEXT;');
  }
  raw.exec(HOURLY_STATS_TRIGGER_SQL);
  const hasByokLog = raw
    .prepare(
      'SELECT 1 FROM request_logs WHERE byok_channel_id IS NOT NULL LIMIT 1',
    )
    .get();
  if (hasByokLog) {
    backfillHourlyStatsFromRequestLogs(raw);
  }
}

export function createP2bAuditR1HourlyStatsByokTriggerMigrationStep(
  raw: DatabaseSync,
) {
  return {
    id: P2B_AUDIT_R1_HOURLY_STATS_BYOK_TRIGGER_ID,
    legacyVersion: 16,
    description: P2B_AUDIT_R1_HOURLY_STATS_BYOK_TRIGGER_DESC,
    probeApplied: probeP2bHourlyStatsByokTriggerApplied,
    run: () => migrateP2bHourlyStatsByokTrigger(raw),
  };
}
