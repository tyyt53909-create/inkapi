import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

/**
 * Warm paper Morandi chart palette (theme-reactive via CSS custom properties).
 * Light: bronze accent + warm ink + slate/terracotta/sage/linen.
 * Dark ([data-theme="dark"]): candle gold + warm ivory + calm Morandi tones.
 */
export const CHART_PALETTE = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
] as const;

export const CHART_SEMANTIC = {
  accent: 'var(--chart-accent)',
  ink: 'var(--chart-ink)',
  sky: 'var(--chart-sky)',
  muted: 'var(--chart-muted)',
  danger: 'var(--chart-danger)',
  success: 'var(--chart-success)',
  warn: 'var(--chart-warn)',
} as const;

export interface ChartSeries {
  id: string;
  label: string;
  values: Array<number | null>;
  color: string;
  dashed?: boolean;
  areaFill?: boolean;
}

export interface AreaTrendChartProps {
  labels: string[];
  series: ChartSeries[];
  chartType?: 'line' | 'bar';
  stackedBars?: boolean;
  height?: number;
  yMaxOverride?: number;
  formatYAxis?: (value: number) => string;
  renderTooltip?: (index: number) => ReactNode;
  emptyText?: string;
  ariaLabel?: string;
}

interface Pt {
  x: number;
  y: number;
}

/**
 * Fritsch-Carlson monotone cubic spline so trend lines look fluid like
 * Apple Stocks / New-API / Sub2API without ever dipping below 0 on sparse data.
 */
function buildMonotoneSpline(points: Pt[]): string {
  if (points.length === 0) return '';
  if (points.length === 1) {
    return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  }
  if (points.length === 2) {
    return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)} L ${points[1].x.toFixed(1)} ${points[1].y.toFixed(1)}`;
  }

  const n = points.length;
  const dx: number[] = new Array(n - 1);
  const dy: number[] = new Array(n - 1);
  const slope: number[] = new Array(n - 1);

  for (let i = 0; i < n - 1; i += 1) {
    dx[i] = Math.max(0.0001, points[i + 1].x - points[i].x);
    dy[i] = points[i + 1].y - points[i].y;
    slope[i] = dy[i] / dx[i];
  }

  const tangents: number[] = new Array(n);
  tangents[0] = slope[0];
  tangents[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    if (slope[i - 1] * slope[i] <= 0) {
      tangents[i] = 0;
    } else {
      const common = dx[i - 1] + dx[i];
      tangents[i] =
        (3 * common) /
        ((common + dx[i]) / slope[i - 1] + (common + dx[i - 1]) / slope[i]);
    }
  }

  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const segDx = dx[i] / 3;
    const cp1x = points[i].x + segDx;
    const cp1y = points[i].y + tangents[i] * segDx;
    const cp2x = points[i + 1].x - segDx;
    const cp2y = points[i + 1].y - tangents[i + 1] * segDx;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${points[i + 1].x.toFixed(1)} ${points[i + 1].y.toFixed(1)}`;
  }
  return d;
}

/**
 * Splits a series with nullable gaps into contiguous monotone curve segments.
 */
function buildSegmentedPaths(
  values: Array<number | null>,
  getX: (i: number) => number,
  getY: (v: number) => number,
  baselineY: number,
): Array<{ linePath: string; areaPath: string; points: Pt[] }> {
  const segments: Pt[][] = [];
  let current: Pt[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    if (val === null || val === undefined || !Number.isFinite(val)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    } else {
      current.push({ x: getX(i), y: getY(val) });
    }
  }
  if (current.length > 0) segments.push(current);

  return segments.map((pts) => {
    const linePath = buildMonotoneSpline(pts);
    const first = pts[0];
    const last = pts[pts.length - 1];
    const areaPath =
      pts.length >= 2
        ? `${linePath} L ${last.x.toFixed(1)} ${baselineY.toFixed(1)} L ${first.x.toFixed(1)} ${baselineY.toFixed(1)} Z`
        : '';
    return { linePath, areaPath, points: pts };
  });
}

