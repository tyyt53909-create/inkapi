import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { hasAdminScope } from '../core/admin-scopes.js';
import { exportOrgMonthlyBilling } from '../core/orgs/export.js';
import {
  ALL_ORG_PERMISSIONS,
  BUILT_IN_ORG_ROLE_TEMPLATES,
  OrgConflictError,
  OrgInsufficientFundsError,
  OrgNotFoundError,
  OrgPermissionError,
  OrgValidationError,
  getBeijingMonthKey,
  getDefaultPermissionsForOrgRole,
  hasOrgPermission,
  resolveEffectiveOrgPermissions,
  sanitizeOrgPermissions,
  type OrgMembershipRecord,
  type OrgPermission,
  type OrgRole,
  type OrganizationRecord,
} from '../core/orgs/types.js';
import type { ChannelProtocol, ProviderPresetId } from '../core/presets.js';
import type { RuntimeState } from '../core/runtime-state.js';
import { validateUpstreamBaseUrlWithDns } from '../core/ssrf.js';
import type { IdentityRepository } from '../db/identity-repo.js';
import { getOrgBillingRepository } from '../db/org-billing-repo.js';
import { getOrgByokRepository } from '../db/org-byok-repo.js';
import { getOrgRepository } from '../db/org-repo.js';
import { AdminKeysRepo } from '../db/repositories/admin-keys-repo.js';
import type { FlashRepository } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { extractAdminApiKeyToken } from './admin-keys.js';
import type { AuthenticatedUser } from './auth.js';

export interface OrgsRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  runtime: RuntimeState;
  masterSecret: string;
}

const VALID_PROTOCOLS_ENUM = z.enum([
  'openai-chat',
  'openai-responses',
  'anthropic',
  'gemini',
  'openai-embeddings',
  'openai-rerank',
  'openai-images',
  'openai-audio-speech',
  'openai-audio-transcriptions',
]);

const createOrgSchema = z.object({
  name: z.string().trim().min(1, '请输入团队名称').max(80),
  slug: z.string().trim().max(48).optional(),
  monthlyBudgetMicroCny: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
  byokStrategy: z.enum(['byok_first', 'byok_only', 'platform_fallback']).optional(),
  alertThresholds: z.array(z.number().int().min(1).max(99)).max(5).optional(),
});

const updateOrgSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  monthlyBudgetMicroCny: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
  byokStrategy: z.enum(['byok_first', 'byok_only', 'platform_fallback']).optional(),
  alertThresholds: z.array(z.number().int().min(1).max(99)).max(5).optional(),
  status: z.enum(['active', 'suspended']).optional(),
});

const fundOrgSchema = z.object({
  amountMicroCny: z.number().int().positive().max(1_000_000_000_000),
  source: z.enum(['personal_wallet', 'platform']).optional().default('personal_wallet'),
  note: z.string().trim().max(200).optional(),
});

const ORG_PERMISSION_ENUM = z.enum([
  'org.manage',
  'members.manage',
  'members.view_all',
  'projects.manage',
  'keys.manage_own',
  'keys.manage_all',
  'billing.view_all',
  'byok.manage',
]);

const addMemberSchema = z
  .object({
    userId: z.string().trim().min(1).max(80).optional(),
    username: z.string().trim().min(1).max(80).optional(),
    email: z.string().trim().email().max(120).optional(),
    role: z.enum(['owner', 'member', 'viewer']).default('member'),
    roleTemplateId: z.string().trim().max(64).nullable().optional(),
    customRoleId: z.string().trim().max(64).nullable().optional(),
    customRoleName: z.string().trim().max(40).nullable().optional(),
    customRoleBadge: z.string().trim().max(60).nullable().optional(),
    permissions: z.array(ORG_PERMISSION_ENUM).max(16).nullable().optional(),
    monthlyBudgetMicroCny: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
  })
  .refine(
    (d) => Boolean(d.userId || d.username || d.email),
    '请提供目标用户的 username、email 或 userId',
  );

const updateMemberSchema = z.object({
  role: z.enum(['owner', 'member', 'viewer']).optional(),
  roleTemplateId: z.string().trim().max(64).nullable().optional(),
  customRoleId: z.string().trim().max(64).nullable().optional(),
  customRoleName: z.string().trim().max(40).nullable().optional(),
  customRoleBadge: z.string().trim().max(60).nullable().optional(),
  permissions: z.array(ORG_PERMISSION_ENUM).max(16).nullable().optional(),
  monthlyBudgetMicroCny: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
});

const createCustomRoleSchema = z.object({
  name: z.string().trim().min(1, '请输入自定义角色名称').max(40),
  badge: z.string().trim().max(60).optional().default(''),
  description: z.string().trim().max(200).optional().default(''),
  permissions: z.array(ORG_PERMISSION_ENUM).max(16),
});

const updateCustomRoleSchema = z.object({
  name: z.string().trim().min(1, '请输入自定义角色名称').max(40).optional(),
  badge: z.string().trim().max(60).optional(),
  description: z.string().trim().max(200).optional(),
  permissions: z.array(ORG_PERMISSION_ENUM).max(16).optional(),
});

const createProjectSchema = z.object({
  name: z.string().trim().min(1, '请输入项目名称').max(80),
  monthlyBudgetMicroCny: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
});

const updateProjectSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  monthlyBudgetMicroCny: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
  status: z.enum(['active', 'archived']).optional(),
});

const createOrgKeySchema = z.object({
  name: z.string().trim().min(1, '请输入子 Key 名称').max(80),
  ownerUserId: z.string().trim().min(1).max(80).optional(),
  orgProjectId: z.string().trim().min(1).max(80).nullable().optional(),
  dailyCostSoftLimitCny: z.number().positive().max(100_000).nullable().optional(),
  dailyCostLimitCny: z.number().positive().max(100_000).nullable().optional(),
  totalCostLimitCny: z.number().min(0).max(10_000_000).nullable().optional(),
  monthlyCostLimitCny: z.number().min(0).max(10_000_000).nullable().optional(),
  enforceDailyCostLimit: z.boolean().optional(),
  enforceTotalCostLimit: z.boolean().optional(),
  enforceMonthlyCostLimit: z.boolean().optional(),
  maxConcurrency: z.number().int().min(1).max(200).nullable().optional(),
  rpmLimit: z.number().int().min(1).max(10_000).nullable().optional(),
  allowedModels: z.array(z.string().min(1).max(120)).max(30).optional(),
  scopes: z.array(VALID_PROTOCOLS_ENUM).max(9).optional(),
});

const updateOrgKeySchema = createOrgKeySchema.partial().extend({
  enabled: z.boolean().optional(),
});

const createByokSchema = z.object({
  name: z.string().trim().min(1, '请输入 BYOK 渠道名称').max(80),
  providerPreset: z.string().trim().min(1).max(60).optional().default('custom'),
  baseUrl: z.string().trim().min(1, '请输入上游 Base URL').max(512),
  apiKey: z.string().trim().min(4, '请输入有效的上游 API Key').max(512),
  protocols: z.array(VALID_PROTOCOLS_ENUM).min(1).max(9).optional(),
  models: z.array(z.string().trim().min(1).max(120)).max(60).optional(),
  enabled: z.boolean().optional().default(true),
});

const updateByokSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  providerPreset: z.string().trim().min(1).max(60).optional(),
  baseUrl: z.string().trim().min(1).max(512).optional(),
  apiKey: z.string().trim().min(4).max(512).optional(),
  protocols: z.array(VALID_PROTOCOLS_ENUM).min(1).max(9).optional(),
  models: z.array(z.string().trim().min(1).max(120)).max(60).optional(),
  enabled: z.boolean().optional(),
});

interface ResolvedOrgActor {
  userId: string;
  userRole: 'operator' | 'user';
  walletMemberId: string | null;
  viaAdminKey: boolean;
}

function resolveActorFromContext(
  c: Context,
  deps: OrgsRouteDeps,
):
  | { ok: true; actor: ResolvedOrgActor }
  | { ok: false; status: 401 | 403; error: string; message: string } {
  const adminToken = extractAdminApiKeyToken(c);
  if (adminToken) {
    const adminRepo = new AdminKeysRepo(deps.db);
    const adminKey = adminRepo.verifyAdminKey(adminToken);
    if (!adminKey) {
      deps.db.recordSecurityAudit({
        actorUserId: null,
        action: 'admin_key_denied',
        targetType: 'admin_api_key',
        targetId: 'unknown',
        details: {
          path: c.req.path,
          method: c.req.method,
          reason: 'invalid_admin_key',
        },
      });
      return {
        ok: false,
        status: 401,
        error: 'invalid_admin_key',
        message: 'Admin API Key 无效、已吊销或已过期',
      };
    }
    // Non-`super` Admin Keys are strictly forbidden on `/api/orgs/*`
    if (!hasAdminScope(adminKey.scopes, 'super')) {
      deps.db.recordSecurityAudit({
        actorUserId: adminKey.createdByUserId,
        action: 'admin_key_denied',
        targetType: 'admin_api_key',
        targetId: adminKey.id,
        details: {
          path: c.req.path,
          method: c.req.method,
          reason: 'admin_key_scope_insufficient',
          required: 'super',
        },
      });
      return {
        ok: false,
        status: 403,
        error: 'admin_key_scope_insufficient',
        message: '该 Admin Key 缺少 super 权限，禁止访问团队空间接口',
      };
    }
    const creator = adminKey.createdByUserId
      ? deps.identity.getUserById(adminKey.createdByUserId)
      : undefined;
    if (!creator || creator.status !== 'active' || creator.mustChangePassword) {
      deps.db.recordSecurityAudit({
        actorUserId: adminKey.createdByUserId,
        action: 'admin_key_denied',
        targetType: 'admin_api_key',
        targetId: adminKey.id,
        details: {
          path: c.req.path,
          method: c.req.method,
          reason: creator?.mustChangePassword
            ? 'creator_must_change_password'
            : 'creator_inactive_or_missing',
        },
      });
      return {
        ok: false,
        status: 403,
        error: 'forbidden',
        message: creator?.mustChangePassword
          ? 'Admin Key 关联账号尚未完成初始密码修改，禁止访问团队空间接口'
          : 'Admin Key 未关联有效团队成员身份',
      };
    }
    adminRepo.touchLastUsed(adminKey.id);
    deps.db.recordSecurityAudit({
      actorUserId: creator.id,
      action: 'admin_key_used',
      targetType: 'admin_api_key',
      targetId: adminKey.id,
      details: {
        path: c.req.path,
        method: c.req.method,
        requiredScope: 'super',
      },
    });
    return {
      ok: true,
      actor: {
        userId: creator.id,
        userRole: creator.role,
        walletMemberId: creator.walletMemberId,
        viaAdminKey: true,
      },
    };
  }

  const user = c.get('user') as AuthenticatedUser | null | undefined;
  if (!user) {
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: '请先登录后再访问团队空间',
    };
  }
  return {
    ok: true,
    actor: {
      userId: user.id,
      userRole: user.role,
      walletMemberId: user.walletMemberId,
      viaAdminKey: false,
    },
  };
}

