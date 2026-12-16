import { useSingleMerchant } from '../single-merchant';
import {
  AlertTriangle,
  CheckCircle2,
  Radar,
  RefreshCw,
  Scale,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  formatTimeShort,
  type ChannelView,
  type ComplaintReasonCode,
  type ComplaintStatus,
  type ComplaintView,
  type CreditsSettings,
  type FeatureFlagsSettings,
  type MarketReputationItem,
  type ProbeVerdict,
  type VerificationProbeView,
  type VerificationProbesResponse,
} from '../api';
import { SegmentedControl } from '../components/UiPrimitives';
import { MediaOpsPanel } from '../components/verification/MediaOpsPanel';
import { ModelDetectorPanel } from '../components/verification/ModelDetectorPanel';
import { useI18n } from '../i18n';
import { formatCreditsParts } from '../utils/format';

export interface VerificationPageProps {
  channels: ChannelView[];
  credits: CreditsSettings;
  featureFlags?: FeatureFlagsSettings;
  initialDetectorChannelId?: string | null;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
  onChannelsChanged?: () => void;
}

type VerifSubTab = 'detector' | 'probes' | 'media' | 'complaints' | 'reputation';

const REASON_LABELS: Record<ComplaintReasonCode, string> = {
  suspected_fake_model: '疑似偷换/降智模型',
  garbled_or_truncated: '乱码或异常截断',
  tool_call_broken: '工具调用格式损坏',
  billing_dispute: '计费字数异常',
};

const COMPLAINT_STATUS_META: Record<
  ComplaintStatus,
  { label: string; cls: string }
> = {
  open: { label: '待仲裁', cls: 'pill-warn' },
  rejected: { label: '已驳回', cls: 'pill-neutral' },
  upheld_refund_1x: { label: '已退原款', cls: 'pill-accent' },
  upheld_fraud_4x: { label: '实锤退一赔三', cls: 'pill-danger' },
};

const VERDICT_META: Record<ProbeVerdict, { label: string; cls: string }> = {
  pass: { label: '通过', cls: 'pill-success' },
  borderline: { label: '边界观察', cls: 'pill-warn' },
  fail: { label: '未通过', cls: 'pill-danger' },
  network_error: { label: '网络异常', cls: 'pill-neutral' },
};

const SOURCE_LABELS: Record<string, string> = {
  official_payg: '官方按量',
  self_hosted: '自部署',
  subscription_relay: '订阅转发',
};

