import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Gauge, RefreshCw, X } from 'lucide-react';
import { requestJson } from '../api/http';

export type QuotaEstimateState =
  | 'upstream_reported'
  | 'estimated'
  | 'insufficient_samples'
  | 'stale';

export interface NormalizedTokenBreakdownView {
  totalTokens: number;
  normalizedInputTokens: number;
  cacheReadTokens: number;
  otherInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  cacheHitRate: number | null;
  cacheReported: boolean;
}

export interface WindowEstimateView {
  windowType: 'short' | 'weekly' | 'monthly';
  state: QuotaEstimateState;
  rawUsedPct: number | null;
  rawRemainingPct: number | null;
  precisionDecimals: number;
  resetsAt: number | null;
  lastSuccessAt: number | null;
  tokensPerPct: number | null;
  requestsPerPct: number | null;
  estimatedRemainingTokens: number | null;
  estimatedRemainingRequests: number | null;
  sampleBatches: number;
  sampleRequests: number;
  cumulativeDeltaPct: number;
  confidence: 'high' | 'medium' | 'low' | 'none';
}

export interface ScenarioRemainingView {
  scenarioId: string;
  label: string;
  kind: 'combined' | 'single_model';
  model: string | null;
  state: QuotaEstimateState;
  limitingWindow: 'short' | 'weekly' | 'monthly' | null;
  estimatedRemainingTokens: number | null;
  estimatedRemainingRequests: number | null;
  projectedBreakdown: NormalizedTokenBreakdownView | null;
  sampleBatches: number;
  sampleRequests: number;
  cumulativeDeltaPct: number;
  windowEstimates: WindowEstimateView[];
  backtestErrorPct: number | null;
  empiricalRangeTokens: { low: number; high: number } | null;
  etaExhaustAtMs: number | null;
  resetComparison:
    | 'may_exhaust_before_reset'
    | 'likely_unused_at_reset'
    | 'insufficient_history';
}

export interface ChannelQuotaEstimateView {
  channelId: string;
  channelName: string;
  poolKey: string;
  keySharingMode: 'shared_account' | 'independent_keys' | 'unknown';
  sharedGroupKnown: boolean;
  aggregationNote: string;
  state: QuotaEstimateState;
  limitingWindow: 'short' | 'weekly' | 'monthly' | null;
  lastSuccessAt: number | null;
  generatedAt: number;
  scenariosAreMutuallyExclusive: true;
  usedForBillingOrFailover: false;
  windows: WindowEstimateView[];
  combined: ScenarioRemainingView;
  modelScenarios: ScenarioRemainingView[];
  evidence: {
    comparableIntervals: Array<{
      windowType: string;
      startMs: number;
      endMs: number;
      deltaUsedPct: number;
      requests: number;
      breakdown: NormalizedTokenBreakdownView;
      models: string[];
      pureModel: string | null;
      precisionDecimals: number;
      origin: 'natural' | 'calibration';
    }>;
    excludedIntervals: Array<{
      windowType: string;
      startMs: number;
      endMs: number;
      reason: string;
      detail: string;
    }>;
    observedRequestCount: number;
    observedTotalTokens: number;
  };
}

const STATE_META: Record<
  QuotaEstimateState,
  { label: string; bg: string; fg: string; border: string }
> = {
  upstream_reported: {
    label: '上游实报',
    bg: '#eef5ee',
    fg: '#235c36',
    border: '#c2dec8',
  },
  estimated: {
    label: '历史估算',
    bg: '#faf3e4',
    fg: '#7a5718',
    border: '#e5d0a1',
  },
  insufficient_samples: {
    label: '样本不足',
    bg: '#f5f2ec',
    fg: '#6b655c',
    border: '#dfd9ce',
  },
  stale: {
    label: '同步过期',
    bg: '#fdf0ee',
    fg: '#963b2d',
    border: '#ebc5be',
  },
};

const WINDOW_LABEL: Record<'short' | 'weekly' | 'monthly', string> = {
  short: '短时窗口',
  weekly: '周额度窗口',
  monthly: '月额度窗口',
};

function formatCompactTokens(val: number | null): string {
  if (val === null) return '未知';
  if (val === 0) return '0';
  if (val >= 100_000_000) return `${(val / 100_000_000).toFixed(2)} 亿`;
  if (val >= 10_000) return `${(val / 10_000).toFixed(val >= 1_000_000 ? 0 : 1)} 万`;
  return val.toLocaleString('zh-CN');
}

function formatCompactRequests(val: number | null): string {
  if (val === null) return '未知';
  return `${val.toLocaleString('zh-CN')} 次`;
}

function formatPct(val: number | null, decimals = 1): string {
  if (val === null) return '未知';
  return `${val.toFixed(Math.min(2, Math.max(0, decimals)))}%`;
}

