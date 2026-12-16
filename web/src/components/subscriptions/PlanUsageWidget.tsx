import { Clock, Moon, RefreshCw, ShieldCheck, Zap } from 'lucide-react';
import { useState } from 'react';
import {
  updateSubscriptionAutoFallback,
  type OffPeakWindowStatusView,
  type SubscriptionUsageDetailView,
} from '../../api/subscriptions-api';
import { useI18n, type TranslateFn } from '../../i18n';
import { ToggleSwitch } from '../UiPrimitives';

function formatCreditsFromMicro(microCny: number): string {
  const credits = Math.max(0, Math.round(microCny)) / 10_000;
  if (credits >= 1000) {
    return credits.toLocaleString('en-US', { maximumFractionDigits: 1 });
  }
  return Number.isInteger(credits) ? String(credits) : credits.toFixed(1);
}

function formatCnyFromMicro(microCny: number): string {
  const cny = Math.max(0, Math.round(microCny)) / 1_000_000;
  return cny < 0.01 && cny > 0 ? `¥${cny.toFixed(4)}` : `¥${cny.toFixed(2)}`;
}

function formatMinutesLabel(minutes: number, t: TranslateFn): string {
  if (minutes <= 0) return t('plansWidget.lessThanOneMin');
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return t('plansWidget.minutesOnly', { m });
  if (m === 0) return t('plansWidget.hoursOnly', { h });
  return t('plansWidget.hoursMinutes', { h, m });
}

function MeterBar(props: {
  label: string;
  usedMicroCny: number;
  limitMicroCny: number;
  percent: number;
  hint?: string;
  isLimiting?: boolean;
}) {
  const t = useI18n().t;
  const safePct = Math.max(0, Math.min(100, props.percent));
  const barColor =
    safePct >= 95
      ? 'var(--danger)'
      : safePct >= 80
        ? 'var(--warn)'
        : 'var(--accent)';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          gap: 8,
          fontSize: 13,
        }}
      >
        <span style={{ color: 'var(--fg)', fontWeight: 500 }}>
          {props.label}
          {props.isLimiting && safePct >= 80 && (
            <span
              className="pill pill-warn"
              style={{ marginLeft: 8, fontSize: 11, padding: '1px 7px' }}
            >
              {t('plansWidget.bottleneckBadge')}
            </span>
          )}
        </span>
        <span className="tabular" style={{ color: 'var(--fg-2)', fontSize: 12 }}>
          {t('plansWidget.usedOfLimit', {
            used: formatCreditsFromMicro(props.usedMicroCny),
            limit: formatCreditsFromMicro(props.limitMicroCny),
            cny: formatCnyFromMicro(props.limitMicroCny),
          })}
        </span>
      </div>
      <div
        style={{
          height: 7,
          borderRadius: 'var(--radius-pill)',
          background: 'var(--chart-track)',
          overflow: 'hidden',
        }}
        role="progressbar"
        aria-valuenow={Math.round(safePct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={props.label}
      >
        <div
          style={{
            width: `${safePct}%`,
            height: '100%',
            borderRadius: 'var(--radius-pill)',
            background: barColor,
            transition: 'width 320ms var(--ease-silk)',
          }}
        />
      </div>
      {props.hint && (
        <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{props.hint}</div>
      )}
    </div>
  );
}

export interface PlanUsageWidgetProps {
  detail: SubscriptionUsageDetailView | null;
  offPeak?: OffPeakWindowStatusView | null;
  walletSpendableCredits?: number | null;
  onRefresh?: () => void;
  onPolicyChanged?: (nextAutoFallback: boolean) => void;
  refreshing?: boolean;
}

