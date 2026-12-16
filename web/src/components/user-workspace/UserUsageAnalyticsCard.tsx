import { BarChart3, LineChart, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  formatApiError,
  type CreditsSettings,
  type MeHourlyUsagePoint,
  type MeUsageStatsResponse,
} from '../../api';
import {
  formatCnySigned,
  formatCreditsParts,
  formatTokens,
} from '../../utils/format';
import { cacheRatePercent, formatCacheRate } from '../../utils/cache';
import { loadUserPreferences } from '../../utils/preferences';
import {
  AreaTrendChart,
  CHART_PALETTE,
  CHART_SEMANTIC,
  DonutShareChart,
  type ChartSeries,
  type DonutSlice,
} from '../charts/VisualCharts';
import { SegmentedControl } from '../UiPrimitives';

type StatsRange = '24h' | '7' | '30';
type BuyerChartMetric = 'credits' | 'requests' | 'tokens' | 'cache';
type VisualStyle = 'line' | 'bar';

const RANGE_OPTIONS: Array<{ value: StatsRange; label: string }> = [
  { value: '24h', label: '24h' },
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
];

function formatHourShort(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:00`;
}

function formatHourSpan(ts: number): string {
  const h = new Date(ts).getHours();
  return `${String(h).padStart(2, '0')}:00 – ${String((h + 1) % 24).padStart(2, '0')}:00`;
}

export function UserUsageAnalyticsCard(props: {
  effectiveCredits: CreditsSettings;
  unitName: string;
  isMobile?: boolean;
  onHourlyData?: (points: MeHourlyUsagePoint[]) => void;
  onOpenCache?: (days: 7 | 30) => void;
}) {
  const {
    effectiveCredits,
    unitName,
    isMobile = false,
    onHourlyData,
    onOpenCache,
  } = props;
  const [range, setRange] = useState<StatsRange>(() =>
    loadUserPreferences().defaultStatsRange === '30' ? '30' : '7',
  );
  const [metric, setMetric] = useState<BuyerChartMetric>('credits');
  const [visualStyle, setVisualStyle] = useState<VisualStyle>('line');
  const [stats, setStats] = useState<MeUsageStatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [hoveredModelIdx, setHoveredModelIdx] = useState<number | null>(null);
  const reqIdRef = useRef(0);

  const fetchDays: 7 | 30 = range === '30' ? 30 : 7;

  const metricOptions = useMemo<
    Array<{ value: BuyerChartMetric; label: string }>
  >(
    () => [
      { value: 'credits', label: unitName },
      { value: 'requests', label: '请求' },
      { value: 'tokens', label: 'Token' },
      { value: 'cache', label: '缓存' },
    ],
    [unitName],
  );

  const loadStats = useCallback(
    async (targetDays: 7 | 30) => {
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setError('');
      try {
        const res = await api.getMyUsageStats(targetDays);
        if (reqId !== reqIdRef.current) return;
        setStats(res);
        if (res.hourly24h && onHourlyData) {
          onHourlyData(res.hourly24h);
        }
      } catch (err) {
        if (reqId !== reqIdRef.current) return;
        setError(formatApiError(err, '加载用量趋势失败'));
      } finally {
        if (reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [onHourlyData],
  );

  useEffect(() => {
    void loadStats(fetchDays);
  }, [fetchDays, loadStats]);

  const hourly = stats?.hourly24h ?? [];
  const daily = stats?.daily ?? [];
  const isHourly = range === '24h';

  const summaryTotals = useMemo(() => {
    if (!stats) return null;
    if (!isHourly) {
      const cacheHitRate =
        stats.totals.inputTokens > 0
          ? Math.min(1, stats.totals.cacheReadTokens / stats.totals.inputTokens)
          : 0;
      return {
        ...stats.totals,
        cacheHitRate,
      };
    }
    let requests = 0;
    let successRequests = 0;
    let errorRequests = 0;
    let inputTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let spentCny = 0;
    let spentCredits = 0;
    for (const h of hourly) {
      requests += h.requests;
      successRequests += h.successRequests;
      errorRequests += h.errorRequests;
      inputTokens += h.inputTokens;
      cacheReadTokens += h.cacheReadTokens;
      outputTokens += h.outputTokens;
      spentCny += h.spentCny;
      spentCredits += h.spentCredits;
    }
    return {
      requests,
      successRequests,
      errorRequests,
      successRate: requests > 0 ? successRequests / requests : 1,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      spentCny,
      spentCredits,
      cacheHitRate:
        inputTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : 0,
    };
  }, [stats, isHourly, hourly]);

  const chartLabels = useMemo(() => {
    if (isHourly) {
      return hourly.map((h) => formatHourShort(h.timestamp));
    }
    return daily.map((d) => (d.date.length >= 10 ? d.date.slice(5) : d.date));
  }, [isHourly, hourly, daily]);

  const chartSeries = useMemo<ChartSeries[]>(() => {
    const src = isHourly ? hourly : daily;
    if (metric === 'credits') {
      return [
        {
          id: 'credits',
          label: unitName,
          values: src.map((p) => p.spentCredits),
          color: CHART_SEMANTIC.accent,
        },
      ];
    }
    if (metric === 'cache') {
      return [
        {
          id: 'cache',
          label: '缓存命中率',
          values: src.map((p) =>
            p.inputTokens > 0
              ? cacheRatePercent(p.cacheReadTokens / p.inputTokens)
              : null,
          ),
          color: CHART_SEMANTIC.accent,
        },
      ];
    }
    if (metric === 'tokens') {
      const hasCache = src.some((p) => p.cacheReadTokens > 0);
      const list: ChartSeries[] = [
        {
          id: 'input',
          label: '输入 Token',
          values: src.map((p) => p.inputTokens),
          color: CHART_SEMANTIC.accent,
        },
        {
          id: 'output',
          label: '输出 Token',
          values: src.map((p) => p.outputTokens),
          color: CHART_SEMANTIC.ink,
          areaFill: false,
        },
      ];
      if (hasCache) {
        list.push({
          id: 'cache',
          label: '缓存读命中',
          values: src.map((p) => p.cacheReadTokens),
          color: CHART_PALETTE[2],
          areaFill: false,
        });
      }
      return list;
    }

    const hasErrors = src.some((p) => p.errorRequests > 0);
    const reqList: ChartSeries[] = [
      {
        id: 'requests',
        label: '请求次数',
        values: src.map((p) => p.requests),
        color: CHART_SEMANTIC.accent,
      },
    ];
    if (hasErrors) {
      reqList.push({
        id: 'errors',
        label: '异常',
        values: src.map((p) => p.errorRequests),
        color: CHART_SEMANTIC.danger,
        dashed: true,
        areaFill: false,
      });
    }
    return reqList;
  }, [isHourly, hourly, daily, metric, unitName]);

  const modelDonutSlices = useMemo<DonutSlice[]>(() => {
    if (!stats?.byModel?.length) return [];
    const totalSpent = stats.byModel.reduce((s, m) => s + m.spentCny, 0);
    return stats.byModel.slice(0, 6).map((m, idx) => ({
      id: m.model,
      label: m.model,
      value: totalSpent > 0 ? m.spentCny : m.requests,
      displayValue: formatCreditsParts(m.spentCny, effectiveCredits).primary,
      subLabel: `${m.requests} 次`,
      color: CHART_PALETTE[idx % CHART_PALETTE.length],
    }));
  }, [stats, effectiveCredits]);

  const formatYAxis = useCallback(
    (v: number) => {
      if (metric === 'tokens') return formatTokens(Math.round(v));
      if (metric === 'requests') return `${Math.round(v)}`;
      if (metric === 'cache') return `${Math.round(v)}%`;
      if (v === 0) return '0';
      if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
      return v >= 10 ? `${Math.round(v)}` : v.toFixed(1);
    },
    [metric],
  );

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="section-header" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <h2 className="section-title">用量趋势与模型拆解</h2>
          <SegmentedControl
            options={RANGE_OPTIONS}
            value={range}
            onChange={setRange}
            ariaLabel="统计时间窗口"
          />
        </div>

        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <SegmentedControl
            options={metricOptions}
            value={metric}
            onChange={setMetric}
            ariaLabel="趋势指标切换"
          />
          <div className="vchart-type-toggle" role="group" aria-label="图表形态">
            <button
              type="button"
              className={`vchart-type-btn ${visualStyle === 'line' ? 'active' : ''}`}
              onClick={() => setVisualStyle('line')}
              title="平滑曲线"
              aria-label="平滑曲线"
            >
              <LineChart size={14} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className={`vchart-type-btn ${visualStyle === 'bar' ? 'active' : ''}`}
              onClick={() => setVisualStyle('bar')}
              title="柱状对比"
              aria-label="柱状对比"
            >
              <BarChart3 size={14} strokeWidth={1.8} />
            </button>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => void loadStats(fetchDays)}
            disabled={loading}
            title="刷新趋势"
            aria-label="刷新用量趋势"
          >
            <RefreshCw
              size={14}
              strokeWidth={1.7}
              className={loading ? 'icon-spin' : ''}
            />
          </button>
        </div>
      </div>

      {error && !stats ? (
        <div className="inline-error-bar" style={{ marginBottom: 0 }}>
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void loadStats(fetchDays)}
          >
            重试
          </button>
        </div>
      ) : loading && !stats ? (
        <div className="skeleton" style={{ height: 220 }} />
      ) : stats && summaryTotals ? (
        <>
          <div
            className="vchart-kpi-strip tabular"
            style={{
              gridTemplateColumns: isMobile
                ? 'repeat(2, minmax(0, 1fr))'
                : 'repeat(4, minmax(0, 1fr))',
            }}
          >
            <div>
              <div className="stat-label">
                {isHourly ? '24h 消耗' : `近 ${stats.days} 天消耗`}
              </div>
              <div className="vchart-kpi-val">
                {
                  formatCreditsParts(summaryTotals.spentCny, effectiveCredits)
                    .primary
                }
              </div>
              <div className="vchart-kpi-sub">
                折合 {formatCnySigned(summaryTotals.spentCny)}
              </div>
            </div>
            <div>
              <div className="stat-label">请求总数</div>
              <div className="vchart-kpi-val">{summaryTotals.requests} 次</div>
              <div className="vchart-kpi-sub">
                成功率 {Math.round(summaryTotals.successRate * 100)}%
                {summaryTotals.errorRequests > 0
                  ? ` · 异常 ${summaryTotals.errorRequests}`
                  : ''}
              </div>
            </div>
            <div>
              <div className="stat-label">总 Token</div>
              <div className="vchart-kpi-val">
                {formatTokens(summaryTotals.totalTokens)}
              </div>
              <div className="vchart-kpi-sub">
                输入 {formatTokens(summaryTotals.inputTokens)} · 输出{' '}
                {formatTokens(summaryTotals.outputTokens)}
              </div>
            </div>
            <div>
              <div className="stat-label">缓存命中</div>
              <div
                className="vchart-kpi-val"
                style={{
                  color:
                    summaryTotals.cacheReadTokens > 0
                      ? 'var(--accent)'
                      : 'var(--fg)',
                }}
              >
                {summaryTotals.inputTokens > 0
                  ? `${Math.round(summaryTotals.cacheHitRate * 100)}%`
                  : '—'}
              </div>
              <div className="vchart-kpi-sub">
                命中 {formatTokens(summaryTotals.cacheReadTokens)}
                {onOpenCache && (
                  <>
                    {' · '}
                    <button
                      type="button"
                      className="cache-kpi-link"
                      onClick={() => onOpenCache?.(fetchDays)}
                    >
                      查看明细
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>

          <AreaTrendChart
            labels={chartLabels}
            series={chartSeries}
            chartType={visualStyle}
            stackedBars={metric === 'tokens'}
            height={208}
            yMaxOverride={metric === 'cache' ? 100 : undefined}
            formatYAxis={formatYAxis}
            ariaLabel="个人用量趋势图表"
            emptyText={
              metric === 'cache'
                ? summaryTotals.inputTokens > 0
                  ? '该时间段缓存命中为 0%'
                  : '暂无缓存数据'
                : isHourly
                  ? '近 24 小时暂无调用记录'
                  : `近 ${stats.days} 天暂无调用记录`
            }
            renderTooltip={(idx) => {
              if (isHourly) {
                const pt = hourly[idx];
                if (!pt) return null;
                return (
                  <>
                    <div className="chart-popover-time">
                      {formatHourSpan(pt.timestamp)}
                    </div>
                    <div className="chart-popover-row">
                      <span>消耗</span>
                      <strong>
                        {
                          formatCreditsParts(pt.spentCny, effectiveCredits)
                            .primary
                        }
                      </strong>
                    </div>
                    <div className="chart-popover-row">
                      <span>请求</span>
                      <strong>
                        {pt.requests} 次
                        {pt.errorRequests > 0 ? ` (异常 ${pt.errorRequests})` : ''}
                      </strong>
                    </div>
                    <div className="chart-popover-row">
                      <span>输入 / 输出</span>
                      <strong>
                        {formatTokens(pt.inputTokens)} /{' '}
                        {formatTokens(pt.outputTokens)}
                      </strong>
                    </div>
                    {pt.cacheReadTokens > 0 && (
                      <div className="chart-popover-row">
                        <span>缓存读</span>
                        <strong style={{ color: 'var(--accent)' }}>
                          {formatTokens(pt.cacheReadTokens)}
                        </strong>
                      </div>
                    )}
                    {pt.inputTokens > 0 && (
                      <div className="chart-popover-row">
                        <span>缓存命中率</span>
                        <strong style={{ color: 'var(--accent)' }}>
                          {formatCacheRate(
                            pt.cacheReadTokens / pt.inputTokens,
                            pt.inputTokens,
                          )}
                        </strong>
                      </div>
                    )}
                    {pt.avgTtftMs !== null && pt.avgTtftMs !== undefined && (
                      <div className="chart-popover-row">
                        <span>平均首字</span>
                        <strong>{pt.avgTtftMs} ms</strong>
                      </div>
                    )}
                  </>
                );
              }
              const pt = daily[idx];
              if (!pt) return null;
              return (
                <>
                  <div className="chart-popover-time">{pt.date}</div>
                  <div className="chart-popover-row">
                    <span>消耗</span>
                    <strong>
                      {formatCreditsParts(pt.spentCny, effectiveCredits).primary}
                    </strong>
                  </div>
                  <div className="chart-popover-row">
                    <span>请求</span>
                    <strong>
                      {pt.requests} 次
                      {pt.errorRequests > 0 ? ` (异常 ${pt.errorRequests})` : ''}
                    </strong>
                  </div>
                  <div className="chart-popover-row">
                    <span>输入 / 输出</span>
                    <strong>
                      {formatTokens(pt.inputTokens)} /{' '}
                      {formatTokens(pt.outputTokens)}
                    </strong>
                  </div>
                  {pt.cacheReadTokens > 0 && (
                    <div className="chart-popover-row">
                      <span>缓存读</span>
                      <strong style={{ color: 'var(--accent)' }}>
                        {formatTokens(pt.cacheReadTokens)}
                      </strong>
                    </div>
                  )}
                  {pt.inputTokens > 0 && (
                    <div className="chart-popover-row">
                      <span>缓存命中率</span>
                      <strong style={{ color: 'var(--accent)' }}>
                        {formatCacheRate(
                          pt.cacheReadTokens / pt.inputTokens,
                          pt.inputTokens,
                        )}
                      </strong>
                    </div>
                  )}
                  {pt.avgTtftMs !== null && pt.avgTtftMs !== undefined && (
                    <div className="chart-popover-row">
                      <span>平均首字</span>
                      <strong>{pt.avgTtftMs} ms</strong>
                    </div>
                  )}
                </>
              );
            }}
          />

          {stats.totals.requests > 0 && (
            <div
              className="vchart-breakdown-grid"
              style={{
                gridTemplateColumns: isMobile
                  ? 'minmax(0, 1fr)'
                  : 'minmax(0, 1.15fr) minmax(0, 0.85fr)',
              }}
            >
              <div>
                <div className="vchart-subhead">
                  模型消耗分布（近 {stats.days} 天）
                </div>
                <div className="vdonut-layout">
                  <DonutShareChart
                    slices={modelDonutSlices}
                    centerLabel="调用模型"
                    centerValue={`${stats.byModel.length} 个`}
                    size={138}
                    hoveredIndex={hoveredModelIdx}
                    onHoverIndex={setHoveredModelIdx}
                  />
                  <div className="vdonut-list tabular">
                    {stats.byModel.slice(0, 6).map((m, idx) => {
                      const pct = Math.round(m.shareRatio * 100);
                      const isHovered = hoveredModelIdx === idx;
                      const color = CHART_PALETTE[idx % CHART_PALETTE.length];
                      return (
                        <div
                          key={m.model}
                          className={`vdonut-list-row ${isHovered ? 'is-hovered' : ''}`}
                          onMouseEnter={() => setHoveredModelIdx(idx)}
                          onMouseLeave={() => setHoveredModelIdx(null)}
                        >
                          <span
                            className="vdonut-dot"
                            style={{ background: color }}
                          />
                          <span className="vdonut-name mono" title={m.model}>
                            {m.model}
                          </span>
                          <span className="vdonut-val">
                            {
                              formatCreditsParts(m.spentCny, effectiveCredits)
                                .primary
                            }
                          </span>
                          <span className="vdonut-pct">{pct}%</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div>
                <div className="vchart-subhead">
                  子 Key 用量排行（近 {stats.days} 天）
                </div>
                <div
                  style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
                >
                  {stats.byKey.slice(0, 6).map((k) => {
                    const pct = Math.max(
                      4,
                      Math.min(100, Math.round(k.shareRatio * 100)),
                    );
                    return (
                      <div key={k.keyId} className="tabular">
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            gap: 8,
                            fontSize: 12.5,
                          }}
                        >
                          <span
                            style={{
                              fontWeight: 600,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {k.keyName}{' '}
                            <span
                              className="mono"
                              style={{
                                fontWeight: 400,
                                fontSize: 11.5,
                                color: 'var(--meta)',
                              }}
                            >
                              {k.keyPrefix}
                            </span>
                          </span>
                          <span
                            style={{
                              color: 'var(--fg-2)',
                              flexShrink: 0,
                              fontWeight: 500,
                            }}
                          >
                            {
                              formatCreditsParts(k.spentCny, effectiveCredits)
                                .primary
                            }{' '}
                            <span style={{ color: 'var(--meta)' }}>
                              · {k.requests} 次
                            </span>
                          </span>
                        </div>
                        <div
                          className="wallet-progress-track"
                          style={{ marginTop: 4 }}
                        >
                          <div
                            className="wallet-progress-bar"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