function computeNiceMax(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 1;
  const exp = Math.floor(Math.log10(rawMax));
  const mag = 10 ** exp;
  const norm = rawMax / mag;
  let nice = 1;
  if (norm <= 1) nice = 1;
  else if (norm <= 1.2) nice = 1.2;
  else if (norm <= 1.5) nice = 1.5;
  else if (norm <= 2) nice = 2;
  else if (norm <= 2.5) nice = 2.5;
  else if (norm <= 3) nice = 3;
  else if (norm <= 4) nice = 4;
  else if (norm <= 5) nice = 5;
  else if (norm <= 6) nice = 6;
  else if (norm <= 8) nice = 8;
  else nice = 10;
  return nice * mag;
}

function defaultFormatAxis(value: number): string {
  if (value === 0) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}K`;
  if (value >= 10) return `${Math.round(value)}`;
  if (value >= 1) return Number.isInteger(value) ? `${value}` : value.toFixed(1);
  return value.toFixed(2);
}

export function AreaTrendChart(props: AreaTrendChartProps) {
  const {
    labels,
    series,
    chartType = 'line',
    stackedBars = false,
    height = 204,
    yMaxOverride,
    formatYAxis = defaultFormatAxis,
    renderTooltip,
    emptyText,
    ariaLabel = '数据趋势图表',
  } = props;

  const uid = useId().replace(/:/g, '');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(640);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [hiddenSeriesIds, setHiddenSeriesIds] = useState<Set<string>>(
    () => new Set(),
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const next = Math.max(260, Math.round(el.getBoundingClientRect().width));
      setWidth((prev) => (Math.abs(prev - next) >= 2 ? next : prev));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const visibleSeries = useMemo(
    () => series.filter((s) => !hiddenSeriesIds.has(s.id)),
    [series, hiddenSeriesIds],
  );

  const count = labels.length;
  const padLeft = 46;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 26;
  const plotW = Math.max(120, width - padLeft - padRight);
  const plotH = Math.max(80, height - padTop - padBottom);
  const baselineY = padTop + plotH;

  const { yMax, hasAnyPositive } = useMemo(() => {
    let maxV = 0;
    let positive = false;
    if (chartType === 'bar' && stackedBars && visibleSeries.length > 1) {
      for (let i = 0; i < count; i += 1) {
        let sum = 0;
        for (const s of visibleSeries) {
          const v = s.values[i];
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            sum += v;
            positive = true;
          }
        }
        if (sum > maxV) maxV = sum;
      }
    } else {
      for (const s of visibleSeries) {
        for (const v of s.values) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            positive = true;
            if (v > maxV) maxV = v;
          }
        }
      }
    }
    const resolvedMax =
      yMaxOverride !== undefined
        ? yMaxOverride
        : maxV > 0
          ? computeNiceMax(maxV)
          : 1;
    return { yMax: resolvedMax, hasAnyPositive: positive };
  }, [visibleSeries, chartType, stackedBars, count, yMaxOverride]);

  const yTicks = useMemo(() => {
    if (!hasAnyPositive) return [0, 0.5, 1];
    if (yMax <= 2 && yMaxOverride === undefined) {
      return [0, yMax * 0.5, yMax];
    }
    return [0, 0.25, 0.5, 0.75, 1].map((ratio) => yMax * ratio);
  }, [yMax, hasAnyPositive, yMaxOverride]);

  const getX = (idx: number): number => {
    if (count <= 1) return padLeft + plotW / 2;
    if (chartType === 'bar') {
      const slotW = plotW / count;
      return padLeft + slotW * (idx + 0.5);
    }
    return padLeft + (idx / (count - 1)) * plotW;
  };

  const getY = (val: number): number => {
    const clamped = Math.max(0, Math.min(yMax, val));
    return baselineY - (clamped / Math.max(0.00001, yMax)) * plotH;
  };

  // Pick 4-6 crisp X-axis tick indices without colliding
  const xTickIndices = useMemo(() => {
    if (count === 0) return [];
    if (count <= 7 && plotW >= 340) return labels.map((_, i) => i);
    const maxTicks = plotW < 320 ? 4 : width < 440 ? 4 : 6;
    const step = Math.max(1, Math.ceil((count - 1) / (maxTicks - 1)));
    const indices: number[] = [];
    for (let i = 0; i < count; i += step) {
      indices.push(i);
    }
    if (indices[indices.length - 1] !== count - 1) {
      if (count - 1 - indices[indices.length - 1] < step * 0.5 && indices.length > 1) {
        indices[indices.length - 1] = count - 1;
      } else {
        indices.push(count - 1);
      }
    }
    return indices;
  }, [count, labels, width]);

  const handlePointerMove = (clientX: number) => {
    const el = containerRef.current;
    if (!el || count === 0) return;
    const rect = el.getBoundingClientRect();
    const relX = clientX - rect.left - padLeft;
    if (relX < -10 || relX > plotW + 10) {
      setHoveredIdx(null);
      return;
    }
    const clamped = Math.max(0, Math.min(plotW, relX));
    const idx =
      chartType === 'bar'
        ? Math.min(count - 1, Math.floor((clamped / plotW) * count))
        : Math.round((clamped / Math.max(1, plotW)) * Math.max(0, count - 1));
    setHoveredIdx(Math.max(0, Math.min(count - 1, idx)));
  };

  const toggleSeries = (id: string) => {
    if (series.length <= 1) return;
    setHiddenSeriesIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else if (next.size < series.length - 1) {
        next.add(id);
      }
      return next;
    });
  };

  const activeX = hoveredIdx !== null ? getX(hoveredIdx) : null;
  const tooltipOnLeft = activeX !== null && activeX > padLeft + plotW * 0.62;

  return (
    <div className="vchart-wrap">
      {series.length > 1 && (
        <div className="vchart-legend" role="list" aria-label="图例">
          {series.map((s) => {
            const hidden = hiddenSeriesIds.has(s.id);
            return (
              <button
                key={s.id}
                type="button"
                className={`vchart-legend-item ${hidden ? 'is-muted' : ''}`}
                onClick={() => toggleSeries(s.id)}
                title={hidden ? `显示 ${s.label}` : `隐藏 ${s.label}`}
              >
                <span
                  className={`vchart-legend-swatch ${s.dashed ? 'is-dashed' : ''}`}
                  style={{
                    background: s.dashed ? 'transparent' : s.color,
                    borderColor: s.color,
                  }}
                />
                <span>{s.label}</span>
              </button>
            );
          })}
        </div>
      )}

      <div
        ref={containerRef}
        className="vchart-stage"
        style={{ height }}
        onMouseMove={(e) => handlePointerMove(e.clientX)}
        onMouseLeave={() => setHoveredIdx(null)}
        onTouchMove={(e) => {
          if (e.touches[0]) handlePointerMove(e.touches[0].clientX);
        }}
        onTouchEnd={() => setHoveredIdx(null)}
      >
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="vchart-svg"
          role="img"
          aria-label={ariaLabel}
        >
          <defs>
            {series.map((s) => (
              <linearGradient
                key={s.id}
                id={`vgrad-${uid}-${s.id}`}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop offset="0%" stopColor={s.color} stopOpacity="0.16" />
                <stop offset="85%" stopColor={s.color} stopOpacity="0.02" />
                <stop offset="100%" stopColor={s.color} stopOpacity="0" />
              </linearGradient>
            ))}
          </defs>

          {/* Horizontal hairline gridlines & crisp Y ticks */}
          {(() => {
            let lastLabel = '';
            return yTicks.map((tickVal, idx) => {
              const y = hasAnyPositive
                ? getY(tickVal)
                : baselineY - tickVal * plotH;
              const formatted = hasAnyPositive
                ? formatYAxis(tickVal)
                : idx === 0
                  ? '0'
                  : '';
              const showLabel = formatted !== '' && formatted !== lastLabel;
              if (showLabel) lastLabel = formatted;
              return (
                <g key={idx}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={padLeft + plotW}
                    y2={y}
                    stroke={
                      idx === 0
                        ? 'var(--chart-grid-strong)'
                        : 'var(--chart-grid)'
                    }
                    strokeWidth="1"
                    strokeDasharray={idx === 0 ? undefined : '2 3'}
                  />
                  {showLabel && (
                    <text
                      x={padLeft - 8}
                      y={y + 3.5}
                      textAnchor="end"
                      className="vchart-axis-text"
                    >
                      {formatted}
                    </text>
                  )}
                </g>
              );
            });
          })()}

          {/* Bar / Stacked-Bar mode */}
          {chartType === 'bar' && count > 0 && hasAnyPositive && (() => {
            const slotW = plotW / count;
            const groupPad = Math.max(2, Math.min(8, slotW * 0.24));
            const availW = Math.max(3, slotW - groupPad);

            if (stackedBars && visibleSeries.length > 1) {
              const barW = Math.min(28, availW);
              return labels.map((lbl, idx) => {
                let accY = baselineY;
                const cx = getX(idx);
                const isHovered = hoveredIdx === idx;
                return (
                  <g key={`${lbl}-${idx}`}>
                    {isHovered && (
                      <rect
                        x={cx - slotW / 2}
                        y={padTop}
                        width={slotW}
                        height={plotH}
                        rx="6"
                        fill="var(--chart-hover-band)"
                      />
                    )}
                    {visibleSeries.map((s, sIdx) => {
                      const raw = s.values[idx];
                      const val = typeof raw === 'number' && raw > 0 ? raw : 0;
                      if (val <= 0) return null;
                      const h = Math.max(2, (val / Math.max(0.00001, yMax)) * plotH);
                      accY -= h;
                      const isTop =
                        sIdx === visibleSeries.length - 1 ||
                        visibleSeries
                          .slice(sIdx + 1)
                          .every((ns) => (ns.values[idx] ?? 0) <= 0);
                      return (
                        <rect
                          key={s.id}
                          x={cx - barW / 2}
                          y={Math.max(padTop, accY)}
                          width={barW}
                          height={Math.min(h, baselineY - Math.max(padTop, accY))}
                          rx={isTop ? Math.min(4, barW / 2) : 1}
                          fill={s.color}
                          opacity={hoveredIdx === null || isHovered ? 0.92 : 0.45}
                        />
                      );
                    })}
                  </g>
                );
              });
            }

            const sCount = Math.max(1, visibleSeries.length);
            const singleBarW = Math.min(
              26,
              Math.max(3, (availW - (sCount - 1) * 2) / sCount),
            );
            const totalGroupW = singleBarW * sCount + (sCount - 1) * 2;
            return labels.map((lbl, idx) => {
              const cx = getX(idx);
              const startX = cx - totalGroupW / 2;
              const isHovered = hoveredIdx === idx;
              return (
                <g key={`${lbl}-${idx}`}>
                  {isHovered && (
                    <rect
                      x={cx - slotW / 2}
                      y={padTop}
                      width={slotW}
                      height={plotH}
                      rx="6"
                      fill="rgba(0, 113, 227, 0.045)"
                    />
                  )}
                  {visibleSeries.map((s, sIdx) => {
                    const raw = s.values[idx];
                    const val = typeof raw === 'number' && raw > 0 ? raw : 0;
                    const h =
                      val > 0
                        ? Math.max(3, (val / Math.max(0.00001, yMax)) * plotH)
                        : 2;
                    return (
                      <rect
                        key={s.id}
                        x={startX + sIdx * (singleBarW + 2)}
                        y={baselineY - h}
                        width={singleBarW}
                        height={h}
                        rx={Math.min(4, singleBarW / 2)}
                        fill={val > 0 ? s.color : 'var(--chart-bar-empty)'}
                        opacity={
                          val <= 0
                            ? 1
                            : hoveredIdx === null || isHovered
                              ? 0.92
                              : 0.42
                        }
                      />
                    );
                  })}
                </g>
              );
            });
          })()}

          {/* Smooth Monotone Spline Area + Line mode */}
          {chartType === 'line' &&
            count > 0 &&
            hasAnyPositive &&
            visibleSeries.map((s) => {
              const segments = buildSegmentedPaths(
                s.values,
                getX,
                getY,
                baselineY,
              );
              const showArea = s.areaFill !== false && !s.dashed;
              return (
                <g key={s.id}>
                  {showArea &&
                    segments.map((seg, i) =>
                      seg.areaPath ? (
                        <path
                          key={`a-${i}`}
                          d={seg.areaPath}
                          fill={`url(#vgrad-${uid}-${s.id})`}
                        />
                      ) : null,
                    )}
                  {segments.map((seg, i) =>
                    seg.points.length >= 2 ? (
                      <path
                        key={`l-${i}`}
                        d={seg.linePath}
                        fill="none"
                        stroke={s.color}
                        strokeWidth={s.dashed ? 1.6 : 2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeDasharray={s.dashed ? '4 4' : undefined}
                      />
                    ) : seg.points.length === 1 ? (
                      <circle
                        key={`p-${i}`}
                        cx={seg.points[0].x}
                        cy={seg.points[0].y}
                        r="3.2"
                        fill={s.color}
                      />
                    ) : null,
                  )}
                </g>
              );
            })}

          {/* Interactive vertical crosshair + active points */}
          {hoveredIdx !== null && activeX !== null && hasAnyPositive && (
            <g className="vchart-crosshair">
              {chartType === 'line' && (
                <line
                  x1={activeX}
                  y1={padTop}
                  x2={activeX}
                  y2={baselineY}
                  stroke="var(--chart-crosshair)"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                />
              )}
              {chartType === 'line' &&
                visibleSeries.map((s) => {
                  const v = s.values[hoveredIdx];
                  if (v === null || v === undefined || !Number.isFinite(v)) {
                    return null;
                  }
                  const cy = getY(v);
                  return (
                    <g key={`dot-${s.id}`}>
                      <circle
                        cx={activeX}
                        cy={cy}
                        r="6.5"
                        fill={s.color}
                        opacity="0.16"
                      />
                      <circle
                        cx={activeX}
                        cy={cy}
                        r="3.5"
                        fill="var(--page-sheet)"
                        stroke={s.color}
                        strokeWidth="2"
                      />
                    </g>
                  );
                })}
            </g>
          )}

          {/* X-axis crisp thinned ticks */}
          {xTickIndices.map((idx) => (
            <text
              key={`x-${idx}`}
              x={getX(idx)}
              y={height - 6}
              textAnchor={
                idx === 0
                  ? 'start'
                  : idx === count - 1
                    ? 'end'
                    : 'middle'
              }
              className={`vchart-axis-text ${hoveredIdx === idx ? 'is-active' : ''}`}
            >
              {labels[idx]}
            </text>
          ))}
        </svg>

        {!hasAnyPositive && emptyText && (
          <div className="vchart-empty-overlay">{emptyText}</div>
        )}

        {/* Smart non-clipping popover */}
        {hoveredIdx !== null && activeX !== null && renderTooltip && (
          <div
            className="vchart-tooltip tabular"
            style={{
              left: tooltipOnLeft
                ? Math.max(8, activeX - 186)
                : Math.min(width - 190, activeX + 14),
              top: 8,
            }}
          >
            {renderTooltip(hoveredIdx)}
          </div>
        )}
      </div>
    </div>
  );
}

