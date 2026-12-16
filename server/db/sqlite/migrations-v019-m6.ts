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

export const V019_M6_MIGRATION_ID = '0026_v019_m6_calibration';

export function createV019M6MigrationStep(raw: DatabaseSync) {
  return {
    id: V019_M6_MIGRATION_ID,
    legacyVersion: 16,
    description:
      'v0.19 M6: operator-only controlled quota calibration jobs & per-attempt budget reservations',
    probeApplied: (r: DatabaseSync) => hasTable(r, 'channel_calibration_jobs'),
    run: () => {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS channel_calibration_jobs (
          id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          channel_id TEXT NOT NULL,
          pool_key TEXT NOT NULL,
          model TEXT NOT NULL,
          actor_user_id TEXT,
          idempotency_key TEXT UNIQUE,
          confirmed INTEGER NOT NULL DEFAULT 0,
          budget_unit TEXT NOT NULL,
          budget_limit REAL NOT NULL,
          per_request_upper_bound REAL NOT NULL,
          budget_spent REAL NOT NULL DEFAULT 0,
          budget_reserved REAL NOT NULL DEFAULT 0,
          max_requests INTEGER NOT NULL,
          max_tokens_per_request INTEGER NOT NULL,
          completed_requests INTEGER NOT NULL DEFAULT 0,
          stale_reading_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending_confirmation',
          stop_reason TEXT NOT NULL DEFAULT '',
          operator_cost_micro_cny INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          meta_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_cal_jobs_pool_status
          ON channel_calibration_jobs(pool_key, status);
        CREATE INDEX IF NOT EXISTS idx_cal_jobs_channel_created
          ON channel_calibration_jobs(channel_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS channel_calibration_attempts (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          attempt_no INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          reserved_units REAL NOT NULL,
          actual_units REAL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          operator_cost_micro_cny INTEGER NOT NULL DEFAULT 0,
          reading_delta_pct REAL,
          status TEXT NOT NULL DEFAULT 'pending',
          error_summary TEXT NOT NULL DEFAULT '',
          UNIQUE(job_id, attempt_no)
        );
        CREATE INDEX IF NOT EXISTS idx_cal_attempts_job
          ON channel_calibration_attempts(job_id, attempt_no ASC);
      `);
    },
  };
}
