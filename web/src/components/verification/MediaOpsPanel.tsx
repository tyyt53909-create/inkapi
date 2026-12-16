import {
  AlertTriangle,
  CheckCircle2,
  DownloadCloud,
  PauseCircle,
  PlayCircle,
  Receipt,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Unlock,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  api,
  formatApiError,
  formatTimeShort,
  type MediaAdminOverviewResponse,
  type MediaAdminTaskDetail,
  type MediaAdminTaskItem,
} from '../../api';
import { SegmentedControl } from '../UiPrimitives';

type QueueFilter = 'abnormal' | 'active' | 'all' | 'succeeded';

const FILTER_OPTIONS: Array<{ value: QueueFilter; label: string }> = [
  { value: 'abnormal', label: '异常与核对' },
  { value: 'active', label: '进行中' },
  { value: 'all', label: '全部任务' },
  { value: 'succeeded', label: '已完成' },
];

function fmtYuan(microCny: number | null | undefined): string {
  if (microCny === null || microCny === undefined) return '—';
  return `¥${(microCny / 1_000_000).toFixed(4)}`;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function MediaOpsPanel(props: {
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { onToast } = props;
  const [overview, setOverview] = useState<MediaAdminOverviewResponse | null>(
    null,
  );
  const [tasks, setTasks] = useState<MediaAdminTaskItem[]>([]);
  const [totalTasks, setTotalTasks] = useState(0);
  const [filter, setFilter] = useState<QueueFilter>('abnormal');
  const [channelFilter, setChannelFilter] = useState('');
  const [loading, setLoading] = useState(true);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MediaAdminTaskDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [actionBusy, setActionBusy] = useState(false);
  const [releaseReason, setReleaseReason] = useState('');
  const [lateBillYuan, setLateBillYuan] = useState('');
  const [lateBillReason, setLateBillReason] = useState('');

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [ovRes, listRes] = await Promise.all([
          api.getMediaAdminOverview(),
          api.listMediaAdminTasks({
            onlyAbnormal: filter === 'abnormal',
            status:
              filter === 'abnormal'
                ? undefined
                : filter === 'all'
                  ? 'all'
                  : filter,
            channelId: channelFilter || undefined,
            limit: 50,
          }),
        ]);
        setOverview(ovRes);
        setTasks(listRes.items);
        setTotalTasks(listRes.total);
      } catch (err) {
        onToast(formatApiError(err, '加载媒体对账数据失败'), 'error');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [filter, channelFilter, onToast],
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const loadDetail = useCallback(
    async (taskId: string) => {
      setSelectedTaskId(taskId);
      setDetailLoading(true);
      try {
        const res = await api.getMediaAdminTaskDetail(taskId);
        setDetail(res);
      } catch (err) {
        onToast(formatApiError(err, '加载任务追踪失败'), 'error');
        setDetail(null);
      } finally {
        setDetailLoading(false);
      }
    },
    [onToast],
  );

  const handleToggleChannelSales = async (channelId: string, currentlyPaused: boolean) => {
    setActionBusy(true);
    try {
      await api.pauseMediaChannelSales(channelId, !currentlyPaused);
      onToast(
        currentlyPaused ? '已恢复该渠道媒体售卖' : '已暂停该渠道媒体售卖',
        'success',
      );
      await loadData(true);
    } catch (err) {
      onToast(formatApiError(err, '切换渠道售卖失败'), 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const handleRetryCollect = async (taskId: string) => {
    setActionBusy(true);
    try {
      await api.retryMediaTaskCollect(taskId, '运营面板手动触发补取');
      onToast('已重新投递补取队列（不重新推理）', 'success');
      await Promise.all([loadData(true), loadDetail(taskId)]);
    } catch (err) {
      onToast(formatApiError(err, '补取失败'), 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const handleRepoll = async (taskId: string) => {
    setActionBusy(true);
    try {
      await api.repollMediaTask(taskId, '运营面板手动触发重查');
      onToast('已将任务切回轮询重查', 'success');
      await Promise.all([loadData(true), loadDetail(taskId)]);
    } catch (err) {
      onToast(formatApiError(err, '重查失败'), 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const handleReleaseHold = async (taskId: string) => {
    setActionBusy(true);
    try {
      await api.releaseMediaTaskHold(
        taskId,
        releaseReason.trim() || '运营核实未交付，手动解冻关闭',
      );
      setReleaseReason('');
      onToast('已确认解冻并关闭该任务', 'success');
      await Promise.all([loadData(true), loadDetail(taskId)]);
    } catch (err) {
      onToast(formatApiError(err, '解冻失败'), 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const handleReconcileBill = async (taskId: string) => {
    const val = Number(lateBillYuan);
    if (!Number.isFinite(val) || val < 0) {
      onToast('请输入有效的上游实际采购金额（元）', 'error');
      return;
    }
    setActionBusy(true);
    try {
      const res = await api.reconcileMediaTaskBill(taskId, {
        actualPurchaseMicroCny: Math.round(val * 1_000_000),
        reason: lateBillReason.trim() || '运营核账登记',
      });
      setLateBillYuan('');
      setLateBillReason('');
      onToast(
        res.exceededUserCharge
          ? `已记录上游账单差额（超出用户扣费，不自动追扣）`
          : `已更新上游采购核账记录`,
        'info',
      );
      await Promise.all([loadData(true), loadDetail(taskId)]);
    } catch (err) {
      onToast(formatApiError(err, '登记账单失败'), 'error');
    } finally {
      setActionBusy(false);
    }
  };

  const summary = overview?.summary;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Alerts */}
      {overview && overview.alerts.length > 0 && (
        <div
          style={{
            padding: '12px 14px',
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--warn-border)',
            background: 'var(--warn-soft)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {overview.alerts.map((al) => (
            <div
              key={al.code}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 13,
                color: 'var(--warn-text)',
              }}
            >
              <AlertTriangle size={14} strokeWidth={1.8} />
              <span>{al.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* Summary KPIs */}
      <div className="stats-grid stats-grid-4">
        <div className="card">
          <div className="stat-label">活跃冻结总额</div>
          <div className="stat-value tabular">
            {fmtYuan(summary?.activeHoldMicroCny ?? 0)}
          </div>
          <div className="stat-meta tabular">
            进行中 {summary?.activeTasks ?? 0} 单
          </div>
        </div>
        <div className="card">
          <div className="stat-label">待核对任务</div>
          <div
            className="stat-value tabular"
            style={{
              color:
                (summary?.reconcilingTasks ?? 0) > 0
                  ? 'var(--warn)'
                  : 'var(--fg)',
            }}
          >
            {summary?.reconcilingTasks ?? 0}
          </div>
          <div className="stat-meta tabular">
            待核金额 {fmtYuan(summary?.reconcilingHoldMicroCny ?? 0)}
          </div>
        </div>
        <div className="card">
          <div className="stat-label">累计交付</div>
          <div className="stat-value tabular">
            {summary?.succeededTasks ?? 0} / {summary?.totalTasks ?? 0}
          </div>
          <div className="stat-meta tabular">
            失败 {summary?.failedTasks ?? 0} · 取消 {summary?.cancelledTasks ?? 0}
          </div>
        </div>
        <div className="card">
          <div className="stat-label">私有文件容量</div>
          <div className="stat-value tabular">
            {fmtBytes(summary?.assetBytes ?? 0)}
          </div>
          <div className="stat-meta tabular">
            活跃文件 {summary?.assetCount ?? 0} 个
          </div>
        </div>
      </div>

      {/* Per-channel delivery & hold stats */}
      <div className="card" style={{ padding: 16 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 12,
          }}
        >
          <h2 className="section-title" style={{ margin: 0 }}>
            按渠道媒体交付与冻结统计
          </h2>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void loadData(false)}
            disabled={loading}
          >
            <RefreshCw size={13} strokeWidth={1.7} />
            刷新
          </button>
        </div>

        {!overview || overview.channels.length === 0 ? (
          <div className="empty-state" style={{ padding: '24px 12px' }}>
            <span>暂无已配置媒体能力的渠道</span>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="uwp-ledger-table tabular" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>渠道</th>
                  <th>已验证能力</th>
                  <th>交付成功率</th>
                  <th>排队 / 总耗时</th>
                  <th>待核对</th>
                  <th>冻结额</th>
                  <th>文件占用</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {overview.channels.map((ch) => (
                  <tr key={ch.channelId}>
                    <td>
                      <strong>{ch.channelName}</strong>
                    </td>
                    <td>
                      {ch.verifiedProfileCount} / {ch.profileCount}
                    </td>
                    <td>
                      {ch.deliverySuccessRate !== null
                        ? `${ch.deliverySuccessRate}%`
                        : '—'}
                    </td>
                    <td>
                      {fmtMs(ch.avgQueueWaitMs)} / {fmtMs(ch.avgTotalDurationMs)}
                    </td>
                    <td>
                      {ch.reconcilingTasks > 0 ? (
                        <span className="pill pill-xs pill-warn">
                          {ch.reconcilingTasks}
                        </span>
                      ) : (
                        '0'
                      )}
                    </td>
                    <td>{fmtYuan(ch.activeHoldMicroCny)}</td>
                    <td>{fmtBytes(ch.assetBytes)}</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={actionBusy || ch.profileCount === 0}
                        onClick={() =>
                          void handleToggleChannelSales(
                            ch.channelId,
                            ch.salesPaused,
                          )
                        }
                      >
                        {ch.salesPaused ? (
                          <PlayCircle size={12} strokeWidth={1.7} />
                        ) : (
                          <PauseCircle size={12} strokeWidth={1.7} />
                        )}
                        {ch.salesPaused ? '恢复售卖' : '暂停售卖'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Redacted exception & task queue */}
      <div className="card" style={{ padding: 16 }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            marginBottom: 14,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h2 className="section-title" style={{ margin: 0 }}>
              脱敏任务与异常对账队列
            </h2>
            <span className="uwp-count-pill tabular">共 {totalTasks} 笔</span>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <SegmentedControl<QueueFilter>
              options={FILTER_OPTIONS}
              value={filter}
              onChange={setFilter}
              ariaLabel="筛选媒体任务状态"
            />
            {overview && overview.channels.length > 0 && (
              <select
                className="select select-compact"
                style={{ minWidth: 140 }}
                value={channelFilter}
                onChange={(e) => setChannelFilter(e.target.value)}
                aria-label="按渠道筛选任务"
              >
                <option value="">全部渠道</option>
                {overview.channels.map((ch) => (
                  <option key={ch.channelId} value={ch.channelId}>
                    {ch.channelName}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {loading && tasks.length === 0 ? (
          <div className="skeleton" style={{ height: 120 }} />
        ) : tasks.length === 0 ? (
          <div className="empty-state" style={{ padding: '28px 12px' }}>
            <CheckCircle2 size={24} strokeWidth={1.5} color="var(--success)" />
            <span>当前筛选条件下没有需要处理的媒体任务</span>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="uwp-ledger-table tabular" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>单号 / 模型</th>
                  <th>实际渠道</th>
                  <th>状态 / 资金</th>
                  <th>冻结 / 实扣 / 采购</th>
                  <th>解冻时限</th>
                  <th>追踪</th>
                </tr>
              </thead>
              <tbody>
                {tasks.map((item) => (
                  <tr
                    key={item.taskId}
                    style={
                      selectedTaskId === item.taskId
                        ? { background: 'var(--accent-bg)' }
                        : undefined
                    }
                  >
                    <td>
                      <div className="mono" style={{ fontSize: 12 }}>
                        {item.taskId}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {item.model} · {item.operation === 'image_edit' ? '编辑' : '文生图'}
                      </div>
                    </td>
                    <td>{item.channelName}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <span
                          className={`pill pill-xs ${
                            item.status === 'succeeded'
                              ? 'pill-success'
                              : item.status === 'reconciling'
                                ? 'pill-warn'
                                : item.status === 'failed'
                                  ? 'pill-danger'
                                  : ''
                          }`}
                        >
                          {item.status}
                        </span>
                        <span className="pill pill-xs">{item.billingStatus}</span>
                      </div>
                      {item.errorCode && (
                        <div style={{ fontSize: 11.5, color: 'var(--danger-text)', marginTop: 3 }}>
                          {item.errorCode}
                        </div>
                      )}
                    </td>
                    <td>
                      <div>
                        冻 {fmtYuan(item.reservedMicroCny)} · 扣{' '}
                        {fmtYuan(item.settledMicroCny)}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        采购 {fmtYuan(item.upstreamCostMicroCny ?? item.estimatedPurchaseMicroCny)}
                      </div>
                    </td>
                    <td style={{ fontSize: 12, color: 'var(--muted)' }}>
                      {formatTimeShort(item.holdExpiresAt)}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void loadDetail(item.taskId)}
                      >
                        详情与核对
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Selected task redacted trace & operator remediation controls */}
      {selectedTaskId && (
        <div
          className="card"
          style={{
            padding: 16,
            borderColor: 'var(--accent-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <ShieldAlert size={16} strokeWidth={1.7} color="var(--accent)" />
              <strong className="mono" style={{ fontSize: 13.5 }}>
                {selectedTaskId}
              </strong>
              {detail && (
                <span className="pill pill-xs">{detail.task.status}</span>
              )}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setSelectedTaskId(null);
                setDetail(null);
              }}
            >
              关闭详情
            </button>
          </div>

          {detailLoading || !detail ? (
            <div className="skeleton" style={{ height: 100 }} />
          ) : (
            <>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 14,
                  fontSize: 12.5,
                  color: 'var(--fg-2)',
                }}
                className="tabular"
              >
                <span>
                  请求号：<code className="mono">{detail.task.requestId}</code>
                </span>
                <span>渠道：{detail.task.channelName}</span>
                <span>策略：{detail.task.executionStrategy}</span>
                <span>尝试次数：{detail.task.attemptCount}</span>
                <span>轮询次数：{detail.task.pollCount}</span>
              </div>

              {/* Operator remediation controls for reconciling tasks */}
              {detail.task.status === 'reconciling' && (
                <div
                  style={{
                    padding: 12,
                    borderRadius: 'var(--radius-sm)',
                    border: '1px solid var(--warn-border)',
                    background: 'var(--surface)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={actionBusy}
                      onClick={() => void handleRetryCollect(detail.task.taskId)}
                    >
                      <DownloadCloud size={13} strokeWidth={1.7} />
                      补取成图
                    </button>
                    {detail.attempts.some((a) => a.upstreamTaskId) && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={actionBusy}
                        onClick={() => void handleRepoll(detail.task.taskId)}
                      >
                        <RotateCcw size={13} strokeWidth={1.7} />
                        重查上游状态
                      </button>
                    )}
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                    <input
                      className="input"
                      style={{ flex: '1 1 220px', height: 34 }}
                      value={releaseReason}
                      onChange={(e) => setReleaseReason(e.target.value)}
                      placeholder="填写核实未交付的原因后执行人工解冻…"
                    />
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={actionBusy}
                      onClick={() => void handleReleaseHold(detail.task.taskId)}
                    >
                      <Unlock size={13} strokeWidth={1.7} />
                      确认解冻关闭
                    </button>
                  </div>
                </div>
              )}

              {/* Late upstream bill / variance logging */}
              <div
                style={{
                  padding: 12,
                  borderRadius: 'var(--radius-sm)',
                  border: '1px solid var(--border-soft)',
                  background: 'var(--surface)',
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 8,
                  alignItems: 'center',
                }}
              >
                <Receipt size={14} strokeWidth={1.7} color="var(--muted)" />
                <span style={{ fontSize: 12.5 }}>登记上游晚到实扣（元）</span>
                <input
                  type="number"
                  step="0.001"
                  min="0"
                  className="input tabular"
                  style={{ width: 110, height: 34 }}
                  value={lateBillYuan}
                  onChange={(e) => setLateBillYuan(e.target.value)}
                  placeholder="0.35"
                />
                <input
                  className="input"
                  style={{ flex: '1 1 180px', height: 34 }}
                  value={lateBillReason}
                  onChange={(e) => setLateBillReason(e.target.value)}
                  placeholder="备注/差异原因"
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={actionBusy || !lateBillYuan.trim()}
                  onClick={() => void handleReconcileBill(detail.task.taskId)}
                >
                  记录核账差额
                </button>
              </div>

              {/* Attempts & Events */}
              {detail.attempts.length > 0 && (
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>
                    上游尝试追踪（脱敏凭证前缀）
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {detail.attempts.map((a) => (
                      <div
                        key={a.id}
                        style={{
                          fontSize: 12,
                          padding: '8px 10px',
                          borderRadius: 8,
                          border: '1px solid var(--border-soft)',
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: 12,
                        }}
                        className="mono"
                      >
                        <span>#{a.attemptNo}</span>
                        <span>{a.adapterId}</span>
                        <span>state={a.state}</span>
                        <span>cred={a.credentialRefPrefix || 'none'}</span>
                        {a.upstreamTaskId && <span>upTask={a.upstreamTaskId}</span>}
                        {a.errorSummary && (
                          <span style={{ color: 'var(--danger-text)' }}>
                            {a.errorSummary}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {detail.events.length > 0 && (
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>
                    状态流转与审计事件
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {detail.events.map((ev) => (
                      <div
                        key={ev.id}
                        style={{
                          fontSize: 12,
                          color: 'var(--fg-2)',
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: 10,
                        }}
                        className="tabular"
                      >
                        <span style={{ color: 'var(--meta)' }}>
                          {formatTimeShort(ev.createdAt)}
                        </span>
                        <span className="pill pill-xs">{ev.eventType}</span>
                        {ev.fromStatus && ev.toStatus && (
                          <span className="mono">
                            {ev.fromStatus} → {ev.toStatus}
                          </span>
                        )}
                        <span>{ev.reason}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