export interface DonutSlice {
  id: string;
  label: string;
  value: number;
  displayValue: string;
  subLabel?: string;
  color?: string;
}

export function DonutShareChart(props: {
  slices: DonutSlice[];
  centerLabel: string;
  centerValue: string;
  size?: number;
  hoveredIndex: number | null;
  onHoverIndex: (idx: number | null) => void;
}) {
  const {
    slices,
    centerLabel,
    centerValue,
    size = 148,
    hoveredIndex,
    onHoverIndex,
  } = props;

  const strokeWidth = 14;
  const radius = (size - strokeWidth) / 2 - 4;
  const circumference = 2 * Math.PI * radius;
  const total = slices.reduce((sum, s) => sum + Math.max(0, s.value), 0);

  const arcs = useMemo(() => {
    if (total <= 0) return [];
    let offset = 0;
    const gap = slices.length > 1 ? 2.5 : 0;
    return slices.map((slice, idx) => {
      const ratio = Math.max(0, slice.value) / total;
      const rawLen = ratio * circumference;
      const len = Math.max(ratio > 0 ? 3 : 0, rawLen - gap);
      const currentOffset = offset;
      offset += rawLen;
      return {
        slice,
        idx,
        ratio,
        len,
        offset: currentOffset,
        color: slice.color ?? CHART_PALETTE[idx % CHART_PALETTE.length],
      };
    });
  }, [slices, total, circumference]);

  const activeArc =
    hoveredIndex !== null ? (arcs[hoveredIndex] ?? null) : null;

  return (
    <div
      className="vdonut-wrap"
      style={{ width: size, height: size }}
      onMouseLeave={() => onHoverIndex(null)}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="vdonut-svg"
        role="img"
        aria-label={centerLabel}
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--chart-track)"
          strokeWidth={strokeWidth}
        />
        {arcs.map((arc) => {
          const isHovered = hoveredIndex === arc.idx;
          const isDimmed = hoveredIndex !== null && !isHovered;
          return (
            <circle
              key={arc.slice.id}
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              stroke={arc.color}
              strokeWidth={isHovered ? strokeWidth + 3 : strokeWidth}
              strokeDasharray={`${arc.len} ${circumference - arc.len}`}
              strokeDashoffset={-arc.offset}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
              style={{
                cursor: 'pointer',
                opacity: isDimmed ? 0.34 : 1,
                transition: 'opacity 180ms ease, stroke-width 180ms ease',
              }}
              onMouseEnter={() => onHoverIndex(arc.idx)}
            />
          );
        })}
      </svg>

      <div className="vdonut-center tabular">
        {activeArc ? (
          <>
            <div className="vdonut-center-val">
              {Math.round(activeArc.ratio * 100)}%
            </div>
            <div className="vdonut-center-label" title={activeArc.slice.label}>
              {activeArc.slice.label}
            </div>
          </>
        ) : (
          <>
            <div className="vdonut-center-val">{centerValue}</div>
            <div className="vdonut-center-label">{centerLabel}</div>
          </>
        )}
      </div>
    </div>
  );
}

