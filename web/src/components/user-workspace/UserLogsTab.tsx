import { useSingleMerchant } from '../../single-merchant';
import {
  AlertTriangle,
  Download,
  ReceiptText,
  RefreshCw,
  ScrollText,
  Search,
  ShieldCheck,
} from 'lucide-react';
import { useState } from 'react';
import {
  api,
  type ApiKeyView,
  type ComplaintView,
  type CreditsSettings,
  type DesensitizedUserLogView,
} from '../../api';
import '../../styles/user-workspace-polish.css';
import {
  formatCreditsParts,
  formatTimeShort,
  formatTokens,
} from '../../utils/format';
import { useI18n } from '../../i18n';
import { CreditsAmount } from '../UiPrimitives';
import { LogBillingDetailDrawer } from './LogBillingDetailDrawer';
import { UserComplaintsTab } from './UserComplaintsTab';
import {
  LOG_SOURCE_FILTER_OPTIONS,
  renderSourceBadge,
  type WorkspaceTab,
} from './user-workspace-helpers';

export interface UserLogsTabProps {
  keys: ApiKeyView[];
  logs: DesensitizedUserLogView[];
  logsTotal: number;
  logsPage: number;
  logsLoading: boolean;
  isMobile: boolean;
  effectiveCredits: CreditsSettings;
  unitName: string;
  logKeyFilter: string;
  onLogKeyFilterChange: (val: string) => void;
  logSourceFilter: string;
  onLogSourceFilterChange: (val: string) => void;
  logOutcomeFilter: string;
  onLogOutcomeFilterChange: (val: string) => void;
  logModelFilter?: string;
  onLogModelFilterChange?: (val: string) => void;
  logStatusGroup?: string;
  onLogStatusGroupChange?: (val: string) => void;
  logMinDurationMs?: string;
  onLogMinDurationMsChange?: (val: string) => void;
  logQuery: string;
  onLogQueryChange: (val: string) => void;
  onPageChange: (nextPage: number) => void;
  onRefresh: () => void;
  myComplaints: ComplaintView[];
  complainedRequestIds: Set<string>;
  onOpenReportModal: (log: DesensitizedUserLogView) => void;
  onNavigateTab?: (tab: WorkspaceTab) => void;
  onToast?: (text: string, tone?: 'success' | 'error' | 'info') => void;
}

