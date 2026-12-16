import { randomHex } from '../crypto.js';
import { toPlainArray, toPlainObject, type FlashDatabase } from '../sqlite.js';

export type MediaHoldTier = 'scoped_promo' | 'plan' | 'general_promo' | 'paid';
export type MediaHoldStatus = 'active' | 'settled' | 'released';
export type MediaReceiptTerminalKind = 'settled' | 'released';

export interface MediaHoldRecord {
  id: string;
  taskId: string;
  requestId: string;
  seq: number;
  tier: MediaHoldTier;
  userId: string | null;
  walletMemberId: string | null;
  apiKeyId: string | null;
  grantId: string | null;
  subscriptionId: string | null;
  authorizedAt: number;
  reservedMicroCny: number;
  settledMicroCny: number;
  releasedMicroCny: number;
  reservedCreditsMicro: number;
  settledCreditsMicro: number;
  releasedCreditsMicro: number;
  status: MediaHoldStatus;
  createdAt: number;
  updatedAt: number;
}

export interface InsertMediaHoldInput {
  id?: string;
  taskId: string;
  requestId: string;
  seq: number;
  tier: MediaHoldTier;
  userId?: string | null;
  walletMemberId?: string | null;
  apiKeyId?: string | null;
  grantId?: string | null;
  subscriptionId?: string | null;
  authorizedAt: number;
  reservedMicroCny: number;
  reservedCreditsMicro: number;
  now?: number;
}

export interface MediaSettlementReceiptRecord {
  taskId: string;
  requestId: string;
  terminalKind: MediaReceiptTerminalKind;
  settledMicroCny: number;
  settledCreditsMicro: number;
  releasedMicroCny: number;
  releasedCreditsMicro: number;
  overAuthDeltaCreditsMicro: number;
  purchaseCostMicroCny: number | null;
  lateBillVarianceCreditsMicro: number;
  varianceReason: string;
  breakdownJson: string;
  settledAt: number;
  updatedAt: number;
}

function mapHoldRow(row: Record<string, unknown>): MediaHoldRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    requestId: String(row.request_id),
    seq: Math.trunc(Number(row.seq ?? 0)),
    tier: String(row.tier) as MediaHoldTier,
    userId: row.user_id ? String(row.user_id) : null,
    walletMemberId: row.wallet_member_id ? String(row.wallet_member_id) : null,
    apiKeyId: row.api_key_id ? String(row.api_key_id) : null,
    grantId: row.grant_id ? String(row.grant_id) : null,
    subscriptionId: row.subscription_id ? String(row.subscription_id) : null,
    authorizedAt: Math.trunc(Number(row.authorized_at ?? 0)),
    reservedMicroCny: Math.trunc(Number(row.reserved_micro_cny ?? 0)),
    settledMicroCny: Math.trunc(Number(row.settled_micro_cny ?? 0)),
    releasedMicroCny: Math.trunc(Number(row.released_micro_cny ?? 0)),
    reservedCreditsMicro: Math.trunc(Number(row.reserved_credits_micro ?? 0)),
    settledCreditsMicro: Math.trunc(Number(row.settled_credits_micro ?? 0)),
    releasedCreditsMicro: Math.trunc(Number(row.released_credits_micro ?? 0)),
    status: String(row.status) as MediaHoldStatus,
    createdAt: Math.trunc(Number(row.created_at ?? 0)),
    updatedAt: Math.trunc(Number(row.updated_at ?? 0)),
  };
}

function mapReceiptRow(row: Record<string, unknown>): MediaSettlementReceiptRecord {
  return {
    taskId: String(row.task_id),
    requestId: String(row.request_id),
    terminalKind: String(row.terminal_kind) as MediaReceiptTerminalKind,
    settledMicroCny: Math.trunc(Number(row.settled_micro_cny ?? 0)),
    settledCreditsMicro: Math.trunc(Number(row.settled_credits_micro ?? 0)),
    releasedMicroCny: Math.trunc(Number(row.released_micro_cny ?? 0)),
    releasedCreditsMicro: Math.trunc(Number(row.released_credits_micro ?? 0)),
    overAuthDeltaCreditsMicro: Math.trunc(
      Number(row.over_auth_delta_credits_micro ?? 0),
    ),
    purchaseCostMicroCny:
      row.purchase_cost_micro_cny !== null &&
      row.purchase_cost_micro_cny !== undefined
        ? Math.trunc(Number(row.purchase_cost_micro_cny))
        : null,
    lateBillVarianceCreditsMicro: Math.trunc(
      Number(row.late_bill_variance_credits_micro ?? 0),
    ),
    varianceReason: String(row.variance_reason ?? ''),
    breakdownJson: String(row.breakdown_json ?? '{}'),
    settledAt: Math.trunc(Number(row.settled_at ?? 0)),
    updatedAt: Math.trunc(Number(row.updated_at ?? 0)),
  };
}

