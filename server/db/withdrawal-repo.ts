import crypto from 'node:crypto';
import type { WithdrawalPayoutMethod } from './sqlite/settings-types.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from './sqlite.js';

export type WithdrawalStatus =
  | 'pending_review'
  | 'approved_processing'
  | 'paid'
  | 'rejected'
  | 'cancelled';

export const VALID_WITHDRAWAL_STATUSES = new Set<WithdrawalStatus>([
  'pending_review',
  'approved_processing',
  'paid',
  'rejected',
  'cancelled',
]);

export interface WithdrawalRiskSnapshot {
  reputationScore: number;
  openComplaintsCount: number;
  recent30dComplaintsCount: number;
  cardFundingRatioPct: number;
  isFirstWithdrawal: boolean;
  requestedAmountCny: number;
}

export interface WithdrawalRequestRecord {
  id: string;
  merchantId: string;
  userId: string;
  walletMemberId: string;
  amountMicroCny: number;
  feeMicroCny: number;
  netPayoutMicroCny: number;
  payoutMethod: WithdrawalPayoutMethod;
  payoutAccountEnc: string;
  payoutAccountMasked: string;
  status: WithdrawalStatus;
  riskSnapshot: WithdrawalRiskSnapshot;
  externalPayoutRef: string;
  reviewerUserId: string | null;
  reviewNote: string;
  createdAt: number;
  reviewedAt: number | null;
  paidAt: number | null;
  updatedAt: number;
}

export interface WithdrawalAdminView extends Omit<
  WithdrawalRequestRecord,
  'payoutAccountEnc'
> {
  merchantName: string | null;
  username: string | null;
  displayName: string | null;
  payoutAccountPlain?: string;
}

export interface CreateWithdrawalRowInput {
  id?: string;
  merchantId: string;
  userId: string;
  walletMemberId: string;
  amountMicroCny: number;
  feeMicroCny: number;
  netPayoutMicroCny: number;
  payoutMethod: WithdrawalPayoutMethod;
  payoutAccountEnc: string;
  payoutAccountMasked: string;
  riskSnapshot: WithdrawalRiskSnapshot;
  now?: number;
}

interface WithdrawalRow extends Record<string, unknown> {
  id: string;
  merchant_id: string;
  user_id: string;
  wallet_member_id: string;
  amount_micro_cny: number;
  fee_micro_cny: number;
  net_payout_micro_cny: number;
  payout_method: string;
  payout_account_enc: string;
  payout_account_masked: string;
  status: string;
  risk_snapshot_json: string;
  external_payout_ref: string;
  reviewer_user_id: string | null;
  review_note: string;
  created_at: number;
  reviewed_at: number | null;
  paid_at: number | null;
  updated_at: number;
  merchant_name?: string | null;
  username?: string | null;
  display_name?: string | null;
}

