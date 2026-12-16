import { Hono } from 'hono';
import { z } from 'zod';
import type { RuntimeState } from '../core/runtime-state.js';
import { parseCacheDays } from '../core/cache-stats.js';
import {
  InvalidUsageAdjustmentError,
  type FlashRepository,
} from '../db/repositories.js';

export interface MembersRouteDeps {
  repo: FlashRepository;
  runtime?: RuntimeState;
}

const sourceTypeEnum = z.enum([
  'official_payg',
  'subscription_relay',
  'self_hosted',
]);

const createMemberSchema = z.object({
  name: z.string().trim().min(1, '请输入成员或团队名称').max(80),
  enabled: z.boolean().optional().default(true),
  dailyCostLimitCny: z
    .number()
    .positive('每日费用上限需大于 0')
    .max(1_000_000)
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
  enforceDailyCostLimit: z.boolean().optional().default(false),
  enforceTotalCostLimit: z.boolean().optional().default(true),
  enforceMonthlyCostLimit: z.boolean().optional().default(false),
  rpmLimit: z.number().int().min(1).max(100_000).nullable().optional(),
  tpmLimit: z.number().int().min(100).max(100_000_000).nullable().optional(),
  allowedGroups: z
    .array(z.string().trim().min(1).max(60))
    .max(30)
    .optional()
    .default([]),
  allowedModels: z
    .array(z.string().trim().min(1).max(120))
    .max(30)
    .optional()
    .default([]),
  allowedSourceTypes: z.array(sourceTypeEnum).max(3).optional().default([]),
  notes: z.string().max(300).optional().default(''),
});

const updateMemberSchema = createMemberSchema.partial();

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

function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /UNIQUE constraint failed/i.test(err.message);
}

export function createMembersRoutes(deps: MembersRouteDeps): Hono {
  const router = new Hono();

  router.get('/', (c) => {
    const members = deps.repo.listMembersWithUsage();
    return c.json({ members });
  });

  router.get('/:id/cache', (c) => {
    const id = c.req.param('id');
    if (!deps.repo.getMemberById(id)) {
      return c.json({ error: 'not_found', message: '成员不存在' }, 404);
    }
    const days = parseCacheDays(c.req.query('days'));
    if (!days) {
      return c.json(
        { error: 'invalid_request', message: 'days 参数仅支持 7 或 30' },
        400,
      );
    }
    return c.json(deps.repo.getMemberCacheStats(id, days));
  });

  router.post('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = createMemberSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    if (deps.repo.getMemberByName(parsed.data.name)) {
      return c.json(
        { error: 'conflict', message: '成员/团队名称已存在' },
        409,
      );
    }

    try {
      const created = deps.repo.createMember(parsed.data);
      deps.repo.getDatabase().flushGroupCommit({ rethrow: true });
      const view = deps.repo.getMemberWithUsageById(created.id);
      return c.json({ member: view }, 201);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return c.json(
          { error: 'conflict', message: '成员/团队名称已存在' },
          409,
        );
      }
      throw err;
    }
  });

  router.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = updateMemberSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    if (parsed.data.name !== undefined) {
      const conflict = deps.repo.getMemberByName(parsed.data.name);
      if (conflict && conflict.id !== id) {
        return c.json(
          { error: 'conflict', message: '成员/团队名称已存在' },
          409,
        );
      }
    }

    try {
      const actorUserId = c.get('user')?.id ?? null;
      const pendingCostCny = deps.runtime?.getMemberPendingCost(id) ?? 0;
      const updated = deps.repo.updateMember(id, parsed.data, {
        pendingCostCny,
        actorUserId,
      });
      if (!updated) {
        return c.json({ error: 'not_found', message: '成员不存在' }, 404);
      }
      deps.repo.getDatabase().flushGroupCommit({ rethrow: true });
      const view = deps.repo.getMemberWithUsageById(id);
      return c.json({ member: view });
    } catch (err) {
      if (err instanceof InvalidUsageAdjustmentError) {
        return c.json(
          { error: 'invalid_request', message: err.message },
          400,
        );
      }
      if (isUniqueConstraintError(err)) {
        return c.json(
          { error: 'conflict', message: '成员/团队名称已存在' },
          409,
        );
      }
      throw err;
    }
  });

  router.delete('/:id', (c) => {
    const id = c.req.param('id');
    const deleted = deps.repo.deleteMember(id);
    if (!deleted) {
      return c.json({ error: 'not_found', message: '成员不存在' }, 404);
    }
    deps.runtime?.removeMember(id);
    deps.repo.getDatabase().flushGroupCommit({ rethrow: true });
    return c.json({ ok: true });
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
      const pendingCostCny = deps.runtime?.getMemberPendingCost(id) ?? 0;
      result = deps.repo.adjustMemberUsageWithRecord(
        id,
        {
          ...parsed.data,
          actorUserId,
        },
        { pendingCostCny },
      );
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
      return c.json({ error: 'not_found', message: '成员不存在' }, 404);
    }
    deps.repo.getDatabase().flushGroupCommit({ rethrow: true });
    const view = deps.repo.getMemberWithUsageById(id);
    return c.json({ member: view, adjustment: result.adjustment });
  });

  router.get('/:id/adjustments', (c) => {
    const id = c.req.param('id');
    if (!deps.repo.getMemberById(id)) {
      return c.json({ error: 'not_found', message: '成员不存在' }, 404);
    }
    const rawLimit = c.req.query('limit')?.trim();
    const parsedLimit = rawLimit ? Number(rawLimit) : Number.NaN;
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
    const adjustments = deps.repo.listQuotaAdjustments({
      targetType: 'member',
      targetId: id,
      limit,
    });
    return c.json({ adjustments });
  });

  return router;
}
