import crypto from 'node:crypto';
import { toPlainArray, toPlainObject, type FlashDatabase } from './sqlite.js';
import {
  PaymentConflictError,
  VALID_PAYMENT_ORDER_STATUSES,
  VALID_PAYMENT_PROVIDERS,
  type PaymentChannelMethod,
  type PaymentOrderAdminView,
  type PaymentOrderKind,
  type PaymentOrderRecord,
  type PaymentOrderStatus,
  type PaymentProviderId,
  type PaymentRefundKind,
  type PaymentRefundRecord,
  type PaymentRefundStatus,
  type ReconciliationRunRecord,
} from '../core/payments/types.js';

interface PaymentOrderRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  wallet_member_id: string;
  provider: string;
  channel_method: string;
  order_kind: string;
  plan_code: string | null;
  external_txn_id: string | null;
  status: string;
  amount_micro_cny: number;
  bonus_micro_cny: number;
  currency: string;
  original_amount_minor: number;
  fx_rate_micro: number;
  paid_amount_micro_cny: number;
  rate_version?: number;
  credits_per_cny_micro?: number;
  base_credits_micro?: number;
  bonus_credits_micro?: number;
  rounding_tail_credits_micro?: number;
  raw_meta_json: string;
  created_at: number;
  paid_at: number | null;
  updated_at: number;
  username?: string | null;
  display_name?: string | null;
  settled_refund_micro_cny?: number | null;
}

interface PaymentRefundRow extends Record<string, unknown> {
  id: string;
  order_id: string;
  provider: string;
  external_refund_id: string;
  kind: string;
  refund_micro_cny: number;
  bonus_clawback_micro_cny: number;
  refund_credits_micro?: number;
  bonus_clawback_credits_micro?: number;
  status: string;
  reason: string;
  created_at: number;
  settled_at: number | null;
}

interface ReconciliationRunRow extends Record<string, unknown> {
  id: string;
  checked_at: number;
  ledger_zero_sum_ok: number;
  wallet_invariant_ok: number;
  payment_ledger_match_ok: number;
  diff_micro_cny: number;
  details_json: string;
}

export interface CreatePaymentOrderInput {
  id?: string;
  userId: string;
  walletMemberId: string;
  provider: PaymentProviderId;
  channelMethod: PaymentChannelMethod;
  orderKind: PaymentOrderKind;
  planCode: string | null;
  amountMicroCny: number;
  bonusMicroCny: number;
  currency: string;
  originalAmountMinor: number;
  fxRateMicro: number;
  rateVersion?: number;
  creditsPerCnyMicro?: number;
  baseCreditsMicro?: number;
  bonusCreditsMicro?: number;
  roundingTailCreditsMicro?: number;
  rawMeta?: Record<string, unknown>;
  now?: number;
}

export interface ListPaymentOrdersFilter {
  userId?: string;
  status?: PaymentOrderStatus;
  provider?: PaymentProviderId;
  externalTxnId?: string;
  q?: string;
  fromMs?: number;
  toMs?: number;
  limit?: number;
  offset?: number;
}

export interface InsertPaymentRefundInput {
  id?: string;
  orderId: string;
  provider: PaymentProviderId;
  externalRefundId: string;
  kind: PaymentRefundKind;
  refundMicroCny: number;
  bonusClawbackMicroCny: number;
  refundCreditsMicro?: number;
  bonusClawbackCreditsMicro?: number;
  status?: PaymentRefundStatus;
  reason?: string;
  now?: number;
  settledAt?: number | null;
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.toLowerCase().includes('unique constraint failed')
  );
}

export class PaymentRepository {
  constructor(private readonly db: FlashDatabase) {}

