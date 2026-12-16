import type { DatabaseSync } from 'node:sqlite';

export const V019_M3_MIGRATION_ID = '0023_v019_m3_channel_cost_shadow';
export const V019_M3_LEGACY_VERSION = 16;
export const V019_M3_MIGRATION_DESCRIPTION =
  'v0.19-m3-channel-cost-adapters-shadow-billing-and-anomalies';

function getCols(raw: DatabaseSync, table: string): Set<string> {
  const rows = raw
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name?: string }>;
  return new Set(rows.map((r) => String(r.name ?? '')));
}

function hasTable(raw: DatabaseSync, table: string): boolean {
  const row = raw
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(table) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

export function probeV019M3MigrationApplied(raw: DatabaseSync): boolean {
  const chCols = getCols(raw, 'channels');
  return (
    chCols.has('cost_billing_config_json') &&
    chCols.has('cost_billing_status') &&
    hasTable(raw, 'channel_cost_records') &&
    hasTable(raw, 'channel_cost_anomalies')
  );
}

export function runV019M3Migration(raw: DatabaseSync): void {
  const chCols = getCols(raw, 'channels');
  if (!chCols.has('cost_billing_config_json')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN cost_billing_config_json TEXT NOT NULL DEFAULT '{}';",
    );
  }
  if (!chCols.has('cost_billing_status')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN cost_billing_status TEXT NOT NULL DEFAULT 'unconfigured';",
    );
  }

  raw.exec(`
    CREATE TABLE IF NOT EXISTS channel_cost_records (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      request_id TEXT NOT NULL,
      attempt_no INTEGER NOT NULL DEFAULT 1,
      channel_id TEXT NOT NULL,
      request_model TEXT NOT NULL,
      upstream_model TEXT NOT NULL,
      stream INTEGER NOT NULL DEFAULT 0,
      upstream_request_id TEXT,
      billing_source TEXT NOT NULL,
      cost_state TEXT NOT NULL,
      price_version INTEGER NOT NULL DEFAULT 1,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      upstream_unit TEXT NOT NULL DEFAULT 'USD',
      upstream_raw_cost REAL,
      purchase_fx_cny_per_unit REAL NOT NULL DEFAULT 7.2,
      standardized_cost_micro_cny INTEGER,
      sale_multiplier REAL NOT NULL DEFAULT 1,
      sale_credits_per_cny REAL NOT NULL DEFAULT 100,
      shadow_sale_credits_micro INTEGER,
      legacy_billed_micro_cny INTEGER NOT NULL DEFAULT 0,
      reconciled_once INTEGER NOT NULL DEFAULT 0,
      lookup_attempts INTEGER NOT NULL DEFAULT 0,
      next_lookup_at INTEGER,
      anomaly_flag TEXT,
      anomaly_reason TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      UNIQUE(request_id, attempt_no)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_cost_records_channel_time
      ON channel_cost_records(channel_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_channel_cost_records_pending
      ON channel_cost_records(cost_state, next_lookup_at);
    CREATE INDEX IF NOT EXISTS idx_channel_cost_records_upstream_req
      ON channel_cost_records(upstream_request_id);

    CREATE TABLE IF NOT EXISTS channel_cost_anomalies (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      channel_id TEXT NOT NULL,
      request_id TEXT,
      upstream_model TEXT NOT NULL,
      baseline_unit_cost_micro_cny INTEGER NOT NULL,
      observed_unit_cost_micro_cny INTEGER NOT NULL,
      change_pct REAL NOT NULL,
      action TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_channel_cost_anomalies_channel_time
      ON channel_cost_anomalies(channel_id, created_at DESC);
  `);
}

export function createV019M3MigrationStep(raw: DatabaseSync) {
  return {
    id: V019_M3_MIGRATION_ID,
    legacyVersion: V019_M3_LEGACY_VERSION,
    description: V019_M3_MIGRATION_DESCRIPTION,
    probeApplied: probeV019M3MigrationApplied,
    run: () => runV019M3Migration(raw),
  };
}
