import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { roundMicroCny } from '../core/billing-chain.js';
import { reverseHourlyStatsRefund } from '../core/hourly-stats.js';
import { notifyMerchantDepositShortfall } from '../core/marketplace-alerts.js';
import type {
  MysteryShopperEngine,
  VerificationProbeRecord,
} from '../core/mystery-shopper.js';
import type { AlertNotifier } from '../core/notifier.js';
import { recalculateChannelAndMerchantReputation } from '../core/reputation.js';
import { getSubscriptionBucketTracker } from '../core/subscriptions/bucket-tracker.js';
import { SUBSCRIPTION_POOL_ACCOUNT_ID } from '../core/subscriptions/dual-track-billing.js';
import { getBeijingDayStartMs } from '../core/time.js';
import { getBeijingMonthKey } from '../core/orgs/types.js';
import type { IdentityRepository } from '../db/identity-repo.js';
import {
  LedgerRepository,
  type InsertLedgerEntryInput,
  type LedgerAccountType,
} from '../db/ledger-repo.js';
import { getOrgBillingRepository } from '../db/org-billing-repo.js';
import { toMicroCnyInt } from '../db/repositories/helpers.js';
import type { FlashRepository } from '../db/repositories.js';
import {
  PLATFORM_MERCHANT_ID,
  toPlainArray,
  type FlashDatabase,
} from '../db/sqlite.js';
import { getSubscriptionRepository } from '../db/subscription-repo.js';
import { requireAuth, requireOperator } from './auth.js';
import {
  authorizeComplaintSubmissionForRequestLog,
  resolveComplaintCompensationTarget,
  resolveEffectiveComplaintOrgId,
} from './complaints-org-helpers.js';

export type ComplaintReasonCode =
  | 'suspected_fake_model'
  | 'garbled_or_truncated'
  | 'tool_call_broken'
  | 'billing_dispute';

export type ComplaintStatus =
  | 'open'
  | 'rejected'
  | 'upheld_refund_1x'
  | 'upheld_fraud_4x';

export interface ComplaintRequestSnapshot {
  createdAt: number;
  requestModel: string;
  inputTokens: number;
  outputTokens: number;
  platformInputTokens: number;
  platformOutputTokens: number;
  usageAuditStatus: string;
  ttftMs: number | null;
  durationMs: number;
  outcome: string;
  costCny: number;
  merchantEarningCny: number;
  platformCommissionCny: number;
}

export interface ComplaintView {
  id: string;
  createdAt: number;
  requestId: string;
  complainantUserId: string;
  complainantUsername?: string;
  complainantWalletId: string;
  merchantId: string;
  merchantName?: string | null;
  channelId: string;
  channelName?: string | null;
  reasonCode: ComplaintReasonCode;
  userEvidence: string;
  requestSnapshot: ComplaintRequestSnapshot;
  followupProbeId: string | null;
  followupProbe?: VerificationProbeRecord | null;
  channel24hReporterCount?: number;
  status: ComplaintStatus;
  resolvedByUserId: string | null;
  resolvedAt: number | null;
  resolutionNote: string;
  refundCny: number;
  compensationCny: number;
}

export interface ComplaintsRouteDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  mysteryShopper: MysteryShopperEngine;
  notifier?: AlertNotifier;
}

const COMPLAINT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_OPEN_COMPLAINTS_PER_7D = 5;
const ABUSE_MIN_RESOLVED_COUNT = 5;
const ABUSE_REJECTION_RATE = 0.6;
const ABUSE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

const createComplaintSchema = z.object({
  requestId: z.string().trim().min(1, '请指定要举报的请求 ID').max(80),
  reasonCode: z.enum([
    'suspected_fake_model',
    'garbled_or_truncated',
    'tool_call_broken',
    'billing_dispute',
  ]),
  userEvidence: z.string().max(2000, '补充片段最多 2000 字').optional().default(''),
  runFollowupSync: z.boolean().optional().default(false),
});

const resolveComplaintSchema = z.object({
  decision: z.enum(['rejected', 'upheld_refund_1x', 'upheld_fraud_4x']),
  resolutionNote: z.string().max(500).optional().default(''),
});

function normalizeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

function parsePlanChargeNote(
  note: string | null | undefined,
): { planCode: string; subscriptionId: string } | null {
  if (!note || typeof note !== 'string' || !note.startsWith('plan:')) {
    return null;
  }
  const parts = note.split(':');
  if (parts.length < 3) return null;
  const planCode = parts[1]?.trim() ?? '';
  const subscriptionId = parts.slice(2).join(':').trim();
  if (!subscriptionId) return null;
  return { planCode, subscriptionId };
}

function parseSnapshot(raw: string): ComplaintRequestSnapshot {
  try {
    return JSON.parse(raw) as ComplaintRequestSnapshot;
  } catch {
    return {
      createdAt: 0,
      requestModel: '',
      inputTokens: 0,
      outputTokens: 0,
      platformInputTokens: 0,
      platformOutputTokens: 0,
      usageAuditStatus: 'verified_ok',
      ttftMs: null,
      durationMs: 0,
      outcome: 'success',
      costCny: 0,
      merchantEarningCny: 0,
      platformCommissionCny: 0,
    };
  }
}

function mapComplaintRow(
  row: Record<string, unknown>,
  opts?: { sanitizeInternal?: boolean; probe?: VerificationProbeRecord | null; reporterCount24h?: number },
): ComplaintView {
  const sanitize = opts?.sanitizeInternal === true;
  return {
    id: String(row.id),
    createdAt: Number(row.created_at),
    requestId: String(row.request_id),
    complainantUserId: String(row.complainant_user_id),
    complainantUsername: row.complainant_username
      ? String(row.complainant_username)
      : undefined,
    complainantWalletId: String(row.complainant_wallet_id),
    merchantId: sanitize ? '' : String(row.merchant_id),
    merchantName: sanitize
      ? null
      : row.merchant_name
        ? String(row.merchant_name)
        : null,
    channelId: sanitize ? '' : String(row.channel_id),
    channelName: sanitize
      ? null
      : row.channel_name
        ? String(row.channel_name)
        : null,
    reasonCode: String(row.reason_code) as ComplaintReasonCode,
    userEvidence: String(row.user_evidence ?? ''),
    requestSnapshot: parseSnapshot(String(row.request_snapshot_json ?? '{}')),
    followupProbeId: row.followup_probe_id ? String(row.followup_probe_id) : null,
    followupProbe: sanitize ? undefined : (opts?.probe ?? null),
    channel24hReporterCount: sanitize ? undefined : opts?.reporterCount24h,
    status: String(row.status) as ComplaintStatus,
    resolvedByUserId: row.resolved_by_user_id
      ? String(row.resolved_by_user_id)
      : null,
    resolvedAt:
      row.resolved_at !== null && row.resolved_at !== undefined
        ? Number(row.resolved_at)
        : null,
    resolutionNote: String(row.resolution_note ?? ''),
    refundCny: normalizeZero(roundMicroCny(Number(row.refund_cny ?? 0))),
    compensationCny: normalizeZero(
      roundMicroCny(Number(row.compensation_cny ?? 0)),
    ),
  };
}