export function maskPayoutAccount(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if (s.includes('@')) {
    const [local, domain] = s.split('@');
    const head = (local ?? '').slice(0, 2);
    return `${head}***@${domain ?? ''}`;
  }
  if (s.length <= 6) {
    return `${s.slice(0, 2)}***`;
  }
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

function parseRiskSnapshot(raw: string): WithdrawalRiskSnapshot {
  try {
    const obj = JSON.parse(raw || '{}') as Partial<WithdrawalRiskSnapshot>;
    return {
      reputationScore: Number(obj.reputationScore ?? 100),
      openComplaintsCount: Number(obj.openComplaintsCount ?? 0),
      recent30dComplaintsCount: Number(obj.recent30dComplaintsCount ?? 0),
      cardFundingRatioPct: Number(obj.cardFundingRatioPct ?? 0),
      isFirstWithdrawal: Boolean(obj.isFirstWithdrawal),
      requestedAmountCny: Number(obj.requestedAmountCny ?? 0),
    };
  } catch {
    return {
      reputationScore: 100,
      openComplaintsCount: 0,
      recent30dComplaintsCount: 0,
      cardFundingRatioPct: 0,
      isFirstWithdrawal: true,
      requestedAmountCny: 0,
    };
  }
}

function mapRow(row: WithdrawalRow): WithdrawalRequestRecord {
  const method =
    row.payout_method === 'alipay' ||
    row.payout_method === 'wechat' ||
    row.payout_method === 'bank' ||
    row.payout_method === 'usdt' ||
    row.payout_method === 'stripe'
      ? row.payout_method
      : 'alipay';
  const status: WithdrawalStatus = VALID_WITHDRAWAL_STATUSES.has(
    row.status as WithdrawalStatus,
  )
    ? (row.status as WithdrawalStatus)
    : 'pending_review';
  return {
    id: String(row.id),
    merchantId: String(row.merchant_id),
    userId: String(row.user_id),
    walletMemberId: String(row.wallet_member_id),
    amountMicroCny: Math.trunc(Number(row.amount_micro_cny ?? 0)),
    feeMicroCny: Math.trunc(Number(row.fee_micro_cny ?? 0)),
    netPayoutMicroCny: Math.trunc(Number(row.net_payout_micro_cny ?? 0)),
    payoutMethod: method,
    payoutAccountEnc: String(row.payout_account_enc ?? ''),
    payoutAccountMasked: String(row.payout_account_masked ?? ''),
    status,
    riskSnapshot: parseRiskSnapshot(String(row.risk_snapshot_json ?? '{}')),
    externalPayoutRef: String(row.external_payout_ref ?? ''),
    reviewerUserId: row.reviewer_user_id ? String(row.reviewer_user_id) : null,
    reviewNote: String(row.review_note ?? ''),
    createdAt: Number(row.created_at),
    reviewedAt:
      row.reviewed_at !== null && row.reviewed_at !== undefined
        ? Number(row.reviewed_at)
        : null,
    paidAt:
      row.paid_at !== null && row.paid_at !== undefined
        ? Number(row.paid_at)
        : null,
    updatedAt: Number(row.updated_at),
  };
}

export class WithdrawalRepository {
  constructor(private readonly db: FlashDatabase) {}

  public create(input: CreateWithdrawalRowInput): WithdrawalRequestRecord {
    const id = input.id?.trim() || `wd_${crypto.randomBytes(6).toString('hex')}`;
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    this.db.raw
      .prepare(
        `INSERT INTO withdrawal_requests (
          id, merchant_id, user_id, wallet_member_id,
          amount_micro_cny, fee_micro_cny, net_payout_micro_cny,
          payout_method, payout_account_enc, payout_account_masked,
          status, risk_snapshot_json, external_payout_ref,
          reviewer_user_id, review_note,
          created_at, reviewed_at, paid_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', ?, '', NULL, '', ?, NULL, NULL, ?)`,
      )
      .run(
        id,
        input.merchantId,
        input.userId,
        input.walletMemberId,
        Math.trunc(input.amountMicroCny),
        Math.trunc(input.feeMicroCny),
        Math.trunc(input.netPayoutMicroCny),
        input.payoutMethod,
        input.payoutAccountEnc,
        input.payoutAccountMasked,
        JSON.stringify(input.riskSnapshot),
        now,
        now,
      );
    return this.getById(id)!;
  }

  public getById(id: string): WithdrawalRequestRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM withdrawal_requests WHERE id = ? LIMIT 1')
        .get(id.trim()) as WithdrawalRow | undefined,
    );
    return row ? mapRow(row) : undefined;
  }

  public countPaidByMerchant(merchantId: string): number {
    const row = this.db.raw
      .prepare(
        "SELECT COUNT(*) AS cnt FROM withdrawal_requests WHERE merchant_id = ? AND status = 'paid'",
      )
      .get(merchantId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public listByMerchant(
    merchantId: string,
    opts?: { status?: WithdrawalStatus; limit?: number; offset?: number },
  ): { items: Array<Omit<WithdrawalRequestRecord, 'payoutAccountEnc'>>; total: number } {
    const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 20)));
    const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const where: string[] = ['merchant_id = ?'];
    const params: Array<string | number> = [merchantId];
    if (opts?.status) {
      where.push('status = ?');
      params.push(opts.status);
    }
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const countRow = this.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM withdrawal_requests ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined;
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM withdrawal_requests
           ${whereSql}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as WithdrawalRow[],
    );
    return {
      items: rows.map((r) => {
        const { payoutAccountEnc: _enc, ...safe } = mapRow(r);
        return safe;
      }),
      total: Number(countRow?.cnt ?? 0),
    };
  }

  public listAdmin(opts?: {
    status?: WithdrawalStatus;
    merchantId?: string;
    limit?: number;
    offset?: number;
  }): { items: WithdrawalAdminView[]; total: number } {
    const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 30)));
    const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.status) {
      where.push('w.status = ?');
      params.push(opts.status);
    }
    if (opts?.merchantId) {
      where.push('w.merchant_id = ?');
      params.push(opts.merchantId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const countRow = this.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM withdrawal_requests w ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined;
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT w.*, m.name AS merchant_name, u.username, u.display_name
           FROM withdrawal_requests w
           LEFT JOIN merchants m ON m.id = w.merchant_id
           LEFT JOIN users u ON u.id = w.user_id
           ${whereSql}
           ORDER BY w.created_at DESC, w.rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as WithdrawalRow[],
    );
    return {
      items: rows.map((r) => {
        const { payoutAccountEnc: _enc, ...safe } = mapRow(r);
        return {
          ...safe,
          merchantName: r.merchant_name ? String(r.merchant_name) : null,
          username: r.username ? String(r.username) : null,
          displayName: r.display_name ? String(r.display_name) : null,
        };
      }),
      total: Number(countRow?.cnt ?? 0),
    };
  }

  public updateStatusCas(params: {
    id: string;
    expectedStatuses: WithdrawalStatus[];
    nextStatus: WithdrawalStatus;
    reviewerUserId?: string | null;
    reviewNote?: string;
    externalPayoutRef?: string;
    reviewedAt?: number | null;
    paidAt?: number | null;
    now: number;
  }): boolean {
    if (params.expectedStatuses.length === 0) return false;
    const placeholders = params.expectedStatuses.map(() => '?').join(', ');
    const res = this.db.raw
      .prepare(
        `UPDATE withdrawal_requests
         SET status = ?,
             reviewer_user_id = COALESCE(?, reviewer_user_id),
             review_note = CASE WHEN ? <> '' THEN ? ELSE review_note END,
             external_payout_ref = CASE WHEN ? <> '' THEN ? ELSE external_payout_ref END,
             reviewed_at = COALESCE(?, reviewed_at),
             paid_at = COALESCE(?, paid_at),
             updated_at = ?
         WHERE id = ? AND status IN (${placeholders})`,
      )
      .run(
        params.nextStatus,
        params.reviewerUserId ?? null,
        params.reviewNote ?? '',
        params.reviewNote ?? '',
        params.externalPayoutRef ?? '',
        params.externalPayoutRef ?? '',
        params.reviewedAt ?? null,
        params.paidAt ?? null,
        params.now,
        params.id,
        ...params.expectedStatuses,
      );
    return Number(res.changes) === 1;
  }
}
