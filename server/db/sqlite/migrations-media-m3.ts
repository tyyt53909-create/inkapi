import type { DatabaseSync } from 'node:sqlite';
import { hasTable } from './migration-helpers.js';

export const MEDIA_M3_MIGRATION_ID = '0028_media_m3_holds_settlement';

export function createMediaM3MigrationStep(raw: DatabaseSync) {
  return {
    id: MEDIA_M3_MIGRATION_ID,
    legacyVersion: 16,
    description:
      'media M3: 4-tier media_holds allocation table & permanent media_settlement_receipts deduplication ledger',
    probeApplied: (r: DatabaseSync) =>
      hasTable(r, 'media_holds') && hasTable(r, 'media_settlement_receipts'),
    run: () => {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS media_holds (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          tier TEXT NOT NULL,
          user_id TEXT,
          wallet_member_id TEXT,
          api_key_id TEXT,
          grant_id TEXT,
          subscription_id TEXT,
          authorized_at INTEGER NOT NULL,
          reserved_micro_cny INTEGER NOT NULL CHECK(reserved_micro_cny >= 0),
          settled_micro_cny INTEGER NOT NULL DEFAULT 0 CHECK(settled_micro_cny >= 0),
          released_micro_cny INTEGER NOT NULL DEFAULT 0 CHECK(released_micro_cny >= 0),
          reserved_credits_micro INTEGER NOT NULL CHECK(reserved_credits_micro >= 0),
          settled_credits_micro INTEGER NOT NULL DEFAULT 0 CHECK(settled_credits_micro >= 0),
          released_credits_micro INTEGER NOT NULL DEFAULT 0 CHECK(released_credits_micro >= 0),
          status TEXT NOT NULL DEFAULT 'active',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          CHECK(settled_micro_cny + released_micro_cny <= reserved_micro_cny),
          CHECK(settled_credits_micro + released_credits_micro <= reserved_credits_micro),
          UNIQUE(task_id, seq)
        );
        CREATE INDEX IF NOT EXISTS idx_media_holds_task
          ON media_holds(task_id, seq ASC);
        CREATE INDEX IF NOT EXISTS idx_media_holds_wallet_active
          ON media_holds(wallet_member_id, status, tier);
        CREATE INDEX IF NOT EXISTS idx_media_holds_key_active
          ON media_holds(api_key_id, status);
        CREATE INDEX IF NOT EXISTS idx_media_holds_sub_active
          ON media_holds(subscription_id, status);
        CREATE INDEX IF NOT EXISTS idx_media_holds_grant_active
          ON media_holds(grant_id, status);

        CREATE TABLE IF NOT EXISTS media_settlement_receipts (
          task_id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL UNIQUE,
          terminal_kind TEXT NOT NULL,
          settled_micro_cny INTEGER NOT NULL DEFAULT 0 CHECK(settled_micro_cny >= 0),
          settled_credits_micro INTEGER NOT NULL DEFAULT 0 CHECK(settled_credits_micro >= 0),
          released_micro_cny INTEGER NOT NULL DEFAULT 0 CHECK(released_micro_cny >= 0),
          released_credits_micro INTEGER NOT NULL DEFAULT 0 CHECK(released_credits_micro >= 0),
          over_auth_delta_credits_micro INTEGER NOT NULL DEFAULT 0 CHECK(over_auth_delta_credits_micro >= 0),
          purchase_cost_micro_cny INTEGER,
          late_bill_variance_credits_micro INTEGER NOT NULL DEFAULT 0,
          variance_reason TEXT NOT NULL DEFAULT '',
          breakdown_json TEXT NOT NULL DEFAULT '{}',
          settled_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_media_receipts_settled_at
          ON media_settlement_receipts(settled_at DESC);
      `);
    },
  };
}
