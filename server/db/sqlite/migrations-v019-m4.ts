import type { DatabaseSync } from 'node:sqlite';

function getTableColumns(raw: DatabaseSync, table: string): Set<string> {
  const rows = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function hasTable(raw: DatabaseSync, table: string): boolean {
  return Boolean(
    raw
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
      )
      .get(table),
  );
}

export const V019_M4_MIGRATION_ID = '0024_v019_m4_settlement_failover';

export function createV019M4MigrationStep(raw: DatabaseSync) {
  return {
    id: V019_M4_MIGRATION_ID,
    legacyVersion: 16,
    description:
      'v0.19 M4: request billing snapshots, 4-tier atomic settlement breakdown, over-auth delta & failover price policy columns',
    probeApplied: (r: DatabaseSync) => hasTable(r, 'request_billing_snapshots'),
    run: () => {
      raw.exec(`
        CREATE TABLE IF NOT EXISTS request_billing_snapshots (
          request_id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          user_id TEXT,
          wallet_member_id TEXT,
          api_key_id TEXT,
          request_model TEXT NOT NULL,
          routable_model TEXT NOT NULL,
          served_channel_id TEXT,
          served_upstream_model TEXT,
          billing_source TEXT NOT NULL DEFAULT 'model_pricing',
          price_version INTEGER NOT NULL DEFAULT 1,
          sale_credits_per_cny REAL NOT NULL DEFAULT 100,
          failover_policy_json TEXT NOT NULL DEFAULT '{}',
          first_quote_credits_micro INTEGER NOT NULL DEFAULT 0,
          authorized_max_credits_micro INTEGER,
          allow_paid_fallback INTEGER NOT NULL DEFAULT 1,
          scoped_promo_deducted_micro_cny INTEGER NOT NULL DEFAULT 0,
          plan_deducted_micro_cny INTEGER NOT NULL DEFAULT 0,
          general_promo_deducted_micro_cny INTEGER NOT NULL DEFAULT 0,
          paid_deducted_micro_cny INTEGER NOT NULL DEFAULT 0,
          total_settled_micro_cny INTEGER NOT NULL DEFAULT 0,
          total_settled_credits_micro INTEGER NOT NULL DEFAULT 0,
          over_auth_delta_credits_micro INTEGER NOT NULL DEFAULT 0,
          scoped_promo_grants_json TEXT NOT NULL DEFAULT '[]',
          subscription_id TEXT,
          status TEXT NOT NULL DEFAULT 'reserved',
          meta_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_req_billing_snap_created
          ON request_billing_snapshots(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_req_billing_snap_wallet
          ON request_billing_snapshots(wallet_member_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_req_billing_snap_channel
          ON request_billing_snapshots(served_channel_id, created_at DESC);
      `);

      const keyCols = getTableColumns(raw, 'api_keys');
      if (!keyCols.has('failover_price_policy_json')) {
        raw.exec(
          "ALTER TABLE api_keys ADD COLUMN failover_price_policy_json TEXT NOT NULL DEFAULT '';",
        );
      }

      const memberCols = getTableColumns(raw, 'members');
      if (!memberCols.has('failover_price_policy_json')) {
        raw.exec(
          "ALTER TABLE members ADD COLUMN failover_price_policy_json TEXT NOT NULL DEFAULT '';",
        );
      }
    },
  };
}
