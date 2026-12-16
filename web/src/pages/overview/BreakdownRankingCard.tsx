import type { DiagnosticsPayload, TrendsPayload } from '../../api';
import { SegmentedControl } from '../../components/UiPrimitives';
import { formatCny, formatTimeShort, formatTokens } from '../../utils/format';
import type { LogFilterPreset } from '../LogsPage';

export type BreakdownTab = 'channel' | 'key' | 'model' | 'diagnostics';

const BREAKDOWN_TAB_OPTIONS: Array<{ value: BreakdownTab; label: string }> = [
  { value: 'channel', label: '渠道表现' },
  { value: 'key', label: '子 Key 用量' },
  { value: 'model', label: '模型分布' },
  { value: 'diagnostics', label: '异常与慢请求' },
];

interface SummaryItem {
  label: string;
  value: string;
  danger?: boolean;
}

function SummaryBand(props: { items: SummaryItem[] }) {
  return (
    <div className="lb-summary tabular">
      {props.items.map((item) => (
        <div className="lb-summary-cell" key={item.label}>
          <span className="lb-summary-label">{item.label}</span>
          <strong
            className={`lb-summary-val${item.danger ? ' is-danger' : ''}`}
          >
            {item.value}
          </strong>
        </div>
      ))}
    </div>
  );
}

function ShareBar(props: { ratio: number; tone?: 'danger' | 'warn' }) {
  const ratio = Math.max(0, Math.min(1, props.ratio));
  return (
    <div
      className={`lb-bar${props.tone ? ` lb-bar-${props.tone}` : ''}`}
      aria-hidden="true"
    >
      <i
        style={{
          width: ratio > 0 ? `${Math.max(3, Math.round(ratio * 100))}%` : '0%',
        }}
      />
    </div>
  );
}

function rankLabel(index: number): string {
  const value = index + 1;
  return value < 10 ? `0${value}` : String(value);
}

