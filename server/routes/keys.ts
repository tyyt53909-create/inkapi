import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { hasUnlimitedAdminScopes } from '../core/admin-scopes.js';
import { InvalidIpAllowlistError } from '../core/key-pool-and-ip.js';
import { InvalidModelAliasError } from '../core/model-aliases.js';
import { parseCacheDays } from '../core/cache-stats.js';
import type { MysteryShopperEngine } from '../core/mystery-shopper.js';
import type { AlertNotifier } from '../core/notifier.js';
import type { RuntimeState } from '../core/runtime-state.js';
import type { UsagePoller } from '../core/usage-poller.js';
import type { MerchantPortalRepository } from '../db/merchant-portal-repo.js';
import {
  InvalidUsageAdjustmentError,
  type FlashRepository,
  type PublicApiKeyView,
} from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import {
  executeKeyConnectivityTest,
  keyTestBodySchema,
} from './key-test.js';

export interface KeysRouteDeps {
  config?: AppConfig;
  db?: FlashDatabase;
  repo: FlashRepository;
  runtime?: RuntimeState;
  merchantPortal?: MerchantPortalRepository;
  usagePoller?: UsagePoller;
  notifier?: AlertNotifier;
  mysteryShopper?: MysteryShopperEngine;
}

const createKeySchema = z.object({
  name: z.string().min(1, '请输入子 Key 名称').max(80),
  memberId: z.string().trim().max(80).nullable().optional(),
  dailyTokenSoftLimit: z
    .number()
    .int()
    .min(1000)
    .max(1_000_000_000)
    .nullable()
    .optional(),
  dailyCostSoftLimitCny: z
    .number()
    .positive()
    .max(100_000)
    .nullable()
    .optional(),
  totalCostLimitCny: z
    .number()
    .min(0, '总费用上限不能小于 0')
    .max(10_000_000)
    .nullable()
    .optional(),
  monthlyCostLimitCny: z
    .number()
    .min(0, '月费用上限不能小于 0')
    .max(10_000_000)
    .nullable()
    .optional(),
  enforceDailyTokenLimit: z.boolean().optional(),
  enforceDailyCostLimit: z.boolean().optional(),
  enforceTotalCostLimit: z.boolean().optional(),
  enforceMonthlyCostLimit: z.boolean().optional(),
  priceMultiplier: z.number().min(0.01).max(100).optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  maxConcurrency: z.number().int().min(1).max(200).nullable().optional(),
  rpmLimit: z.number().int().min(1).max(10_000).nullable().optional(),
  tpmLimit: z.number().int().min(100).max(100_000_000).nullable().optional(),
  allowedModels: z.array(z.string().min(1).max(120)).max(30).optional(),
  allowedGroups: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  allowedSourceTypes: z
    .array(z.enum(['official_payg', 'subscription_relay', 'self_hosted']))
    .max(3)
    .optional(),
  scopes: z
    .array(
      z.enum([
        'openai-chat',
        'openai-responses',
        'anthropic',
        'gemini',
        'openai-embeddings',
        'openai-rerank',
        'openai-images',
        'openai-audio-speech',
        'openai-audio-transcriptions',
      ]),
    )
    .max(9, '协议 scope 最多选择 9 项')
    .optional(),
  allowedIps: z
    .array(z.string().trim().max(80))
    .max(32, '每个子 Key 最多允许配置 32 条 IP / CIDR 白名单规则')
    .optional(),
  modelAliases: z
    .record(z.string(), z.string())
    .optional(),
  exposeUpstreamQuota: z.boolean().optional(),
});

const updateKeySchema = createKeySchema.partial().extend({
  enabled: z.boolean().optional(),
});

const adjustUsageSchema = z
  .object({
    addTotalLimitCny: z.number().min(-10_000_000).max(10_000_000).optional(),
    setUsedCostCny: z.number().min(0).max(10_000_000).optional(),
    addUsedCostCny: z.number().min(-10_000_000).max(10_000_000).optional(),
    resetUsed: z.boolean().optional(),
    note: z.string().max(200).optional(),
  })
  .refine(
    (data) =>
      data.addTotalLimitCny !== undefined ||
      data.setUsedCostCny !== undefined ||
      data.addUsedCostCny !== undefined ||
      data.resetUsed === true,
    { message: '请至少指定一项额度调整操作' },
  );

function attachRuntime(
  item: PublicApiKeyView,
  runtime?: RuntimeState,
): PublicApiKeyView {
  if (!runtime) return item;
  return {
    ...item,
    activeConcurrency: runtime.getKeyActiveCount(item.id),
    rpmCurrent: runtime.getKeyRpm(item.id),
  };
}

