import { PaymentRepository } from '../../db/payment-repo.js';
import { toMicroCnyInt } from '../../db/repositories.js';
import type { FlashDatabase } from '../../db/sqlite.js';
import type { AlertNotifier } from '../notifier.js';
import type { ReconciliationRunRecord } from './types.js';

export interface WalletMismatchDetail {
  walletMemberId: string;
  walletSpendableMicro: number;
  ledgerSumMicro: number;
  diffMicro: number;
}

export interface ReconciliationCheckResult {
  run: ReconciliationRunRecord;
  allOk: boolean;
  ledgerSumMicro: number;
  walletMismatches: WalletMismatchDetail[];
  expectedNetPaymentMicro: number;
  actualPaymentLedgerMicro: number;
  paymentLedgerDiffMicro: number;
}

export interface ReconciliationMetricsSnapshot {
  hasRun: boolean;
  ok: boolean;
  diffMicroCny: number;
  lastRunSeconds: number;
}

const PAYMENT_LEDGER_KINDS_SQL =
  "('payment_topup', 'payment_bonus', 'payment_refund', 'payment_dispute')";

/**
 * Hourly double-entry trial-balance sentinel.
 * Checks three hard financial invariants in integer micro-CNY:
 * 1. Global ledger zero-sum: SUM(ledger_entries) === 0
 * 2. Bounded wallet parity: spendable(member) === SUM(wallet ledger_entries)
 * 3. Payment parity: SUM(paid orders + bonus - settled refunds/clawbacks) === SUM(payment ledger_entries)
 */
