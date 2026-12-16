import { BarChart3, LineChart } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import type { OverviewStats, TrendsPayload } from '../../api';
import { SegmentedControl } from '../../components/UiPrimitives';
import {
  AreaTrendChart,
  CHART_PALETTE,
  CHART_SEMANTIC,
  type ChartSeries,
} from '../../components/charts/VisualCharts';
import { formatCny, formatTokens } from '../../utils/format';

export type ChartRange = '24h' | '7d' | '30d';
export type ChartMetric =
  | 'requests'
  | 'tokens'
  | 'cost'
  | 'latency'
  | 'cacheHitRate'
  | 'saved';
type VisualStyle = 'line' | 'bar';

const CHART_RANGE_OPTIONS: Array<{ value: ChartRange; label: string }> = [
  { value: '24h', label: '24h' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
];

const HOURLY_METRIC_OPTIONS: Array<{ value: ChartMetric; label: string }> = [
  { value: 'requests', label: '请求' },
  { value: 'tokens', label: 'Token' },
  { value: 'cost', label: '费用' },
  { value: 'latency', label: '延迟' },
];

const DAILY_METRIC_OPTIONS: Array<{ value: ChartMetric; label: string }> = [
  { value: 'requests', label: '请求' },
  { value: 'tokens', label: 'Token' },
  { value: 'cost', label: '费用' },
  { value: 'latency', label: '延迟' },
  { value: 'cacheHitRate', label: '命中率' },
  { value: 'saved', label: '节省' },
];

function formatHourShort(ts: number): string {
  return `${String(new Date(ts).getHours()).padStart(2, '0')}:00`;
}

function formatHourSpan(ts: number): string {
  const h = new Date(ts).getHours();
  return `${String(h).padStart(2, '0')}:00 – ${String((h + 1) % 24).padStart(2, '0')}:00`;
}

export function OverviewTrendChartCard(props: {
  stats: OverviewStats | null;
  trends: TrendsPayload | null;
  trendsLoading: boolean;
  chartRange: ChartRange;
  onChangeRange: (next: ChartRange) => void;
}) {
  const { stats, trends, trendsLoading, chartRange } = props;
  const [chartMetric, setChartMetric] = useState<ChartMetric>('requests');
  const [visualStyle, setVisualStyle] = useState<VisualStyle>('line');

  const handleRangeChange = (next: ChartRange) => {
    props.onChangeRange(next);
    if (
      next === '24h' &&
      (chartMetric === 'cacheHitRate' || chartMetric === 'saved')
    ) {
      setChartMetric('requests');
    }
  };

  const hourly = stats?.hourly24h ?? [];
  const daily = trends?.daily ?? [];
  const isHourly = chartRange === '24h';

  const labels = useMemo(() => {
    if (isHourly) {
      return hourly.map((h) => formatHourShort(h.timestamp));
    }
    return daily.map((d) => (d.date.length >= 10 ? d.date.slice(5) : d.date));
  }, [isHourly, hourly, daily]);

  const series = useMemo<ChartSeries[]>(() => {
    if (isHourly) {
      if (chartMetric === 'tokens') {
        const hasSplit = hourly.some(
          (h) => h.inputTokens !== undefined || h.outputTokens !== undefined,
        );
        if (!hasSplit) {
          return [
            {
              id: 'tokens',
              label: '总 Token',
              values: hourly.map((h) => h.tokens),
              color: CHART_SEMANTIC.accent,
            },
          ];
        }
        const hasCache = hourly.some((h) => h.cacheReadTokens > 0);
        const list: ChartSeries[] = [
          {
            id: 'input',
            label: '输入 Token',
            values: hourly.map((h) => h.inputTokens ?? h.tokens),
            color: CHART_SEMANTIC.accent,
          },
          {
            id: 'output',
            label: '输出 Token',
            values: hourly.map((h) => h.outputTokens ?? 0),
            color: CHART_SEMANTIC.ink,
            areaFill: false,
          },
        ];
        if (hasCache) {
          list.push({
            id: 'cache',
            label: '缓存读',
            values: hourly.map((h) => h.cacheReadTokens),
            color: CHART_PALETTE[2],
            areaFill: false,
          });
        }
        return list;
      }

      if (chartMetric === 'cost') {
        return [
          {
            id: 'cost',
            label: '费用 (¥)',
            values: hourly.map(
              (h) => h.costCny ?? h.estimatedPaygCostCny ?? 0,
            ),
            color: CHART_SEMANTIC.accent,
          },
        ];
      }

      if (chartMetric === 'latency') {
        return [
          {
            id: 'ttft',
            label: '平均首字 (ms)',
            values: hourly.map((h) => h.avgTtftMs ?? null),
            color: CHART_SEMANTIC.ink,
          },
        ];
      }

      const hasErrors = hourly.some((h) => h.errors > 0);
      const reqList: ChartSeries[] = [
        {
          id: 'requests',
          label: '请求',
          values: hourly.map((h) => h.requests),
          color: CHART_SEMANTIC.accent,
        },
      ];
      if (hasErrors) {
        reqList.push({
          id: 'errors',
          label: '异常',
          values: hourly.map((h) => h.errors),
          color: CHART_SEMANTIC.danger,
          dashed: true,
          areaFill: false,
        });
      }
      return reqList;
    }

    // 7d / 30d daily series
    if (chartMetric === 'tokens') {
      const hasCache = daily.some((d) => d.cacheReadTokens > 0);
      const list: ChartSeries[] = [
        {
          id: 'input',
          label: '输入 Token',
          values: daily.map((d) => d.inputTokens),
          color: CHART_SEMANTIC.accent,
        },
        {
          id: 'output',
          label: '输出 Token',
          values: daily.map((d) => d.outputTokens),
          color: CHART_SEMANTIC.ink,
          areaFill: false,
        },
      ];
      if (hasCache) {
        list.push({
          id: 'cache',
          label: '缓存读',
          values: daily.map((d) => d.cacheReadTokens),
          color: CHART_PALETTE[2],
          areaFill: false,
        });
      }
      return list;
    }

    if (chartMetric === 'cost') {
      return [
        {
          id: 'payg',
          label: '按量实付',
          values: daily.map((d) => d.estimatedPaygCostCny),
          color: CHART_SEMANTIC.accent,
        },
        {
          id: 'baseline',
          label: '估算原价',
          values: daily.map((d) => d.baselineCostCny),
          color: CHART_SEMANTIC.muted,
          dashed: true,
          areaFill: false,
        },
      ];
    }

    if (chartMetric === 'latency') {
      return [
        {
          id: 'p50',
          label: 'P50 TTFT',
          values: daily.map((d) => d.p50TtftMs ?? d.avgTtftMs ?? null),
          color: CHART_SEMANTIC.accent,
        },
        {
          id: 'p95',
          label: 'P95 TTFT',
          values: daily.map((d) => d.p95TtftMs ?? null),
          color: CHART_SEMANTIC.ink,
          dashed: true,
          areaFill: false,
        },
      ];
    }

    if (chartMetric === 'cacheHitRate') {
      return [
        {
          id: 'cacheHitRate',
          label: '缓存命中率',
          values: daily.map((d) => Math.round(d.cacheHitRate * 1000) / 10),
          color: CHART_SEMANTIC.accent,
        },
      ];
    }

    if (chartMetric === 'saved') {
      return [
        {
          id: 'saved',
          label: '估算节省',
          values: daily.map((d) => d.totalSavedCny),
          color: CHART_SEMANTIC.success,
        },
      ];
    }

    const hasErrors = daily.some((d) => d.errorRequests > 0);
    const reqList: ChartSeries[] = [
      {
        id: 'requests',
        label: '总请求',
        values: daily.map((d) => d.requests),
        color: CHART_SEMANTIC.accent,
      },
    ];
    if (hasErrors) {
      reqList.push({
        id: 'errors',
        label: '异常',
        values: daily.map((d) => d.errorRequests),
        color: CHART_SEMANTIC.danger,
        dashed: true,
        areaFill: false,
      });
    }
    return reqList;
  }, [isHourly, hourly, daily, chartMetric]);

  const formatYAxis = useCallback(
    (v: number) => {
      if (chartMetric === 'tokens') return formatTokens(Math.round(v));
      if (chartMetric === 'cacheHitRate') return `${Math.round(v)}%`;
      if (chartMetric === 'latency') return `${Math.round(v)}ms`;
      if (chartMetric === 'cost' || chartMetric === 'saved') {
        if (v === 0) return '¥0';
        return v >= 10 ? `¥${Math.round(v)}` : `¥${v.toFixed(2)}`;
      }
      return `${Math.round(v)}`;
    },
    [chartMetric],
  );

  return (
    <div className="card">
      <div className="section-header" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <h2 className="section-title">
            {chartRange === '24h'
              ? '近 24 小时走势'
              : chartRange === '7d'
                ? '近 7 天趋势'
                : '近 30 天趋势'}
          </h2>
          <SegmentedControl
            options={CHART_RANGE_OPTIONS}
            value={chartRange}
            onChange={handleRangeChange}
          />
        </div>
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <SegmentedControl
            options={
              chartRange === '24h' ? HOURLY_METRIC_OPTIONS : DAILY_METRIC_OPTIONS
            }
            value={chartMetric}
            onChange={setChartMetric}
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
        </div>
      </div>

      <AreaTrendChart
        labels={labels}
        series={series}
        chartType={visualStyle}
        stackedBars={chartMetric === 'tokens'}
        height={212}
        yMaxOverride={chartMetric === 'cacheHitRate' ? 100 : undefined}
        formatYAxis={formatYAxis}
        ariaLabel="运营趋势分布图表"
        emptyText={
          trendsLoading && !isHourly
            ? '趋势同步中…'
            : isHourly
              ? '近 24 小时暂无调用记录'
              : '该时间段内暂无调用记录'
        }
        renderTooltip={(idx) => {
          if (isHourly) {
            const h = hourly[idx];
            if (!h) return null;
            const cost = h.costCny ?? h.estimatedPaygCostCny ?? 0;
            return (
              <>
                <div className="chart-popover-time">
                  {formatHourSpan(h.timestamp)}
                </div>
                <div className="chart-popover-row">
                  <span>请求</span>
                  <strong>{h.requests}</strong>
                </div>
                <div className="chart-popover-row">
                  <span>Token</span>
                  <strong>{formatTokens(h.tokens)}</strong>
                </div>
                {cost > 0 && (
                  <div className="chart-popover-row">
                    <span>费用</span>
                    <strong>{formatCny(cost)}</strong>
                  </div>
                )}
                {h.cacheReadTokens > 0 && (
                  <div className="chart-popover-row">
                    <span>缓存命中</span>
                    <strong style={{ color: 'var(--accent)' }}>
                      {formatTokens(h.cacheReadTokens)}
                    </strong>
                  </div>
                )}
                {h.avgTtftMs !== null && h.avgTtftMs !== undefined && (
                  <div className="chart-popover-row">
                    <span>平均首字</span>
                    <strong>{h.avgTtftMs}ms</strong>
                  </div>
                )}
                {h.errors > 0 && (
                  <div className="chart-popover-row">
                    <span>异常</span>
                    <strong style={{ color: 'var(--danger)' }}>
                      {h.errors}
                    </strong>
                  </div>
                )}
              </>
            );
          }

          const d = daily[idx];
          if (!d) return null;
          return (
            <>
              <div className="chart-popover-time">{d.date}</div>
              <div className="chart-popover-row">
                <span>请求 / 成功率</span>
                <strong>
                  {d.requests} · {Math.round(d.successRate * 100)}%
                </strong>
              </div>
              <div className="chart-popover-row">
                <span>输入 / 输出</span>
                <strong>
                  {formatTokens(d.inputTokens)} / {formatTokens(d.outputTokens)}
                </strong>
              </div>
              <div className="chart-popover-row">
                <span>缓存命中</span>
                <strong style={{ color: 'var(--accent)' }}>
                  {Math.round(d.cacheHitRate * 100)}%
                </strong>
              </div>
              <div className="chart-popover-row">
                <span>按量实付</span>
                <strong>{formatCny(d.estimatedPaygCostCny)}</strong>
              </div>
              <div className="chart-popover-row">
                <span>估算节省</span>
                <strong>{formatCny(d.totalSavedCny)}</strong>
              </div>
              {d.p95TtftMs !== null && d.p95TtftMs !== undefined && (
                <div className="chart-popover-row">
                  <span>TTFT P50 / P95</span>
                  <strong>
                    {d.p50TtftMs ?? '—'} / {d.p95TtftMs}ms
                  </strong>
                </div>
              )}
            </>
          );
        }}
      />
    </div>
  );
}
