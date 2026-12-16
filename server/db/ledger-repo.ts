import { randomHex } from './crypto.js';
import { roundMicroCny } from '../core/billing-chain.js';
import { toPlainArray, type FlashDatabase } from './sqlite.js';

export type LedgerAccountType =
  | 'wallet'
  | 'org_wallet'
  | 'api_key'
  | 'merchant'
  | 'merchant_pending'
  | 'merchant_deposit'
  | 'merchant_withdrawal_pending'
  | 'platform';

export type LedgerEntryKind =
  | 'usage_charge'
  | 'merchant_earning'
  | 'platform_commission'
  | 'platform_adjust'
  | 'adjust'
  | 'pending_settle'
  | 'deposit_lock'
  | 'deposit_unlock'
  | 'deposit_slash'
  | 'complaint_refund'
  | 'complaint_reversal'
  | 'complaint_commission_reversal'
  | 'fraud_compensation'
  | 'probe_expense'
  | 'payment_topup'
  | 'payment_bonus'
  | 'payment_refund'
  | 'payment_dispute'
  | 'org_fund'
  | 'withdrawal_request'
  | 'withdrawal_paid'
  | 'withdrawal_fee'
  | 'withdrawal_rejected';

export const VALID_LEDGER_ACCOUNT_TYPES = new Set<LedgerAccountType>([
  'wallet',
  'org_wallet',
  'api_key',
  'merchant',
  'merchant_pending',
  'merchant_deposit',
  'merchant_withdrawal_pending',
  'platform',
]);

export const VALID_LEDGER_ENTRY_KINDS = new Set<LedgerEntryKind>([
  'usage_charge',
  'merchant_earning',
  'platform_commission',
  'platform_adjust',
  'adjust',
  'pending_settle',
  'deposit_lock',
  'deposit_unlock',
  'deposit_slash',
  'complaint_refund',
  'complaint_reversal',
  'complaint_commission_reversal',
  'fraud_compensation',
  'probe_expense',
  'payment_topup',
  'payment_bonus',
  'payment_refund',
  'payment_dispute',
  'org_fund',
  'withdrawal_request',
  'withdrawal_paid',
  'withdrawal_fee',
  'withdrawal_rejected',
]);

export class InvalidLedgerEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidLedgerEntryError';
  }
}

export interface LedgerEntryRecord {
  id: string;
  createdAt: number;
  requestId: string | null;
  accountType: LedgerAccountType;
  accountId: string;
  kind: LedgerEntryKind;
  amountCny: number;
  merchantId: string | null;
  hop: number;
  note: string;
}

export interface InsertLedgerEntryInput {
  id?: string;
  createdAt?: number;
  requestId?: string | null;
  accountType: LedgerAccountType;
  accountId: string;
  kind: LedgerEntryKind;
  amountCny: number;
  merchantId?: string | null;
  hop?: number;
  note?: string;
}

export interface InsertLedgerBatchOptions {
  /**
   * When true, inserts directly without opening its own SAVEPOINT/transaction,
   * so callers can embed ledger writes inside an existing SAVEPOINT.
   */
  inTransaction?: boolean;
  now?: number;
}

export interface QueryLedgerEntriesFilter {
  accountType?: LedgerAccountType;
  accountId?: string;
  merchantId?: string;
  requestId?: string;
  kind?: LedgerEntryKind;
  fromMs?: number;
  toMs?: number;
  limit?: number;
  offset?: number;
}

export interface QueryLedgerEntriesResult {
  items: LedgerEntryRecord[];
  total: number;
  limit: number;
  offset: number;
}

export interface LedgerSummaryOptions {
  days?: number;
  fromMs?: number;
  toMs?: number;
  merchantId?: string;
  now?: number;
}

export interface LedgerKindSummary {
  kind: LedgerEntryKind;
  count: number;
  totalAmountCny: number;
}

export interface LedgerMerchantSummary {
  merchantId: string;
  merchantName: string | null;
  entryCount: number;
  requestCount: number;
  merchantEarningCny: number;
  platformCommissionCny: number;
  usageChargeCny: number;
  adjustCny: number;
  netAmountCny: number;
}

