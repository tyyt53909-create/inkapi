import type { DatabaseSync } from 'node:sqlite';

function getTableColumns(raw: DatabaseSync, table: string): Set<string> {
  const rows = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function hasTable(raw: DatabaseSync, table: string): boolean {
  const row = raw
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(table);
  return Boolean(row);
}

export const P2D_HOSTING_PROMO_MIGRATION_ID =
  '0021_p2d_self_hosted_slots_tier_gate_and_scoped_promo';
export const P2D_HOSTING_PROMO_MIGRATION_DESC =
  'p2d-self-hosted-active-user-slots-plan-tier-gate-and-scoped-promo-grants';

export function probeP2dHostingPromoApplied(raw: DatabaseSync): boolean {
  if (!hasTable(raw, 'scoped_promo_grants')) {
    return false;
  }
  const chCols = getTableColumns(raw, 'channels');
  return (
    chCols.has('max_active_users') &&
    chCols.has('active_user_idle_sec') &&
    chCols.has('allowed_plan_codes_json') &&
    chCols.has('allow_payg_access') &&
    chCols.has('speed_tier')
  );
}

export function runP2dHostingPromoMigration(raw: DatabaseSync): void {
  const chCols = getTableColumns(raw, 'channels');
  if (!chCols.has('max_active_users')) {
    raw.exec('ALTER TABLE channels ADD COLUMN max_active_users INTEGER;');
  }
  if (!chCols.has('active_user_idle_sec')) {
    raw.exec(
      'ALTER TABLE channels ADD COLUMN active_user_idle_sec INTEGER NOT NULL DEFAULT 600;',
    );
  }
  if (!chCols.has('allowed_plan_codes_json')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN allowed_plan_codes_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
  if (!chCols.has('allow_payg_access')) {
    raw.exec(
      'ALTER TABLE channels ADD COLUMN allow_payg_access INTEGER NOT NULL DEFAULT 1;',
    );
  }
  if (!chCols.has('speed_tier')) {
    raw.exec(
      "ALTER TABLE channels ADD COLUMN speed_tier TEXT NOT NULL DEFAULT 'standard';",
    );
  }

  raw.exec(`
    CREATE TABLE IF NOT EXISTS scoped_promo_grants (
      id TEXT PRIMARY KEY,
      issuer_merchant_id TEXT NOT NULL DEFAULT 'mch_platform',
      user_id TEXT NOT NULL,
      wallet_member_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      source_kind TEXT NOT NULL DEFAULT 'promo_campaign',
      total_micro_cny INTEGER NOT NULL,
      used_micro_cny INTEGER NOT NULL DEFAULT 0,
      allowed_models_json TEXT NOT NULL DEFAULT '[]',
      allowed_channel_groups_json TEXT NOT NULL DEFAULT '[]',
      bypass_plan_gate INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      created_by_user_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_scoped_promo_user_status
      ON scoped_promo_grants(user_id, status, expires_at);

    CREATE INDEX IF NOT EXISTS idx_scoped_promo_wallet_status
      ON scoped_promo_grants(wallet_member_id, status, expires_at);
  `);
}

export function createP2dHostingPromoMigrationStep(raw: DatabaseSync) {
  return {
    id: P2D_HOSTING_PROMO_MIGRATION_ID,
    legacyVersion: 16,
    description: P2D_HOSTING_PROMO_MIGRATION_DESC,
    probeApplied: probeP2dHostingPromoApplied,
    run: () => runP2dHostingPromoMigration(raw),
  };
}
