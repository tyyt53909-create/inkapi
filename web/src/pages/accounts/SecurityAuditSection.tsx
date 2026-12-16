import { Download, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  formatApiError,
  type SecurityAuditItemView,
} from '../../api';
import { formatTimeShort } from '../../utils/format';

const PAGE_SIZE = 30;

const TARGET_FILTERS: Array<{ value: string; label: string }> = [
  { value: '', label: '全部事件' },
  { value: 'user,session', label: '账号与会话' },
  { value: 'api_key', label: '子 Key 安全' },
  { value: 'merchant,merchant_application', label: '商家与入驻' },
  { value: 'channel', label: '渠道安全' },
  { value: 'settings', label: '网关设置' },
];

const ACTION_LABELS: Record<string, string> = {
  operator_login: '管理员登录',
  user_login: '账号登录',
  user_registered: '新账号注册',
  password_changed: '本人修改密码',
  user_password_changed: '本人修改密码',
  admin_password_updated: '更新网关密码',
  user_created: '新建账号',
  user_disabled: '停用账号',
  user_role_or_status_updated: '账号权限或状态变更',
  user_status_changed: '账号启停变更',
  user_deleted: '删除账号',
  user_password_reset: '重置账号密码',
  user_sessions_force_revoked: '强制下线全部会话',
  user_sessions_revoked: '强制下线全部会话',
  user_other_sessions_revoked: '踢出其他设备',
  user_session_revoked: '下线单台设备',
  api_key_rotated: '轮换子 Key 密钥',
  merchant_created: '开通商家',
  merchant_suspended: '停用商家',
  merchant_reactivated: '恢复商家营业',
  merchant_status_changed: '商家状态变更',
  merchant_application_approved: '批准商家入驻',
  merchant_application_rejected: '驳回商家入驻',
  channel_private_target_enabled: '开启渠道私网访问',
  channel_private_target_disabled: '关闭渠道私网访问',
  complaint_resolved_refund: '投诉仲裁退款',
  complaint_dismissed: '驳回投诉',
};

function formatAuditActionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

function summarizeDetails(details: Record<string, unknown>): string {
  const entries = Object.entries(details).filter(
    ([, v]) => v !== undefined && v !== null && v !== '',
  );
  if (entries.length === 0) return '—';
  return entries
    .map(([k, v]) =>
      typeof v === 'object' ? `${k}:${JSON.stringify(v)}` : `${k}: ${String(v)}`,
    )
    .join(' · ');
}