function safeAggregateMicro(
  db: FlashDatabase | undefined,
  sql: string,
  params: Array<string | number>,
): number {
  if (!db) return 0;
  try {
    const row = db.raw.prepare(sql).get(...params) as
      | { total?: number | null }
      | undefined;
    const val = Math.trunc(Number(row?.total ?? 0));
    return val > 0 ? val : 0;
  } catch {
    // Gracefully return 0 if an isolated synthetic legacy DB has not created media_holds yet
    return 0;
  }
}

/** Total active wallet-tier (general_promo + paid) media holds for a wallet member. */
export function getActiveWalletMediaHoldMicroCny(
  db: FlashDatabase | undefined,
  walletMemberId: string | null | undefined,
): number {
  const clean = walletMemberId?.trim();
  if (!clean) return 0;
  return safeAggregateMicro(
    db,
    `SELECT COALESCE(SUM(reserved_micro_cny - settled_micro_cny - released_micro_cny), 0) AS total
     FROM media_holds
     WHERE wallet_member_id = ?
       AND status = 'active'
       AND tier IN ('general_promo', 'paid')`,
    [clean],
  );
}

/** Active general-promo media holds for a wallet member. */
export function getActiveWalletGeneralPromoHoldMicroCny(
  db: FlashDatabase | undefined,
  walletMemberId: string | null | undefined,
): number {
  const clean = walletMemberId?.trim();
  if (!clean) return 0;
  return safeAggregateMicro(
    db,
    `SELECT COALESCE(SUM(reserved_micro_cny - settled_micro_cny - released_micro_cny), 0) AS total
     FROM media_holds
     WHERE wallet_member_id = ?
       AND status = 'active'
       AND tier = 'general_promo'`,
    [clean],
  );
}

/** Active paid-balance media holds for a wallet member. */
export function getActiveWalletPaidHoldMicroCny(
  db: FlashDatabase | undefined,
  walletMemberId: string | null | undefined,
): number {
  const clean = walletMemberId?.trim();
  if (!clean) return 0;
  return safeAggregateMicro(
    db,
    `SELECT COALESCE(SUM(reserved_micro_cny - settled_micro_cny - released_micro_cny), 0) AS total
     FROM media_holds
     WHERE wallet_member_id = ?
       AND status = 'active'
       AND tier = 'paid'`,
    [clean],
  );
}

/** Total active media holds across all tiers for an API key (for key total/daily/monthly limits). */
export function getActiveKeyMediaHoldMicroCny(
  db: FlashDatabase | undefined,
  apiKeyId: string | null | undefined,
): number {
  const clean = apiKeyId?.trim();
  if (!clean) return 0;
  return safeAggregateMicro(
    db,
    `SELECT COALESCE(SUM(reserved_micro_cny - settled_micro_cny - released_micro_cny), 0) AS total
     FROM media_holds
     WHERE api_key_id = ?
       AND status = 'active'`,
    [clean],
  );
}

/** Active media holds for an API key authorized within [windowStartMs, windowEndMs). */
export function getActiveKeyMediaHoldInWindowMicroCny(
  db: FlashDatabase | undefined,
  apiKeyId: string | null | undefined,
  windowStartMs: number,
  windowEndMs: number,
): number {
  const clean = apiKeyId?.trim();
  if (!clean) return 0;
  return safeAggregateMicro(
    db,
    `SELECT COALESCE(SUM(reserved_micro_cny - settled_micro_cny - released_micro_cny), 0) AS total
     FROM media_holds
     WHERE api_key_id = ?
       AND status = 'active'
       AND authorized_at >= ?
       AND authorized_at < ?`,
    [clean, windowStartMs, windowEndMs],
  );
}

