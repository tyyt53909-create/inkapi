import {
  ChevronDown,
  ChevronUp,
  Clock,
  CreditCard,
  Gift,
  Moon,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Store,
  Wallet,
  Zap,
} from 'lucide-react';
import { useState } from 'react';
import {
  updateSubscriptionAutoFallback,
  type MeSubscriptionsOverviewResponse,
  type OffPeakWindowStatusView,
  type SubscriptionUsageDetailView,
} from '../../api/subscriptions-api';
import type {
  CreditsSettings,
  MeConsumptionBucket,
  MeResponse,
  MeUsageSummary,
  MeWalletSummary,
} from '../../api';
import { useI18n, type TranslateFn } from '../../i18n';
import { formatCny, formatCreditsParts } from '../../utils/format';
import { useUiStyle } from '../../utils/theme';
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

function getQuotaBarTone(percent: number): 'normal' | 'warn' | 'danger' {
  if (percent >= 95) return 'danger';
  if (percent >= 80) return 'warn';
  return 'normal';
}

const SWISS_LED_INDICES = Array.from({ length: 20 }, (_, i) => i);

function CockpitMeterBar(props: {
  label: string;
  usedMicroCny: number;
  limitMicroCny: number;
  percent: number;
  hint?: string;
  isLimiting?: boolean;
  compact?: boolean;
  isSwiss?: boolean;
}) {
  const { t } = useI18n();
  const safePct = Math.max(0, Math.min(100, props.percent));
  const tone = getQuotaBarTone(safePct);
  const litLeds =
    safePct <= 0 ? 0 : Math.min(20, Math.max(1, Math.round(safePct / 5)));

  return (
    <div
      className={`ws-cockpit-meter${props.compact ? ' is-compact' : ''}`}
    >
      <div className="ws-cockpit-meter-head">
        <span className="ws-cockpit-meter-label">
          <span>{props.label}</span>
          <span className="ws-cockpit-meter-pct tabular">
            {Math.round(safePct)}%
            {props.isSwiss ? ` (${litLeds}/20)` : ''}
          </span>
          {props.isLimiting && safePct >= 80 && (
            <span className="ws-cockpit-micro-badge is-warn">
              {t('plansWidget.bottleneckBadge')}
            </span>
          )}
        </span>
        <span className="ws-cockpit-meter-nums tabular">
          {props.compact && props.hint
            ? props.hint
            : t('plansWidget.usedOfLimit', {
                used: formatCreditsFromMicro(props.usedMicroCny),
                limit: formatCreditsFromMicro(props.limitMicroCny),
                cny: formatCnyFromMicro(props.limitMicroCny),
              })}
        </span>
      </div>
      {props.isSwiss ? (
        <div
          className="ws-swiss-led-gauge"
          role="progressbar"
          aria-valuenow={Math.round(safePct)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={props.label}
        >
          {SWISS_LED_INDICES.map((idx) => (
            <span
              key={idx}
              className={`ws-swiss-led-cell${idx < litLeds ? ` is-lit is-${tone}` : ''}`}
            />
          ))}
        </div>
      ) : (
        <div
          className="ws-cockpit-meter-track"
          role="progressbar"
          aria-valuenow={Math.round(safePct)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={props.label}
        >
          <div
            className={`ws-cockpit-meter-fill is-${tone}`}
            style={{ width: `${safePct}%` }}
          />
        </div>
      )}
      {!props.compact && props.hint && (
        <div className="ws-cockpit-meter-hint">{props.hint}</div>
      )}
    </div>
  );
}

export interface QuotaCockpitCardProps {
  me: MeResponse | null;
  meLoading: boolean;
  wallet: MeWalletSummary | null;
  usage?: MeUsageSummary;
  effectiveCredits: CreditsSettings;
  unitName: string;
  hasMerchant: boolean;
  subOverview: MeSubscriptionsOverviewResponse | null;
  subRefreshing: boolean;
  onRefreshSub: () => void;
  onOpenRedeemModal: () => void;
  onOpenCashier?: (opts?: {
    orderKind?: 'topup' | 'plan';
    planCode?: string;
    defaultTab?: 'epay' | 'stripe' | 'card_key';
  }) => void;
}

type MixSegmentKey = 'plan' | 'payg' | 'coupon';

export function QuotaCockpitCard(props: QuotaCockpitCardProps) {
  const { isEn, t } = useI18n();
  const { isSwiss, isCyber } = useUiStyle();
  const useLedGauge = isSwiss || isCyber;
  const {
    me,
    meLoading,
    wallet,
    usage,
    effectiveCredits,
    unitName,
    hasMerchant,
    subOverview,
    subRefreshing,
  } = props;

  const [period, setPeriod] = useState<'today' | 'total'>('today');
  const [windowsExpanded, setWindowsExpanded] = useState(false);
  const [hoveredSeg, setHoveredSeg] = useState<MixSegmentKey | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);

  const activeSub: SubscriptionUsageDetailView | null =
    subOverview?.activeSubscription ?? null;
  const offPeak: OffPeakWindowStatusView | null = subOverview?.offPeak ?? null;

  const fallbackTotalPayg = wallet ? Math.max(0, wallet.usedCostCny) : 0;
  const fallbackTodayPayg = wallet
    ? Math.max(0, wallet.todayCostCny ?? usage?.todayCostCny ?? 0)
    : 0;

  const todayBucket: MeConsumptionBucket = usage?.breakdown?.today ?? {
    paygCostCny: fallbackTodayPayg,
    paidCostCny: fallbackTodayPayg,
    generalPromoCostCny: 0,
    planCostCny: 0,
    couponCostCny: 0,
    totalCostCny: fallbackTodayPayg,
  };

  const totalBucket: MeConsumptionBucket = usage?.breakdown?.total ?? {
    paygCostCny: fallbackTotalPayg,
    paidCostCny: fallbackTotalPayg,
    generalPromoCostCny: 0,
    planCostCny: 0,
    couponCostCny: 0,
    totalCostCny: fallbackTotalPayg,
  };

  const activeBucket = period === 'today' ? todayBucket : totalBucket;

  // Determine live active billing track status (Claude / Codex style)
  const resolveTrackStatus = (): {
    tone: 'success' | 'warn' | 'danger' | 'accent' | 'neutral';
    label: string;
  } => {
    if (activeSub) {
      const depleted = activeSub.planRemainingMicroCny <= 0;
      const peakPct = Math.max(
        activeSub.window5hPercent,
        activeSub.dailyPercent,
        activeSub.monthlyPercent,
      );
      if (depleted) {
        return activeSub.subscription.autoFallbackWallet
          ? { tone: 'warn', label: t('workspace.overview.cockpitTrackFallback') }
          : { tone: 'danger', label: t('workspace.overview.cockpitTrackHardStop') };
      }
      if (peakPct >= 85) {
        return { tone: 'warn', label: t('workspace.overview.cockpitTrackPlanWarn') };
      }
      return { tone: 'success', label: t('workspace.overview.cockpitTrackPlan') };
    }
    if (wallet && wallet.spendableCny === null) {
      return {
        tone: 'neutral',
        label: t('workspace.overview.cockpitTrackUnlimited'),
      };
    }
    return { tone: 'accent', label: t('workspace.overview.cockpitTrackPayg') };
  };

  const trackStatus = resolveTrackStatus();

  const nextReleaseMin =
    activeSub && activeSub.usage.nextWindow5hReleaseAtMs !== null
      ? Math.max(
          1,
          Math.ceil(
            (activeSub.usage.nextWindow5hReleaseAtMs - activeSub.usage.asOfMs) /
              60_000,
          ),
        )
      : null;

  const getPrimaryWindow = (detail: SubscriptionUsageDetailView) => {
    if (detail.limitingWindow === 'daily') {
      return {
        label: t('plansWidget.dailyLabel'),
        usedMicroCny: detail.usage.dailySpentMicroCny + detail.pendingPlanMicroCny,
        limitMicroCny: detail.plan.dailyLimitMicroCny,
        percent: detail.dailyPercent,
        hint: t('plansWidget.usedOfLimit', {
          used: formatCreditsFromMicro(
            detail.usage.dailySpentMicroCny + detail.pendingPlanMicroCny,
          ),
          limit: formatCreditsFromMicro(detail.plan.dailyLimitMicroCny),
          cny: formatCnyFromMicro(detail.plan.dailyLimitMicroCny),
        }),
      };
    }
    if (detail.limitingWindow === 'monthly') {
      return {
        label: t('plansWidget.monthlyLabel'),
        usedMicroCny:
          detail.usage.monthlySpentMicroCny + detail.pendingPlanMicroCny,
        limitMicroCny: detail.plan.monthlyLimitMicroCny,
        percent: detail.monthlyPercent,
        hint: t('plansWidget.usedOfLimit', {
          used: formatCreditsFromMicro(
            detail.usage.monthlySpentMicroCny + detail.pendingPlanMicroCny,
          ),
          limit: formatCreditsFromMicro(detail.plan.monthlyLimitMicroCny),
          cny: formatCnyFromMicro(detail.plan.monthlyLimitMicroCny),
        }),
      };
    }
    return {
      label: t('plansWidget.window5hLabel'),
      usedMicroCny:
        detail.usage.window5hSpentMicroCny + detail.pendingPlanMicroCny,
      limitMicroCny: detail.plan.window5hMicroCny,
      percent: detail.window5hPercent,
      hint:
        nextReleaseMin !== null
          ? t('plansWidget.resetsIn', {
              time: formatMinutesLabel(nextReleaseMin, t),
            })
          : isEn
            ? '5h rolling window · Full quota'
            : '5h 滚动窗口满额可用',
    };
  };

  const handleToggleFallback = async (next: boolean) => {
    if (!activeSub || savingPolicy) return;
    setSavingPolicy(true);
    setPolicyError(null);
    try {
      await updateSubscriptionAutoFallback(next);
      props.onRefreshSub();
    } catch (err) {
      setPolicyError(
        err instanceof Error ? err.message : t('plansWidget.updatePolicyFailed'),
      );
    } finally {
      setSavingPolicy(false);
    }
  };

  const spendTotal = activeBucket.totalCostCny;
  const planShare =
    spendTotal > 0
      ? Math.max(0, Math.min(100, (activeBucket.planCostCny / spendTotal) * 100))
      : 0;
  const paygShare =
    spendTotal > 0
      ? Math.max(0, Math.min(100, (activeBucket.paygCostCny / spendTotal) * 100))
      : 0;
  const couponShare =
    spendTotal > 0
      ? Math.max(
          0,
          Math.min(100, (activeBucket.couponCostCny / spendTotal) * 100),
        )
      : 0;

  const hasCouponSpend =
    activeBucket.couponCostCny > 0 ||
    todayBucket.couponCostCny > 0 ||
    totalBucket.couponCostCny > 0;
  const showMerchantEarnings =
    wallet !== null && (hasMerchant || wallet.earnedCny > 0);

  const fmtPrimary = (cny: number) =>
    formatCreditsParts(cny, effectiveCredits).primary;

  const primaryWindow = activeSub ? getPrimaryWindow(activeSub) : null;

  const walletBalanceText = !wallet
    ? isEn
      ? 'No wallet bound'
      : '暂未绑定钱包'
    : wallet.spendableCny === null
      ? t('workspace.overview.cockpitUnlimitedBadge')
      : wallet.spendableCredits !== undefined && wallet.spendableCredits !== null
        ? `${wallet.spendableCredits.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${unitName}`
        : fmtPrimary(wallet.spendableCny);

  const paygDetailTitle =
    activeBucket.generalPromoCostCny > 0
      ? `${t('workspace.overview.cockpitPaidSub', { amount: fmtPrimary(activeBucket.paidCostCny) })} · ${t('workspace.overview.cockpitPromoSub', { amount: fmtPrimary(activeBucket.generalPromoCostCny) })} (${formatCny(activeBucket.paygCostCny)})`
      : `${t('workspace.overview.cockpitPaygSpendLabel')} ${fmtPrimary(activeBucket.paygCostCny)} (${formatCny(activeBucket.paygCostCny)})`;

  return (
    <div className="ws-ink-card ws-cockpit-card">
      {/* Header & Live Active Track Status */}
      <div className="ws-cockpit-head">
        <div className="ws-ink-top">
          <div className="ws-cockpit-title-block">
            <span className="ws-ink-label">
              {wallet
                ? `${t('workspace.overview.cockpitTitle')} · ${wallet.name}`
                : t('workspace.overview.cockpitTitle')}
            </span>
            <div className="ws-cockpit-status-row">
              <span className={`ws-cockpit-track-pill is-${trackStatus.tone}`}>
                <span className="ws-cockpit-status-dot" />
                <span>{trackStatus.label}</span>
              </span>
              {offPeak?.isOffPeak && (
                <span
                  className="ws-cockpit-offpeak-pill"
                  title={isEn ? t('pricing.offPeak.rule') : offPeak.nonStackingRule}
                >
                  <Moon size={11} strokeWidth={2} />
                  <span>
                    {isEn
                      ? `Off-Peak 50% · ${formatMinutesLabel(offPeak.remainingOffPeakMinutes, t)}`
                      : `谷时 5 折 · 剩 ${formatMinutesLabel(offPeak.remainingOffPeakMinutes, t)}`}
                  </span>
                </span>
              )}
            </div>
          </div>

          {wallet && wallet.spendableCny !== null && (
            <div className="flex-inline-wrap" style={{ gap: 6 }}>
              {props.onOpenCashier && (
                <button
                  type="button"
                  className="ws-ink-btn ws-cockpit-btn"
                  onClick={() => props.onOpenCashier?.()}
                >
                  <CreditCard size={13} strokeWidth={2} />
                  {t('nav.actions.openCashier')}
                </button>
              )}
              <button
                type="button"
                className="ws-ink-btn ws-cockpit-btn is-secondary"
                onClick={props.onOpenRedeemModal}
              >
                <Gift size={13} strokeWidth={2} />
                {isEn ? t('nav.actions.redeemCode') : `兑换${unitName}`}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Body: Two Clear Tracks (Plan Quota + Permanent PAYG Wallet) */}
      {meLoading && !me ? (
        <div
          className="skeleton"
          style={{ height: 156, opacity: 0.25, borderRadius: 'var(--radius-md)' }}
        />
      ) : (
        <div className="ws-cockpit-tracks">
          {/* Track 1: Plan Quota (Claude / Codex style sliding window) */}
          {activeSub && primaryWindow ? (
            <div className="ws-cockpit-track is-plan">
              <div className="ws-cockpit-track-top">
                <div className="ws-cockpit-track-id">
                  <Zap size={14} strokeWidth={2} className="ws-cockpit-ico-plan" />
                  <span className="ws-cockpit-track-name">
                    {activeSub.plan.name}
                  </span>
                  <span className="ws-cockpit-micro-badge is-success">
                    {isEn
                      ? `${activeSub.remainingDays}d left`
                      : `剩 ${activeSub.remainingDays} 天`}
                  </span>
                </div>
                <div className="ws-cockpit-track-val tabular">
                  <span className="ws-cockpit-val-caption">
                    {t('workspace.overview.cockpitAvailableNow')}
                  </span>
                  <strong>
                    {formatCreditsFromMicro(activeSub.planRemainingMicroCny)}{' '}
                    {unitName}
                  </strong>
                </div>
              </div>

              {!windowsExpanded ? (
                <CockpitMeterBar
                  label={primaryWindow.label}
                  usedMicroCny={primaryWindow.usedMicroCny}
                  limitMicroCny={primaryWindow.limitMicroCny}
                  percent={primaryWindow.percent}
                  hint={primaryWindow.hint}
                  isLimiting
                  compact
                  isSwiss={useLedGauge}
                />
              ) : (
                <div className="ws-cockpit-windows-drawer">
                  <CockpitMeterBar
                    label={t('plansWidget.window5hLabel')}
                    usedMicroCny={
                      activeSub.usage.window5hSpentMicroCny +
                      activeSub.pendingPlanMicroCny
                    }
                    limitMicroCny={activeSub.plan.window5hMicroCny}
                    percent={activeSub.window5hPercent}
                    isLimiting={activeSub.limitingWindow === 'window_5h'}
                    isSwiss={useLedGauge}
                    hint={
                      nextReleaseMin !== null
                        ? t('plansWidget.resetsIn', {
                            time: formatMinutesLabel(nextReleaseMin, t),
                          })
                        : isEn
                          ? '5-minute rolling buckets · Full quota available'
                          : '5 分钟分桶滚动计算 · 当前 5 小时窗口满额可用'
                    }
                  />
                  <CockpitMeterBar
                    label={t('plansWidget.dailyLabel')}
                    usedMicroCny={
                      activeSub.usage.dailySpentMicroCny +
                      activeSub.pendingPlanMicroCny
                    }
                    limitMicroCny={activeSub.plan.dailyLimitMicroCny}
                    percent={activeSub.dailyPercent}
                    isLimiting={activeSub.limitingWindow === 'daily'}
                    isSwiss={useLedGauge}
                  />
                  <CockpitMeterBar
                    label={t('plansWidget.monthlyLabel')}
                    usedMicroCny={
                      activeSub.usage.monthlySpentMicroCny +
                      activeSub.pendingPlanMicroCny
                    }
                    limitMicroCny={activeSub.plan.monthlyLimitMicroCny}
                    percent={activeSub.monthlyPercent}
                    isLimiting={activeSub.limitingWindow === 'monthly'}
                    isSwiss={useLedGauge}
                  />

                  <div className="ws-cockpit-policy-box">
                    <div className="ws-cockpit-policy-text">
                      <div className="ws-cockpit-policy-title">
                        <ShieldCheck size={13} color="var(--accent)" />
                        <span>
                          {activeSub.subscription.autoFallbackWallet
                            ? t('plansWidget.fallbackActive')
                            : t('plansWidget.hardStopActive')}
                        </span>
                      </div>
                      <div className="ws-cockpit-policy-desc">
                        {activeSub.subscription.autoFallbackWallet
                          ? isEn
                            ? 'Automatically spills over to your permanent PAYG wallet when any window caps out.'
                            : '任一窗口触顶时无缝切到永久按量钱包补差（夜间享 5 折）。'
                          : t('plansWidget.fallbackToggleHint')}
                      </div>
                      {policyError && (
                        <div className="ws-cockpit-policy-err">
                          {policyError}
                        </div>
                      )}
                    </div>
                    <div className="ws-cockpit-policy-actions">
                      <button
                        type="button"
                        className="ws-cockpit-icon-btn"
                        onClick={props.onRefreshSub}
                        disabled={subRefreshing}
                        title={t('common.refresh')}
                        aria-label={t('common.refresh')}
                      >
                        <RefreshCw
                          size={12}
                          className={subRefreshing ? 'icon-spin' : ''}
                        />
                      </button>
                      <ToggleSwitch
                        checked={activeSub.subscription.autoFallbackWallet}
                        onChange={(next) => void handleToggleFallback(next)}
                        disabled={savingPolicy}
                        ariaLabel={t('plansWidget.fallbackToggleLabel')}
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="ws-cockpit-track-foot">
                <div className="ws-cockpit-inline-spend tabular">
                  <span>
                    {t('workspace.overview.cockpitTodayShort')}{' '}
                    <strong>{fmtPrimary(todayBucket.planCostCny)}</strong>
                  </span>
                  <span className="ws-cockpit-sep">·</span>
                  <span>
                    {t('workspace.overview.cockpitTotalShort')}{' '}
                    <strong>{fmtPrimary(totalBucket.planCostCny)}</strong>
                  </span>
                </div>
                <button
                  type="button"
                  className="ws-cockpit-expand-btn"
                  aria-expanded={windowsExpanded}
                  onClick={() => setWindowsExpanded((v) => !v)}
                >
                  {windowsExpanded ? (
                    <>
                      <span>{t('workspace.overview.cockpitCollapseWindows')}</span>
                      <ChevronUp size={13} />
                    </>
                  ) : (
                    <>
                      <Clock size={12} />
                      <span>{t('workspace.overview.cockpitExpandWindows')}</span>
                      <ChevronDown size={13} />
                    </>
                  )}
                </button>
              </div>
            </div>
          ) : (
            <div className="ws-cockpit-track is-plan-empty">
              <div className="ws-cockpit-empty-left">
                <div className="ws-cockpit-track-id">
                  <Zap size={13} strokeWidth={1.9} className="ws-cockpit-ico-muted" />
                  <span className="ws-cockpit-track-name">
                    {t('workspace.overview.cockpitPlanSection')}
                  </span>
                  <span className="ws-cockpit-micro-badge is-neutral">
                    {t('workspace.overview.cockpitNoPlanTitle')}
                  </span>
                </div>
                <div className="ws-cockpit-empty-sub tabular">
                  {totalBucket.planCostCny > 0
                    ? t('workspace.overview.cockpitHistoryPlanHint', {
                        amount: fmtPrimary(totalBucket.planCostCny),
                      })
                    : t('workspace.overview.cockpitNoPlanHint')}
                </div>
              </div>
              {props.onOpenCashier && wallet && wallet.spendableCny !== null && (
                <button
                  type="button"
                  className="ws-cockpit-plan-cta"
                  onClick={() => props.onOpenCashier?.({ orderKind: 'plan' })}
                >
                  <Sparkles size={12} />
                  <span>
                    {totalBucket.planCostCny > 0
                      ? t('workspace.overview.cockpitRenewPlan')
                      : t('workspace.overview.cockpitExplorePlans')}
                  </span>
                </button>
              )}
            </div>
          )}

          {/* Track 2: Permanent PAYG Wallet */}
          <div className="ws-cockpit-track is-payg">
            <div className="ws-cockpit-track-top">
              <div className="ws-cockpit-track-id">
                <Wallet size={14} strokeWidth={1.9} className="ws-cockpit-ico-payg" />
                <span className="ws-cockpit-track-name">
                  {t('workspace.overview.cockpitPaygSection')}
                </span>
                <span className="ws-cockpit-micro-badge is-accent">
                  {activeSub?.subscription.autoFallbackWallet
                    ? t('workspace.overview.cockpitFallbackRole')
                    : t('workspace.overview.cockpitNeverExpires')}
                </span>
              </div>
              <div
                className={`ws-cockpit-payg-val tabular${wallet?.spendableCny === null ? ' is-unlimited' : ''}`}
              >
                {walletBalanceText}
              </div>
            </div>

            {wallet && wallet.spendableCny !== null && (
              <div className="ws-cockpit-wallet-sub tabular">
                {me?.entitlements ? (
                  <>
                    <span>
                      {isEn ? 'Paid' : '实付'}{' '}
                      {(me.entitlements.paidCredits ?? me.entitlements.permanentCredits ?? 0).toLocaleString(
                        undefined,
                        { maximumFractionDigits: 2 },
                      )}
                    </span>
                    {(me.entitlements.promoCredits ?? 0) > 0 && (
                      <>
                        <span className="ws-cockpit-sep">·</span>
                        <span>
                          {isEn ? 'Promo' : '赠金'}{' '}
                          {(me.entitlements.promoCredits ?? 0).toLocaleString(
                            undefined,
                            { maximumFractionDigits: 2 },
                          )}
                        </span>
                      </>
                    )}
                    {me.entitlements.coupons.activeCount > 0 && (
                      <>
                        <span className="ws-cockpit-sep">·</span>
                        <span>
                          {isEn
                            ? `Coupons ${me.entitlements.coupons.totalRemainingCredits.toLocaleString(undefined, { maximumFractionDigits: 2 })} (${me.entitlements.coupons.activeCount})`
                            : `优惠券 ${me.entitlements.coupons.totalRemainingCredits.toLocaleString(undefined, { maximumFractionDigits: 2 })}（${me.entitlements.coupons.activeCount}张）`}
                        </span>
                      </>
                    )}
                    <span className="ws-cockpit-sep">·</span>
                    <span>
                      {isEn ? '≈ ' : '折合 '}
                      {formatCreditsParts(wallet.spendableCny, effectiveCredits).secondary}
                    </span>
                  </>
                ) : (
                  <span>
                    {isEn ? 'Ref. value ' : '折合参考价 '}
                    {formatCreditsParts(wallet.spendableCny, effectiveCredits).secondary}
                  </span>
                )}
              </div>
            )}

            <div className="ws-cockpit-track-foot">
              <div
                className="ws-cockpit-inline-spend tabular"
                title={paygDetailTitle}
              >
                <span>
                  {t('workspace.overview.cockpitTodayShort')}{' '}
                  <strong>{fmtPrimary(todayBucket.paygCostCny)}</strong>
                </span>
                <span className="ws-cockpit-sep">·</span>
                <span>
                  {t('workspace.overview.cockpitTotalShort')}{' '}
                  <strong>{fmtPrimary(totalBucket.paygCostCny)}</strong>
                </span>
              </div>
              {showMerchantEarnings && wallet && (
                <div className="ws-cockpit-merchant-chip tabular">
                  <Store size={11} />
                  <span>
                    {t('workspace.overview.cockpitMerchantEarnings')}{' '}
                    <strong>{fmtPrimary(wallet.earnedCny)}</strong>
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Footer: Interactive Spend Mix Composition Bar (Plan vs PAYG vs Coupon) */}
      {wallet && (
        <div className="ws-cockpit-mix">
          <div className="ws-cockpit-mix-head">
            <div className="ws-cockpit-mix-left">
              <span className="ws-cockpit-mix-title">
                {t('workspace.overview.cockpitSpendMixTitle')}
              </span>
              <div
                className="ws-cockpit-seg-toggle"
                role="tablist"
                aria-label={t('workspace.overview.cockpitSpendMixTitle')}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={period === 'today'}
                  className={period === 'today' ? 'is-active' : ''}
                  onClick={() => setPeriod('today')}
                >
                  {t('workspace.overview.cockpitPeriodToday')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={period === 'total'}
                  className={period === 'total' ? 'is-active' : ''}
                  onClick={() => setPeriod('total')}
                >
                  {t('workspace.overview.cockpitPeriodTotal')}
                </button>
              </div>
            </div>

            <div className="ws-cockpit-mix-total tabular">
              <span className="ws-cockpit-mix-total-label">
                {t('workspace.overview.cockpitTotalSpend')}
              </span>
              <strong>{fmtPrimary(spendTotal)}</strong>
              {spendTotal > 0 && (
                <span className="ws-cockpit-mix-cny">
                  {formatCny(spendTotal)}
                </span>
              )}
            </div>
          </div>

          <div
            className="ws-cockpit-mix-bar"
            role="img"
            aria-label={`${t('workspace.overview.cockpitPlanSpendLabel')} ${Math.round(planShare)}%, ${t('workspace.overview.cockpitPaygSpendLabel')} ${Math.round(paygShare)}%`}
          >
            {spendTotal > 0 ? (
              <>
                {planShare > 0 && (
                  <div
                    className={`ws-cockpit-mix-seg is-plan${hoveredSeg && hoveredSeg !== 'plan' ? ' is-dim' : ''}`}
                    style={{ width: `${Math.max(planShare, 2)}%` }}
                    onMouseEnter={() => setHoveredSeg('plan')}
                    onMouseLeave={() => setHoveredSeg(null)}
                    title={`${t('workspace.overview.cockpitPlanSpendLabel')}: ${fmtPrimary(activeBucket.planCostCny)} (${Math.round(planShare)}% · ${formatCny(activeBucket.planCostCny)})`}
                  />
                )}
                {paygShare > 0 && (
                  <div
                    className={`ws-cockpit-mix-seg is-payg${hoveredSeg && hoveredSeg !== 'payg' ? ' is-dim' : ''}`}
                    style={{ width: `${Math.max(paygShare, 2)}%` }}
                    onMouseEnter={() => setHoveredSeg('payg')}
                    onMouseLeave={() => setHoveredSeg(null)}
                    title={paygDetailTitle}
                  />
                )}
                {couponShare > 0 && (
                  <div
                    className={`ws-cockpit-mix-seg is-coupon${hoveredSeg && hoveredSeg !== 'coupon' ? ' is-dim' : ''}`}
                    style={{ width: `${Math.max(couponShare, 2)}%` }}
                    onMouseEnter={() => setHoveredSeg('coupon')}
                    onMouseLeave={() => setHoveredSeg(null)}
                    title={`${t('workspace.overview.cockpitCouponSpendLabel')}: ${fmtPrimary(activeBucket.couponCostCny)} (${Math.round(couponShare)}% · ${formatCny(activeBucket.couponCostCny)})`}
                  />
                )}
              </>
            ) : (
              <div className="ws-cockpit-mix-empty" />
            )}
          </div>

          <div className="ws-cockpit-mix-legend tabular">
            <div
              className={`ws-cockpit-legend-item${hoveredSeg && hoveredSeg !== 'plan' ? ' is-dim' : ''}`}
              onMouseEnter={() => setHoveredSeg('plan')}
              onMouseLeave={() => setHoveredSeg(null)}
              title={`${t('workspace.overview.cockpitPlanSpendLabel')}: ${fmtPrimary(activeBucket.planCostCny)} (${formatCny(activeBucket.planCostCny)})`}
            >
              <span className="ws-cockpit-dot is-plan" />
              <span className="ws-cockpit-legend-name">
                {t('workspace.overview.cockpitPlanSpendLabel')}
              </span>
              <strong>{fmtPrimary(activeBucket.planCostCny)}</strong>
              {spendTotal > 0 && (
                <span className="ws-cockpit-legend-pct">
                  {Math.round(planShare)}%
                </span>
              )}
            </div>

            <div
              className={`ws-cockpit-legend-item${hoveredSeg && hoveredSeg !== 'payg' ? ' is-dim' : ''}`}
              onMouseEnter={() => setHoveredSeg('payg')}
              onMouseLeave={() => setHoveredSeg(null)}
              title={paygDetailTitle}
            >
              <span className="ws-cockpit-dot is-payg" />
              <span className="ws-cockpit-legend-name">
                {t('workspace.overview.cockpitPaygSpendLabel')}
              </span>
              <strong>{fmtPrimary(activeBucket.paygCostCny)}</strong>
              {spendTotal > 0 && (
                <span className="ws-cockpit-legend-pct">
                  {Math.round(paygShare)}%
                </span>
              )}
            </div>

            {hasCouponSpend && (
              <div
                className={`ws-cockpit-legend-item${hoveredSeg && hoveredSeg !== 'coupon' ? ' is-dim' : ''}`}
                onMouseEnter={() => setHoveredSeg('coupon')}
                onMouseLeave={() => setHoveredSeg(null)}
                title={`${t('workspace.overview.cockpitCouponSpendLabel')}: ${fmtPrimary(activeBucket.couponCostCny)} (${formatCny(activeBucket.couponCostCny)})`}
              >
                <span className="ws-cockpit-dot is-coupon" />
                <span className="ws-cockpit-legend-name">
                  {t('workspace.overview.cockpitCouponSpendLabel')}
                </span>
                <strong>{fmtPrimary(activeBucket.couponCostCny)}</strong>
                {spendTotal > 0 && (
                  <span className="ws-cockpit-legend-pct">
                    {Math.round(couponShare)}%
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {me?.rechargeNotice && (
        <div className="ws-ink-notice">{me.rechargeNotice}</div>
      )}
    </div>
  );
}
