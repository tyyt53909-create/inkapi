import crypto from 'node:crypto';
import {
  DEFAULT_RECHARGE_CREDITS_PER_CNY,
  DEFAULT_SALE_CREDITS_PER_CNY,
  DEFAULT_UPSTREAM_USD_TO_CNY_RATE,
  creditsMicroToCredits,
  creditsPerCnyMicroToRate,
  creditsPerCnyToMicro,
  normalizeCreditRoundingMode,
  type CreditRoundingMode,
} from '../core/credits/units.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from './sqlite.js';

export type WalletCreditMigrationStatus =
  | 'migrated'
  | 'paused_conflict'
  | 'paused_missing_rate'
  | 'unlimited';

export type CreditLedgerRefType =
  | 'migration_opening'
  | 'payment_topup'
  | 'payment_bonus'
  | 'payment_refund'
  | 'payment_dispute'
  | 'redeem_code'
  | 'referral_reward'
  | 'referral_reversal'
  | 'manual_adjust'
  | 'usage_spend'
  | 'rounding_tail';

export type CreditLedgerAccountType =
  | 'wallet_paid'
  | 'wallet_promo'
  | 'wallet_debt'
  | 'platform_issuance'
  | 'platform_promo'
  | 'platform_rounding';

export interface CreditRateVersionRecord {
  version: number;
  rechargeCreditsPerCnyMicro: number;
  rechargeCreditsPerCny: number;
  saleCreditsPerCnyMicro: number;
  saleCreditsPerCny: number;
  upstreamUsdToCnyMicro: number;
  upstreamUsdToCnyRate: number;
  roundingMode: CreditRoundingMode;
  effectiveAt: number;
  actorUserId: string | null;
  note: string;
}

export interface WalletCreditAccountRecord {
  memberId: string;
  paidCreditsMicro: number;
  promoCreditsMicro: number;
  lockedCreditsMicro: number;
  debtCreditsMicro: number;
  spendableCreditsMicro: number;
  paidCredits: number;
  promoCredits: number;
  lockedCredits: number;
  debtCredits: number;
  spendableCredits: number;
  migrationStatus: WalletCreditMigrationStatus;
  migrationBaselineCreditsMicro: number | null;
  migrationDiffCreditsMicro: number;
  migrationNote: string;
  migratedAt: number | null;
  updatedAt: number;
}

export interface InsertCreditLedgerEntryInput {
  id?: string;
  createdAt?: number;
  idempotencyKey?: string | null;
  refType: CreditLedgerRefType;
  refId: string;
  accountType: CreditLedgerAccountType;
  accountId: string;
  amountCreditsMicro: number;
  cashCurrency?: string | null;
  cashAmountMinor?: number | null;
  cashAmountMicroCny?: number | null;
  rateVersion?: number | null;
  creditsPerCnyMicro?: number | null;
  note?: string;
}

export interface CreditLedgerEntryRecord {
  id: string;
  createdAt: number;
  idempotencyKey: string | null;
  refType: CreditLedgerRefType;
  refId: string;
  accountType: CreditLedgerAccountType;
  accountId: string;
  amountCreditsMicro: number;
  amountCredits: number;
  cashCurrency: string | null;
  cashAmountMinor: number | null;
  cashAmountMicroCny: number | null;
  rateVersion: number | null;
  creditsPerCnyMicro: number | null;
  note: string;
}

function isUniqueError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.toLowerCase().includes('unique constraint failed')
  );
}