function formatTimeShort(ts: number | null): string {
  if (!ts) return '未知';
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '未知';
  }
}

export interface ChannelQuotaEstimateDrawerProps {
  open: boolean;
  channelId: string | null;
  channelName?: string;
  initialEstimate?: ChannelQuotaEstimateView | null;
  /** Optional calibration slot injected by M6 without bloating this file. */
  calibrationSlot?: React.ReactNode;
  onClose: () => void;
}

export function ChannelQuotaEstimateDrawer(
  props: ChannelQuotaEstimateDrawerProps,
) {
  const { open, channelId, channelName, initialEstimate, onClose } = props;
  const [estimate, setEstimate] = useState<ChannelQuotaEstimateView | null>(
    initialEstimate ?? null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedScenarioId, setSelectedScenarioId] = useState('combined');
  const [evidenceOpen, setEvidenceOpen] = useState(false);

  const loadEstimate = async (id: string) => {
    setLoading(true);
    setError('');
    try {
      const res = await requestJson<{ estimate: ChannelQuotaEstimateView }>(
        `/api/channels/${encodeURIComponent(id)}/quota-estimate`,
      );
      setEstimate(res.estimate);
    } catch (err) {
      setError(err instanceof Error ? err.message : '拉取余量估算失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open || !channelId) return;
    setSelectedScenarioId('combined');
    if (initialEstimate && initialEstimate.channelId === channelId) {
      setEstimate(initialEstimate);
      return;
    }
    void loadEstimate(channelId);
  }, [open, channelId, initialEstimate]);

  if (!open || !channelId) return null;

  const activeScenario: ScenarioRemainingView | null = estimate
    ? selectedScenarioId === 'combined'
      ? estimate.combined
      : estimate.modelScenarios.find(
          (s) => s.scenarioId === selectedScenarioId,
        ) ?? estimate.combined
    : null;

  const badge = estimate ? STATE_META[estimate.state] : STATE_META.insufficient_samples;

  return (
    <div
      role="dialog"
      aria-label="渠道余量估算详情"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1100,
        background: 'rgba(32, 28, 22, 0.32)',
        display: 'flex',
        justifyContent: 'flex-end',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="quota-estimate-drawer"
        style={{
          width: 'min(640px, 100vw)',
          maxWidth: '100vw',
          height: '100%',
          overflowY: 'auto',
          background: 'var(--bg-surface, #fbf8f1)',
          color: 'var(--text-primary, #2c2721)',
          borderLeft: '1px solid var(--border-subtle, #e4dccb)',
          padding: '20px 22px',
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 12,
            borderBottom: '1px solid var(--border-subtle, #e4dccb)',
            paddingBottom: 12,
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Gauge size={16} color="#a67c2e" />
              <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>
                {estimate?.channelName || channelName || channelId} · 余量估算
              </h2>
              <span
                data-testid="quota-state-pill"
                style={{
                  fontSize: 11,
                  padding: '2px 8px',
                  borderRadius: 999,
                  background: badge.bg,
                  color: badge.fg,
                  border: `1px solid ${badge.border}`,
                  fontWeight: 600,
                }}
              >
                {badge.label}
              </span>
            </div>
            <div
              style={{
                marginTop: 4,
                fontSize: 12,
                color: 'var(--text-secondary, #70675c)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              自然流量学习 · 仅运营参考（不参与计费与切源） · 最近同步：
              {formatTimeShort(estimate?.lastSuccessAt ?? null)}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void loadEstimate(channelId)}
              disabled={loading}
              aria-label="刷新估算"
            >
              <RefreshCw size={13} />
              刷新
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={onClose}
              aria-label="关闭余量面板"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {error && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 8,
              background: '#fdf0ee',
              border: '1px solid #ebc5be',
              color: '#963b2d',
              fontSize: 12,
            }}
          >
            {error}
          </div>
        )}

        {estimate?.aggregationNote && (
          <div
            style={{
              padding: '8px 12px',
              borderRadius: 8,
              background: '#faf3e4',
              border: '1px solid #e5d0a1',
              color: '#7a5718',
              fontSize: 12,
            }}
          >
            {estimate.aggregationNote}
          </div>
        )}

        {/* Window progress bars */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: '#6b6255' }}>
            适用窗口原始余量（同时生效窗口取最小值）
          </div>
          {estimate && estimate.windows.length > 0 ? (
            <div style={{ display: 'grid', gap: 10 }}>
              {estimate.windows.map((w) => {
                const remPct = w.rawRemainingPct;
                const isLimiting = activeScenario?.limitingWindow === w.windowType;
                return (
                  <div
                    key={w.windowType}
                    style={{
                      padding: '10px 12px',
                      borderRadius: 10,
                      background: '#fffdf8',
                      border: isLimiting
                        ? '1px solid #b6852a'
                        : '1px solid var(--border-subtle, #e4dccb)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap',
                        fontSize: 12,
                      }}
                    >
                      <span style={{ fontWeight: 600 }}>
                        {WINDOW_LABEL[w.windowType]}
                        {isLimiting && (
                          <span
                            style={{
                              marginLeft: 6,
                              fontSize: 11,
                              color: '#8f6519',
                              background: '#faf0d7',
                              padding: '1px 6px',
                              borderRadius: 999,
                            }}
                          >
                            当前先受限
                          </span>
                        )}
                      </span>
                      <span className="tabular" style={{ fontFamily: 'monospace' }}>
                        剩余 {formatPct(remPct, w.precisionDecimals)} · 重置{' '}
                        {formatTimeShort(w.resetsAt)}
                      </span>
                    </div>
                    <div
                      style={{
                        marginTop: 6,
                        height: 6,
                        borderRadius: 999,
                        background: '#ede6d8',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        className="motion-reduce:transition-none"
                        style={{
                          width: `${Math.max(0, Math.min(100, remPct ?? 0))}%`,
                          height: '100%',
                          background:
                            remPct !== null && remPct <= 15 ? '#b84735' : '#b6852a',
                          transition: 'width 200ms ease',
                        }}
                      />
                    </div>
                    <div
                      className="tabular"
                      style={{
                        marginTop: 6,
                        display: 'flex',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 6,
                        fontSize: 11,
                        color: '#736a5e',
                        fontFamily: 'monospace',
                      }}
                    >
                      <span>
                        单独预计：{formatCompactTokens(w.estimatedRemainingTokens)} Token /{' '}
                        {formatCompactRequests(w.estimatedRemainingRequests)}
                      </span>
                      <span>
                        样本：{w.sampleBatches} 批（{w.sampleRequests} 次，累计 -
                        {w.cumulativeDeltaPct}%）
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{ fontSize: 12, color: '#7a7165' }}>
              暂无上游窗口观测数据（未知，未用零替代）。
            </div>
          )}
        </section>

        {/* Scenario Switcher */}
        {estimate && activeScenario && (
          <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <button
                type="button"
                className={
                  selectedScenarioId === 'combined'
                    ? 'btn btn-primary btn-sm'
                    : 'btn btn-secondary btn-sm'
                }
                onClick={() => setSelectedScenarioId('combined')}
              >
                近期真实组合
              </button>
              {estimate.modelScenarios.map((sc) => (
                <button
                  key={sc.scenarioId}
                  type="button"
                  className={
                    selectedScenarioId === sc.scenarioId
                      ? 'btn btn-primary btn-sm'
                      : 'btn btn-secondary btn-sm'
                  }
                  onClick={() => setSelectedScenarioId(sc.scenarioId)}
                >
                  {sc.model}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 11, color: '#7a7165' }}>
              提示：切换到某模型展示「余量全部用于该模型」的独立情景；共享额度池下各模型行不可相加。
            </div>

            {/* Key KPI grid (responsive wrap for desktop & mobile) */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
                gap: 10,
              }}
            >
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: '#fffdf8',
                  border: '1px solid var(--border-subtle, #e4dccb)',
                }}
              >
                <div style={{ fontSize: 11, color: '#7a7165' }}>预计可用 Token</div>
                <div
                  data-testid="scenario-est-tokens"
                  className="tabular"
                  style={{ fontSize: 18, fontWeight: 700, fontFamily: 'monospace', marginTop: 2 }}
                >
                  {formatCompactTokens(activeScenario.estimatedRemainingTokens)}
                </div>
              </div>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: '#fffdf8',
                  border: '1px solid var(--border-subtle, #e4dccb)',
                }}
              >
                <div style={{ fontSize: 11, color: '#7a7165' }}>预计可用请求</div>
                <div
                  data-testid="scenario-est-requests"
                  className="tabular"
                  style={{ fontSize: 18, fontWeight: 700, fontFamily: 'monospace', marginTop: 2 }}
                >
                  {formatCompactRequests(activeScenario.estimatedRemainingRequests)}
                </div>
              </div>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: '#fffdf8',
                  border: '1px solid var(--border-subtle, #e4dccb)',
                }}
              >
                <div style={{ fontSize: 11, color: '#7a7165' }}>输入缓存命中率</div>
                <div
                  data-testid="scenario-cache-hit"
                  className="tabular"
                  style={{ fontSize: 18, fontWeight: 700, fontFamily: 'monospace', marginTop: 2 }}
                >
                  {activeScenario.projectedBreakdown?.cacheHitRate !== null &&
                  activeScenario.projectedBreakdown?.cacheHitRate !== undefined
                    ? `${(activeScenario.projectedBreakdown.cacheHitRate * 100).toFixed(1)}%`
                    : '未知'}
                </div>
              </div>
            </div>

            {/* Normalized Token Structure */}
            {activeScenario.projectedBreakdown && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: '#fffdf8',
                  border: '1px solid var(--border-subtle, #e4dccb)',
                  fontSize: 12,
                }}
              >
                <div style={{ fontWeight: 600, marginBottom: 6 }}>
                  预计结构拆分（总 Token = 归一化输入 + 输出，缓存读取不重复叠加）
                </div>
                <div
                  className="tabular"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
                    gap: 8,
                    fontFamily: 'monospace',
                  }}
                >
                  <div>
                    缓存读取：{formatCompactTokens(activeScenario.projectedBreakdown.cacheReadTokens)}
                  </div>
                  <div>
                    其他输入：{formatCompactTokens(activeScenario.projectedBreakdown.otherInputTokens)}
                  </div>
                  <div>
                    输出：{formatCompactTokens(activeScenario.projectedBreakdown.outputTokens)}
                  </div>
                  {activeScenario.projectedBreakdown.cacheWriteTokens > 0 && (
                    <div>
                      缓存写入（单列）：
                      {formatCompactTokens(activeScenario.projectedBreakdown.cacheWriteTokens)}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* P1 Backtest & ETA (only when sufficient history exists) */}
            {(activeScenario.backtestErrorPct !== null ||
              activeScenario.etaExhaustAtMs !== null) && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: '#faf6eb',
                  border: '1px solid #e5d8bc',
                  fontSize: 12,
                  fontFamily: 'monospace',
                }}
              >
                {activeScenario.backtestErrorPct !== null && (
                  <div>
                    历史回测误差：{activeScenario.backtestErrorPct.toFixed(1)}%
                    {activeScenario.empiricalRangeTokens &&
                      ` · 经验区间 ${formatCompactTokens(activeScenario.empiricalRangeTokens.low)} – ${formatCompactTokens(activeScenario.empiricalRangeTokens.high)}`}
                  </div>
                )}
                {activeScenario.etaExhaustAtMs !== null && (
                  <div style={{ marginTop: 4 }}>
                    按自然消耗速率预计耗尽：{formatTimeShort(activeScenario.etaExhaustAtMs)}（
                    {activeScenario.resetComparison === 'may_exhaust_before_reset'
                      ? '可能早于重置耗尽'
                      : activeScenario.resetComparison === 'likely_unused_at_reset'
                        ? '重置前预计有余量'
                        : '待更多周期'}
                    ）
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* Optional M6 calibration panel slot */}
        {props.calibrationSlot}

        {/* Collapsible Evidence */}
        {estimate && (
          <section
            style={{
              borderTop: '1px solid var(--border-subtle, #e4dccb)',
              paddingTop: 10,
            }}
          >
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setEvidenceOpen((v) => !v)}
              style={{ paddingLeft: 0 }}
            >
              {evidenceOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              计算依据与剔除记录（有效 {estimate.evidence.comparableIntervals.length} 批 ·
              剔除 {estimate.evidence.excludedIntervals.length} 条）
            </button>
            {evidenceOpen && (
              <div style={{ marginTop: 8, display: 'grid', gap: 8, fontSize: 11 }}>
                {estimate.evidence.comparableIntervals.length === 0 ? (
                  <div style={{ color: '#7a7165' }}>暂无满足条件的可比观测区间。</div>
                ) : (
                  estimate.evidence.comparableIntervals.slice(-10).map((b, i) => (
                    <div
                      key={i}
                      className="tabular"
                      style={{
                        padding: '6px 10px',
                        borderRadius: 6,
                        background: '#fffdf8',
                        border: '1px solid #ece4d5',
                        fontFamily: 'monospace',
                      }}
                    >
                      [{b.windowType}] -{b.deltaUsedPct}% · {b.requests} 次 ·{' '}
                      {formatCompactTokens(b.breakdown.totalTokens)} Token ·{' '}
                      {b.pureModel ? `单模型 ${b.pureModel}` : `混合 (${b.models.join(', ')})`}
                      {b.origin === 'calibration' ? ' · 校准样本' : ''}
                    </div>
                  ))
                )}
                {estimate.evidence.excludedIntervals.length > 0 && (
                  <div style={{ display: 'grid', gap: 4 }}>
                    <div style={{ fontWeight: 600, color: '#8c4b3c' }}>已剔除区间</div>
                    {estimate.evidence.excludedIntervals.slice(-6).map((ex, i) => (
                      <div key={i} style={{ color: '#8c4b3c' }}>
                        [{ex.windowType} / {ex.reason}] {ex.detail}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