/** Active media holds for a wallet member authorized within [windowStartMs, windowEndMs). */
export function getActiveMemberMediaHoldInWindowMicroCny(
  db: FlashDatabase | undefined,
  walletMemberId: string | null | undefined,
  windowStartMs: number,
  windowEndMs: number,
): number {
  const clean = walletMemberId?.trim();
  if (!clean) return 0;
  return safeAggregateMicro(
    db,
    `SELECT COALESCE(SUM(reserved_micro_cny - settled_micro_cny - released_micro_cny), 0) AS total
     FROM media_holds
     WHERE wallet_member_id = ?
       AND status = 'active'
       AND authorized_at >= ?
       AND authorized_at < ?`,
    [clean, windowStartMs, windowEndMs],
  );
}

/** Active subscription-plan media holds for a subscription ID. */
export function getActiveSubscriptionMediaHoldMicroCny(
  db: FlashDatabase | undefined,
  subscriptionId: string | null | undefined,
): number {
  const clean = subscriptionId?.trim();
  if (!clean) return 0;
  return safeAggregateMicro(
    db,
    `SELECT COALESCE(SUM(reserved_micro_cny - settled_micro_cny - released_micro_cny), 0) AS total
     FROM media_holds
     WHERE subscription_id = ?
       AND status = 'active'
       AND tier = 'plan'`,
    [clean],
  );
}

/** Active scoped-promo media holds for a specific grant ID. */
export function getActiveScopedPromoMediaHoldMicroCny(
  db: FlashDatabase | undefined,
  grantId: string | null | undefined,
): number {
  const clean = grantId?.trim();
  if (!clean) return 0;
  return safeAggregateMicro(
    db,
    `SELECT COALESCE(SUM(reserved_micro_cny - settled_micro_cny - released_micro_cny), 0) AS total
     FROM media_holds
     WHERE grant_id = ?
       AND status = 'active'
       AND tier = 'scoped_promo'`,
    [clean],
  );
}

export class MediaHoldsRepository {
  constructor(private readonly db: FlashDatabase) {}

  public insertHoldsInTx(holds: readonly InsertMediaHoldInput[]): MediaHoldRecord[] {
    if (holds.length === 0) return [];
    const stmt = this.db.raw.prepare(
      `INSERT INTO media_holds (
        id, task_id, request_id, seq, tier, user_id, wallet_member_id,
        api_key_id, grant_id, subscription_id, authorized_at,
        reserved_micro_cny, settled_micro_cny, released_micro_cny,
        reserved_credits_micro, settled_credits_micro, released_credits_micro,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, 0, 'active', ?, ?)`,
    );
    const out: MediaHoldRecord[] = [];
    for (const h of holds) {
      const now = Math.trunc(h.now ?? h.authorizedAt);
      const id = h.id?.trim() || `mhld_${randomHex(6)}`;
      stmt.run(
        id,
        h.taskId,
        h.requestId,
        h.seq,
        h.tier,
        h.userId ?? null,
        h.walletMemberId ?? null,
        h.apiKeyId ?? null,
        h.grantId ?? null,
        h.subscriptionId ?? null,
        h.authorizedAt,
        Math.max(0, Math.trunc(h.reservedMicroCny)),
        Math.max(0, Math.trunc(h.reservedCreditsMicro)),
        now,
        now,
      );
      out.push({
        id,
        taskId: h.taskId,
        requestId: h.requestId,
        seq: h.seq,
        tier: h.tier,
        userId: h.userId ?? null,
        walletMemberId: h.walletMemberId ?? null,
        apiKeyId: h.apiKeyId ?? null,
        grantId: h.grantId ?? null,
        subscriptionId: h.subscriptionId ?? null,
        authorizedAt: h.authorizedAt,
        reservedMicroCny: Math.max(0, Math.trunc(h.reservedMicroCny)),
        settledMicroCny: 0,
        releasedMicroCny: 0,
        reservedCreditsMicro: Math.max(0, Math.trunc(h.reservedCreditsMicro)),
        settledCreditsMicro: 0,
        releasedCreditsMicro: 0,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      });
    }
    return out;
  }

