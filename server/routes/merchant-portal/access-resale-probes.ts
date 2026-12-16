import type { Hono } from 'hono';
import { roundMicroCny } from '../../core/billing-chain.js';
import type { ProbeVerdict } from '../../core/mystery-shopper.js';
import { maskId } from '../../db/merchant-portal-repo.js';
import { toPlainArray } from '../../db/sqlite.js';
import { createIpFailureLimiter } from '../auth.js';
import {
  handleAddChannelTeamGrant,
  handleCreateChannelInvites,
  handleUpdateChannelInvite,
} from '../channels.js';
import type { ComplaintReasonCode, ComplaintStatus } from '../complaints.js';
import {
  normalizeZero,
  safeParseObject,
  type MerchantComplaintView,
  type MerchantPortalRouteDeps,
  type MerchantPortalRouteHelpers,
} from './overview-deposit.js';

export function registerMerchantAccessResaleProbesRoutes(
  router: Hono,
  deps: MerchantPortalRouteDeps,
  helpers: MerchantPortalRouteHelpers,
): void {
  const { portalRepo, resolveOwnedMerchant, getOwnedChannelOr404 } = helpers;
  const teamGrantLimiter = createIpFailureLimiter(60_000, 20, 4_096);

  // --- Team Grants & Channel Invites ---

  router.get('/channels/:id/access', (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const id = c.req.param('id');
    const channel = getOwnedChannelOr404(resolved.merchant, id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    return c.json(portalRepo.listChannelAccess(id));
  });

  router.post('/channels/:id/team-grants', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const id = c.req.param('id');
    const channel = getOwnedChannelOr404(resolved.merchant, id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const sessionUser = c.get('user')!;
    const now = Date.now();
    const limitState = teamGrantLimiter.checkBlocked(sessionUser.id, now);
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        {
          error: 'too_many_attempts',
          message: `团队授权查询/添加过于频繁，请 ${limitState.retryAfterSec} 秒后重试`,
        },
        429,
      );
    }
    teamGrantLimiter.recordFailure(sessionUser.id, now);
    return handleAddChannelTeamGrant(c, portalRepo, id, sessionUser.id);
  });

  router.delete('/channels/:id/team-grants/:grantId', (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const id = c.req.param('id');
    const grantId = c.req.param('grantId');
    const channel = getOwnedChannelOr404(resolved.merchant, id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const deleted = portalRepo.removeTeamGrant(id, grantId);
    if (!deleted) {
      return c.json({ error: 'not_found', message: '授权记录不存在' }, 404);
    }
    return c.json({ ok: true });
  });

  router.post('/channels/:id/invites', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const id = c.req.param('id');
    const channel = getOwnedChannelOr404(resolved.merchant, id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    return handleCreateChannelInvites(c, portalRepo, id, resolved.merchant.id);
  });

  router.patch('/channels/:id/invites/:inviteId', async (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const id = c.req.param('id');
    const inviteId = c.req.param('inviteId');
    const channel = getOwnedChannelOr404(resolved.merchant, id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    return handleUpdateChannelInvite(c, portalRepo, id, inviteId);
  });

  router.delete('/channels/:id/invites/:inviteId', (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const id = c.req.param('id');
    const inviteId = c.req.param('inviteId');
    const channel = getOwnedChannelOr404(resolved.merchant, id);
    if (!channel) {
      return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
    }
    const deleted = portalRepo.deleteChannelInvite(id, inviteId);
    if (!deleted) {
      return c.json({ error: 'not_found', message: '渠道邀请码不存在' }, 404);
    }
    return c.json({ ok: true });
  });

  // --- Resale Catalog ---

  router.get('/resale-catalog', (c) => {
    if (!deps.db.getSystemSettings().featureFlags.multiHopResale) {
      return c.json(
        {
          error: 'feature_disabled',
          message: '多跳转卖功能当前未开启',
        },
        403,
      );
    }
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const items = portalRepo.listResaleCatalogForMerchant(
      resolved.merchant.id,
      deps.repo,
    );
    return c.json({ items });
  });

  // --- Probes & Masked Complaints ---

  router.get('/probes', (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const merchant = resolved.merchant;
    const channelId = c.req.query('channelId')?.trim() || undefined;
    if (channelId) {
      const ownedCh = getOwnedChannelOr404(merchant, channelId);
      if (!ownedCh) {
        return c.json({ error: 'not_found', message: '渠道不存在' }, 404);
      }
    }

    const rawVerdict = c.req.query('verdict')?.trim() || undefined;
    const validVerdicts = new Set<ProbeVerdict>([
      'pass',
      'borderline',
      'fail',
      'network_error',
    ]);
    const verdict =
      rawVerdict && validVerdicts.has(rawVerdict as ProbeVerdict)
        ? (rawVerdict as ProbeVerdict)
        : undefined;
    const limit = Math.min(
      Math.max(Number(c.req.query('limit') ?? 50) || 50, 1),
      200,
    );
    const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0);

    if (deps.mysteryShopper) {
      const listed = deps.mysteryShopper.listProbes({
        merchantId: merchant.id,
        channelId,
        verdict,
        limit,
        offset,
      });
      return c.json(listed);
    }

    const where: string[] = ['p.merchant_id = ?'];
    const params: Array<string | number> = [merchant.id];
    if (channelId) {
      where.push('p.channel_id = ?');
      params.push(channelId);
    }
    if (verdict) {
      where.push('p.verdict = ?');
      params.push(verdict);
    }
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const cntRow = deps.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM verification_probes p ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined;
    const rows = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT p.*, ch.name AS channel_name
           FROM verification_probes p
           LEFT JOIN channels ch ON ch.id = p.channel_id
           ${whereSql}
           ORDER BY p.created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as Array<Record<string, unknown>>,
    );
    const items = rows.map((r) => ({
      id: String(r.id),
      createdAt: Number(r.created_at),
      channelId: String(r.channel_id),
      channelName: r.channel_name ? String(r.channel_name) : null,
      merchantId: String(r.merchant_id),
      merchantName: merchant.name,
      triggerType: String(r.trigger_type),
      suiteMask: String(r.suite_mask),
      targetModel: String(r.target_model),
      verdict: String(r.verdict),
      score: Number(r.score ?? 0),
      ttftMs:
        r.ttft_ms !== null && r.ttft_ms !== undefined ? Number(r.ttft_ms) : null,
      tpotMs:
        r.tpot_ms !== null && r.tpot_ms !== undefined ? Number(r.tpot_ms) : null,
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      probeCostCny: normalizeZero(roundMicroCny(Number(r.probe_cost_cny ?? 0))),
      evidence: safeParseObject(r.evidence_json),
    }));
    return c.json({ items, total: Number(cntRow?.cnt ?? 0) });
  });

  router.get('/complaints', (c) => {
    const resolved = resolveOwnedMerchant(c);
    if (!resolved.ok) {
      return c.json(
        { error: resolved.error, message: resolved.message },
        resolved.status,
      );
    }
    const merchant = resolved.merchant;
    const limit = Math.min(
      Math.max(Number(c.req.query('limit') ?? 50) || 50, 1),
      200,
    );
    const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0);

    const cntRow = deps.db.raw
      .prepare('SELECT COUNT(*) AS cnt FROM complaints WHERE merchant_id = ?')
      .get(merchant.id) as { cnt?: number } | undefined;

    const rows = toPlainArray(
      deps.db.raw
        .prepare(
          `SELECT cmp.*, ch.name AS channel_name
           FROM complaints cmp
           LEFT JOIN channels ch ON ch.id = cmp.channel_id
           WHERE cmp.merchant_id = ?
           ORDER BY CASE WHEN cmp.status = 'open' THEN 0 ELSE 1 END, cmp.created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(merchant.id, limit, offset) as Array<Record<string, unknown>>,
    );

    const items: MerchantComplaintView[] = rows.map((row) => ({
      id: String(row.id),
      createdAt: Number(row.created_at),
      requestId: String(row.request_id),
      complainantMasked: maskId(String(row.complainant_user_id ?? '')),
      channelId: String(row.channel_id),
      channelName: row.channel_name ? String(row.channel_name) : null,
      reasonCode: String(row.reason_code) as ComplaintReasonCode,
      userEvidence: String(row.user_evidence ?? ''),
      requestSnapshot: safeParseObject(row.request_snapshot_json),
      status: String(row.status) as ComplaintStatus,
      resolvedAt:
        row.resolved_at !== null && row.resolved_at !== undefined
          ? Number(row.resolved_at)
          : null,
      resolutionNote: String(row.resolution_note ?? ''),
      refundCny: normalizeZero(roundMicroCny(Number(row.refund_cny ?? 0))),
      compensationCny: normalizeZero(
        roundMicroCny(Number(row.compensation_cny ?? 0)),
      ),
    }));

    return c.json({ items, total: Number(cntRow?.cnt ?? 0) });
  });
}
