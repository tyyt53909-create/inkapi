import crypto from 'node:crypto';
import { wildcardMatch } from '../core/pricing.js';
import {
  PLATFORM_MERCHANT_ID,
  toPlainArray,
  toPlainObject,
  type FlashDatabase,
} from './sqlite.js';

export type ScopedPromoSourceKind =
  | 'plan_bonus'
  | 'promo_campaign'
  | 'clearance_airdrop';

export type ScopedPromoStatus = 'active' | 'exhausted' | 'expired' | 'revoked';

export interface ScopedPromoGrantRecord {
  id: string;
  issuerMerchantId: string;
  userId: string;
  walletMemberId: string;
  label: string;
  sourceKind: ScopedPromoSourceKind;
  totalMicroCny: number;
  usedMicroCny: number;
  remainingMicroCny: number;
  allowedModels: string[];
  allowedChannelGroups: string[];
  bypassPlanGate: boolean;
  expiresAt: number | null;
  status: ScopedPromoStatus;
  createdByUserId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateScopedPromoInput {
  issuerMerchantId?: string;
  userId: string;
  walletMemberId: string;
  label: string;
  sourceKind?: ScopedPromoSourceKind;
  totalMicroCny: number;
  allowedModels?: string[];
  allowedChannelGroups?: string[];
  bypassPlanGate?: boolean;
  expiresAt?: number | null;
  createdByUserId?: string | null;
  now?: number;
}

interface ScopedPromoRow extends Record<string, unknown> {
  id: string;
  issuer_merchant_id: string;
  user_id: string;
  wallet_member_id: string;
  label: string;
  source_kind: string;
  total_micro_cny: number;
  used_micro_cny: number;
  allowed_models_json: string;
  allowed_channel_groups_json: string;
  bypass_plan_gate: number;
  expires_at: number | null;
  status: string;
  created_by_user_id: string | null;
  created_at: number;
  updated_at: number;
}

function parseStrArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed
          .filter((x): x is string => typeof x === 'string')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );
  } catch {
    return [];
  }
}

