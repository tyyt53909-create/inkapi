import { Hono } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { hashPassword } from '../db/crypto.js';
import { disableTotp, getTotpStatus } from '../db/identity-totp.js';
import {
  IdentityConflictError,
  IdentityRepository,
  IdentityValidationError,
  ProtectedResourceError,
  type UserRecord,
  type UserRole,
  type UserStatus,
} from '../db/identity-repo.js';
import { getOrgRepository } from '../db/org-repo.js';
import type { FlashRepository } from '../db/repositories.js';
import {
  ADMIN_PASSWORD_SETTING_KEY,
  BOOTSTRAP_ADMIN_USERNAME,
  type FlashDatabase,
} from '../db/sqlite.js';

export interface UsersRouteDeps {
  config: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
}

export interface UserApiView {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  walletMemberId: string | null;
  walletName: string | null;
  mustChangePassword: boolean;
  createdAt: number;
  lastLoginAt: number | null;
}

const walletNewSchema = z.object({
  mode: z.literal('new'),
  name: z.string().trim().max(80).optional(),
  totalCostLimitCny: z
    .number()
    .min(0, '总费用上限不能小于 0')
    .max(10_000_000)
    .nullable()
    .optional(),
});

const walletExistingSchema = z.object({
  mode: z.literal('existing'),
  memberId: z.string().trim().min(1, '请选择要绑定的已有钱包').max(80),
});

const createUserSchema = z.object({
  username: z
    .string()
    .trim()
    .min(1, '请输入用户名')
    .max(64, '用户名长度不能超过 64 位')
    .refine((v) => !/\s/.test(v), { message: '用户名不能包含空白字符' }),
  displayName: z.string().trim().max(80).optional(),
  password: z.string().min(6, '密码长度至少为 6 位').max(128),
  role: z.enum(['operator', 'user']).optional().default('user'),
  wallet: z
    .discriminatedUnion('mode', [walletNewSchema, walletExistingSchema])
    .optional(),
});

const updateUserSchema = z.object({
  displayName: z.string().trim().max(80).optional(),
  role: z.enum(['operator', 'user']).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  walletMemberId: z.string().trim().max(80).nullable().optional(),
});

const resetPasswordSchema = z.object({
  newPassword: z.string().min(6, '密码长度至少为 6 位').max(128),
});

function toUserApiView(
  user: UserRecord,
  memberNameById: ReadonlyMap<string, string>,
): UserApiView {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    walletMemberId: user.walletMemberId,
    walletName: user.walletMemberId
      ? (memberNameById.get(user.walletMemberId) ?? null)
      : null,
    mustChangePassword: user.mustChangePassword,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

function buildMemberNameMap(repo: FlashRepository): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of repo.listMembers()) {
    map.set(m.id, m.name);
  }
  return map;
}

function pickUniqueMemberName(repo: FlashRepository, baseName: string): string {
  const normalized = baseName.trim().slice(0, 60) || '用户钱包';
  if (!repo.getMemberByName(normalized)) {
    return normalized;
  }
  let suffix = 2;
  while (repo.getMemberByName(`${normalized}-${suffix}`)) {
    suffix += 1;
  }
  return `${normalized}-${suffix}`;
}

function syncWalletKeysOwner(
  db: FlashDatabase,
  walletMemberId: string | null | undefined,
  newOwnerUserId: string,
): void {
  const trimmedWalletId = walletMemberId?.trim();
  if (!trimmedWalletId) return;
  const boundCountRow = db.raw
    .prepare('SELECT COUNT(*) AS cnt FROM users WHERE wallet_member_id = ?')
    .get(trimmedWalletId) as { cnt?: number } | undefined;
  if (Number(boundCountRow?.cnt ?? 0) !== 1) {
    return;
  }
  db.raw
    .prepare(
      `UPDATE api_keys
       SET owner_user_id = ?
       WHERE member_id = ? AND owner_user_id IS NULL AND org_id IS NULL`,
    )
    .run(newOwnerUserId, trimmedWalletId);
}

