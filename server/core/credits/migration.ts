import {
  cnyMicroToCreditsMicroWithTail,
  creditsPerCnyToMicro,
  normalizeCreditRoundingMode,
  type CreditRoundingMode,
} from './units.js';
import {
  getCreditsRepository,
  type InsertCreditLedgerEntryInput,
} from '../../db/credits-repo.js';
import { toMicroCnyInt } from '../../db/repositories/helpers.js';
import { toPlainArray, type FlashDatabase } from '../../db/sqlite.js';

export interface AssetMigrationDiscrepancy {
  memberId: string;
  memberName: string;
  reason: 'missing_historical_rate' | 'wallet_ledger_conflict';
  walletSpendableMicroCny: number;
  legacyLedgerSumMicroCny: number;
  diffMicroCny: number;
  message: string;
}

export interface IncrementalCreditMigrationReport {
  migratedCount: number;
  unlimitedCount: number;
  alreadyMigratedCount: number;
  pausedCount: number;
  discrepancies: AssetMigrationDiscrepancy[];
  historicalCreditsPerCny: number | null;
  rateVersion: number | null;
}

export interface MigrateLegacyAssetsOptions {
  /**
   * Explicit pre-upgrade conversion rate (credits per CNY).
   * Passing `null` simulates/enforces missing historical rate -> pauses bounded accounts
   * with non-zero balance instead of back-calculating from a newer rate.
   */
  historicalCreditsPerCny?: number | null;
  roundingMode?: CreditRoundingMode;
  memberIds?: string[];
  now?: number;
}

interface LegacyMemberRow extends Record<string, unknown> {
  id: string;
  name: string;
  total_cost_limit_cny: number | null;
  earned_cny: number;
  used_cost_cny: number;
  locked_cny: number;
  withdrawal_locked_cny?: number;
  promo_credit_cny?: number;
  promo_used_cny?: number;
}

/**
 * Incrementally and idempotently migrates legacy CNY-denominated `members`
 * wallets into fixed-precision integer `wallet_credit_accounts` + zero-sum
 * `credit_ledger_entries`, while keeping the original `ledger_entries` intact.
 *
 * Safety guarantees:
 * 1. Never back-calculates from a new rate when historical rate is missing.
 * 2. Detects wallet vs legacy ledger discrepancies and pauses affected accounts.
 * 3. Idempotent: re-running skips already-migrated accounts and uses unique
 *    `mig_open:<memberId>:*` idempotency keys so opening credits are never duplicated.
 */
