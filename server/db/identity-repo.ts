import crypto from 'node:crypto';
import { hashPassword, hashToken, verifyPassword } from './crypto.js';
import {
  VALID_CHANNEL_SOURCE_TYPES,
  type ChannelSourceType,
  type FlashRepository,
} from './repositories.js';
import { getOrgBillingRepository } from './org-billing-repo.js';
import { getOrgRepository } from './org-repo.js';
import {
  BOOTSTRAP_ADMIN_USERNAME,
  PLATFORM_MERCHANT_ID,
  toPlainArray,
  toPlainObject,
  type FlashDatabase,
} from './sqlite.js';
import { getSubscriptionRepository } from './subscription-repo.js';

import {
  DEFAULT_SESSION_TOUCH_THROTTLE_MS,
  DEFAULT_SESSION_TTL_MS,
  IdentityConflictError,
  IdentityValidationError,
  ProtectedResourceError,
  VALID_MERCHANT_STATUSES,
  VALID_USER_ROLES,
  VALID_USER_STATUSES,
  type CreateSessionInput,
  type CreateUserInput,
  type ListUsersFilter,
  type MerchantStatus,
  type PublicUserView,
  type SessionRecord,
  type TouchSessionOptions,
  type UpdateUserInput,
  type UserRecord,
  type UserRole,
  type UserStatus,
} from './identity-types.js';
export * from './identity-types.js';

const MAX_SESSION_TOUCH_CACHE = 10_000;

export interface MerchantRecord {
  id: string;
  ownerUserId: string;
  name: string;
  status: MerchantStatus;
  commissionRate: number | null;
  earnedTotalCny: number;
  reputationScore: number;
  depositBalanceCny: number;
  requiredDepositCny: number;
  pendingEarningCny: number;
  settlementDelayDays: number;
  settlementFrozen: boolean;
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export interface CreateMerchantInput {
  ownerUserId: string;
  name: string;
  status?: MerchantStatus;
  commissionRate?: number | null;
  requiredDepositCny?: number;
  settlementDelayDays?: number;
  notes?: string;
}

export interface UpdateMerchantInput {
  ownerUserId?: string;
  name?: string;
  status?: MerchantStatus;
  commissionRate?: number | null;
  requiredDepositCny?: number;
  settlementDelayDays?: number;
  settlementFrozen?: boolean;
  notes?: string;
}

export interface ListMerchantsFilter {
  ownerUserId?: string;
  status?: MerchantStatus;
}

interface UserRow extends Record<string, unknown> {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: string;
  status: string;
  wallet_member_id: string | null;
  allowed_source_types_json?: string;
  must_change_password: number;
  email?: string | null;
  email_verified_at?: number | null;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
}

interface SessionRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  token_hash: string;
  created_at: number;
  expires_at: number;
  last_seen_at: number;
  revoked_at: number | null;
  ip: string;
  user_agent: string;
}

interface MerchantRow extends Record<string, unknown> {
  id: string;
  owner_user_id: string;
  name: string;
  status: string;
  commission_rate: number | null;
  earned_total_cny: number;
  reputation_score?: number;
  deposit_balance_cny?: number;
  required_deposit_cny?: number;
  pending_earning_cny?: number;
  settlement_delay_days?: number;
  settlement_frozen?: number;
  notes: string;
  created_at: number;
  updated_at: number;
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.toLowerCase().includes('unique constraint failed')
  );
}

function validateUsername(raw: string): string {
  if (typeof raw !== 'string') {
    throw new IdentityValidationError('Username is required');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new IdentityValidationError('Username is required');
  }
  if (trimmed.length > 64) {
    throw new IdentityValidationError('Username must be at most 64 characters');
  }
  if (/\s/.test(trimmed)) {
    throw new IdentityValidationError('Username cannot contain whitespace');
  }
  return trimmed;
}

function validateUserRole(role?: string): UserRole {
  if (role === undefined) return 'user';
  if (!VALID_USER_ROLES.has(role as UserRole)) {
    throw new IdentityValidationError(`Invalid user role: ${role}`);
  }
  return role as UserRole;
}

function validateUserStatus(status?: string): UserStatus {
  if (status === undefined) return 'active';
  if (!VALID_USER_STATUSES.has(status as UserStatus)) {
    throw new IdentityValidationError(`Invalid user status: ${status}`);
  }
  return status as UserStatus;
}

function validateMerchantName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new IdentityValidationError('Merchant name is required');
  }
  if (trimmed.length > 80) {
    throw new IdentityValidationError(
      'Merchant name must be at most 80 characters',
    );
  }
  return trimmed;
}

function validateMerchantStatus(status?: string): MerchantStatus {
  if (status === undefined) return 'active';
  if (!VALID_MERCHANT_STATUSES.has(status as MerchantStatus)) {
    throw new IdentityValidationError(`Invalid merchant status: ${status}`);
  }
  return status as MerchantStatus;
}

function validateCommissionRate(
  rate?: number | null,
): number | null {
  if (rate === undefined || rate === null) return null;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new IdentityValidationError(
      'Merchant commissionRate must be null or a finite number between 0 and 1',
    );
  }
  return Math.round(rate * 1_000_000) / 1_000_000;
}