function mapRow(row: ScopedPromoRow, now = Date.now()): ScopedPromoGrantRecord {
  const total = Math.max(0, Math.trunc(Number(row.total_micro_cny ?? 0)));
  const used = Math.max(0, Math.trunc(Number(row.used_micro_cny ?? 0)));
  const remaining = Math.max(0, total - used);
  const expiresAt =
    row.expires_at !== null && row.expires_at !== undefined
      ? Number(row.expires_at)
      : null;
  let status: ScopedPromoStatus =
    row.status === 'exhausted' ||
    row.status === 'expired' ||
    row.status === 'revoked'
      ? row.status
      : 'active';
  if (status === 'active' && remaining <= 0) {
    status = 'exhausted';
  } else if (status === 'active' && expiresAt !== null && now >= expiresAt) {
    status = 'expired';
  }
  const sourceKind: ScopedPromoSourceKind =
    row.source_kind === 'plan_bonus' || row.source_kind === 'clearance_airdrop'
      ? row.source_kind
      : 'promo_campaign';

  return {
    id: String(row.id),
    issuerMerchantId: String(row.issuer_merchant_id || PLATFORM_MERCHANT_ID),
    userId: String(row.user_id),
    walletMemberId: String(row.wallet_member_id),
    label: String(row.label ?? ''),
    sourceKind,
    totalMicroCny: total,
    usedMicroCny: used,
    remainingMicroCny: remaining,
    allowedModels: parseStrArray(String(row.allowed_models_json ?? '[]')),
    allowedChannelGroups: parseStrArray(
      String(row.allowed_channel_groups_json ?? '[]'),
    ),
    bypassPlanGate: Number(row.bypass_plan_gate ?? 0) === 1,
    expiresAt,
    status,
    createdByUserId: row.created_by_user_id
      ? String(row.created_by_user_id)
      : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class ScopedPromoRepository {
  constructor(private readonly db: FlashDatabase) {}

  public createGrant(input: CreateScopedPromoInput): ScopedPromoGrantRecord {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const id = `spg_${crypto.randomBytes(6).toString('hex')}`;
    const totalMicro = Math.max(1, Math.trunc(input.totalMicroCny));
    const allowedModels = Array.from(
      new Set((input.allowedModels ?? []).map((s) => s.trim()).filter(Boolean)),
    );
    const allowedGroups = Array.from(
      new Set(
        (input.allowedChannelGroups ?? []).map((s) => s.trim()).filter(Boolean),
      ),
    );
    this.db.raw
      .prepare(
        `INSERT INTO scoped_promo_grants (
          id, issuer_merchant_id, user_id, wallet_member_id, label, source_kind,
          total_micro_cny, used_micro_cny, allowed_models_json, allowed_channel_groups_json,
          bypass_plan_gate, expires_at, status, created_by_user_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(
        id,
        input.issuerMerchantId?.trim() || PLATFORM_MERCHANT_ID,
        input.userId.trim(),
        input.walletMemberId.trim(),
        input.label.trim().slice(0, 120),
        input.sourceKind ?? 'promo_campaign',
        totalMicro,
        JSON.stringify(allowedModels),
        JSON.stringify(allowedGroups),
        input.bypassPlanGate ? 1 : 0,
        input.expiresAt ?? null,
        input.createdByUserId ?? null,
        now,
        now,
      );
    return this.getById(id, now)!;
  }

  public getById(
    id: string,
    now = Date.now(),
  ): ScopedPromoGrantRecord | undefined {
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM scoped_promo_grants WHERE id = ? LIMIT 1')
        .get(id.trim()) as ScopedPromoRow | undefined,
    );
    return row ? mapRow(row, now) : undefined;
  }

  public listForUser(
    userId: string,
    walletMemberId?: string | null,
    now = Date.now(),
  ): ScopedPromoGrantRecord[] {
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM scoped_promo_grants
           WHERE user_id = ? OR (? <> '' AND wallet_member_id = ?)
           ORDER BY created_at DESC, rowid DESC
           LIMIT 50`,
        )
        .all(userId, walletMemberId ?? '', walletMemberId ?? '') as ScopedPromoRow[],
    );
    return rows.map((r) => mapRow(r, now));
  }

  public listAdmin(opts?: {
    userId?: string;
    status?: ScopedPromoStatus;
    limit?: number;
    offset?: number;
    now?: number;
  }): { items: ScopedPromoGrantRecord[]; total: number } {
    const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 30)));
    const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.userId) {
      where.push('user_id = ?');
      params.push(opts.userId);
    }
    if (opts?.status) {
      where.push('status = ?');
      params.push(opts.status);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const countRow = this.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM scoped_promo_grants ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined;
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM scoped_promo_grants
           ${whereSql}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as ScopedPromoRow[],
    );
    const now = opts?.now ?? Date.now();
    return {
      items: rows.map((r) => mapRow(r, now)),
      total: Number(countRow?.cnt ?? 0),
    };
  }

  public revokeGrant(id: string, now = Date.now()): boolean {
    const res = this.db.raw
      .prepare(
        `UPDATE scoped_promo_grants
         SET status = 'revoked', updated_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(now, id.trim());
    return Number(res.changes) === 1;
  }

  /**
   * One-click clearance airdrop to active subscribers of specified plan codes
   * (or all active subscribers when `planCodes` is empty).
   */
  public airdropToActiveSubscribers(params: {
    planCodes?: string[];
    label: string;
    totalMicroCny: number;
    allowedModels?: string[];
    allowedChannelGroups?: string[];
    bypassPlanGate?: boolean;
    expiresAt: number;
    createdByUserId?: string | null;
    now?: number;
  }): { grantedCount: number; grantIds: string[] } {
    const now = params.now ?? Date.now();
    const cleanPlans = (params.planCodes ?? [])
      .map((s) => s.trim())
      .filter(Boolean);
    const sql =
      cleanPlans.length > 0
        ? `SELECT DISTINCT s.user_id, COALESCE(s.wallet_member_id, u.wallet_member_id) AS wallet_id
           FROM user_subscriptions s
           INNER JOIN users u ON u.id = s.user_id
           WHERE s.status = 'active' AND s.expires_at > ?
             AND s.plan_code IN (${cleanPlans.map(() => '?').join(', ')})
             AND COALESCE(s.wallet_member_id, u.wallet_member_id) IS NOT NULL`
        : `SELECT DISTINCT s.user_id, COALESCE(s.wallet_member_id, u.wallet_member_id) AS wallet_id
           FROM user_subscriptions s
           INNER JOIN users u ON u.id = s.user_id
           WHERE s.status = 'active' AND s.expires_at > ?
             AND COALESCE(s.wallet_member_id, u.wallet_member_id) IS NOT NULL`;
    const targets = toPlainArray(
      this.db.raw.prepare(sql).all(now, ...cleanPlans) as Array<{
        user_id: string;
        wallet_id: string;
      }>,
    );

    const grantIds: string[] = [];
    this.db.withSavepoint('sp_scoped_promo_airdrop', () => {
      for (const t of targets) {
        const rec = this.createGrant({
          issuerMerchantId: PLATFORM_MERCHANT_ID,
          userId: String(t.user_id),
          walletMemberId: String(t.wallet_id),
          label: params.label,
          sourceKind: 'clearance_airdrop',
          totalMicroCny: params.totalMicroCny,
          allowedModels: params.allowedModels,
          allowedChannelGroups: params.allowedChannelGroups,
          bypassPlanGate: params.bypassPlanGate,
          expiresAt: params.expiresAt,
          createdByUserId: params.createdByUserId,
          now,
        });
        grantIds.push(rec.id);
      }
    });

    return { grantedCount: grantIds.length, grantIds };
  }

  /**
   * Lists all currently active, unexpired grants matching issuer merchant,
   * channel group, and model, ordered earliest-expiring first.
   */
  public listMatchingActiveGrants(params: {
    userId?: string | null;
    walletMemberId?: string | null;
    channelMerchantId: string;
    channelGroup: string;
    model: string;
    now?: number;
  }): ScopedPromoGrantRecord[] {
    const now = params.now ?? Date.now();
    const userId = params.userId?.trim() || '';
    const walletId = params.walletMemberId?.trim() || '';
    if (!userId && !walletId) return [];

    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM scoped_promo_grants
           WHERE status = 'active'
             AND issuer_merchant_id = ?
             AND used_micro_cny < total_micro_cny
             AND (expires_at IS NULL OR expires_at > ?)
             AND (user_id = ? OR (? <> '' AND wallet_member_id = ?))
           ORDER BY COALESCE(expires_at, 9999999999999) ASC, created_at ASC`,
        )
        .all(
          params.channelMerchantId,
          now,
          userId,
          walletId,
          walletId,
        ) as ScopedPromoRow[],
    );

    const chGroupLower = (params.channelGroup || 'default').trim().toLowerCase();
    const matched: ScopedPromoGrantRecord[] = [];
    for (const row of rows) {
      const grant = mapRow(row, now);
      if (grant.remainingMicroCny <= 0) continue;
      if (
        grant.allowedChannelGroups.length > 0 &&
        !grant.allowedChannelGroups.some(
          (g) => g.trim().toLowerCase() === chGroupLower,
        )
      ) {
        continue;
      }
      if (
        grant.allowedModels.length > 0 &&
        !grant.allowedModels.some((pat) => wildcardMatch(pat, params.model))
      ) {
        continue;
      }
      matched.push(grant);
    }
    return matched;
  }

  /**
   * v0.19 M4: Atomically consumes up to `amountMicroCny` across ONE OR MORE
   * matching active scoped promo grants in earliest-expiry order inside the
   * caller's SQLite transaction/savepoint. Uses a guarded conditional UPDATE
   * so `used_micro_cny` can never exceed `total_micro_cny`.
   */
  public consumeMatchingGrantsInTransaction(params: {
    userId?: string | null;
    walletMemberId?: string | null;
    channelMerchantId: string;
    channelGroup: string;
    model: string;
    amountMicroCny: number;
    now?: number;
  }): {
    totalConsumedMicroCny: number;
    consumptions: Array<{
      grantId: string;
      grantLabel: string;
      consumedMicroCny: number;
    }>;
  } {
    let remainingToConsume = Math.max(0, Math.trunc(params.amountMicroCny));
    if (remainingToConsume <= 0) {
      return { totalConsumedMicroCny: 0, consumptions: [] };
    }
    const now = params.now ?? Date.now();
    const matched = this.listMatchingActiveGrants({ ...params, now });
    const consumptions: Array<{
      grantId: string;
      grantLabel: string;
      consumedMicroCny: number;
    }> = [];
    let totalConsumed = 0;

    for (const grant of matched) {
      if (remainingToConsume <= 0) break;
      const take = Math.min(remainingToConsume, grant.remainingMicroCny);
      if (take <= 0) continue;
      const nextUsed = grant.usedMicroCny + take;
      const nextStatus: ScopedPromoStatus =
        nextUsed >= grant.totalMicroCny ? 'exhausted' : 'active';
      const res = this.db.raw
        .prepare(
          `UPDATE scoped_promo_grants
           SET used_micro_cny = used_micro_cny + ?,
               status = CASE WHEN used_micro_cny + ? >= total_micro_cny THEN 'exhausted' ELSE ? END,
               updated_at = ?
           WHERE id = ?
             AND status = 'active'
             AND (total_micro_cny - used_micro_cny) >= ?`,
        )
        .run(take, take, nextStatus, now, grant.id, take);
      if (Number(res.changes) === 1) {
        totalConsumed += take;
        remainingToConsume -= take;
        consumptions.push({
          grantId: grant.id,
          grantLabel: grant.label,
          consumedMicroCny: take,
        });
      }
    }

    return { totalConsumedMicroCny: totalConsumed, consumptions };
  }

  /**
   * Media M3: Atomically consumes a previously-locked allocation from a specific
   * `grantId` inside the caller's explicit transaction. Because the grant was
   * validated & frozen at order authorization time, this method allows settling
   * the locked portion even if `expires_at <= now` when the async task finishes.
   * Never extends `expires_at` on release.
   */
  public consumeLockedGrantByIdInTransaction(params: {
    grantId: string;
    amountMicroCny: number;
    now?: number;
  }): { consumedMicroCny: number; grantLabel: string } {
    const cleanId = params.grantId.trim();
    const want = Math.max(0, Math.trunc(params.amountMicroCny));
    if (!cleanId || want <= 0) {
      return { consumedMicroCny: 0, grantLabel: '' };
    }
    const now = Math.trunc(params.now ?? Date.now());
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM scoped_promo_grants WHERE id = ? LIMIT 1')
        .get(cleanId) as ScopedPromoRow | undefined,
    );
    if (!row) {
      return { consumedMicroCny: 0, grantLabel: '' };
    }
    const totalMicro = Math.max(0, Math.trunc(Number(row.total_micro_cny ?? 0)));
    const usedMicro = Math.max(0, Math.trunc(Number(row.used_micro_cny ?? 0)));
    const remaining = Math.max(0, totalMicro - usedMicro);
    const take = Math.min(want, remaining);
    if (take <= 0) {
      return { consumedMicroCny: 0, grantLabel: String(row.label ?? '') };
    }

    const res = this.db.raw
      .prepare(
        `UPDATE scoped_promo_grants
         SET used_micro_cny = used_micro_cny + ?,
             status = CASE
               WHEN used_micro_cny + ? >= total_micro_cny THEN 'exhausted'
               ELSE status
             END,
             updated_at = ?
         WHERE id = ?
           AND status IN ('active', 'expired')
           AND (total_micro_cny - used_micro_cny) >= ?`,
      )
      .run(take, take, now, cleanId, take);

    if (Number(res.changes) !== 1) {
      return { consumedMicroCny: 0, grantLabel: String(row.label ?? '') };
    }
    return { consumedMicroCny: take, grantLabel: String(row.label ?? '') };
  }

  /**
   * Consumes up to `amountMicroCny` from the earliest-expiring active scoped
   * promo grant that matches issuer merchant, channel group, and model.
   * Enforces strict issuer isolation: platform grants NEVER cover third-party
   * merchant channels.
   */
  public consumeMatchingGrantInTransaction(params: {
    userId?: string | null;
    walletMemberId?: string | null;
    channelMerchantId: string;
    channelGroup: string;
    model: string;
    amountMicroCny: number;
    now?: number;
  }): { consumedMicroCny: number; grantId: string | null; grantLabel: string } {
    const res = this.consumeMatchingGrantsInTransaction(params);
    if (res.consumptions.length === 0) {
      return { consumedMicroCny: 0, grantId: null, grantLabel: '' };
    }
    const first = res.consumptions[0]!;
    return {
      consumedMicroCny: res.totalConsumedMicroCny,
      grantId: first.grantId,
      grantLabel: first.grantLabel,
    };
  }
}