export function VerificationPage(props: VerificationPageProps) {
  const single = useSingleMerchant();
  const { isEn, t } = useI18n();
  const [subTab, setSubTab] = useState<VerifSubTab>('detector');
  const [loading, setLoading] = useState(true);
  const [probesData, setProbesData] =
    useState<VerificationProbesResponse | null>(null);
  const [complaints, setComplaints] = useState<ComplaintView[]>([]);
  const [reputationItems, setReputationItems] = useState<
    MarketReputationItem[]
  >([]);

  const [verdictFilter, setVerdictFilter] = useState<string>('');
  const [expandedProbeId, setExpandedProbeId] = useState<string | null>(null);
  const [probeChannelId, setProbeChannelId] = useState<string>('');
  const [probeSuite, setProbeSuite] = useState<'P1' | 'P3' | 'P5' | 'P6'>('P1');
  const [probingNow, setProbingNow] = useState(false);

  const [complaintFilter, setComplaintFilter] = useState<string>('open');
  const [selectedComplaintId, setSelectedComplaintId] = useState<string | null>(
    null,
  );
  const [resolutionNote, setResolutionNote] = useState('');
  const [resolving, setResolving] = useState(false);

  const enabledChannels = useMemo(
    () => props.channels.filter((ch) => ch.enabled),
    [props.channels],
  );

  useEffect(() => {
    if (props.initialDetectorChannelId) {
      setSubTab('detector');
    }
  }, [props.initialDetectorChannelId]);

  useEffect(() => {
    if (!probeChannelId && enabledChannels.length > 0) {
      setProbeChannelId(enabledChannels[0]!.id);
    }
  }, [enabledChannels, probeChannelId]);

  const loadAll = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [pRes, cRes, mRes] = await Promise.all([
          api.listVerificationProbes({
            verdict: (verdictFilter || undefined) as ProbeVerdict | undefined,
            limit: 60,
          }),
          single ? { items: [] as ComplaintView[] } : api.listComplaints({
            status: (complaintFilter || undefined) as
              | ComplaintStatus
              | undefined,
            limit: 60,
          }),
          !single && props.featureFlags?.publicMarket
            ? api.getMarketReputation()
            : Promise.resolve({ items: [], generatedAt: 0 }),
        ]);
        setProbesData(pRes);
        setComplaints(cRes.items);
        setReputationItems(mRes.items);
        if (
          cRes.items.length > 0 &&
          (!selectedComplaintId ||
            !cRes.items.some((item) => item.id === selectedComplaintId))
        ) {
          setSelectedComplaintId(cRes.items[0]!.id);
        } else if (cRes.items.length === 0) {
          setSelectedComplaintId(null);
        }
      } catch (err) {
        if (!silent) {
          props.onToast(
            err instanceof Error ? err.message : '加载验货与信誉数据失败',
            'error',
          );
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [
      single,
      complaintFilter,
      props.featureFlags?.publicMarket,
      props.onToast,
      selectedComplaintId,
      verdictFilter,
    ],
  );

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  const handleManualProbe = async () => {
    if (!probeChannelId) {
      props.onToast('请先选择目标渠道', 'error');
      return;
    }
    setProbingNow(true);
    try {
      const res = await api.probeChannelNow(probeChannelId, {
        suite: probeSuite,
        stream: true,
      });
      if (res.skipped) {
        props.onToast(res.skipReason || '抽检跳过', 'info');
      } else if (res.probe) {
        const meta = VERDICT_META[res.probe.verdict];
        props.onToast(
          `暗访完成：${meta.label}（${res.probe.score} 分）`,
          res.probe.verdict === 'pass' ? 'success' : 'error',
        );
        setExpandedProbeId(res.probe.id);
      }
      props.onChannelsChanged?.();
      await loadAll(true);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '抽检失败', 'error');
    } finally {
      setProbingNow(false);
    }
  };

  const handleResolve = async (
    decision: 'rejected' | 'upheld_refund_1x' | 'upheld_fraud_4x',
  ) => {
    if (!selectedComplaintId) return;
    setResolving(true);
    try {
      const res = await api.resolveComplaint(selectedComplaintId, {
        decision,
        resolutionNote: resolutionNote.trim(),
      });
      const totalBack = res.refundCny + res.compensationCny;
      const msg =
        decision === 'rejected'
          ? '已驳回该投诉，结算款已恢复'
          : decision === 'upheld_fraud_4x'
            ? `实锤作假：已退赔用户 ${formatCreditsParts(totalBack, props.credits).primary}`
            : `已退回原款 ${formatCreditsParts(res.refundCny, props.credits).primary}`;
      props.onToast(msg, 'success');
      setResolutionNote('');
      props.onChannelsChanged?.();
      await loadAll(true);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '仲裁失败', 'error');
    } finally {
      setResolving(false);
    }
  };

  const summary = probesData?.summary;
  const selectedComplaint =
    complaints.find((c) => c.id === selectedComplaintId) ?? null;

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('admin.verification.title')}</h1>
          <p className="page-subtitle">{t('admin.verification.subtitle')}</p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void loadAll(false)}
            disabled={loading}
          >
            <RefreshCw
              size={14}
              strokeWidth={1.7}
              className={loading ? 'icon-spin' : ''}
            />
            {t('common.refresh')}
          </button>
        </div>
      </div>

      {/* Top 3 clean metric cards */}
      <div className="stats-grid stats-grid-3">
        <div className="card">
          <div className="stat-label">
            {isEn ? '7d Probe Pass Rate' : '7 日抽检通过率'}
          </div>
          <div className="stat-value tabular">
            {summary?.passRate7d !== null && summary?.passRate7d !== undefined
              ? `${summary.passRate7d}%`
              : '—'}
          </div>
          <div className="stat-meta tabular">
            {isEn ? 'Daily probe budget' : '今日抽检预算'} ¥
            {(summary?.todayBudgetSpentCny ?? 0).toFixed(3)} / ¥
            {(summary?.dailyBudgetLimitCny ?? 10).toFixed(0)}
          </div>
        </div>

        <div className="card">
          <div className="stat-label">
            {isEn ? '7d BPE Clamped Requests' : '7 日拦截虚报请求'}
          </div>
          <div className="stat-value tabular">
            {summary?.clampedRequests7d ?? 0}
          </div>
          <div className="stat-meta tabular">
            {isEn ? 'Verified' : '已验真渠道'}{' '}
            {summary?.channelStatusCounts?.verified ?? 0} ·{' '}
            {isEn ? 'Suspect' : '观察'}{' '}
            {summary?.channelStatusCounts?.suspect ?? 0} ·{' '}
            {isEn ? 'Failed' : '失败'}{' '}
            {summary?.channelStatusCounts?.failed ?? 0}
          </div>
        </div>

        {!single && <div className="card">
          <div className="stat-label">
            {isEn ? 'Open Disputes' : '待仲裁客诉'}
          </div>
          <div
            className="stat-value tabular"
            style={{
              color:
                (summary?.openComplaints ?? 0) > 0
                  ? 'var(--warn)'
                  : 'var(--fg)',
            }}
          >
            {summary?.openComplaints ?? 0}
          </div>
          <div className="stat-meta tabular">
            {isEn
              ? `7d Probes: ${summary?.probeTotal7d ?? 0} (${summary?.probeFailed7d ?? 0} failed)`
              : `近 7 日抽检 ${summary?.probeTotal7d ?? 0} 次（未通过 ${summary?.probeFailed7d ?? 0}）`}
          </div>
        </div>}
      </div>

      <div
        className="flex-inline-wrap"
        style={{ justifyContent: 'space-between', marginBottom: 16, gap: 12 }}
      >
        <SegmentedControl<VerifSubTab>
          value={subTab}
          onChange={setSubTab}
          options={[
            { value: 'detector', label: t('admin.verification.tabDetector') },
            { value: 'probes', label: t('admin.verification.tabMystery') },
            { value: 'media', label: isEn ? 'Media Ops' : '媒体对账' },
            ...(single ? [] : [{
              value: 'complaints' as const,
              label:
                (summary?.openComplaints ?? 0) > 0
                  ? `${t('admin.verification.tabComplaints')} (${summary?.openComplaints})`
                  : t('admin.verification.tabComplaints'),
            }]),
            ...(!single && props.featureFlags?.publicMarket
              ? [
                  {
                    value: 'reputation' as const,
                    label: t('admin.verification.tabReputation'),
                  },
                ]
              : []),
          ]}
        />

        {subTab === 'probes' && (
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <select
              className="select select-compact"
              style={{ minWidth: 148, maxWidth: 220 }}
              value={probeChannelId}
              onChange={(e) => setProbeChannelId(e.target.value)}
              aria-label="选择暗访渠道"
            >
              {props.channels.length === 0 && (
                <option value="">暂无渠道</option>
              )}
              {props.channels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.name}
                  {ch.enabled ? '' : '（已停用）'}
                </option>
              ))}
            </select>
            <select
              className="select select-compact"
              style={{ minWidth: 112 }}
              value={probeSuite}
              onChange={(e) =>
                setProbeSuite(e.target.value as 'P1' | 'P3' | 'P5' | 'P6')
              }
              aria-label="选择探针套件"
            >
              <option value="P1">P1 能力题</option>
              <option value="P3">P3 思考链</option>
              <option value="P5">P5 长上下文</option>
              <option value="P6">P6 工具调用</option>
            </select>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ height: 34 }}
              onClick={() => void handleManualProbe()}
              disabled={probingNow || !probeChannelId}
            >
              {probingNow ? (
                <span className="spinner" />
              ) : (
                <Radar size={14} strokeWidth={1.8} />
              )}
              立即暗访
            </button>
          </div>
        )}
      </div>

      {/* TAB 0: Model Fingerprint Anti-Adulteration Detector */}
      {subTab === 'media' && <MediaOpsPanel onToast={props.onToast} />}

      {subTab === 'detector' && (
        <ModelDetectorPanel
          channels={props.channels}
          initialChannelId={props.initialDetectorChannelId}
          onToast={props.onToast}
        />
      )}

      {/* TAB 1: Mystery-Shopper Probes */}
      {subTab === 'probes' && (
        <>
          <div className="card">
            <div className="section-header">
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <Radar size={16} strokeWidth={1.7} color="var(--muted)" />
                <h2 className="section-title">神秘顾客抽检记录</h2>
              </div>
              <select
                className="select select-compact"
                value={verdictFilter}
                onChange={(e) => setVerdictFilter(e.target.value)}
                aria-label="按结论筛选"
              >
                <option value="">全部结论</option>
                <option value="pass">通过</option>
                <option value="borderline">边界观察</option>
                <option value="fail">未通过</option>
                <option value="network_error">网络异常</option>
              </select>
            </div>

            {!probesData || probesData.items.length === 0 ? (
              <div className="empty-state">
                <ShieldCheck size={28} strokeWidth={1.5} color="var(--meta)" />
                <p>暂无神秘顾客抽检记录，可点击右上角「立即暗访」发起首次验真。</p>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>渠道 / 模型</th>
                      <th>套件</th>
                      <th>得分与结论</th>
                      <th>延迟 / 吐字</th>
                      <th>平台补贴</th>
                    </tr>
                  </thead>
                  <tbody>
                    {probesData.items.map((p: VerificationProbeView) => {
                      const vm = VERDICT_META[p.verdict];
                      const expanded = expandedProbeId === p.id;
                      return (
                        <tr
                          key={p.id}
                          onClick={() =>
                            setExpandedProbeId(expanded ? null : p.id)
                          }
                          style={{ cursor: 'pointer' }}
                        >
                          <td className="tabular mono" style={{ fontSize: 12 }}>
                            {formatTimeShort(p.createdAt)}
                          </td>
                          <td>
                            <div style={{ fontWeight: 500 }}>
                              {p.channelName || p.channelId}
                            </div>
                            <div className="meta-text mono">{p.targetModel}</div>
                            {expanded && (
                              <div
                                style={{
                                  marginTop: 8,
                                  padding: 10,
                                  borderRadius: 8,
                                  background: 'var(--surface-subtle)',
                                  border: '1px solid var(--border-soft)',
                                  fontSize: 12,
                                }}
                              >
                                {p.evidence.promptSummary && (
                                  <div>
                                    <strong>考题：</strong>
                                    {p.evidence.promptSummary}
                                  </div>
                                )}
                                {p.evidence.expectedSummary && (
                                  <div>
                                    <strong>预期：</strong>
                                    <span className="mono">
                                      {p.evidence.expectedSummary}
                                    </span>
                                  </div>
                                )}
                                {p.evidence.outputPreview && (
                                  <div style={{ marginTop: 4 }}>
                                    <strong>实得片段：</strong>
                                    <span className="mono">
                                      {p.evidence.outputPreview}
                                    </span>
                                  </div>
                                )}
                                {p.evidence.error && (
                                  <div style={{ color: 'var(--danger)' }}>
                                    错误：{p.evidence.error}
                                  </div>
                                )}
                                {p.evidence.notes &&
                                  p.evidence.notes.length > 0 && (
                                    <div
                                      className="meta-text"
                                      style={{ marginTop: 4 }}
                                    >
                                      {p.evidence.notes.join(' · ')}
                                    </div>
                                  )}
                              </div>
                            )}
                          </td>
                          <td>
                            <span className="pill pill-neutral pill-xs mono">
                              {p.suiteMask}
                            </span>
                          </td>
                          <td className="tabular">
                            <span className={`pill ${vm.cls} pill-xs`}>
                              {vm.label} · {p.score}
                            </span>
                          </td>
                          <td className="tabular mono" style={{ fontSize: 12 }}>
                            {p.ttftMs !== null ? `${p.ttftMs}ms` : '—'}
                            {p.tpotMs !== null && p.tpotMs > 0
                              ? ` · ${(1000 / p.tpotMs).toFixed(0)} tok/s`
                              : ''}
                          </td>
                          <td className="tabular">
                            {p.probeCostCny > 0
                              ? formatCreditsParts(
                                  p.probeCostCny,
                                  props.credits,
                                ).primary
                              : '0（未结算）'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {probesData && probesData.recentEvents.length > 0 && (
            <div className="card" style={{ marginTop: 16 }}>
              <div className="section-header">
                <div className="flex-inline-wrap" style={{ gap: 8 }}>
                  <AlertTriangle
                    size={16}
                    strokeWidth={1.7}
                    color="var(--warn)"
                  />
                  <h2 className="section-title">近期违约与扣分记录</h2>
                </div>
              </div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>商家 / 渠道</th>
                      <th>扣分</th>
                      <th>说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {probesData.recentEvents.map((ev) => (
                      <tr key={ev.id}>
                        <td className="tabular mono" style={{ fontSize: 12 }}>
                          {formatTimeShort(ev.createdAt)}
                        </td>
                        <td>
                          {ev.merchantName || ev.merchantId}
                          {ev.channelName ? ` / ${ev.channelName}` : ''}
                        </td>
                        <td
                          className="tabular"
                          style={{ color: 'var(--danger)', fontWeight: 600 }}
                        >
                          -{ev.penaltyPoints}
                        </td>
                        <td style={{ fontSize: 13 }}>{ev.summary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* TAB 2: Complaints Arbitration Desk */}
      {subTab === 'complaints' && (
        <div className="card">
          <div className="section-header">
            <div className="flex-inline-wrap" style={{ gap: 8 }}>
              <Scale size={16} strokeWidth={1.7} color="var(--muted)" />
              <h2 className="section-title">客诉仲裁台</h2>
            </div>
            <SegmentedControl<string>
              value={complaintFilter}
              onChange={setComplaintFilter}
              options={[
                { value: 'open', label: '待仲裁' },
                { value: '', label: '全部工单' },
                { value: 'upheld_fraud_4x', label: '实锤作假' },
                { value: 'rejected', label: '已驳回' },
              ]}
            />
          </div>

          {complaints.length === 0 ? (
            <div className="empty-state">
              <CheckCircle2 size={28} strokeWidth={1.5} color="var(--meta)" />
              <p>当前筛选下暂无客诉工单。</p>
            </div>
          ) : (
            <div className="verif-split">
              {/* Left List */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {complaints.map((cmp) => {
                  const st = COMPLAINT_STATUS_META[cmp.status];
                  const active = cmp.id === selectedComplaintId;
                  return (
                    <button
                      key={cmp.id}
                      type="button"
                      onClick={() => setSelectedComplaintId(cmp.id)}
                      style={{
                        textAlign: 'left',
                        padding: 12,
                        borderRadius: 12,
                        border: active
                          ? '1.5px solid var(--accent)'
                          : '1px solid var(--border-soft)',
                        background: active
                          ? 'var(--accent-soft)'
                          : 'var(--bg)',
                        cursor: 'pointer',
                      }}
                    >
                      <div
                        className="flex-inline-wrap"
                        style={{ justifyContent: 'space-between', gap: 6 }}
                      >
                        <span style={{ fontWeight: 600, fontSize: 13 }}>
                          {REASON_LABELS[cmp.reasonCode]}
                        </span>
                        <span className={`pill ${st.cls} pill-xs`}>
                          {st.label}
                        </span>
                      </div>
                      <div
                        className="meta-text tabular"
                        style={{ marginTop: 4 }}
                      >
                        {cmp.channelName || cmp.channelId} ·{' '}
                        {
                          formatCreditsParts(
                            cmp.requestSnapshot.costCny,
                            props.credits,
                          ).primary
                        }{' '}
                        · {formatTimeShort(cmp.createdAt)}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Right Detail & Decision */}
              {selectedComplaint && (
                <div
                  style={{
                    padding: 16,
                    borderRadius: 14,
                    border: '1px solid var(--border-soft)',
                    background: 'var(--surface-subtle)',
                  }}
                >
                  <div
                    className="flex-inline-wrap"
                    style={{ justifyContent: 'space-between', marginBottom: 12 }}
                  >
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 15 }}>
                        {REASON_LABELS[selectedComplaint.reasonCode]}
                      </div>
                      <div className="meta-text mono">
                        工单 {selectedComplaint.id} · 请求{' '}
                        {selectedComplaint.requestId}
                      </div>
                    </div>
                    <span
                      className={`pill ${COMPLAINT_STATUS_META[selectedComplaint.status].cls}`}
                    >
                      {COMPLAINT_STATUS_META[selectedComplaint.status].label}
                    </span>
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                      gap: 10,
                      marginBottom: 14,
                      fontSize: 13,
                    }}
                    className="tabular"
                  >
                    <div>
                      <span className="meta-text">举报用户：</span>
                      {selectedComplaint.complainantUsername ||
                        selectedComplaint.complainantUserId}
                    </div>
                    <div>
                      <span className="meta-text">涉事渠道：</span>
                      {selectedComplaint.channelName ||
                        selectedComplaint.channelId}
                      {selectedComplaint.merchantName
                        ? `（${selectedComplaint.merchantName}）`
                        : ''}
                    </div>
                    <div>
                      <span className="meta-text">扣费金额：</span>
                      <strong>
                        {
                          formatCreditsParts(
                            selectedComplaint.requestSnapshot.costCny,
                            props.credits,
                          ).primary
                        }
                      </strong>
                    </div>
                    <div>
                      <span className="meta-text">24h 独立举报人数：</span>
                      {selectedComplaint.channel24hReporterCount ?? 1} 人
                    </div>
                    <div>
                      <span className="meta-text">结算 Token：</span>
                      <span className="mono">
                        {selectedComplaint.requestSnapshot.inputTokens} /{' '}
                        {selectedComplaint.requestSnapshot.outputTokens}
                      </span>
                    </div>
                    <div>
                      <span className="meta-text">平台 BPE 实测：</span>
                      <span className="mono">
                        {selectedComplaint.requestSnapshot.platformInputTokens}{' '}
                        /{' '}
                        {selectedComplaint.requestSnapshot.platformOutputTokens}
                      </span>
                    </div>
                  </div>

                  {selectedComplaint.userEvidence && (
                    <div
                      style={{
                        padding: 10,
                        borderRadius: 10,
                        background: 'var(--bg)',
                        border: '1px solid var(--border-soft)',
                        marginBottom: 12,
                        fontSize: 13,
                        whiteSpace: 'pre-wrap',
                      }}
                    >
                      <div className="meta-text" style={{ marginBottom: 4 }}>
                        用户自愿提交片段
                      </div>
                      {selectedComplaint.userEvidence}
                    </div>
                  )}

                  {selectedComplaint.followupProbe && (
                    <div
                      style={{
                        padding: 10,
                        borderRadius: 10,
                        background: 'var(--bg)',
                        border: '1px solid var(--border-soft)',
                        marginBottom: 12,
                        fontSize: 13,
                      }}
                    >
                      <div
                        className="flex-inline-wrap"
                        style={{ justifyContent: 'space-between' }}
                      >
                        <span className="meta-text">自动追检报告</span>
                        <span
                          className={`pill ${VERDICT_META[selectedComplaint.followupProbe.verdict].cls} pill-xs`}
                        >
                          {
                            VERDICT_META[
                              selectedComplaint.followupProbe.verdict
                            ].label
                          }{' '}
                          · {selectedComplaint.followupProbe.score} 分
                        </span>
                      </div>
                      {selectedComplaint.followupProbe.evidence.notes && (
                        <div style={{ marginTop: 4, fontSize: 12 }}>
                          {selectedComplaint.followupProbe.evidence.notes.join(
                            ' · ',
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {selectedComplaint.status === 'open' ? (
                    <div style={{ marginTop: 12 }}>
                      <input
                        className="input"
                        placeholder="仲裁备注（可选，展示给用户）"
                        value={resolutionNote}
                        onChange={(e) => setResolutionNote(e.target.value)}
                        style={{ marginBottom: 10 }}
                      />
                      <div className="flex-inline-wrap" style={{ gap: 8 }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={resolving}
                          onClick={() => void handleResolve('rejected')}
                        >
                          <XCircle size={14} strokeWidth={1.8} />
                          驳回
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={resolving}
                          onClick={() => void handleResolve('upheld_refund_1x')}
                        >
                          <CheckCircle2 size={14} strokeWidth={1.8} />
                          质量问题 · 仅退款
                        </button>
                        {props.featureFlags?.fraudArbitration3x && (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={resolving}
                            onClick={() => void handleResolve('upheld_fraud_4x')}
                          >
                            <AlertTriangle size={14} strokeWidth={1.8} />
                            实锤作假 · 退一赔三
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div
                      className="meta-text tabular"
                      style={{ marginTop: 8, fontSize: 13 }}
                    >
                      退回：
                      {
                        formatCreditsParts(
                          selectedComplaint.refundCny,
                          props.credits,
                        ).primary
                      }{' '}
                      · 押金赔付：
                      {
                        formatCreditsParts(
                          selectedComplaint.compensationCny,
                          props.credits,
                        ).primary
                      }
                      {selectedComplaint.resolutionNote
                        ? ` · 备注：${selectedComplaint.resolutionNote}`
                        : ''}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: Public Market Reputation Board */}
      {subTab === 'reputation' && (
        <div className="card">
          <div className="section-header">
            <div className="flex-inline-wrap" style={{ gap: 8 }}>
              <ShieldCheck size={16} strokeWidth={1.7} color="var(--muted)" />
              <h2 className="section-title">市场活跃供给信誉公示</h2>
            </div>
          </div>

          {reputationItems.length === 0 ? (
            <div className="empty-state">
              <ShieldCheck size={28} strokeWidth={1.5} color="var(--meta)" />
              <p>暂无公开供给商家。</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>供给方</th>
                    <th>信誉分 / 路由权重</th>
                    <th>来源类型</th>
                    <th>7 日抽检通过率</th>
                    <th>7 日平均首字</th>
                    <th>押金保障</th>
                  </tr>
                </thead>
                <tbody>
                  {reputationItems.map((item) => {
                    const repCls =
                      item.reputationScore >= 80
                        ? 'pill-success'
                        : item.reputationScore >= 60
                          ? 'pill-warn'
                          : 'pill-danger';
                    return (
                      <tr key={item.merchantId}>
                        <td style={{ fontWeight: 600 }}>{item.merchantName}</td>
                        <td className="tabular">
                          <span className={`pill ${repCls} pill-xs`}>
                            {item.reputationScore.toFixed(1)} 分 · ×
                            {item.routeFactor.toFixed(2)}
                          </span>
                        </td>
                        <td>
                          <div className="flex-inline-wrap" style={{ gap: 4 }}>
                            {item.sourceTypes.map((st) => (
                              <span
                                key={st}
                                className="pill pill-neutral pill-xs"
                              >
                                {SOURCE_LABELS[st] || st}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="tabular">
                          {item.probePassRate7d !== null
                            ? `${item.probePassRate7d}% (${item.probeCount7d})`
                            : '待首检'}
                        </td>
                        <td className="tabular mono" style={{ fontSize: 12 }}>
                          {item.avgTtftMs7d !== null
                            ? `${item.avgTtftMs7d} ms`
                            : '—'}
                        </td>
                        <td>
                          {item.depositProtected ? (
                            <span className="pill pill-success pill-xs">已保障</span>
                          ) : (
                            <span className="pill pill-neutral pill-xs">
                              待质押
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
