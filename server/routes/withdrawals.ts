import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import {
  WithdrawalError,
  WithdrawalService,
  evaluatePaymentFeeRisk,
} from '../core/payments/withdrawal-service.js';
import type { IdentityRepository } from '../db/identity-repo.js';
import type { FlashRepository } from '../db/repositories.js';
import type { FlashDatabase } from '../db/sqlite.js';
import {
  VALID_WITHDRAWAL_STATUSES,
  type WithdrawalStatus,
} from '../db/withdrawal-repo.js';
import { requireAuth, requireOperator } from './auth.js';

export interface WithdrawalsRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  masterSecret: string;
  operatorGuard?: MiddlewareHandler;
}

const createWithdrawalSchema = z.object({
  amountCny: z.number().positive('提现金额必须大于 0').max(1_000_000),
  payoutMethod: z.enum(['alipay', 'wechat', 'bank', 'usdt', 'stripe']),
  payoutAccount: z.string().trim().min(1, '请填写收款账号').max(200),
  kycNote: z.string().trim().max(120).optional().default(''),
});

const approveSchema = z.object({
  note: z.string().trim().max(300).optional().default(''),
});

const markPaidSchema = z.object({
  externalPayoutRef: z.string().trim().min(1, '请填写打款流水号或凭证号').max(128),
  note: z.string().trim().max(300).optional().default(''),
});

const rejectSchema = z.object({
  reason: z.string().trim().min(1, '请填写驳回原因').max(300),
});

function handleWithdrawalError(c: Context, err: unknown): Response {
  if (err instanceof WithdrawalError) {
    return c.json(
      { error: err.code, message: err.message },
      err.statusCode as 400 | 403 | 404 | 409,
    );
  }
  throw err;
}