function validateAllowedSourceTypes(
  raw?: ChannelSourceType[],
): ChannelSourceType[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new IdentityValidationError('allowedSourceTypes must be an array');
  }
  const seen = new Set<ChannelSourceType>();
  const out: ChannelSourceType[] = [];
  for (const item of raw) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (!VALID_CHANNEL_SOURCE_TYPES.has(clean as ChannelSourceType)) {
      throw new IdentityValidationError(
        `Invalid source type: ${String(item)}`,
      );
    }
    const typed = clean as ChannelSourceType;
    if (!seen.has(typed)) {
      seen.add(typed);
      out.push(typed);
    }
  }
  return out.length === VALID_CHANNEL_SOURCE_TYPES.size ? [] : out;
}

function parseSourceTypesJson(raw?: string | null): ChannelSourceType[] {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<ChannelSourceType>();
    const out: ChannelSourceType[] = [];
    for (const item of parsed) {
      if (
        typeof item === 'string' &&
        VALID_CHANNEL_SOURCE_TYPES.has(item as ChannelSourceType) &&
        !seen.has(item as ChannelSourceType)
      ) {
        seen.add(item as ChannelSourceType);
        out.push(item as ChannelSourceType);
      }
    }
    return out.length === VALID_CHANNEL_SOURCE_TYPES.size ? [] : out;
  } catch {
    return [];
  }
}

export class IdentityRepository {
  private readonly sessionTouchCache = new Map<string, number>();

  constructor(private readonly db: FlashDatabase) {}

  private rememberSessionTouch(sessionId: string, ts: number): void {
    if (this.sessionTouchCache.has(sessionId)) {
      this.sessionTouchCache.delete(sessionId);
    } else if (this.sessionTouchCache.size >= MAX_SESSION_TOUCH_CACHE) {
      const oldest = this.sessionTouchCache.keys().next().value;
      if (oldest !== undefined) this.sessionTouchCache.delete(oldest);
    }
    this.sessionTouchCache.set(sessionId, ts);
  }

  // --- Users ---

  private mapUserRow(row: UserRow): UserRecord {
    return {
      id: String(row.id),
      username: String(row.username),
      displayName: String(row.display_name ?? ''),
      passwordHash: String(row.password_hash ?? ''),
      role: row.role === 'operator' ? 'operator' : 'user',
      status: row.status === 'disabled' ? 'disabled' : 'active',
      walletMemberId: row.wallet_member_id ? String(row.wallet_member_id) : null,
      allowedSourceTypes: parseSourceTypesJson(row.allowed_source_types_json),
      mustChangePassword: Number(row.must_change_password ?? 0) === 1,
      email: row.email ? String(row.email).trim().toLowerCase() || null : null,
      emailVerifiedAt:
        row.email_verified_at !== null && row.email_verified_at !== undefined
          ? Number(row.email_verified_at)
          : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      lastLoginAt:
        row.last_login_at !== null && row.last_login_at !== undefined
          ? Number(row.last_login_at)
          : null,
    };
  }

