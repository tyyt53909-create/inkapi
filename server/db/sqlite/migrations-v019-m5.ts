import type { DatabaseSync } from 'node:sqlite';

function hasTable(raw: DatabaseSync, table: string): boolean {
  return Boolean(
    raw
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
      )
      .get(table),
  );
}

export const V019_M5_MIGRATION_ID = '0025_v019_m5_quota_estimator';

export function createV019M5MigrationStep(raw: DatabaseSync) {
  return {
    id: V019_M5_MIGRATION_ID,
    legacyVersion: 16,
    description:
      'v0.19 M5: pre-rounding raw quota observations & shared-pool bindings for natural-sampling remaining quota estimation',
    probeApplied: (r: DatabaseSync) => hasTable(r, 'channel_quota_observations'),
    run: () => {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS channel_quota_observations (
          id TEXT PRIMARY KEY,
          observed_at INTEGER NOT NULL,
          channel_id TEXT NOT NULL,
          pool_key TEXT NOT NULL,
          shared_group_known INTEGER NOT NULL DEFAULT 0,
          key_fingerprint TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT 'unknown',
          window_type TEXT NOT NULL,
          value_kind TEXT NOT NULL DEFAULT 'used_pct',
          raw_used_pct REAL,
          raw_remaining_pct REAL,
          raw_used_amount REAL,
          raw_limit_amount REAL,
          raw_unit TEXT NOT NULL DEFAULT 'pct',
          precision_decimals INTEGER NOT NULL DEFAULT 0,
          period_key TEXT NOT NULL DEFAULT '',
          resets_at INTEGER,
          last_success_at INTEGER,
          sync_ok INTEGER NOT NULL DEFAULT 1,
          error_summary TEXT NOT NULL DEFAULT '',
          sample_origin TEXT NOT NULL DEFAULT 'natural',
          meta_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_quota_obs_channel_win_time
          ON channel_quota_observations(channel_id, window_type, observed_at ASC);
        CREATE INDEX IF NOT EXISTS idx_quota_obs_pool_win_time
          ON channel_quota_observations(pool_key, window_type, observed_at ASC);
        CREATE INDEX IF NOT EXISTS idx_quota_obs_observed_at
          ON channel_quota_observations(observed_at DESC);

        CREATE TABLE IF NOT EXISTS channel_quota_pool_bindings (
          channel_id TEXT PRIMARY KEY,
          shared_pool_id TEXT NOT NULL,
          key_sharing_mode TEXT NOT NULL DEFAULT 'unknown',
          updated_at INTEGER NOT NULL
        );
      `);
    },
  };
}