function mapRateRow(row: Record<string, unknown>): CreditRateVersionRecord {
  const rechargeMicro = Math.max(
    1,
    Math.trunc(Number(row.recharge_credits_per_cny_micro ?? 1_000_000)),
  );
  const saleMicro = Math.max(
    1,
    Math.trunc(Number(row.sale_credits_per_cny_micro ?? 1_000_000)),
  );
  const usdMicro = Math.max(
    1,
    Math.trunc(Number(row.upstream_usd_to_cny_micro ?? 7_200_000)),
  );
  return {
    version: Math.max(1, Math.trunc(Number(row.version ?? 1))),
    rechargeCreditsPerCnyMicro: rechargeMicro,
    rechargeCreditsPerCny: creditsPerCnyMicroToRate(rechargeMicro),
    saleCreditsPerCnyMicro: saleMicro,
    saleCreditsPerCny: creditsPerCnyMicroToRate(saleMicro),
    upstreamUsdToCnyMicro: usdMicro,
    upstreamUsdToCnyRate: usdMicro / 1_000_000,
    roundingMode: normalizeCreditRoundingMode(row.rounding_mode),
    effectiveAt: Math.trunc(Number(row.effective_at ?? 0)),
    actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
    note: String(row.note ?? ''),
  };
}

function mapWalletAccountRow(
  row: Record<string, unknown>,
): WalletCreditAccountRecord {
  const paid = Math.trunc(Number(row.paid_credits_micro ?? 0));
  const promo = Math.trunc(Number(row.promo_credits_micro ?? 0));
  const locked = Math.max(0, Math.trunc(Number(row.locked_credits_micro ?? 0)));
  const debt = Math.max(0, Math.trunc(Number(row.debt_credits_micro ?? 0)));
  const spendable = paid + promo - locked - debt;
  const rawStatus = String(row.migration_status ?? 'migrated');
  const migrationStatus: WalletCreditMigrationStatus =
    rawStatus === 'paused_conflict' ||
    rawStatus === 'paused_missing_rate' ||
    rawStatus === 'unlimited'
      ? rawStatus
      : 'migrated';
  return {
    memberId: String(row.member_id),
    paidCreditsMicro: paid,
    promoCreditsMicro: promo,
    lockedCreditsMicro: locked,
    debtCreditsMicro: debt,
    spendableCreditsMicro: spendable,
    paidCredits: creditsMicroToCredits(paid),
    promoCredits: creditsMicroToCredits(promo),
    lockedCredits: creditsMicroToCredits(locked),
    debtCredits: creditsMicroToCredits(debt),
    spendableCredits: creditsMicroToCredits(spendable),
    migrationStatus,
    migrationBaselineCreditsMicro:
      row.migration_baseline_credits_micro !== null &&
      row.migration_baseline_credits_micro !== undefined
        ? Math.trunc(Number(row.migration_baseline_credits_micro))
        : null,
    migrationDiffCreditsMicro: Math.trunc(
      Number(row.migration_diff_credits_micro ?? 0),
    ),
    migrationNote: String(row.migration_note ?? ''),
    migratedAt:
      row.migrated_at !== null && row.migrated_at !== undefined
        ? Math.trunc(Number(row.migrated_at))
        : null,
    updatedAt: Math.trunc(Number(row.updated_at ?? 0)),
  };
}

function mapLedgerRow(row: Record<string, unknown>): CreditLedgerEntryRecord {
  const amount = Math.trunc(Number(row.amount_credits_micro ?? 0));
  return {
    id: String(row.id),
    createdAt: Math.trunc(Number(row.created_at ?? 0)),
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    refType: String(row.ref_type) as CreditLedgerRefType,
    refId: String(row.ref_id),
    accountType: String(row.account_type) as CreditLedgerAccountType,
    accountId: String(row.account_id),
    amountCreditsMicro: amount,
    amountCredits: creditsMicroToCredits(amount),
    cashCurrency: row.cash_currency ? String(row.cash_currency) : null,
    cashAmountMinor:
      row.cash_amount_minor !== null && row.cash_amount_minor !== undefined
        ? Math.trunc(Number(row.cash_amount_minor))
        : null,
    cashAmountMicroCny:
      row.cash_amount_micro_cny !== null &&
      row.cash_amount_micro_cny !== undefined
        ? Math.trunc(Number(row.cash_amount_micro_cny))
        : null,
    rateVersion:
      row.rate_version !== null && row.rate_version !== undefined
        ? Math.trunc(Number(row.rate_version))
        : null,
    creditsPerCnyMicro:
      row.credits_per_cny_micro !== null &&
      row.credits_per_cny_micro !== undefined
        ? Math.trunc(Number(row.credits_per_cny_micro))
        : null,
    note: String(row.note ?? ''),
  };
}

