import { KeyRound, Moon, Server, Sun } from 'lucide-react';
import { useState } from 'react';
import type {
  CreditsSettings,
  LedgerSummary,
  OverviewStats,
} from '../../api';
import { CreditsAmount, SegmentedControl } from '../../components/UiPrimitives';
import { CHART_SEMANTIC, Sparkline } from '../../components/charts/VisualCharts';
import { RollingNumber } from '../../components/RollingNumber';
import { useI18n } from '../../i18n';
import {
  formatCny,
  formatCnySigned,
  formatCredits,
  formatRelativeMinutes,
  formatTokens,
} from '../../utils/format';

export type SavingsRange = 'today' | 'last7d';
export type LedgerDaysOption = '7' | '30';

const SAVINGS_RANGE_OPTIONS: Array<{ value: SavingsRange; label: string }> = [
  { value: 'today', label: '今日' },
  { value: 'last7d', label: '近 7 天' },
];

const LEDGER_RANGE_OPTIONS: Array<{ value: LedgerDaysOption; label: string }> =
  [
    { value: '7', label: '近 7 天' },
    { value: '30', label: '近 30 天' },
  ];

export function OverviewStatsCards(props: {
  stats: OverviewStats | null;
  credits?: CreditsSettings;
  hasKeys: boolean;
  ledgerDays: LedgerDaysOption;
  onChangeLedgerDays: (next: LedgerDaysOption) => void;
  ledgerSummary: LedgerSummary | null;
  ledgerLoading: boolean;
  ledgerError: string;
  onRetryLedger: () => void;
  onNavigate: (tab: 'channels' | 'keys' | 'logs') => void;
}) {
  const { isEn, t } = useI18n();
  const { stats, ledgerDays, ledgerSummary, ledgerLoading, ledgerError } =
    props;
  const [savingsRange, setSavingsRange] = useState<SavingsRange>('today');

  const today = stats?.today;
  const hitPct = Math.round((today?.cacheHitRate ?? 0) * 100);
  const successRateDisplay =
    (today?.requests ?? 0) > 0
      ? `${Math.round((today?.successRate ?? 1) * 100)}%`
      : '—';
  const hourly24h = stats?.hourly24h ?? [];
  const cacheSpark = hourly24h.map((h) =>
    h.cacheHitRate !== undefined
      ? Math.round(h.cacheHitRate * 100)
      : h.tokens > 0
        ? Math.round((h.cacheReadTokens / h.tokens) * 100)
        : 0,
  );
  const reqSpark = hourly24h.map((h) => h.requests);
  const tokenSpark = hourly24h.map((h) => h.tokens);
  const ttftSpark = hourly24h.map((h) => h.avgTtftMs ?? 0);

  const savings = stats?.savings;
  const activeSavings =
    savingsRange === 'today' ? savings?.today : savings?.last7d;
  const isEmptyOnboarding = Boolean(
    stats && stats.channels.length === 0 && !props.hasKeys,
  );

  const byMerchant = Array.isArray(ledgerSummary?.byMerchant)
    ? ledgerSummary.byMerchant
    : [];
  const selfMerchant = byMerchant.find((m) => m.merchantId === 'mch_platform');
  const selfEarningCny = selfMerchant?.earningCny ?? 0;
  const commissionCny = ledgerSummary?.platformCommissionCny ?? 0;
  const adjustCny = ledgerSummary?.platformAdjustCny ?? 0;
  const userChargeAbsCny = Math.abs(ledgerSummary?.userChargeCny ?? 0);
  const merchantTotalCny = ledgerSummary?.merchantEarningCny ?? 0;
  const platformNetCny = ledgerSummary
    ? commissionCny + adjustCny + selfEarningCny
    : 0;

  return (
    <>
      {isEmptyOnboarding && (
        <div className="card onboarding-card">
          <div className="onboarding-step">
            <span className="onboarding-num">1</span>
            <div>
              <div className="onboarding-title">添加上游渠道</div>
              <div className="onboarding-desc">
                支持 OpenCode Go、OpenDesign Go、Magpie 本地网关与自定义接口
              </div>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => props.onNavigate('channels')}
            >
              <Server size={13} strokeWidth={1.8} />
              去添加
            </button>
          </div>
          <div className="onboarding-divider" />
          <div className="onboarding-step">
            <span className="onboarding-num">2</span>
            <div>
              <div className="onboarding-title">签发子 Key 并接入客户端</div>
              <div className="onboarding-desc">
                一键复制 Claude Code / OpenCode / Magpie / OpenAI 配置
              </div>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => props.onNavigate('keys')}
            >
              <KeyRound size={13} strokeWidth={1.8} />
              去签发
            </button>
          </div>
        </div>
      )}

      {/* Top 4 KPI cards: 1 ink anchor card + 3 crisp white cards */}
      <div className="stats-grid">
        <div className="ink-card kpi-spark-card">
          <div className="stat-label">{t('admin.overview.stats.cacheHitRate')}</div>
          <div className="stat-value">
            <RollingNumber value={(today?.inputTokens ?? 0) > 0 ? `${hitPct}%` : '—'} />
          </div>
          <div className="kpi-spark-wrap">
            <Sparkline
              values={cacheSpark}
              height={24}
              variant="ink"
              ariaLabel={t('admin.overview.stats.cacheHitRate')}
            />
          </div>
          <div className="stat-meta">
            {isEn
              ? `Cache Read ${formatTokens(today?.cacheReadTokens ?? 0)} · Sticky ${stats?.runtime.activeStickySessions ?? 0}`
              : `命中 ${formatTokens(today?.cacheReadTokens ?? 0)} · 粘性会话 ${stats?.runtime.activeStickySessions ?? 0}`}
          </div>
        </div>

        <div className="card kpi-spark-card">
          <div className="stat-label">{t('admin.overview.stats.requests24h')}</div>
          <div className="stat-value">
            <RollingNumber value={today?.requests ?? 0} />
          </div>
          <div className="kpi-spark-wrap">
            <Sparkline
              values={reqSpark}
              height={24}
              color={CHART_SEMANTIC.accent}
              ariaLabel={t('admin.overview.stats.requests24h')}
            />
          </div>
          <div className="stat-meta">
            {isEn ? `Success ${successRateDisplay}` : `成功率 ${successRateDisplay}`}
            {(today?.failoverRequests ?? 0) > 0
              ? isEn
                ? ` · Failover ${today?.failoverRequests}`
                : ` · 切源 ${today?.failoverRequests}`
              : ''}
            {(today?.stickyHits ?? 0) > 0
              ? isEn
                ? ` · Sticky ${today?.stickyHits}`
                : ` · 粘性 ${today?.stickyHits}`
              : ''}
          </div>
        </div>

        <div className="card kpi-spark-card">
          <div className="stat-label">{t('admin.overview.stats.tokens24h')}</div>
          <div className="stat-value">
            <RollingNumber value={formatTokens(today?.totalTokens ?? 0)} />
          </div>
          <div className="kpi-spark-wrap">
            <Sparkline
              values={tokenSpark}
              height={24}
              color={CHART_SEMANTIC.ink}
              ariaLabel={t('admin.overview.stats.tokens24h')}
            />
          </div>
          <div className="stat-meta">
            {isEn
              ? `7d ${formatTokens(stats?.last7d.totalTokens ?? 0)}${stats && stats.last7d.requests > 0 ? ` · Hit ${Math.round(stats.last7d.cacheHitRate * 100)}%` : ''}`
              : `近 7 天 ${formatTokens(stats?.last7d.totalTokens ?? 0)}${stats && stats.last7d.requests > 0 ? ` · 命中 ${Math.round(stats.last7d.cacheHitRate * 100)}%` : ''}`}
          </div>
        </div>

        <div className="card kpi-spark-card">
          <div className="stat-label">
            {today?.p50TtftMs !== null && today?.p50TtftMs !== undefined
              ? isEn
                ? 'TTFT (P50)'
                : '首字延迟 (P50)'
              : t('admin.overview.stats.avgTtft')}
          </div>
          <div className="stat-value">
            <RollingNumber
              value={
                today?.p50TtftMs !== null && today?.p50TtftMs !== undefined
                  ? `${today.p50TtftMs}ms`
                  : today?.avgTtftMs !== null && today?.avgTtftMs !== undefined
                    ? `${today.avgTtftMs}ms`
                    : '—'
              }
            />
          </div>
          <div className="kpi-spark-wrap">
            <Sparkline
              values={ttftSpark}
              height={24}
              color={CHART_SEMANTIC.muted}
              ariaLabel="24 小时首字延迟趋势"
            />
          </div>
          <div className="stat-meta tabular">
            {today?.p95TtftMs !== null && today?.p95TtftMs !== undefined ? (
              <>
                P95{' '}
                <span className={today.p95TtftMs >= 5000 ? 'latency-slow' : ''}>
                  {today.p95TtftMs}ms
                </span>
                {today.p99TtftMs !== null && today.p99TtftMs !== undefined
                  ? ` · P99 ${today.p99TtftMs}ms`
                  : ''}
              </>
            ) : (
              <>
                可用渠道 {stats?.runtime.enabledChannels ?? 0} /{' '}
                {stats?.runtime.totalChannels ?? 0}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Platform Revenue (Three-party Ledger Summary) card */}
      <div className="card savings-card">
        <div className="section-header" style={{ flexWrap: 'wrap' }}>
          <h2 className="section-title">平台收入</h2>
          <SegmentedControl
            options={LEDGER_RANGE_OPTIONS}
            value={ledgerDays}
            onChange={props.onChangeLedgerDays}
            ariaLabel="平台收入统计周期"
          />
        </div>

        {ledgerLoading && !ledgerSummary ? (
          <div className="skeleton" style={{ height: 92 }} />
        ) : !ledgerSummary ? (
          <div
            className="empty-state"
            style={{ padding: '24px 16px', gap: 8 }}
          >
            <span>账本汇总暂不可用</span>
            {ledgerError && (
              <span className="stat-meta" style={{ margin: 0 }}>
                {ledgerError}
              </span>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={props.onRetryLedger}
            >
              重试
            </button>
          </div>
        ) : (
          <div
            style={{
              opacity: ledgerLoading ? 0.65 : 1,
              transition: 'opacity 180ms ease',
            }}
          >
            {ledgerError && (
              <div className="inline-error-bar">
                <span>
                  刷新近 {ledgerDays} 天数据失败：{ledgerError}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={props.onRetryLedger}
                >
                  重试
                </button>
              </div>
            )}

            <div className="savings-grid">
              <div className="savings-hero">
                <div className="stat-label">
                  近 {ledgerSummary.days ?? Number(ledgerDays)} 天平台收入（抽成
                  + 自营）
                </div>
                <div className="savings-amount tabular">
                  <RollingNumber value={formatCredits(platformNetCny, props.credits)} />
                </div>
                <div className="stat-meta tabular">
                  {formatCnySigned(platformNetCny)}
                  {selfEarningCny > 0
                    ? ` · 含自营 ${formatCredits(selfEarningCny, props.credits)}`
                    : ''}
                </div>
              </div>

              <div className="savings-metrics tabular">
                <div className="savings-item">
                  <span className="savings-item-label">用户总扣费</span>
                  <CreditsAmount
                    cny={userChargeAbsCny}
                    credits={props.credits}
                    layout="stacked"
                    primaryClassName="savings-item-val"
                  />
                </div>
                <div className="savings-item">
                  <span className="savings-item-label">商家总收益</span>
                  <CreditsAmount
                    cny={merchantTotalCny}
                    credits={props.credits}
                    layout="stacked"
                    primaryClassName="savings-item-val"
                  />
                </div>
                <div className="savings-item">
                  <span className="savings-item-label">平台抽成</span>
                  <CreditsAmount
                    cny={commissionCny}
                    credits={props.credits}
                    layout="stacked"
                    primaryClassName="savings-item-val"
                  />
                </div>
                <div className="savings-item">
                  <span className="savings-item-label">平台调差</span>
                  <CreditsAmount
                    cny={adjustCny}
                    credits={props.credits}
                    layout="stacked"
                    primaryClassName="savings-item-val muted"
                  />
                </div>
              </div>
            </div>

            {byMerchant.length > 0 && (
              <div className="model-savings-strip tabular">
                {byMerchant.slice(0, 5).map((m) => (
                  <div
                    key={m.merchantId}
                    className="model-savings-chip"
                    title={`收益 ${formatCnySigned(m.earningCny ?? 0)} · 抽成 ${formatCnySigned(m.commissionCny ?? 0)}`}
                  >
                    <span className="model-savings-name">
                      {m.merchantName ||
                        (m.merchantId === 'mch_platform'
                          ? '平台自营'
                          : m.merchantId)}
                    </span>
                    <span className="model-savings-meta">
                      {m.requests ?? 0} 次
                    </span>
                    <span className="model-savings-val">
                      {formatCredits(m.earningCny ?? 0, props.credits)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Peak/Off-peak & Multi-model Savings comparison card */}
      {savings && activeSavings && (
        <div className="card savings-card">
          <div className="section-header" style={{ flexWrap: 'wrap' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <h2 className="section-title">包月 + 缓存省钱估算</h2>
              <span
                className={`pill ${
                  savings.period.currentPeriod === 'off_peak'
                    ? 'pill-success'
                    : 'pill-neutral'
                }`}
                title={savings.period.windowLabel}
              >
                {savings.period.currentPeriod === 'off_peak' ? (
                  <Moon size={11} strokeWidth={2} />
                ) : (
                  <Sun size={11} strokeWidth={2} />
                )}
                {savings.period.currentPeriod === 'off_peak'
                  ? `谷时 5 折中 · 剩 ${formatRelativeMinutes(savings.period.nextSwitchInMinutes)}`
                  : `峰时 · ${formatRelativeMinutes(savings.period.nextSwitchInMinutes)}后进谷时`}
              </span>
            </div>
            <SegmentedControl
              options={SAVINGS_RANGE_OPTIONS}
              value={savingsRange}
              onChange={setSavingsRange}
            />
          </div>

          <div className="savings-grid">
            <div className="savings-hero">
              <div className="stat-label">
                {savingsRange === 'today' ? '今日估算节省' : '近 7 天估算节省'}
              </div>
              <div className="savings-amount tabular">
                <RollingNumber value={formatCny(activeSavings.totalSavedCny)} />
              </div>
              <div className="stat-meta" title={savings.pricingNote}>
                原价约 {formatCny(activeSavings.baselineCostCny)} · 谷时占比{' '}
                {activeSavings.totalRequests > 0
                  ? `${Math.round(activeSavings.offPeakRequestRatio * 100)}%`
                  : '—'}
              </div>
            </div>

            <div className="savings-metrics tabular">
              <div className="savings-item">
                <span className="savings-item-label">缓存读节省</span>
                <span className="savings-item-val">
                  {formatCny(activeSavings.cacheSavedCny)}
                </span>
              </div>
              <div className="savings-item">
                <span className="savings-item-label">Tier 1 包月抵扣</span>
                <span className="savings-item-val">
                  {formatCny(activeSavings.monthlySavedCny)}
                </span>
              </div>
              <div className="savings-item">
                <span className="savings-item-label">谷时折扣节省</span>
                <span className="savings-item-val">
                  {formatCny(activeSavings.offPeakSavedCny)}
                </span>
              </div>
              <div className="savings-item">
                <span className="savings-item-label">按量兜底实付</span>
                <span className="savings-item-val muted">
                  {formatCny(activeSavings.estimatedPaygCostCny)}
                </span>
              </div>
            </div>
          </div>

          {activeSavings.byModel && activeSavings.byModel.length > 0 && (
            <div className="model-savings-strip tabular">
              {activeSavings.byModel.slice(0, 5).map((m) => (
                <div key={m.model} className="model-savings-chip">
                  <span
                    className="mono model-savings-name"
                    title={m.pricingLabel}
                  >
                    {m.model}
                  </span>
                  <span className="model-savings-meta">
                    {m.requests} 次 · 命中 {Math.round(m.cacheHitRate * 100)}%
                  </span>
                  <span className="model-savings-val">
                    省 {formatCny(m.totalSavedCny)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}
