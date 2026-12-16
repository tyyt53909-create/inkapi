import { Hono } from 'hono';
import { z } from 'zod';
import {
  notifyMerchantDepositShortfall,
  notifyMerchantSuspendedCascade,
} from '../core/marketplace-alerts.js';
import type { AlertNotifier } from '../core/notifier.js';
import type { RuntimeState } from '../core/runtime-state.js';
import {
  SettlementError,
  SettlementService,
} from '../core/settlement-worker.js';
import {
  IdentityConflictError,
  IdentityRepository,
  IdentityValidationError,
  ProtectedResourceError,
  type MerchantRecord,
  type MerchantStatus,
} from '../db/identity-repo.js';
import { MerchantPortalRepository } from '../db/merchant-portal-repo.js';
import type { FlashRepository } from '../db/repositories.js';
import { PLATFORM_MERCHANT_ID, type FlashDatabase } from '../db/sqlite.js';

export interface MerchantsRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  merchantPortal?: MerchantPortalRepository;
  runtime?: RuntimeState;
  notifier?: AlertNotifier;
}

export interface MerchantApiView {
  id: string;
  ownerUserId: string;
  ownerUsername: string;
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
}

const createMerchantSchema = z.object({
  ownerUserId: z.string().trim().min(1, '请选择商家所属账号').max(80),
  name: z.string().trim().min(1, '请输入商家名称').max(80),
  commissionRate: z
    .number()
    .min(0, '抽成比例不能小于 0')
    .max(1, '抽成比例不能大于 1')
    .nullable()
    .optional(),
  requiredDepositCny: z.number().min(0).max(100_000).optional(),
  settlementDelayDays: z.number().int().min(0).max(90).optional(),
  notes: z.string().max(500).optional(),
});

const updateMerchantSchema = z.object({
  ownerUserId: z.string().trim().min(1, '所属账号不能为空').max(80).optional(),
  name: z.string().trim().min(1, '商家名称不能为空').max(80).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  commissionRate: z
    .number()
    .min(0, '抽成比例不能小于 0')
    .max(1, '抽成比例不能大于 1')
    .nullable()
    .optional(),
  requiredDepositCny: z.number().min(0).max(100_000).optional(),
  settlementDelayDays: z.number().int().min(0).max(90).optional(),
  settlementFrozen: z.boolean().optional(),
  notes: z.string().max(500).optional(),
});

const depositOpSchema = z.object({
  amountCny: z.number().positive('金额必须大于 0').max(1_000_000),
  note: z.string().max(300).optional(),
});

export function toMerchantApiView(
  merchant: MerchantRecord,
  usernameById: ReadonlyMap<string, string>,
): MerchantApiView {
  return {
    id: merchant.id,
    ownerUserId: merchant.ownerUserId,
    ownerUsername: usernameById.get(merchant.ownerUserId) ?? '',
    name: merchant.name,
    status: merchant.status,
    commissionRate: merchant.commissionRate,
    earnedTotalCny: merchant.earnedTotalCny,
    reputationScore: merchant.reputationScore,
    depositBalanceCny: merchant.depositBalanceCny,
    requiredDepositCny: merchant.requiredDepositCny,
    pendingEarningCny: merchant.pendingEarningCny,
    settlementDelayDays: merchant.settlementDelayDays,
    settlementFrozen: merchant.settlementFrozen,
    notes: merchant.notes,
    createdAt: merchant.createdAt,
  };
}

function buildUsernameMap(identity: IdentityRepository): Map<string, string> {
  const map = new Map<string, string>();
  for (const user of identity.listUsers()) {
    map.set(user.id, user.username);
  }
  return map;
}