export function PlanUsageWidget(props: PlanUsageWidgetProps) {
  const { isEn, t } = useI18n();
  const { detail, offPeak, walletSpendableCredits } = props;
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);

  const handleToggleFallback = async (next: boolean) => {
    if (!detail || savingPolicy) return;
    setSavingPolicy(true);
    setPolicyError(null);
    try {
      await updateSubscriptionAutoFallback(next);
      props.onPolicyChanged?.(next);
    } catch (err) {
      setPolicyError(
        err instanceof Error ? err.message : t('plansWidget.updatePolicyFailed'),
      );
    } finally {
      setSavingPolicy(false);
    }
  };

  if (!detail) {
    return (
      <section
        style={{
          background: 'var(--page-sheet)',
          border: '1px solid var(--border-soft)',
          borderRadius: 'var(--radius-lg)',
          padding: '18px 20px',
          boxShadow: 'var(--elev-card)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <span
            style={{
              fontFamily: 'var(--font-display)',
              fontSize: 16,
              fontWeight: 600,
              color: 'var(--fg)',
            }}
          >
            {t('plansWidget.title')}
          </span>
          <span className="pill pill-neutral">{t('plansWidget.noPlanTitle')}</span>
        </div>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.6 }}>
          {t('plansWidget.noPlanDesc')}
        </p>
      </section>
    );
  }

  const nextReleaseMin =
    detail.usage.nextWindow5hReleaseAtMs !== null
      ? Math.max(
          1,
          Math.ceil(
            (detail.usage.nextWindow5hReleaseAtMs - detail.usage.asOfMs) /
              60_000,
          ),
        )
      : null;

  return (
    <section
      style={{
        background: 'var(--page-sheet)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius-lg)',
        padding: '20px 22px',
        boxShadow: 'var(--elev-card)',
        display: 'flex',
        flexDirection: 'column',
        gap: 16,
      }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Zap size={16} color="var(--accent)" />
            <h3
              style={{
                margin: 0,
                fontFamily: 'var(--font-display)',
                fontSize: 17,
                fontWeight: 600,
                color: 'var(--fg)',
              }}
            >
              {detail.plan.name}
            </h3>
            <span className="pill pill-success">
              <span className="pill-dot" />
              {isEn
                ? `${detail.remainingDays} days left`
                : `剩余 ${detail.remainingDays} 天`}
            </span>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
            {isEn ? 'Available right now: ' : '当前立即可用额度 '}
            <strong className="tabular" style={{ color: 'var(--fg)' }}>
              {formatCreditsFromMicro(detail.planRemainingMicroCny)}{' '}
              {t('common.creditsUnit')}
            </strong>
            {isEn
              ? ' · Economy pool first with automatic high-speed official fallback'
              : ' · 优先调度经济池，异常自动回退官方高速池'}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {offPeak && (
            <span
              className={`pill ${offPeak.isOffPeak ? 'pill-success' : 'pill-neutral'}`}
              title={isEn ? t('pricing.offPeak.rule') : offPeak.nonStackingRule}
            >
              <Moon size={12} />
              {offPeak.isOffPeak
                ? isEn
                  ? `Off-Peak 50% Off · ${formatMinutesLabel(offPeak.remainingOffPeakMinutes, t)} left`
                  : `谷时 5 折进行中 · 剩 ${formatMinutesLabel(offPeak.remainingOffPeakMinutes, t)}`
                : isEn
                  ? `Off-Peak in ${formatMinutesLabel(offPeak.minutesUntilNextOffPeak, t)}`
                  : `距谷时 5 折 ${formatMinutesLabel(offPeak.minutesUntilNextOffPeak, t)}`}
            </span>
          )}
          {props.onRefresh && (
            <button
              type="button"
              className="btn btn-secondary"
              style={{ padding: '5px 10px', fontSize: 12 }}
              onClick={props.onRefresh}
              disabled={props.refreshing}
            >
              <RefreshCw size={13} />
              {t('common.refresh')}
            </button>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {detail.plan.window5hEnabled !== false && (
          <MeterBar
            label={t('plansWidget.window5hLabel')}
            usedMicroCny={
              detail.usage.window5hSpentMicroCny + detail.pendingPlanMicroCny
            }
            limitMicroCny={detail.plan.window5hMicroCny}
            percent={detail.window5hPercent}
            isLimiting={detail.limitingWindow === 'window_5h'}
            hint={
              nextReleaseMin !== null
                ? t('plansWidget.resetsIn', {
                    time: formatMinutesLabel(nextReleaseMin, t),
                  })
                : isEn
                  ? '5-minute bucket rolling window · Full quota available'
                  : '5 分钟分桶滚动计算 · 当前 5 小时窗口满额可用'
            }
          />
        )}
        {detail.plan.dailyLimitEnabled !== false && (
          <MeterBar
            label={t('plansWidget.dailyLabel')}
            usedMicroCny={
              detail.usage.dailySpentMicroCny + detail.pendingPlanMicroCny
            }
            limitMicroCny={detail.plan.dailyLimitMicroCny}
            percent={detail.dailyPercent}
            isLimiting={detail.limitingWindow === 'daily'}
          />
        )}
        {detail.plan.monthlyLimitEnabled !== false && (
          <MeterBar
            label={t('plansWidget.monthlyLabel')}
            usedMicroCny={
              detail.usage.monthlySpentMicroCny + detail.pendingPlanMicroCny
            }
            limitMicroCny={detail.plan.monthlyLimitMicroCny}
            percent={detail.monthlyPercent}
            isLimiting={detail.limitingWindow === 'monthly'}
          />
        )}
        {detail.plan.window5hEnabled === false &&
          detail.plan.dailyLimitEnabled === false &&
          detail.plan.monthlyLimitEnabled === false && (
            <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
              {isEn
                ? 'This plan has no periodic quota caps — active term usage is bounded only by concurrency and RPM.'
                : '当前套餐未启用周期额度限制，有效期内按并发与 RPM 规则不限量使用。'}
            </div>
          )}
      </div>

      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          padding: '12px 14px',
          borderRadius: 'var(--radius-md)',
          background: 'var(--surface-subtle)',
          border: '1px solid var(--border-soft)',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flex: 1, minWidth: 220 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 13,
              fontWeight: 500,
              color: 'var(--fg)',
            }}
          >
            <ShieldCheck size={14} color="var(--accent)" />
            <span>
              {detail.subscription.autoFallbackWallet
                ? t('plansWidget.fallbackActive')
                : t('plansWidget.hardStopActive')}
            </span>
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
            {detail.subscription.autoFallbackWallet
              ? isEn
                ? `Automatically bills your permanent PAYG wallet (${walletSpendableCredits != null ? `${walletSpendableCredits.toLocaleString('en-US')} Credits` : 'Unlimited'}) when any window caps out, with Off-Peak 50% discount applied.`
                : `任一窗口触顶时自动从永久按量钱包补差扣费（当前钱包可用 ${
                    walletSpendableCredits != null
                      ? `${walletSpendableCredits.toLocaleString('zh-CN')} 积分`
                      : '不限额'
                  }），回退期间同时享受夜间谷时 5 折。`
              : t('plansWidget.fallbackToggleHint')}
          </div>
          {policyError && (
            <div style={{ fontSize: 12, color: 'var(--danger-text)' }}>
              {policyError}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Clock size={13} color="var(--muted)" />
          <ToggleSwitch
            checked={detail.subscription.autoFallbackWallet}
            onChange={(next) => void handleToggleFallback(next)}
            disabled={savingPolicy}
            ariaLabel={t('plansWidget.fallbackToggleLabel')}
          />
        </div>
      </div>
    </section>
  );
}
