import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../../config.js';
import { roundMicroCny } from '../../core/billing-chain.js';
import { notifyMerchantDepositShortfall } from '../../core/marketplace-alerts.js';
import type { MysteryShopperEngine } from '../../core/mystery-shopper.js';
import type { AlertNotifier } from '../../core/notifier.js';
import type { ChannelRuntimeSnapshot, RuntimeState } from '../../core/runtime-state.js';
import type { SelfHostedTelemetryPoller } from '../../core/self-hosted-poller.js';
import {
  SettlementError,
  SettlementService,
} from '../../core/settlement-worker.js';
import type { UsagePoller } from '../../core/usage-poller.js';
import type { IdentityRepository, MerchantRecord } from '../../db/identity-repo.js';
import {
  MerchantPortalConflictError,
  MerchantPortalNotFoundError,
  MerchantPortalRepository,
  MerchantPortalValidationError,
  type MerchantApplicationStatus,
} from '../../db/merchant-portal-repo.js';
import {
  getWalletSpendable,
  type ChannelRecord,
  type FlashRepository,
  type PublicChannelView,
} from '../../db/repositories.js';
import {
  resolveActiveAnnouncement,
  type FlashDatabase,
} from '../../db/sqlite.js';
import type { ComplaintReasonCode, ComplaintStatus } from '../complaints.js';
import { toMerchantApiView } from '../merchants.js';

export interface MerchantPortalRouteDeps {
  config: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  merchantPortal?: MerchantPortalRepository;
  runtime: RuntimeState;
  usagePoller?: UsagePoller;
  selfHostedPoller?: SelfHostedTelemetryPoller;
  mysteryShopper?: MysteryShopperEngine;
  notifier?: AlertNotifier;
}

export interface MerchantApplicationsRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  merchantPortal?: MerchantPortalRepository;
}

export interface MerchantChannelView extends PublicChannelView {
  upstreamChannelName?: string | null;
  upstreamMerchantName?: string | null;
}

export interface MerchantComplaintView {
  id: string;
  createdAt: number;
  requestId: string;
  complainantMasked: string;
  channelId: string;
  channelName: string | null;
  reasonCode: ComplaintReasonCode;
  userEvidence: string;
  requestSnapshot: Record<string, unknown>;
  status: ComplaintStatus;
  resolvedAt: number | null;
  resolutionNote: string;
  refundCny: number;
  compensationCny: number;
}

const depositOpSchema = z.object({
  amountCny: z.number().positive('金额必须大于 0').max(1_000_000),
  note: z.string().max(300).optional(),
});

const approveApplicationSchema = z.object({
  commissionRate: z
    .number()
    .min(0, '抽成比例需在 0 ~ 1 之间')
    .max(1, '抽成比例需在 0 ~ 1 之间')
    .nullable()
    .optional(),
  requiredDepositCny: z.number().min(0).max(100_000).optional(),
  reviewNote: z.string().max(500).optional().default(''),
});

const rejectApplicationSchema = z.object({
  reviewNote: z.string().max(500).optional().default(''),
});

export function normalizeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

export function safeParseObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export interface MerchantPortalRouteHelpers {
  portalRepo: MerchantPortalRepository;
  settlement: SettlementService;
  resolveOwnedMerchant: (
    c: Context,
  ) =>
    | { ok: true; merchant: MerchantRecord }
    | { ok: false; status: 403; error: string; message: string };
  allowPrivateForMerchant: (c: Context) => boolean;
  buildSnapshot: (ch: ChannelRecord, now?: number) => ChannelRuntimeSnapshot;
  toMerchantChannelView: (
    ch: ChannelRecord,
    extras?: {
      runtime?: ChannelRuntimeSnapshot;
      window5h?: {
        requests5h: number;
        tokens5h: number;
        cacheReadTokens5h: number;
        errors5h: number;
      };
    },
  ) => MerchantChannelView;
  getOwnedChannelOr404: (
    merchant: MerchantRecord,
    channelId: string,
  ) => ChannelRecord | null;
  mapResaleErrorResponse: (
    c: Context,
    code: string,
    message: string,
  ) => Response;
}

