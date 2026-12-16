import { ArrowLeft, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  CacheStatsBreakdownRow,
  CacheStatsPayload,
} from '../../api';
import {
  AreaTrendChart,
  CHART_SEMANTIC,
  type ChartSeries,
} from '../../components/charts/VisualCharts';
import { Modal, SegmentedControl } from '../../components/UiPrimitives';
import { formatTokens } from '../../utils/format';
import {
  cacheRatePercent,
  clampCacheRate,
  formatCacheRate,
} from '../../utils/cache';

type CacheRange = 7 | 30;
type CacheRangeValue = '7' | '30';
type CacheMetric = 'hit' | 'read';

const RANGE_OPTIONS: Array<{ value: CacheRangeValue; label: string }> = [
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
];

const METRIC_OPTIONS: Array<{ value: CacheMetric; label: string }> = [
  { value: 'hit', label: '命中率' },
  { value: 'read', label: '缓存读' },
];

function BreakdownTable(props: {
  title: string;
  rows: CacheStatsBreakdownRow[];
  kind: 'key' | 'model';
  onDrillKey?: (row: CacheStatsBreakdownRow) => void;
}) {
  if (props.rows.length === 0) return null;
  const canDrill = props.kind === 'key' && props.onDrillKey;
  return (
    <section className="cache-section">
      <div className="lb-section-head">
        <span>{props.title}</span>
        <span>{props.rows.length} 项</span>
      </div>
      <div className="table-wrap">
        <table className="data-table cache-table">
          <thead>
            <tr>
              <th>{props.kind === 'key' ? '子 Key' : '模型'}</th>
              <th className="cache-col-secondary">请求</th>
              <th>缓存命中</th>
              <th>缓存读</th>
              <th className="cache-col-secondary">输入 Token</th>
              {canDrill && <th aria-label="下钻" />}
            </tr>
          </thead>
          <tbody className="tabular">
            {props.rows.map((row) => (
              <tr key={row.id}>
                <td>
                  {props.kind === 'key' ? (
                    <>
                      <div className="cache-name">{row.name}</div>
                      {row.prefix && (
                        <div className="cache-prefix mono">
                          {row.prefix}••••
                        </div>
                      )}
                    </>
                  ) : (
                    <span className="mono">{row.name}</span>
                  )}
                </td>
                <td className="cache-col-secondary">{row.requests}</td>
                <td>
                  <div className="cache-rate-cell">
                    <span>
                      {formatCacheRate(row.cacheHitRate, row.inputTokens)}
                    </span>
                    <span className="cache-rate-track" aria-hidden="true">
                      <i
                        style={{
                          width: `${clampCacheRate(row.cacheHitRate) * 100}%`,
                        }}
                      />
                    </span>
                  </div>
                </td>
                <td>{formatTokens(row.cacheReadTokens)}</td>
                <td className="cache-col-secondary">
                  {formatTokens(row.inputTokens)}
                </td>
                {canDrill && (
                  <td style={{ textAlign: 'right' }}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => props.onDrillKey?.(row)}
                    >
                      下钻
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export interface CacheInsightModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  backLabel?: string;
  initialDays?: CacheRange;
  load: (days: CacheRange) => Promise<CacheStatsPayload>;
  loadKey?: (keyId: string, days: CacheRange) => Promise<CacheStatsPayload>;
}

export function CacheInsightModal(props: CacheInsightModalProps) {
  const { open, onClose, title, subtitle, initialDays = 7 } = props;  const [range, setRange] = useState<CacheRangeValue>(
    initialDays === 30 ? '30' : '7',
  );
  const days: CacheRange = range === '30' ? 30 : 7;
  const [metric, setMetric] = useState<CacheMetric>('hit');
  const [data, setData] = useState<CacheStatsPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const [drillKey, setDrillKey] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const reqRef = useRef(0);
  const loadRef = useRef(props.load);
  const loadKeyRef = useRef(props.loadKey);
  loadRef.current = props.load;
  loadKeyRef.current = props.loadKey;

  useEffect(() => {
    if (open) return;
    reqRef.current += 1;
    setRange(initialDays === 30 ? '30' : '7');
    setDrillKey(null);
    setData(null);
    setError('');
    setLoading(false);
  }, [open, initialDays]);

  const reload = () => {
    setData(null);
    setReloadNonce((current) => current + 1);
  };

  useEffect(() => {
    if (!open) return;
    const req = ++reqRef.current;
    setLoading(true);
    setError('');
    const promise =
      drillKey && loadKeyRef.current
        ? loadKeyRef.current(drillKey.id, days)
        : loadRef.current(days);
    promise
      .then((payload) => {
        if (req === reqRef.current) setData(payload);
      })
      .catch((err) => {
        if (req === reqRef.current) {
          setError(err instanceof Error ? err.message : '缓存数据加载失败');
        }
      })
      .finally(() => {
        if (req === reqRef.current) setLoading(false);
      });
  }, [open, days, drillKey, reloadNonce]);

  const changeDays = (next: CacheRangeValue) => {
    setRange(next);
    setData(null);
  };

  const openKey = (row: CacheStatsBreakdownRow) => {
    if (!loadKeyRef.current) return;
    setDrillKey({ id: row.id, name: row.name });
    setData(null);
  };

  const goBack = () => {
    setDrillKey(null);
    setData(null);
  };

  const labels = (data?.daily ?? []).map((point) =>
    point.date.length >= 10 ? point.date.slice(5) : point.date,
  );

  const series: ChartSeries[] =
    metric === 'hit'
      ? [
          {
            id: 'cache-hit',
            label: '缓存命中率',
            values: (data?.daily ?? []).map((point) =>
              point.inputTokens > 0
                ? cacheRatePercent(point.cacheHitRate)
                : null,
            ),
            color: CHART_SEMANTIC.accent,
          },
        ]
      : [
          {
            id: 'cache-read',
            label: '缓存读',
            values: (data?.daily ?? []).map((point) => point.cacheReadTokens),
            color: CHART_SEMANTIC.sky,
          },
        ];

  const formatYAxis = (value: number) =>
    metric === 'hit' ? `${Math.round(value)}%` : formatTokens(Math.round(value));

  const modalTitle = drillKey
    ? `子 Key 缓存 · ${drillKey.name}`
    : title;

  return (
    <Modal open={open} onClose={onClose} title={modalTitle} size="lg">
      <div className="cache-modal-body">
        {drillKey ? (
          <div className="cache-modal-toolbar">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={goBack}
            >
              <ArrowLeft size={14} strokeWidth={1.8} />
              {props.backLabel ?? '返回成员缓存'}
            </button>
            <span className="cache-modal-sub">按模型拆解</span>
          </div>
        ) : (
          subtitle && <p className="cache-modal-sub">{subtitle}</p>
        )}

        <div className="cache-modal-toolbar">
          <SegmentedControl
            options={RANGE_OPTIONS}
            value={range}
            onChange={changeDays}
            ariaLabel="缓存统计窗口"
          />
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={reload}
            disabled={loading}
            title="刷新缓存数据"
            aria-label="刷新缓存数据"
          >
            <RefreshCw
              size={14}
              strokeWidth={1.7}
              className={loading ? 'icon-spin' : ''}
            />
          </button>
        </div>

        {error && !data ? (
          <div className="inline-error-bar" style={{ margin: 0 }}>
            <span>{error}</span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={reload}
            >
              重试
            </button>
          </div>
        ) : loading && !data ? (
          <div className="skeleton" style={{ height: 300 }} />
        ) : data ? (
          <>
            <div className="vchart-kpi-strip cache-kpi-strip tabular">
              <div>
                <div className="stat-label">缓存命中率</div>
                <div className="vchart-kpi-val">
                  {formatCacheRate(
                    data.totals.cacheHitRate,
                    data.totals.inputTokens,
                  )}
                </div>
                <div className="vchart-kpi-sub">
                  缓存读 {formatTokens(data.totals.cacheReadTokens)}
                </div>
              </div>
              <div>
                <div className="stat-label">请求总数</div>
                <div className="vchart-kpi-val">{data.totals.requests} 次</div>
                <div className="vchart-kpi-sub">{data.days} 天窗口</div>
              </div>
              <div>
                <div className="stat-label">输入 Token</div>
                <div className="vchart-kpi-val">
                  {formatTokens(data.totals.inputTokens)}
                </div>
                <div className="vchart-kpi-sub">
                  缓存读 {formatTokens(data.totals.cacheReadTokens)}
                </div>
              </div>
              <div>
                <div className="stat-label">缓存读 Token</div>
                <div className="vchart-kpi-val">
                  {formatTokens(data.totals.cacheReadTokens)}
                </div>
                <div className="vchart-kpi-sub">
                  占比 {formatCacheRate(data.totals.cacheHitRate, data.totals.inputTokens)}
                </div>
              </div>
            </div>

            <div className="cache-chart-card">
              <div className="cache-chart-head">
                <span className="cache-chart-title">
                  {metric === 'hit' ? '缓存命中率趋势' : '缓存读 Token 趋势'}
                </span>
                <SegmentedControl
                  options={METRIC_OPTIONS}
                  value={metric}
                  onChange={setMetric}
                  ariaLabel="缓存趋势指标切换"
                />
              </div>
              <AreaTrendChart
                labels={labels}
                series={series}
                chartType="line"
                height={210}
                yMaxOverride={metric === 'hit' ? 100 : undefined}
                formatYAxis={formatYAxis}
                ariaLabel="缓存趋势图表"
                emptyText={
                  data.totals.inputTokens > 0
                    ? `近 ${data.days} 天缓存命中为 0%`
                    : '暂无缓存数据'
                }
                renderTooltip={(idx) => {
                  const point = data.daily[idx];
                  if (!point) return null;
                  return (
                    <>
                      <div className="chart-popover-time">{point.date}</div>
                      <div className="chart-popover-row">
                        <span>缓存命中率</span>
                        <strong>
                          {formatCacheRate(
                            point.cacheHitRate,
                            point.inputTokens,
                          )}
                        </strong>
                      </div>
                      <div className="chart-popover-row">
                        <span>缓存读 / 输入</span>
                        <strong>
                          {formatTokens(point.cacheReadTokens)} /{' '}
                          {formatTokens(point.inputTokens)}
                        </strong>
                      </div>
                      <div className="chart-popover-row">
                        <span>请求</span>
                        <strong>{point.requests} 次</strong>
                      </div>
                    </>
                  );
                }}
              />
            </div>

            <BreakdownTable
              title="子 Key 缓存拆解"
              rows={data.byKey}
              kind="key"
              onDrillKey={loadKeyRef.current ? openKey : undefined}
            />
            <BreakdownTable
              title="模型缓存拆解"
              rows={data.byModel}
              kind="model"
            />

            {data.totals.requests === 0 && (
              <div className="cache-empty">
                近 {data.days} 天暂无缓存数据
              </div>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