  private mapOrderRow(row: PaymentOrderRow): PaymentOrderRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      walletMemberId: String(row.wallet_member_id),
      provider: (row.provider === 'stripe' ||
      row.provider === 'alipay_official' ||
      row.provider === 'wechat_official'
        ? row.provider
        : 'epay') as PaymentProviderId,
      channelMethod: (
        row.channel_method === 'wechat'
          ? 'wechat'
          : row.channel_method === 'card'
            ? 'card'
            : 'alipay'
      ) as PaymentChannelMethod,
      orderKind: (row.order_kind === 'plan' ? 'plan' : 'topup') as PaymentOrderKind,
      planCode: row.plan_code ? String(row.plan_code) : null,
      externalTxnId: row.external_txn_id ? String(row.external_txn_id) : null,
      status: String(row.status) as PaymentOrderStatus,
      amountMicroCny: Math.trunc(Number(row.amount_micro_cny ?? 0)),
      bonusMicroCny: Math.trunc(Number(row.bonus_micro_cny ?? 0)),
      currency: String(row.currency ?? 'CNY').toUpperCase(),
      originalAmountMinor: Math.trunc(Number(row.original_amount_minor ?? 0)),
      fxRateMicro: Math.trunc(Number(row.fx_rate_micro ?? 1_000_000)),
      paidAmountMicroCny: Math.trunc(Number(row.paid_amount_micro_cny ?? 0)),
      rateVersion: Math.max(1, Math.trunc(Number(row.rate_version ?? 1))),
      creditsPerCnyMicro: Math.max(
        1,
        Math.trunc(Number(row.credits_per_cny_micro ?? 1_000_000)),
      ),
      baseCreditsMicro: Math.max(
        0,
        Math.trunc(Number(row.base_credits_micro ?? 0)),
      ),
      bonusCreditsMicro: Math.max(
        0,
        Math.trunc(Number(row.bonus_credits_micro ?? 0)),
      ),
      roundingTailCreditsMicro: Math.trunc(
        Number(row.rounding_tail_credits_micro ?? 0),
      ),
      rawMeta: parseJsonObject(row.raw_meta_json),
      createdAt: Number(row.created_at),
      paidAt:
        row.paid_at !== null && row.paid_at !== undefined
          ? Number(row.paid_at)
          : null,
      updatedAt: Number(row.updated_at),
    };
  }

  private mapRefundRow(row: PaymentRefundRow): PaymentRefundRecord {
    return {
      id: String(row.id),
      orderId: String(row.order_id),
      provider: (row.provider === 'stripe' ||
      row.provider === 'alipay_official' ||
      row.provider === 'wechat_official'
        ? row.provider
        : 'epay') as PaymentProviderId,
      externalRefundId: String(row.external_refund_id),
      kind: (row.kind === 'dispute' ? 'dispute' : 'refund') as PaymentRefundKind,
      refundMicroCny: Math.trunc(Number(row.refund_micro_cny ?? 0)),
      bonusClawbackMicroCny: Math.trunc(Number(row.bonus_clawback_micro_cny ?? 0)),
      refundCreditsMicro: Math.max(
        0,
        Math.trunc(Number(row.refund_credits_micro ?? 0)),
      ),
      bonusClawbackCreditsMicro: Math.max(
        0,
        Math.trunc(Number(row.bonus_clawback_credits_micro ?? 0)),
      ),
      status: String(row.status) as PaymentRefundStatus,
      reason: String(row.reason ?? ''),
      createdAt: Number(row.created_at),
      settledAt:
        row.settled_at !== null && row.settled_at !== undefined
          ? Number(row.settled_at)
          : null,
    };
  }

  private mapReconciliationRow(row: ReconciliationRunRow): ReconciliationRunRecord {
    return {
      id: String(row.id),
      checkedAt: Number(row.checked_at),
      ledgerZeroSumOk: Number(row.ledger_zero_sum_ok) === 1,
      walletInvariantOk: Number(row.wallet_invariant_ok) === 1,
      paymentLedgerMatchOk: Number(row.payment_ledger_match_ok) === 1,
      diffMicroCny: Math.trunc(Number(row.diff_micro_cny ?? 0)),
      details: parseJsonObject(row.details_json),
    };
  }

  public createOrder(input: CreatePaymentOrderInput): PaymentOrderRecord {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const id =
      input.id?.trim() ||
      `ord_${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}_${crypto.randomBytes(6).toString('hex')}`;

    const rateVersion = Math.max(1, Math.trunc(input.rateVersion ?? 1));
    const creditsPerCnyMicro = Math.max(
      1,
      Math.trunc(input.creditsPerCnyMicro ?? 1_000_000),
    );
    const baseCreditsMicro =
      input.baseCreditsMicro !== undefined
        ? Math.max(0, Math.trunc(input.baseCreditsMicro))
        : Math.round((Math.trunc(input.amountMicroCny) * creditsPerCnyMicro) / 1_000_000);
    const bonusCreditsMicro =
      input.bonusCreditsMicro !== undefined
        ? Math.max(0, Math.trunc(input.bonusCreditsMicro))
        : Math.round((Math.trunc(input.bonusMicroCny) * creditsPerCnyMicro) / 1_000_000);
    const roundingTailCreditsMicro = Math.trunc(
      input.roundingTailCreditsMicro ?? 0,
    );

    this.db.raw
      .prepare(
        `INSERT INTO payment_orders (
          id, user_id, wallet_member_id, provider, channel_method,
          order_kind, plan_code, external_txn_id, status,
          amount_micro_cny, bonus_micro_cny, currency,
          original_amount_minor, fx_rate_micro, paid_amount_micro_cny,
          rate_version, credits_per_cny_micro, base_credits_micro,
          bonus_credits_micro, rounding_tail_credits_micro,
          raw_meta_json, created_at, paid_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'pending', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        id,
        input.userId,
        input.walletMemberId,
        input.provider,
        input.channelMethod,
        input.orderKind,
        input.planCode,
        Math.trunc(input.amountMicroCny),
        Math.trunc(input.bonusMicroCny),
        input.currency.toUpperCase(),
        Math.trunc(input.originalAmountMinor),
        Math.trunc(input.fxRateMicro),
        rateVersion,
        creditsPerCnyMicro,
        baseCreditsMicro,
        bonusCreditsMicro,
        roundingTailCreditsMicro,
        JSON.stringify(input.rawMeta ?? {}),
        now,
        now,
      );

    return this.getOrderById(id)!;
  }

  public getOrderById(id: string): PaymentOrderRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM payment_orders WHERE id = ? LIMIT 1')
        .get(id.trim()) as PaymentOrderRow | undefined,
    );
    return row ? this.mapOrderRow(row) : undefined;
  }

  public getOrderByExternalTxn(
    provider: PaymentProviderId,
    externalTxnId: string,
  ): PaymentOrderRecord | undefined {
    const trimmed = externalTxnId.trim();
    if (!trimmed) return undefined;
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM payment_orders WHERE provider = ? AND external_txn_id = ? LIMIT 1',
        )
        .get(provider, trimmed) as PaymentOrderRow | undefined,
    );
    return row ? this.mapOrderRow(row) : undefined;
  }

  public getOrderByProviderSessionId(
    provider: PaymentProviderId,
    sessionId: string,
  ): PaymentOrderRecord | undefined {
    const trimmed = sessionId.trim();
    if (!trimmed) return undefined;
    const row = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT * FROM payment_orders
           WHERE provider = ?
             AND json_extract(raw_meta_json, '$.providerSessionId') = ?
           LIMIT 1`,
        )
        .get(provider, trimmed) as PaymentOrderRow | undefined,
    );
    return row ? this.mapOrderRow(row) : undefined;
  }

  public countUserPaidOrdersForPlan(userId: string, planCode: string): number {
    const row = this.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt FROM payment_orders
         WHERE user_id = ?
           AND plan_code = ?
           AND status IN ('paid', 'refunded', 'disputed')`,
      )
      .get(userId, planCode) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public countUserPaidOnlineOrders(userId: string): number {
    const row = this.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt FROM payment_orders
         WHERE user_id = ?
           AND status IN ('paid', 'refunded', 'disputed')`,
      )
      .get(userId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public listOrders(filter: ListPaymentOrdersFilter = {}): {
    items: PaymentOrderAdminView[];
    total: number;
    limit: number;
    offset: number;
  } {
    const whereClauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.userId?.trim()) {
      whereClauses.push('o.user_id = ?');
      params.push(filter.userId.trim());
    }
    if (filter.status && VALID_PAYMENT_ORDER_STATUSES.has(filter.status)) {
      whereClauses.push('o.status = ?');
      params.push(filter.status);
    }
    if (filter.provider && VALID_PAYMENT_PROVIDERS.has(filter.provider)) {
      whereClauses.push('o.provider = ?');
      params.push(filter.provider);
    }
    if (filter.externalTxnId?.trim()) {
      whereClauses.push('o.external_txn_id = ?');
      params.push(filter.externalTxnId.trim());
    }
    if (filter.q?.trim()) {
      const pattern = `%${filter.q.trim()}%`;
      whereClauses.push(
        '(o.id LIKE ? OR o.external_txn_id LIKE ? OR o.user_id LIKE ? OR o.plan_code LIKE ? OR u.username LIKE ?)',
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }
    if (filter.fromMs !== undefined && Number.isFinite(filter.fromMs)) {
      whereClauses.push('o.created_at >= ?');
      params.push(Math.floor(filter.fromMs));
    }
    if (filter.toMs !== undefined && Number.isFinite(filter.toMs)) {
      whereClauses.push('o.created_at <= ?');
      params.push(Math.floor(filter.toMs));
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(Math.floor(filter.limit ?? 50), 1), 200);
    const offset = Math.max(Math.floor(filter.offset ?? 0), 0);

    const countRow = this.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM payment_orders o
         LEFT JOIN users u ON u.id = o.user_id
         ${whereSql}`,
      )
      .get(...params) as { cnt?: number } | undefined;

    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT o.*,
                  u.username,
                  u.display_name,
                  COALESCE(rf.refunded_micro, 0) AS settled_refund_micro_cny
           FROM payment_orders o
           LEFT JOIN users u ON u.id = o.user_id
           LEFT JOIN (
             SELECT order_id, SUM(refund_micro_cny) AS refunded_micro
             FROM payment_refunds
             WHERE status = 'settled'
             GROUP BY order_id
           ) rf ON rf.order_id = o.id
           ${whereSql}
           ORDER BY o.created_at DESC, o.rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as PaymentOrderRow[],
    );

    return {
      items: rows.map((row) => {
        const mapped = this.mapOrderRow(row);
        const settledRefundMicroCny = Math.max(
          0,
          Math.trunc(Number(row.settled_refund_micro_cny ?? 0)),
        );
        const remainingRefundableMicroCny =
          mapped.status === 'paid' ||
          mapped.status === 'refunded' ||
          mapped.status === 'disputed'
            ? Math.max(0, mapped.paidAmountMicroCny - settledRefundMicroCny)
            : 0;
        return {
          ...mapped,
          username: row.username ? String(row.username) : null,
          displayName: row.display_name ? String(row.display_name) : null,
          settledRefundMicroCny,
          remainingRefundableMicroCny,
        };
      }),
      total: Number(countRow?.cnt ?? 0),
      limit,
      offset,
    };
  }

  public updateOrderMeta(
    id: string,
    patch: Record<string, unknown>,
    now = Date.now(),
  ): PaymentOrderRecord | undefined {
    const existing = this.getOrderById(id);
    if (!existing) return undefined;
    const merged = { ...existing.rawMeta, ...patch };
    this.db.raw
      .prepare(
        'UPDATE payment_orders SET raw_meta_json = ?, updated_at = ? WHERE id = ?',
      )
      .run(JSON.stringify(merged), Math.floor(now), id);
    return this.getOrderById(id);
  }

  /**
   * Strict Compare-And-Swap transition: pending (or expired when allowExpired) -> paid.
   * Caller must execute inside a SAVEPOINT and check `changed === true` before
   * crediting wallets or ledger entries.
   */
  public casMarkOrderPaid(params: {
    orderId: string;
    externalTxnId: string;
    paidAmountMicroCny: number;
    metaPatch?: Record<string, unknown>;
    allowExpired?: boolean;
    now: number;
  }): {
    changed: boolean;
    previousStatus: PaymentOrderStatus | null;
    order: PaymentOrderRecord | undefined;
  } {
    const existing = this.getOrderById(params.orderId);
    if (!existing) {
      return { changed: false, previousStatus: null, order: undefined };
    }
    const mergedMeta = params.metaPatch
      ? { ...existing.rawMeta, ...params.metaPatch }
      : existing.rawMeta;
    const statusWhere =
      params.allowExpired === false
        ? "status = 'pending'"
        : "status IN ('pending', 'expired')";
    try {
      const res = this.db.raw
        .prepare(
          `UPDATE payment_orders
           SET status = 'paid',
               external_txn_id = ?,
               paid_amount_micro_cny = ?,
               paid_at = ?,
               updated_at = ?,
               raw_meta_json = ?
           WHERE id = ? AND ${statusWhere}`,
        )
        .run(
          params.externalTxnId.trim(),
          Math.trunc(params.paidAmountMicroCny),
          Math.floor(params.now),
          Math.floor(params.now),
          JSON.stringify(mergedMeta),
          params.orderId,
        );
      return {
        changed: Number(res.changes) === 1,
        previousStatus: existing.status,
        order: this.getOrderById(params.orderId),
      };
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new PaymentConflictError(
          `外部支付单号「${params.externalTxnId}」已绑定至其他订单`,
        );
      }
      throw err;
    }
  }

  public updateOrderStatus(
    orderId: string,
    nextStatus: PaymentOrderStatus,
    now = Date.now(),
    expectedStatuses?: readonly PaymentOrderStatus[],
  ): boolean {
    if (expectedStatuses && expectedStatuses.length > 0) {
      const placeholders = expectedStatuses.map(() => '?').join(', ');
      const res = this.db.raw
        .prepare(
          `UPDATE payment_orders
           SET status = ?, updated_at = ?
           WHERE id = ? AND status IN (${placeholders})`,
        )
        .run(nextStatus, Math.floor(now), orderId, ...expectedStatuses);
      return Number(res.changes) === 1;
    }
    const res = this.db.raw
      .prepare('UPDATE payment_orders SET status = ?, updated_at = ? WHERE id = ?')
      .run(nextStatus, Math.floor(now), orderId);
    return Number(res.changes) === 1;
  }

  public expireStalePendingOrders(
    provider: PaymentProviderId,
    cutoffMs: number,
    now = Date.now(),
  ): number {
    const res = this.db.raw
      .prepare(
        `UPDATE payment_orders
         SET status = 'expired', updated_at = ?
         WHERE provider = ? AND status = 'pending' AND created_at < ?`,
      )
      .run(Math.floor(now), provider, Math.floor(cutoffMs));
    return Number(res.changes ?? 0);
  }

  public getRefundByExternalId(
    provider: PaymentProviderId,
    externalRefundId: string,
  ): PaymentRefundRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM payment_refunds WHERE provider = ? AND external_refund_id = ? LIMIT 1',
        )
        .get(provider, externalRefundId.trim()) as PaymentRefundRow | undefined,
    );
    return row ? this.mapRefundRow(row) : undefined;
  }

  public insertRefund(input: InsertPaymentRefundInput): {
    inserted: boolean;
    refund: PaymentRefundRecord;
  } {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const id = input.id?.trim() || `ref_${crypto.randomBytes(6).toString('hex')}`;
    const status: PaymentRefundStatus = input.status ?? 'settled';
    const settledAt =
      input.settledAt !== undefined
        ? input.settledAt
        : status === 'settled'
          ? now
          : null;

    try {
      this.db.raw
        .prepare(
          `INSERT INTO payment_refunds (
            id, order_id, provider, external_refund_id, kind,
            refund_micro_cny, bonus_clawback_micro_cny,
            refund_credits_micro, bonus_clawback_credits_micro,
            status, reason, created_at, settled_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.orderId,
          input.provider,
          input.externalRefundId.trim(),
          input.kind,
          Math.trunc(input.refundMicroCny),
          Math.trunc(input.bonusClawbackMicroCny),
          Math.max(0, Math.trunc(input.refundCreditsMicro ?? 0)),
          Math.max(0, Math.trunc(input.bonusClawbackCreditsMicro ?? 0)),
          status,
          (input.reason ?? '').trim().slice(0, 300),
          now,
          settledAt,
        );
      return {
        inserted: true,
        refund: this.getRefundByExternalId(
          input.provider,
          input.externalRefundId,
        )!,
      };
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const existing = this.getRefundByExternalId(
          input.provider,
          input.externalRefundId,
        );
        if (existing) {
          return { inserted: false, refund: existing };
        }
      }
      throw err;
    }
  }

  public listRefundsByOrderId(orderId: string): PaymentRefundRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          'SELECT * FROM payment_refunds WHERE order_id = ? ORDER BY created_at DESC, rowid DESC',
        )
        .all(orderId.trim()) as PaymentRefundRow[],
    );
    return rows.map((row) => this.mapRefundRow(row));
  }

  public sumSettledRefundsForOrder(orderId: string): {
    refundMicroCny: number;
    bonusClawbackMicroCny: number;
    refundCreditsMicro: number;
    bonusClawbackCreditsMicro: number;
    count: number;
  } {
    const row = this.db.raw
      .prepare(
        `SELECT
          COALESCE(SUM(refund_micro_cny), 0) AS refund_micro_cny,
          COALESCE(SUM(bonus_clawback_micro_cny), 0) AS bonus_clawback_micro_cny,
          COALESCE(SUM(refund_credits_micro), 0) AS refund_credits_micro,
          COALESCE(SUM(bonus_clawback_credits_micro), 0) AS bonus_clawback_credits_micro,
          COUNT(*) AS refund_count
         FROM payment_refunds
         WHERE order_id = ? AND status = 'settled'`,
      )
      .get(orderId.trim()) as
      | {
          refund_micro_cny?: number;
          bonus_clawback_micro_cny?: number;
          refund_credits_micro?: number;
          bonus_clawback_credits_micro?: number;
          refund_count?: number;
        }
      | undefined;
    return {
      refundMicroCny: Math.trunc(Number(row?.refund_micro_cny ?? 0)),
      bonusClawbackMicroCny: Math.trunc(
        Number(row?.bonus_clawback_micro_cny ?? 0),
      ),
      refundCreditsMicro: Math.trunc(Number(row?.refund_credits_micro ?? 0)),
      bonusClawbackCreditsMicro: Math.trunc(
        Number(row?.bonus_clawback_credits_micro ?? 0),
      ),
      count: Math.trunc(Number(row?.refund_count ?? 0)),
    };
  }

  public insertReconciliationRun(input: {
    id?: string;
    checkedAt: number;
    ledgerZeroSumOk: boolean;
    walletInvariantOk: boolean;
    paymentLedgerMatchOk: boolean;
    diffMicroCny: number;
    details: Record<string, unknown>;
  }): ReconciliationRunRecord {
    const id = input.id?.trim() || `rec_${crypto.randomBytes(6).toString('hex')}`;
    this.db.raw
      .prepare(
        `INSERT INTO reconciliation_runs (
          id, checked_at, ledger_zero_sum_ok, wallet_invariant_ok,
          payment_ledger_match_ok, diff_micro_cny, details_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        Math.floor(input.checkedAt),
        input.ledgerZeroSumOk ? 1 : 0,
        input.walletInvariantOk ? 1 : 0,
        input.paymentLedgerMatchOk ? 1 : 0,
        Math.trunc(input.diffMicroCny),
        JSON.stringify(input.details ?? {}),
      );

    return {
      id,
      checkedAt: Math.floor(input.checkedAt),
      ledgerZeroSumOk: input.ledgerZeroSumOk,
      walletInvariantOk: input.walletInvariantOk,
      paymentLedgerMatchOk: input.paymentLedgerMatchOk,
      diffMicroCny: Math.trunc(input.diffMicroCny),
      details: input.details ?? {},
    };
  }

  public getLatestReconciliationRun(): ReconciliationRunRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM reconciliation_runs ORDER BY checked_at DESC, rowid DESC LIMIT 1',
        )
        .get() as ReconciliationRunRow | undefined,
    );
    return row ? this.mapReconciliationRow(row) : null;
  }

  public listReconciliationRuns(limit = 30): ReconciliationRunRecord[] {
    const safeLimit = Math.min(Math.max(Math.floor(limit || 30), 1), 200);
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          'SELECT * FROM reconciliation_runs ORDER BY checked_at DESC, rowid DESC LIMIT ?',
        )
        .all(safeLimit) as ReconciliationRunRow[],
    );
    return rows.map((row) => this.mapReconciliationRow(row));
  }
}
