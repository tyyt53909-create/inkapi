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

export const P2C_PAYMENTS_WITHDRAWALS_MIGRATION_ID =
  '0020_p2c_payments_three_bucket_withdrawals';
export const P2C_PAYMENTS_WITHDRAWALS_MIGRATION_DESC =
  'p2c-three-bucket-anti-arbitrage-ledger-and-merchant-withdrawals';

export function probeP2cPaymentsWithdrawalsApplied(raw: DatabaseSync): boolean {
  if (!hasTable(raw, 'withdrawal_requests')) {
    return false;
  }
  const memberCols = getTableColumns(raw, 'members');
  const holdCols = getTableColumns(raw, 'settlement_holds');
  const redeemCols = getTableColumns(raw, 'redeem_codes');
  return (
    memberCols.has('promo_credit_cny') &&
    memberCols.has('promo_used_cny') &&
    memberCols.has('withdrawable_earned_cny') &&
    memberCols.has('withdrawal_locked_cny') &&
    holdCols.has('withdrawable_eligible') &&
    holdCols.has('withdrawable_amount_cny') &&
    holdCols.has('funding_source') &&
    redeemCols.has('funding_bucket')
  );
}

export function runP2cPaymentsWithdrawalsMigration(raw: DatabaseSync): void {
  const memberCols = getTableColumns(raw, 'members');
  if (!memberCols.has('promo_credit_cny')) {
    raw.exec(
      'ALTER TABLE members ADD COLUMN promo_credit_cny REAL NOT NULL DEFAULT 0;',
    );
  }
  if (!memberCols.has('promo_used_cny')) {
    raw.exec(
      'ALTER TABLE members ADD COLUMN promo_used_cny REAL NOT NULL DEFAULT 0;',
    );
  }
  if (!memberCols.has('withdrawable_earned_cny')) {
    raw.exec(
      'ALTER TABLE members ADD COLUMN withdrawable_earned_cny REAL NOT NULL DEFAULT 0;',
    );
  }
  if (!memberCols.has('withdrawal_locked_cny')) {
    raw.exec(
      'ALTER TABLE members ADD COLUMN withdrawal_locked_cny REAL NOT NULL DEFAULT 0;',
    );
  }

  const holdCols = getTableColumns(raw, 'settlement_holds');
  if (!holdCols.has('withdrawable_eligible')) {
    raw.exec(
      'ALTER TABLE settlement_holds ADD COLUMN withdrawable_eligible INTEGER NOT NULL DEFAULT 0;',
    );
  }
  if (!holdCols.has('withdrawable_amount_cny')) {
    raw.exec(
      'ALTER TABLE settlement_holds ADD COLUMN withdrawable_amount_cny REAL NOT NULL DEFAULT 0;',
    );
  }
  if (!holdCols.has('funding_source')) {
    raw.exec(
      "ALTER TABLE settlement_holds ADD COLUMN funding_source TEXT NOT NULL DEFAULT 'paid_cn';",
    );
  }

  const redeemCols = getTableColumns(raw, 'redeem_codes');
  if (!redeemCols.has('funding_bucket')) {
    raw.exec(
      "ALTER TABLE redeem_codes ADD COLUMN funding_bucket TEXT NOT NULL DEFAULT 'promo';",
    );
  }

  raw.exec(`
    CREATE TABLE IF NOT EXISTS withdrawal_requests (
      id TEXT PRIMARY KEY,
      merchant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      wallet_member_id TEXT NOT NULL,
      amount_micro_cny INTEGER NOT NULL,
      fee_micro_cny INTEGER NOT NULL DEFAULT 0,
      net_payout_micro_cny INTEGER NOT NULL,
      payout_method TEXT NOT NULL,
      payout_account_enc TEXT NOT NULL,
      payout_account_masked TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending_review',
      risk_snapshot_json TEXT NOT NULL DEFAULT '{}',
      external_payout_ref TEXT NOT NULL DEFAULT '',
      reviewer_user_id TEXT,
      review_note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      reviewed_at INTEGER,
      paid_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_merchant_created
      ON withdrawal_requests(merchant_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_status_created
      ON withdrawal_requests(status, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_wallet_created
      ON withdrawal_requests(wallet_member_id, created_at DESC);
  `);
}

export function createP2cPaymentsWithdrawalsMigrationStep(raw: DatabaseSync) {
  return {
    id: P2C_PAYMENTS_WITHDRAWALS_MIGRATION_ID,
    legacyVersion: 16,
    description: P2C_PAYMENTS_WITHDRAWALS_MIGRATION_DESC,
    probeApplied: probeP2cPaymentsWithdrawalsApplied,
    run: () => runP2cPaymentsWithdrawalsMigration(raw),
  };
}