export function UserLogsTab(props: UserLogsTabProps) {
  const single = useSingleMerchant();
  const { isEn, t } = useI18n();
  const [selectedLog, setSelectedLog] =
    useState<DesensitizedUserLogView | null>(null);
  const {
    keys,
    logs,
    logsTotal,
    logsPage,
    logsLoading,
    isMobile,
    effectiveCredits,
    unitName,
    myComplaints,
    complainedRequestIds,
  } = props;

  const handleExport = (format: 'csv' | 'json') => {
    const url = api.buildMyLogsExportUrl(format, {
      apiKeyId: props.logKeyFilter || undefined,
      sourceType: props.logSourceFilter || undefined,
      outcome: props.logOutcomeFilter || undefined,
      model: (props.logModelFilter ?? '').trim() || undefined,
      statusGroup: props.logStatusGroup || undefined,
      minDurationMs: props.logMinDurationMs
        ? Number(props.logMinDurationMs)
        : undefined,
      q: props.logQuery.trim() || undefined,
    });
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    props.onToast?.(`已开始导出 ${format.toUpperCase()} 调用日志`, 'success');
  };

  return (
    <div className="card">
      <div className="uwp-logs-head">
        <div className="uwp-logs-heading">
          <span className="uwp-icon-chip" aria-hidden="true">
            <ScrollText size={16} strokeWidth={1.7} />
          </span>
          <div className="uwp-logs-heading-text">
            <h2 className="section-title">{t('workspace.logs.title')}</h2>
            <p className="uwp-logs-count">
              {logsLoading && logs.length === 0
                ? t('common.loading')
                : isEn
                  ? `${logsTotal} entries${logsTotal > 30 ? ` · Page ${logsPage + 1} / ${Math.ceil(logsTotal / 30)}` : ''}`
                  : `共 ${logsTotal} 条${
                      logsTotal > 30
                        ? ` · 第 ${logsPage + 1} / ${Math.ceil(logsTotal / 30)} 页`
                        : ''
                    }`}
            </p>
          </div>
        </div>

        <div className="uwp-logs-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => handleExport('csv')}
            disabled={logsTotal === 0}
          >
            <Download size={13} strokeWidth={1.65} />
            {isEn ? 'Export CSV' : '导出 CSV'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => handleExport('json')}
            disabled={logsTotal === 0}
          >
            <Download size={13} strokeWidth={1.65} />
            {isEn ? 'Export JSON' : '导出 JSON'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={props.onRefresh}
            disabled={logsLoading}
          >
            <RefreshCw
              size={13}
              strokeWidth={1.7}
              className={logsLoading ? 'icon-spin' : ''}
            />
            {t('workspace.logs.refreshBtn')}
          </button>
        </div>
      </div>

      <div className="uwp-logs-filters">
        <div className="uwp-filter-row uwp-filter-row--scope">
          <div className="uwp-filter-field uwp-filter-field--search">
            <label className="uwp-filter-label" htmlFor="uwp-log-query">
              {t('common.search')}
            </label>
            <div className="uwp-search-field">
              <Search size={14} strokeWidth={1.7} aria-hidden="true" />
              <input
                id="uwp-log-query"
                className="input uwp-control"
                value={props.logQuery}
                onChange={(e) => props.onLogQueryChange(e.target.value)}
                placeholder={
                  isEn ? 'Search error or request ID…' : '搜报错或请求 ID…'
                }
              />
            </div>
          </div>

          <div className="uwp-filter-field">
            <label className="uwp-filter-label" htmlFor="uwp-log-model">
              {t('pricing.modelTable.colModel')}
            </label>
            <input
              id="uwp-log-model"
              className="input mono uwp-control"
              value={props.logModelFilter ?? ''}
              onChange={(e) => props.onLogModelFilterChange?.(e.target.value)}
              placeholder={t('workspace.logs.filterModelPlaceholder')}
              aria-label={t('workspace.logs.filterModelPlaceholder')}
            />
          </div>

          <div className="uwp-filter-field">
            <label className="uwp-filter-label" htmlFor="uwp-log-key">
              {t('workspace.logs.colKey')}
            </label>
            <select
              id="uwp-log-key"
              className="select uwp-control"
              value={props.logKeyFilter}
              onChange={(e) => props.onLogKeyFilterChange(e.target.value)}
              aria-label={t('workspace.logs.colKey')}
            >
              <option value="">{isEn ? 'All API Keys' : '全部子 Key'}</option>
              {keys.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="uwp-filter-row uwp-filter-row--status">
          <div className="uwp-filter-field">
            <label className="uwp-filter-label" htmlFor="uwp-log-source">
              {t('pricing.modelTable.colSource')}
            </label>
            <select
              id="uwp-log-source"
              className="select uwp-control"
              value={props.logSourceFilter}
              onChange={(e) => props.onLogSourceFilterChange(e.target.value)}
              aria-label={t('pricing.modelTable.colSource')}
            >
              {LOG_SOURCE_FILTER_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="uwp-filter-field">
            <label className="uwp-filter-label" htmlFor="uwp-log-outcome">
              {t('common.status')}
            </label>
            <select
              id="uwp-log-outcome"
              className="select uwp-control"
              value={props.logOutcomeFilter}
              onChange={(e) => props.onLogOutcomeFilterChange(e.target.value)}
              aria-label={t('common.status')}
            >
              <option value="">{t('workspace.logs.filterAllOutcomes')}</option>
              <option value="success">{t('workspace.logs.filterSuccess')}</option>
              <option value="errors">{t('workspace.logs.filterError')}</option>
            </select>
          </div>

          <div className="uwp-filter-field">
            <label className="uwp-filter-label" htmlFor="uwp-log-status">
              状态码
            </label>
            <select
              id="uwp-log-status"
              className="select uwp-control"
              value={props.logStatusGroup ?? ''}
              onChange={(e) => props.onLogStatusGroupChange?.(e.target.value)}
              aria-label="按状态码分组筛选"
            >
              <option value="">全部状态码</option>
              <option value="2xx">2xx 正常</option>
              <option value="4xx">4xx 客户端</option>
              <option value="429">429 限流</option>
              <option value="5xx">5xx 上游故障</option>
            </select>
          </div>

          <div className="uwp-filter-field">
            <label className="uwp-filter-label" htmlFor="uwp-log-duration">
              耗时
            </label>
            <select
              id="uwp-log-duration"
              className="select uwp-control"
              value={props.logMinDurationMs ?? ''}
              onChange={(e) => props.onLogMinDurationMsChange?.(e.target.value)}
              aria-label="按慢请求耗时筛选"
            >
              <option value="">全部耗时</option>
              <option value="1000">耗时 ≥1s</option>
              <option value="5000">耗时 ≥5s</option>
              <option value="15000">耗时 ≥15s</option>
            </select>
          </div>
        </div>
      </div>

      {logsLoading && logs.length === 0 ? (
        <div className="skeleton" style={{ height: 140 }} />
      ) : logs.length === 0 ? (
        <div className="empty-state" style={{ padding: '36px 16px' }}>
          <ScrollText size={28} strokeWidth={1.5} color="var(--meta)" />
          <span>暂无调用记录</span>
        </div>
      ) : isMobile ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {logs.map((item) => {
            const isOk =
              item.outcome === 'success' || item.outcome === 'failover_success';
            return (
              <div
                key={item.id}
                className="mobile-entity-card tabular p1-clickable-row"
                onClick={() => setSelectedLog(item)}
              >
                <div className="mobile-entity-top">
                  <div>
                    <div className="flex-inline-wrap" style={{ gap: 6 }}>
                      <strong className="mono" style={{ fontSize: 13 }}>
                        {item.requestModel || '—'}
                      </strong>
                      {renderSourceBadge(item.sourceType)}
                      {item.isResale && (
                        <span className="pill pill-neutral pill-xs">转售</span>
                      )}
                    </div>
                    <div
                      style={{
                        fontSize: 11.5,
                        color: 'var(--meta)',
                        marginTop: 2,
                      }}
                    >
                      {formatTimeShort(item.createdAt)} ·{' '}
                      {item.apiKeyName || '已删 Key'}
                    </div>
                  </div>
                  <span
                    className={`pill pill-xs ${isOk ? 'pill-success' : 'pill-danger'}`}
                  >
                    {item.statusCode}
                  </span>
                </div>
                <div className="mobile-entity-meta">
                  <span>
                    Token {formatTokens(item.inputTokens + item.outputTokens)}
                  </span>
                  <span>
                    首字 {item.ttftMs !== null ? `${item.ttftMs}ms` : '—'}
                  </span>
                  <span>
                    扣费{' '}
                    {formatCreditsParts(item.costCny, effectiveCredits).primary}
                  </span>
                </div>
                  {item.costCny > 0 &&
                  Date.now() - item.createdAt <= 7 * 86_400_000 ? (
                    <div
                      className="flex-inline-wrap"
                      style={{ marginTop: 8, gap: 6 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setSelectedLog(item)}
                      >
                        <ReceiptText size={12} strokeWidth={1.8} />
                        计费详情
                      </button>
                      {single ? null : complainedRequestIds.has(item.id) ? (
                        <span className="pill pill-warn pill-xs">已举报</span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => props.onOpenReportModal(item)}
                        >
                          <AlertTriangle size={12} strokeWidth={1.8} />
                          举报异常
                        </button>
                      )}
                    </div>
                  ) : (
                    <div
                      style={{ marginTop: 8 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setSelectedLog(item)}
                      >
                        <ReceiptText size={12} strokeWidth={1.8} />
                        {isOk ? '计费详情' : '查看排障指引'}
                      </button>
                    </div>
                  )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table tabular">
            <thead>
              <tr>
                <th>时间 / Key</th>
                <th>模型</th>
                <th>算力来源</th>
                <th>首字 / 总耗时</th>
                <th>输入 / 缓存 / 输出</th>
                <th>实扣{unitName}</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((item) => {
                const isOk =
                  item.outcome === 'success' ||
                  item.outcome === 'failover_success';
                const canReport = !single &&
                  item.costCny > 0 &&
                  Date.now() - item.createdAt <= 7 * 86_400_000;
                const alreadyReported = complainedRequestIds.has(item.id);
                return (
                  <tr
                    key={item.id}
                    className="p1-clickable-row"
                    onClick={() => setSelectedLog(item)}
                    title="点击查看单笔计费明细与排障指引"
                  >
                    <td>
                      <div style={{ fontSize: 12.5 }}>
                        {formatTimeShort(item.createdAt)}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                        {item.apiKeyName || '—'}
                      </div>
                    </td>
                    <td>
                      <span className="mono" style={{ fontSize: 12.5 }}>
                        {item.requestModel || '—'}
                      </span>
                    </td>
                    <td>
                      <div className="flex-inline-wrap" style={{ gap: 5 }}>
                        {renderSourceBadge(item.sourceType)}
                        {item.isResale && (
                          <span className="pill pill-neutral pill-xs">
                            转售
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <div>
                        {item.ttftMs !== null ? `${item.ttftMs} ms` : '—'}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                        总 {(item.durationMs / 1000).toFixed(2)}s
                      </div>
                    </td>
                    <td style={{ fontSize: 12.5 }}>
                      {formatTokens(item.inputTokens)} /{' '}
                      {formatTokens(item.cacheReadTokens)} /{' '}
                      {formatTokens(item.outputTokens)}
                      {(item.usageAuditStatus === 'clamped_drift' ||
                        item.usageAuditStatus === 'inflation_flagged') && (
                        <span
                          className="pill pill-success pill-xs"
                          style={{ marginLeft: 6 }}
                          title="已按平台实测 Token 结算，保护免受上游虚报"
                        >
                          <ShieldCheck size={11} strokeWidth={2} />
                          已按平台实测结算
                        </span>
                      )}
                    </td>
                    <td>
                      <CreditsAmount
                        cny={item.costCny}
                        credits={effectiveCredits}
                      />
                    </td>
                    <td>
                      <span
                        className={`pill pill-xs ${isOk ? 'pill-success' : 'pill-danger'}`}
                        title={item.errorSummary || undefined}
                      >
                        {item.statusCode}
                      </span>
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <div className="flex-inline-wrap" style={{ gap: 4 }}>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setSelectedLog(item)}
                        >
                          详情
                        </button>
                        {alreadyReported ? (
                          <span className="pill pill-warn pill-xs">已举报</span>
                        ) : canReport ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => props.onOpenReportModal(item)}
                          >
                            举报
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <UserComplaintsTab
        complaints={myComplaints}
        effectiveCredits={effectiveCredits}
      />

      {logsTotal > 30 && (
        <div className="ws-pagination tabular">
          <span className="stat-meta" style={{ margin: 0 }}>
            共 {logsTotal} 条 · 第 {logsPage + 1} / {Math.ceil(logsTotal / 30)}{' '}
            页
          </span>
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={logsPage === 0 || logsLoading}
              onClick={() => props.onPageChange(Math.max(0, logsPage - 1))}
            >
              上一页
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={(logsPage + 1) * 30 >= logsTotal || logsLoading}
              onClick={() => props.onPageChange(logsPage + 1)}
            >
              下一页
            </button>
          </div>
        </div>
      )}

      <LogBillingDetailDrawer
        log={selectedLog}
        effectiveCredits={effectiveCredits}
        alreadyReported={
          selectedLog ? complainedRequestIds.has(selectedLog.id) : false
        }
        onClose={() => setSelectedLog(null)}
        onOpenReportModal={single ? undefined : props.onOpenReportModal}
        onNavigateTab={props.onNavigateTab}
        onToast={props.onToast}
      />
    </div>
  );
}