export function SecurityAuditSection(props: {
  isMobile: boolean;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { isMobile, onToast } = props;
  const [items, setItems] = useState<SecurityAuditItemView[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [targetType, setTargetType] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const reqIdRef = useRef(0);

  const loadAudit = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await api.listSecurityAuditLogs({
        targetType: targetType || undefined,
        q: appliedQuery || undefined,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      });
      if (reqId !== reqIdRef.current) return;
      setItems(Array.isArray(res.items) ? res.items : []);
      setTotal(typeof res.total === 'number' ? res.total : 0);
    } catch (err) {
      if (reqId !== reqIdRef.current) return;
      setError(formatApiError(err, '加载安全审计日志失败'));
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, [targetType, appliedQuery, page]);

  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  const handleExport = (format: 'csv' | 'json') => {
    const url = api.buildSecurityAuditExportUrl(format, {
      targetType: targetType || undefined,
      q: appliedQuery || undefined,
    });
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    onToast(`已开始导出 ${format.toUpperCase()} 安全审计记录`, 'success');
  };

  const btnMinH = isMobile ? 44 : 32;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        }}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setPage(0);
            setAppliedQuery(searchInput.trim());
          }}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            flex: '1 1 260px',
          }}
        >
          <div
            className="search-pill"
            style={{ flex: '1 1 200px', maxWidth: 320 }}
          >
            <Search size={14} strokeWidth={1.65} color="var(--meta)" />
            <input
              className="search-pill-input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="搜索操作人、动作或目标 ID…"
              aria-label="搜索安全审计日志"
            />
          </div>
          <button
            type="submit"
            className="btn btn-secondary btn-sm"
            style={{ minHeight: btnMinH }}
          >
            筛选
          </button>
        </form>

        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ minHeight: btnMinH }}
            disabled={total === 0}
            onClick={() => handleExport('csv')}
          >
            <Download size={13} strokeWidth={1.65} />
            导出 CSV
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ minHeight: btnMinH }}
            disabled={total === 0}
            onClick={() => handleExport('json')}
          >
            <Download size={13} strokeWidth={1.65} />
            导出 JSON
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ minHeight: btnMinH }}
            disabled={loading}
            onClick={() => void loadAudit()}
          >
            <RefreshCw
              size={13}
              strokeWidth={1.65}
              className={loading ? 'icon-spin' : ''}
            />
            刷新
          </button>
        </div>
      </div>

      <div
        style={{
          display: 'flex',
          gap: 6,
          overflowX: 'auto',
          maxWidth: '100%',
          paddingBottom: 2,
        }}
      >
        {TARGET_FILTERS.map((f) => (
          <button
            key={f.value || 'all'}
            type="button"
            className={`chip ${targetType === f.value ? 'selected' : ''}`}
            style={{ minHeight: isMobile ? 44 : 30, flexShrink: 0 }}
            onClick={() => {
              setPage(0);
              setTargetType(f.value);
            }}
          >
            {f.label}
          </button>
        ))}
      </div>

      {error ? (
        <div className="empty-state" style={{ padding: '28px 16px' }}>
          <span style={{ color: 'var(--danger)' }}>{error}</span>
        </div>
      ) : loading && items.length === 0 ? (
        <div className="skeleton" style={{ height: 140 }} />
      ) : items.length === 0 ? (
        <div className="empty-state" style={{ padding: '32px 16px' }}>
          <ShieldCheck size={28} strokeWidth={1.5} color="var(--meta)" />
          <span>暂无匹配的安全审计记录</span>
        </div>
      ) : isMobile ? (
        <div className="mobile-card-list tabular">
          {items.map((row) => (
            <div key={row.id} className="mobile-item-card">
              <div className="mobile-item-head">
                <span className="pill pill-neutral pill-xs">
                  {formatAuditActionLabel(row.action)}
                </span>
                <span className="stat-meta">
                  {formatTimeShort(row.createdAt)}
                </span>
              </div>
              <div
                style={{
                  fontSize: 12.5,
                  color: 'var(--fg)',
                  marginTop: 6,
                  wordBreak: 'break-all',
                }}
              >
                操作人：{row.actorUsername ? `@${row.actorUsername}` : '系统 / 匿名'} · 目标：{row.targetType}/{row.targetId || '—'}
              </div>
              <div
                style={{
                  fontSize: 12,
                  color: 'var(--meta)',
                  marginTop: 4,
                  wordBreak: 'break-word',
                }}
              >
                {summarizeDetails(row.details)}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table tabular">
            <thead>
              <tr>
                <th>时间</th>
                <th>事件动作</th>
                <th>操作人</th>
                <th>目标对象</th>
                <th>摘要详情</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.id}>
                  <td style={{ fontSize: 12.5, whiteSpace: 'nowrap' }}>
                    {formatTimeShort(row.createdAt)}
                  </td>
                  <td>
                    <span className="pill pill-neutral pill-xs">
                      {formatAuditActionLabel(row.action)}
                    </span>
                  </td>
                  <td className="mono" style={{ fontSize: 12.5 }}>
                    {row.actorUsername
                      ? `@${row.actorUsername}`
                      : row.actorUserId || '系统'}
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    {row.targetType}
                    {row.targetId ? ` / ${row.targetId}` : ''}
                  </td>
                  <td
                    style={{
                      fontSize: 12,
                      color: 'var(--fg-2)',
                      maxWidth: 380,
                      wordBreak: 'break-word',
                    }}
                  >
                    {summarizeDetails(row.details)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {total > PAGE_SIZE && (
        <div className="ws-pagination tabular">
          <span className="stat-meta" style={{ margin: 0 }}>
            共 {total} 条审计记录
          </span>
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ minHeight: btnMinH }}
              disabled={page === 0 || loading}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              上一页
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ minHeight: btnMinH }}
              disabled={(page + 1) * PAGE_SIZE >= total || loading}
              onClick={() => setPage((p) => p + 1)}
            >
              下一页
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
