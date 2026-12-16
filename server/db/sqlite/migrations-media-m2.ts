import type { DatabaseSync } from 'node:sqlite';
import { hasTable } from './migration-helpers.js';

export const MEDIA_M2_MIGRATION_ID = '0027_media_m2_tasks_assets';

export function createMediaM2MigrationStep(raw: DatabaseSync) {
  return {
    id: MEDIA_M2_MIGRATION_ID,
    legacyVersion: 16,
    description:
      'media M2: channel media profiles, async tasks with profile snapshot, attempts, private assets & append-only events',
    probeApplied: (r: DatabaseSync) =>
      hasTable(r, 'media_profiles') &&
      hasTable(r, 'media_tasks') &&
      hasTable(r, 'media_attempts') &&
      hasTable(r, 'media_assets') &&
      hasTable(r, 'media_events'),
    run: () => {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS media_profiles (
          id TEXT PRIMARY KEY,
          version INTEGER NOT NULL DEFAULT 1,
          channel_id TEXT NOT NULL,
          entry_model TEXT NOT NULL,
          upstream_model TEXT NOT NULL,
          operation TEXT NOT NULL,
          adapter_id TEXT NOT NULL,
          credential_group TEXT NOT NULL DEFAULT 'default',
          enabled INTEGER NOT NULL DEFAULT 0,
          verified_at INTEGER,
          config_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_media_profiles_channel_op
          ON media_profiles(channel_id, operation, enabled);
        CREATE INDEX IF NOT EXISTS idx_media_profiles_model_op
          ON media_profiles(entry_model, operation, enabled);

        CREATE TABLE IF NOT EXISTS media_tasks (
          id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL UNIQUE,
          principal_scope TEXT NOT NULL,
          idempotency_hash TEXT NOT NULL,
          request_digest TEXT NOT NULL,
          owner_user_id TEXT,
          api_key_id TEXT,
          wallet_member_id TEXT,
          channel_id TEXT NOT NULL,
          profile_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          delivery_mode TEXT NOT NULL,
          execution_strategy TEXT NOT NULL,
          raw_requested_model TEXT NOT NULL,
          resolved_model TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'queued',
          version INTEGER NOT NULL DEFAULT 1,
          lease_owner TEXT,
          lease_token INTEGER NOT NULL DEFAULT 0,
          lease_until INTEGER,
          next_run_at INTEGER NOT NULL,
          deadline_at INTEGER NOT NULL,
          hold_expires_at INTEGER NOT NULL,
          cancel_requested_at INTEGER,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          poll_count INTEGER NOT NULL DEFAULT 0,
          collect_retry_count INTEGER NOT NULL DEFAULT 0,
          progress_pct INTEGER,
          profile_snapshot_json TEXT NOT NULL,
          encrypted_payload TEXT NOT NULL DEFAULT '',
          parent_task_id TEXT,
          error_code TEXT NOT NULL DEFAULT '',
          error_message TEXT NOT NULL DEFAULT '',
          auth_mode TEXT NOT NULL DEFAULT 'test_stub',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          completed_at INTEGER,
          UNIQUE(principal_scope, idempotency_hash)
        );
        CREATE INDEX IF NOT EXISTS idx_media_tasks_due
          ON media_tasks(status, next_run_at);
        CREATE INDEX IF NOT EXISTS idx_media_tasks_owner_created
          ON media_tasks(owner_user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_media_tasks_key_created
          ON media_tasks(api_key_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_media_tasks_channel_status
          ON media_tasks(channel_id, status);

        CREATE TABLE IF NOT EXISTS media_attempts (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          attempt_no INTEGER NOT NULL,
          channel_id TEXT NOT NULL,
          upstream_model TEXT NOT NULL,
          adapter_id TEXT NOT NULL,
          trusted_instance TEXT NOT NULL DEFAULT '',
          credential_ref TEXT NOT NULL DEFAULT '',
          state TEXT NOT NULL DEFAULT 'sending',
          send_started_at INTEGER NOT NULL,
          accepted_at INTEGER,
          upstream_task_id TEXT,
          upstream_request_id TEXT,
          acceptance_evidence_json TEXT NOT NULL DEFAULT '{}',
          cost_evidence_json TEXT NOT NULL DEFAULT '{}',
          error_code TEXT NOT NULL DEFAULT '',
          error_summary TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(task_id, attempt_no)
        );
        CREATE INDEX IF NOT EXISTS idx_media_attempts_task
          ON media_attempts(task_id, attempt_no ASC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_media_attempts_remote_unique
          ON media_attempts(trusted_instance, credential_ref, upstream_task_id)
          WHERE upstream_task_id IS NOT NULL AND upstream_task_id <> '';

        CREATE TABLE IF NOT EXISTS media_assets (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          owner_user_id TEXT,
          api_key_id TEXT,
          principal_scope TEXT NOT NULL,
          role TEXT NOT NULL,
          seq INTEGER NOT NULL,
          object_key TEXT NOT NULL UNIQUE,
          mime_type TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          width INTEGER,
          height INTEGER,
          sha256 TEXT NOT NULL,
          visibility TEXT NOT NULL DEFAULT 'staging',
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(task_id, role, seq)
        );
        CREATE INDEX IF NOT EXISTS idx_media_assets_task_role
          ON media_assets(task_id, role, seq ASC);
        CREATE INDEX IF NOT EXISTS idx_media_assets_expires
          ON media_assets(visibility, expires_at);

        CREATE TABLE IF NOT EXISTS media_events (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          event_key TEXT NOT NULL UNIQUE,
          event_type TEXT NOT NULL,
          source TEXT NOT NULL,
          task_version INTEGER NOT NULL,
          from_status TEXT,
          to_status TEXT,
          reason TEXT NOT NULL DEFAULT '',
          meta_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_media_events_task_created
          ON media_events(task_id, created_at ASC);
      `);
    },
  };
}