export function createMerchantsRoutes(deps: MerchantsRouteDeps): Hono {
  const router = new Hono();
  const settlement = new SettlementService(
    deps.db,
    deps.repo,
    deps.identity,
    deps.runtime,
  );
  const portalRepo =
    deps.merchantPortal ?? new MerchantPortalRepository(deps.db, deps.identity);

  router.get('/leaderboard', (c) => {
    if (!deps.db.getSystemSettings().featureFlags.publicMarket) {
      return c.json(
        {
          error: 'feature_disabled',
          message: '公开算力市场排行榜当前未开放',
        },
        404,
      );
    }
    const rawDays = Number(c.req.query('days') ?? 7);
    const days: 7 | 30 = rawDays === 30 ? 30 : 7;
    const items = portalRepo.getMerchantsLeaderboard(days);
    return c.json({ items, days });
  });

  router.get('/', (c) => {
    const ownerUserId = c.req.query('ownerUserId')?.trim() || undefined;
    const rawStatus = c.req.query('status')?.trim();
    if (rawStatus && rawStatus !== 'active' && rawStatus !== 'suspended') {
      return c.json(
        { error: 'invalid_request', message: '无效的商家状态筛选条件' },
        400,
      );
    }
    const status = rawStatus as MerchantStatus | undefined;

    const merchants = deps.identity.listMerchants({ ownerUserId, status });
    const usernameById = buildUsernameMap(deps.identity);
    return c.json({
      merchants: merchants.map((m) => toMerchantApiView(m, usernameById)),
    });
  });

  router.post('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = createMerchantSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const owner = deps.identity.getUserById(parsed.data.ownerUserId);
    if (!owner) {
      return c.json(
        { error: 'invalid_request', message: '指定的所属账号不存在' },
        400,
      );
    }

    try {
      const created = deps.identity.createMerchant({
        ownerUserId: parsed.data.ownerUserId,
        name: parsed.data.name,
        commissionRate: parsed.data.commissionRate,
        requiredDepositCny: parsed.data.requiredDepositCny,
        settlementDelayDays: parsed.data.settlementDelayDays,
        notes: parsed.data.notes,
      });
      // createMerchant ensures the owner has a wallet directly via SQLite; invalidate shared repo caches
      deps.repo.invalidateCaches();
      const usernameById = new Map([[owner.id, owner.username]]);
      return c.json(
        { merchant: toMerchantApiView(created, usernameById) },
        201,
      );
    } catch (err) {
      if (err instanceof IdentityConflictError) {
        return c.json(
          { error: 'conflict', message: '商家名称已存在' },
          409,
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

  router.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const existing = deps.identity.getMerchantById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '商家不存在' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = updateMerchantSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    if (id === PLATFORM_MERCHANT_ID && parsed.data.status === 'suspended') {
      return c.json(
        { error: 'protected_resource', message: '平台自营商家不可停用' },
        400,
      );
    }

    if (parsed.data.ownerUserId !== undefined) {
      const newOwner = deps.identity.getUserById(parsed.data.ownerUserId);
      if (!newOwner) {
        return c.json(
          { error: 'invalid_request', message: '指定的所属账号不存在' },
          400,
        );
      }
      if (parsed.data.ownerUserId !== existing.ownerUserId) {
        const blocker = checkMerchantFinancialClean(deps.db, existing);
        if (blocker) {
          return c.json(
            {
              error: 'merchant_has_active_funds',
              message: `无法变更商家所属账号：${blocker}`,
            },
            400,
          );
        }
      }
    }

    try {
      const updated = deps.identity.updateMerchant(id, parsed.data);
      if (!updated) {
        return c.json({ error: 'not_found', message: '商家不存在' }, 404);
      }
      if (
        parsed.data.ownerUserId !== undefined &&
        parsed.data.ownerUserId !== existing.ownerUserId
      ) {
        // Owner change may have created a wallet via ensureUserWallet
        deps.repo.invalidateCaches();
      }
      if (existing.status !== updated.status) {
        deps.db.recordSecurityAudit({
          actorUserId: c.get('user')?.id ?? null,
          action:
            updated.status === 'suspended'
              ? 'merchant_suspended'
              : 'merchant_reactivated',
          targetType: 'merchant',
          targetId: updated.id,
          details: {
            merchantName: updated.name,
            previousStatus: existing.status,
            status: updated.status,
          },
        });
      }
      if (existing.status !== 'suspended' && updated.status === 'suspended') {
        const allChannels = deps.repo.listChannels();
        const ownedIds = new Set(
          allChannels
            .filter((ch) => ch.ownerMerchantId === updated.id)
            .map((ch) => ch.id),
        );
        const affectedResaleCount = allChannels.filter(
          (ch) => ch.upstreamChannelId && ownedIds.has(ch.upstreamChannelId),
        ).length;
        notifyMerchantSuspendedCascade(deps.notifier, {
          merchantId: updated.id,
          merchantName: updated.name,
          disabledChannelCount: ownedIds.size,
          affectedResaleCount,
          reason: '运营方后台停用商家',
        });
      }
      const owner = deps.identity.getUserById(updated.ownerUserId);
      const usernameById = new Map<string, string>(
        owner ? [[owner.id, owner.username]] : [],
      );
      return c.json({ merchant: toMerchantApiView(updated, usernameById) });
    } catch (err) {
      if (err instanceof ProtectedResourceError) {
        return c.json(
          { error: 'protected_resource', message: err.message },
          400,
        );
      }
      if (err instanceof IdentityConflictError) {
        return c.json(
          { error: 'conflict', message: '商家名称已存在' },
          409,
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

  router.post('/settle-due', (c) => {
    const result = settlement.settleDueHolds();
    return c.json({ ok: true, ...result });
  });

  router.get('/:id/settlement-summary', (c) => {
    const id = c.req.param('id');
    const summary = settlement.getMerchantSettlementSummary(id);
    if (!summary) {
      return c.json({ error: 'not_found', message: '商家不存在' }, 404);
    }
    return c.json({ summary });
  });

  router.post('/:id/deposit/lock', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = depositOpSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }
    try {
      const result = settlement.lockMerchantDeposit({
        merchantId: id,
        amountCny: parsed.data.amountCny,
        note: parsed.data.note,
      });
      return c.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof SettlementError) {
        return c.json(
          { error: err.code, message: err.message },
          err.statusCode as 400 | 404,
        );
      }
      throw err;
    }
  });

  router.post('/:id/deposit/unlock', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = depositOpSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }
    try {
      const result = settlement.unlockMerchantDeposit({
        merchantId: id,
        amountCny: parsed.data.amountCny,
        note: parsed.data.note,
      });
      const mch = deps.identity.getMerchantById(id);
      if (
        mch &&
        mch.requiredDepositCny > 0 &&
        result.depositBalanceCny < mch.requiredDepositCny
      ) {
        notifyMerchantDepositShortfall(deps.notifier, {
          merchantId: id,
          merchantName: mch.name,
          depositBalanceCny: result.depositBalanceCny,
          requiredDepositCny: mch.requiredDepositCny,
          reason: '保证金解锁后低于门槛',
        });
      }
      return c.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof SettlementError) {
        return c.json(
          { error: err.code, message: err.message },
          err.statusCode as 400 | 404,
        );
      }
      throw err;
    }
  });

  router.delete('/:id', (c) => {
    const id = c.req.param('id');
    if (id === PLATFORM_MERCHANT_ID) {
      return c.json(
        { error: 'protected_resource', message: '平台自营商家不可删除' },
        400,
      );
    }
    const existing = deps.identity.getMerchantById(id);
    if (!existing) {
      return c.json({ error: 'not_found', message: '商家不存在' }, 404);
    }
    const hasChannels = Boolean(
      deps.db.raw
        .prepare('SELECT 1 FROM channels WHERE owner_merchant_id = ? LIMIT 1')
        .get(id),
    );
    if (hasChannels) {
      return c.json(
        {
          error: 'merchant_in_use',
          message: '该商家名下仍有关联渠道，请先迁移或删除渠道',
        },
        400,
      );
    }

    const blocker = checkMerchantFinancialClean(deps.db, existing);
    if (blocker) {
      return c.json(
        {
          error: 'merchant_has_active_funds',
          message: `无法删除该商家：${blocker}`,
        },
        400,
      );
    }

    try {
      const deleted = deps.identity.deleteMerchant(id);
      if (!deleted) {
        return c.json({ error: 'not_found', message: '商家不存在' }, 404);
      }
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof ProtectedResourceError) {
        return c.json(
          { error: 'protected_resource', message: err.message },
          400,
        );
      }
      throw err;
    }
  });

  return router;
}

function checkMerchantFinancialClean(
  db: FlashDatabase,
  merchant: MerchantRecord,
): string | null {
  if (merchant.depositBalanceCny > 0) {
    return '名下仍有未退回的质押押金，请先全额退保';
  }
  if (merchant.pendingEarningCny > 0) {
    return '名下仍有待结算收益余额';
  }
  const activeHold = db.raw
    .prepare(
      `SELECT 1 FROM settlement_holds
       WHERE merchant_id = ? AND status IN ('pending', 'frozen')
       LIMIT 1`,
    )
    .get(merchant.id);
  if (activeHold) {
    return '名下仍有未到期或冻结中的待结算订单';
  }
  const openComplaint = db.raw
    .prepare(
      `SELECT 1 FROM complaints
       WHERE merchant_id = ? AND status = 'open'
       LIMIT 1`,
    )
    .get(merchant.id);
  if (openComplaint) {
    return '名下仍有待仲裁的客诉工单';
  }
  return null;
}