export interface LedgerSummary {
  fromMs: number | null;
  toMs: number | null;
  totalEntries: number;
  totals: {
    usageChargeCny: number;
    merchantEarningCny: number;
    platformCommissionCny: number;
    platformAdjustCny: number;
    adjustCny: number;
    netBalanceCny: number;
  };
  byKind: LedgerKindSummary[];
  byMerchant: LedgerMerchantSummary[];
}

interface LedgerEntryRow extends Record<string, unknown> {
  id: string;
  created_at: number;
  request_id: string | null;
  account_type: string;
  account_id: string;
  kind: string;
  amount_cny: number;
  merchant_id: string | null;
  hop: number;
  note: string;
}

type PreparedStmt = ReturnType<FlashDatabase['raw']['prepare']>;

export class LedgerRepository {
  private stmtInsertEntry: PreparedStmt | null = null;

  constructor(private readonly db: FlashDatabase) {}

  private mapRow(row: LedgerEntryRow): LedgerEntryRecord {
    return {
      id: String(row.id),
      createdAt: Number(row.created_at),
      requestId: row.request_id ? String(row.request_id) : null,
      accountType: row.account_type as LedgerAccountType,
      accountId: String(row.account_id),
      kind: row.kind as LedgerEntryKind,
      amountCny: roundMicroCny(Number(row.amount_cny ?? 0)),
      merchantId: row.merchant_id ? String(row.merchant_id) : null,
      hop: Number(row.hop ?? 0),
      note: String(row.note ?? ''),
    };
  }

  private normalizeEntry(
    input: InsertLedgerEntryInput,
    defaultNow: number,
  ): LedgerEntryRecord {
    if (!VALID_LEDGER_ACCOUNT_TYPES.has(input.accountType)) {
      throw new InvalidLedgerEntryError(
        `Invalid ledger accountType: ${String(input.accountType)}`,
      );
    }
    const accountId = input.accountId?.trim();
    if (!accountId) {
      throw new InvalidLedgerEntryError('Ledger accountId is required');
    }
    if (!VALID_LEDGER_ENTRY_KINDS.has(input.kind)) {
      throw new InvalidLedgerEntryError(
        `Invalid ledger kind: ${String(input.kind)}`,
      );
    }
    if (typeof input.amountCny !== 'number' || !Number.isFinite(input.amountCny)) {
      throw new InvalidLedgerEntryError('Ledger amountCny must be a finite number');
    }
    const hop = input.hop ?? 0;
    if (
      typeof hop !== 'number' ||
      !Number.isInteger(hop) ||
      hop < 0
    ) {
      throw new InvalidLedgerEntryError('Ledger hop must be a non-negative integer');
    }
    if (input.createdAt !== undefined) {
      if (
        typeof input.createdAt !== 'number' ||
        !Number.isFinite(input.createdAt)
      ) {
        throw new InvalidLedgerEntryError(
          'Ledger createdAt must be a finite number',
        );
      }
    }
    const createdAt =
      input.createdAt !== undefined
        ? Math.floor(input.createdAt)
        : defaultNow;

    const id =
      input.id && input.id.trim().length > 0
        ? input.id.trim()
        : `led_${randomHex(6)}`;

    return {
      id,
      createdAt,
      requestId: input.requestId ? input.requestId.trim() || null : null,
      accountType: input.accountType,
      accountId,
      kind: input.kind,
      amountCny: roundMicroCny(input.amountCny),
      merchantId: input.merchantId ? input.merchantId.trim() || null : null,
      hop,
      note: (input.note ?? '').trim().slice(0, 500),
    };
  }