export function createMerchantPortalHelpers(
  deps: MerchantPortalRouteDeps,
): MerchantPortalRouteHelpers {
  const portalRepo =
    deps.merchantPortal ?? new MerchantPortalRepository(deps.db, deps.identity);
  const settlement = new SettlementService(
    deps.db,
    deps.repo,
    deps.identity,
    deps.runtime,
  );

  const mapResaleErrorResponse = (
    c: Context,
    code: string,
    message: string,
  ) => {
    if (code === 'upstream_not_accessible' || code === 'upstream_not_found') {
      return c.json(
        {
          error: 'upstream_not_accessible',
          message: '指定的上游渠道不存在或无权访问',
        },
        404,
      );
    }
    if (code === 'upstream_group_not_allowed') {
      return c.json({ error: code, message }, 403);
    }
    return c.json({ error: code, message }, 400);
  };

  const resolveOwnedMerchant = (
    c: Context,
  ):
    | { ok: true; merchant: MerchantRecord }
    | { ok: false; status: 403; error: string; message: string } => {
    const sessionUser = c.get('user')!;
    const owned = deps.identity.listMerchantsByOwner(sessionUser.id);
    if (owned.length === 0) {
      return {
        ok: false,
        status: 403,
        error: 'merchant_required',
        message: '当前账号尚未开通商家权限',
      };
    }

    const queryId = c.req.query('merchantId')?.trim() || '';
    const headerId = c.req.header('x-merchant-id')?.trim() || '';
    if (queryId && headerId && queryId !== headerId) {
      return {
        ok: false,
        status: 403,
        error: 'forbidden',
        message: '无权访问其他商家工作台',
      };
    }
    const requestedId = queryId || headerId;
    if (requestedId) {
      const matched = owned.find((m) => m.id === requestedId);
      if (!matched) {
        return {
          ok: false,
          status: 403,
          error: 'forbidden',
          message: '无权访问其他商家工作台',
        };
      }
      return { ok: true, merchant: matched };
    }

    return { ok: true, merchant: owned[0]! };
  };

  const allowPrivateForMerchant = (_c: Context): boolean => false;

  const buildSnapshot = (ch: ChannelRecord, now = Date.now()) => {
    const settings = deps.db.getSystemSettings();
    return deps.runtime.getChannelSnapshot(
      ch.id,
      now,
      ch.quotaGuardPercent,
      settings.adaptiveRouting,
      ch.lowBalanceGuardCny,
      settings.relayQuota.usdToCnyRate,
      ch,
    );
  };

  const toMerchantChannelView = (
    ch: ChannelRecord,
    extras?: {
      runtime?: ChannelRuntimeSnapshot;
      window5h?: {
        requests5h: number;
        tokens5h: number;
        cacheReadTokens5h: number;
        errors5h: number;
      };
    },
  ): MerchantChannelView => {
    const pub = deps.repo.toPublicChannel(ch, extras);
    if (!ch.upstreamChannelId) {
      return pub;
    }
    const upstream = deps.repo.getChannelById(ch.upstreamChannelId);
    const upstreamMerchant = upstream
      ? deps.repo.getMerchantLookupById(upstream.ownerMerchantId)
      : undefined;
    return {
      ...pub,
      baseUrl: '',
      hasApiKey: false,
      apiKeyMasked: '',
      apiKeyCount: 0,
      maskedApiKeys: [],
      extraHeaders: {},
      endpointOverrides: {},
      upstreamChannelName: upstream?.name ?? null,
      upstreamMerchantName: upstreamMerchant?.name ?? null,
    };
  };

  const getOwnedChannelOr404 = (
    merchant: MerchantRecord,
    channelId: string,
  ): ChannelRecord | null => {
    const ch = deps.repo.getChannelById(channelId);
    if (!ch || ch.ownerMerchantId !== merchant.id) {
      return null;
    }
    return ch;
  };

  return {
    portalRepo,
    settlement,
    resolveOwnedMerchant,
    allowPrivateForMerchant,
    buildSnapshot,
    toMerchantChannelView,
    getOwnedChannelOr404,
    mapResaleErrorResponse,
  };
}