function formatPct(ratio: number, digits = 0): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%';
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function BreakdownRankingCard(props: {
  trends: TrendsPayload | null;
  trendsDays: 7 | 30;
  breakdownTab: BreakdownTab;
  onChangeBreakdownTab: (next: BreakdownTab) => void;
  diagnostics: DiagnosticsPayload | null;
  diagLoading: boolean;
  diagError: string;
  onRetryDiagnostics: () => void;
  onNavigate: (
    tab: 'channels' | 'keys' | 'logs',
    logPreset?: LogFilterPreset,
  ) => void;
}) {
  const {
    trends,
    trendsDays,
    breakdownTab,
    diagnostics,
    diagLoading,
    diagError,
  } = props;

  const hasBreakdownData = Boolean(
    trends &&
      (trends.byChannel.length > 0 ||
        trends.byApiKey.length > 0 ||
        trends.byModel.length > 0),
  );

  if (!hasBreakdownData || !trends) return null;

  const channelRows = trends.byChannel;
  const keyRows = trends.byApiKey;
  const modelRows = trends.byModel;

  const channelTotal = channelRows.reduce((sum, row) => sum + row.requests, 0);
  const channelSaved = channelRows.reduce(
    (sum, row) => sum + row.totalSavedCny,
    0,
  );
  const channelSuccess =
    channelTotal > 0
      ? channelRows.reduce(
          (sum, row) => sum + row.requests * row.successRate,
          0,
        ) / channelTotal
      : null;

  const keyTotalTokens = keyRows.reduce((sum, row) => sum + row.totalTokens, 0);
  const keyTotalRequests = keyRows.reduce((sum, row) => sum + row.requests, 0);
  const keySaved = keyRows.reduce((sum, row) => sum + row.totalSavedCny, 0);
  const keyCacheHit =
    keyTotalRequests > 0
      ? keyRows.reduce((sum, row) => sum + row.requests * row.cacheHitRate, 0) /
        keyTotalRequests
      : null;

  const modelTotal = modelRows.reduce((sum, row) => sum + row.requests, 0);
  const modelPayg = modelRows.reduce(
    (sum, row) => sum + row.estimatedPaygCostCny,
    0,
  );
  const modelSaved = modelRows.reduce((sum, row) => sum + row.totalSavedCny, 0);

  const slowByChannel = diagnostics?.slowRequests.byChannel ?? [];
  const topSlow = diagnostics?.slowRequests.topSlow ?? [];
  const maxSlowTtft = Math.max(0, ...topSlow.map((row) => row.ttftMs));
  const statusCodeTotal = (diagnostics?.statusCodes ?? []).reduce(
    (sum, row) => sum + row.count,
    0,
  );

  return (
    <div className="card lb-card" style={{ marginTop: 16 }}>
      <div className="section-header lb-head">
        <div className="lb-head-title">
          <h2 className="section-title">近 {trends.days} 天排行与占比</h2>
          <span className="lb-date tabular">
            {trends.rangeStartDate} – {trends.rangeEndDate}
          </span>
        </div>
        <SegmentedControl
          options={BREAKDOWN_TAB_OPTIONS}
          value={breakdownTab}
          onChange={props.onChangeBreakdownTab}
        />
      </div>

      {breakdownTab === 'channel' && (
        <>
          <SummaryBand
            items={[
              { label: '总请求', value: `${channelTotal}` },
              { label: '渠道数', value: `${channelRows.length}` },
              {
                label: '加权成功率',
                value:
                  channelSuccess !== null
                    ? formatPct(channelSuccess, 1)
                    : '—',
                danger: channelSuccess !== null && channelSuccess < 0.95,
              },
              { label: '估算节省', value: formatCny(channelSaved) },
            ]}
          />
          <div className="lb-rows">
            {channelRows.map((row, idx) => {
              const ratio = channelTotal > 0 ? row.requests / channelTotal : 0;
              return (
                <div className="lb-row" key={row.channelId}>
                  <span className="lb-rank">{rankLabel(idx)}</span>
                  <div className="lb-main">
                    <div className="lb-top">
                      <span className="lb-name" title={row.channelName}>
                        {row.channelName}
                      </span>
                      {row.tier !== null && (
                        <span className="lb-tier">T{row.tier}</span>
                      )}
                      <span className="lb-value tabular">
                        {row.requests} 次
                      </span>
                      <span className="lb-pct tabular">
                        {formatPct(ratio)}
                      </span>
                    </div>
                    <ShareBar ratio={ratio} />
                    <div className="lb-metrics">
                      <span className="lb-metric">
                        成功{' '}
                        <b
                          className={
                            row.successRate < 0.95 ? 'is-danger' : undefined
                          }
                        >
                          {formatPct(row.successRate, 1)}
                        </b>
                      </span>
                      <span className="lb-metric">
                        缓存 <b>{formatPct(row.cacheHitRate)}</b>
                      </span>
                      <span
                        className="lb-metric"
                        title={
                          row.p95TtftMs !== null &&
                          row.p95TtftMs !== undefined
                            ? `P95 ${row.p95TtftMs}ms${
                                row.p99TtftMs !== null &&
                                row.p99TtftMs !== undefined
                                  ? ` / P99 ${row.p99TtftMs}ms`
                                  : ''
                              }`
                            : '暂无 P95 / P99 数据'
                        }
                      >
                        P50{' '}
                        <b>
                          {row.p50TtftMs !== null &&
                          row.p50TtftMs !== undefined
                            ? `${row.p50TtftMs}ms`
                            : row.avgTtftMs !== null
                              ? `${row.avgTtftMs}ms`
                              : '—'}
                        </b>
                      </span>
                      <span className="lb-metric">
                        省 <b>{formatCny(row.totalSavedCny)}</b>
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {breakdownTab === 'key' &&
        (keyRows.length === 0 ? (
          <div className="empty-state" style={{ padding: '24px 12px' }}>
            <span>该时间段内暂无子 Key 调用记录</span>
          </div>
        ) : (
          <>
            <SummaryBand
              items={[
                {
                  label: '总 Token',
                  value: formatTokens(keyTotalTokens),
                },
                { label: '子 Key', value: `${keyRows.length}` },
                {
                  label: '加权缓存命中',
                  value: keyCacheHit !== null ? formatPct(keyCacheHit) : '—',
                },
                { label: '估算节省', value: formatCny(keySaved) },
              ]}
            />
            <div className="lb-rows">
              {keyRows.map((row, idx) => {
                const ratio =
                  keyTotalTokens > 0 ? row.totalTokens / keyTotalTokens : 0;
                return (
                  <div className="lb-row" key={row.apiKeyId}>
                    <span className="lb-rank">{rankLabel(idx)}</span>
                    <div className="lb-main">
                      <div className="lb-top">
                        <span
                          className="lb-name mono"
                          title={row.apiKeyName}
                        >
                          {row.apiKeyName}
                        </span>
                        <span className="lb-value tabular">
                          {formatTokens(row.totalTokens)}
                        </span>
                        <span className="lb-pct tabular">
                          {formatPct(ratio)}
                        </span>
                      </div>
                      <ShareBar ratio={ratio} />
                      <div className="lb-metrics">
                        <span className="lb-metric">
                          请求 <b>{row.requests} 次</b>
                        </span>
                        <span className="lb-metric">
                          缓存 <b>{formatPct(row.cacheHitRate)}</b>
                        </span>
                        <span className="lb-metric">
                          原价 <b>{formatCny(row.baselineCostCny)}</b>
                        </span>
                        <span className="lb-metric">
                          省 <b>{formatCny(row.totalSavedCny)}</b>
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        ))}

      {breakdownTab === 'model' &&
        (modelRows.length === 0 ? (
          <div className="empty-state" style={{ padding: '24px 12px' }}>
            <span>该时间段内暂无模型成功调用记录</span>
          </div>
        ) : (
          <>
            <SummaryBand
              items={[
                { label: '总请求', value: `${modelTotal}` },
                { label: '模型数', value: `${modelRows.length}` },
                { label: '按量实付', value: formatCny(modelPayg) },
                { label: '估算节省', value: formatCny(modelSaved) },
              ]}
            />
            <div className="lb-rows">
              {modelRows.map((row, idx) => {
                const ratio =
                  modelTotal > 0 ? row.requests / modelTotal : 0;
                return (
                  <div className="lb-row" key={row.model}>
                    <span className="lb-rank">{rankLabel(idx)}</span>
                    <div className="lb-main">
                      <div className="lb-top">
                        <span
                          className="lb-name mono"
                          title={`${row.model} · ${row.pricingLabel}`}
                        >
                          {row.model}
                        </span>
                        <span className="lb-value tabular">
                          {row.requests} 次
                        </span>
                        <span className="lb-pct tabular">
                          {formatPct(ratio)}
                        </span>
                      </div>
                      <ShareBar ratio={ratio} />
                      <div className="lb-metrics">
                        <span className="lb-metric">
                          缓存 <b>{formatPct(row.cacheHitRate)}</b>
                        </span>
                        <span className="lb-metric">
                          实付 <b>{formatCny(row.estimatedPaygCostCny)}</b>
                        </span>
                        <span className="lb-metric">
                          原价 <b>{formatCny(row.baselineCostCny)}</b>
                        </span>
                        <span className="lb-metric">
                          省 <b>{formatCny(row.totalSavedCny)}</b>
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        ))}

      {breakdownTab === 'diagnostics' &&
        (diagLoading && (!diagnostics || diagnostics.days !== trendsDays) ? (
          <div className="empty-state" style={{ padding: '24px 12px' }}>
            <span>正在加载异常与慢请求诊断数据…</span>
          </div>
        ) : diagError && (!diagnostics || diagnostics.days !== trendsDays) ? (
          <div className="empty-state" style={{ padding: '24px 12px' }}>
            <span style={{ color: 'var(--danger)' }}>
              诊断数据加载失败：{diagError}
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={props.onRetryDiagnostics}
            >
              重试
            </button>
          </div>
        ) : !diagnostics ? (
          <div className="empty-state" style={{ padding: '24px 12px' }}>
            <span>正在加载异常与慢请求诊断数据…</span>
          </div>
        ) : (
          <>
            <SummaryBand
              items={[
                {
                  label: '异常总数',
                  value: `${diagnostics.totalErrors}`,
                  danger: diagnostics.totalErrors > 0,
                },
                {
                  label: '错误率',
                  value: formatPct(diagnostics.errorRate, 1),
                  danger: diagnostics.errorRate > 0,
                },
                { label: '慢请求', value: `${diagnostics.slowRequests.totalCount}` },
                {
                  label: '慢请求占比',
                  value: formatPct(diagnostics.slowRequests.ratio, 1),
                },
              ]}
            />
            <div className="diag-stack">
              <div className="diag-pair">
                <section className="diag-col">
                  <div className="lb-section-head">
                    <span>异常归类</span>
                    <span>{diagnostics.errorCategories.length} 类</span>
                  </div>
                  {diagnostics.errorCategories.length === 0 ? (
                    <div className="lb-empty">
                      近 {diagnostics.days} 天无异常报错记录
                    </div>
                  ) : (
                    <div className="lb-rows">
                      {diagnostics.errorCategories.map((cat, idx) => {
                        const openLogs = () =>
                          props.onNavigate('logs', { outcome: 'errors' });
                        return (
                          <div
                            key={cat.category}
                            className="lb-row is-clickable"
                            role="button"
                            tabIndex={0}
                            aria-label={`查看 ${cat.label} 相关请求日志`}
                            title={cat.sampleError || cat.label}
                            onClick={openLogs}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                openLogs();
                              }
                            }}
                          >
                            <span className="lb-rank">{rankLabel(idx)}</span>
                            <div className="lb-main">
                              <div className="lb-top">
                                <span className="lb-name">{cat.label}</span>
                                <span className="lb-value tabular">
                                  {cat.count} 次
                                </span>
                                <span className="lb-pct tabular">
                                  {formatPct(cat.ratio)}
                                </span>
                              </div>
                              <ShareBar ratio={cat.ratio} tone="danger" />
                              <div className="lb-metrics">
                                <span className="lb-metric">
                                  主要渠道{' '}
                                  <b>
                                    {cat.topChannels.length > 0
                                      ? `${cat.topChannels[0]!.channelName}（${cat.topChannels[0]!.count}）`
                                      : '—'}
                                  </b>
                                </span>
                                <span className="lb-metric">
                                  最近{' '}
                                  <b>
                                    {formatTimeShort(cat.lastOccurredAt)}
                                  </b>
                                </span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                <section className="diag-col">
                  <div className="lb-section-head">
                    <span>状态码分布</span>
                    <span>{diagnostics.statusCodes.length} 种</span>
                  </div>
                  {diagnostics.statusCodes.length === 0 ? (
                    <div className="lb-empty">暂无异常状态码</div>
                  ) : (
                    <div className="lb-rows">
                      {diagnostics.statusCodes.slice(0, 6).map((sc, idx) => {
                        const ratio =
                          statusCodeTotal > 0
                            ? sc.count / statusCodeTotal
                            : 0;
                        return (
                          <div key={sc.statusCode} className="lb-row">
                            <span className="lb-rank">
                              {rankLabel(idx)}
                            </span>
                            <div className="lb-main">
                              <div className="lb-top">
                                <span className="lb-name mono">
                                  HTTP {sc.statusCode}
                                </span>
                                <span className="lb-value tabular">
                                  {sc.count} 次
                                </span>
                                <span className="lb-pct tabular">
                                  {formatPct(ratio)}
                                </span>
                              </div>
                              <ShareBar ratio={ratio} tone="danger" />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>

              {slowByChannel.length > 0 && (
                <section className="lb-section">
                  <div className="lb-section-head">
                    <span>慢请求渠道</span>
                    <span>
                      TTFT ≥ {diagnostics.slowRequests.thresholdMs}ms ·{' '}
                      {diagnostics.slowRequests.totalCount} 次
                    </span>
                  </div>
                  <div className="lb-rows">
                    {slowByChannel.map((row, idx) => {
                      const ratio =
                        diagnostics.slowRequests.totalCount > 0
                          ? row.slowCount /
                            diagnostics.slowRequests.totalCount
                          : 0;
                      return (
                        <div className="lb-row" key={row.channelId}>
                          <span className="lb-rank">{rankLabel(idx)}</span>
                          <div className="lb-main">
                            <div className="lb-top">
                              <span
                                className="lb-name"
                                title={row.channelName}
                              >
                                {row.channelName}
                              </span>
                              {row.tier !== null && (
                                <span className="lb-tier">T{row.tier}</span>
                              )}
                              <span className="lb-value tabular">
                                {row.slowCount} 次
                              </span>
                              <span className="lb-pct tabular">
                                {formatPct(ratio)}
                              </span>
                            </div>
                            <ShareBar ratio={ratio} tone="warn" />
                            <div className="lb-metrics">
                              <span className="lb-metric">
                                P95{' '}
                                <b>
                                  {row.p95TtftMs !== null
                                    ? `${row.p95TtftMs}ms`
                                    : '—'}
                                </b>
                              </span>
                              <span className="lb-metric">
                                峰值 <b>{row.maxTtftMs}ms</b>
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {topSlow.length > 0 && (
                <section className="lb-section">
                  <div className="lb-section-head">
                    <span>最近慢请求</span>
                    <span>
                      TTFT ≥ {diagnostics.slowRequests.thresholdMs}ms
                    </span>
                  </div>
                  <div className="slow-event-list">
                    {topSlow.map((row) => {
                      const ratio =
                        maxSlowTtft > 0 ? row.ttftMs / maxSlowTtft : 0;
                      return (
                        <div key={row.id} className="slow-event">
                          <span className="slow-event-time tabular">
                            {formatTimeShort(row.createdAt)}
                          </span>
                          <span className="slow-event-channel">
                            {row.channelName}
                          </span>
                          <span className="slow-event-model mono">
                            {row.requestModel}
                          </span>
                          <span
                            className="slow-event-meter"
                            aria-hidden="true"
                          >
                            <i
                              style={{
                                width: `${Math.max(3, Math.round(ratio * 100))}%`,
                              }}
                            />
                          </span>
                          <span className="slow-event-ttft tabular">
                            {row.ttftMs}ms
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          </>
        ))}
    </div>
  );
}
