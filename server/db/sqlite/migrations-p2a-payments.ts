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

export const P2A_PAYMENTS_MIGRATION_ID =
  '0013_p2a_payments_and_high_entropy_codes';
export const P2A_PAYMENTS_LEGACY_VERSION = 13;
export const P2A_PAYMENTS_MIGRATION_DESCRIPTION =
  'p2a-l1-payments-refunds-reconciliation-and-high-entropy-codes';

export function probeP2aPaymentsMigrationApplied(raw: DatabaseSync): boolean {
  if (
    !hasTable(raw, 'payment_orders') ||
    !hasTable(raw, 'payment_refunds') ||
    !hasTable(raw, 'reconciliation_runs')
  ) {
    return false;
  }
  const redeemCols = getTableColumns(raw, 'redeem_codes');
  return redeemCols.has('code_hash') && redeemCols.has('code_prefix');
}

export function runP2aPaymentsMigration(raw: DatabaseSync): void {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS payment_orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      wallet_member_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      channel_method TEXT NOT NULL,
      order_kind TEXT NOT NULL DEFAULT 'topup',
      plan_code TEXT,
      external_txn_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      amount_micro_cny INTEGER NOT NULL,
      bonus_micro_cny INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'CNY',
      original_amount_minor INTEGER NOT NULL DEFAULT 0,
      fx_rate_micro INTEGER NOT NULL DEFAULT 1000000,
      paid_amount_micro_cny INTEGER NOT NULL DEFAULT 0,
      raw_meta_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      paid_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_orders_provider_ext_txn
      ON payment_orders(provider, external_txn_id)
      WHERE external_txn_id IS NOT NULL AND external_txn_id <> '';

    CREATE INDEX IF NOT EXISTS idx_payment_orders_user_created
      ON payment_orders(user_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_payment_orders_status_created
      ON payment_orders(status, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_payment_orders_provider_status
      ON payment_orders(provider, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS payment_refunds (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      external_refund_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'refund',
      refund_micro_cny INTEGER NOT NULL,
      bonus_clawback_micro_cny INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'settled',
      reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      settled_at INTEGER
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_refunds_provider_ext
      ON payment_refunds(provider, external_refund_id);

    CREATE INDEX IF NOT EXISTS idx_payment_refunds_order
      ON payment_refunds(order_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS reconciliation_runs (
      id TEXT PRIMARY KEY,
      checked_at INTEGER NOT NULL,
      ledger_zero_sum_ok INTEGER NOT NULL,
      wallet_invariant_ok INTEGER NOT NULL,
      payment_ledger_match_ok INTEGER NOT NULL,
      diff_micro_cny INTEGER NOT NULL DEFAULT 0,
      details_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE INDEX IF NOT EXISTS idx_reconciliation_runs_checked_at
      ON reconciliation_runs(checked_at DESC);
  `);

  const redeemCols = getTableColumns(raw, 'redeem_codes');
  if (!redeemCols.has('code_hash')) {
    raw.exec('ALTER TABLE redeem_codes ADD COLUMN code_hash TEXT;');
  }
  if (!redeemCols.has('code_prefix')) {
    raw.exec(
      "ALTER TABLE redeem_codes ADD COLUMN code_prefix TEXT NOT NULL DEFAULT '';",
    );
  }

  raw.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_redeem_codes_hash
      ON redeem_codes(code_hash)
      WHERE code_hash IS NOT NULL AND code_hash <> '';

    CREATE INDEX IF NOT EXISTS idx_redeem_usages_wallet
      ON redeem_code_usages(code_id, wallet_member_id);
  `);
}
