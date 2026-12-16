import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  RefreshCw,
  ScrollText,
  Search,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type ApiKeyView,
  type ChannelView,
  type CreditsSettings,
  type MerchantView,
  type RequestLogView,
} from '../api';
import {
  ConfirmDialog,
  CreditsAmount,
  SegmentedControl,
} from '../components/UiPrimitives';
import { useIsMobile } from '../hooks/useIsMobile';
import { useI18n } from '../i18n';
import {
  PROTOCOL_LABEL,
  formatTimeShort,
  formatTokens,
} from '../utils/format';

export type OutcomeFilter =
  | 'all'
  | 'success'
  | 'failover_success'
  | 'errors'
  | 'client_aborted';

export interface LogFilterPreset {
  outcome?: OutcomeFilter;
  channelId?: string;
  range?: string;
}

const OUTCOME_OPTIONS: Array<{ value: OutcomeFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'success', label: '成功' },
  { value: 'failover_success', label: '切源' },
  { value: 'errors', label: '异常' },
  { value: 'client_aborted', label: '取消' },
];

const PAGE_SIZE = 50;

export function LogsPage(props: {
  channels: ChannelView[];
  keys: ApiKeyView[];
  merchants?: MerchantView[];
  credits?: CreditsSettings;
  initialFilter?: LogFilterPreset;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const t = useI18n().t;
  const [outcome, setOutcome] = useState<OutcomeFilter>(
    props.initialFilter?.outcome ?? 'all',
  );
  const [channelId, setChannelId] = useState(
    props.initialFilter?.channelId ?? '',
  );
  const [apiKeyId, setApiKeyId] = useState('');
  const [protocol, setProtocol] = useState('');
  const [statusGroup, setStatusGroup] = useState('');
  const [minDurationMs, setMinDurationMs] = useState('');
  const [modelInput, setModelInput] = useState('');
  const [debouncedModel, setDebouncedModel] = useState('');
  const [range, setRange] = useState(
    props.initialFilter ? (props.initialFilter.range ?? '') : '7d',
  );
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [page, setPage] = useState(0);

  const [logs, setLogs] = useState<RequestLogView[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const isMobile = useIsMobile();
  const loadReqIdRef = useRef(0);

  const [pruneMode, setPruneMode] = useState<'retention' | 'all' | null>(null);
  const [pruning, setPruning] = useState(false);

  const { onToast } = props;

  const merchantNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of props.merchants ?? []) {
      map.set(m.id, m.name);
    }
    return map;
  }, [props.merchants]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setDebouncedModel(modelInput.trim());
      setPage(0);
    }, 280);
    return () => window.clearTimeout(timer);
  }, [searchInput, modelInput]);

  useEffect(() => {
    if (!props.initialFilter) return;
    if (props.initialFilter.outcome) {
      setOutcome(props.initialFilter.outcome);
    }
    if (props.initialFilter.channelId !== undefined) {
      setChannelId(props.initialFilter.channelId);
    }
    setRange(props.initialFilter.range ?? '');
    setPage(0);
  }, [props.initialFilter]);

  const load = useCallback(async () => {
    const reqId = ++loadReqIdRef.current;
    setLoading(true);
    try {
      const res = await api.listLogs({
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
        outcome: outcome === 'all' ? undefined : outcome,
        channelId: channelId || undefined,
        apiKeyId: apiKeyId || undefined,
        protocol: protocol || undefined,
        model: debouncedModel || undefined,
        statusGroup: statusGroup || undefined,
        minDurationMs: minDurationMs ? Number(minDurationMs) : undefined,
        range: range || undefined,
        q: debouncedQuery || undefined,
      });
      if (reqId !== loadReqIdRef.current) return;
      setLogs(res.items);
      setTotal(res.total);
    } catch (err) {
      if (reqId !== loadReqIdRef.current) return;
      onToast(err instanceof Error ? err.message : '加载日志失败', 'error');
    } finally {
      if (reqId === loadReqIdRef.current) {
        setLoading(false);
      }
    }
  }, [
    outcome,
    channelId,
    apiKeyId,
    protocol,
    debouncedModel,
    statusGroup,
    minDurationMs,
    range,
    debouncedQuery,
    page,
    onToast,
  ]);

  useEffect(() => {
    void load();
  }, [load]);

  const handlePruneConfirm = async () => {
    if (!pruneMode) return;
    setPruning(true);
    try {
      const res =
        pruneMode === 'all' ? await api.pruneLogs(0) : await api.pruneLogs();
      props.onToast(`已清理 ${res.deleted} 条日志`, 'info');
      setPruneMode(null);
      setPage(0);
      void load();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '清理失败', 'error');
    } finally {
      setPruning(false);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      props.onToast(`已复制${label}`, 'success');
    } catch {
      props.onToast('复制失败', 'error');
    }
  };

  const renderStatusPill = (row: RequestLogView) => {
    if (row.outcome === 'success' || row.outcome === 'failover_success') {
      return (
        <span className="pill pill-success">
          <span className="pill-dot" />
          {row.statusCode}
        </span>
      );
    }
    if (row.outcome === 'client_aborted') {
      return <span className="pill pill-neutral">已取消</span>;
    }
    if (row.outcome === 'stream_interrupted') {
      return (
        <span className="pill pill-danger">
          <span className="pill-dot" />
          流中断
        </span>
      );
    }
    return (
      <span className="pill pill-danger">
        <span className="pill-dot" />
        {row.statusCode}
      </span>
    );
  };

  const renderDetailBox = (row: RequestLogView) => {
    const isError =
      row.outcome === 'error' || row.outcome === 'stream_interrupted';
    const isLegacyUnattributed =
      (row.merchantId === null || row.merchantId === undefined) &&
      (row.costCny ?? 0) > 0 &&
      (row.merchantEarningCny ?? 0) === 0 &&
      (row.platformCommissionCny ?? 0) === 0;
    const hasLedgerSplit =
      !isLegacyUnattributed &&
      (row.merchantId !== undefined ||
        row.merchantEarningCny !== undefined ||
        row.platformCommissionCny !== undefined);
    return (
      <div className="log-detail-box">
        <div className="log-detail-grid tabular">
          <div>
            <span className="log-detail-k">模型映射</span>
            <span className="mono log-detail-v">
              {row.requestModel}
              {row.upstreamModel && row.upstreamModel !== row.requestModel
                ? ` → ${row.upstreamModel}`
                : ''}
            </span>
          </div>
          <div>
            <span className="log-detail-k">传输模式</span>
            <span className="log-detail-v">
              {row.stream ? 'SSE 流式' : '非流式'} · 尝试 {row.attempts} 次
            </span>
          </div>
          <div>
            <span className="log-detail-k">缓存读写</span>
            <span className="log-detail-v">
              读 {formatTokens(row.cacheReadTokens)} · 写{' '}
              {formatTokens(row.cacheWriteTokens)}
            </span>
          </div>
          <div>
            <span className="log-detail-k">请求 ID</span>
            <span className="mono log-detail-v">{row.id}</span>
          </div>
        </div>

        <div className="log-billing-strip tabular">
          <div>
            <span className="log-detail-k">用户扣费</span>
            <span className="log-detail-v" style={{ fontWeight: 500 }}>
              {row.costCny !== undefined && row.costCny !== null ? (
                <CreditsAmount cny={row.costCny} credits={props.credits} />
              ) : (
                '—'
              )}
            </span>
          </div>
          <div>
            <span className="log-detail-k">
              商家收益
              {row.merchantId
                ? ` · ${merchantNameMap.get(row.merchantId) ?? (row.merchantId === 'mch_platform' ? '平台自营' : row.merchantId)}`
                : ''}
            </span>
            <span className="log-detail-v" style={{ fontWeight: 500 }}>
              {hasLedgerSplit &&
              row.merchantEarningCny !== undefined &&
              row.merchantEarningCny !== null ? (
                <CreditsAmount
                  cny={row.merchantEarningCny}
                  credits={props.credits}
                />
              ) : (
                '—'
              )}
            </span>
          </div>
          <div>
            <span className="log-detail-k">平台抽成</span>
            <span
              className="log-detail-v"
              style={{
                fontWeight: 500,
                color:
                  hasLedgerSplit &&
                  row.platformCommissionCny !== undefined &&
                  row.platformCommissionCny !== null &&
                  row.platformCommissionCny < 0
                    ? 'var(--warn)'
                    : undefined,
              }}
            >
              {hasLedgerSplit &&
              row.platformCommissionCny !== undefined &&
              row.platformCommissionCny !== null ? (
                <CreditsAmount
                  cny={row.platformCommissionCny}
                  credits={props.credits}
                />
              ) : (
                '—'
              )}
            </span>
          </div>
        </div>

        {(row.attemptTrace ?? []).length > 0 && (
          <div>
            <span className="log-detail-k" style={{ marginBottom: 6 }}>
              路由尝试轨迹（{(row.attemptTrace ?? []).length} 跳）
            </span>
            <div className="trace-list">
              {(row.attemptTrace ?? []).map((hop) => (
                <div
                  key={`${hop.attempt}-${hop.channelId}`}
                  className={`trace-item ${hop.ok ? 'ok' : 'fail'}`}
                >
                  <span className="trace-step tabular">#{hop.attempt}</span>
                  <span className="trace-name">{hop.channelName}</span>
                  <span className="trace-code tabular">
                    {hop.ok ? '200 OK' : `HTTP ${hop.statusCode}`}
                  </span>
                  <span className="trace-ms tabular">{hop.latencyMs}ms</span>
                  {hop.error && (
                    <span className="trace-err mono">{hop.error}</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {(isError || row.errorSummary) && (
          <div className="log-error-box">
            <div className="log-error-text mono">
              {row.errorSummary || '请求异常，无更多返回文本'}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={(e) => {
                e.stopPropagation();
                void copyText(
                  row.errorSummary || `HTTP ${row.statusCode}`,
                  '报错信息',
                );
              }}
            >
              <Copy size={12} strokeWidth={1.7} />
              复制报错
            </button>
          </div>
        )}
      </div>
    );
  };

  const handleExportCsv = () => {
    const url = api.getLogsExportUrl({
      outcome: outcome === 'all' ? undefined : outcome,
      channelId: channelId || undefined,
      apiKeyId: apiKeyId || undefined,
      protocol: protocol || undefined,
      model: debouncedModel || undefined,
      statusGroup: statusGroup || undefined,
      minDurationMs: minDurationMs ? Number(minDurationMs) : undefined,
      range: range || undefined,
      q: debouncedQuery || undefined,
    });
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    props.onToast('已开始下载 CSV 账单明细', 'success');
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const hasActiveFilters =
    outcome !== 'all' ||
    channelId !== '' ||
    apiKeyId !== '' ||
    protocol !== '' ||
    statusGroup !== '' ||
    minDurationMs !== '' ||
    debouncedModel !== '' ||
    range !== '' ||
    debouncedQuery !== '';
  const disablePrune = !hasActiveFilters && total === 0;

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('admin.logs.title')}</h1>
          <p className="page-subtitle">{t('admin.logs.subtitle')}</p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleExportCsv}
            disabled={total === 0}
          >
            <Download size={14} strokeWidth={1.7} />
            导出 CSV
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw
              size={14}
              strokeWidth={1.7}
              className={loading ? 'icon-spin' : ''}
            />
            刷新
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setPruneMode('retention')}
            disabled={disablePrune}
          >
            清理过期
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setPruneMode('all')}
            disabled={disablePrune}
          >
            <Trash2 size={14} strokeWidth={1.7} />
            清空
          </button>
        </div>
      </div>

      <div className="card">
        <div className="logs-toolbar">
          <SegmentedControl
            options={OUTCOME_OPTIONS}
            value={outcome}
            onChange={(val) => {
              setOutcome(val);
              setPage(0);
            }}
          />

          <div className="logs-filters">
            <div className="search-pill">
              <Search size={13} strokeWidth={1.8} color="var(--meta)" />
              <input
                className="search-pill-input"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="搜报错 / 模型 / ID"
                aria-label="搜索日志"
              />
            </div>

            <input
              className="input mono"
              style={{
                height: 32,
                width: 136,
                fontSize: 12,
                borderRadius: 'var(--radius-pill)',
              }}
              value={modelInput}
              onChange={(e) => setModelInput(e.target.value)}
              placeholder="模型筛选…"
              aria-label="按模型筛选"
            />

            <select
              className="select select-compact"
              aria-label="按状态码分组筛选"
              value={statusGroup}
              onChange={(e) => {
                setStatusGroup(e.target.value);
                setPage(0);
              }}
            >
              <option value="">全部状态码</option>
              <option value="2xx">2xx 正常</option>
              <option value="4xx">4xx 客户端</option>
              <option value="429">429 限流</option>
              <option value="5xx">5xx 上游故障</option>
            </select>

            <select
              className="select select-compact"
              aria-label="按慢请求耗时筛选"
              value={minDurationMs}
              onChange={(e) => {
                setMinDurationMs(e.target.value);
                setPage(0);
              }}
            >
              <option value="">全部耗时</option>
              <option value="1000">耗时 ≥1s</option>
              <option value="5000">耗时 ≥5s</option>
              <option value="15000">耗时 ≥15s</option>
            </select>

            <select
              className="select select-compact"
              aria-label="按时间范围筛选"
              value={range}
              onChange={(e) => {
                setRange(e.target.value);
                setPage(0);
              }}
            >
              <option value="">全部时间</option>
              <option value="1h">近 1 小时</option>
              <option value="24h">近 24 小时</option>
              <option value="7d">近 7 天</option>
              <option value="30d">近 30 天</option>
            </select>

            <select
              className="select select-compact"
              aria-label="按渠道筛选"
              value={channelId}
              onChange={(e) => {
                setChannelId(e.target.value);
                setPage(0);
              }}
            >
              <option value="">全部渠道</option>
              {props.channels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.name}
                </option>
              ))}
            </select>

            <select
              className="select select-compact"
              aria-label="按子 Key 筛选"
              value={apiKeyId}
              onChange={(e) => {
                setApiKeyId(e.target.value);
                setPage(0);
              }}
            >
              <option value="">全部子 Key</option>
              {props.keys.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}
                </option>
              ))}
            </select>

            <select
              className="select select-compact"
              aria-label="按协议筛选"
              value={protocol}
              onChange={(e) => {
                setProtocol(e.target.value);
                setPage(0);
              }}
            >
              <option value="">全部协议</option>
              <option value="openai-chat">OpenAI Chat</option>
              <option value="openai-responses">OpenAI Responses</option>
              <option value="anthropic">Anthropic</option>
              <option value="gemini">Gemini</option>
              <option value="openai-embeddings">Embeddings</option>
              <option value="openai-rerank">Rerank</option>
              <option value="openai-images">Images</option>
              <option value="openai-audio-speech">TTS 语音合成</option>
              <option value="openai-audio-transcriptions">ASR 语音转写</option>
            </select>

            <span className="stat-meta tabular" style={{ margin: 0 }}>
              共 {total} 条
            </span>
          </div>
        </div>

        {loading && logs.length === 0 ? (
          <div className="skeleton" style={{ height: 220 }} />
        ) : logs.length === 0 ? (
          <div className="empty-state">
            <ScrollText size={30} strokeWidth={1.5} color="var(--meta)" />
            {total === 0 && range === '7d' ? (
              <>
                <span>近 7 天暂无日志</span>
                <span className="stat-meta" style={{ margin: 0 }}>
                  可切换为全部时间查看更早的历史记录
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setRange('');
                    setPage(0);
                  }}
                >
                  查看全部时间
                </button>
              </>
            ) : (
              <span>暂无匹配的请求记录</span>
            )}
          </div>
        ) : (
          <>
            {/* Render only desktop table or mobile cards based on viewport */}
            {!isMobile ? (
              <div className="table-wrap desktop-only-table">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th style={{ width: 28 }} />
                      <th>时间</th>
                      <th>渠道</th>
                      <th>协议</th>
                      <th>子 Key</th>
                      <th>TTFT / 耗时</th>
                      <th>输入（缓存）/ 输出</th>
                      <th>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logs.map((row) => {
                      const isExpanded = expandedId === row.id;
                      return (
                        <Fragment key={row.id}>
                          <tr
                            className={`clickable-row ${isExpanded ? 'expanded-row' : ''}`}
                            onClick={() =>
                              setExpandedId(isExpanded ? null : row.id)
                            }
                          >
                            <td style={{ color: 'var(--meta)', paddingRight: 0 }}>
                              <button
                                type="button"
                                className="btn btn-ghost btn-icon"
                                style={{ width: 24, height: 24 }}
                                aria-expanded={isExpanded}
                                aria-label={
                                  isExpanded ? '收起日志详情' : '展开日志详情'
                                }
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setExpandedId(isExpanded ? null : row.id);
                                }}
                              >
                                {isExpanded ? (
                                  <ChevronUp size={14} strokeWidth={1.8} />
                                ) : (
                                  <ChevronDown size={14} strokeWidth={1.8} />
                                )}
                              </button>
                            </td>
                            <td
                              className="tabular"
                              style={{ whiteSpace: 'nowrap', color: 'var(--muted)' }}
                            >
                              {formatTimeShort(row.createdAt)}
                            </td>
                            <td>
                              <div className="flex-inline-wrap">
                                <span style={{ fontWeight: 500 }}>
                                  {row.channelName || '—'}
                                </span>
                                {row.stickyHit && (
                                  <span className="pill pill-accent pill-xs">
                                    粘性
                                  </span>
                                )}
                                {row.outcome === 'failover_success' && (
                                  <span className="pill pill-warn pill-xs">
                                    切源×{row.attempts}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td>
                              <span style={{ color: 'var(--fg-2)' }}>
                                {PROTOCOL_LABEL[row.clientProtocol] ??
                                  row.clientProtocol}
                              </span>
                              {row.translated && (
                                <span
                                  style={{
                                    color: 'var(--meta)',
                                    fontSize: 11.5,
                                    marginLeft: 5,
                                  }}
                                >
                                  →{' '}
                                  {PROTOCOL_LABEL[row.upstreamProtocol] ??
                                    row.upstreamProtocol}
                                </span>
                              )}
                            </td>
                            <td style={{ color: 'var(--muted)' }}>
                              {row.apiKeyName || '试跑'}
                            </td>
                            <td className="tabular" style={{ whiteSpace: 'nowrap' }}>
                              {row.ttftMs !== null ? `${row.ttftMs}ms` : '—'}
                              <span style={{ color: 'var(--meta)' }}>
                                {' '}
                                / {(row.durationMs / 1000).toFixed(1)}s
                              </span>
                            </td>
                            <td className="tabular" style={{ whiteSpace: 'nowrap' }}>
                              {formatTokens(row.inputTokens)}
                              {row.cacheReadTokens > 0 && (
                                <span style={{ color: 'var(--accent)', fontSize: 12 }}>
                                  {' '}
                                  ({formatTokens(row.cacheReadTokens)})
                                </span>
                              )}
                              <span style={{ color: 'var(--meta)' }}>
                                {' '}
                                / {formatTokens(row.outputTokens)}
                              </span>
                              {(row.usageAuditStatus === 'clamped_drift' ||
                                row.usageAuditStatus === 'inflation_flagged') && (
                                <span
                                  className="pill pill-success pill-xs"
                                  style={{ marginLeft: 6, verticalAlign: 'middle' }}
                                  title={`已按平台 BPE 实测结算（输入 ${row.platformInputTokens ?? row.inputTokens} / 输出 ${row.platformOutputTokens ?? row.outputTokens}）`}
                                >
                                  <ShieldCheck size={11} strokeWidth={2} />
                                  {row.usageAuditStatus === 'inflation_flagged'
                                    ? '已拦虚报'
                                    : '已削峰'}
                                </span>
                              )}
                            </td>
                            <td>{renderStatusPill(row)}</td>
                          </tr>

                          {isExpanded && (
                            <tr className="log-detail-row">
                              <td colSpan={8}>{renderDetailBox(row)}</td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="mobile-card-list">
                {logs.map((row) => {
                  const isExpanded = expandedId === row.id;
                  return (
                    <div key={row.id} className="mobile-log-card">
                      <button
                        type="button"
                        className="mobile-log-trigger"
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedId(isExpanded ? null : row.id)}
                      >
                        <div className="mobile-log-top">
                          <div className="flex-inline-wrap">
                            <span style={{ fontWeight: 600 }}>
                              {row.channelName || '未路由'}
                            </span>
                            {row.stickyHit && (
                              <span className="pill pill-accent pill-xs">粘性</span>
                            )}
                            {row.outcome === 'failover_success' && (
                              <span className="pill pill-warn pill-xs">
                                切源×{row.attempts}
                              </span>
                            )}
                          </div>
                          {renderStatusPill(row)}
                        </div>
                        <div className="mobile-log-meta tabular">
                          {formatTimeShort(row.createdAt)} ·{' '}
                          {PROTOCOL_LABEL[row.clientProtocol] ?? row.clientProtocol}{' '}
                          · {row.ttftMs !== null ? `${row.ttftMs}ms` : '—'} /{' '}
                          {(row.durationMs / 1000).toFixed(1)}s
                        </div>
                        <div className="mobile-log-meta tabular">
                          {row.requestModel} · {formatTokens(row.inputTokens)}
                          {row.cacheReadTokens > 0
                            ? ` (${formatTokens(row.cacheReadTokens)})`
                            : ''}{' '}
                          / {formatTokens(row.outputTokens)}
                        </div>
                        {row.errorSummary && !isExpanded && (
                          <div className="mobile-log-err">{row.errorSummary}</div>
                        )}
                      </button>
                      {isExpanded && (
                        <div style={{ marginTop: 10 }}>{renderDetailBox(row)}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {totalPages > 1 && (
              <div className="pagination-bar">
                <span className="stat-meta tabular" style={{ margin: 0 }}>
                  第 {page + 1} / {totalPages} 页
                </span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={page === 0 || loading}
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                  >
                    <ChevronLeft size={14} />
                    上一页
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={page + 1 >= totalPages || loading}
                    onClick={() =>
                      setPage((p) => Math.min(totalPages - 1, p + 1))
                    }
                  >
                    下一页
                    <ChevronRight size={14} />
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <ConfirmDialog
        open={pruneMode !== null}
        title={pruneMode === 'all' ? '清空全部请求日志' : '按保留天数清理过期日志'}
        message={
          pruneMode === 'all'
            ? '确认清空所有历史请求明细日志吗？此操作不可撤销（账本流水与小时级趋势汇总将保留）。'
            : '将按照系统设置中的“日志保留天数”删除超期明细日志，近期日志、账本流水与小时级趋势汇总会保留。'
        }
        confirmLabel={pruneMode === 'all' ? '清空' : '清理过期'}
        danger={pruneMode === 'all'}
        busy={pruning}
        onConfirm={handlePruneConfirm}
        onClose={() => setPruneMode(null)}
      />
    </div>
  );
}