export class CreditsRepository {
  constructor(private readonly db: FlashDatabase) {}

  public getLatestRateVersion(): CreditRateVersionRecord {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM credit_rate_versions ORDER BY version DESC LIMIT 1',
        )
        .get() as Record<string, unknown> | undefined,
    );
    if (row) return mapRateRow(row);
    const settings = this.db.getSystemSettings();
    return {
      version: 1,
      rechargeCreditsPerCnyMicro: creditsPerCnyToMicro(
        settings.credits.rechargeCreditsPerCny ??
          settings.credits.perCny ??
          DEFAULT_RECHARGE_CREDITS_PER_CNY,
      ),
      rechargeCreditsPerCny:
        settings.credits.rechargeCreditsPerCny ??
        settings.credits.perCny ??
        DEFAULT_RECHARGE_CREDITS_PER_CNY,
      saleCreditsPerCnyMicro: creditsPerCnyToMicro(
        settings.credits.saleCreditsPerCny ?? DEFAULT_SALE_CREDITS_PER_CNY,
      ),
      saleCreditsPerCny:
        settings.credits.saleCreditsPerCny ?? DEFAULT_SALE_CREDITS_PER_CNY,
      upstreamUsdToCnyMicro: Math.round(
        (settings.credits.upstreamUsdToCnyRate ??
          settings.relayQuota.usdToCnyRate ??
          DEFAULT_UPSTREAM_USD_TO_CNY_RATE) * 1_000_000,
      ),
      upstreamUsdToCnyRate:
        settings.credits.upstreamUsdToCnyRate ??
        settings.relayQuota.usdToCnyRate ??
        DEFAULT_UPSTREAM_USD_TO_CNY_RATE,
      roundingMode: normalizeCreditRoundingMode(settings.credits.roundingMode),
      effectiveAt: 0,
      actorUserId: null,
      note: 'default',
    };
  }

  public getRateVersion(version: number): CreditRateVersionRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM credit_rate_versions WHERE version = ? LIMIT 1')
        .get(Math.trunc(version)) as Record<string, unknown> | undefined,
    );
    return row ? mapRateRow(row) : null;
  }

  public listRateVersions(limit = 50): CreditRateVersionRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          'SELECT * FROM credit_rate_versions ORDER BY version DESC LIMIT ?',
        )
        .all(Math.max(1, Math.min(200, Math.floor(limit)))) as Array<
        Record<string, unknown>
      >,
    );
    return rows.map(mapRateRow);
  }

  public recordRateVersion(input: {
    rechargeCreditsPerCny: number;
    saleCreditsPerCny: number;
    upstreamUsdToCnyRate: number;
    roundingMode?: CreditRoundingMode;
    actorUserId?: string | null;
    note?: string;
    now?: number;
  }): CreditRateVersionRecord {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const rechargeMicro = creditsPerCnyToMicro(input.rechargeCreditsPerCny);
    const saleMicro = creditsPerCnyToMicro(input.saleCreditsPerCny);
    const usdMicro = Math.max(
      1,
      Math.round(
        (Number.isFinite(input.upstreamUsdToCnyRate) &&
        input.upstreamUsdToCnyRate > 0
          ? input.upstreamUsdToCnyRate
          : DEFAULT_UPSTREAM_USD_TO_CNY_RATE) * 1_000_000,
      ),
    );
    const roundingMode = normalizeCreditRoundingMode(input.roundingMode);
    const latest = this.getLatestRateVersion();
    if (
      latest.effectiveAt > 0 &&
      latest.rechargeCreditsPerCnyMicro === rechargeMicro &&
      latest.saleCreditsPerCnyMicro === saleMicro &&
      latest.upstreamUsdToCnyMicro === usdMicro &&
      latest.roundingMode === roundingMode
    ) {
      return latest;
    }
    const res = this.db.raw
      .prepare(
        `INSERT INTO credit_rate_versions (
          recharge_credits_per_cny_micro, sale_credits_per_cny_micro,
          upstream_usd_to_cny_micro, rounding_mode, effective_at, actor_user_id, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rechargeMicro,
        saleMicro,
        usdMicro,
        roundingMode,
        now,
        input.actorUserId ?? null,
        (input.note ?? '').trim().slice(0, 200),
      );
    const insertedVersion = Number(res.lastInsertRowid);
    return this.getRateVersion(insertedVersion) ?? this.getLatestRateVersion();
  }

  public getWalletAccount(memberId: string): WalletCreditAccountRecord | null {
    const clean = memberId.trim();
    if (!clean) return null;
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM wallet_credit_accounts WHERE member_id = ? LIMIT 1')
        .get(clean) as Record<string, unknown> | undefined,
    );
    return row ? mapWalletAccountRow(row) : null;
  }

  public listPausedAccounts(): WalletCreditAccountRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM wallet_credit_accounts
           WHERE migration_status IN ('paused_conflict', 'paused_missing_rate')
           ORDER BY updated_at DESC`,
        )
        .all() as Array<Record<string, unknown>>,
    );
    return rows.map(mapWalletAccountRow);
  }

  public ensureWalletAccountRow(
    memberId: string,
    opts?: { unlimited?: boolean; now?: number },
  ): WalletCreditAccountRecord {
    const existing = this.getWalletAccount(memberId);
    if (existing) return existing;
    const now = Math.floor(opts?.now ?? Date.now());
    const status: WalletCreditMigrationStatus = opts?.unlimited
      ? 'unlimited'
      : 'migrated';
    this.db.raw
      .prepare(
        `INSERT OR IGNORE INTO wallet_credit_accounts (
          member_id, paid_credits_micro, promo_credits_micro, locked_credits_micro,
          debt_credits_micro, migration_status, migration_baseline_credits_micro,
          migration_diff_credits_micro, migration_note, migrated_at, updated_at
        ) VALUES (?, 0, 0, 0, 0, ?, 0, 0, '', ?, ?)`,
      )
      .run(memberId, status, now, now);
    return this.getWalletAccount(memberId)!;
  }

  /**
   * Inserts a zero-sum batch of double-entry credit ledger rows and updates
   * affected `wallet_credit_accounts` balances atomically inside an existing
   * transaction/savepoint. Deduplicates by `idempotencyKey`.
   */
  public postEntriesInTransaction(
    entries: InsertCreditLedgerEntryInput[],
    now = Date.now(),
  ): { posted: boolean; duplicate: boolean } {
    if (entries.length === 0) return { posted: false, duplicate: false };
    let sum = 0;
    for (const e of entries) {
      if (!Number.isInteger(e.amountCreditsMicro)) {
        throw new Error(
          `Credit ledger entry amount must be integer credit-micros, got ${String(e.amountCreditsMicro)}`,
        );
      }
      sum += e.amountCreditsMicro;
    }
    if (sum !== 0) {
      throw new Error(
        `Credit ledger batch is not zero-sum (sum=${sum} credit-micros)`,
      );
    }

    // Fast-path idempotency check
    for (const e of entries) {
      if (e.idempotencyKey) {
        const exists = this.db.raw
          .prepare(
            'SELECT 1 AS ok FROM credit_ledger_entries WHERE idempotency_key = ? LIMIT 1',
          )
          .get(e.idempotencyKey) as { ok?: number } | undefined;
        if (exists?.ok) {
          return { posted: false, duplicate: true };
        }
      }
    }

    const insertStmt = this.db.raw.prepare(
      `INSERT INTO credit_ledger_entries (
        id, created_at, idempotency_key, ref_type, ref_id,
        account_type, account_id, amount_credits_micro,
        cash_currency, cash_amount_minor, cash_amount_micro_cny,
        rate_version, credits_per_cny_micro, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const ts = Math.floor(now);
    const walletDeltas = new Map<
      string,
      { paid: number; promo: number; debt: number }
    >();

    for (const e of entries) {
      if (e.amountCreditsMicro === 0) continue;
      const id = e.id?.trim() || `cld_${crypto.randomBytes(6).toString('hex')}`;
      try {
        insertStmt.run(
          id,
          Math.floor(e.createdAt ?? ts),
          e.idempotencyKey ?? null,
          e.refType,
          e.refId,
          e.accountType,
          e.accountId,
          e.amountCreditsMicro,
          e.cashCurrency ?? null,
          e.cashAmountMinor ?? null,
          e.cashAmountMicroCny ?? null,
          e.rateVersion ?? null,
          e.creditsPerCnyMicro ?? null,
          (e.note ?? '').slice(0, 300),
        );
      } catch (err) {
        if (isUniqueError(err)) {
          return { posted: false, duplicate: true };
        }
        throw err;
      }

      if (
        e.accountType === 'wallet_paid' ||
        e.accountType === 'wallet_promo' ||
        e.accountType === 'wallet_debt'
      ) {
        const d = walletDeltas.get(e.accountId) ?? { paid: 0, promo: 0, debt: 0 };
        if (e.accountType === 'wallet_paid') d.paid += e.amountCreditsMicro;
        else if (e.accountType === 'wallet_promo') d.promo += e.amountCreditsMicro;
        else if (e.accountType === 'wallet_debt') d.debt -= e.amountCreditsMicro;
        walletDeltas.set(e.accountId, d);
      }
    }

    for (const [memberId, delta] of walletDeltas.entries()) {
      const acct = this.ensureWalletAccountRow(memberId, { now: ts });
      // Do not overwrite paused_conflict / paused_missing_rate status,
      // but keep ledger consistent if explicitly posted to a migrated account.
      const nextPaid = acct.paidCreditsMicro + delta.paid;
      const nextPromo = acct.promoCreditsMicro + delta.promo;
      const nextDebt = Math.max(0, acct.debtCreditsMicro + delta.debt);

      // Normalize negative paid/promo overflow into debt so paid/promo stay >= 0
      let finalPaid = nextPaid;
      let finalPromo = nextPromo;
      let finalDebt = nextDebt;
      if (finalPromo < 0) {
        finalPaid += finalPromo;
        finalPromo = 0;
      }
      if (finalPaid < 0) {
        finalDebt += -finalPaid;
        finalPaid = 0;
      }

      this.db.raw
        .prepare(
          `UPDATE wallet_credit_accounts
           SET paid_credits_micro = ?,
               promo_credits_micro = ?,
               debt_credits_micro = ?,
               updated_at = ?
           WHERE member_id = ?`,
        )
        .run(finalPaid, finalPromo, finalDebt, ts, memberId);
    }

    return { posted: true, duplicate: false };
  }

  public creditWalletCreditsInTransaction(params: {
    memberId: string;
    bucket: 'paid' | 'promo';
    creditsMicro: number;
    refType: CreditLedgerRefType;
    refId: string;
    idempotencyKey?: string;
    cashCurrency?: string | null;
    cashAmountMinor?: number | null;
    cashAmountMicroCny?: number | null;
    rateVersion?: number | null;
    creditsPerCnyMicro?: number | null;
    note?: string;
    now?: number;
  }): { posted: boolean; duplicate: boolean } {
    const amount = Math.trunc(params.creditsMicro);
    if (amount === 0) return { posted: false, duplicate: false };
    const now = Math.floor(params.now ?? Date.now());
    const walletAcctType: CreditLedgerAccountType =
      params.bucket === 'promo' ? 'wallet_promo' : 'wallet_paid';
    const platformAcctType: CreditLedgerAccountType =
      params.bucket === 'promo' ? 'platform_promo' : 'platform_issuance';
    const baseKey = params.idempotencyKey?.trim() || null;

    return this.postEntriesInTransaction(
      [
        {
          createdAt: now,
          idempotencyKey: baseKey ? `${baseKey}:w` : null,
          refType: params.refType,
          refId: params.refId,
          accountType: walletAcctType,
          accountId: params.memberId,
          amountCreditsMicro: amount,
          cashCurrency: params.cashCurrency ?? null,
          cashAmountMinor: params.cashAmountMinor ?? null,
          cashAmountMicroCny: params.cashAmountMicroCny ?? null,
          rateVersion: params.rateVersion ?? null,
          creditsPerCnyMicro: params.creditsPerCnyMicro ?? null,
          note: params.note ?? '',
        },
        {
          createdAt: now,
          idempotencyKey: baseKey ? `${baseKey}:p` : null,
          refType: params.refType,
          refId: params.refId,
          accountType: platformAcctType,
          accountId: 'platform',
          amountCreditsMicro: -amount,
          cashCurrency: params.cashCurrency ?? null,
          cashAmountMinor: params.cashAmountMinor ?? null,
          cashAmountMicroCny: params.cashAmountMicroCny ?? null,
          rateVersion: params.rateVersion ?? null,
          creditsPerCnyMicro: params.creditsPerCnyMicro ?? null,
          note: params.note ?? '',
        },
      ],
      now,
    );
  }

  public listLedgerEntriesForMember(
    memberId: string,
    limit = 50,
  ): CreditLedgerEntryRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM credit_ledger_entries
           WHERE account_id = ?
             AND account_type IN ('wallet_paid', 'wallet_promo', 'wallet_debt')
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(memberId, Math.max(1, Math.min(200, Math.floor(limit)))) as Array<
        Record<string, unknown>
      >,
    );
    return rows.map(mapLedgerRow);
  }

  public verifyCreditLedgerZeroSum(): {
    ok: boolean;
    sumCreditsMicro: number;
    walletMismatches: Array<{
      memberId: string;
      accountSpendableCreditsMicro: number;
      ledgerSumCreditsMicro: number;
      diffCreditsMicro: number;
    }>;
  } {
    const totalRow = this.db.raw
      .prepare(
        'SELECT COALESCE(SUM(amount_credits_micro), 0) AS total FROM credit_ledger_entries',
      )
      .get() as { total?: number } | undefined;
    const sumCreditsMicro = Math.trunc(Number(totalRow?.total ?? 0));

    const accounts = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM wallet_credit_accounts
           WHERE migration_status = 'migrated'`,
        )
        .all() as Array<Record<string, unknown>>,
    ).map(mapWalletAccountRow);

    const ledgerSums = new Map<string, number>();
    const ledgerRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT account_id, COALESCE(SUM(amount_credits_micro), 0) AS s
           FROM credit_ledger_entries
           WHERE account_type IN ('wallet_paid', 'wallet_promo', 'wallet_debt')
           GROUP BY account_id`,
        )
        .all() as Array<{ account_id: string; s: number }>,
    );
    for (const r of ledgerRows) {
      ledgerSums.set(String(r.account_id), Math.trunc(Number(r.s ?? 0)));
    }

    const walletMismatches: Array<{
      memberId: string;
      accountSpendableCreditsMicro: number;
      ledgerSumCreditsMicro: number;
      diffCreditsMicro: number;
    }> = [];
    for (const acct of accounts) {
      const net = acct.paidCreditsMicro + acct.promoCreditsMicro - acct.debtCreditsMicro;
      const led = ledgerSums.get(acct.memberId) ?? 0;
      if (net !== led) {
        walletMismatches.push({
          memberId: acct.memberId,
          accountSpendableCreditsMicro: net,
          ledgerSumCreditsMicro: led,
          diffCreditsMicro: net - led,
        });
      }
    }

    return {
      ok: sumCreditsMicro === 0 && walletMismatches.length === 0,
      sumCreditsMicro,
      walletMismatches,
    };
  }
}

const creditsRepoCache = new WeakMap<FlashDatabase, CreditsRepository>();

export function getCreditsRepository(db: FlashDatabase): CreditsRepository {
  let repo = creditsRepoCache.get(db);
  if (!repo) {
    repo = new CreditsRepository(db);
    creditsRepoCache.set(db, repo);
  }
  return repo;
}