  public toPublicUser(user: UserRecord): PublicUserView {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      status: user.status,
      walletMemberId: user.walletMemberId,
      allowedSourceTypes: [...user.allowedSourceTypes],
      mustChangePassword: user.mustChangePassword,
      email: user.email,
      emailVerifiedAt: user.emailVerifiedAt,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      lastLoginAt: user.lastLoginAt,
    };
  }

  public createUserWithHashSync(
    input: Omit<CreateUserInput, 'password'>,
  ): UserRecord {
    const username = validateUsername(input.username);
    const role = validateUserRole(input.role);
    const status = validateUserStatus(input.status);
    const displayName = (input.displayName ?? '').trim().slice(0, 80);
    const walletMemberId = input.walletMemberId
      ? input.walletMemberId.trim() || null
      : null;
    const allowedSourceTypes = validateAllowedSourceTypes(
      input.allowedSourceTypes,
    );
    const passwordHash = input.passwordHash ?? '';

    const id = `usr_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();

    try {
      this.db.raw
        .prepare(
          `INSERT INTO users (
            id, username, display_name, password_hash, role, status,
            wallet_member_id, allowed_source_types_json, must_change_password, created_at, updated_at, last_login_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          id,
          username,
          displayName,
          passwordHash,
          role,
          status,
          walletMemberId,
          JSON.stringify(allowedSourceTypes),
          input.mustChangePassword ? 1 : 0,
          now,
          now,
        );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new IdentityConflictError(`Username already exists: ${username}`);
      }
      throw err;
    }

    this.db.invalidateMerchantCache();
    return this.getUserById(id)!;
  }

  public async createUser(input: CreateUserInput): Promise<UserRecord> {
    validateUsername(input.username);
    validateUserRole(input.role);
    validateUserStatus(input.status);
    validateAllowedSourceTypes(input.allowedSourceTypes);

    let passwordHash = input.passwordHash ?? '';
    if (input.password !== undefined) {
      if (!input.password) {
        throw new IdentityValidationError('Password cannot be empty');
      }
      passwordHash = await hashPassword(input.password);
    }

    return this.createUserWithHashSync({
      username: input.username,
      displayName: input.displayName,
      passwordHash,
      role: input.role,
      status: input.status,
      walletMemberId: input.walletMemberId,
      allowedSourceTypes: input.allowedSourceTypes,
      mustChangePassword: input.mustChangePassword,
    });
  }

  public countActiveOperators(): number {
    const row = this.db.raw
      .prepare(
        "SELECT COUNT(*) AS cnt FROM users WHERE role = 'operator' AND status = 'active'",
      )
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public getUserById(id: string): UserRecord | undefined {
    const row = toPlainObject(
      this.db.raw.prepare('SELECT * FROM users WHERE id = ?').get(id) as
        | UserRow
        | undefined,
    );
    return row ? this.mapUserRow(row) : undefined;
  }

  public getUserByUsername(username: string): UserRecord | undefined {
    const trimmed = username.trim();
    if (!trimmed) return undefined;
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE LIMIT 1')
        .get(trimmed) as UserRow | undefined,
    );
    return row ? this.mapUserRow(row) : undefined;
  }

  public getUserByEmail(email: string): UserRecord | undefined {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return undefined;
    const row = toPlainObject(
      this.db.raw
        .prepare(
          "SELECT * FROM users WHERE lower(email) = ? AND email <> '' LIMIT 1",
        )
        .get(normalized) as UserRow | undefined,
    );
    return row ? this.mapUserRow(row) : undefined;
  }

  public setUserEmail(
    id: string,
    email: string,
    verifiedAt: number | null,
  ): UserRecord | undefined {
    const existing = this.getUserById(id);
    if (!existing) return undefined;
    const normalized = email.trim().toLowerCase();
    if (!normalized) {
      throw new IdentityValidationError('Email cannot be empty');
    }
    const now = Date.now();
    try {
      this.db.raw
        .prepare(
          'UPDATE users SET email = ?, email_verified_at = ?, updated_at = ? WHERE id = ?',
        )
        .run(normalized, verifiedAt, now, id);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new IdentityConflictError('Email already in use');
      }
      throw err;
    }
    return this.getUserById(id);
  }

  public clearUserEmail(id: string): UserRecord | undefined {
    const existing = this.getUserById(id);
    if (!existing) return undefined;
    this.db.raw
      .prepare(
        "UPDATE users SET email = '', email_verified_at = NULL, updated_at = ? WHERE id = ?",
      )
      .run(Date.now(), id);
    return this.getUserById(id);
  }

  public listUsers(filter?: ListUsersFilter): UserRecord[] {
    const whereClauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.role) {
      whereClauses.push('role = ?');
      params.push(validateUserRole(filter.role));
    }
    if (filter?.status) {
      whereClauses.push('status = ?');
      params.push(validateUserStatus(filter.status));
    }
    if (filter?.q && filter.q.trim()) {
      const pattern = `%${filter.q.trim()}%`;
      whereClauses.push('(username LIKE ? OR display_name LIKE ? OR email LIKE ?)');
      params.push(pattern, pattern, pattern);
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const rows = toPlainArray(
      this.db.raw
        .prepare(`SELECT * FROM users ${whereSql} ORDER BY created_at ASC, id ASC`)
        .all(...params) as UserRow[],
    );
    return rows.map((row) => this.mapUserRow(row));
  }

  public updateUser(
    id: string,
    input: UpdateUserInput,
  ): UserRecord | undefined {
    const existing = this.getUserById(id);
    if (!existing) return undefined;

    const nextRole =
      input.role !== undefined ? validateUserRole(input.role) : existing.role;
    const nextStatus =
      input.status !== undefined
        ? validateUserStatus(input.status)
        : existing.status;
    const nextDisplayName =
      input.displayName !== undefined
        ? input.displayName.trim().slice(0, 80)
        : existing.displayName;
    const nextWalletMemberId =
      input.walletMemberId !== undefined
        ? input.walletMemberId
          ? input.walletMemberId.trim() || null
          : null
        : existing.walletMemberId;
    const nextAllowedSourceTypes =
      input.allowedSourceTypes !== undefined
        ? validateAllowedSourceTypes(input.allowedSourceTypes)
        : existing.allowedSourceTypes;
    const nextMustChangePassword =
      input.mustChangePassword !== undefined
        ? input.mustChangePassword
        : existing.mustChangePassword;
    const nextLastLoginAt =
      input.lastLoginAt !== undefined
        ? input.lastLoginAt
        : existing.lastLoginAt;
    if (existing.username.toLowerCase() === BOOTSTRAP_ADMIN_USERNAME) {
      if (nextRole !== 'operator') {
        throw new ProtectedResourceError(
          'Cannot demote bootstrap operator user (admin)',
        );
      }
      if (nextStatus === 'disabled') {
        throw new ProtectedResourceError(
          'Cannot disable bootstrap operator user (admin)',
        );
      }
    }
    const now = Date.now();

    this.db.withSavepoint('sp_update_user', () => {
      this.db.raw
        .prepare(
          `UPDATE users SET
            display_name = ?,
            role = ?,
            status = ?,
            wallet_member_id = ?,
            allowed_source_types_json = ?,
            must_change_password = ?,
            last_login_at = ?,
            updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextDisplayName,
          nextRole,
          nextStatus,
          nextWalletMemberId,
          JSON.stringify(nextAllowedSourceTypes),
          nextMustChangePassword ? 1 : 0,
          nextLastLoginAt,
          now,
          id,
        );
      if (nextStatus === 'disabled') {
        this.db.raw
          .prepare(
            'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
          )
          .run(now, id);
      }
    });

    this.db.invalidateMerchantCache();
    return this.getUserById(id);
  }

  public disableUser(id: string, now = Date.now()): UserRecord | undefined {
    const existing = this.getUserById(id);
    if (!existing) return undefined;
    if (existing.username.toLowerCase() === BOOTSTRAP_ADMIN_USERNAME) {
      throw new ProtectedResourceError(
        'Cannot disable bootstrap operator user (admin)',
      );
    }
    const effectiveNow = Number.isFinite(now) ? Math.floor(now) : Date.now();

    this.db.withSavepoint('sp_disable_user', () => {
      this.db.raw
        .prepare(
          "UPDATE users SET status = 'disabled', updated_at = ? WHERE id = ?",
        )
        .run(effectiveNow, id);
      this.db.raw
        .prepare(
          'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
        )
        .run(effectiveNow, id);
    });

    this.db.invalidateMerchantCache();
    return this.getUserById(id);
  }

  public deleteUser(id: string, repo?: FlashRepository): boolean {
    const existing = this.getUserById(id);
    if (!existing) return false;
    if (existing.username.toLowerCase() === BOOTSTRAP_ADMIN_USERNAME) {
      throw new ProtectedResourceError(
        'Cannot delete bootstrap operator user (admin)',
      );
    }
    const ownsPlatform = this.db.raw
      .prepare(
        'SELECT 1 FROM merchants WHERE id = ? AND owner_user_id = ? LIMIT 1',
      )
      .get(PLATFORM_MERCHANT_ID, id);
    if (ownsPlatform) {
      throw new ProtectedResourceError(
        'Cannot delete owner of platform merchant (mch_platform)',
      );
    }
    const ownsAnyMerchant = this.db.raw
      .prepare('SELECT 1 FROM merchants WHERE owner_user_id = ? LIMIT 1')
      .get(id);
    if (ownsAnyMerchant) {
      throw new IdentityConflictError(
        '该账号名下仍有商家，请先将商家转让给其他账号后再删除',
      );
    }

    const deleted = this.db.withSavepoint('sp_delete_user', () => {
      const soleOwnerOrgs =
        getOrgRepository(this.db).listActiveOrgsWhereSoleActiveOwner(id);
      if (soleOwnerOrgs.length > 0) {
        throw new IdentityConflictError(
          `该账号仍是团队「${soleOwnerOrgs[0]!.name}」的唯一活跃管理员，请先移交团队管理员后再删除`,
        );
      }

      const now = Date.now();
      this.db.raw.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      this.db.raw
        .prepare(
          `UPDATE org_memberships
           SET status = 'removed', updated_at = ?
           WHERE user_id = ? AND status = 'active'`,
        )
        .run(now, id);
      this.db.raw
        .prepare(
          'UPDATE api_keys SET enabled = 0 WHERE owner_user_id = ? AND org_id IS NOT NULL',
        )
        .run(id);
      this.db.raw
        .prepare(
          'DELETE FROM api_keys WHERE owner_user_id = ? AND org_id IS NULL',
        )
        .run(id);
      this.db.raw
        .prepare(
          "DELETE FROM channel_team_grants WHERE target_type = 'user' AND target_id = ?",
        )
        .run(id);
      this.db.raw
        .prepare('DELETE FROM channel_invite_grants WHERE user_id = ?')
        .run(id);
      this.db.raw
        .prepare(
          `UPDATE user_subscriptions
           SET status = 'canceled', updated_at = ?
           WHERE user_id = ? AND status = 'active'`,
        )
        .run(now, id);
      const res = this.db.raw
        .prepare('DELETE FROM users WHERE id = ?')
        .run(id);
      return Number(res.changes) > 0;
    });

    if (deleted) {
      this.db.bumpMembersVersion();
      this.db.invalidateMerchantCache();
      this.db.invalidateChannelAccessCache();
      getSubscriptionRepository(this.db).invalidateCache();
      getOrgBillingRepository(this.db).invalidateCacheForOrg();
      repo?.invalidateCaches();
    }
    return deleted;
  }

  public touchUserLastLogin(id: string, now = Date.now()): void {
    this.db.raw
      .prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?')
      .run(now, now, id);
  }

  public async setUserPassword(
    id: string,
    newPassword: string,
    options?: {
      mustChangePassword?: boolean;
      revokeSessions?: boolean;
      exceptSessionId?: string;
    },
  ): Promise<UserRecord | undefined> {
    if (!newPassword) {
      throw new IdentityValidationError('Password cannot be empty');
    }
    const existing = this.getUserById(id);
    if (!existing) return undefined;

    const passwordHash = await hashPassword(newPassword);
    const now = Date.now();
    const nextMustChange =
      options?.mustChangePassword !== undefined
        ? options.mustChangePassword
        : existing.mustChangePassword;

    this.db.withSavepoint('sp_set_user_password', () => {
      this.db.raw
        .prepare(
          `UPDATE users SET
            password_hash = ?,
            must_change_password = ?,
            updated_at = ?
           WHERE id = ?`,
        )
        .run(passwordHash, nextMustChange ? 1 : 0, now, id);

      if (options?.revokeSessions) {
        if (options.exceptSessionId) {
          this.db.raw
            .prepare(
              'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL',
            )
            .run(now, id, options.exceptSessionId);
        } else {
          this.db.raw
            .prepare(
              'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
            )
            .run(now, id);
        }
      }
    });

    return this.getUserById(id);
  }

  public clearUserPasswordHash(
    id: string,
    options?: {
      mustChangePassword?: boolean;
      revokeSessions?: boolean;
      exceptSessionId?: string;
    },
  ): UserRecord | undefined {
    const existing = this.getUserById(id);
    if (!existing) return undefined;

    const now = Date.now();
    const nextMustChange =
      options?.mustChangePassword !== undefined
        ? options.mustChangePassword
        : existing.mustChangePassword;

    this.db.withSavepoint('sp_clear_user_password', () => {
      this.db.raw
        .prepare(
          `UPDATE users SET
            password_hash = '',
            must_change_password = ?,
            updated_at = ?
           WHERE id = ?`,
        )
        .run(nextMustChange ? 1 : 0, now, id);

      if (options?.revokeSessions) {
        if (options.exceptSessionId) {
          this.db.raw
            .prepare(
              'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL',
            )
            .run(now, id, options.exceptSessionId);
        } else {
          this.db.raw
            .prepare(
              'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
            )
            .run(now, id);
        }
      }
    });

    return this.getUserById(id);
  }

  public async verifyUserPassword(
    userOrId: UserRecord | string,
    password: string,
  ): Promise<boolean> {
    const user =
      typeof userOrId === 'string' ? this.getUserById(userOrId) : userOrId;
    if (!user || !user.passwordHash || !password) return false;
    return verifyPassword(password, user.passwordHash);
  }

  private pickUniqueWalletName(baseName: string): string {
    const normalized = baseName.trim().slice(0, 60) || '用户钱包';
    const checkStmt = this.db.raw.prepare(
      'SELECT 1 FROM members WHERE name = ? LIMIT 1',
    );
    if (!checkStmt.get(normalized)) {
      return normalized;
    }
    let suffix = 2;
    while (checkStmt.get(`${normalized}-${suffix}`)) {
      suffix += 1;
    }
    return `${normalized}-${suffix}`;
  }

  public ensureUserWallet(
    userId: string,
    preferredName?: string,
  ): { user: UserRecord; walletMemberId: string; created: boolean } {
    const res = this.db.withSavepoint('sp_ensure_user_wallet', () => {
      const user = this.getUserById(userId);
      if (!user) {
        throw new IdentityValidationError(`User not found: ${userId}`);
      }

      if (user.walletMemberId) {
        const exists = this.db.raw
          .prepare('SELECT 1 FROM members WHERE id = ? LIMIT 1')
          .get(user.walletMemberId);
        if (exists) {
          return {
            user,
            walletMemberId: user.walletMemberId,
            created: false,
          };
        }
      }

      const now = Date.now();
      const walletId = `mem_${crypto.randomBytes(6).toString('hex')}`;
      const walletName = this.pickUniqueWalletName(
        preferredName?.trim() || user.displayName.trim() || user.username,
      );
      const initialTotalLimit = user.role === 'operator' ? null : 0;

      this.db.raw
        .prepare(
          `INSERT INTO members (
            id, name, enabled, daily_cost_limit_cny, total_cost_limit_cny,
            enforce_daily_cost_limit, enforce_total_cost_limit,
            used_cost_cny, used_tokens, used_requests, earned_cny,
            allowed_groups_json, allowed_models_json, notes, created_at, updated_at
          ) VALUES (?, ?, 1, NULL, ?, 0, 1, 0, 0, 0, 0, '[]', '[]', '', ?, ?)`,
        )
        .run(walletId, walletName, initialTotalLimit, now, now);

      this.db.raw
        .prepare(
          'UPDATE users SET wallet_member_id = ?, updated_at = ? WHERE id = ?',
        )
        .run(walletId, now, userId);

      return {
        user: this.getUserById(userId)!,
        walletMemberId: walletId,
        created: true,
      };
    });

    if (res.created) {
      this.db.bumpMembersVersion();
      this.db.invalidateMerchantCache();
    }
    return res;
  }

  // --- Sessions ---

  private mapSessionRow(row: SessionRow): SessionRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      tokenHash: String(row.token_hash),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      lastSeenAt: Number(row.last_seen_at),
      revokedAt:
        row.revoked_at !== null && row.revoked_at !== undefined
          ? Number(row.revoked_at)
          : null,
      ip: String(row.ip ?? ''),
      userAgent: String(row.user_agent ?? ''),
    };
  }

  public createSession(input: CreateSessionInput): {
    session: SessionRecord;
    rawToken: string;
  } {
    const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
    if (!userId) {
      throw new IdentityValidationError('Session userId is required');
    }
    const existingUser = this.getUserById(userId);
    if (existingUser && existingUser.status === 'disabled') {
      throw new IdentityValidationError(
        `Cannot create session for disabled user: ${userId}`,
      );
    }
    const ttlMs = input.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new IdentityValidationError('Session ttlMs must be a positive number');
    }

    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const id = `ses_${crypto.randomBytes(6).toString('hex')}`;
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(rawToken);
    const expiresAt = now + Math.floor(ttlMs);
    const ip = (input.ip ?? '').trim().slice(0, 128);
    const userAgent = (input.userAgent ?? '').trim().slice(0, 512);

    this.db.raw
      .prepare(
        `INSERT INTO sessions (
          id, user_id, token_hash, created_at, expires_at,
          last_seen_at, revoked_at, ip, user_agent
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(id, userId, tokenHash, now, expiresAt, now, ip, userAgent);

    return {
      session: this.getSessionById(id)!,
      rawToken,
    };
  }

  public getSessionById(id: string): SessionRecord | undefined {
    const row = toPlainObject(
      this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
        | SessionRow
        | undefined,
    );
    return row ? this.mapSessionRow(row) : undefined;
  }

  public getSessionByToken(
    rawToken: string,
    now = Date.now(),
  ): SessionRecord | undefined {
    if (typeof rawToken !== 'string') return undefined;
    const trimmed = rawToken.trim();
    if (!trimmed) return undefined;
    const effectiveNow = Number.isFinite(now) ? Math.floor(now) : Date.now();
    const tokenHash = hashToken(trimmed);
    const row = toPlainObject(
      this.db.raw
        .prepare(
          `SELECT * FROM sessions
           WHERE token_hash = ?
             AND revoked_at IS NULL
             AND expires_at > ?
           LIMIT 1`,
        )
        .get(tokenHash, effectiveNow) as SessionRow | undefined,
    );
    if (!row) return undefined;
    const expectedBuf = Buffer.from(String(row.token_hash), 'utf8');
    const actualBuf = Buffer.from(tokenHash, 'utf8');
    if (
      expectedBuf.length !== actualBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, actualBuf)
    ) {
      return undefined;
    }
    return this.mapSessionRow(row);
  }

  public hasKnownSessionToken(rawToken: string): boolean {
    if (typeof rawToken !== 'string') return false;
    const trimmed = rawToken.trim();
    if (!trimmed) return false;
    const tokenHash = hashToken(trimmed);
    const row = this.db.raw
      .prepare('SELECT 1 FROM sessions WHERE token_hash = ? LIMIT 1')
      .get(tokenHash);
    return Boolean(row);
  }

  public listSessionsByUser(
    userId: string,
    options?: { activeOnly?: boolean; now?: number },
  ): SessionRecord[] {
    const activeOnly = options?.activeOnly ?? false;
    const now =
      typeof options?.now === 'number' && Number.isFinite(options.now)
        ? Math.floor(options.now)
        : Date.now();
    const rows = activeOnly
      ? toPlainArray(
          this.db.raw
            .prepare(
              `SELECT * FROM sessions
               WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
               ORDER BY created_at DESC`,
            )
            .all(userId, now) as SessionRow[],
        )
      : toPlainArray(
          this.db.raw
            .prepare(
              'SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC',
            )
            .all(userId) as SessionRow[],
        );
    return rows.map((row) => this.mapSessionRow(row));
  }

  public touchSession(
    id: string,
    options?: TouchSessionOptions,
  ): SessionRecord | undefined {
    const now =
      typeof options?.now === 'number' && Number.isFinite(options.now)
        ? Math.floor(options.now)
        : Date.now();
    const slideExpiry = options?.slideExpiry ?? true;
    const ttlMs = options?.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    if (
      slideExpiry &&
      (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0)
    ) {
      throw new IdentityValidationError('Session ttlMs must be a positive number');
    }

    const effectiveThrottleMs =
      options?.throttleMs !== undefined
        ? Math.max(0, options.throttleMs)
        : Math.min(
            DEFAULT_SESSION_TOUCH_THROTTLE_MS,
            Math.max(0, Math.floor(ttlMs / 4)),
          );
    if (effectiveThrottleMs > 0) {
      const lastTouched = this.sessionTouchCache.get(id);
      if (
        lastTouched !== undefined &&
        now >= lastTouched &&
        now - lastTouched < effectiveThrottleMs
      ) {
        const existing = this.getSessionById(id);
        if (!existing || existing.revokedAt !== null || existing.expiresAt <= now) {
          this.sessionTouchCache.delete(id);
          return undefined;
        }
        return existing;
      }
    }

    const result = slideExpiry
      ? this.db.raw
          .prepare(
            `UPDATE sessions
             SET last_seen_at = ?,
                 expires_at = MAX(expires_at, ?)
             WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`,
          )
          .run(now, now + Math.floor(ttlMs), id, now)
      : this.db.raw
          .prepare(
            `UPDATE sessions
             SET last_seen_at = ?
             WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`,
          )
          .run(now, id, now);

    if (Number(result.changes) === 0) {
      this.sessionTouchCache.delete(id);
      return undefined;
    }
    this.rememberSessionTouch(id, now);
    return this.getSessionById(id);
  }

  public revokeSession(id: string, now = Date.now()): boolean {
    this.sessionTouchCache.delete(id);
    const effectiveNow = Number.isFinite(now) ? Math.floor(now) : Date.now();
    const result = this.db.raw
      .prepare(
        'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      )
      .run(effectiveNow, id);
    return Number(result.changes) > 0;
  }

  public revokeSessionByToken(rawToken: string, now = Date.now()): boolean {
    if (typeof rawToken !== 'string') return false;
    const trimmed = rawToken.trim();
    if (!trimmed) return false;
    const effectiveNow = Number.isFinite(now) ? Math.floor(now) : Date.now();
    const tokenHash = hashToken(trimmed);
    const existing = this.db.raw
      .prepare('SELECT id FROM sessions WHERE token_hash = ? LIMIT 1')
      .get(tokenHash) as { id?: string } | undefined;
    if (existing?.id) this.sessionTouchCache.delete(String(existing.id));
    const result = this.db.raw
      .prepare(
        'UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      )
      .run(effectiveNow, tokenHash);
    return Number(result.changes) > 0;
  }

  public revokeAllUserSessions(
    userId: string,
    now = Date.now(),
    exceptSessionId?: string,
  ): number {
    const effectiveNow = Number.isFinite(now) ? Math.floor(now) : Date.now();
    const rows = this.db.raw
      .prepare('SELECT id FROM sessions WHERE user_id = ?')
      .all(userId) as Array<{ id: string }>;
    for (const r of rows) {
      if (!exceptSessionId || r.id !== exceptSessionId) {
        this.sessionTouchCache.delete(String(r.id));
      }
    }
    const result = exceptSessionId
      ? this.db.raw
          .prepare(
            'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL',
          )
          .run(effectiveNow, userId, exceptSessionId)
      : this.db.raw
          .prepare(
            'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
          )
          .run(effectiveNow, userId);
    return Number(result.changes);
  }

  public pruneExpiredSessions(
    now = Date.now(),
    options?: { includeRevoked?: boolean },
  ): number {
    const effectiveNow = Number.isFinite(now) ? Math.floor(now) : Date.now();
    const result = options?.includeRevoked
      ? this.db.raw
          .prepare(
            'DELETE FROM sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL',
          )
          .run(effectiveNow)
      : this.db.raw
          .prepare('DELETE FROM sessions WHERE expires_at <= ?')
          .run(effectiveNow);
    if (Number(result.changes) > 0) {
      this.sessionTouchCache.clear();
    }
    return Number(result.changes);
  }

  // --- Merchants ---

  private mapMerchantRow(row: MerchantRow): MerchantRecord {
    return {
      id: String(row.id),
      ownerUserId: String(row.owner_user_id),
      name: String(row.name),
      status: row.status === 'suspended' ? 'suspended' : 'active',
      commissionRate:
        row.commission_rate !== null && row.commission_rate !== undefined
          ? Number(row.commission_rate)
          : null,
      earnedTotalCny: Number(row.earned_total_cny ?? 0),
      reputationScore:
        typeof row.reputation_score === 'number' &&
        Number.isFinite(row.reputation_score)
          ? Math.max(0, Math.min(100, Number(row.reputation_score)))
          : 80,
      depositBalanceCny: Number(row.deposit_balance_cny ?? 0),
      requiredDepositCny:
        typeof row.required_deposit_cny === 'number' &&
        Number.isFinite(row.required_deposit_cny)
          ? Math.max(0, Number(row.required_deposit_cny))
          : 50,
      pendingEarningCny: Number(row.pending_earning_cny ?? 0),
      settlementDelayDays:
        typeof row.settlement_delay_days === 'number' &&
        Number.isFinite(row.settlement_delay_days)
          ? Math.max(0, Math.round(row.settlement_delay_days))
          : 7,
      settlementFrozen: Number(row.settlement_frozen ?? 0) === 1,
      notes: String(row.notes ?? ''),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  public createMerchant(input: CreateMerchantInput): MerchantRecord {
    const ownerUserId = input.ownerUserId.trim();
    if (!ownerUserId) {
      throw new IdentityValidationError('Merchant ownerUserId is required');
    }
    const name = validateMerchantName(input.name);
    const status = validateMerchantStatus(input.status);
    const commissionRate = validateCommissionRate(input.commissionRate);
    const verif = this.db.getSystemSettings().verification;
    const requiredDepositCny =
      typeof input.requiredDepositCny === 'number' &&
      Number.isFinite(input.requiredDepositCny) &&
      input.requiredDepositCny >= 0
        ? Math.round(input.requiredDepositCny * 1_000_000) / 1_000_000
        : verif.defaultDepositCny;
    const settlementDelayDays =
      typeof input.settlementDelayDays === 'number' &&
      Number.isFinite(input.settlementDelayDays) &&
      input.settlementDelayDays >= 0
        ? Math.min(90, Math.round(input.settlementDelayDays))
        : verif.defaultSettlementDelayDays;
    const notes = (input.notes ?? '').trim().slice(0, 500);
    const id = `mch_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();

    try {
      this.db.withSavepoint('sp_create_merchant', () => {
        // Ensure the merchant owner has a wallet for receiving earnings
        this.ensureUserWallet(ownerUserId);

        this.db.raw
          .prepare(
            `INSERT INTO merchants (
              id, owner_user_id, name, status, commission_rate,
              earned_total_cny, reputation_score, deposit_balance_cny,
              required_deposit_cny, pending_earning_cny, settlement_delay_days,
              settlement_frozen, notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 0, 80.0, 0, ?, 0, ?, 0, ?, ?, ?)`,
          )
          .run(
            id,
            ownerUserId,
            name,
            status,
            commissionRate,
            requiredDepositCny,
            settlementDelayDays,
            notes,
            now,
            now,
          );
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new IdentityConflictError(`Merchant name already exists: ${name}`);
      }
      throw err;
    }

    this.db.invalidateMerchantCache();
    return this.getMerchantById(id)!;
  }

  public getMerchantById(id: string): MerchantRecord | undefined {
    const row = toPlainObject(
      this.db.raw.prepare('SELECT * FROM merchants WHERE id = ?').get(id) as
        | MerchantRow
        | undefined,
    );
    return row ? this.mapMerchantRow(row) : undefined;
  }

  public getMerchantByName(name: string): MerchantRecord | undefined {
    const trimmed = name.trim();
    if (!trimmed) return undefined;
    const row = toPlainObject(
      this.db.raw
        .prepare('SELECT * FROM merchants WHERE name = ? LIMIT 1')
        .get(trimmed) as MerchantRow | undefined,
    );
    return row ? this.mapMerchantRow(row) : undefined;
  }

  public listMerchants(filter?: ListMerchantsFilter): MerchantRecord[] {
    const whereClauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.ownerUserId) {
      whereClauses.push('owner_user_id = ?');
      params.push(filter.ownerUserId.trim());
    }
    if (filter?.status) {
      whereClauses.push('status = ?');
      params.push(validateMerchantStatus(filter.status));
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM merchants ${whereSql} ORDER BY CASE WHEN id = 'mch_platform' THEN 0 ELSE 1 END, created_at ASC`,
        )
        .all(...params) as MerchantRow[],
    );
    return rows.map((row) => this.mapMerchantRow(row));
  }

  public listMerchantsByOwner(ownerUserId: string): MerchantRecord[] {
    return this.listMerchants({ ownerUserId });
  }

  public updateMerchant(
    id: string,
    input: UpdateMerchantInput,
  ): MerchantRecord | undefined {
    const existing = this.getMerchantById(id);
    if (!existing) return undefined;

    const nextOwnerUserId =
      input.ownerUserId !== undefined
        ? input.ownerUserId.trim()
        : existing.ownerUserId;
    if (!nextOwnerUserId) {
      throw new IdentityValidationError('Merchant ownerUserId is required');
    }
    const nextName =
      input.name !== undefined ? validateMerchantName(input.name) : existing.name;
    const nextStatus =
      input.status !== undefined
        ? validateMerchantStatus(input.status)
        : existing.status;
    if (id === PLATFORM_MERCHANT_ID && nextStatus === 'suspended') {
      throw new ProtectedResourceError(
        `Cannot suspend platform merchant (${PLATFORM_MERCHANT_ID})`,
      );
    }
    const nextCommissionRate =
      input.commissionRate !== undefined
        ? validateCommissionRate(input.commissionRate)
        : existing.commissionRate;
    const nextRequiredDepositCny =
      input.requiredDepositCny !== undefined
        ? Math.max(
            0,
            Math.round(input.requiredDepositCny * 1_000_000) / 1_000_000,
          )
        : existing.requiredDepositCny;
    const nextSettlementDelayDays =
      input.settlementDelayDays !== undefined
        ? Math.max(0, Math.min(90, Math.round(input.settlementDelayDays)))
        : existing.settlementDelayDays;
    const nextSettlementFrozen =
      input.settlementFrozen !== undefined
        ? input.settlementFrozen
        : existing.settlementFrozen;
    const nextNotes =
      input.notes !== undefined
        ? input.notes.trim().slice(0, 500)
        : existing.notes;
    const now = Date.now();

    try {
      this.db.withSavepoint('sp_update_merchant', () => {
        if (nextOwnerUserId !== existing.ownerUserId) {
          this.ensureUserWallet(nextOwnerUserId);
        }

        this.db.raw
          .prepare(
            `UPDATE merchants SET
              owner_user_id = ?,
              name = ?,
              status = ?,
              commission_rate = ?,
              required_deposit_cny = ?,
              settlement_delay_days = ?,
              settlement_frozen = ?,
              notes = ?,
              updated_at = ?
             WHERE id = ?`,
          )
          .run(
            nextOwnerUserId,
            nextName,
            nextStatus,
            nextCommissionRate,
            id === PLATFORM_MERCHANT_ID ? 0 : nextRequiredDepositCny,
            id === PLATFORM_MERCHANT_ID ? 0 : nextSettlementDelayDays,
            id === PLATFORM_MERCHANT_ID ? 0 : nextSettlementFrozen ? 1 : 0,
            nextNotes,
            now,
            id,
          );
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new IdentityConflictError(
          `Merchant name already exists: ${nextName}`,
        );
      }
      throw err;
    }

    this.db.invalidateMerchantCache();
    return this.getMerchantById(id);
  }

  public deleteMerchant(id: string): boolean {
    if (id === PLATFORM_MERCHANT_ID) {
      throw new ProtectedResourceError(
        `Cannot delete platform merchant (${PLATFORM_MERCHANT_ID})`,
      );
    }
    const result = this.db.raw
      .prepare('DELETE FROM merchants WHERE id = ?')
      .run(id);
    if (Number(result.changes) > 0) {
      this.db.invalidateMerchantCache();
    }
    return Number(result.changes) > 0;
  }
}