export function createWithdrawalsRoutes(deps: WithdrawalsRouteDeps): Hono {
  const router = new Hono();
  const opGuard = deps.operatorGuard ?? requireOperator();
  const service = new WithdrawalService({
    db: deps.db,
    repo: deps.repo,
    masterSecret: deps.masterSecret,
    identityRepo: deps.identity,
  });

  const resolveOwnedMerchantId = (userId: string): string | null => {
    const merchants = deps.identity.listMerchantsByOwner(userId);
    const active = merchants.find((m) => m.status === 'active') ?? merchants[0];
    return active?.id ?? null;
  };

  // --- Merchant self-service endpoints ---
  router.get('/merchant/summary', requireAuth(), (c) => {
    const user = c.get('user')!;
    const merchantId = resolveOwnedMerchantId(user.id);
    if (!merchantId) {
      return c.json({ error: 'not_found', message: '尚未开通商家身份' }, 404);
    }
    try {
      return c.json({ summary: service.getMerchantSummary(merchantId) });
    } catch (err) {
      return handleWithdrawalError(c, err);
    }
  });

  router.get('/merchant', requireAuth(), (c) => {
    const user = c.get('user')!;
    const merchantId = resolveOwnedMerchantId(user.id);
    if (!merchantId) {
      return c.json({ error: 'not_found', message: '尚未开通商家身份' }, 404);
    }
    const rawStatus = c.req.query('status')?.trim();
    const status =
      rawStatus && VALID_WITHDRAWAL_STATUSES.has(rawStatus as WithdrawalStatus)
        ? (rawStatus as WithdrawalStatus)
        : undefined;
    const limit = Number(c.req.query('limit') ?? 20);
    const offset = Number(c.req.query('offset') ?? 0);
    return c.json(
      service.withdrawalRepo.listByMerchant(merchantId, {
        status,
        limit: Number.isFinite(limit) ? limit : 20,
        offset: Number.isFinite(offset) ? offset : 0,
      }),
    );
  });

  router.post('/merchant', requireAuth(), async (c) => {
    const user = c.get('user')!;
    const merchantId = resolveOwnedMerchantId(user.id);
    if (!merchantId) {
      return c.json({ error: 'not_found', message: '尚未开通商家身份' }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = createWithdrawalSchema.safeParse(body);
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
      const created = service.createRequest({
        merchantId,
        userId: user.id,
        amountCny: parsed.data.amountCny,
        payoutMethod: parsed.data.payoutMethod,
        payoutAccount: parsed.data.payoutAccount,
        kycNote: parsed.data.kycNote,
      });
      const { payoutAccountEnc: _enc, ...safe } = created;
      return c.json({ withdrawal: safe }, 201);
    } catch (err) {
      return handleWithdrawalError(c, err);
    }
  });

  router.post('/merchant/:id/cancel', requireAuth(), (c) => {
    const user = c.get('user')!;
    const merchantId = resolveOwnedMerchantId(user.id);
    if (!merchantId) {
      return c.json({ error: 'not_found', message: '尚未开通商家身份' }, 404);
    }
    try {
      const updated = service.cancelRequest({
        id: c.req.param('id'),
        merchantId,
        userId: user.id,
      });
      const { payoutAccountEnc: _enc, ...safe } = updated;
      return c.json({ withdrawal: safe });
    } catch (err) {
      return handleWithdrawalError(c, err);
    }
  });

  // --- Operator admin endpoints ---
  router.use('/admin/*', opGuard);
  router.use('/admin', opGuard);

  router.get('/admin/risk-check', (c) => {
    return c.json({ risk: evaluatePaymentFeeRisk(deps.db) });
  });

  router.get('/admin', (c) => {
    const rawStatus = c.req.query('status')?.trim();
    const status =
      rawStatus && VALID_WITHDRAWAL_STATUSES.has(rawStatus as WithdrawalStatus)
        ? (rawStatus as WithdrawalStatus)
        : undefined;
    const merchantId = c.req.query('merchantId')?.trim() || undefined;
    const limit = Number(c.req.query('limit') ?? 30);
    const offset = Number(c.req.query('offset') ?? 0);
    return c.json(
      service.withdrawalRepo.listAdmin({
        status,
        merchantId,
        limit: Number.isFinite(limit) ? limit : 30,
        offset: Number.isFinite(offset) ? offset : 0,
      }),
    );
  });

  router.post('/admin/:id/reveal-account', (c) => {
    try {
      const revealed = service.revealPayoutAccountForOperator(
        c.req.param('id'),
        c.get('user')?.id ?? null,
      );
      return c.json(revealed);
    } catch (err) {
      return handleWithdrawalError(c, err);
    }
  });

  router.post('/admin/:id/approve', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = approveSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', message: '参数无效' }, 400);
    }
    try {
      const updated = service.approveRequest({
        id: c.req.param('id'),
        actorUserId: c.get('user')?.id ?? null,
        note: parsed.data.note,
      });
      const { payoutAccountEnc: _enc, ...safe } = updated;
      return c.json({ withdrawal: safe });
    } catch (err) {
      return handleWithdrawalError(c, err);
    }
  });

  router.post('/admin/:id/mark-paid', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = markPaidSchema.safeParse(body);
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
      const updated = await service.markPaid({
        id: c.req.param('id'),
        actorUserId: c.get('user')?.id ?? null,
        externalPayoutRef: parsed.data.externalPayoutRef,
        note: parsed.data.note,
      });
      const { payoutAccountEnc: _enc, ...safe } = updated;
      return c.json({ withdrawal: safe });
    } catch (err) {
      return handleWithdrawalError(c, err);
    }
  });

  router.post('/admin/:id/reject', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = rejectSchema.safeParse(body);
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
      const updated = service.rejectRequest({
        id: c.req.param('id'),
        actorUserId: c.get('user')?.id ?? null,
        reason: parsed.data.reason,
      });
      const { payoutAccountEnc: _enc, ...safe } = updated;
      return c.json({ withdrawal: safe });
    } catch (err) {
      return handleWithdrawalError(c, err);
    }
  });

  return router;
}
