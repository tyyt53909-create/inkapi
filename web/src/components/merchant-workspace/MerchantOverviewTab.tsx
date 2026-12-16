import {
  FileSpreadsheet,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  Unlock,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { CreditsSettings, MerchantOverviewResponse } from '../../api';
import {
  formatCommissionPercent,
  formatCreditsParts,
  formatTokens,
} from '../../utils/format';
import { CreditsAmount, SegmentedControl } from '../UiPrimitives';
import { MerchantWithdrawalPanel } from './MerchantWithdrawalPanel';
import type {
  BreakdownView,
  OverviewRangeDays,
} from './merchant-workspace-constants';

export function MerchantOverviewTab(props: {
  storeName: string;
  storeRep: number;
  routeFactor: number;
  effectiveCommissionRate: number;
  effectiveCredits: CreditsSettings;
  isMobile: boolean;
  overview: MerchantOverviewResponse | null;
  overviewLoading: boolean;
  overviewError: string;
  overviewDays: OverviewRangeDays;
  onChangeOverviewDays: (days: OverviewRangeDays) => void;
  onReloadOverview: () => void;
  onOpenCreateChannel: () => void;
  onOpenReconciliation: () => void;
  onOpenDeposit: (mode: 'lock' | 'unlock') => void;
}) {
  const {
    storeName,
    storeRep,
    routeFactor,
    effectiveCommissionRate,
    effectiveCredits,
    isMobile,
    overview,
    overviewLoading,
    overviewError,
    overviewDays,
  } = props;

  const [breakdownView, setBreakdownView] = useState<BreakdownView>('channel');
  const [hoveredBarIdx, setHoveredBarIdx] = useState<number | null>(null);

  const unitName = effectiveCredits.unitName || '积分';
  const currentMerchant = overview?.merchant ?? null;
  const wallet = overview?.wallet ?? null;
  const settlement = overview?.settlement ?? null;
  const analytics = overview?.analytics ?? null;
  const trendPoints = analytics?.trend ?? [];

  const maxTrendEarning = useMemo(() => {
    const vals = trendPoints.map((d) => Math.max(0, d.netEarningCny ?? 0));
    return Math.max(0.0001, ...vals);
  }, [trendPoints]);

  const hoveredPoint =
    hoveredBarIdx !== null ? (trendPoints[hoveredBarIdx] ?? null) : null;

  const depositBalanceCny = settlement?.depositBalanceCny ?? 0;
  const requiredDepositCny = settlement?.requiredDepositCny ?? 50;
  const depositShortfall =
    requiredDepositCny > 0 && depositBalanceCny < requiredDepositCny;
  const depositProgressPct =
    requiredDepositCny <= 0
      ? 100
      : Math.min(
          100,
          Math.round((depositBalanceCny / requiredDepositCny) * 100),
        );

  return (
    <>
      <div className="page-header" style={{ marginBottom: 18 }}>
        <div>
          <h1 className="page-title">{storeName}</h1>
          <p className="page-subtitle">积分结算、保证金与收益拆解</p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={props.onReloadOverview}
            disabled={overviewLoading}
          >
            <RefreshCw
              size={14}
              strokeWidth={1.7}
              className={overviewLoading ? 'icon-spin' : ''}
            />
            刷新
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={props.onOpenReconciliation}
          >
            <FileSpreadsheet size={14} strokeWidth={1.7} />
            导出对账单
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={props.onOpenCreateChannel}
          >
            <Plus size={15} strokeWidth={2} />
            新增自有渠道
          </button>
        </div>
      </div>

      {overviewError && !overview && (
        <div className="inline-error-bar">
          <span>{overviewError}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={props.onReloadOverview}
          >
            重试
          </button>
        </div>
      )}

      <div className="ws-hero-grid">
        {/* Single Ink-Black Anchor Card */}
        <div className="ws-ink-card">
          <div>
            <div className="ws-ink-top">
              <span className="ws-ink-label">
                {wallet
                  ? `统一钱包可用${unitName} · ${wallet.name}`
                  : `统一钱包可用${unitName}`}
              </span>
              <span className="mch-ink-disabled-pill" aria-disabled="true">
                站内{unitName}消费，暂未开放提现
              </span>
            </div>

            {overviewLoading && !overview ? (
              <div
                className="skeleton"
                style={{ height: 48, marginTop: 10, opacity: 0.2 }}
              />
            ) : !wallet ? (
              <div className="ws-ink-hero-val" style={{ fontSize: 22 }}>
                暂未绑定钱包
              </div>
            ) : wallet.spendableCny !== null ? (
              <div className="ws-ink-hero-val tabular">
                {formatCreditsParts(wallet.spendableCny, effectiveCredits).primary}
                <div
                  style={{
                    fontSize: 13,
                    fontWeight: 400,
                    color: 'var(--muted)',
                    marginTop: 4,
                  }}
                >
                  折合参考价{' '}
                  {
                    formatCreditsParts(wallet.spendableCny, effectiveCredits)
                      .secondary
                  }
                </div>
              </div>
            ) : (
              <div className="ws-ink-hero-val">不限额账户</div>
            )}
          </div>

          <div className="ws-ink-metrics tabular">
            <div>
              <div className="ws-ink-label">
                T+{settlement?.settlementDelayDays ?? 7} 待结算
              </div>
              <div className="ws-ink-metric-val">
                {
                  formatCreditsParts(
                    settlement?.pendingEarningCny ?? 0,
                    effectiveCredits,
                  ).primary
                }
              </div>
            </div>
            <div>
              <div className="ws-ink-label">累计净收益</div>
              <div className="ws-ink-metric-val">
                {
                  formatCreditsParts(
                    settlement?.earnedTotalCny ??
                      settlement?.settledTotalCny ??
                      currentMerchant?.earnedTotalCny ??
                      wallet?.earnedCny ??
                      0,
                    effectiveCredits,
                  ).primary
                }
              </div>
            </div>
            <div>
              <div className="ws-ink-label">已质押保证金</div>
              <div className="ws-ink-metric-val">
                {
                  formatCreditsParts(depositBalanceCny, effectiveCredits)
                    .primary
                }
              </div>
            </div>
          </div>

          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className="ws-ink-btn"
              onClick={() => props.onOpenDeposit('lock')}
            >
              <Lock size={13} strokeWidth={1.9} />
              质押保证金
            </button>
            <button
              type="button"
              className="mch-ink-outline-btn"
              onClick={() => props.onOpenDeposit('unlock')}
              disabled={depositBalanceCny <= 0}
            >
              <Unlock size={13} strokeWidth={1.8} />
              退回保证金
            </button>
          </div>
        </div>

        {/* Right Summary Card: Reputation, Deposit Threshold & Unfreeze Calendar */}
        <div className="card" style={{ marginBottom: 0 }}>
          <div className="section-header" style={{ marginBottom: 10 }}>
            <div className="flex-inline-wrap" style={{ gap: 8 }}>
              <ShieldCheck size={16} strokeWidth={1.7} color="var(--muted)" />
              <h2 className="section-title">信誉与保证金状态</h2>
            </div>
            {settlement?.settlementFrozen ||
            (settlement?.frozenEarningCny ?? 0) > 0 ? (
              <span className="pill pill-danger pill-xs">存在冻结</span>
            ) : depositShortfall ? (
              <span className="pill pill-warn pill-xs">待补押金</span>
            ) : (
              <span className="pill pill-success pill-xs">准入正常</span>
            )}
          </div>

          <div
            className="ws-mini-stats tabular"
            style={{ marginTop: 0, paddingTop: 0, borderTop: 'none' }}
          >
            <div>
              <div className="stat-label">信誉与路由权重</div>
              <div className="ws-mini-stat-val">
                {storeRep.toFixed(1)} · ×{routeFactor.toFixed(2)}
              </div>
            </div>
            <div>
              <div className="stat-label">公开渠道押金门槛</div>
              <div className="ws-mini-stat-val">
                {requiredDepositCny <= 0
                  ? '免押'
                  : formatCreditsParts(requiredDepositCny, effectiveCredits)
                      .primary}
              </div>
            </div>
            <div>
              <div className="stat-label">当前平台抽成</div>
              <div className="ws-mini-stat-val">
                {formatCommissionPercent(effectiveCommissionRate)}
              </div>
            </div>
          </div>

          {requiredDepositCny > 0 && (
            <div style={{ marginTop: 12 }}>
              <div className="wallet-progress-track" aria-label="保证金进度">
                <div
                  className={`wallet-progress-bar ${
                    depositShortfall ? 'warn' : ''
                  }`}
                  style={{ width: `${depositProgressPct}%` }}
                />
              </div>
            </div>
          )}

          {depositShortfall && (
            <div className="inline-warn-note" style={{ marginTop: 10 }}>
              <span>
                保证金低于公开渠道门槛（差额{' '}
                {
                  formatCreditsParts(
                    requiredDepositCny - depositBalanceCny,
                    effectiveCredits,
                  ).primary
                }
                ），公开渠道暂停调度。
              </span>
              <button
                type="button"
                className="link-inline-btn"
                style={{ flexShrink: 0 }}
                onClick={() => props.onOpenDeposit('lock')}
              >
                立即补足
              </button>
            </div>
          )}

          {(settlement?.settlementFrozen ||
            (settlement?.frozenEarningCny ?? 0) > 0) && (
            <div className="inline-warn-note" style={{ marginTop: 10 }}>
              <span>
                客诉仲裁冻结：
                {
                  formatCreditsParts(
                    settlement?.frozenEarningCny ?? 0,
                    effectiveCredits,
                  ).primary
                }
              </span>
            </div>
          )}

          <div
            style={{
              marginTop: 14,
              paddingTop: 12,
              borderTop: '1px solid var(--border-soft)',
            }}
          >
            <div className="stat-label" style={{ marginBottom: 8 }}>
              即将解冻日历
            </div>
            {!settlement || settlement.upcomingCalendar.length === 0 ? (
              <div className="stat-meta" style={{ margin: 0 }}>
                近期无待解冻批次
              </div>
            ) : (
              <div className="mch-calendar-list tabular">
                {settlement.upcomingCalendar.slice(0, 4).map((row) => (
                  <div key={row.date} className="mch-calendar-row">
                    <span className="mono" style={{ fontSize: 12 }}>
                      {row.date}
                    </span>
                    <span style={{ color: 'var(--meta)', fontSize: 12 }}>
                      {row.holdCount} 笔
                    </span>
                    <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                      +
                      {
                        formatCreditsParts(row.amountCny, effectiveCredits)
                          .primary
                      }
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <MerchantWithdrawalPanel onBalanceChanged={props.onReloadOverview} />

      {/* Revenue Trend & Breakdown Card */}
      <div className="card">
        <div className="section-header" style={{ flexWrap: 'wrap' }}>
          <div>
            <h2 className="section-title">收益趋势与拆解</h2>
          </div>
          <SegmentedControl<OverviewRangeDays>
            value={overviewDays}
            onChange={(d) => {
              props.onChangeOverviewDays(d);
              setHoveredBarIdx(null);
            }}
            options={[
              { value: '7', label: '近 7 天' },
              { value: '30', label: '近 30 天' },
            ]}
          />
        </div>

        {overviewLoading && !analytics ? (
          <div className="skeleton" style={{ height: 140 }} />
        ) : trendPoints.length === 0 ? (
          <div className="empty-state" style={{ padding: '28px 16px' }}>
            <span>所选周期暂无结算流水</span>
          </div>
        ) : (
          <div className="chart-stage">
            {hoveredPoint && hoveredBarIdx !== null && (
              <div
                className="chart-popover tabular"
                style={{
                  left: `${Math.min(
                    78,
                    Math.max(
                      22,
                      ((hoveredBarIdx + 0.5) /
                        Math.max(1, trendPoints.length)) *
                        100,
                    ),
                  )}%`,
                }}
              >
                <div className="chart-popover-time mono">
                  {hoveredPoint.date}
                </div>
                <div className="chart-popover-row">
                  <span>净收益</span>
                  <strong>
                    {
                      formatCreditsParts(
                        hoveredPoint.netEarningCny ?? 0,
                        effectiveCredits,
                      ).primary
                    }
                  </strong>
                </div>
                <div className="chart-popover-row">
                  <span>总流水</span>
                  <span>
                    {
                      formatCreditsParts(
                        hoveredPoint.grossCny ?? 0,
                        effectiveCredits,
                      ).primary
                    }
                  </span>
                </div>
                <div className="chart-popover-row">
                  <span>请求量</span>
                  <span>{hoveredPoint.requests} 次</span>
                </div>
              </div>
            )}

            <div
              className="bar-chart"
              style={{
                gridTemplateColumns: `repeat(${Math.max(
                  1,
                  trendPoints.length,
                )}, minmax(0, 1fr))`,
              }}
              onMouseLeave={() => setHoveredBarIdx(null)}
            >
              {trendPoints.map((pt, idx) => {
                const val = Math.max(0, pt.netEarningCny ?? 0);
                const pct =
                  val > 0
                    ? Math.max(8, Math.round((val / maxTrendEarning) * 100))
                    : 3;
                const isHovered = hoveredBarIdx === idx;
                return (
                  <div
                    key={pt.date}
                    className={`bar-col ${isHovered ? 'hovered' : ''}`}
                    onMouseEnter={() => setHoveredBarIdx(idx)}
                    onClick={() =>
                      setHoveredBarIdx((curr) => (curr === idx ? null : idx))
                    }
                  >
                    <div
                      className={`bar-fill ${val > 0 ? 'active' : ''}`}
                      style={{ height: `${pct}%` }}
                    />
                  </div>
                );
              })}
            </div>

            <div className="bar-axis tabular">
              <span>{trendPoints[0]?.date ?? ''}</span>
              <span>{trendPoints[trendPoints.length - 1]?.date ?? ''}</span>
            </div>
          </div>
        )}

        <div className="section-divider">
          <div
            className="flex-inline-wrap"
            style={{
              justifyContent: 'space-between',
              marginBottom: 12,
              gap: 10,
            }}
          >
            <SegmentedControl<BreakdownView>
              value={breakdownView}
              onChange={setBreakdownView}
              options={[
                { value: 'channel', label: '按渠道拆解' },
                { value: 'model', label: '按模型拆解' },
              ]}
            />
          </div>

          {breakdownView === 'channel' ? (
            (analytics?.byChannel?.length ?? 0) === 0 ? (
              <div className="empty-state" style={{ padding: '22px 12px' }}>
                <span>暂无渠道收益明细</span>
              </div>
            ) : isMobile ? (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                {(analytics?.byChannel ?? []).map((row) => {
                  const net = row.netEarningCny ?? 0;
                  const tok = row.tokens ?? 0;
                  const comm = row.platformCommissionCny ?? 0;
                  return (
                    <div
                      key={row.channelId}
                      className="mobile-entity-card tabular"
                    >
                      <div className="mobile-entity-top">
                        <div className="flex-inline-wrap" style={{ gap: 6 }}>
                          <strong>{row.channelName}</strong>
                          {row.isResale && (
                            <span className="pill pill-accent pill-xs">
                              转售
                            </span>
                          )}
                        </div>
                        <strong>
                          {formatCreditsParts(net, effectiveCredits).primary}
                        </strong>
                      </div>
                      <div className="mobile-entity-meta">
                        <span>请求 {row.requests} 次</span>
                        <span>Token {formatTokens(tok)}</span>
                        <span>
                          抽成{' '}
                          {formatCreditsParts(comm, effectiveCredits).primary}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table tabular">
                  <thead>
                    <tr>
                      <th>渠道</th>
                      <th>请求量</th>
                      <th>总 Token</th>
                      <th>净收益</th>
                      <th style={{ textAlign: 'right' }}>平台抽成</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(analytics?.byChannel ?? []).map((row) => {
                      const net = row.netEarningCny ?? 0;
                      const tok = row.tokens ?? 0;
                      const comm = row.platformCommissionCny ?? 0;
                      return (
                        <tr key={row.channelId}>
                          <td>
                            <div
                              className="flex-inline-wrap"
                              style={{ gap: 6 }}
                            >
                              <span style={{ fontWeight: 600 }}>
                                {row.channelName}
                              </span>
                              {row.isResale && (
                                <span className="pill pill-accent pill-xs">
                                  转售
                                </span>
                              )}
                            </div>
                          </td>
                          <td>{row.requests}</td>
                          <td>{formatTokens(tok)}</td>
                          <td>
                            <CreditsAmount
                              cny={net}
                              credits={effectiveCredits}
                            />
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <CreditsAmount
                              cny={comm}
                              credits={effectiveCredits}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : (analytics?.byModel?.length ?? 0) === 0 ? (
            <div className="empty-state" style={{ padding: '22px 12px' }}>
              <span>暂无模型收益明细</span>
            </div>
          ) : isMobile ? (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              {(analytics?.byModel ?? []).map((row) => {
                const net = row.netEarningCny ?? 0;
                const tok = row.tokens ?? 0;
                return (
                  <div key={row.model} className="mobile-entity-card tabular">
                    <div className="mobile-entity-top">
                      <strong className="mono" style={{ fontSize: 13 }}>
                        {row.model}
                      </strong>
                      <strong>
                        {formatCreditsParts(net, effectiveCredits).primary}
                      </strong>
                    </div>
                    <div className="mobile-entity-meta">
                      <span>请求 {row.requests} 次</span>
                      <span>Token {formatTokens(tok)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table tabular">
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>请求量</th>
                    <th>总 Token</th>
                    <th style={{ textAlign: 'right' }}>净收益</th>
                  </tr>
                </thead>
                <tbody>
                  {(analytics?.byModel ?? []).map((row) => {
                    const net = row.netEarningCny ?? 0;
                    const tok = row.tokens ?? 0;
                    return (
                      <tr key={row.model}>
                        <td className="mono" style={{ fontWeight: 600 }}>
                          {row.model}
                        </td>
                        <td>{row.requests}</td>
                        <td>{formatTokens(tok)}</td>
                        <td style={{ textAlign: 'right' }}>
                          <CreditsAmount cny={net} credits={effectiveCredits} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
