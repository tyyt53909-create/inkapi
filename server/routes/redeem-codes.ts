import { Hono } from 'hono';
import { z } from 'zod';
import {
  RedeemConflictError,
  RedeemRepository,
  RedeemValidationError,
  VALID_REDEEM_CODE_KINDS,
  type RedeemCodeKind,
} from '../db/redeem-repo.js';
import type { FlashDatabase } from '../db/sqlite.js';
import { requireOperator } from './auth.js';

export interface RedeemCodesRouteDeps {
  db: FlashDatabase;
  redeem?: RedeemRepository;
}

const createCodesSchema = z.object({
  kind: z.enum(['credits', 'invite']).optional().default('credits'),
  fundingBucket: z.enum(['promo', 'paid']).optional().default('promo'),
  code: z.string().trim().max(64).optional(),
  count: z.number().int().min(1).max(50).optional(),
  prefix: z.string().trim().max(8).optional(),
  creditCny: z.number().min(0).max(1_000_000),
  maxUses: z.number().int().min(1).max(10_000).optional().default(1),
  expiresAt: z.number().int().positive().nullable().optional(),
  enabled: z.boolean().optional().default(true),
  note: z.string().trim().max(200).optional().default(''),
});

const updateCodeSchema = z.object({
  enabled: z.boolean().optional(),
  maxUses: z.number().int().min(1).max(10_000).optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  note: z.string().trim().max(200).optional(),
});

export function createRedeemCodesRoutes(deps: RedeemCodesRouteDeps): Hono {
  const router = new Hono();
  const redeem = deps.redeem ?? new RedeemRepository(deps.db);

  router.use('*', requireOperator());

  router.get('/', (c) => {
    const rawKind = c.req.query('kind')?.trim();
    if (rawKind && !VALID_REDEEM_CODE_KINDS.has(rawKind as RedeemCodeKind)) {
      return c.json(
        { error: 'invalid_request', message: '无效的卡密类型筛选参数' },
        400,
      );
    }
    const rawEnabled = c.req.query('enabled')?.trim();
    const enabled =
      rawEnabled === '1' || rawEnabled === 'true'
        ? true
        : rawEnabled === '0' || rawEnabled === 'false'
          ? false
          : undefined;

    const rawLimit = Number(c.req.query('limit') ?? 50);
    const rawOffset = Number(c.req.query('offset') ?? 0);

    const result = redeem.listCodes({
      kind: rawKind as RedeemCodeKind | undefined,
      enabled,
      q: c.req.query('q')?.trim() || undefined,
      limit: Number.isFinite(rawLimit) ? rawLimit : 50,
      offset: Number.isFinite(rawOffset) ? rawOffset : 0,
    });
    return c.json(result);
  });

  router.post('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = createCodesSchema.safeParse(body);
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
      const actorUserId = c.get('user')?.id ?? null;
      const codes = redeem.createCodes({
        ...parsed.data,
        createdByUserId: actorUserId,
      });
      deps.db.recordSecurityAudit({
        actorUserId,
        action: 'redeem_codes_issued',
        targetType: 'redeem_codes',
        targetId: codes[0]?.id ?? 'batch',
        details: {
          count: codes.length,
          kind: parsed.data.kind,
          creditCny: parsed.data.creditCny,
          maxUses: parsed.data.maxUses,
          hashed: true,
        },
      });
      deps.db.flushGroupCommit({ rethrow: true });
      return c.json({ codes, oneTimePlaintext: true }, 201);
    } catch (err) {
      if (err instanceof RedeemConflictError) {
        return c.json({ error: 'conflict', message: err.message }, 409);
      }
      if (err instanceof RedeemValidationError) {
        return c.json({ error: 'invalid_request', message: err.message }, 400);
      }
      throw err;
    }
  });

  router.get('/:id/usages', (c) => {
    const id = c.req.param('id');
    if (!redeem.getById(id)) {
      return c.json({ error: 'not_found', message: '卡密不存在' }, 404);
    }
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const usages = redeem.listCodeUsages(
      id,
      Number.isFinite(rawLimit) ? rawLimit : 50,
    );
    return c.json({ usages });
  });

  router.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = updateCodeSchema.safeParse(body);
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
      const updated = redeem.updateCode(id, parsed.data);
      if (!updated) {
        return c.json({ error: 'not_found', message: '卡密不存在' }, 404);
      }
      deps.db.flushGroupCommit({ rethrow: true });
      return c.json({ code: updated });
    } catch (err) {
      if (err instanceof RedeemValidationError) {
        return c.json({ error: 'invalid_request', message: err.message }, 400);
      }
      throw err;
    }
  });

  router.delete('/:id', (c) => {
    const id = c.req.param('id');
    const deleted = redeem.deleteCode(id);
    if (!deleted) {
      return c.json({ error: 'not_found', message: '卡密不存在' }, 404);
    }
    deps.db.flushGroupCommit({ rethrow: true });
    return c.json({ ok: true });
  });

  return router;
}