export function Sparkline(props: {
  values: Array<number | null>;
  color?: string;
  height?: number;
  variant?: 'light' | 'ink';
  ariaLabel?: string;
}) {
  const {
    values,
    height = 28,
    variant = 'light',
    color = variant === 'ink' ? 'var(--chart-spark-ink)' : CHART_SEMANTIC.accent,
    ariaLabel = '迷你趋势线',
  } = props;

  const uid = useId().replace(/:/g, '');
  const viewW = 120;
  const viewH = height;
  const padY = 3;

  const { linePath, areaPath, lastPt, hasData } = useMemo(() => {
    const clean = values.map((v) =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0,
    );
    const maxV = Math.max(0, ...clean);
    if (clean.length < 2 || maxV <= 0) {
      return { linePath: '', areaPath: '', lastPt: null, hasData: false };
    }
    const pts: Pt[] = clean.map((v, idx) => ({
      x: (idx / (clean.length - 1)) * (viewW - 6) + 3,
      y: viewH - padY - (v / maxV) * (viewH - padY * 2),
    }));
    const d = buildMonotoneSpline(pts);
    const last = pts[pts.length - 1];
    const first = pts[0];
    const area = `${d} L ${last.x.toFixed(1)} ${viewH} L ${first.x.toFixed(1)} ${viewH} Z`;
    return { linePath: d, areaPath: area, lastPt: last, hasData: true };
  }, [values, viewH]);

  if (!hasData) {
    return (
      <svg
        className="vspark-svg"
        viewBox={`0 0 ${viewW} ${viewH}`}
        preserveAspectRatio="none"
        style={{ height }}
        aria-hidden="true"
      >
        <line
          x1="2"
          y1={viewH - 4}
          x2={viewW - 2}
          y2={viewH - 4}
          stroke={
            variant === 'ink'
              ? 'var(--ink-border)'
              : 'var(--chart-grid-strong)'
          }
          strokeWidth="1.2"
          strokeDasharray="2 3"
        />
      </svg>
    );
  }

  return (
    <svg
      className="vspark-svg"
      viewBox={`0 0 ${viewW} ${viewH}`}
      preserveAspectRatio="none"
      style={{ height }}
      role="img"
      aria-label={ariaLabel}
    >
      <defs>
        <linearGradient id={`vsgrad-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop
            offset="0%"
            stopColor={color}
            stopOpacity={variant === 'ink' ? '0.28' : '0.16'}
          />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#vsgrad-${uid})`} />
      <path
        d={linePath}
        fill="none"
        stroke={color}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {lastPt && (
        <circle cx={lastPt.x} cy={lastPt.y} r="2.4" fill={color} />
      )}
    </svg>
  );
}
