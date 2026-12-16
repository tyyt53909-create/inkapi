import { ArrowRight, Check, Coins, Moon, Sparkles, Wallet } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  fetchMeSubscriptionsOverview,
  precheckSubscriptionPlan,
  type MeSubscriptionsOverviewResponse,
  type PaygTopupTierView,
  type SubscriptionPlanView,
  type SubscriptionPrecheckResponse,
} from '../../api/subscriptions-api';
import { useI18n } from '../../i18n';
import { PlanUsageWidget } from './PlanUsageWidget';

export interface SubscriptionPlansPanelProps {
  initialOverview?: MeSubscriptionsOverviewResponse | null;
  sectionFilter?: 'all' | 'plans' | 'topup';
  onSelectPlanForCheckout?: (
    plan: SubscriptionPlanView,
    precheck: SubscriptionPrecheckResponse['precheck'],
  ) => void;
  onSelectTopupTier?: (tier: PaygTopupTierView) => void;
}

function formatCredits(credits: number): string {
  return credits.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function SubscriptionPlansPanel(props: SubscriptionPlansPanelProps) {
  const { isEn, t } = useI18n();
  const [data, setData] = useState<MeSubscriptionsOverviewResponse | null>(
    props.initialOverview ?? null,
  );
  const [loading, setLoading] = useState(!props.initialOverview);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [precheckingCode, setPrecheckingCode] = useState<string | null>(null);
  const [precheckBanner, setPrecheckBanner] = useState<string | null>(null);

  const loadOverview = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await fetchMeSubscriptionsOverview();
      setData(res);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t('pricing.tracks.loadPanelFailed'),
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [t]);

  useEffect(() => {
    if (props.initialOverview) return;
    void loadOverview(false);
  }, [props.initialOverview, loadOverview]);

  const handlePrecheckPlan = async (plan: SubscriptionPlanView) => {
    setPrecheckingCode(plan.code);
    setPrecheckBanner(null);
    setError(null);
    try {
      const { precheck } = await precheckSubscriptionPlan(plan.code);
      setPrecheckBanner(
        `${precheck.note} (${formatCredits(precheck.priceCredits)} ${t('common.creditsUnit')} / ¥${plan.priceCny})`,
      );
      props.onSelectPlanForCheckout?.(plan, precheck);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t('pricing.tracks.precheckFailed'),
      );
    } finally {
      setPrecheckingCode(null);
    }
  };

  if (loading && !data) {
    return (
      <div
        style={{
          padding: 24,
          borderRadius: 'var(--radius-lg)',
          background: 'var(--page-sheet)',
          border: '1px solid var(--border-soft)',
          color: 'var(--muted)',
          fontSize: 13,
        }}
      >
        {t('pricing.tracks.loadingPanel')}
      </div>
    );
  }

  if (error && !data) {
    return (
      <div
        style={{
          padding: 20,
          borderRadius: 'var(--radius-lg)',
          background: 'var(--danger-tint)',
          border: '1px solid var(--danger-border)',
          color: 'var(--danger-text)',
          fontSize: 13,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
        }}
      >
        <span>{error}</span>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void loadOverview(false)}
        >
          {t('common.retry')}
        </button>
      </div>
    );
  }

  if (!data) return null;

  const { plans, activeSubscription, wallet, topupTiers, offPeak } = data;
  const sectionFilter = props.sectionFilter ?? 'all';
  const showPlans = sectionFilter === 'all' || sectionFilter === 'plans';
  const showTopup = sectionFilter === 'all' || sectionFilter === 'topup';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Unified compact status strip: Dual-track summary + Current plan status + Off-peak live pill */}
      <header className="uwp-dualtrack-strip">
        <div className="uwp-dualtrack-left">
          <div className="uwp-dualtrack-title-row">
            <h2 className="uwp-dualtrack-title">{t('pricing.tracks.panelTitle')}</h2>
            <span
              className="pill"
              style={{
                fontSize: 11,
                background: 'var(--accent-soft)',
                color: 'var(--accent)',
                border: '1px solid var(--accent-border)',
              }}
            >
              {t('pricing.anchorPill')}
            </span>
            {!activeSubscription && (
              <span className="pill pill-neutral" style={{ fontSize: 11 }}>
                {t('plansWidget.noPlanTitle')}
              </span>
            )}
          </div>
          <p className="uwp-dualtrack-desc">
            {activeSubscription
              ? t('pricing.tracks.panelSubtitle')
              : `${t('plansWidget.noPlanDesc')} ${t('pricing.tracks.panelSubtitle')}`}
          </p>
        </div>

        <div className={`uwp-offpeak-chip ${offPeak.isOffPeak ? 'is-active' : ''}`}>
          <Moon
            size={15}
            color={offPeak.isOffPeak ? 'var(--success)' : 'var(--accent)'}
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            <strong style={{ color: 'var(--fg)' }}>
              {offPeak.isOffPeak
                ? isEn
                  ? `${t('pricing.offPeak.badge')} Active (${offPeak.beijingTimeLabel} UTC+8)`
                  : `谷时 5 折生效中（${offPeak.beijingTimeLabel}）`
                : `${t('pricing.offPeak.badge')} · ${t('pricing.offPeak.window')}`}
            </strong>
            <span style={{ color: 'var(--muted)', fontSize: 11.5 }}>
              {offPeak.isOffPeak
                ? isEn
                  ? `${offPeak.remainingOffPeakMinutes}m left · PAYG & plan fallback`
                  : `本轮剩余 ${offPeak.remainingOffPeakMinutes} 分钟 · 适用于按量及回退`
                : isEn
                  ? `Starts in ${offPeak.minutesUntilNextOffPeak}m · No double-stack in plan`
                  : `距下次开启 ${offPeak.minutesUntilNextOffPeak} 分钟 · 月卡内不叠乘`}
            </span>
          </div>
        </div>
      </header>

      {/* Active plan live 5m-bucket usage widget (only render full widget when user has an active plan) */}
      {activeSubscription && (
        <PlanUsageWidget
          detail={activeSubscription}
          offPeak={offPeak}
          walletSpendableCredits={wallet.spendableCredits}
          refreshing={refreshing}
          onRefresh={() => void loadOverview(true)}
          onPolicyChanged={() => void loadOverview(true)}
        />
      )}

      {precheckBanner && (
        <div
          style={{
            padding: '11px 14px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--accent-bg)',
            border: '1px solid var(--accent-border)',
            color: 'var(--fg)',
            fontSize: 13,
          }}
        >
          {precheckBanner}
        </div>
      )}

      {error && (
        <div
          style={{
            padding: '11px 14px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--danger-tint)',
            border: '1px solid var(--danger-border)',
            color: 'var(--danger-text)',
            fontSize: 13,
          }}
        >
          {error}
        </div>
      )}

      {/* Coding Monthly Plans Grid */}
      {showPlans && (
        <section id="billing-sec-plans" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="uwp-section-bar">
            <div className="uwp-section-heading">
              <Sparkles size={16} color="var(--accent)" />
              <h3>{t('pricing.tracks.codingTitle')}</h3>
            </div>
            <span className="uwp-section-hint">
              {isEn
                ? 'Economy pool first · Automatic official fallback'
                : '经济池优先 · 异常自动回退官方高速池'}
            </span>
          </div>

          <div className="uwp-plan-grid">
            {plans.map((plan) => {
              const isRecommended = plan.code === 'plan_coding_pro';
              const isCurrent = activeSubscription?.plan.code === plan.code;
              const useCny = plan.billingUnit === 'cny';
              const w5hOn = plan.window5hEnabled !== false;
              const dailyOn = plan.dailyLimitEnabled !== false;
              const monthlyOn = plan.monthlyLimitEnabled !== false;
              const fmtQuotaVal = (micro: number, credits: number) =>
                useCny
                  ? `¥${formatCredits(micro / 1_000_000)}`
                  : `${formatCredits(credits)} ${t('common.creditsUnit')}`;

              return (
                <article
                  key={plan.code}
                  className={`uwp-plan-card ${isRecommended ? 'is-featured' : ''}`}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div className="uwp-plan-head">
                      <span className="uwp-plan-name">{plan.name}</span>
                      {(isCurrent || plan.badge) && (
                        <span
                          className="pill"
                          style={{
                            fontSize: 11,
                            background: isRecommended
                              ? 'var(--ink-chip-bg-strong)'
                              : 'var(--accent-soft)',
                            color: isRecommended ? 'var(--gold)' : 'var(--accent)',
                            border: isRecommended
                              ? '1px solid var(--ink-border)'
                              : '1px solid var(--accent-border)',
                          }}
                        >
                          {isCurrent
                            ? t('pricing.planMetrics.activeBadge')
                            : plan.badge}
                        </span>
                      )}
                    </div>

                    <div className="uwp-plan-price-block">
                      <div className="uwp-plan-price-main">
                        <span className="uwp-plan-price tabular">¥{plan.priceCny}</span>
                        <span className="uwp-plan-term">
                          {isEn ? `/ ${plan.durationDays}d` : `/ ${plan.durationDays} 天`}
                        </span>
                      </div>
                      {plan.billingUnit !== 'cny' && (
                        <span className="uwp-plan-credits-eq tabular">
                          {formatCredits(plan.priceCredits)} {t('common.creditsUnit')}
                        </span>
                      )}
                    </div>

                    {plan.valueLeverage && (
                      <div className="uwp-plan-leverage">{plan.valueLeverage}</div>
                    )}

                    <ul className="uwp-plan-specs">
                      {w5hOn && (
                        <li className="uwp-plan-spec-row">
                          <span className="uwp-plan-spec-label">
                            <Check size={13} color={isRecommended ? 'var(--gold)' : 'var(--success)'} />
                            {t('pricing.planMetrics.window5h')}
                          </span>
                          <strong className="uwp-plan-spec-value tabular">
                            {fmtQuotaVal(plan.window5hMicroCny, plan.window5hCredits)}
                          </strong>
                        </li>
                      )}
                      {dailyOn && (
                        <li className="uwp-plan-spec-row">
                          <span className="uwp-plan-spec-label">
                            <Check size={13} color={isRecommended ? 'var(--gold)' : 'var(--success)'} />
                            {t('pricing.planMetrics.dailyCap')}
                          </span>
                          <strong className="uwp-plan-spec-value tabular">
                            {fmtQuotaVal(plan.dailyLimitMicroCny, plan.dailyLimitCredits)}
                          </strong>
                        </li>
                      )}
                      {monthlyOn && (
                        <li className="uwp-plan-spec-row">
                          <span className="uwp-plan-spec-label">
                            <Check size={13} color={isRecommended ? 'var(--gold)' : 'var(--success)'} />
                            {isEn
                              ? `${plan.durationDays}-Day Cap`
                              : `${plan.durationDays} 天总上限`}
                          </span>
                          <strong className="uwp-plan-spec-value tabular">
                            {fmtQuotaVal(plan.monthlyLimitMicroCny, plan.monthlyLimitCredits)}
                          </strong>
                        </li>
                      )}
                      {!w5hOn && !dailyOn && !monthlyOn && (
                        <li className="uwp-plan-spec-row">
                          <span className="uwp-plan-spec-label">
                            <Check size={13} color={isRecommended ? 'var(--gold)' : 'var(--success)'} />
                            {isEn ? 'Quota Cap' : '周期额度'}
                          </span>
                          <strong className="uwp-plan-spec-value">
                            {isEn ? 'Unlimited' : '有效期内不限'}
                          </strong>
                        </li>
                      )}
                      <li className="uwp-plan-spec-row">
                        <span className="uwp-plan-spec-label">
                          <Check size={13} color={isRecommended ? 'var(--gold)' : 'var(--success)'} />
                          {t('pricing.planMetrics.concurrency')}
                        </span>
                        <strong className="uwp-plan-spec-value tabular">
                          {plan.maxConcurrency} · {plan.rpmLimit} RPM
                        </strong>
                      </li>
                    </ul>

                    {plan.targetUsers && (
                      <p className="uwp-plan-target">{plan.targetUsers}</p>
                    )}
                  </div>

                  <button
                    type="button"
                    className={isRecommended ? 'btn btn-primary' : 'btn btn-secondary'}
                    style={
                      isRecommended
                        ? {
                            width: '100%',
                            background: 'var(--gold)',
                            color: 'var(--gold-on)',
                            borderColor: 'transparent',
                          }
                        : { width: '100%' }
                    }
                    disabled={precheckingCode === plan.code}
                    onClick={() => void handlePrecheckPlan(plan)}
                  >
                    {precheckingCode === plan.code
                      ? t('pricing.planMetrics.precheckLoading')
                      : isCurrent
                        ? isEn
                          ? `Extend ${plan.durationDays} Days`
                          : `续费顺延 ${plan.durationDays} 天`
                        : activeSubscription
                          ? isEn
                            ? 'Check & Switch Plan'
                            : '预检并切换此档位'
                          : t('pricing.planMetrics.selectPlan')}
                  </button>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* Permanent Wallet & Tiered Top-up Bonus */}
      {showTopup && (
        <section id="billing-sec-topup" className="uwp-topup-section">
          <div className="uwp-section-bar">
            <div className="uwp-section-heading">
              <Wallet size={16} color="var(--accent)" />
              <h3>{t('pricing.tracks.paygTitle')}</h3>
            </div>
            <div
              className="tabular"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12.5,
                color: 'var(--fg-2)',
              }}
            >
              <Coins size={13} color="var(--accent)" />
              <span>
                {isEn ? t('pricing.tracks.walletNeverExpires') : '永久有效 · 永不过期 · 支持月卡耗尽无缝回退'}
              </span>
            </div>
          </div>

          <div
            className="uwp-topup-grid"
            data-count={String(topupTiers.length)}
          >
            {topupTiers.map((tier) => (
              <button
                key={tier.id}
                type="button"
                className={`uwp-topup-card ${tier.bonusCredits > 0 ? 'has-bonus' : ''}`}
                onClick={() => props.onSelectTopupTier?.(tier)}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="uwp-topup-card-head">
                    <div className="uwp-topup-card-title-row">
                      <span className="uwp-topup-name">{tier.name}</span>
                      {tier.badge && (
                        <span className="uwp-topup-badge">{tier.badge}</span>
                      )}
                    </div>
                  </div>

                  <div className="uwp-topup-price tabular">¥{tier.amountCny}</div>

                  <div className="uwp-topup-yield tabular">
                    <span>
                      {tier.displayUnit === 'cny'
                        ? `实得 ¥${formatCredits(tier.totalMicroCny / 1_000_000)}`
                        : `实得 ${formatCredits(tier.totalCredits)} ${t('common.creditsUnit')}`}
                    </span>
                    {tier.bonusCredits > 0 && (
                      <span className="uwp-topup-bonus-pill">
                        {tier.displayUnit === 'cny'
                          ? `+ 赠 ¥${formatCredits(tier.bonusMicroCny / 1_000_000)}`
                          : `+ 赠 ${formatCredits(tier.bonusCredits)} ${t('common.creditsUnit')}`}
                      </span>
                    )}
                  </div>

                  {tier.highlightNote && (
                    <div className="uwp-topup-note" title={tier.highlightNote}>
                      {tier.highlightNote}
                    </div>
                  )}
                </div>

                <div className="uwp-topup-cta">
                  <span>{isEn ? 'Select Pack' : '选择充值'}</span>
                  <ArrowRight size={13} />
                </div>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
