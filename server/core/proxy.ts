import type { Context } from 'hono';
import type { ApiKeyRecord } from '../db/repositories.js';
import {
  DEFAULT_MODERATION_PIPELINE,
  extractModerationOutputText,
} from './moderation.js';
import type { ChannelProtocol } from './presets.js';
import { executeUpstreamAttemptLoop } from './proxy/attempt-loop.js';
import { authenticateAndPrepareProxyRequest } from './proxy/auth-budget.js';
import { formatProtocolError, type ProxyDeps } from './proxy/headers.js';
import { prepareRouteAndConsumeRpm } from './proxy/routing-phase.js';

export type { ProxyDeps, ProxyLogEntry } from './proxy/headers.js';
export {
  extractClientApiKey,
  formatProtocolError,
} from './proxy/headers.js';
export type { RequestInputScanResult } from './proxy/input-scan.js';
export { scanRequestInput } from './proxy/input-scan.js';
export {
  estimateMinInputCostCny,
  estimatePendingCostCny,
  resolveMaxEligibleCompoundMultiplier,
  resolveMinEligibleCompoundMultiplier,
} from './proxy/auth-budget.js';

function withExtraHeaders(
  resp: Response,
  extra: Record<string, string>,
): Response {
  try {
    for (const [k, v] of Object.entries(extra)) {
      resp.headers.set(k, v);
    }
    return resp;
  } catch {
    const headers = new Headers(resp.headers);
    for (const [k, v] of Object.entries(extra)) {
      headers.set(k, v);
    }
    return new Response(resp.body, {
      status: resp.status,
      statusText: resp.statusText,
      headers,
    });
  }
}

export async function handleProxyRequest(
  c: Context,
  clientProtocol: ChannelProtocol,
  deps: ProxyDeps,
  verifiedApiKey?: ApiKeyRecord,
): Promise<Response> {
  const prep = await authenticateAndPrepareProxyRequest(
    c,
    clientProtocol,
    deps,
    verifiedApiKey,
  );
  if (!prep.ok) {
    return withExtraHeaders(prep.response, { 'x-trace-id': prep.traceId });
  }

  const { ctx } = prep;
  let streamOwnsKeySlot = false;
  let reservationHandedOff = false;

  try {
    const routed = prepareRouteAndConsumeRpm({
      c,
      clientProtocol,
      deps,
      ctx,
    });
    if (!routed.ok) {
      return withExtraHeaders(routed.response, { 'x-trace-id': ctx.traceId });
    }

    let upstreamResp = await executeUpstreamAttemptLoop({
      c,
      clientProtocol,
      deps,
      ctx,
      fingerprint: routed.route.fingerprint,
      plan: routed.route.plan,
      routeGroupName: routed.route.routeGroupName,
      pinnedChannelName: routed.route.pinnedChannelName,
      reservationId: ctx.reservationId,
      releasePendingReservation: ctx.releasePendingReservation,
      onHandoffToStream: () => {
        streamOwnsKeySlot = true;
        reservationHandedOff = true;
      },
    });

    let moderationFlagged = Boolean(ctx.moderationFlagged);
    const moderationPipeline = deps.moderation ?? DEFAULT_MODERATION_PIPELINE;
    if (
      !ctx.isStream &&
      upstreamResp.status >= 200 &&
      upstreamResp.status < 300 &&
      moderationPipeline.hasActiveEvaluators('post_response', ctx.settings.moderation)
    ) {
      const contentType = upstreamResp.headers.get('content-type') ?? '';
      if (contentType.toLowerCase().includes('application/json')) {
        const clonedText = await upstreamResp.clone().text().catch(() => '');
        let parsedPayload: unknown = null;
        try {
          parsedPayload = clonedText ? JSON.parse(clonedText) : null;
        } catch {
          parsedPayload = null;
        }
        const outputText = extractModerationOutputText(
          parsedPayload,
          ctx.settings.moderation.maxScanChars,
        );
        const postDecision = await moderationPipeline.evaluate(
          {
            stage: 'post_response',
            requestId: ctx.requestId,
            traceId: ctx.traceId,
            clientProtocol,
            requestModel: ctx.requestModel,
            apiKeyId: ctx.apiKeyRecord.id,
            ownerUserId: ctx.apiKeyRecord.ownerUserId ?? null,
            memberId: ctx.member?.id ?? ctx.apiKeyRecord.memberId ?? null,
            orgId: ctx.apiKeyRecord.orgId ?? null,
            isStream: false,
            text: outputText,
            rawBody:
              parsedPayload && typeof parsedPayload === 'object'
                ? (parsedPayload as Record<string, unknown>)
                : undefined,
            now: Date.now(),
          },
          ctx.settings.moderation,
        );
        if (postDecision.action === 'block') {
          const reason =
            postDecision.reason || ctx.settings.moderation.blockMessage;
          deps.db.recordSecurityAudit({
            actorUserId: ctx.apiKeyRecord.ownerUserId ?? null,
            action: 'moderation_blocked',
            targetType: 'api_key',
            targetId: ctx.apiKeyRecord.id,
            details: {
              stage: 'post_response',
              hookName: postDecision.hookName,
              category: postDecision.category,
              protocol: clientProtocol,
              model: ctx.requestModel,
              requestId: ctx.requestId,
            },
          });
          upstreamResp = formatProtocolError(
            clientProtocol,
            postDecision.statusCode,
            'content_policy_violation',
            reason,
            { 'x-flash-studio-moderation': 'blocked' },
          );
          moderationFlagged = false;
        } else if (postDecision.action === 'audit') {
          moderationFlagged = true;
          deps.db.recordSecurityAudit({
            actorUserId: ctx.apiKeyRecord.ownerUserId ?? null,
            action: 'moderation_flagged',
            targetType: 'api_key',
            targetId: ctx.apiKeyRecord.id,
            details: {
              stage: 'post_response',
              hookName: postDecision.hookName,
              category: postDecision.category,
              protocol: clientProtocol,
              model: ctx.requestModel,
              requestId: ctx.requestId,
            },
          });
        }
      }
    }

    const extraHeaders: Record<string, string> = { 'x-trace-id': ctx.traceId };
    if (moderationFlagged) {
      extraHeaders['x-flash-studio-moderation'] = 'flagged';
    }
    return withExtraHeaders(upstreamResp, extraHeaders);
  } finally {
    if (!streamOwnsKeySlot) {
      ctx.releaseKeySlot();
    }
    if (!reservationHandedOff) {
      ctx.releasePendingReservation();
    }
  }
}