export function migrateLegacyAssetsToCredits(
  db: FlashDatabase,
  options?: MigrateLegacyAssetsOptions,
): IncrementalCreditMigrationReport {
  const now = Math.floor(options?.now ?? Date.now());
  const creditsRepo = getCreditsRepository(db);
  const roundingMode = normalizeCreditRoundingMode(
    options?.roundingMode ?? db.getSystemSettings().credits.roundingMode,
  );

  let historicalRate: number | null = null;
  let rateVersion: number | null = null;
  if (options && 'historicalCreditsPerCny' in options) {
    if (
      typeof options.historicalCreditsPerCny === 'number' &&
      Number.isFinite(options.historicalCreditsPerCny) &&
      options.historicalCreditsPerCny > 0
    ) {
      historicalRate = options.historicalCreditsPerCny;
      rateVersion = creditsRepo.getLatestRateVersion().version;
    } else {
      historicalRate = null;
    }
  } else {
    // Use earliest recorded baseline version (v1) if available, never a newer rate
    const v1 = creditsRepo.getRateVersion(1);
    if (v1 && v1.rechargeCreditsPerCny > 0) {
      historicalRate = v1.rechargeCreditsPerCny;
      rateVersion = v1.version;
    } else {
      const settingsRate = db.getSystemSettings().credits.perCny;
      if (
        typeof settingsRate === 'number' &&
        Number.isFinite(settingsRate) &&
        settingsRate > 0
      ) {
        historicalRate = settingsRate;
        rateVersion = 1;
      }
    }
  }

  const filterIds =
    options?.memberIds && options.memberIds.length > 0
      ? new Set(options.memberIds.map((id) => id.trim()).filter(Boolean))
      : null;

  const members = toPlainArray(
    db.raw
      .prepare(
        `SELECT id, name, total_cost_limit_cny, earned_cny, used_cost_cny,
                locked_cny, withdrawal_locked_cny, promo_credit_cny, promo_used_cny
         FROM members
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as LegacyMemberRow[],
  ).filter((m) => !filterIds || filterIds.has(String(m.id)));

  // Pre-aggregate legacy wallet ledger sums in integer micro-CNY
  const ledgerRows = toPlainArray(
    db.raw
      .prepare(
        `SELECT account_id, amount_cny
         FROM ledger_entries
         WHERE account_type = 'wallet'`,
      )
      .all() as Array<{ account_id: string; amount_cny: number }>,
  );
  const legacyLedgerSums = new Map<string, number>();
  for (const row of ledgerRows) {
    const id = String(row.account_id);
    legacyLedgerSums.set(
      id,
      (legacyLedgerSums.get(id) ?? 0) + toMicroCnyInt(Number(row.amount_cny ?? 0)),
    );
  }

  let migratedCount = 0;
  let unlimitedCount = 0;
  let alreadyMigratedCount = 0;
  let pausedCount = 0;
  const discrepancies: AssetMigrationDiscrepancy[] = [];

  for (const m of members) {
    const memberId = String(m.id);
    const memberName = String(m.name ?? memberId);
    const existing = creditsRepo.getWalletAccount(memberId);
    if (
      existing &&
      (existing.migrationStatus === 'migrated' ||
        existing.migrationStatus === 'unlimited')
    ) {
      alreadyMigratedCount += 1;
      continue;
    }

    if (m.total_cost_limit_cny === null || m.total_cost_limit_cny === undefined) {
      db.raw
        .prepare(
          `INSERT INTO wallet_credit_accounts (
            member_id, paid_credits_micro, promo_credits_micro, locked_credits_micro,
            debt_credits_micro, migration_status, migration_baseline_credits_micro,
            migration_diff_credits_micro, migration_note, migrated_at, updated_at
          ) VALUES (?, 0, 0, 0, 0, 'unlimited', NULL, 0, '不限额账户', ?, ?)
          ON CONFLICT(member_id) DO UPDATE SET
            migration_status = 'unlimited',
            migration_diff_credits_micro = 0,
            migration_note = '不限额账户',
            migrated_at = excluded.migrated_at,
            updated_at = excluded.updated_at`,
        )
        .run(memberId, now, now);
      unlimitedCount += 1;
      continue;
    }

    const totalLimitMicro = toMicroCnyInt(Number(m.total_cost_limit_cny));
    const earnedMicro = toMicroCnyInt(Number(m.earned_cny ?? 0));
    const usedMicro = toMicroCnyInt(Number(m.used_cost_cny ?? 0));
    const lockedMicro = toMicroCnyInt(Number(m.locked_cny ?? 0));
    const withdrawalLockedMicro = toMicroCnyInt(
      Number(m.withdrawal_locked_cny ?? 0),
    );
    const walletSpendableMicro =
      totalLimitMicro +
      earnedMicro -
      usedMicro -
      lockedMicro -
      withdrawalLockedMicro;
    const legacyLedgerMicro = legacyLedgerSums.get(memberId) ?? 0;
    const diffMicro = walletSpendableMicro - legacyLedgerMicro;

    // 1. Missing historical rate check (never back-calculate with a new rate)
    if (historicalRate === null) {
      const msg =
        '缺少升级前历史兑换比例，暂停该账户积分切换（禁止按新汇率倒推）';
      db.raw
        .prepare(
          `INSERT INTO wallet_credit_accounts (
            member_id, paid_credits_micro, promo_credits_micro, locked_credits_micro,
            debt_credits_micro, migration_status, migration_baseline_credits_micro,
            migration_diff_credits_micro, migration_note, migrated_at, updated_at
          ) VALUES (?, 0, 0, 0, 0, 'paused_missing_rate', NULL, ?, ?, NULL, ?)
          ON CONFLICT(member_id) DO UPDATE SET
            migration_status = 'paused_missing_rate',
            migration_diff_credits_micro = excluded.migration_diff_credits_micro,
            migration_note = excluded.migration_note,
            updated_at = excluded.updated_at`,
        )
        .run(memberId, diffMicro, msg, now);
      pausedCount += 1;
      discrepancies.push({
        memberId,
        memberName,
        reason: 'missing_historical_rate',
        walletSpendableMicroCny: walletSpendableMicro,
        legacyLedgerSumMicroCny: legacyLedgerMicro,
        diffMicroCny: diffMicro,
        message: msg,
      });
      continue;
    }

    const rateMicro = creditsPerCnyToMicro(historicalRate);

    // 2. Balance vs legacy ledger conflict check
    if (diffMicro !== 0) {
      const diffCreditsMicro = cnyMicroToCreditsMicroWithTail(
        diffMicro,
        rateMicro,
        roundingMode,
      ).creditsMicro;
      const msg = `钱包可支配余额 (${walletSpendableMicro} 微元) 与历史账本汇总 (${legacyLedgerMicro} 微元) 差额 ${diffMicro} 微元，暂停切换`;
      db.raw
        .prepare(
          `INSERT INTO wallet_credit_accounts (
            member_id, paid_credits_micro, promo_credits_micro, locked_credits_micro,
            debt_credits_micro, migration_status, migration_baseline_credits_micro,
            migration_diff_credits_micro, migration_note, migrated_at, updated_at
          ) VALUES (?, 0, 0, 0, 0, 'paused_conflict', NULL, ?, ?, NULL, ?)
          ON CONFLICT(member_id) DO UPDATE SET
            migration_status = 'paused_conflict',
            migration_diff_credits_micro = excluded.migration_diff_credits_micro,
            migration_note = excluded.migration_note,
            updated_at = excluded.updated_at`,
        )
        .run(memberId, diffCreditsMicro, msg, now);
      pausedCount += 1;
      discrepancies.push({
        memberId,
        memberName,
        reason: 'wallet_ledger_conflict',
        walletSpendableMicroCny: walletSpendableMicro,
        legacyLedgerSumMicroCny: legacyLedgerMicro,
        diffMicroCny: diffMicro,
        message: msg,
      });
      continue;
    }

    // 3. Reconciled cleanly -> establish opening credit balance idempotently
    const promoRemainingMicroCny = Math.max(
      0,
      toMicroCnyInt(Number(m.promo_credit_cny ?? 0)) -
        toMicroCnyInt(Number(m.promo_used_cny ?? 0)),
    );
    const positiveSpendableMicroCny = Math.max(0, walletSpendableMicro);
    const promoBucketMicroCny = Math.min(
      positiveSpendableMicroCny,
      promoRemainingMicroCny,
    );
    const paidBucketMicroCny = positiveSpendableMicroCny - promoBucketMicroCny;
    const debtMicroCny = walletSpendableMicro < 0 ? -walletSpendableMicro : 0;

    const paidCreditsMicro = cnyMicroToCreditsMicroWithTail(
      paidBucketMicroCny,
      rateMicro,
      roundingMode,
    ).creditsMicro;
    const promoCreditsMicro = cnyMicroToCreditsMicroWithTail(
      promoBucketMicroCny,
      rateMicro,
      roundingMode,
    ).creditsMicro;
    const debtCreditsMicro = cnyMicroToCreditsMicroWithTail(
      debtMicroCny,
      rateMicro,
      roundingMode,
    ).creditsMicro;
    const netOpeningCreditsMicro =
      paidCreditsMicro + promoCreditsMicro - debtCreditsMicro;

    db.withSavepoint(`sp_mig_credit_${memberId.replace(/[^a-zA-Z0-9_]/g, '')}`, () => {
      db.raw
        .prepare(
          `INSERT INTO wallet_credit_accounts (
            member_id, paid_credits_micro, promo_credits_micro, locked_credits_micro,
            debt_credits_micro, migration_status, migration_baseline_credits_micro,
            migration_diff_credits_micro, migration_note, migrated_at, updated_at
          ) VALUES (?, 0, 0, 0, 0, 'migrated', ?, 0, '存量资产核对一致，已建立积分起点', ?, ?)
          ON CONFLICT(member_id) DO UPDATE SET
            migration_status = 'migrated',
            migration_baseline_credits_micro = excluded.migration_baseline_credits_micro,
            migration_diff_credits_micro = 0,
            migration_note = excluded.migration_note,
            migrated_at = excluded.migrated_at,
            updated_at = excluded.updated_at`,
        )
        .run(memberId, netOpeningCreditsMicro, now, now);

      const entries: InsertCreditLedgerEntryInput[] = [];
      if (paidCreditsMicro > 0) {
        entries.push(
          {
            createdAt: now,
            idempotencyKey: `mig_open:${memberId}:paid:w`,
            refType: 'migration_opening',
            refId: memberId,
            accountType: 'wallet_paid',
            accountId: memberId,
            amountCreditsMicro: paidCreditsMicro,
            cashCurrency: 'CNY',
            cashAmountMicroCny: paidBucketMicroCny,
            rateVersion,
            creditsPerCnyMicro: rateMicro,
            note: `存量资产迁移起点（实付积分，历史比例 ${historicalRate}/元）`,
          },
          {
            createdAt: now,
            idempotencyKey: `mig_open:${memberId}:paid:p`,
            refType: 'migration_opening',
            refId: memberId,
            accountType: 'platform_issuance',
            accountId: 'platform',
            amountCreditsMicro: -paidCreditsMicro,
            cashCurrency: 'CNY',
            cashAmountMicroCny: paidBucketMicroCny,
            rateVersion,
            creditsPerCnyMicro: rateMicro,
            note: `存量资产迁移起点（实付积分，历史比例 ${historicalRate}/元）`,
          },
        );
      }
      if (promoCreditsMicro > 0) {
        entries.push(
          {
            createdAt: now,
            idempotencyKey: `mig_open:${memberId}:promo:w`,
            refType: 'migration_opening',
            refId: memberId,
            accountType: 'wallet_promo',
            accountId: memberId,
            amountCreditsMicro: promoCreditsMicro,
            cashCurrency: 'CNY',
            cashAmountMicroCny: promoBucketMicroCny,
            rateVersion,
            creditsPerCnyMicro: rateMicro,
            note: `存量资产迁移起点（通用赠金积分，历史比例 ${historicalRate}/元）`,
          },
          {
            createdAt: now,
            idempotencyKey: `mig_open:${memberId}:promo:p`,
            refType: 'migration_opening',
            refId: memberId,
            accountType: 'platform_promo',
            accountId: 'platform',
            amountCreditsMicro: -promoCreditsMicro,
            cashCurrency: 'CNY',
            cashAmountMicroCny: promoBucketMicroCny,
            rateVersion,
            creditsPerCnyMicro: rateMicro,
            note: `存量资产迁移起点（通用赠金积分，历史比例 ${historicalRate}/元）`,
          },
        );
      }
      if (debtCreditsMicro > 0) {
        entries.push(
          {
            createdAt: now,
            idempotencyKey: `mig_open:${memberId}:debt:w`,
            refType: 'migration_opening',
            refId: memberId,
            accountType: 'wallet_debt',
            accountId: memberId,
            amountCreditsMicro: -debtCreditsMicro,
            cashCurrency: 'CNY',
            cashAmountMicroCny: -debtMicroCny,
            rateVersion,
            creditsPerCnyMicro: rateMicro,
            note: `存量资产迁移起点（历史欠款积分，历史比例 ${historicalRate}/元）`,
          },
          {
            createdAt: now,
            idempotencyKey: `mig_open:${memberId}:debt:p`,
            refType: 'migration_opening',
            refId: memberId,
            accountType: 'platform_issuance',
            accountId: 'platform',
            amountCreditsMicro: debtCreditsMicro,
            cashCurrency: 'CNY',
            cashAmountMicroCny: -debtMicroCny,
            rateVersion,
            creditsPerCnyMicro: rateMicro,
            note: `存量资产迁移起点（历史欠款积分，历史比例 ${historicalRate}/元）`,
          },
        );
      }
      if (entries.length > 0) {
        creditsRepo.postEntriesInTransaction(entries, now);
      }
    });

    migratedCount += 1;
  }

  return {
    migratedCount,
    unlimitedCount,
    alreadyMigratedCount,
    pausedCount,
    discrepancies,
    historicalCreditsPerCny: historicalRate,
    rateVersion,
  };
}