export function registerMerchantOverviewAndDepositRoutes(
  router: Hono,
  deps: MerchantPortalRouteDeps,
  helpers: MerchantPortalRouteHelpers,
): void {
  const { portalRepo, settlement, resolveOwnedMerchant } = helpers;

  router.get('/overview', (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const merchant = resolved.merchant;
    const sessionUser = c.get('user')!;
    const rawDays = Number(c.req.query('days') ?? 7);
    const days: 7 | 30 = rawDays === 30 ? 30 : 7;

    const ownerUser = deps.identity.getUserById(merchant.ownerUserId);
    const ownerMap = new Map<string, string>(
      ownerUser
        ? [[ownerUser.id, ownerUser.username]]
        : [[sessionUser.id, sessionUser.username]],
    );

    const memberView = ownerUser?.walletMemberId
      ? deps.repo.getMemberWithUsageById(ownerUser.walletMemberId)
      : undefined;
    const wallet = memberView
      ? {
          id: memberView.id,
          name: memberView.name,
          enabled: memberView.enabled,
          totalCostLimitCny: memberView.totalCostLimitCny,
          usedCostCny: normalizeZero(roundMicroCny(memberView.usedCostCny)),
          earnedCny: normalizeZero(roundMicroCny(memberView.earnedCny)),
          lockedCny: normalizeZero(roundMicroCny(memberView.lockedCny)),
          spendableCny: getWalletSpendable(memberView),
        }
      : null;

    const settlementSummary = settlement.getMerchantSettlementSummary(
      merchant.id,
    );
    const analytics = portalRepo.getMerchantOverviewAnalytics(
      merchant.id,
      days,
    );

    return c.json({
      merchant: toMerchantApiView(merchant, ownerMap),
      wallet,
      settlement: settlementSummary
        ? {
            ...settlementSummary,
            withdrawalEnabled: false,
            withdrawalNotice: '当前仅支持站内积分消费，暂未开放提现',
          }
        : {
            merchantId: merchant.id,
            withdrawalEnabled: false,
            withdrawalNotice: '当前仅支持站内积分消费，暂未开放提现',
          },
      analytics,
      announcement: resolveActiveAnnouncement(
        deps.db.getSystemSettings().announcement,
      ),
    });
  });

  router.post('/deposit/lock', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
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
        merchantId: resolved.merchant.id,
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

  router.post('/deposit/unlock', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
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
        merchantId: resolved.merchant.id,
        amountCny: parsed.data.amountCny,
        note: parsed.data.note,
      });
      if (
        resolved.merchant.requiredDepositCny > 0 &&
        result.depositBalanceCny < resolved.merchant.requiredDepositCny
      ) {
        notifyMerchantDepositShortfall(deps.notifier, {
          merchantId: resolved.merchant.id,
          merchantName: resolved.merchant.name,
          depositBalanceCny: result.depositBalanceCny,
          requiredDepositCny: resolved.merchant.requiredDepositCny,
          reason: '商家自助解锁保证金后低于门槛',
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
}

export function createMerchantApplicationsRoutes(
  deps: MerchantApplicationsRouteDeps,
): Hono {
  const router = new Hono();
  const portalRepo =
    deps.merchantPortal ?? new MerchantPortalRepository(deps.db, deps.identity);

  router.get('/', (c) => {
    const rawStatus = c.req.query('status')?.trim() || 'all';
    if (
      rawStatus !== 'all' &&
      rawStatus !== 'pending' &&
      rawStatus !== 'approved' &&
      rawStatus !== 'rejected'
    ) {
      return c.json(
        { error: 'invalid_request', message: '无效的审核状态筛选参数' },
        400,
      );
    }
    const limit = Math.min(
      Math.max(Number(c.req.query('limit') ?? 100) || 100, 1),
      200,
    );
    const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0);
    const listed = portalRepo.listApplications({
      status: rawStatus as MerchantApplicationStatus | 'all',
      limit,
      offset,
    });
    return c.json(listed);
  });

  router.post('/:id/approve', async (c) => {
    const id = c.req.param('id');
    const operator = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const parsed = approveApplicationSchema.safeParse(body ?? {});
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
      const result = portalRepo.approveApplication({
        id,
        reviewedByUserId: operator?.id ?? '',
        commissionRate: parsed.data.commissionRate,
        requiredDepositCny: parsed.data.requiredDepositCny,
        reviewNote: parsed.data.reviewNote,
      });
      deps.repo.invalidateCaches();
      deps.db.recordSecurityAudit({
        actorUserId: operator?.id ?? null,
        action: 'merchant_application_approved',
        targetType: 'merchant_application',
        targetId: id,
        details: {
          merchantId: result.merchant.id,
          merchantName: result.merchant.name,
          ownerUserId: result.merchant.ownerUserId,
          commissionRate: result.merchant.commissionRate,
          requiredDepositCny: result.merchant.requiredDepositCny,
        },
      });
      const applicant = deps.identity.getUserById(result.merchant.ownerUserId);
      const ownerMap = new Map<string, string>(
        applicant ? [[applicant.id, applicant.username]] : [],
      );
      return c.json({
        ok: true,
        application: result.application,
        merchant: toMerchantApiView(result.merchant, ownerMap),
      });
    } catch (err) {
      if (err instanceof MerchantPortalNotFoundError) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof MerchantPortalConflictError) {
        return c.json({ error: err.code, message: err.message }, 409);
      }
      if (err instanceof MerchantPortalValidationError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  router.post('/:id/reject', async (c) => {
    const id = c.req.param('id');
    const operator = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const parsed = rejectApplicationSchema.safeParse(body ?? {});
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
      const application = portalRepo.rejectApplication({
        id,
        reviewedByUserId: operator?.id ?? '',
        reviewNote: parsed.data.reviewNote,
      });
      deps.db.recordSecurityAudit({
        actorUserId: operator?.id ?? null,
        action: 'merchant_application_rejected',
        targetType: 'merchant_application',
        targetId: id,
        details: {
          applicantUserId: application.userId,
          proposedName: application.proposedName,
        },
      });
      return c.json({ ok: true, application });
    } catch (err) {
      if (err instanceof MerchantPortalNotFoundError) {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof MerchantPortalConflictError) {
        return c.json({ error: err.code, message: err.message }, 409);
      }
      if (err instanceof MerchantPortalValidationError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  return router;
}
