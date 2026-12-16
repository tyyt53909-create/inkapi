import { useEffect, useMemo, useState } from 'react';
import { api, type TrendsPayload } from '../../api';
import {
  AreaTrendChart,
  CHART_PALETTE,
  CHART_SEMANTIC,
  DonutShareChart,
  type DonutSlice,
} from '../../components/charts/VisualCharts';

function beijingTodayKey(now = Date.now()): string {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function formatCny(n: number): string {
  if (!Number.isFinite(n)) return '¥0.00';
  if (n >= 10000) return `¥${(n / 10000).toFixed(2)}万`;
  return `¥${n.toFixed(2)}`;
}

export function BudgetCenterSection(props: {
  trends: TrendsPayload | null;
  trendsLoading: boolean;
  surgeThresholdPct?: number;
}) {
  const { trends, trendsLoading } = props;
  const [remoteThreshold, setRemoteThreshold] = useState<number | null>(null);
  useEffect(() => {
    if (props.surgeThresholdPct !== undefined) return;
    let cancelled = false;
    api
      .getSettings()
      .then((res) => {
        const pct = res.settings.alertThresholds?.dailyCostSurgePct;
        if (!cancelled && typeof pct === 'number' && Number.isFinite(pct)) {
          setRemoteThreshold(pct);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [props.surgeThresholdPct]);
  const thresholdPct = props.surgeThresholdPct ?? remoteThreshold ?? 50;
  const [hoveredModelIdx, setHoveredModelIdx] = useState<number | null>(null);

  const stats = useMemo(() => {
    if (!trends || trends.daily.length === 0) return null;
    const monthStart = `${beijingTodayKey().slice(0, 7)}-01`;
    // Prefer the backend's true month-to-date total; the trend window may be
    // shorter than the elapsed month (e.g. a 7-day window mid-month).
    const monthCost =
      typeof trends.monthToDateCostCny === 'number'
        ? Math.max(0, trends.monthToDateCostCny)
        : trends.daily
            .filter((d) => d.date >= monthStart)
            .reduce((s, d) => s + Math.max(0, d.estimatedPaygCostCny || 0), 0);
    const n = trends.daily.length;
    const today = trends.daily[n - 1]!;
    const yesterday = n > 1 ? trends.daily[n - 2]! : null;
    const todayCost = Math.max(0, today.estimatedPaygCostCny || 0);
    const yCost = yesterday ? Math.max(0, yesterday.estimatedPaygCostCny || 0) : 0;
    let surge: number | 'new' | null = null;
    if (todayCost > 0 && yCost <= 0) surge = 'new';
    else if (todayCost > 0 && yCost > 0) {
      surge = Math.round(((todayCost - yCost) / yCost) * 1000) / 10;
    }
    // Mirror backend noise floor: tiny first spend of the day is not a surge.
    const breached =
      (surge === 'new' && todayCost >= 1) ||
      (typeof surge === 'number' && surge >= thresholdPct);
    return { monthStart, monthCost, todayCost, yCost, surge, breached };
  }, [trends, thresholdPct]);

  const modelSlices = useMemo<DonutSlice[]>(() => {
    if (!trends?.byModel.length) return [];
    return [...trends.byModel]
      .sort((a, b) => b.estimatedPaygCostCny - a.estimatedPaygCostCny)
      .slice(0, 6)
      .map((m, idx) => ({
        id: m.model,
        label: m.model,
        value: Math.max(0, m.estimatedPaygCostCny),
        displayValue: formatCny(Math.max(0, m.estimatedPaygCostCny)),
        color: CHART_PALETTE[idx % CHART_PALETTE.length],
      }));
  }, [trends]);

  const dailyLabels = useMemo(
    () => (trends?.daily ?? []).map((d) => d.date.slice(5)),
    [trends],
  );
  const dailyCostValues = useMemo(
    () =>
      (trends?.daily ?? []).map((d) =>
        Math.max(0, d.estimatedPaygCostCny || 0),
      ),
    [trends],
  );

  if (!trends && !trendsLoading) return null;

  const surgeText =
    stats === null
      ? '—'
      : stats.surge === 'new'
        ? 'new（昨日 ¥0.00)'
        : typeof stats.surge === 'number'
          ? `${stats.surge >= 0 ? '+' : ''}${stats.surge.toFixed(1)}%`
          : '平稳';

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="section-header" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <h2 className="section-title">成本预算中心</h2>
          {stats && (
            <span className="pill pill-neutral pill-xs tabular">
              本月累计 {formatCny(stats.monthCost)}
            </span>
          )}
          {stats && (
            <span
              className={`pill pill-xs tabular ${stats.breached ? 'pill-danger' : 'pill-neutral'}`}
            >
              日环比 {surgeText}
            </span>
          )}
        </div>
        <span className="stat-meta" style={{ margin: 0 }}>
          月封顶 403 硬拦截 · 日环比 ≥{thresholdPct}% 告警 · 模型归因
        </span>
      </div>

      {trendsLoading || !trends || !stats ? (
        <div className="skeleton" style={{ height: 180 }} />
      ) : (
        <>
          <div className="vdonut-section-stack">
            <div className="vdonut-banner">
              <DonutShareChart
                slices={modelSlices}
                centerLabel="模型归因"
                centerValue={`${modelSlices.length} 个`}
                size={124}
                hoveredIndex={hoveredModelIdx}
                onHoverIndex={setHoveredModelIdx}
              />
              <div className="vdonut-banner-grid tabular">
                {modelSlices.map((s, idx) => {
                  const total = modelSlices.reduce((a, b) => a + b.value, 0);
                  const pct =
                    total > 0 ? Math.round((s.value / total) * 100) : 0;
                  return (
                    <div
                      key={s.id}
                      className={`vdonut-list-row ${hoveredModelIdx === idx ? 'is-hovered' : ''}`}
                      onMouseEnter={() => setHoveredModelIdx(idx)}
                      onMouseLeave={() => setHoveredModelIdx(null)}
                    >
                      <span
                        className="vdonut-dot"
                        style={{ background: s.color }}
                      />
                      <span className="vdonut-name" title={s.label}>
                        {s.label}
                      </span>
                      <span className="vdonut-val">{s.displayValue}</span>
                      <span className="vdonut-pct">{pct}%</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div style={{ marginTop: 12 }}>
            <AreaTrendChart
              labels={dailyLabels}
              series={[
                {
                  id: 'daily-cost',
                  label: '每日按量成本（¥）',
                  values: dailyCostValues,
                  color: CHART_SEMANTIC.accent,
                  areaFill: true,
                },
              ]}
              height={168}
              formatYAxis={(v) => `¥${v >= 1000 ? `${(v / 1000).toFixed(1)}K` : v.toFixed(v >= 10 ? 0 : 1)}`}
              renderTooltip={(idx) => {
                const d = trends.daily[idx];
                if (!d) return null;
                return (
                  <div>
                    <div style={{ fontWeight: 600 }}>{d.date}</div>
                    <div className="tabular">
                      按量 {formatCny(d.estimatedPaygCostCny)} · {d.requests} 次
                    </div>
                  </div>
                );
              }}
              emptyText="暂无成本数据"
              ariaLabel="每日成本趋势"
            />
          </div>
        </>
      )}
    </div>
  );
}