export function createUserComplaintsHandler(deps: ComplaintsRouteDeps): Hono {
  const router = new Hono();
  router.use('*', requireAuth());

  router.get('/', (c) => {
    const user = c.get('user')!;
    const rows = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT * FROM complaints
           WHERE complainant_user_id = ?
           ORDER BY created_at DESC
           LIMIT 100`,
        )
        .all(user.id) as Array<Record<string, unknown>>,
    );
    return c.json({
      items: rows.map((r) => mapComplaintRow(r, { sanitizeInternal: true })),
    });
  });

  return router;
}

export function createComplaintsRoutes(deps: ComplaintsRouteDeps): Hono {
  const router = new Hono();
  const ledgerRepo = new LedgerRepository(deps.db);

  // User submits complaint (requireAuth - any authenticated user or operator)
  router.post('/', requireAuth(), async (c) => {
    const sessionUser = c.get('user')!;
    const rawBody = await c.req.json().catch(() => null);
    const parsed = createComplaintSchema.safeParse(rawBody);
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
    const { requestId, reasonCode, userEvidence, runFollowupSync } = parsed.data;

    // 1. Lookup request log + key ownership + served/underlying channel & merchant info
    const logRow = deps.db.raw
      .prepare(
        `SELECT
          l.*,
          k.owner_user_id AS key_owner_user_id,
          k.member_id AS key_member_id,
          c.owner_merchant_id AS channel_merchant_id,
          sc.owner_merchant_id AS served_channel_merchant_id,
          sc.last_probed_at AS served_channel_last_probed_at
         FROM request_logs l
         LEFT JOIN api_keys k ON k.id = l.api_key_id
         LEFT JOIN channels c ON c.id = l.channel_id
         LEFT JOIN channels sc ON sc.id = COALESCE(l.served_channel_id, l.channel_id)
         WHERE l.id = ?
         LIMIT 1`,
      )
      .get(requestId) as Record<string, unknown> | undefined;

    if (!logRow) {
      return c.json({ error: 'not_found', message: '未找到该请求记录' }, 404);
    }

    const keyOwnerId = logRow.key_owner_user_id
      ? String(logRow.key_owner_user_id)
      : null;
    const logOrgId = logRow.org_id ? String(logRow.org_id).trim() : '';
    const authRes = authorizeComplaintSubmissionForRequestLog({
      db: deps.db,
      logOrgId,
      keyOwnerId,
      userId: sessionUser.id,
    });
    if (!authRes.ok) {
      return c.json(
        { error: authRes.error, message: authRes.message },
        authRes.status,
      );
    }

    const reqCreatedAt = Number(logRow.created_at ?? 0);
    if (now - reqCreatedAt > COMPLAINT_WINDOW_MS) {
      return c.json(
        {
          error: 'window_expired',
          message: '仅支持对 7 天内（T+7 结算窗口内）的请求发起举报',
        },
        400,
      );
    }

    const costCny = normalizeZero(roundMicroCny(Number(logRow.cost_cny ?? 0)));
    const entryChannelId = logRow.channel_id ? String(logRow.channel_id) : '';
    const servedChannelId =
      (logRow.served_channel_id ? String(logRow.served_channel_id) : '') ||
      entryChannelId;
    const underlyingMerchantId =
      (logRow.underlying_merchant_id
        ? String(logRow.underlying_merchant_id)
        : '') ||
      (logRow.served_channel_merchant_id
        ? String(logRow.served_channel_merchant_id)
        : '') ||
      (logRow.merchant_id ? String(logRow.merchant_id) : '') ||
      (logRow.channel_merchant_id ? String(logRow.channel_merchant_id) : '') ||
      PLATFORM_MERCHANT_ID;

    if (!servedChannelId || costCny <= 0) {
      return c.json(
        {
          error: 'not_billable',
          message: '该笔请求未产生扣费或未命中上游渠道，无法发起赔付举报',
        },
        400,
      );
    }

    // 2. Anti self-complaint check (§9.2 #3): forbid if complainant owns ANY merchant in the billing chain
    const involvedMerchantIds = new Set<string>([underlyingMerchantId]);
    if (logRow.merchant_id) involvedMerchantIds.add(String(logRow.merchant_id));
    if (logRow.channel_merchant_id) {
      involvedMerchantIds.add(String(logRow.channel_merchant_id));
    }
    if (logRow.served_channel_merchant_id) {
      involvedMerchantIds.add(String(logRow.served_channel_merchant_id));
    }
    if (typeof logRow.billing_hops_json === 'string' && logRow.billing_hops_json) {
      try {
        const parsedHops = JSON.parse(logRow.billing_hops_json) as Array<{
          merchantId?: string;
        }>;
        if (Array.isArray(parsedHops)) {
          for (const h of parsedHops) {
            if (h && typeof h.merchantId === 'string' && h.merchantId.trim()) {
              involvedMerchantIds.add(h.merchantId.trim());
            }
          }
        }
      } catch {
        // Ignore malformed billing_hops_json
      }
    }
    for (const mId of involvedMerchantIds) {
      const m = deps.identity.getMerchantById(mId);
      if (m && m.ownerUserId === sessionUser.id) {
        return c.json(
          {
            error: 'self_complaint_forbidden',
            message: '不可举报自己名下商家的渠道',
          },
          400,
        );
      }
    }

    // 3. Anti-abuse rate limit & cooldown (§9.2 #1)
    const openRecent = deps.db.raw
      .prepare(
        `SELECT COUNT(*) AS cnt FROM complaints
         WHERE complainant_user_id = ?
           AND status = 'open'
           AND created_at >= ?`,
      )
      .get(sessionUser.id, now - COMPLAINT_WINDOW_MS) as
      | { cnt?: number }
      | undefined;
    if (Number(openRecent?.cnt ?? 0) >= MAX_OPEN_COMPLAINTS_PER_7D) {
      return c.json(
        {
          error: 'too_many_open_complaints',
          message: `7 天内最多同时存在 ${MAX_OPEN_COMPLAINTS_PER_7D} 笔待审举报，请等待仲裁完成后再提交`,
        },
        429,
      );
    }

    const histAgg = deps.db.raw
      .prepare(
        `SELECT
          COUNT(*) AS resolved_cnt,
          SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected_cnt,
          MAX(CASE WHEN status = 'rejected' THEN resolved_at ELSE 0 END) AS last_rejected_at
         FROM complaints
         WHERE complainant_user_id = ?
           AND status != 'open'`,
      )
      .get(sessionUser.id) as
      | {
          resolved_cnt?: number;
          rejected_cnt?: number;
          last_rejected_at?: number;
        }
      | undefined;
    const resolvedCnt = Number(histAgg?.resolved_cnt ?? 0);
    const rejectedCnt = Number(histAgg?.rejected_cnt ?? 0);
    const lastRejectedAt = Number(histAgg?.last_rejected_at ?? 0);
    if (
      resolvedCnt >= ABUSE_MIN_RESOLVED_COUNT &&
      rejectedCnt / resolvedCnt >= ABUSE_REJECTION_RATE &&
      now - lastRejectedAt < ABUSE_COOLDOWN_MS
    ) {
      return c.json(
        {
          error: 'complaint_cooldown',
          message: '近期无效举报比例过高，账号已进入 30 天举报冷静期',
        },
        429,
      );
    }

    const freshUser = deps.identity.getUserById(sessionUser.id);
    const complainantWalletId = logOrgId
      ? ''
      : (logRow.key_member_id ? String(logRow.key_member_id) : '') ||
        freshUser?.walletMemberId ||
        sessionUser.walletMemberId ||
        '';

    const snapshot: ComplaintRequestSnapshot = {
      createdAt: reqCreatedAt,
      requestModel: String(logRow.request_model ?? ''),
      inputTokens: Number(logRow.input_tokens ?? 0),
      outputTokens: Number(logRow.output_tokens ?? 0),
      platformInputTokens: Number(logRow.platform_input_tokens ?? 0),
      platformOutputTokens: Number(logRow.platform_output_tokens ?? 0),
      usageAuditStatus: String(logRow.usage_audit_status ?? 'verified_ok'),
      ttftMs:
        logRow.ttft_ms !== null && logRow.ttft_ms !== undefined
          ? Number(logRow.ttft_ms)
          : null,
      durationMs: Number(logRow.duration_ms ?? 0),
      outcome: String(logRow.outcome ?? 'success'),
      costCny,
      merchantEarningCny: normalizeZero(
        roundMicroCny(Number(logRow.merchant_earning_cny ?? 0)),
      ),
      platformCommissionCny: normalizeZero(
        roundMicroCny(Number(logRow.platform_commission_cny ?? 0)),
      ),
    };

    const complaintId = `cmp_${crypto.randomBytes(6).toString('hex')}`;

    try {
      deps.db.withSavepoint('sp_create_complaint', () => {
        deps.db.raw
          .prepare(
            `INSERT INTO complaints (
              id, created_at, request_id, complainant_user_id, complainant_wallet_id,
              merchant_id, channel_id, reason_code, user_evidence, request_snapshot_json,
              followup_probe_id, status, resolved_by_user_id, resolved_at,
              resolution_note, refund_cny, compensation_cny
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', NULL, NULL, '', 0, 0)`,
          )
          .run(
            complaintId,
            now,
            requestId,
            sessionUser.id,
            complainantWalletId,
            underlyingMerchantId,
            servedChannelId,
            reasonCode,
            userEvidence.trim().slice(0, 2000),
            JSON.stringify(snapshot),
          );

        // Freeze matching T+7 settlement holds immediately so funds cannot mature before arbitration
        deps.db.raw
          .prepare(
            `UPDATE settlement_holds
             SET status = 'frozen',
                 resolution_note = '客诉冻结待仲裁'
             WHERE request_id = ? AND status = 'pending'`,
          )
          .run(requestId);
      });
    } catch (err) {
      if (
        err instanceof Error &&
        err.message.toLowerCase().includes('unique constraint failed')
      ) {
        return c.json(
          { error: 'already_complained', message: '该笔请求已提交过举报' },
          409,
        );
      }
      throw err;
    }

    // Trigger mystery-shopper follow-up probe on the underlying physical serving channel (C_root)
    // if it wasn't probed in the last hour.
    // Non-operators cannot force synchronous blocking execution in production (anti-DoS & anti-farming).
    const lastProbedAt = Number(logRow.served_channel_last_probed_at ?? 0);
    const canRunFollowup = now - lastProbedAt >= 60 * 60 * 1000;
    const allowSyncFollowup =
      Boolean(runFollowupSync) &&
      (sessionUser.role === 'operator' ||
        process.env.NODE_ENV === 'test' ||
        Boolean(process.env.VITEST));
    let followupProbeId: string | null = null;
    if (canRunFollowup && allowSyncFollowup) {
      const probeRes = await deps.mysteryShopper.scheduleComplaintFollowup(
        servedChannelId,
        reasonCode,
        0,
      );
      if (probeRes.probe?.id) {
        followupProbeId = probeRes.probe.id;
        deps.db.raw
          .prepare('UPDATE complaints SET followup_probe_id = ? WHERE id = ?')
          .run(followupProbeId, complaintId);
      }
    } else if (canRunFollowup) {
      const jitterMs = 10_000 + crypto.randomInt(0, 25_000);
      void deps.mysteryShopper
        .scheduleComplaintFollowup(servedChannelId, reasonCode, jitterMs)
        .then((probeRes) => {
          if (probeRes.probe?.id) {
            deps.db.raw
              .prepare(
                'UPDATE complaints SET followup_probe_id = ? WHERE id = ?',
              )
              .run(probeRes.probe.id, complaintId);
          }
        })
        .catch(() => {
          // Best-effort async follow-up
        });
    }

    deps.db.flushGroupCommit({ rethrow: true });
    const savedRow = deps.db.raw
      .prepare('SELECT * FROM complaints WHERE id = ?')
      .get(complaintId) as Record<string, unknown>;

    return c.json(
      {
        complaint: mapComplaintRow(savedRow, { sanitizeInternal: true }),
      },
      201,
    );
  });

  // Operator lists all complaints with rich arbitration evidence
  router.get('/', requireOperator(), (c) => {
    const rawStatus = c.req.query('status')?.trim();
    const validStatuses = new Set<ComplaintStatus>([
      'open',
      'rejected',
      'upheld_refund_1x',
      'upheld_fraud_4x',
    ]);
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (rawStatus && validStatuses.has(rawStatus as ComplaintStatus)) {
      where.push('cmp.status = ?');
      params.push(rawStatus);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
    const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0);

    const cntRow = deps.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM complaints cmp ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined;

    const rows = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT
            cmp.*,
            u.username AS complainant_username,
            m.name AS merchant_name,
            ch.name AS channel_name
           FROM complaints cmp
           LEFT JOIN users u ON u.id = cmp.complainant_user_id
           LEFT JOIN merchants m ON m.id = cmp.merchant_id
           LEFT JOIN channels ch ON ch.id = cmp.channel_id
           ${whereSql}
           ORDER BY CASE WHEN cmp.status = 'open' THEN 0 ELSE 1 END, cmp.created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as Array<Record<string, unknown>>,
    );

    const since24h = Date.now() - 24 * 60 * 60 * 1000;
    const stmtCount24h = deps.db.raw.prepare(
      `SELECT COUNT(DISTINCT complainant_user_id) AS cnt
       FROM complaints
       WHERE channel_id = ? AND created_at >= ?`,
    );

    const items = rows.map((row) => {
      const probeId = row.followup_probe_id ? String(row.followup_probe_id) : null;
      const probe = probeId
        ? (deps.mysteryShopper.getProbeById(probeId) ?? null)
        : null;
      const rep24h = stmtCount24h.get(String(row.channel_id), since24h) as
        | { cnt?: number }
        | undefined;
      return mapComplaintRow(row, {
        sanitizeInternal: false,
        probe,
        reporterCount24h: Number(rep24h?.cnt ?? 0),
      });
    });

    return c.json({
      items,
      total: Number(cntRow?.cnt ?? 0),
    });
  });

  // Operator resolves complaint with atomic 3-tier zero-sum ledger adjustment
  router.post('/:id/resolve', requireOperator(), async (c) => {
    const id = c.req.param('id');
    const operatorUser = c.get('user');
    const rawBody = await c.req.json().catch(() => null);
    const parsed = resolveComplaintSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const row = deps.db.raw
      .prepare('SELECT * FROM complaints WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) {
      return c.json({ error: 'not_found', message: '客诉工单不存在' }, 404);
    }
    if (String(row.status) !== 'open') {
      return c.json(
        { error: 'already_resolved', message: '该客诉工单已仲裁结案' },
        409,
      );
    }

    const now = Date.now();
    const { decision, resolutionNote } = parsed.data;
    const requestId = String(row.request_id);
    const reqAttrRow = deps.db.raw
      .prepare(
        `SELECT served_channel_id, underlying_merchant_id, billing_hops_json,
                api_key_id, org_id, org_project_id, created_at
         FROM request_logs WHERE id = ? LIMIT 1`,
      )
      .get(requestId) as
      | {
          served_channel_id: string | null;
          underlying_merchant_id: string | null;
          billing_hops_json: string | null;
          api_key_id: string | null;
          org_id: string | null;
          org_project_id: string | null;
          created_at: number | null;
        }
      | undefined;
    const reqOrgId = reqAttrRow?.org_id ? String(reqAttrRow.org_id).trim() : '';
    const effectiveOrgId = resolveEffectiveComplaintOrgId(
      deps.db,
      requestId,
      reqOrgId,
    );
    const reqOrgProjectId = reqAttrRow?.org_project_id
      ? String(reqAttrRow.org_project_id).trim() || null
      : null;
    const origLogCreatedAt =
      reqAttrRow?.created_at !== null && reqAttrRow?.created_at !== undefined
        ? Number(reqAttrRow.created_at)
        : 0;
    const merchantId =
      (reqAttrRow?.underlying_merchant_id
        ? String(reqAttrRow.underlying_merchant_id)
        : '') || String(row.merchant_id);
    const channelId =
      (reqAttrRow?.served_channel_id
        ? String(reqAttrRow.served_channel_id)
        : '') || String(row.channel_id);
    const complainantUserId = String(row.complainant_user_id);
    const complainantWalletId = String(row.complainant_wallet_id);
    const snapshot = parseSnapshot(String(row.request_snapshot_json ?? '{}'));
    const settings = deps.db.getSystemSettings();

    if (
      decision === 'upheld_fraud_4x' &&
      !settings.featureFlags.fraudArbitration3x
    ) {
      return c.json(
        {
          error: 'feature_disabled',
          message:
            '客诉退一赔三仲裁当前未开启，仅支持驳回或质量问题仅退一（1x 原路退款）',
        },
        403,
      );
    }

    let refundCny = 0;
    let compensationCny = 0;
    let merchantDepositAutoPaused = false;
    const shortfallAlerts: Array<{
      merchantId: string;
      merchantName?: string;
      depositBalanceCny: number;
      requiredDepositCny: number;
      pausedChannelCount?: number;
      reason?: string;
    }> = [];

    const resolveOutcome = deps.db.withSavepoint('sp_resolve_complaint', () => {
      // Atomic status guard inside SAVEPOINT prevents double-resolution / double-payout
      const claimRes = deps.db.raw
        .prepare(
          `UPDATE complaints
           SET status = ?,
               resolved_by_user_id = ?,
               resolved_at = ?,
               resolution_note = ?
           WHERE id = ? AND status = 'open'`,
        )
        .run(decision, operatorUser?.id ?? null, now, resolutionNote.trim(), id);
      if (Number(claimRes.changes) !== 1) {
        return 'already_resolved' as const;
      }

      if (decision === 'rejected') {
        // Unfreeze T+7 holds back to pending so SettlementWorker can settle them on maturity
        deps.db.raw
          .prepare(
            `UPDATE settlement_holds
             SET status = 'pending',
                 resolution_note = '客诉驳回恢复结算'
             WHERE request_id = ? AND status = 'frozen'`,
          )
          .run(requestId);
      } else {
        // --- Part 1: Exact 1x zero-sum reversal of the original request's ledger entries ---
        // Idempotency guard MUST run BEFORE any balance/hold/merchant mutations.
        const alreadyRefundedRow = deps.db.raw
          .prepare(
            `SELECT 1 FROM ledger_entries
             WHERE request_id = ? AND kind = 'complaint_refund'
             LIMIT 1`,
          )
          .get(requestId);
        const alreadyRefunded = Boolean(alreadyRefundedRow);

        if (!alreadyRefunded) {
        const origEntries = toPlainArray(
          deps.db.raw
            .prepare(
              `SELECT * FROM ledger_entries
               WHERE request_id = ?
                 AND kind IN ('usage_charge', 'merchant_earning', 'platform_commission', 'platform_adjust')`,
            )
            .all(requestId) as Array<{
            id: string;
            created_at: number;
            account_type: string;
            account_id: string;
            kind: string;
            amount_cny: number;
            merchant_id: string | null;
            hop: number;
            note: string;
          }>,
        );
        const bucketTracker = getSubscriptionBucketTracker(deps.db);
        const subRepo = getSubscriptionRepository(deps.db);
        const orgBillingRepo = getOrgBillingRepository(deps.db);

        const requestApiKeyId = reqAttrRow?.api_key_id
          ? String(reqAttrRow.api_key_id).trim()
          : '';
        const reqKeyOwnerRow = requestApiKeyId
          ? (deps.db.raw
              .prepare('SELECT owner_user_id FROM api_keys WHERE id = ? LIMIT 1')
              .get(requestApiKeyId) as { owner_user_id: string | null } | undefined)
          : undefined;
        const reqKeyOwnerUserId =
          (reqKeyOwnerRow?.owner_user_id
            ? String(reqKeyOwnerRow.owner_user_id).trim()
            : '') || complainantUserId;
        const decrementedApiKeyIds = new Set<string>();
        const decrementedPlanApiKeyIds = new Set<string>();

        const reversalEntries: InsertLedgerEntryInput[] = [];
        const reversalNote =
          decision === 'upheld_fraud_4x'
            ? `客诉实锤作假退一 (${id})`
            : `客诉成立退回原款 (${id})`;

        for (const orig of origEntries) {
          const origAmt = normalizeZero(roundMicroCny(Number(orig.amount_cny)));
          if (origAmt === 0) continue;
          const revAmt = normalizeZero(roundMicroCny(-origAmt));

          if (orig.kind === 'usage_charge') {
            refundCny = normalizeZero(roundMicroCny(refundCny + revAmt));
            const orgRowExistsForRefund =
              orig.account_type !== 'org_wallet' ||
              Boolean(
                deps.db.raw
                  .prepare('SELECT 1 FROM organizations WHERE id = ? LIMIT 1')
                  .get(orig.account_id),
              );
            reversalEntries.push({
              createdAt: now,
              requestId,
              accountType: orgRowExistsForRefund
                ? (orig.account_type as LedgerAccountType)
                : 'platform',
              accountId: orgRowExistsForRefund ? orig.account_id : 'platform',
              kind: 'complaint_refund',
              amountCny: revAmt,
              merchantId: null,
              hop: orig.hop,
              note: reversalNote,
            });
            if (orig.account_type === 'wallet' && revAmt > 0) {
              deps.db.raw
                .prepare(
                  `UPDATE members
                   SET earned_cny = ROUND(earned_cny + ?, 6),
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(revAmt, now, orig.account_id);
              if (
                requestApiKeyId &&
                !decrementedApiKeyIds.has(requestApiKeyId)
              ) {
                deps.db.raw
                  .prepare(
                    `UPDATE api_keys
                     SET used_cost_cny = MAX(0, ROUND(used_cost_cny - ?, 6))
                     WHERE id = ?`,
                  )
                  .run(revAmt, requestApiKeyId);
                decrementedApiKeyIds.add(requestApiKeyId);
              }
            } else if (orig.account_type === 'org_wallet' && revAmt > 0) {
              const revMicro = toMicroCnyInt(revAmt);
              if (revMicro > 0 && orgRowExistsForRefund) {
                const bucketTs =
                  origLogCreatedAt ||
                  Number(orig.created_at) ||
                  snapshot.createdAt ||
                  now;
                orgBillingRepo.refundOrgComplaintChargeInSavepoint({
                  orgId: orig.account_id,
                  monthKey: getBeijingMonthKey(bucketTs),
                  userId: reqKeyOwnerUserId || null,
                  projectId: reqOrgProjectId,
                  refundMicroCny: revMicro,
                  now,
                });
              }
              if (requestApiKeyId && !decrementedApiKeyIds.has(requestApiKeyId)) {
                deps.db.raw
                  .prepare(
                    `UPDATE api_keys
                     SET used_cost_cny = MAX(0, ROUND(used_cost_cny - ?, 6))
                     WHERE id = ?`,
                  )
                  .run(revAmt, requestApiKeyId);
                decrementedApiKeyIds.add(requestApiKeyId);
              }
            } else if (orig.account_type === 'api_key' && revAmt > 0) {
              if (!decrementedApiKeyIds.has(orig.account_id)) {
                deps.db.raw
                  .prepare(
                    `UPDATE api_keys
                     SET used_cost_cny = MAX(0, ROUND(used_cost_cny - ?, 6))
                     WHERE id = ?`,
                  )
                  .run(revAmt, orig.account_id);
                decrementedApiKeyIds.add(orig.account_id);
              }
            } else if (
              orig.account_type === 'platform' &&
              orig.account_id === SUBSCRIPTION_POOL_ACCOUNT_ID &&
              revAmt > 0
            ) {
              const parsedPlan = parsePlanChargeNote(orig.note);
              const refundMicroCny = Math.max(0, Math.round(revAmt * 1_000_000));
              const bucketTs =
                Number(orig.created_at) || snapshot.createdAt || now;
              if (parsedPlan && refundMicroCny > 0) {
                bucketTracker.refundUsage({
                  subscriptionId: parsedPlan.subscriptionId,
                  refundMicroCny,
                  bucketTimestampMs: bucketTs,
                  inTransaction: true,
                });
                const currentActive = subRepo.getActiveSubscriptionForUser(
                  complainantUserId,
                  now,
                );
                if (
                  currentActive &&
                  currentActive.subscription.id !== parsedPlan.subscriptionId &&
                  currentActive.subscription.planCode === parsedPlan.planCode &&
                  currentActive.subscription.startedAt <= bucketTs
                ) {
                  bucketTracker.refundUsage({
                    subscriptionId: currentActive.subscription.id,
                    refundMicroCny,
                    bucketTimestampMs: bucketTs,
                    inTransaction: true,
                  });
                }
              }
              if (
                requestApiKeyId &&
                !decrementedPlanApiKeyIds.has(requestApiKeyId)
              ) {
                deps.db.raw
                  .prepare(
                    `UPDATE api_keys
                     SET used_cost_cny = MAX(0, ROUND(used_cost_cny - ?, 6))
                     WHERE id = ?`,
                  )
                  .run(revAmt, requestApiKeyId);
                decrementedPlanApiKeyIds.add(requestApiKeyId);
              }
            }
          } else if (orig.kind === 'merchant_earning') {
            // Check whether this merchant_earning is still in settlement_holds (pending/frozen) or already settled
            const holdRow = deps.db.raw
              .prepare(
                'SELECT id, status FROM settlement_holds WHERE ledger_entry_id = ? LIMIT 1',
              )
              .get(orig.id) as { id: string; status: string } | undefined;

            const mId = orig.merchant_id || orig.account_id;
            const mInfo = deps.identity.getMerchantById(mId);
            const mOwner = mInfo
              ? deps.identity.getUserById(mInfo.ownerUserId)
              : undefined;
            const mOwnerWalletId = mOwner?.walletMemberId ?? null;

            if (
              holdRow &&
              (holdRow.status === 'pending' || holdRow.status === 'frozen')
            ) {
              // Still held in merchant_pending -> reverse directly from merchant_pending
              reversalEntries.push({
                createdAt: now,
                requestId,
                accountType: 'merchant_pending',
                accountId: mId,
                kind: 'complaint_reversal',
                amountCny: revAmt,
                merchantId: mId,
                hop: orig.hop,
                note: reversalNote,
              });
              deps.db.raw
                .prepare(
                  `UPDATE settlement_holds
                   SET status = 'reversed',
                       resolved_at = ?,
                       resolution_note = ?
                   WHERE id = ?`,
                )
                .run(now, reversalNote, holdRow.id);
              deps.db.raw
                .prepare(
                  `UPDATE merchants
                   SET pending_earning_cny = MAX(0, ROUND(pending_earning_cny - ?, 6)),
                       earned_total_cny = MAX(0, ROUND(earned_total_cny - ?, 6)),
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(origAmt, origAmt, now, mId);
            } else {
              // Already settled (e.g. mch_platform T+0 or matured) -> claw back from owner wallet/merchant
              const targetType: LedgerAccountType =
                orig.account_type === 'wallet'
                  ? 'wallet'
                  : mOwnerWalletId
                    ? 'wallet'
                    : 'merchant';
              const targetId =
                orig.account_type === 'wallet'
                  ? orig.account_id
                  : mOwnerWalletId || mId;
              reversalEntries.push({
                createdAt: now,
                requestId,
                accountType: targetType,
                accountId: targetId,
                kind: 'complaint_reversal',
                amountCny: revAmt,
                merchantId: mId,
                hop: orig.hop,
                note: reversalNote,
              });
              if (targetType === 'wallet') {
                deps.db.raw
                  .prepare(
                    `UPDATE members
                     SET earned_cny = ROUND(earned_cny - ?, 6),
                         updated_at = ?
                     WHERE id = ?`,
                  )
                  .run(origAmt, now, targetId);
              }
              deps.db.raw
                .prepare(
                  `UPDATE merchants
                   SET earned_total_cny = MAX(0, ROUND(earned_total_cny - ?, 6)),
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(origAmt, now, mId);
            }
          } else {
            // platform_commission or platform_adjust
            reversalEntries.push({
              createdAt: now,
              requestId,
              accountType: 'platform',
              accountId: 'platform',
              kind: 'complaint_commission_reversal',
              amountCny: revAmt,
              merchantId: orig.merchant_id,
              hop: orig.hop,
              note: reversalNote,
            });
          }
        }

        if (reversalEntries.length > 0) {
          ledgerRepo.insertEntries(reversalEntries, { inTransaction: true, now });
        }
        if (refundCny > 0) {
          reverseHourlyStatsRefund(deps.db.raw, {
            requestId,
            refundCny,
            fallbackCreatedAt: snapshot.createdAt,
            fallbackChannelId: String(row.channel_id ?? ''),
            fallbackApiKeyId: requestApiKeyId,
            fallbackRequestModel: snapshot.requestModel,
          });
        }
        }

        // --- Part 2: S4-D3 3x punitive compensation from merchant deposit (only on upheld_fraud_4x) ---
        if (decision === 'upheld_fraud_4x') {
          const baseRefund = refundCny > 0 ? refundCny : snapshot.costCny;
          const maxSingle = settings.verification.maxSingleCompensationCny;
          const maxDaily =
            settings.verification.maxDailyUserMerchantCompensationCny;

          const dayStart = getBeijingDayStartMs(now);
          const dailyCompRow = deps.db.raw
            .prepare(
              `SELECT COALESCE(SUM(compensation_cny), 0) AS total
               FROM complaints
               WHERE complainant_user_id = ?
                 AND merchant_id = ?
                 AND status = 'upheld_fraud_4x'
                 AND resolved_at >= ?`,
            )
            .get(complainantUserId, merchantId, dayStart) as
            | { total?: number }
            | undefined;
          const alreadyCompToday = roundMicroCny(
            Number(dailyCompRow?.total ?? 0),
          );

          let parsedHops: Array<{ hop?: number; merchantId?: string }> = [];
          try {
            const rawHops = JSON.parse(
              String(reqAttrRow?.billing_hops_json ?? '[]'),
            ) as unknown;
            if (Array.isArray(rawHops)) {
              parsedHops = rawHops as Array<{
                hop?: number;
                merchantId?: string;
              }>;
            }
          } catch {
            parsedHops = [];
          }

          const seenSlashMerchants = new Set<string>([merchantId]);
          const rootHopIdx =
            parsedHops.length > 0
              ? Number(
                  parsedHops[parsedHops.length - 1]?.hop ??
                    parsedHops.length - 1,
                )
              : 0;
          const slashCandidates: Array<{ merchantId: string; hop: number }> = [
            { merchantId, hop: rootHopIdx },
          ];
          // Waterfall fallback from upstream-to-downstream (hops[last - 1] down to hops[0])
          for (let i = parsedHops.length - 1; i >= 0; i -= 1) {
            const h = parsedHops[i];
            const mId =
              typeof h?.merchantId === 'string' ? h.merchantId.trim() : '';
            if (!mId || seenSlashMerchants.has(mId)) continue;
            seenSlashMerchants.add(mId);
            slashCandidates.push({
              merchantId: mId,
              hop: Number(h?.hop ?? i),
            });
          }

          const compTarget = resolveComplaintCompensationTarget({
            db: deps.db,
            effectiveOrgId,
            complainantWalletId,
          });

          let remainingToSlash = normalizeZero(
            roundMicroCny(Math.min(3 * baseRefund, maxSingle)),
          );
          let remainingDailyAward = Math.max(
            0,
            roundMicroCny(maxDaily - alreadyCompToday),
          );

          for (const candidate of slashCandidates) {
            if (remainingToSlash <= 0) break;

            const mchRow = deps.db.raw
              .prepare(
                'SELECT id, owner_user_id, deposit_balance_cny, required_deposit_cny FROM merchants WHERE id = ?',
              )
              .get(candidate.merchantId) as
              | {
                  id: string;
                  owner_user_id: string;
                  deposit_balance_cny: number;
                  required_deposit_cny: number;
                }
              | undefined;
            if (!mchRow) continue;

            const availableDeposit = Math.max(
              0,
              roundMicroCny(Number(mchRow.deposit_balance_cny ?? 0)),
            );
            const rawSlash = normalizeZero(
              roundMicroCny(Math.min(remainingToSlash, availableDeposit)),
            );
            if (rawSlash <= 0) continue;

            const userAward = normalizeZero(
              roundMicroCny(Math.min(rawSlash, remainingDailyAward)),
            );
            const platformReserve = normalizeZero(
              roundMicroCny(rawSlash - userAward),
            );

            remainingToSlash = normalizeZero(
              roundMicroCny(remainingToSlash - rawSlash),
            );
            remainingDailyAward = normalizeZero(
              roundMicroCny(remainingDailyAward - userAward),
            );

            const compEntries: InsertLedgerEntryInput[] = [
              {
                createdAt: now,
                requestId,
                accountType: 'merchant_deposit',
                accountId: candidate.merchantId,
                kind: 'deposit_slash',
                amountCny: normalizeZero(-rawSlash),
                merchantId: candidate.merchantId,
                hop: candidate.hop,
                note:
                  candidate.merchantId === merchantId
                    ? `作假实锤罚没押金 (${id})`
                    : `作假实锤连带追偿罚没转卖方押金 (${id})`,
              },
            ];

            if (userAward > 0) {
              compEntries.push({
                createdAt: now,
                requestId,
                accountType: compTarget.accountType,
                accountId: compTarget.accountId,
                kind: 'fraud_compensation',
                amountCny: userAward,
                merchantId: candidate.merchantId,
                hop: candidate.hop,
                note: `退一赔三受害用户获赔 (${id})`,
              });
              if (compTarget.targetOrgExists) {
                getOrgBillingRepository(deps.db).creditOrgCompensationInSavepoint(
                  effectiveOrgId,
                  toMicroCnyInt(userAward),
                  now,
                );
                compensationCny = normalizeZero(
                  roundMicroCny(compensationCny + userAward),
                );
              } else if (compTarget.targetWalletExists) {
                deps.db.raw
                  .prepare(
                    `UPDATE members
                     SET earned_cny = ROUND(earned_cny + ?, 6),
                         updated_at = ?
                     WHERE id = ?`,
                  )
                  .run(userAward, now, complainantWalletId);
                compensationCny = normalizeZero(
                  roundMicroCny(compensationCny + userAward),
                );
              }
            }

            if (platformReserve > 0) {
              compEntries.push({
                createdAt: now,
                requestId,
                accountType: 'platform',
                accountId: 'platform',
                kind: 'platform_adjust',
                amountCny: platformReserve,
                merchantId: candidate.merchantId,
                hop: candidate.hop,
                note: `作假罚没押金转入平台风控准备金 (${id})`,
              });
            }

            ledgerRepo.insertEntries(compEntries, { inTransaction: true, now });

            // Deduct merchant deposit and keep owner wallet locked_cny & net spendable consistent
            const newDeposit = normalizeZero(
              roundMicroCny(Math.max(0, availableDeposit - rawSlash)),
            );
            deps.db.raw
              .prepare(
                `UPDATE merchants
                 SET deposit_balance_cny = ?,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(newDeposit, now, candidate.merchantId);

            const sellerOwner = deps.identity.getUserById(mchRow.owner_user_id);
            if (sellerOwner?.walletMemberId) {
              const sellerWallet = deps.db.raw
                .prepare(
                  'SELECT earned_cny, total_cost_limit_cny, locked_cny FROM members WHERE id = ? LIMIT 1',
                )
                .get(sellerOwner.walletMemberId) as
                | {
                    earned_cny: number | null;
                    total_cost_limit_cny: number | null;
                    locked_cny: number | null;
                  }
                | undefined;

              if (sellerWallet) {
                const currentLocked = Math.max(
                  0,
                  roundMicroCny(Number(sellerWallet.locked_cny ?? 0)),
                );
                const nextLocked = Math.max(
                  0,
                  roundMicroCny(currentLocked - rawSlash),
                );
                const actualLockedReleased = normalizeZero(
                  roundMicroCny(currentLocked - nextLocked),
                );
                const rawEarned = roundMicroCny(
                  Number(sellerWallet.earned_cny ?? 0),
                );

                if (
                  sellerWallet.total_cost_limit_cny !== null &&
                  sellerWallet.total_cost_limit_cny !== undefined
                ) {
                  const rawTotal = Math.max(
                    0,
                    roundMicroCny(Number(sellerWallet.total_cost_limit_cny)),
                  );
                  const positiveEarned = Math.max(0, rawEarned);
                  const absorbFromEarned = roundMicroCny(
                    Math.min(positiveEarned, actualLockedReleased),
                  );
                  const remAfterEarned = roundMicroCny(
                    Math.max(0, actualLockedReleased - absorbFromEarned),
                  );
                  const absorbFromPrincipal = roundMicroCny(
                    Math.min(rawTotal, remAfterEarned),
                  );
                  const extraEarnedDebt = roundMicroCny(
                    Math.max(0, remAfterEarned - absorbFromPrincipal),
                  );
                  const totalEarnedDelta = normalizeZero(
                    roundMicroCny(absorbFromEarned + extraEarnedDebt),
                  );
                  const nextTotal = normalizeZero(
                    Math.max(0, roundMicroCny(rawTotal - absorbFromPrincipal)),
                  );

                  deps.db.raw
                    .prepare(
                      `UPDATE members
                       SET locked_cny = ?,
                           earned_cny = ROUND(earned_cny - ?, 6),
                           total_cost_limit_cny = ?,
                           updated_at = ?
                       WHERE id = ?`,
                    )
                    .run(
                      nextLocked,
                      totalEarnedDelta,
                      nextTotal,
                      now,
                      sellerOwner.walletMemberId,
                    );
                } else {
                  deps.db.raw
                    .prepare(
                      `UPDATE members
                       SET locked_cny = ?,
                           earned_cny = ROUND(earned_cny - ?, 6),
                           updated_at = ?
                       WHERE id = ?`,
                    )
                    .run(
                      nextLocked,
                      actualLockedReleased,
                      now,
                      sellerOwner.walletMemberId,
                    );
                }
              }
            }

            // If remaining deposit drops below 50% of threshold, auto-pause merchant's public channels
            let pausedPublicCount = 0;
            if (
              candidate.merchantId !== PLATFORM_MERCHANT_ID &&
              mchRow.required_deposit_cny > 0 &&
              newDeposit < mchRow.required_deposit_cny * 0.5
            ) {
              const pauseRes = deps.db.raw
                .prepare(
                  `UPDATE channels
                   SET enabled = 0, updated_at = ?
                   WHERE owner_merchant_id = ? AND visibility = 'public' AND enabled = 1`,
                )
                .run(now, candidate.merchantId);
              pausedPublicCount = Number(pauseRes.changes);
              merchantDepositAutoPaused = true;
            }
            if (
              candidate.merchantId !== PLATFORM_MERCHANT_ID &&
              mchRow.required_deposit_cny > 0 &&
              newDeposit < mchRow.required_deposit_cny
            ) {
              const mchMeta = deps.identity.getMerchantById(candidate.merchantId);
              shortfallAlerts.push({
                merchantId: candidate.merchantId,
                merchantName: mchMeta?.name,
                depositBalanceCny: newDeposit,
                requiredDepositCny: mchRow.required_deposit_cny,
                pausedChannelCount: pausedPublicCount,
                reason: '客诉仲裁罚没保证金',
              });
            }
          }
        }

        // Record reputation event
        const penalty = decision === 'upheld_fraud_4x' ? 25 : 5;
        deps.db.raw
          .prepare(
            `INSERT INTO reputation_events (
              id, created_at, merchant_id, channel_id, event_type,
              penalty_points, ref_id, summary
            ) VALUES (?, ?, ?, ?, 'complaint_upheld', ?, ?, ?)`,
          )
          .run(
            `rep_${crypto.randomBytes(6).toString('hex')}`,
            now,
            merchantId,
            channelId,
            penalty,
            id,
            decision === 'upheld_fraud_4x'
              ? `客诉仲裁实锤作假（退一赔三，扣分 -${penalty}）`
              : `客诉仲裁质量瑕疵退单（扣分 -${penalty}）`,
          );

        deps.db.raw
          .prepare(
            `UPDATE complaints
             SET refund_cny = ?,
                 compensation_cny = ?
             WHERE id = ?`,
          )
          .run(refundCny, compensationCny, id);
      }

      return 'ok' as const;
    });

    if (resolveOutcome === 'already_resolved') {
      return c.json(
        { error: 'already_resolved', message: '该客诉工单已仲裁结案' },
        409,
      );
    }

    if (decision !== 'rejected') {
      recalculateChannelAndMerchantReputation(deps.db, deps.repo, channelId, now);
    }
    deps.db.bumpMembersVersion();
    deps.db.invalidateMerchantCache();
    deps.repo.invalidateCaches();

    for (const alertItem of shortfallAlerts) {
      notifyMerchantDepositShortfall(deps.notifier, alertItem, now);
    }

    deps.db.flushGroupCommit({ rethrow: true });

    const updatedRow = deps.db.raw
      .prepare(
        `SELECT cmp.*, u.username AS complainant_username, m.name AS merchant_name, ch.name AS channel_name
         FROM complaints cmp
         LEFT JOIN users u ON u.id = cmp.complainant_user_id
         LEFT JOIN merchants m ON m.id = cmp.merchant_id
         LEFT JOIN channels ch ON ch.id = cmp.channel_id
         WHERE cmp.id = ?`,
      )
      .get(id) as Record<string, unknown>;

    return c.json({
      ok: true,
      complaint: mapComplaintRow(updatedRow, { sanitizeInternal: false }),
      refundCny,
      compensationCny,
      merchantDepositAutoPaused,
    });
  });

  return router;
}