  public listHoldsForTask(taskId: string): MediaHoldRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare('SELECT * FROM media_holds WHERE task_id = ? ORDER BY seq ASC')
        .all(taskId) as Array<Record<string, unknown>>,
    );
    return rows.map(mapHoldRow);
  }

  public finalizeHoldInTx(params: {
    holdId: string;
    settledMicroCny: number;
    releasedMicroCny: number;
    settledCreditsMicro: number;
    releasedCreditsMicro: number;
    status: 'settled' | 'released';
    now: number;
  }): boolean {
    const res = this.db.raw
      .prepare(
        `UPDATE media_holds
         SET settled_micro_cny = ?,
             released_micro_cny = ?,
             settled_credits_micro = ?,
             released_credits_micro = ?,
             status = ?,
             updated_at = ?
         WHERE id = ?
           AND status = 'active'
           AND (? + ?) = reserved_micro_cny
           AND (? + ?) = reserved_credits_micro`,
      )
      .run(
        params.settledMicroCny,
        params.releasedMicroCny,
        params.settledCreditsMicro,
        params.releasedCreditsMicro,
        params.status,
        params.now,
        params.holdId,
        params.settledMicroCny,
        params.releasedMicroCny,
        params.settledCreditsMicro,
        params.releasedCreditsMicro,
      );
    return Number(res.changes) === 1;
  }

  public getReceiptByTaskId(taskId: string): MediaSettlementReceiptRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM media_settlement_receipts WHERE task_id = ? LIMIT 1')
        .get(taskId) as Record<string, unknown> | undefined,
    );
    return row ? mapReceiptRow(row) : null;
  }

  public getReceiptByRequestId(
    requestId: string,
  ): MediaSettlementReceiptRecord | null {
    const row = toPlainObject(
      this.db.raw
        .prepare(
          'SELECT * FROM media_settlement_receipts WHERE request_id = ? LIMIT 1',
        )
        .get(requestId) as Record<string, unknown> | undefined,
    );
    return row ? mapReceiptRow(row) : null;
  }

  public insertReceiptInTx(params: {
    taskId: string;
    requestId: string;
    terminalKind: MediaReceiptTerminalKind;
    settledMicroCny: number;
    settledCreditsMicro: number;
    releasedMicroCny: number;
    releasedCreditsMicro: number;
    overAuthDeltaCreditsMicro?: number;
    purchaseCostMicroCny?: number | null;
    breakdown?: Record<string, unknown>;
    now: number;
  }): boolean {
    const res = this.db.raw
      .prepare(
        `INSERT OR IGNORE INTO media_settlement_receipts (
          task_id, request_id, terminal_kind,
          settled_micro_cny, settled_credits_micro,
          released_micro_cny, released_credits_micro,
          over_auth_delta_credits_micro, purchase_cost_micro_cny,
          late_bill_variance_credits_micro, variance_reason,
          breakdown_json, settled_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?)`,
      )
      .run(
        params.taskId,
        params.requestId,
        params.terminalKind,
        Math.max(0, Math.trunc(params.settledMicroCny)),
        Math.max(0, Math.trunc(params.settledCreditsMicro)),
        Math.max(0, Math.trunc(params.releasedMicroCny)),
        Math.max(0, Math.trunc(params.releasedCreditsMicro)),
        Math.max(0, Math.trunc(params.overAuthDeltaCreditsMicro ?? 0)),
        params.purchaseCostMicroCny ?? null,
        JSON.stringify(params.breakdown ?? {}),
        params.now,
        params.now,
      );
    return Number(res.changes) === 1;
  }

  public recordLateBillVarianceInTx(params: {
    taskId: string;
    varianceCreditsMicro: number;
    purchaseCostMicroCny?: number | null;
    reason: string;
    now: number;
  }): boolean {
    const res = this.db.raw
      .prepare(
        `UPDATE media_settlement_receipts
         SET late_bill_variance_credits_micro = ?,
             purchase_cost_micro_cny = COALESCE(?, purchase_cost_micro_cny),
             variance_reason = ?,
             updated_at = ?
         WHERE task_id = ?`,
      )
      .run(
        Math.trunc(params.varianceCreditsMicro),
        params.purchaseCostMicroCny ?? null,
        params.reason.slice(0, 400),
        params.now,
        params.taskId,
      );
    return Number(res.changes) === 1;
  }

  /** Diagnostic check: returns count of active holds belonging to terminal tasks (MUST ALWAYS BE 0). */
  public countActiveHoldsForTerminalTasks(): number {
    const row = this.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM media_holds h
         JOIN media_tasks t ON t.id = h.task_id
         WHERE h.status = 'active'
           AND t.status IN ('succeeded', 'failed', 'cancelled')`,
      )
      .get() as { cnt?: number } | undefined;
    return Math.trunc(Number(row?.cnt ?? 0));
  }
}