export function createUsersRoutes(deps: UsersRouteDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const rawRole = c.req.query('role')?.trim();
    const rawStatus = c.req.query('status')?.trim();
    const q = c.req.query('q')?.trim() || undefined;

    if (rawRole && rawRole !== 'operator' && rawRole !== 'user') {
      return c.json(
        { error: 'invalid_request', message: '无效的角色筛选条件' },
        400,
      );
    }
    if (rawStatus && rawStatus !== 'active' && rawStatus !== 'disabled') {
      return c.json(
        { error: 'invalid_request', message: '无效的状态筛选条件' },
        400,
      );
    }

    const users = deps.identity.listUsers({
      role: rawRole as UserRole | undefined,
      status: rawStatus as UserStatus | undefined,
      q,
    });
    const memberNameById = buildMemberNameMap(deps.repo);

    return c.json({
      users: users.map((u) => toUserApiView(u, memberNameById)),
    });
  });

  router.post('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = createUserSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const { username, displayName, password, role } = parsed.data;
    const walletSpec = parsed.data.wallet ?? { mode: 'new' as const };

    if (deps.identity.getUserByUsername(username)) {
      return c.json(
        { error: 'conflict', message: `用户名已存在：${username}` },
        409,
      );
    }

    let resolvedWalletMemberId: string | null = null;
    let newWalletName: string | null = null;
    let newWalletLimit: number | null = null;

    if (walletSpec.mode === 'existing') {
      const existingMember = deps.repo.getMemberById(walletSpec.memberId);
      if (!existingMember) {
        return c.json(
          { error: 'invalid_request', message: '指定的钱包不存在' },
          400,
        );
      }
      resolvedWalletMemberId = existingMember.id;
    } else {
      const explicitName = walletSpec.name?.trim();
      if (explicitName) {
        if (deps.repo.getMemberByName(explicitName)) {
          return c.json(
            { error: 'conflict', message: `钱包名称已存在：${explicitName}` },
            409,
          );
        }
        newWalletName = explicitName;
      } else {
        newWalletName = pickUniqueMemberName(
          deps.repo,
          displayName?.trim() || username,
        );
      }
      newWalletLimit = walletSpec.totalCostLimitCny ?? null;
    }

    // Hash password before starting synchronous SQLite SAVEPOINT
    const passwordHash = await hashPassword(password);

    let createdUser: UserRecord;
    try {
      createdUser = deps.db.withSavepoint('sp_api_create_user', () => {
        if (walletSpec.mode === 'new' && newWalletName) {
          const createdWallet = deps.repo.createMember({
            name: newWalletName,
            totalCostLimitCny: newWalletLimit,
            enforceTotalCostLimit: true,
          });
          resolvedWalletMemberId = createdWallet.id;
        }

        const user = deps.identity.createUserWithHashSync({
          username,
          displayName: displayName ?? '',
          passwordHash,
          role,
          walletMemberId: resolvedWalletMemberId,
        });

        if (walletSpec.mode === 'existing' && resolvedWalletMemberId) {
          syncWalletKeysOwner(deps.db, resolvedWalletMemberId, user.id);
        }

        return user;
      });
    } catch (err) {
      deps.repo.invalidateCaches();
      if (err instanceof IdentityConflictError) {
        return c.json(
          { error: 'conflict', message: '用户名已存在' },
          409,
        );
      }
      if (err instanceof IdentityValidationError) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      if (
        err instanceof Error &&
        /unique constraint failed/i.test(err.message)
      ) {
        return c.json(
          { error: 'conflict', message: '用户名或钱包名称已存在' },
          409,
        );
      }
      throw err;
    }

    deps.repo.invalidateCaches();
    const memberNameById = buildMemberNameMap(deps.repo);
    return c.json({ user: toUserApiView(createdUser, memberNameById) }, 201);
  });

  router.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const existing = deps.identity.getUserById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '账号不存在' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = updateUserSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const nextRole = parsed.data.role ?? existing.role;
    const nextStatus = parsed.data.status ?? existing.status;

    if (
      existing.role === 'operator' &&
      existing.status === 'active' &&
      (nextRole !== 'operator' || nextStatus !== 'active')
    ) {
      if (deps.identity.countActiveOperators() <= 1) {
        const message =
          nextStatus !== 'active'
            ? '不能禁用最后一个启用的运营方账号'
            : '不能降级最后一个启用的运营方账号';
        return c.json({ error: 'last_operator', message }, 400);
      }
    }

    if (existing.status === 'active' && nextStatus === 'disabled') {
      const soleOwnerOrgs =
        getOrgRepository(deps.db).listActiveOrgsWhereSoleActiveOwner(id);
      if (soleOwnerOrgs.length > 0) {
        return c.json(
          {
            error: 'conflict',
            message: `该账号仍是团队「${soleOwnerOrgs[0]!.name}」的唯一活跃管理员，请先移交团队管理员后再禁用`,
          },
          409,
        );
      }
    }

    let normalizedWalletMemberId: string | null | undefined = undefined;
    if (parsed.data.walletMemberId !== undefined) {
      const trimmed = parsed.data.walletMemberId?.trim() || null;
      if (trimmed && !deps.repo.getMemberById(trimmed)) {
        return c.json(
          { error: 'invalid_request', message: '指定的钱包不存在' },
          400,
        );
      }
      if (
        trimmed === null &&
        deps.identity.listMerchantsByOwner(id).length > 0
      ) {
        return c.json(
          {
            error: 'merchant_requires_wallet',
            message: '该账号名下开通了商家，必须保持绑定收款钱包',
          },
          400,
        );
      }
      normalizedWalletMemberId = trimmed;
    }

    try {
      const updated = deps.db.withSavepoint('sp_api_update_user', () => {
        if (existing.status === 'active' && nextStatus === 'disabled') {
          const soleOwnerOrgs =
            getOrgRepository(deps.db).listActiveOrgsWhereSoleActiveOwner(id);
          if (soleOwnerOrgs.length > 0) {
            throw new IdentityConflictError(
              `该账号仍是团队「${soleOwnerOrgs[0]!.name}」的唯一活跃管理员，请先移交团队管理员后再禁用`,
            );
          }
        }
        const nextUser = deps.identity.updateUser(id, {
          displayName: parsed.data.displayName,
          role: parsed.data.role,
          status: parsed.data.status,
          walletMemberId: normalizedWalletMemberId,
        });
        if (!nextUser) {
          return undefined;
        }

        if (
          normalizedWalletMemberId !== undefined &&
          normalizedWalletMemberId !== existing.walletMemberId
        ) {
          if (normalizedWalletMemberId === null) {
            if (nextUser.role === 'user') {
              deps.db.raw
                .prepare(
                  `UPDATE api_keys
                   SET member_id = NULL, enabled = 0
                   WHERE owner_user_id = ? AND member_id IS NOT NULL AND org_id IS NULL`,
                )
                .run(nextUser.id);
            }
          } else {
            if (existing.walletMemberId) {
              deps.db.raw
                .prepare(
                  `UPDATE api_keys
                   SET member_id = ?
                   WHERE owner_user_id = ? AND member_id = ? AND org_id IS NULL`,
                )
                .run(
                  normalizedWalletMemberId,
                  nextUser.id,
                  existing.walletMemberId,
                );
            } else if (nextUser.role === 'user') {
              deps.db.raw
                .prepare(
                  `UPDATE api_keys
                   SET member_id = ?
                   WHERE owner_user_id = ? AND member_id IS NULL AND org_id IS NULL`,
                )
                .run(normalizedWalletMemberId, nextUser.id);
            }
            syncWalletKeysOwner(deps.db, normalizedWalletMemberId, nextUser.id);
          }
        }

        return nextUser;
      });

      if (!updated) {
        return c.json({ error: 'not_found', message: '账号不存在' }, 404);
      }

      if (existing.role !== updated.role || existing.status !== updated.status) {
        deps.db.recordSecurityAudit({
          actorUserId: c.get('user')?.id ?? null,
          action:
            updated.status === 'disabled' && existing.status !== 'disabled'
              ? 'user_disabled'
              : 'user_role_or_status_updated',
          targetType: 'user',
          targetId: updated.id,
          details: {
            username: updated.username,
            previousRole: existing.role,
            role: updated.role,
            previousStatus: existing.status,
            status: updated.status,
          },
        });
      }

      deps.db.invalidateChannelAccessCache();
      deps.repo.invalidateCaches();
      const memberNameById = buildMemberNameMap(deps.repo);
      return c.json({ user: toUserApiView(updated, memberNameById) });
    } catch (err) {
      if (err instanceof IdentityConflictError) {
        return c.json({ error: 'conflict', message: err.message }, 409);
      }
      if (err instanceof ProtectedResourceError) {
        return c.json(
          { error: 'protected_resource', message: err.message },
          400,
        );
      }
      if (err instanceof IdentityValidationError) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      throw err;
    }
  });

  router.delete('/:id', (c) => {
    const id = c.req.param('id');
    const existing = deps.identity.getUserById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '账号不存在' }, 404);
    }

    if (existing.username.toLowerCase() === BOOTSTRAP_ADMIN_USERNAME) {
      return c.json(
        { error: 'protected_resource', message: '不能删除系统默认管理员账号 admin' },
        400,
      );
    }

    const ownedMerchants = deps.identity.listMerchantsByOwner(id);
    if (ownedMerchants.length > 0) {
      return c.json(
        {
          error: 'conflict',
          message: '该账号名下仍有商家，请先将商家转让给其他账号后再删除',
        },
        409,
      );
    }

    if (
      existing.role === 'operator' &&
      existing.status === 'active' &&
      deps.identity.countActiveOperators() <= 1
    ) {
      return c.json(
        {
          error: 'last_operator',
          message: '不能删除最后一个启用的运营方账号',
        },
        400,
      );
    }

    const soleOwnerOrgs =
      getOrgRepository(deps.db).listActiveOrgsWhereSoleActiveOwner(id);
    if (soleOwnerOrgs.length > 0) {
      return c.json(
        {
          error: 'conflict',
          message: `该账号仍是团队「${soleOwnerOrgs[0]!.name}」的唯一活跃管理员，请先移交团队管理员后再删除`,
        },
        409,
      );
    }

    try {
      const deleted = deps.identity.deleteUser(id, deps.repo);
      if (!deleted) {
        return c.json({ error: 'not_found', message: '账号不存在' }, 404);
      }
      deps.repo.invalidateCaches();
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof IdentityConflictError) {
        return c.json(
          {
            error: 'conflict',
            message:
              err.message ||
              '该账号名下仍有商家，请先将商家转让给其他账号后再删除',
          },
          409,
        );
      }
      if (err instanceof ProtectedResourceError) {
        return c.json(
          { error: 'protected_resource', message: err.message },
          400,
        );
      }
      throw err;
    }
  });

  router.post('/:id/reset-password', async (c) => {
    const id = c.req.param('id');
    const existing = deps.identity.getUserById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '账号不存在' }, 404);
    }

    const isBootstrapAdmin =
      existing.username.toLowerCase() === BOOTSTRAP_ADMIN_USERNAME;
    if (isBootstrapAdmin && deps.config.envAdminPassword) {
      return c.json(
        {
          error: 'env_locked',
          message:
            '当前管理员密码由环境变量 FLASH_STUDIO_ADMIN_PASSWORD 管理，无法在此重置。',
        },
        400,
      );
    }

    const body = await c.req.json().catch(() => null);
    const parsed = resetPasswordSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    let updated: UserRecord | undefined;
    if (isBootstrapAdmin) {
      const newHash = await hashPassword(parsed.data.newPassword);
      deps.db.setSettingRaw(ADMIN_PASSWORD_SETTING_KEY, newHash);
      updated = deps.identity.clearUserPasswordHash(id, {
        mustChangePassword: true,
        revokeSessions: true,
      });
    } else {
      updated = await deps.identity.setUserPassword(
        id,
        parsed.data.newPassword,
        {
          mustChangePassword: true,
          revokeSessions: true,
        },
      );
    }

    if (!updated) {
      return c.json({ error: 'not_found', message: '账号不存在' }, 404);
    }

    deps.db.recordSecurityAudit({
      actorUserId: c.get('user')?.id ?? null,
      action: 'user_password_reset',
      targetType: 'user',
      targetId: updated.id,
      details: { username: updated.username },
    });

    const memberNameById = buildMemberNameMap(deps.repo);
    return c.json({
      ok: true,
      user: toUserApiView(updated, memberNameById),
    });
  });

  router.post('/:id/reset-totp', (c) => {
    const id = c.req.param('id');
    const existing = deps.identity.getUserById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '账号不存在' }, 404);
    }

    const wasEnabled = getTotpStatus(deps.db, id)?.enabled ?? false;
    if (!disableTotp(deps.db, id)) {
      return c.json({ error: 'not_found', message: '账号不存在' }, 404);
    }

    deps.db.recordSecurityAudit({
      actorUserId: c.get('user')?.id ?? null,
      action: 'totp.reset',
      targetType: 'user',
      targetId: existing.id,
      details: { username: existing.username, wasEnabled },
    });

    return c.json({ ok: true, wasEnabled });
  });

  router.post('/:id/revoke-sessions', (c) => {
    const id = c.req.param('id');
    const existing = deps.identity.getUserById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '账号不存在' }, 404);
    }
    const revokedCount = deps.identity.revokeAllUserSessions(id);
    deps.db.recordSecurityAudit({
      actorUserId: c.get('user')?.id ?? null,
      action: 'user_sessions_force_revoked',
      targetType: 'user',
      targetId: existing.id,
      details: { username: existing.username, revokedCount },
    });
    return c.json({ ok: true, revokedCount });
  });

  return router;
}