  private getInsertStmt(): PreparedStmt {
    if (!this.stmtInsertEntry) {
      this.stmtInsertEntry = this.db.raw.prepare(
        `INSERT INTO ledger_entries (
          id, created_at, request_id, account_type, account_id,
          kind, amount_cny, merchant_id, hop, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
    }
    return this.stmtInsertEntry;
  }

  public insertEntries(
    entries: InsertLedgerEntryInput[],
    options?: InsertLedgerBatchOptions,
  ): LedgerEntryRecord[] {
    if (entries.length === 0) return [];

    const defaultNow =
      typeof options?.now === 'number' && Number.isFinite(options.now)
        ? Math.floor(options.now)
        : Date.now();
    const normalized = entries.map((item) =>
      this.normalizeEntry(item, defaultNow),
    );
    const stmt = this.getInsertStmt();

    const executeBatch = (): void => {
      for (const rec of normalized) {
        stmt.run(
          rec.id,
          rec.createdAt,
          rec.requestId,
          rec.accountType,
          rec.accountId,
          rec.kind,
          rec.amountCny,
          rec.merchantId,
          rec.hop,
          rec.note,
        );
      }
    };

    if (options?.inTransaction) {
      executeBatch();
      return normalized;
    }

    this.db.withSavepoint('sp_insert_ledger_entries', executeBatch);

    return normalized;
  }

  public queryEntries(
    filter: QueryLedgerEntriesFilter = {},
  ): QueryLedgerEntriesResult {
    const whereClauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.accountType) {
      if (!VALID_LEDGER_ACCOUNT_TYPES.has(filter.accountType)) {
        throw new InvalidLedgerEntryError(
          `Invalid ledger accountType filter: ${String(filter.accountType)}`,
        );
      }
      whereClauses.push('account_type = ?');
      params.push(filter.accountType);
    }
    if (filter.accountId && filter.accountId.trim()) {
      whereClauses.push('account_id = ?');
      params.push(filter.accountId.trim());
    }
    if (filter.merchantId && filter.merchantId.trim()) {
      whereClauses.push('merchant_id = ?');
      params.push(filter.merchantId.trim());
    }
    if (filter.requestId && filter.requestId.trim()) {
      whereClauses.push('request_id = ?');
      params.push(filter.requestId.trim());
    }
    if (filter.kind) {
      if (!VALID_LEDGER_ENTRY_KINDS.has(filter.kind)) {
        throw new InvalidLedgerEntryError(
          `Invalid ledger kind filter: ${String(filter.kind)}`,
        );
      }
      whereClauses.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.fromMs !== undefined && Number.isFinite(filter.fromMs)) {
      whereClauses.push('created_at >= ?');
      params.push(Math.floor(filter.fromMs));
    }
    if (filter.toMs !== undefined && Number.isFinite(filter.toMs)) {
      whereClauses.push('created_at <= ?');
      params.push(Math.floor(filter.toMs));
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const limit =
      typeof filter.limit === 'number' && Number.isFinite(filter.limit)
        ? Math.min(Math.max(Math.floor(filter.limit), 1), 500)
        : 50;
    const offset =
      typeof filter.offset === 'number' && Number.isFinite(filter.offset)
        ? Math.max(Math.floor(filter.offset), 0)
        : 0;

    const countRow = this.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM ledger_entries ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined;

    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM ledger_entries
           ${whereSql}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as LedgerEntryRow[],
    );

    return {
      items: rows.map((row) => this.mapRow(row)),
      total: Number(countRow?.cnt ?? 0),
      limit,
      offset,
    };
  }

  public getSummary(options: LedgerSummaryOptions = {}): LedgerSummary {
    const now =
      typeof options.now === 'number' && Number.isFinite(options.now)
        ? Math.floor(options.now)
        : Date.now();
    let effectiveFromMs: number | null = null;
    if (options.fromMs !== undefined && Number.isFinite(options.fromMs)) {
      effectiveFromMs = Math.floor(options.fromMs);
    } else if (
      options.days !== undefined &&
      Number.isFinite(options.days) &&
      options.days > 0
    ) {
      effectiveFromMs = now - Math.floor(options.days * 24 * 60 * 60 * 1000);
    }

    const effectiveToMs =
      options.toMs !== undefined && Number.isFinite(options.toMs)
        ? Math.floor(options.toMs)
        : null;

    const whereClauses: string[] = [];
    const params: Array<string | number> = [];

    if (effectiveFromMs !== null) {
      whereClauses.push('l.created_at >= ?');
      params.push(effectiveFromMs);
    }
    if (effectiveToMs !== null) {
      whereClauses.push('l.created_at <= ?');
      params.push(effectiveToMs);
    }
    if (options.merchantId && options.merchantId.trim()) {
      whereClauses.push('l.merchant_id = ?');
      params.push(options.merchantId.trim());
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const kindRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT
            l.kind,
            COUNT(*) AS cnt,
            COALESCE(SUM(l.amount_cny), 0) AS total_amount_cny
           FROM ledger_entries l
           ${whereSql}
           GROUP BY l.kind
           ORDER BY l.kind ASC`,
        )
        .all(...params) as Array<{
        kind: string;
        cnt: number;
        total_amount_cny: number;
      }>,
    );

    const byKind: LedgerKindSummary[] = [];
    let totalEntries = 0;
    let usageChargeCny = 0;
    let merchantEarningCny = 0;
    let platformCommissionCny = 0;
    let platformAdjustCny = 0;
    let adjustCny = 0;
    let netBalanceCny = 0;

    for (const row of kindRows) {
      const kind = row.kind as LedgerEntryKind;
      const count = Number(row.cnt ?? 0);
      const totalAmountCny = roundMicroCny(Number(row.total_amount_cny ?? 0));
      byKind.push({ kind, count, totalAmountCny });
      totalEntries += count;
      netBalanceCny += totalAmountCny;
      if (kind === 'usage_charge') usageChargeCny += totalAmountCny;
      else if (kind === 'merchant_earning') merchantEarningCny += totalAmountCny;
      else if (kind === 'platform_commission')
        platformCommissionCny += totalAmountCny;
      else if (kind === 'platform_adjust') platformAdjustCny += totalAmountCny;
      else if (kind === 'adjust') adjustCny += totalAmountCny;
    }

    const merchantClauses = ['l.merchant_id IS NOT NULL', ...whereClauses];
    const merchantWhereSql = `WHERE ${merchantClauses.join(' AND ')}`;

    const merchantRows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT
            l.merchant_id,
            m.name AS merchant_name,
            COUNT(*) AS entry_count,
            COUNT(DISTINCT CASE WHEN l.request_id IS NOT NULL THEN l.request_id END) AS request_count,
            COALESCE(SUM(CASE WHEN l.kind = 'merchant_earning' THEN l.amount_cny ELSE 0 END), 0) AS merchant_earning_cny,
            COALESCE(SUM(CASE WHEN l.kind = 'platform_commission' THEN l.amount_cny ELSE 0 END), 0) AS platform_commission_cny,
            COALESCE(SUM(CASE WHEN l.kind = 'usage_charge' THEN l.amount_cny ELSE 0 END), 0) AS usage_charge_cny,
            COALESCE(SUM(CASE WHEN l.kind = 'adjust' THEN l.amount_cny ELSE 0 END), 0) AS adjust_cny,
            COALESCE(SUM(l.amount_cny), 0) AS net_amount_cny
           FROM ledger_entries l
           LEFT JOIN merchants m ON m.id = l.merchant_id
           ${merchantWhereSql}
           GROUP BY l.merchant_id
           ORDER BY merchant_earning_cny DESC, l.merchant_id ASC`,
        )
        .all(...params) as Array<{
        merchant_id: string;
        merchant_name: string | null;
        entry_count: number;
        request_count: number;
        merchant_earning_cny: number;
        platform_commission_cny: number;
        usage_charge_cny: number;
        adjust_cny: number;
        net_amount_cny: number;
      }>,
    );

    const byMerchant: LedgerMerchantSummary[] = merchantRows.map((row) => ({
      merchantId: String(row.merchant_id),
      merchantName: row.merchant_name ? String(row.merchant_name) : null,
      entryCount: Number(row.entry_count ?? 0),
      requestCount: Number(row.request_count ?? 0),
      merchantEarningCny: roundMicroCny(Number(row.merchant_earning_cny ?? 0)),
      platformCommissionCny: roundMicroCny(
        Number(row.platform_commission_cny ?? 0),
      ),
      usageChargeCny: roundMicroCny(Number(row.usage_charge_cny ?? 0)),
      adjustCny: roundMicroCny(Number(row.adjust_cny ?? 0)),
      netAmountCny: roundMicroCny(Number(row.net_amount_cny ?? 0)),
    }));

    return {
      fromMs: effectiveFromMs,
      toMs: effectiveToMs,
      totalEntries,
      totals: {
        usageChargeCny: roundMicroCny(usageChargeCny),
        merchantEarningCny: roundMicroCny(merchantEarningCny),
        platformCommissionCny: roundMicroCny(platformCommissionCny),
        platformAdjustCny: roundMicroCny(platformAdjustCny),
        adjustCny: roundMicroCny(adjustCny),
        netBalanceCny: roundMicroCny(netBalanceCny),
      },
      byKind,
      byMerchant,
    };
  }
}
