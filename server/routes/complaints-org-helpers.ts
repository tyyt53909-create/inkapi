import type { FlashDatabase } from '../db/sqlite.js';

export type ComplaintSubmissionAuthResult =
  | { ok: true }
  | { ok: false; status: 403 | 404; error: string; message: string };

/**
 * Enforces the Org complaint permission matrix for `POST /api/complaints`:
 * - Personal log (`logOrgId === ''`): only `keyOwnerId === userId` (else 404).
 * - Team log (`logOrgId !== ''`):
 *   - Organization must exist with `status = 'active'` (else 403).
 *   - `owner` (active): allowed on ANY request in this org (including other members' keys or deleted team keys).
 *   - `member` (active): allowed ONLY when `keyOwnerId === userId` (else 403).
 *   - `viewer` or non-active/non-member: rejected with 403.
 */
export function authorizeComplaintSubmissionForRequestLog(params: {
  db: FlashDatabase;
  logOrgId: string;
  keyOwnerId: string | null;
  userId: string;
}): ComplaintSubmissionAuthResult {
  const { db, logOrgId, keyOwnerId, userId } = params;
  if (!logOrgId) {
    if (keyOwnerId !== userId) {
      return { ok: false, status: 404, error: 'not_found', message: '未找到该请求记录' };
    }
    return { ok: true };
  }

  const orgRoleRow = db.raw
    .prepare(
      `SELECT o.status AS org_status, m.role AS member_role
       FROM organizations o
       LEFT JOIN org_memberships m
         ON m.org_id = o.id AND m.user_id = ? AND m.status = 'active'
       WHERE o.id = ?
       LIMIT 1`,
    )
    .get(userId, logOrgId) as
    | { org_status?: string | null; member_role?: string | null }
    | undefined;

  if (!orgRoleRow || orgRoleRow.org_status !== 'active') {
    return {
      ok: false,
      status: 403,
      error: 'forbidden',
      message: '所属团队空间不存在或已停用，无法针对团队请求提交客诉',
    };
  }

  const role = orgRoleRow.member_role ?? null;
  if (role === 'owner') {
    return { ok: true };
  }
  if (role === 'member') {
    if (keyOwnerId === userId) {
      return { ok: true };
    }
    return {
      ok: false,
      status: 403,
      error: 'forbidden',
      message: '团队成员仅可对自己名下的请求提交客诉',
    };
  }

  return {
    ok: false,
    status: 403,
    error: 'forbidden',
    message:
      role === 'viewer'
        ? '只读财务（Viewer）无权针对团队请求提交客诉'
        : '你已不再是该团队的活跃成员，无法针对团队请求提交客诉',
  };
}

/**
 * Restores `effectiveOrgId` even if `request_logs` was pruned/archived before
 * complaint resolution by checking `ledger_entries` for the original `org_wallet` row.
 */
export function resolveEffectiveComplaintOrgId(
  db: FlashDatabase,
  requestId: string,
  reqOrgId: string,
): string {
  const trimmed = reqOrgId.trim();
  if (trimmed) return trimmed;
  const row = db.raw
    .prepare(
      `SELECT account_id FROM ledger_entries
       WHERE request_id = ? AND account_type = 'org_wallet'
       LIMIT 1`,
    )
    .get(requestId) as { account_id?: string | null } | undefined;
  return row?.account_id ? String(row.account_id).trim() : '';
}

export interface ComplaintCompensationTarget {
  accountType: 'org_wallet' | 'wallet' | 'platform';
  accountId: string;
  targetOrgExists: boolean;
  targetWalletExists: boolean;
}

/**
 * Resolves the destination account for 3x fraud compensation:
 * - Team complaint (`effectiveOrgId !== ''`): credits `org_wallet` if the org row
 *   still exists, otherwise falls back to `'platform'` — NEVER to an employee wallet!
 * - Personal complaint (`effectiveOrgId === ''`): credits personal `wallet` if it exists,
 *   otherwise `'platform'`.
 */
export function resolveComplaintCompensationTarget(params: {
  db: FlashDatabase;
  effectiveOrgId: string;
  complainantWalletId: string;
}): ComplaintCompensationTarget {
  const { db, effectiveOrgId, complainantWalletId } = params;
  if (effectiveOrgId) {
    const orgExists = Boolean(
      db.raw
        .prepare('SELECT 1 FROM organizations WHERE id = ? LIMIT 1')
        .get(effectiveOrgId),
    );
    if (orgExists) {
      return {
        accountType: 'org_wallet',
        accountId: effectiveOrgId,
        targetOrgExists: true,
        targetWalletExists: false,
      };
    }
    return {
      accountType: 'platform',
      accountId: 'platform',
      targetOrgExists: false,
      targetWalletExists: false,
    };
  }

  const walletExists =
    complainantWalletId.length > 0 &&
    Boolean(
      db.raw
        .prepare('SELECT 1 FROM members WHERE id = ? LIMIT 1')
        .get(complainantWalletId),
    );
  if (walletExists) {
    return {
      accountType: 'wallet',
      accountId: complainantWalletId,
      targetOrgExists: false,
      targetWalletExists: true,
    };
  }
  return {
    accountType: 'platform',
    accountId: 'platform',
    targetOrgExists: false,
    targetWalletExists: false,
  };
}