function resolveKeyOwnerUserId(
  deps: KeysRouteDeps,
  memberId: string | null,
  fallbackActorId: string | null | undefined,
): string | null {
  if (memberId && deps.db) {
    const boundUsers = deps.db.raw
      .prepare(
        `SELECT id FROM users
         WHERE wallet_member_id = ?
         ORDER BY created_at ASC
         LIMIT 2`,
      )
      .all(memberId) as Array<{ id?: string }>;
    if (boundUsers.length === 1 && boundUsers[0]?.id) {
      return String(boundUsers[0].id);
    }
  }
  const actorId = fallbackActorId?.trim();
  if (actorId) {
    return actorId;
  }
  return deps.repo.getBootstrapAdminUserId();
}

function isScopedNonSuperAdminKey(c: Context): boolean {
  if (c.get('user')) return false;
  const adminKeyId = c.get('adminKeyId');
  if (!adminKeyId) return false;
  return !hasUnlimitedAdminScopes(c.get('adminKeyScopes'));
}

export function createKeysRoutes(deps: KeysRouteDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const keys = deps.repo
      .listApiKeysWithUsage()
      .map((k) => attachRuntime(k, deps.runtime));
    return c.json({ keys });
  });

  router.get('/:id/cache', (c) => {
    const id = c.req.param('id');
    if (!deps.repo.getApiKeyById(id)) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    const days = parseCacheDays(c.req.query('days'));
    if (!days) {
      return c.json(
        { error: 'invalid_request', message: 'days 参数仅支持 7 或 30' },
        400,
      );
    }
    return c.json(deps.repo.getApiKeyCacheStats(id, days));
  });

  router.post('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = createKeySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    if (
      isScopedNonSuperAdminKey(c) &&
      parsed.data.priceMultiplier !== undefined &&
      Math.abs(parsed.data.priceMultiplier - 1) > 1e-9
    ) {
      deps.db?.recordSecurityAudit({
        actorUserId: c.get('adminKeyId') ?? null,
        action: 'admin_key_denied',
        targetType: 'api_key',
        targetId: 'create',
        details: {
          keyId: c.get('adminKeyId') ?? null,
          reason: 'admin_key_price_multiplier_forbidden',
          priceMultiplier: parsed.data.priceMultiplier,
        },
      });
      return c.json(
        {
          error: 'admin_key_scope_insufficient',
          message: '非 super 权限的 Admin Key 不允许设置非 1x 的计费倍率',
        },
        403,
      );
    }

    const memberId = parsed.data.memberId ? parsed.data.memberId.trim() || null : null;
    if (memberId && !deps.repo.getMemberById(memberId)) {
      return c.json(
        { error: 'invalid_request', message: '关联的成员不存在' },
        400,
      );
    }

    const exposeUpstreamQuota =
      parsed.data.exposeUpstreamQuota !== undefined
        ? parsed.data.exposeUpstreamQuota
        : deps.db
          ? deps.db.getSystemSettings().relayQuota.exposeUpstreamPoolByDefault
          : true;

    const ownerUserId = resolveKeyOwnerUserId(
      deps,
      memberId,
      c.get('user')?.id,
    );

    let created: ReturnType<typeof deps.repo.createApiKey>;
    try {
      created = deps.repo.createApiKey({
        name: parsed.data.name,
        memberId,
        ownerUserId,
        dailyTokenSoftLimit: parsed.data.dailyTokenSoftLimit ?? null,
        dailyCostSoftLimitCny: parsed.data.dailyCostSoftLimitCny ?? null,
        totalCostLimitCny: parsed.data.totalCostLimitCny ?? null,
        monthlyCostLimitCny: parsed.data.monthlyCostLimitCny ?? null,
        enforceDailyTokenLimit: parsed.data.enforceDailyTokenLimit ?? false,
        enforceDailyCostLimit: parsed.data.enforceDailyCostLimit ?? false,
        enforceTotalCostLimit: parsed.data.enforceTotalCostLimit ?? false,
        enforceMonthlyCostLimit: parsed.data.enforceMonthlyCostLimit ?? false,
        priceMultiplier: parsed.data.priceMultiplier ?? 1.0,
        expiresAt: parsed.data.expiresAt ?? null,
        maxConcurrency: parsed.data.maxConcurrency ?? null,
        rpmLimit: parsed.data.rpmLimit ?? null,
        tpmLimit: parsed.data.tpmLimit ?? null,
        allowedModels: parsed.data.allowedModels ?? [],
        allowedGroups: parsed.data.allowedGroups ?? [],
        allowedSourceTypes: parsed.data.allowedSourceTypes ?? [],
        scopes: parsed.data.scopes ?? [],
        allowedIps: parsed.data.allowedIps ?? [],
        modelAliases: parsed.data.modelAliases ?? {},
        exposeUpstreamQuota,
      });
    } catch (err) {
      if (
        err instanceof InvalidIpAllowlistError ||
        err instanceof InvalidModelAliasError
      ) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      throw err;
    }
    const { record, plaintextKey } = created;
    (deps.db ?? deps.repo.getDatabase()).flushGroupCommit({ rethrow: true });

    const view = deps.repo.getApiKeyWithUsageById(record.id);
    return c.json(
      {
        key: view
          ? {
              ...attachRuntime(view, deps.runtime),
              activeConcurrency: 0,
              rpmCurrent: 0,
            }
          : undefined,
        plaintextKey,
      },
      201,
    );
  });

  router.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = updateKeySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    if (
      isScopedNonSuperAdminKey(c) &&
      parsed.data.priceMultiplier !== undefined &&
      Math.abs(parsed.data.priceMultiplier - 1) > 1e-9
    ) {
      deps.db?.recordSecurityAudit({
        actorUserId: c.get('adminKeyId') ?? null,
        action: 'admin_key_denied',
        targetType: 'api_key',
        targetId: id,
        details: {
          keyId: c.get('adminKeyId') ?? null,
          reason: 'admin_key_price_multiplier_forbidden',
          priceMultiplier: parsed.data.priceMultiplier,
        },
      });
      return c.json(
        {
          error: 'admin_key_scope_insufficient',
          message: '非 super 权限的 Admin Key 不允许设置非 1x 的计费倍率',
        },
        403,
      );
    }

    if (
      parsed.data.memberId !== undefined &&
      parsed.data.memberId !== null &&
      parsed.data.memberId.trim() !== ''
    ) {
      if (!deps.repo.getMemberById(parsed.data.memberId.trim())) {
        return c.json(
          { error: 'invalid_request', message: '关联的成员不存在' },
          400,
        );
      }
    }

    const existing = deps.repo.getApiKeyById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }

    if (
      existing.orgId &&
      parsed.data.memberId !== undefined &&
      parsed.data.memberId !== null &&
      parsed.data.memberId.trim() !== ''
    ) {
      return c.json(
        {
          error: 'invalid_request',
          message: '团队子 Key 归属团队预算空间，禁止绑定个人钱包 memberId',
        },
        400,
      );
    }

    let derivedOwnerUserId: string | null | undefined = undefined;
    if (!existing.orgId && parsed.data.memberId !== undefined) {
      const nextMemberId = parsed.data.memberId
        ? parsed.data.memberId.trim() || null
        : null;
      if (nextMemberId !== existing.memberId) {
        derivedOwnerUserId = resolveKeyOwnerUserId(
          deps,
          nextMemberId,
          c.get('user')?.id,
        );
      }
    }

    let updated;
    try {
      updated = deps.repo.updateApiKey(id, {
        ...parsed.data,
        ...(derivedOwnerUserId !== undefined
          ? { ownerUserId: derivedOwnerUserId }
          : {}),
      });
    } catch (err) {
      if (
        err instanceof InvalidIpAllowlistError ||
        err instanceof InvalidModelAliasError
      ) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      throw err;
    }
    if (!updated) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    (deps.db ?? deps.repo.getDatabase()).flushGroupCommit({ rethrow: true });

    const view = deps.repo.getApiKeyWithUsageById(id);
    return c.json({
      key: view ? attachRuntime(view, deps.runtime) : undefined,
    });
  });

  router.post('/:id/adjust-usage', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = adjustUsageSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    let result;
    try {
      const actorUserId = c.get('user')?.id ?? null;
      result = deps.repo.adjustApiKeyUsageWithRecord(id, {
        ...parsed.data,
        actorUserId,
      });
    } catch (err) {
      if (err instanceof InvalidUsageAdjustmentError) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      throw err;
    }
    if (!result) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    (deps.db ?? deps.repo.getDatabase()).flushGroupCommit({ rethrow: true });

    const view = deps.repo.getApiKeyWithUsageById(id);
    return c.json({
      key: view ? attachRuntime(view, deps.runtime) : undefined,
      adjustment: result.adjustment,
    });
  });

  router.get('/:id/adjustments', (c) => {
    const id = c.req.param('id');
    if (!deps.repo.getApiKeyById(id)) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    const rawLimit = c.req.query('limit')?.trim();
    const parsedLimit = rawLimit ? Number(rawLimit) : Number.NaN;
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
    const adjustments = deps.repo.listQuotaAdjustments({
      targetType: 'api_key',
      targetId: id,
      limit,
    });
    return c.json({ adjustments });
  });

  router.delete('/:id', (c) => {
    const id = c.req.param('id');
    const deleted = deps.repo.deleteApiKey(id);
    if (!deleted) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    deps.runtime?.removeApiKey(id);
    (deps.db ?? deps.repo.getDatabase()).flushGroupCommit({ rethrow: true });
    return c.json({ ok: true });
  });

  router.post('/:id/rotate', (c) => {
    const id = c.req.param('id');
    if (isScopedNonSuperAdminKey(c)) {
      deps.db?.recordSecurityAudit({
        actorUserId: c.get('adminKeyId') ?? null,
        action: 'admin_key_denied',
        targetType: 'api_key',
        targetId: id,
        details: {
          keyId: c.get('adminKeyId') ?? null,
          reason: 'admin_key_rotate_requires_super',
        },
      });
      return c.json(
        {
          error: 'admin_key_scope_insufficient',
          message: '轮换子 Key 密钥需要 super 权限的 Admin Key 或运营会话',
        },
        403,
      );
    }
    const existingKey = deps.repo.getApiKeyById(id);
    if (!existingKey) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    if (existingKey.orgId && !c.get('user')) {
      const adminKeyId = c.get('adminKeyId');
      let isOrgOwner = false;
      if (adminKeyId && deps.db) {
        const akRow = deps.db.raw
          .prepare(
            'SELECT created_by_user_id FROM admin_api_keys WHERE id = ? LIMIT 1',
          )
          .get(adminKeyId) as { created_by_user_id?: string | null } | undefined;
        const creatorId = akRow?.created_by_user_id
          ? String(akRow.created_by_user_id).trim()
          : '';
        if (creatorId) {
          const ownerRow = deps.db.raw
            .prepare(
              `SELECT 1 FROM org_memberships m
               INNER JOIN users u
                 ON u.id = m.user_id
                AND u.status = 'active'
                AND u.must_change_password = 0
               WHERE m.org_id = ? AND m.user_id = ? AND m.role = 'owner' AND m.status = 'active'
               LIMIT 1`,
            )
            .get(existingKey.orgId, creatorId);
          isOrgOwner = Boolean(ownerRow);
        }
      }
      if (!isOrgOwner) {
        deps.db?.recordSecurityAudit({
          actorUserId: adminKeyId ?? null,
          action: 'admin_key_denied',
          targetType: 'api_key',
          targetId: id,
          details: {
            keyId: adminKeyId ?? null,
            orgId: existingKey.orgId,
            reason: 'admin_key_not_org_owner_rotate_forbidden',
          },
        });
        return c.json(
          {
            error: 'forbidden',
            message: '非该团队管理员（Owner）的 Admin Key 禁止轮换团队子 Key',
          },
          403,
        );
      }
    }
    const rotated = deps.repo.rotateApiKeySecret(id);
    if (!rotated) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }

    deps.db?.recordSecurityAudit({
      actorUserId: c.get('user')?.id ?? null,
      action: 'api_key_rotated',
      targetType: 'api_key',
      targetId: rotated.record.id,
      details: {
        keyName: rotated.record.name,
        previousKeyPrefix: rotated.previousKeyPrefix,
        newKeyPrefix: rotated.record.keyPrefix,
        selfService: false,
      },
    });

    const view = deps.repo.getApiKeyWithUsageById(rotated.record.id);
    (deps.db ?? deps.repo.getDatabase()).flushGroupCommit({ rethrow: true });
    return c.json({
      key: view ? attachRuntime(view, deps.runtime) : undefined,
      plaintextKey: rotated.plaintextKey,
    });
  });

  router.post('/:id/test', async (c) => {
    const id = c.req.param('id');
    const targetKey = deps.repo.getApiKeyById(id);
    if (!targetKey) {
      return c.json({ error: 'not_found', message: '子 Key 不存在' }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = keyTestBodySchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }
    if (!deps.db || !deps.runtime) {
      return c.json({ error: 'service_unavailable', message: '运行态未就绪' }, 503);
    }
    const actorKey =
      c.get('user')?.id ?? c.get('adminKeyId') ?? 'operator_loopback';
    return executeKeyConnectivityTest(c, {
      deps: {
        config: deps.config,
        db: deps.db,
        repo: deps.repo,
        runtime: deps.runtime,
        merchantPortal: deps.merchantPortal,
        usagePoller: deps.usagePoller,
        notifier: deps.notifier,
        mysteryShopper: deps.mysteryShopper,
      },
      apiKey: targetKey,
      actorKey,
      mode: parsed.data.mode,
      requestedModel: parsed.data.model,
      isOperator: true,
    });
  });

  return router;
}