export function runLedgerReconciliationCheck(params: {
  db: FlashDatabase;
  notifier?: AlertNotifier;
  actorUserId?: string | null;
  trigger?: 'scheduled' | 'manual';
  now?: number;
}): ReconciliationCheckResult {
  const { db, notifier } = params;
  const now =
    typeof params.now === 'number' && Number.isFinite(params.now)
      ? Math.floor(params.now)
      : Date.now();
  const paymentRepo = new PaymentRepository(db);

  // Invariant 1: Global ledger entries strict zero-sum in micro-CNY
  const ledgerRows = db.raw
    .prepare('SELECT amount_cny FROM ledger_entries')
    .all() as Array<{ amount_cny: number }>;
  let ledgerSumMicro = 0;
  for (const row of ledgerRows) {
    ledgerSumMicro += toMicroCnyInt(Number(row.amount_cny ?? 0));
  }
  const ledgerZeroSumOk = ledgerSumMicro === 0;

  // Invariant 2: Bounded wallet spendable === wallet ledger micro-CNY sum
  const memberRows = db.raw
    .prepare(
      `SELECT id, total_cost_limit_cny, earned_cny, used_cost_cny, locked_cny,
              withdrawal_locked_cny, withdrawable_earned_cny
       FROM members`,
    )
    .all() as Array<{
    id: string;
    total_cost_limit_cny: number | null;
    earned_cny: number;
    used_cost_cny: number;
    locked_cny: number;
    withdrawal_locked_cny?: number;
    withdrawable_earned_cny?: number;
  }>;

  const walletLedgerRows = db.raw
    .prepare(
      `SELECT account_id, amount_cny
       FROM ledger_entries
       WHERE account_type = 'wallet'`,
    )
    .all() as Array<{ account_id: string; amount_cny: number }>;

  const walletLedgerSums = new Map<string, number>();
  for (const row of walletLedgerRows) {
    const id = String(row.account_id);
    walletLedgerSums.set(
      id,
      (walletLedgerSums.get(id) ?? 0) + toMicroCnyInt(Number(row.amount_cny ?? 0)),
    );
  }

  const walletMismatches: WalletMismatchDetail[] = [];
  const knownBoundedIds = new Set<string>();
  const knownUnlimitedIds = new Set<string>();
  let walletAbsDiffMicro = 0;
  let totalMemberWithdrawalLockedMicro = 0;

  for (const m of memberRows) {
    const id = String(m.id);
    const withdrawalLockedMicro = toMicroCnyInt(
      Number(m.withdrawal_locked_cny ?? 0),
    );
    totalMemberWithdrawalLockedMicro += withdrawalLockedMicro;
    if (
      m.total_cost_limit_cny === null ||
      m.total_cost_limit_cny === undefined
    ) {
      knownUnlimitedIds.add(id);
      continue;
    }
    knownBoundedIds.add(id);
    const spendableMicro =
      toMicroCnyInt(Number(m.total_cost_limit_cny)) +
      toMicroCnyInt(Number(m.earned_cny ?? 0)) -
      toMicroCnyInt(Number(m.used_cost_cny ?? 0)) -
      toMicroCnyInt(Number(m.locked_cny ?? 0)) -
      withdrawalLockedMicro;
    const ledgerMicro = walletLedgerSums.get(id) ?? 0;
    const diffMicro = spendableMicro - ledgerMicro;
    if (diffMicro !== 0) {
      walletAbsDiffMicro += Math.abs(diffMicro);
      walletMismatches.push({
        walletMemberId: id,
        walletSpendableMicro: spendableMicro,
        ledgerSumMicro: ledgerMicro,
        diffMicro,
      });
    }
    const withdrawableMicro = toMicroCnyInt(
      Number(m.withdrawable_earned_cny ?? 0),
    );
    if (withdrawableMicro < 0 || withdrawableMicro > Math.max(0, spendableMicro)) {
      const overflow =
        withdrawableMicro < 0
          ? Math.abs(withdrawableMicro)
          : withdrawableMicro - Math.max(0, spendableMicro);
      walletAbsDiffMicro += overflow;
      walletMismatches.push({
        walletMemberId: `${id}:withdrawable_bounds`,
        walletSpendableMicro: Math.max(0, spendableMicro),
        ledgerSumMicro: withdrawableMicro,
        diffMicro: Math.max(0, spendableMicro) - withdrawableMicro,
      });
    }
  }

  // Also flag non-zero wallet ledger accounts that do not map to any known member
  for (const [accountId, ledgerMicro] of walletLedgerSums.entries()) {
    if (knownBoundedIds.has(accountId) || knownUnlimitedIds.has(accountId)) {
      continue;
    }
    if (ledgerMicro !== 0) {
      walletAbsDiffMicro += Math.abs(ledgerMicro);
      walletMismatches.push({
        walletMemberId: accountId,
        walletSpendableMicro: 0,
        ledgerSumMicro: ledgerMicro,
        diffMicro: -ledgerMicro,
      });
    }
  }

  // Invariant 2b (Phase 2B): Organization wallet parity (`org_wallet:<orgId>`)
  let orgWalletsChecked = 0;
  const hasOrgsTable = Boolean(
    db.raw
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'organizations' LIMIT 1",
      )
      .get(),
  );
  if (hasOrgsTable) {
    const orgRows = db.raw
      .prepare('SELECT id, wallet_balance_micro_cny FROM organizations')
      .all() as Array<{ id: string; wallet_balance_micro_cny: number }>;
    const orgLedgerRows = db.raw
      .prepare(
        `SELECT account_id, amount_cny
         FROM ledger_entries
         WHERE account_type = 'org_wallet'`,
      )
      .all() as Array<{ account_id: string; amount_cny: number }>;
    const orgLedgerSums = new Map<string, number>();
    for (const row of orgLedgerRows) {
      const id = String(row.account_id);
      orgLedgerSums.set(
        id,
        (orgLedgerSums.get(id) ?? 0) +
          toMicroCnyInt(Number(row.amount_cny ?? 0)),
      );
    }
    const knownOrgIds = new Set<string>();
    for (const o of orgRows) {
      const id = String(o.id);
      knownOrgIds.add(id);
      orgWalletsChecked += 1;
      const balanceMicro = Math.trunc(Number(o.wallet_balance_micro_cny ?? 0));
      const ledgerMicro = orgLedgerSums.get(id) ?? 0;
      const diffMicro = balanceMicro - ledgerMicro;
      if (diffMicro !== 0) {
        walletAbsDiffMicro += Math.abs(diffMicro);
        walletMismatches.push({
          walletMemberId: `org_wallet:${id}`,
          walletSpendableMicro: balanceMicro,
          ledgerSumMicro: ledgerMicro,
          diffMicro,
        });
      }
    }
    for (const [accountId, ledgerMicro] of orgLedgerSums.entries()) {
      if (knownOrgIds.has(accountId)) continue;
      if (ledgerMicro !== 0) {
        walletAbsDiffMicro += Math.abs(ledgerMicro);
        walletMismatches.push({
          walletMemberId: `org_wallet:${accountId}`,
          walletSpendableMicro: 0,
          ledgerSumMicro: ledgerMicro,
          diffMicro: -ledgerMicro,
        });
      }
    }
  }

  // Invariant 2c: Merchant withdrawal pending ledger parity
  const withdrawalPendingRows = db.raw
    .prepare(
      `SELECT amount_cny
       FROM ledger_entries
       WHERE account_type = 'merchant_withdrawal_pending'`,
    )
    .all() as Array<{ amount_cny: number }>;
  let withdrawalPendingLedgerMicro = 0;
  for (const row of withdrawalPendingRows) {
    withdrawalPendingLedgerMicro += toMicroCnyInt(Number(row.amount_cny ?? 0));
  }
  const withdrawalPendingDiffMicro =
    totalMemberWithdrawalLockedMicro - withdrawalPendingLedgerMicro;
  if (withdrawalPendingDiffMicro !== 0) {
    walletAbsDiffMicro += Math.abs(withdrawalPendingDiffMicro);
    walletMismatches.push({
      walletMemberId: 'merchant_withdrawal_pending:global',
      walletSpendableMicro: totalMemberWithdrawalLockedMicro,
      ledgerSumMicro: withdrawalPendingLedgerMicro,
      diffMicro: withdrawalPendingDiffMicro,
    });
  }

  const walletInvariantOk = walletMismatches.length === 0;

  // Invariant 3: Paid payment_orders net of payment_refunds === payment ledger entries
  const orderAgg = db.raw
    .prepare(
      `SELECT
        COALESCE(SUM(paid_amount_micro_cny + bonus_micro_cny), 0) AS gross_micro
       FROM payment_orders
       WHERE status IN ('paid', 'refunded', 'disputed')`,
    )
    .get() as { gross_micro?: number } | undefined;

  const refundAgg = db.raw
    .prepare(
      `SELECT
        COALESCE(SUM(refund_micro_cny + bonus_clawback_micro_cny), 0) AS reversed_micro
       FROM payment_refunds
       WHERE status = 'settled'`,
    )
    .get() as { reversed_micro?: number } | undefined;

  const grossPaidMicro = Math.trunc(Number(orderAgg?.gross_micro ?? 0));
  const settledRefundMicro = Math.trunc(Number(refundAgg?.reversed_micro ?? 0));
  const expectedNetPaymentMicro = grossPaidMicro - settledRefundMicro;

  const paymentLedgerRows = db.raw
    .prepare(
      `SELECT amount_cny
       FROM ledger_entries
       WHERE account_type = 'wallet'
         AND kind IN ${PAYMENT_LEDGER_KINDS_SQL}`,
    )
    .all() as Array<{ amount_cny: number }>;
  let actualPaymentLedgerMicro = 0;
  for (const row of paymentLedgerRows) {
    actualPaymentLedgerMicro += toMicroCnyInt(Number(row.amount_cny ?? 0));
  }

  const paymentLedgerDiffMicro =
    expectedNetPaymentMicro - actualPaymentLedgerMicro;
  const paymentLedgerMatchOk = paymentLedgerDiffMicro === 0;

  const totalDiffMicro =
    Math.abs(ledgerSumMicro) +
    walletAbsDiffMicro +
    Math.abs(paymentLedgerDiffMicro);
  const allOk = ledgerZeroSumOk && walletInvariantOk && paymentLedgerMatchOk;

  const details: Record<string, unknown> = {
    trigger: params.trigger ?? 'scheduled',
    ledgerEntriesChecked: ledgerRows.length,
    ledgerSumMicro,
    boundedWalletsChecked: knownBoundedIds.size,
    orgWalletsChecked,
    walletMismatchCount: walletMismatches.length,
    walletMismatches: walletMismatches.slice(0, 20),
    grossPaidMicro,
    settledRefundMicro,
    expectedNetPaymentMicro,
    actualPaymentLedgerMicro,
    paymentLedgerDiffMicro,
  };

  const run = paymentRepo.insertReconciliationRun({
    checkedAt: now,
    ledgerZeroSumOk,
    walletInvariantOk,
    paymentLedgerMatchOk,
    diffMicroCny: totalDiffMicro,
    details,
  });

  if (!allOk) {
    db.recordSecurityAudit({
      actorUserId: params.actorUserId ?? null,
      action: 'reconciliation_drift_detected',
      targetType: 'reconciliation_run',
      targetId: run.id,
      details: {
        ledgerZeroSumOk,
        walletInvariantOk,
        paymentLedgerMatchOk,
        diffMicroCny: totalDiffMicro,
        ledgerSumMicro,
        walletMismatchCount: walletMismatches.length,
        paymentLedgerDiffMicro,
      },
      now,
    });

    notifier?.notify(
      {
        event: 'budget_alert',
        title: '账本试算平衡对账异常告警',
        message: `对账哨兵发现资金差额 ${totalDiffMicro} 微元（零和=${ledgerZeroSumOk}，钱包恒等=${walletInvariantOk}，支付流水=${paymentLedgerMatchOk}），请立即核查 reconciliation_runs (${run.id})。`,
        dedupeKey: `reconciliation_drift_${run.id}`,
        details: {
          runId: run.id,
          diffMicroCny: totalDiffMicro,
          ledgerZeroSumOk,
          walletInvariantOk,
          paymentLedgerMatchOk,
        },
      },
      now,
    );
  }

  db.flushGroupCommit({ rethrow: true });

  return {
    run,
    allOk,
    ledgerSumMicro,
    walletMismatches,
    expectedNetPaymentMicro,
    actualPaymentLedgerMicro,
    paymentLedgerDiffMicro,
  };
}

export function getReconciliationMetricsSnapshot(
  db: FlashDatabase,
): ReconciliationMetricsSnapshot {
  try {
    const repo = new PaymentRepository(db);
    const latest = repo.getLatestReconciliationRun();
    if (!latest) {
      return {
        hasRun: false,
        ok: true,
        diffMicroCny: 0,
        lastRunSeconds: 0,
      };
    }
    const ok =
      latest.ledgerZeroSumOk &&
      latest.walletInvariantOk &&
      latest.paymentLedgerMatchOk &&
      latest.diffMicroCny === 0;
    return {
      hasRun: true,
      ok,
      diffMicroCny: latest.diffMicroCny,
      lastRunSeconds: Math.floor(latest.checkedAt / 1000),
    };
  } catch {
    return {
      hasRun: false,
      ok: false,
      diffMicroCny: 0,
      lastRunSeconds: 0,
    };
  }
}
