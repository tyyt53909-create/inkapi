import type { ChannelRecord } from '../../db/repositories.js';
import { classifySubscriptionError } from '../ban-detector.js';
import type { ProxyDeps } from './headers.js';
import { resolveSubscriptionOutageGroupKey } from './routing-phase.js';
import { resolvePlatformNotifier } from './upstream-error-redact.js';

export function handleSubscriptionRelayUpstreamError(params: {
  channel: ChannelRecord;
  statusCode: number;
  headers: Headers;
  errText: string;
  summary: string;
  allChannels: readonly ChannelRecord[];
  deps: Pick<ProxyDeps, 'repo' | 'runtime' | 'notifier'>;
}): boolean {
  const { channel, statusCode, headers, errText, summary, allChannels, deps } =
    params;

  if (channel.sourceType !== 'subscription_relay') {
    return false;
  }

  const ban = classifySubscriptionError({
    statusCode,
    bodyText: errText,
    headers,
  });

  if (ban.level === 'quarantined') {
    const groupKey = resolveSubscriptionOutageGroupKey(channel);
    const totalEnabledInGroup = allChannels.filter(
      (ch) =>
        !ch.upstreamChannelId &&
        ch.enabled &&
        ch.sourceType === 'subscription_relay' &&
        (ch.healthStatus !== 'quarantined' || ch.id === channel.id) &&
        resolveSubscriptionOutageGroupKey(ch) === groupKey,
    ).length;
    const decision = deps.runtime.outageTracker.evaluateQuarantineDecision({
      groupKey,
      channelId: channel.id,
      totalEnabledInGroup,
    });

    if (decision.allowQuarantine) {
      deps.repo.quarantineChannel(channel.id, `${ban.code}: ${ban.reason}`);
      deps.runtime.evictStickyForChannel(channel.id);
      resolvePlatformNotifier(deps.notifier, channel.id)?.notify({
        event: 'channel_quarantined',
        title: `订阅渠道已隔离（${channel.name}）`,
        message: `${ban.reason}（${summary}），已持久化移入小黑屋并无感切源。`,
        dedupeKey: `channel_quarantined:${channel.id}`,
        details: {
          channelId: channel.id,
          channelName: channel.name,
          code: ban.code,
          statusCode,
        },
      });
    } else {
      deps.runtime.markFailure(channel.id, {
        statusCode,
        error: `疑似上游全局故障保护性冷却: ${summary}`,
        retryAfterMs: decision.fallbackCooldownMs,
      });
      resolvePlatformNotifier(deps.notifier, channel.id)?.notify({
        event: 'upstream_outage',
        title: `疑似上游全局故障（${groupKey}）`,
        message: `同组 ${decision.affectedCount}/${totalEnabledInGroup} 个订阅渠道短时触发鉴权/封禁异常，已降级为 15 分钟冷却避免误封全池。`,
        dedupeKey: `upstream_outage:${groupKey}`,
        details: {
          groupKey,
          affectedCount: decision.affectedCount,
          totalEnabledInGroup,
          channelId: channel.id,
          statusCode,
        },
      });
    }
    return true;
  }

  if (ban.level === 'risk_probation') {
    const strikes = deps.runtime.outageTracker.recordRiskStrike(channel.id);
    const probationMs = ban.recommendedCooldownMs ?? 60 * 60_000;
    if (strikes >= 2 || ban.code === 'waf_challenge') {
      deps.runtime.setRiskProbation(channel.id, probationMs);
      deps.runtime.markFailure(channel.id, {
        statusCode,
        error: ban.reason,
        retryAfterMs: probationMs,
      });
      resolvePlatformNotifier(deps.notifier, channel.id)?.notify({
        event: 'channel_risk_warning',
        title: `订阅渠道进入风控观察（${channel.name}）`,
        message: `${ban.reason}（15 分钟内第 ${strikes} 次），已执行 60 分钟冷却并将并发上限压至 1。`,
        dedupeKey: `channel_risk_warning:${channel.id}`,
        details: {
          channelId: channel.id,
          channelName: channel.name,
          code: ban.code,
          strikes,
          statusCode,
        },
      });
    } else {
      deps.runtime.markFailure(channel.id, {
        statusCode,
        error: ban.reason,
      });
      resolvePlatformNotifier(deps.notifier, channel.id)?.notify({
        event: 'channel_risk_warning',
        title: `订阅渠道风控预警（${channel.name}）`,
        message: `${ban.reason}（首次触发，已切源避让）。`,
        dedupeKey: `channel_risk_warning:${channel.id}:1`,
        details: {
          channelId: channel.id,
          channelName: channel.name,
          code: ban.code,
          strikes,
          statusCode,
        },
      });
    }
    return true;
  }

  return false;
}