function handleOrgError(c: Context, err: unknown): Response {
  if (err instanceof OrgValidationError) {
    return c.json({ error: 'validation_error', message: err.message }, 400);
  }
  if (err instanceof OrgInsufficientFundsError) {
    return c.json({ error: 'insufficient_funds', message: err.message }, 402);
  }
  if (err instanceof OrgPermissionError) {
    return c.json({ error: 'forbidden', message: err.message }, 403);
  }
  if (err instanceof OrgNotFoundError) {
    return c.json({ error: 'not_found', message: err.message }, 404);
  }
  if (err instanceof OrgConflictError) {
    return c.json({ error: 'conflict', message: err.message }, 409);
  }
  throw err;
}

export function createOrgsRoutes(deps: OrgsRouteDeps): Hono {
  const app = new Hono();
  const orgRepo = getOrgRepository(deps.db);
  const byokRepo = getOrgByokRepository(deps.db, deps.masterSecret);
  const billingRepo = getOrgBillingRepository(deps.db);

  const requireActor = (c: Context) => resolveActorFromContext(c, deps);

  const deniedIfMissingActorPermissions = (
    c: Context,
    actorMembership: OrgMembershipRecord,
    requestedPermissions: readonly OrgPermission[],
    actionLabel: string,
  ): Response | null => {
    const actorPermissions = new Set(
      resolveEffectiveOrgPermissions(actorMembership),
    );
    const missing = requestedPermissions.filter((p) => !actorPermissions.has(p));
    if (missing.length === 0) return null;
    return c.json(
      {
        error: 'forbidden',
        message: `无权${actionLabel}：不能授予或操作超出自身权限的能力（${missing.join(', ')}）`,
      },
      403,
    );
  };

  const resolveRequestedMemberPermissions = (
    orgId: string,
    input: {
      role?: OrgRole;
      roleTemplateId?: string | null;
      customRoleId?: string | null;
      customRoleName?: string | null;
      permissions?: readonly OrgPermission[] | null;
    },
  ): OrgPermission[] | null => {
    const hasExplicit =
      input.permissions !== undefined && input.permissions !== null;
    if (input.customRoleId && input.customRoleId.trim()) {
      const saved = orgRepo.getCustomRoleById(orgId, input.customRoleId.trim());
      if (!saved) return null;
      return hasExplicit
        ? sanitizeOrgPermissions(input.permissions)
        : saved.permissions;
    }
    if (input.roleTemplateId && input.roleTemplateId.trim()) {
      const tpl = BUILT_IN_ORG_ROLE_TEMPLATES.find(
        (t) => t.id === input.roleTemplateId!.trim(),
      );
      if (!tpl) return null;
      return hasExplicit
        ? sanitizeOrgPermissions(input.permissions)
        : [...tpl.permissions];
    }
    if (
      hasExplicit ||
      (input.customRoleName !== undefined &&
        input.customRoleName !== null &&
        input.customRoleName.trim() !== '')
    ) {
      return hasExplicit
        ? sanitizeOrgPermissions(input.permissions)
        : getDefaultPermissionsForOrgRole(input.role ?? 'member');
    }
    if (input.role !== undefined) {
      return getDefaultPermissionsForOrgRole(input.role);
    }
    return null;
  };

  const requireOrgAccess = (
    c: Context,
    orgId: string,
    requirement?:
      | readonly OrgRole[]
      | { anyPermission: readonly OrgPermission[] },
  ):
    | {
        ok: true;
        actor: ResolvedOrgActor;
        org: OrganizationRecord;
        membership: OrgMembershipRecord;
      }
    | { ok: false; response: Response } => {
    const actorRes = requireActor(c);
    if (!actorRes.ok) {
      return {
        ok: false,
        response: c.json(
          { error: actorRes.error, message: actorRes.message },
          actorRes.status,
        ),
      };
    }
    const found = orgRepo.getOrgForMember(orgId, actorRes.actor.userId);
    if (!found) {
      return {
        ok: false,
        response: c.json(
          { error: 'forbidden', message: '无权访问该团队空间或团队不存在' },
          403,
        ),
      };
    }
    if (Array.isArray(requirement)) {
      if (!requirement.includes(found.membership.role)) {
        return {
          ok: false,
          response: c.json(
            {
              error: 'forbidden',
              message: `当前角色（${found.membership.customRoleName || found.membership.role}）无权执行该操作`,
            },
            403,
          ),
        };
      }
    } else if (requirement && 'anyPermission' in requirement) {
      const ok = requirement.anyPermission.some((perm) =>
        hasOrgPermission(found.membership, perm),
      );
      if (!ok) {
        return {
          ok: false,
          response: c.json(
            {
              error: 'forbidden',
              message: `当前角色（${found.membership.customRoleName || found.membership.role}）无权执行该操作`,
            },
            403,
          ),
        };
      }
    }
    return {
      ok: true,
      actor: actorRes.actor,
      org: found.org,
      membership: found.membership,
    };
  };

  // --- Org CRUD & Funding ---

  app.get('/', (c) => {
    const actorRes = requireActor(c);
    if (!actorRes.ok) {
      return c.json(
        { error: actorRes.error, message: actorRes.message },
        actorRes.status,
      );
    }
    const items = orgRepo.listOrgsForUser(actorRes.actor.userId).map((item) => {
      if (hasOrgPermission(item, 'billing.view_all')) return item;
      return {
        ...item,
        org: {
          ...item.org,
          walletBalanceMicroCny: null,
          usedMicroCny: null,
          monthlyBudgetMicroCny: null,
        },
        orgMonthSpentMicroCny: null,
        orgMonthByokSpentMicroCny: null,
      };
    });
    return c.json({ items });
  });

  app.post('/', async (c) => {
    const actorRes = requireActor(c);
    if (!actorRes.ok) {
      return c.json(
        { error: actorRes.error, message: actorRes.message },
        actorRes.status,
      );
    }
    const body = await c.req.json().catch(() => null);
    const parsed = createOrgSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '请求参数不合法',
        },
        400,
      );
    }
    try {
      const org = orgRepo.createOrg({
        ...parsed.data,
        ownerUserId: actorRes.actor.userId,
      });
      return c.json({ org, role: 'owner' as const }, 201);
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.get('/:orgId', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'));
    if (!access.ok) return access.response;
    const monthKey = getBeijingMonthKey();
    const myBucket = billingRepo.getMonthlyBucket(
      access.org.id,
      monthKey,
      'member',
      access.actor.userId,
    );
    if (!hasOrgPermission(access.membership, 'billing.view_all')) {
      return c.json({
        org: {
          ...access.org,
          walletBalanceMicroCny: null,
          usedMicroCny: null,
          monthlyBudgetMicroCny: null,
        },
        membership: access.membership,
        monthKey,
        orgMonthSpentMicroCny: null,
        orgMonthByokSpentMicroCny: null,
        memberMonthSpentMicroCny: myBucket.spentMicroCny,
        memberMonthByokSpentMicroCny: myBucket.byokSpentMicroCny,
      });
    }
    const orgBucket = billingRepo.getMonthlyBucket(
      access.org.id,
      monthKey,
      'org',
      access.org.id,
    );
    return c.json({
      org: access.org,
      membership: access.membership,
      monthKey,
      orgMonthSpentMicroCny: orgBucket.spentMicroCny,
      orgMonthByokSpentMicroCny: orgBucket.byokSpentMicroCny,
      memberMonthSpentMicroCny: myBucket.spentMicroCny,
      memberMonthByokSpentMicroCny: myBucket.byokSpentMicroCny,
    });
  });

  app.patch('/:orgId', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['org.manage'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = updateOrgSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '请求参数不合法',
        },
        400,
      );
    }
    try {
      const org = orgRepo.updateOrg(access.org.id, parsed.data);
      return c.json({ org });
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.post('/:orgId/fund', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['org.manage'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = fundOrgSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '充值金额参数不合法',
        },
        400,
      );
    }
    try {
      if (parsed.data.source === 'platform') {
        if (access.actor.userRole !== 'operator') {
          return c.json(
            { error: 'forbidden', message: '仅平台运营可执行平台直充' },
            403,
          );
        }
        const res = orgRepo.fundOrgFromPlatform({
          orgId: access.org.id,
          actorUserId: access.actor.userId,
          amountMicroCny: parsed.data.amountMicroCny,
          note: parsed.data.note,
        });
        return c.json(res);
      }
      const ownerWalletId =
        access.actor.walletMemberId ??
        deps.repo.getUserWalletMemberId(access.actor.userId);
      if (!ownerWalletId) {
        return c.json(
          { error: 'wallet_missing', message: '当前账户未绑定个人钱包，无法划转' },
          400,
        );
      }
      const res = orgRepo.fundOrgFromPersonalWallet({
        orgId: access.org.id,
        actorUserId: access.actor.userId,
        ownerWalletId,
        amountMicroCny: parsed.data.amountMicroCny,
        repo: deps.repo,
        pendingCostCny: deps.runtime.getMemberPendingCost(ownerWalletId),
        note: parsed.data.note,
      });
      return c.json(res);
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  // --- Role Templates & Custom Roles ---

  app.get('/:orgId/roles', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'));
    if (!access.ok) return access.response;
    const customRoles = orgRepo.listCustomRoles(access.org.id);
    return c.json({
      permissions: ALL_ORG_PERMISSIONS,
      templates: BUILT_IN_ORG_ROLE_TEMPLATES,
      customRoles,
    });
  });

  app.post('/:orgId/roles', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['members.manage', 'org.manage'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = createCustomRoleSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '自定义角色参数不合法',
        },
        400,
      );
    }
    const denied = deniedIfMissingActorPermissions(
      c,
      access.membership,
      sanitizeOrgPermissions(parsed.data.permissions),
      '创建自定义角色',
    );
    if (denied) return denied;
    try {
      const role = orgRepo.createCustomRole({
        orgId: access.org.id,
        name: parsed.data.name,
        badge: parsed.data.badge,
        description: parsed.data.description,
        permissions: parsed.data.permissions,
        createdBy: access.actor.userId,
      });
      return c.json({ role }, 201);
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.patch('/:orgId/roles/:roleId', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['members.manage', 'org.manage'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = updateCustomRoleSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '自定义角色更新参数不合法',
        },
        400,
      );
    }
    const existingRole = orgRepo.getCustomRoleById(
      access.org.id,
      c.req.param('roleId'),
    );
    if (existingRole) {
      const deniedExisting = deniedIfMissingActorPermissions(
        c,
        access.membership,
        existingRole.permissions,
        '修改自定义角色',
      );
      if (deniedExisting) return deniedExisting;
    }
    if (parsed.data.permissions !== undefined) {
      const deniedRequested = deniedIfMissingActorPermissions(
        c,
        access.membership,
        sanitizeOrgPermissions(parsed.data.permissions),
        '修改自定义角色',
      );
      if (deniedRequested) return deniedRequested;
    }
    try {
      const role = orgRepo.updateCustomRole({
        orgId: access.org.id,
        roleId: c.req.param('roleId'),
        name: parsed.data.name,
        badge: parsed.data.badge,
        description: parsed.data.description,
        permissions: parsed.data.permissions,
        repo: deps.repo,
      });
      return c.json({ role });
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.delete('/:orgId/roles/:roleId', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['members.manage', 'org.manage'],
    });
    if (!access.ok) return access.response;
    const existingRole = orgRepo.getCustomRoleById(
      access.org.id,
      c.req.param('roleId'),
    );
    if (existingRole) {
      const deniedExisting = deniedIfMissingActorPermissions(
        c,
        access.membership,
        existingRole.permissions,
        '删除自定义角色',
      );
      if (deniedExisting) return deniedExisting;
    }
    const deleted = orgRepo.deleteCustomRole(
      access.org.id,
      c.req.param('roleId'),
    );
    if (!deleted) {
      return c.json({ error: 'not_found', message: '自定义角色不存在' }, 404);
    }
    return c.json({ ok: true });
  });

  // --- Members ---

  app.get('/:orgId/members', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'));
    if (!access.ok) return access.response;
    const restrictToUserId = hasOrgPermission(access.membership, 'members.view_all')
      ? null
      : access.actor.userId;
    const items = orgRepo.listMembers(access.org.id, { restrictToUserId });
    return c.json({ items, scopedToSelf: Boolean(restrictToUserId) });
  });

  app.post('/:orgId/members', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['members.manage'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = addMemberSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '成员邀请参数不合法',
        },
        400,
      );
    }
    const targetUser = parsed.data.userId
      ? deps.identity.getUserById(parsed.data.userId)
      : parsed.data.username
        ? deps.identity.getUserByUsername(parsed.data.username)
        : parsed.data.email
          ? deps.identity.getUserByEmail(parsed.data.email)
          : undefined;
    if (!targetUser || targetUser.status !== 'active') {
      return c.json(
        { error: 'not_found', message: '未找到匹配的活跃站内用户' },
        404,
      );
    }
    const requestedPermissions = resolveRequestedMemberPermissions(
      access.org.id,
      parsed.data,
    );
    if (requestedPermissions) {
      const denied = deniedIfMissingActorPermissions(
        c,
        access.membership,
        requestedPermissions,
        '添加成员',
      );
      if (denied) return denied;
    }
    try {
      const member = orgRepo.addOrInviteMember({
        orgId: access.org.id,
        targetUserId: targetUser.id,
        role: parsed.data.role,
        roleTemplateId: parsed.data.roleTemplateId,
        customRoleId: parsed.data.customRoleId,
        customRoleName: parsed.data.customRoleName,
        customRoleBadge: parsed.data.customRoleBadge,
        permissions: parsed.data.permissions,
        monthlyBudgetMicroCny: parsed.data.monthlyBudgetMicroCny,
        invitedBy: access.actor.userId,
      });
      return c.json({ member }, 201);
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.patch('/:orgId/members/:userId', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['members.manage'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = updateMemberSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '成员更新参数不合法',
        },
        400,
      );
    }
    const targetUserId = c.req.param('userId');
    const existingTarget = orgRepo.getMembership(access.org.id, targetUserId);
    if (existingTarget) {
      const deniedTarget = deniedIfMissingActorPermissions(
        c,
        access.membership,
        resolveEffectiveOrgPermissions(existingTarget),
        '调整该成员',
      );
      if (deniedTarget) return deniedTarget;
    }
    const roleTouched =
      parsed.data.role !== undefined ||
      parsed.data.roleTemplateId !== undefined ||
      parsed.data.customRoleId !== undefined ||
      parsed.data.customRoleName !== undefined ||
      parsed.data.customRoleBadge !== undefined ||
      parsed.data.permissions !== undefined;
    if (roleTouched) {
      const requestedPermissions =
        resolveRequestedMemberPermissions(access.org.id, parsed.data) ??
        getDefaultPermissionsForOrgRole(parsed.data.role ?? 'member');
      const deniedRequested = deniedIfMissingActorPermissions(
        c,
        access.membership,
        requestedPermissions,
        '调整成员角色',
      );
      if (deniedRequested) return deniedRequested;
    }
    try {
      const member = orgRepo.updateMember({
        orgId: access.org.id,
        targetUserId,
        role: parsed.data.role,
        roleTemplateId: parsed.data.roleTemplateId,
        customRoleId: parsed.data.customRoleId,
        customRoleName: parsed.data.customRoleName,
        customRoleBadge: parsed.data.customRoleBadge,
        permissions: parsed.data.permissions,
        monthlyBudgetMicroCny: parsed.data.monthlyBudgetMicroCny,
        repo: deps.repo,
      });
      return c.json({ member });
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.delete('/:orgId/members/:userId', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['members.manage'],
    });
    if (!access.ok) return access.response;
    const existingTarget = orgRepo.getMembership(
      access.org.id,
      c.req.param('userId'),
    );
    if (existingTarget) {
      const deniedTarget = deniedIfMissingActorPermissions(
        c,
        access.membership,
        resolveEffectiveOrgPermissions(existingTarget),
        '移除该成员',
      );
      if (deniedTarget) return deniedTarget;
    }
    try {
      orgRepo.removeMember({
        orgId: access.org.id,
        targetUserId: c.req.param('userId'),
        repo: deps.repo,
      });
      return c.json({ ok: true });
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  // --- Projects ---

  app.get('/:orgId/projects', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'));
    if (!access.ok) return access.response;
    const projects = orgRepo.listProjects(access.org.id);
    if (
      !hasOrgPermission(access.membership, 'billing.view_all') &&
      !hasOrgPermission(access.membership, 'projects.manage')
    ) {
      return c.json({
        items: projects.map((p) => ({
          id: p.id,
          orgId: p.orgId,
          name: p.name,
          status: p.status,
          monthlyBudgetMicroCny: null,
          monthSpentMicroCny: null,
          monthByokSpentMicroCny: null,
          monthRequestCount: null,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        })),
      });
    }
    return c.json({ items: projects });
  });

  app.post('/:orgId/projects', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['projects.manage'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = createProjectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '项目参数不合法',
        },
        400,
      );
    }
    try {
      const project = orgRepo.createProject({
        orgId: access.org.id,
        ...parsed.data,
      });
      return c.json({ project }, 201);
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.patch('/:orgId/projects/:projectId', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['projects.manage'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = updateProjectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '项目更新参数不合法',
        },
        400,
      );
    }
    try {
      const project = orgRepo.updateProject(
        access.org.id,
        c.req.param('projectId'),
        parsed.data,
      );
      return c.json({ project });
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.delete('/:orgId/projects/:projectId', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['projects.manage'],
    });
    if (!access.ok) return access.response;
    const deleted = orgRepo.deleteProject(
      access.org.id,
      c.req.param('projectId'),
      deps.repo,
    );
    if (!deleted) {
      return c.json({ error: 'not_found', message: '团队项目不存在' }, 404);
    }
    return c.json({ ok: true });
  });

  // --- Org-Scoped Virtual API Keys ---

  app.get('/:orgId/keys', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['keys.manage_own', 'keys.manage_all'],
    });
    if (!access.ok) return access.response;
    const canManageAll = hasOrgPermission(access.membership, 'keys.manage_all');
    const allKeys = deps.repo.listApiKeysWithUsage(Date.now(), {
      includeCache: false,
      ownerUserId: canManageAll ? null : access.actor.userId,
    });
    const items = allKeys.filter((k) => k.orgId === access.org.id);
    return c.json({ items });
  });

  app.post('/:orgId/keys', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['keys.manage_own', 'keys.manage_all'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = createOrgKeySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '子 Key 参数不合法',
        },
        400,
      );
    }
    const targetOwnerId =
      hasOrgPermission(access.membership, 'keys.manage_all') &&
      parsed.data.ownerUserId
        ? parsed.data.ownerUserId
        : access.actor.userId;

    // Verify target owner is an active member with key permission in THIS org
    const targetMembership = orgRepo.getMembership(access.org.id, targetOwnerId);
    if (
      !targetMembership ||
      (!hasOrgPermission(targetMembership, 'keys.manage_own') &&
        !hasOrgPermission(targetMembership, 'keys.manage_all'))
    ) {
      return c.json(
        {
          error: 'validation_error',
          message: '目标成员必须是当前团队活跃且拥有持 Key 权限的成员（只读角色不可持 Key）',
        },
        400,
      );
    }
    if (parsed.data.orgProjectId) {
      const proj = orgRepo.getProjectById(access.org.id, parsed.data.orgProjectId);
      if (!proj || proj.status !== 'active') {
        return c.json(
          { error: 'not_found', message: '所选项目不属于当前团队或已归档' },
          404,
        );
      }
    }

    const resolvedDailyCostLimit =
      parsed.data.dailyCostSoftLimitCny !== undefined
        ? parsed.data.dailyCostSoftLimitCny
        : (parsed.data.dailyCostLimitCny ?? null);
    const resolvedTotalCostLimit = parsed.data.totalCostLimitCny ?? null;
    const resolvedMonthlyCostLimit = parsed.data.monthlyCostLimitCny ?? null;

    const created = deps.repo.createApiKey({
      name: parsed.data.name,
      ownerUserId: targetOwnerId,
      memberId: null,
      orgId: access.org.id,
      orgProjectId: parsed.data.orgProjectId ?? null,
      dailyCostSoftLimitCny: resolvedDailyCostLimit,
      totalCostLimitCny: resolvedTotalCostLimit,
      monthlyCostLimitCny: resolvedMonthlyCostLimit,
      enforceDailyCostLimit:
        parsed.data.enforceDailyCostLimit ?? (resolvedDailyCostLimit !== null),
      enforceTotalCostLimit:
        parsed.data.enforceTotalCostLimit ?? (resolvedTotalCostLimit !== null),
      enforceMonthlyCostLimit:
        parsed.data.enforceMonthlyCostLimit ??
        (resolvedMonthlyCostLimit !== null),
      maxConcurrency: parsed.data.maxConcurrency ?? null,
      rpmLimit: parsed.data.rpmLimit ?? null,
      allowedModels: parsed.data.allowedModels ?? [],
      scopes: parsed.data.scopes ?? [],
      exposeUpstreamQuota: false,
    });
    const view = deps.repo.getApiKeyWithUsageById(created.record.id);
    return c.json(
      { key: view ?? created.record, plaintextKey: created.plaintextKey },
      201,
    );
  });

  app.patch('/:orgId/keys/:keyId', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['keys.manage_own', 'keys.manage_all'],
    });
    if (!access.ok) return access.response;
    const keyId = c.req.param('keyId');
    const existing = deps.repo.getApiKeyById(keyId);
    if (!existing || existing.orgId !== access.org.id) {
      return c.json({ error: 'not_found', message: '团队子 Key 不存在' }, 404);
    }
    if (
      !hasOrgPermission(access.membership, 'keys.manage_all') &&
      existing.ownerUserId !== access.actor.userId
    ) {
      return c.json(
        { error: 'forbidden', message: '成员仅可修改本人名下的团队子 Key' },
        403,
      );
    }
    const body = await c.req.json().catch(() => null);
    const parsed = updateOrgKeySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? '更新参数不合法',
        },
        400,
      );
    }
    if (parsed.data.orgProjectId) {
      const proj = orgRepo.getProjectById(access.org.id, parsed.data.orgProjectId);
      if (!proj || proj.status !== 'active') {
        return c.json(
          { error: 'not_found', message: '所选项目不属于当前团队或已归档' },
          404,
        );
      }
    }
    const resolvedDailyCostLimit =
      parsed.data.dailyCostSoftLimitCny !== undefined
        ? parsed.data.dailyCostSoftLimitCny
        : parsed.data.dailyCostLimitCny;
    const resolvedEnforceDailyCost =
      parsed.data.enforceDailyCostLimit !== undefined
        ? parsed.data.enforceDailyCostLimit
        : resolvedDailyCostLimit !== undefined
          ? resolvedDailyCostLimit !== null
          : undefined;
    const resolvedEnforceTotalCost =
      parsed.data.enforceTotalCostLimit !== undefined
        ? parsed.data.enforceTotalCostLimit
        : parsed.data.totalCostLimitCny !== undefined
          ? parsed.data.totalCostLimitCny !== null
          : undefined;
    const resolvedEnforceMonthlyCost =
      parsed.data.enforceMonthlyCostLimit !== undefined
        ? parsed.data.enforceMonthlyCostLimit
        : parsed.data.monthlyCostLimitCny !== undefined
          ? parsed.data.monthlyCostLimitCny !== null
          : undefined;

    deps.repo.updateApiKey(keyId, {
      name: parsed.data.name,
      enabled: parsed.data.enabled,
      orgProjectId: parsed.data.orgProjectId,
      dailyCostSoftLimitCny: resolvedDailyCostLimit,
      totalCostLimitCny: parsed.data.totalCostLimitCny,
      monthlyCostLimitCny: parsed.data.monthlyCostLimitCny,
      enforceDailyCostLimit: resolvedEnforceDailyCost,
      enforceTotalCostLimit: resolvedEnforceTotalCost,
      enforceMonthlyCostLimit: resolvedEnforceMonthlyCost,
      maxConcurrency: parsed.data.maxConcurrency,
      rpmLimit: parsed.data.rpmLimit,
      allowedModels: parsed.data.allowedModels,
      scopes: parsed.data.scopes,
    });
    return c.json({ key: deps.repo.getApiKeyWithUsageById(keyId) });
  });

  app.delete('/:orgId/keys/:keyId', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['keys.manage_own', 'keys.manage_all'],
    });
    if (!access.ok) return access.response;
    const keyId = c.req.param('keyId');
    const existing = deps.repo.getApiKeyById(keyId);
    if (!existing || existing.orgId !== access.org.id) {
      return c.json({ error: 'not_found', message: '团队子 Key 不存在' }, 404);
    }
    if (
      !hasOrgPermission(access.membership, 'keys.manage_all') &&
      existing.ownerUserId !== access.actor.userId
    ) {
      return c.json(
        { error: 'forbidden', message: '成员仅可删除本人名下的团队子 Key' },
        403,
      );
    }
    deps.repo.deleteApiKey(keyId);
    return c.json({ ok: true });
  });

  // --- BYOK Channels (strict SSRF fail-closed, AES-256-GCM encrypted, never returns plaintext) ---

  app.get('/:orgId/byok-channels', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['byok.manage', 'keys.manage_own', 'keys.manage_all'],
    });
    if (!access.ok) return access.response;
    const rawItems = byokRepo.listByokChannels(access.org.id);
    const canManageByok = hasOrgPermission(access.membership, 'byok.manage');
    const items = !canManageByok
      ? rawItems.map((ch) => ({
          id: ch.id,
          orgId: ch.orgId,
          name: ch.name,
          providerPreset: ch.providerPreset,
          baseUrl: null,
          keyPrefix: null,
          hasApiKey: ch.hasApiKey,
          protocols: ch.protocols,
          models: ch.models,
          enabled: ch.enabled,
          createdBy: null,
          createdAt: ch.createdAt,
          updatedAt: ch.updatedAt,
        }))
      : rawItems;
    return c.json({
      strategy: access.org.byokStrategy,
      items,
    });
  });

  app.post('/:orgId/byok-channels', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['byok.manage'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = createByokSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? 'BYOK 渠道参数不合法',
        },
        400,
      );
    }
    // Hard SSRF check: non-platform BYOK NEVER allows private/loopback/metadata targets
    const urlCheck = await validateUpstreamBaseUrlWithDns(parsed.data.baseUrl, {
      allowPrivateNetwork: false,
    });
    if (!urlCheck.ok) {
      return c.json(
        { error: 'ssrf_blocked', message: urlCheck.message },
        400,
      );
    }
    try {
      const channel = byokRepo.createByokChannel({
        orgId: access.org.id,
        name: parsed.data.name,
        providerPreset: parsed.data.providerPreset as ProviderPresetId,
        baseUrl: parsed.data.baseUrl,
        apiKey: parsed.data.apiKey,
        protocols: parsed.data.protocols as ChannelProtocol[] | undefined,
        models: parsed.data.models,
        enabled: parsed.data.enabled,
        createdBy: access.actor.userId,
      });
      return c.json({ channel }, 201);
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.patch('/:orgId/byok-channels/:channelId', async (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['byok.manage'],
    });
    if (!access.ok) return access.response;
    const body = await c.req.json().catch(() => null);
    const parsed = updateByokSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? 'BYOK 更新参数不合法',
        },
        400,
      );
    }
    if (parsed.data.baseUrl !== undefined) {
      const urlCheck = await validateUpstreamBaseUrlWithDns(parsed.data.baseUrl, {
        allowPrivateNetwork: false,
      });
      if (!urlCheck.ok) {
        return c.json(
          { error: 'ssrf_blocked', message: urlCheck.message },
          400,
        );
      }
    }
    try {
      const channel = byokRepo.updateByokChannel(
        access.org.id,
        c.req.param('channelId'),
        {
          name: parsed.data.name,
          providerPreset: parsed.data.providerPreset as ProviderPresetId | undefined,
          baseUrl: parsed.data.baseUrl,
          apiKey: parsed.data.apiKey,
          protocols: parsed.data.protocols as ChannelProtocol[] | undefined,
          models: parsed.data.models,
          enabled: parsed.data.enabled,
        },
      );
      return c.json({ channel });
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.delete('/:orgId/byok-channels/:channelId', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['byok.manage'],
    });
    if (!access.ok) return access.response;
    const deleted = byokRepo.deleteByokChannel(
      access.org.id,
      c.req.param('channelId'),
    );
    if (!deleted) {
      return c.json({ error: 'not_found', message: '团队 BYOK 渠道不存在' }, 404);
    }
    return c.json({ ok: true });
  });

  // --- Monthly Billing Overview & Financial Export ---

  app.get('/:orgId/billing', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'));
    if (!access.ok) return access.response;
    const month = c.req.query('month')?.trim() || undefined;
    const canViewAllBilling = hasOrgPermission(
      access.membership,
      'billing.view_all',
    );
    try {
      const billing = billingRepo.getOrgBillingOverview({
        orgId: access.org.id,
        monthKey: month,
        viewerRole: access.membership.role,
        viewerUserId: access.actor.userId,
        canViewAllBilling,
      });
      if (!canViewAllBilling) {
        return c.json({
          ...billing,
          walletBalanceMicroCny: null,
          alerts: billing.alerts.filter(
            (a) => a.scopeType === 'member' && a.scopeId === access.actor.userId,
          ),
        });
      }
      return c.json(billing);
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  app.get('/:orgId/billing/export', (c) => {
    const access = requireOrgAccess(c, c.req.param('orgId'), {
      anyPermission: ['billing.view_all'],
    });
    if (!access.ok) return access.response;
    const month = c.req.query('month')?.trim() || undefined;
    const format = (c.req.query('format')?.trim().toLowerCase() || 'csv') as
      | 'csv'
      | 'json';
    try {
      const exported = exportOrgMonthlyBilling({
        db: deps.db,
        orgId: access.org.id,
        monthKey: month,
        format,
        viewerRole: access.membership.role,
        viewerUserId: access.actor.userId,
        canViewAllBilling: true,
      });
      return new Response(exported.body, {
        status: 200,
        headers: {
          'content-type': exported.contentType,
          'content-disposition': `attachment; filename="${exported.filename}"`,
          'cache-control': 'no-store',
        },
      });
    } catch (err) {
      return handleOrgError(c, err);
    }
  });

  return app;
}
