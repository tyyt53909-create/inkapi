import type { AlertNotifier } from './notifier.js';
import type { ChannelSourceType } from '../db/repositories.js';

export interface MerchantApplicationPendingAlertInput {
  id: string;
  userId: string;
  proposedName: string;
  applicantUsername?: string | null;
  plannedSourceTypes?: ChannelSourceType[];
  intro?: string;
}

export interface MerchantDepositShortfallAlertInput {
  merchantId: string;
  merchantName?: string;
  depositBalanceCny: number;
  requiredDepositCny: number;
  pausedChannelCount?: number;
  reason?: string;
}

export interface ChannelInflationPausedAlertInput {
  channelId: string;
  channelName?: string;
  merchantId?: string;
  merchantName?: string;
  strikeCount?: number;
  driftPct?: number;
  reason?: string;
}

export interface MerchantSuspendedCascadeAlertInput {
  merchantId: string;
  merchantName?: string;
  disabledChannelCount?: number;
  affectedResaleCount?: number;
  reason?: string;
}

function formatCny2(v: number): string {
  return Number.isFinite(v) ? v.toFixed(2) : '0.00';
}

export function notifyMerchantApplicationPending(
  notifier: AlertNotifier | undefined | null,
  app: MerchantApplicationPendingAlertInput,
  now?: number,
): boolean {
  if (!notifier) return false;
  const applicant = app.applicantUsername?.trim() || app.userId;
  const typesText =
    app.plannedSourceTypes && app.plannedSourceTypes.length > 0
      ? app.plannedSourceTypes.join('、')
      : '未指定';

  return notifier.notify(
    {
      event: 'channel_risk_warning',
      dedupeKey: `mch_app:${app.id}`,
      title: '新商家入驻申请待审核',
      message: `用户「${applicant}」提交了商家入驻申请「${app.proposedName}」（计划供给类型：${typesText}），请前往运营台及时审核。`,
      details: {
        kind: 'merchant_application_pending',
        applicationId: app.id,
        userId: app.userId,
        applicantUsername: app.applicantUsername ?? null,
        proposedName: app.proposedName,
        plannedSourceTypes: app.plannedSourceTypes ?? [],
        intro: app.intro ?? '',
      },
    },
    now,
  );
}

export function notifyMerchantDepositShortfall(
  notifier: AlertNotifier | undefined | null,
  info: MerchantDepositShortfallAlertInput,
  now?: number,
): boolean {
  if (!notifier) return false;
  const label = info.merchantName?.trim()
    ? `${info.merchantName.trim()} (${info.merchantId})`
    : info.merchantId;
  const pausedSuffix =
    typeof info.pausedChannelCount === 'number' && info.pausedChannelCount > 0
      ? `，已自动暂停 ${info.pausedChannelCount} 条公开渠道`
      : '';
  const reasonSuffix = info.reason?.trim() ? `；原因：${info.reason.trim()}` : '';

  return notifier.notify(
    {
      event: 'quota_guard',
      dedupeKey: `mch_dep_low:${info.merchantId}`,
      title: '商家保证金不足预警',
      message: `商家 ${label} 当前保证金余额 ¥${formatCny2(info.depositBalanceCny)} 低于最低要求 ¥${formatCny2(info.requiredDepositCny)}${pausedSuffix}${reasonSuffix}。`,
      details: {
        kind: 'merchant_deposit_shortfall',
        merchantId: info.merchantId,
        merchantName: info.merchantName ?? '',
        depositBalanceCny: info.depositBalanceCny,
        requiredDepositCny: info.requiredDepositCny,
        shortfallCny: Math.max(
          0,
          Math.round((info.requiredDepositCny - info.depositBalanceCny) * 1_000_000) /
            1_000_000,
        ),
        pausedChannelCount: info.pausedChannelCount ?? 0,
        reason: info.reason ?? '',
      },
    },
    now,
  );
}

export function notifyChannelInflationPaused(
  notifier: AlertNotifier | undefined | null,
  info: ChannelInflationPausedAlertInput,
  now?: number,
): boolean {
  if (!notifier) return false;
  const chLabel = info.channelName?.trim()
    ? `${info.channelName.trim()} (${info.channelId})`
    : info.channelId;
  const parts: string[] = [`渠道 ${chLabel} 因 Token 虚报风控触发自动暂停`];
  if (typeof info.strikeCount === 'number') {
    parts.push(`近 1 小时累计虚报 ${info.strikeCount} 次`);
  }
  if (typeof info.driftPct === 'number') {
    parts.push(`偏差率 +${info.driftPct.toFixed(1)}%`);
  }
  if (info.reason?.trim()) {
    parts.push(info.reason.trim());
  }

  return notifier.notify(
    {
      event: 'channel_quarantined',
      dedupeKey: `ch_inflation_pause:${info.channelId}`,
      title: '渠道 Token 虚报自动暂停',
      message: `${parts.join('，')}。请核查上游计费真实性后决定是否恢复。`,
      details: {
        kind: 'channel_inflation_paused',
        channelId: info.channelId,
        channelName: info.channelName ?? '',
        merchantId: info.merchantId ?? '',
        merchantName: info.merchantName ?? '',
        strikeCount: info.strikeCount ?? null,
        driftPct: info.driftPct ?? null,
        reason: info.reason ?? '',
      },
    },
    now,
  );
}

export function notifyMerchantSuspendedCascade(
  notifier: AlertNotifier | undefined | null,
  info: MerchantSuspendedCascadeAlertInput,
  now?: number,
): boolean {
  if (!notifier) return false;
  const label = info.merchantName?.trim()
    ? `${info.merchantName.trim()} (${info.merchantId})`
    : info.merchantId;
  const disabled = info.disabledChannelCount ?? 0;
  const resale = info.affectedResaleCount ?? 0;
  const reasonSuffix = info.reason?.trim() ? `（原因：${info.reason.trim()}）` : '';

  return notifier.notify(
    {
      event: 'channel_risk_warning',
      dedupeKey: `mch_suspended:${info.merchantId}`,
      title: '商家停用级联熔断通知',
      message: `商家 ${label} 已被停用${reasonSuffix}，已下线直营渠道 ${disabled} 条，级联熔断下游转卖渠道 ${resale} 条。`,
      details: {
        kind: 'merchant_suspended_cascade',
        merchantId: info.merchantId,
        merchantName: info.merchantName ?? '',
        disabledChannelCount: disabled,
        affectedResaleCount: resale,
        reason: info.reason ?? '',
      },
    },
    now,
  );
}

export class MarketplaceAlertService {
  constructor(private readonly notifier?: AlertNotifier | null) {}

  public merchantApplicationPending(
    app: MerchantApplicationPendingAlertInput,
    now?: number,
  ): boolean {
    return notifyMerchantApplicationPending(this.notifier, app, now);
  }

  public merchantDepositShortfall(
    info: MerchantDepositShortfallAlertInput,
    now?: number,
  ): boolean {
    return notifyMerchantDepositShortfall(this.notifier, info, now);
  }

  public channelInflationPaused(
    info: ChannelInflationPausedAlertInput,
    now?: number,
  ): boolean {
    return notifyChannelInflationPaused(this.notifier, info, now);
  }

  public merchantSuspendedCascade(
    info: MerchantSuspendedCascadeAlertInput,
    now?: number,
  ): boolean {
    return notifyMerchantSuspendedCascade(this.notifier, info, now);
  }
}
