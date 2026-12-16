import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { toMicroCnyInt } from '../db/repositories.js';
import {
  ScopedPromoRepository,
  type ScopedPromoStatus,
} from '../db/scoped-promo-repo.js';
import type { IdentityRepository } from '../db/identity-repo.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { requireAuth, requireOperator } from './auth.js';

export interface ScopedPromosRouteDeps {
  db: FlashDatabase;
  identity: IdentityRepository;
  operatorGuard?: MiddlewareHandler;
}

const createGrantSchema = z.object({
  userId: z.string().trim().min(1, '请指定目标用户'),
  label: z.string().trim().min(1, '请填写体验金名称').max(120),
  sourceKind: z
    .enum(['plan_bonus', 'promo_campaign', 'clearance_airdrop'])
    .optional()
    .default('promo_campaign'),
  amountCny: z.number().positive('金额必须大于 0').max(100_000),
  allowedModels: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  allowedChannelGroups: z
    .array(z.string().trim().min(1).max(60))
    .max(20)
    .optional(),
  bypassPlanGate: z.boolean().optional().default(false),
  validDays: z.number().int().min(1).max(365).nullable().optional(),
});

const airdropSchema = z.object({
  planCodes: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  label: z.string().trim().min(1, '请填写清仓/促销活动名称').max(120),
  amountCny: z.number().positive('金额必须大于 0').max(10_000),
  allowedModels: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  allowedChannelGroups: z
    .array(z.string().trim().min(1).max(60))
    .max(20)
    .optional(),
  bypassPlanGate: z.boolean().optional().default(true),
  validDays: z.number().int().min(1).max(90).default(7),
});

export function createScopedPromosRoutes(deps: ScopedPromosRouteDeps): Hono {
  const router = new Hono();
  const opGuard = deps.operatorGuard ?? requireOperator();
  const repo = new ScopedPromoRepository(deps.db);

  // Authenticated buyer views their own scoped promo grants
  router.get('/me', requireAuth(), (c) => {
    const user = c.get('user')!;
    const fresh = deps.identity.getUserById(user.id);
    const items = repo.listForUser(
      user.id,
      fresh?.walletMemberId ?? user.walletMemberId,
    );
    return c.json({ items });
  });

  // Operator admin endpoints
  router.use('/admin/*', opGuard);
  router.use('/admin', opGuard);

  router.get('/admin', (c) => {
    const userId = c.req.query('userId')?.trim() || undefined;
    const rawStatus = c.req.query('status')?.trim();
    const status =
      rawStatus === 'active' ||
      rawStatus === 'exhausted' ||
      rawStatus === 'expired' ||
      rawStatus === 'revoked'
        ? (rawStatus as ScopedPromoStatus)
        : undefined;
    const limit = Number(c.req.query('limit') ?? 30);
    const offset = Number(c.req.query('offset') ?? 0);
    return c.json(
      repo.listAdmin({
        userId,
        status,
        limit: Number.isFinite(limit) ? limit : 30,
        offset: Number.isFinite(offset) ? offset : 0,
      }),
    );
  });

  router.post('/admin/grant', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = createGrantSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }
    const targetUser = deps.identity.getUserById(parsed.data.userId);
    if (!targetUser || !targetUser.walletMemberId) {
      return c.json(
        { error: 'not_found', message: '目标用户不存在或未绑定钱包' },
        404,
      );
    }
    const now = Date.now();
    const expiresAt =
      parsed.data.validDays != null
        ? now + parsed.data.validDays * 24 * 60 * 60 * 1000
        : null;
    const grant = repo.createGrant({
      userId: targetUser.id,
      walletMemberId: targetUser.walletMemberId,
      label: parsed.data.label,
      sourceKind: parsed.data.sourceKind,
      totalMicroCny: toMicroCnyInt(parsed.data.amountCny),
      allowedModels: parsed.data.allowedModels,
      allowedChannelGroups: parsed.data.allowedChannelGroups,
      bypassPlanGate: parsed.data.bypassPlanGate,
      expiresAt,
      createdByUserId: c.get('user')?.id ?? null,
      now,
    });
    return c.json({ grant }, 201);
  });

  router.post('/admin/airdrop', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = airdropSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }
    const now = Date.now();
    const expiresAt = now + parsed.data.validDays * 24 * 60 * 60 * 1000;
    const result = repo.airdropToActiveSubscribers({
      planCodes: parsed.data.planCodes,
      label: parsed.data.label,
      totalMicroCny: toMicroCnyInt(parsed.data.amountCny),
      allowedModels: parsed.data.allowedModels,
      allowedChannelGroups: parsed.data.allowedChannelGroups,
      bypassPlanGate: parsed.data.bypassPlanGate,
      expiresAt,
      createdByUserId: c.get('user')?.id ?? null,
      now,
    });
    return c.json(result, 201);
  });

  router.post('/admin/:id/revoke', (c) => {
    const ok = repo.revokeGrant(c.req.param('id'));
    if (!ok) {
      return c.json(
        { error: 'not_found', message: '体验金不存在或已非生效状态' },
        404,
      );
    }
    return c.json({ ok: true });
  });

  return router;
}
