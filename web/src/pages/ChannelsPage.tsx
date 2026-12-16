import {
  Activity,
  ChevronDown,
  ChevronRight,
  Copy,
  Edit3,
  Fingerprint,
  Gauge,
  KeyRound,
  Play,
  Plus,
  Radar,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  Users,
  Wallet,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  api,
  type ChannelPreset,
  type ChannelView,
  type ChannelVisibility,
  type FeatureFlagsSettings,
  type MerchantView,
} from '../api';
import { BatchChannelModal } from '../components/BatchChannelModal';
import { ChannelAccessModal } from '../components/ChannelAccessModal';
import { ChannelHealthBar } from '../components/ChannelHealthBar';
import { ChannelModal } from '../components/ChannelModal';
import { ChannelQuotaEstimateDrawer } from '../components/ChannelQuotaEstimateDrawer';
import { ChannelCalibrationPanel } from '../components/ChannelCalibrationPanel';
import { useChannelQuotaEstimates } from '../hooks/useChannelQuotaEstimates';
import {
  ChannelStatusPill,
  ConfirmDialog,
  ToggleSwitch,
} from '../components/UiPrimitives';
import { useI18n } from '../i18n';
import {
  PROTOCOL_LABEL,
  canProbeChannelQuota,
  formatBalancePair,
  formatBalanceSummary,
  formatChannelSourceBadge,
  formatCny,
  formatExpiryLabel,
  formatResetTime,
  formatTokens,
  formatUsd,
} from '../utils/format';

const VISIBILITY_LABEL: Record<ChannelVisibility, string> = {
  public: '公开',
  invite: '凭邀请',
  team: '团队',
  private: '私有',
};

export function ChannelsPage(props: {
  channels: ChannelView[];
  presets: ChannelPreset[];
  merchants?: MerchantView[];
  featureFlags?: FeatureFlagsSettings;
  loading: boolean;
  onReload: () => void;
  onOpenPlayground: () => void;
  onOpenDetector?: (channelId: string) => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { isEn, t } = useI18n();
  const [modalOpen, setModalOpen] = useState(false);
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  const [editing, setEditing] = useState<ChannelView | null>(null);
  const [deleting, setDeleting] = useState<ChannelView | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [unquarantiningIds, setUnquarantiningIds] = useState<
    Record<string, boolean>
  >({});
  const [forceUnquarantineTarget, setForceUnquarantineTarget] =
    useState<ChannelView | null>(null);
  const [modelScopeFilter, setModelScopeFilter] = useState<string>('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [refreshingUsageId, setRefreshingUsageId] = useState<string | null>(
    null,
  );
  const [refreshingAllUsage, setRefreshingAllUsage] = useState(false);
  const [expandedQuotaKeys, setExpandedQuotaKeys] = useState<
    Record<string, boolean>
  >({});
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; latencyMs: number; message: string }>
  >({});
  const [accessTarget, setAccessTarget] = useState<{
    channel: ChannelView;
    initialTab: 'team' | 'invite';
  } | null>(null);
  const {
    quotaSortMode,
    setQuotaSortMode,
    quotaEstimatesById,
    quotaOrderIds,
    quotaDrawerTarget,
    setQuotaDrawerTarget,
  } = useChannelQuotaEstimates(props.channels);

  const merchantNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of props.merchants ?? []) {
      map.set(m.id, m.name);
    }
    return map;
  }, [props.merchants]);

  const channelGroups = useMemo(() => {
    const set = new Set<string>();
    for (const ch of props.channels) {
      set.add((ch.channelGroup || 'default').trim() || 'default');
    }
    return Array.from(set).sort((a, b) => {
      if (a === 'default') return -1;
      if (b === 'default') return 1;
      return a.localeCompare(b);
    });
  }, [props.channels]);

  const showGroupFilter =
    channelGroups.length > 1 ||
    (channelGroups.length === 1 && channelGroups[0] !== 'default');

  const dedicatedModelTags = useMemo(() => {
    const set = new Set<string>();
    for (const ch of props.channels) {
      for (const p of ch.modelPatterns ?? []) {
        if (p.trim()) set.add(p.trim());
      }
    }
    return Array.from(set);
  }, [props.channels]);

  const activeGroupFilter =
    groupFilter === 'all' || channelGroups.includes(groupFilter)
      ? groupFilter
      : 'all';

  const activeModelScopeFilter =
    modelScopeFilter === 'all' ||
    modelScopeFilter === '__default__' ||
    dedicatedModelTags.includes(modelScopeFilter)
      ? modelScopeFilter
      : 'all';

  const filteredChannels = useMemo(() => {
    const base = props.channels.filter((ch) => {
      const chGroup = (ch.channelGroup || 'default').trim() || 'default';
      if (activeGroupFilter !== 'all' && chGroup !== activeGroupFilter) {
        return false;
      }
      if (activeModelScopeFilter === 'all') return true;
      if (activeModelScopeFilter === '__default__') {
        return !ch.modelPatterns || ch.modelPatterns.length === 0;
      }
      return (ch.modelPatterns ?? []).includes(activeModelScopeFilter);
    });
    if (quotaSortMode !== 'default' && quotaOrderIds.length > 0) {
      const rank = new Map(quotaOrderIds.map((id, i) => [id, i]));
      return [...base].sort(
        (a, b) => (rank.get(a.id) ?? 9999) - (rank.get(b.id) ?? 9999),
      );
    }
    return base;
  }, [
    props.channels,
    activeModelScopeFilter,
    activeGroupFilter,
    quotaSortMode,
    quotaOrderIds,
  ]);

  const grouped = new Map<number, ChannelView[]>();
  for (const ch of filteredChannels) {
    const list = grouped.get(ch.tier) ?? [];
    list.push(ch);
    grouped.set(ch.tier, list);
  }
  const sortedTiers = Array.from(grouped.keys()).sort((a, b) => a - b);

  const handleToggleEnabled = async (ch: ChannelView, enabled: boolean) => {
    try {
      await api.updateChannel(ch.id, { enabled });
      props.onToast(enabled ? `已启用 ${ch.name}` : `已停用 ${ch.name}`, 'info');
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '更新失败', 'error');
    }
  };

  const handleMysteryProbe = async (ch: ChannelView) => {
    setProbingId(ch.id);
    try {
      const res = await api.probeChannelNow(ch.id, { suite: 'P1', stream: true });
      if (res.skipped) {
        props.onToast(res.skipReason || '抽检跳过', 'info');
      } else if (res.probe) {
        const verdictLabel =
          res.probe.verdict === 'pass'
            ? '通过'
            : res.probe.verdict === 'borderline'
              ? '观察'
              : res.probe.verdict === 'fail'
                ? '未通过'
                : '网络异常';
        props.onToast(
          `${ch.name} 暗访${verdictLabel}（${res.probe.score} 分）`,
          res.probe.verdict === 'pass' ? 'success' : 'error',
        );
      }
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '暗访失败', 'error');
    } finally {
      setProbingId(null);
    }
  };

  const handleTest = async (ch: ChannelView) => {
    setTestingId(ch.id);
    try {
      const res = await api.testChannel(ch.id);
      setTestResults((prev) => ({
        ...prev,
        [ch.id]: {
          ok: res.ok,
          latencyMs: res.latencyMs,
          message: res.ok
            ? `${res.latencyMs}ms · ${res.preview || 'OK'}`
            : res.error || `HTTP ${res.statusCode}`,
        },
      }));
      props.onToast(
        res.ok
          ? `${ch.name} 测活通过 (${res.latencyMs}ms)`
          : `${ch.name} 测活失败`,
        res.ok ? 'success' : 'error',
      );
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '测活失败', 'error');
    } finally {
      setTestingId(null);
    }
  };

  const handleUnquarantine = async (ch: ChannelView, runTest: boolean) => {
    setUnquarantiningIds((prev) => ({ ...prev, [ch.id]: true }));
    try {
      const res = await api.unquarantineChannel(ch.id, { runTest });
      const latency = res.latencyMs ?? res.testResult?.latencyMs;
      const errDetail =
        res.error ||
        res.testResult?.error ||
        (res.statusCode ? `HTTP ${res.statusCode}` : '上游测活未通过');
      if (res.ok) {
        props.onToast(
          runTest
            ? `${ch.name} 测活通过，已解除隔离${latency ? ` (${latency}ms)` : ''}`
            : `已强制解除 ${ch.name} 隔离`,
          'success',
        );
        if (!runTest) {
          setForceUnquarantineTarget(null);
        }
        props.onReload();
      } else {
        props.onToast(`${ch.name} 恢复失败：${errDetail}`, 'error');
        props.onReload();
      }
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '解除隔离请求失败',
        'error',
      );
    } finally {
      setUnquarantiningIds((prev) => {
        const next = { ...prev };
        delete next[ch.id];
        return next;
      });
    }
  };

  const handleClearCooldown = async (ch: ChannelView) => {
    try {
      await api.clearCooldown(ch.id);
      props.onToast(
        ch.runtime?.quotaGuarded
          ? `已临时解除 ${ch.name} 水位/低余额保护 (15 分钟)`
          : `已解除 ${ch.name} 冷却`,
        'success',
      );
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '操作失败', 'error');
    }
  };

  const poolQuotaSummary = useMemo(() => {
    const USD_TO_CNY_FALLBACK = 7.2;
    let probeableCount = 0;
    let probedCount = 0;
    let unlimitedCount = 0;
    let lowOrEmptyCount = 0;
    let totalUsd = 0;
    let totalCnyOnly = 0;
    let hasUsd = false;
    let hasCny = false;
    let totalPoolKeys = 0;
    let depletedPoolKeys = 0;

    for (const ch of props.channels) {
      if (!ch.enabled || ch.isResale || ch.upstreamChannelId) continue;
      const kp = ch.runtime?.keyPool;
      if (kp && kp.totalKeys > 1) {
        totalPoolKeys += kp.totalKeys;
        depletedPoolKeys += kp.depletedKeys ?? 0;
      }
      if (!canProbeChannelQuota(ch)) continue;
      probeableCount += 1;
      const bal = ch.runtime?.quota?.balance;
      if (!bal) continue;
      probedCount += 1;
      if (bal.unlimited) {
        unlimitedCount += 1;
      }
      if (bal.remaining !== null && Number.isFinite(bal.remaining)) {
        const safeRem = Math.max(0, bal.remaining);
        if (bal.currency === 'CNY') {
          hasCny = true;
          totalCnyOnly += safeRem;
        } else {
          hasUsd = true;
          totalUsd += safeRem;
        }
        if (safeRem <= 0 || ch.runtime?.quotaGuarded) {
          lowOrEmptyCount += 1;
        }
      } else if (ch.runtime?.quotaGuarded) {
        lowOrEmptyCount += 1;
      }
    }

    const combinedUsd =
      totalUsd + (hasCny ? totalCnyOnly / USD_TO_CNY_FALLBACK : 0);
    const combinedCny =
      totalCnyOnly + (hasUsd ? totalUsd * USD_TO_CNY_FALLBACK : 0);

    return {
      probeableCount,
      probedCount,
      unlimitedCount,
      lowOrEmptyCount,
      hasUsd,
      hasCny,
      totalUsd,
      totalCnyOnly,
      combinedUsd,
      combinedCny,
      totalPoolKeys,
      depletedPoolKeys,
    };
  }, [props.channels]);

  const handleRefreshAllUsage = async () => {
    setRefreshingAllUsage(true);
    try {
      await api.refreshAllChannelsUsage();
      props.onToast('已刷新全部上游渠道剩余额度', 'success');
      props.onReload();
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '批量刷新额度失败',
        'error',
      );
    } finally {
      setRefreshingAllUsage(false);
    }
  };

  const handleRefreshUsage = async (ch: ChannelView) => {
    setRefreshingUsageId(ch.id);
    try {
      const res = await api.refreshChannelUsage(ch.id);
      if (res.ok && res.quota) {
        const parts: string[] = [];
        const balText = formatBalanceSummary(res.quota.balance);
        if (balText) parts.push(balText);
        if (res.quota.rolling) {
          parts.push(`5h ${res.quota.rolling.percent}%`);
        }
        props.onToast(
          `${ch.name} 已更新${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`,
          'success',
        );
      } else {
        props.onToast(res.error || '拉取余额/水位失败', 'error');
      }
      props.onReload();
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '拉取余额/水位失败',
        'error',
      );
    } finally {
      setRefreshingUsageId(null);
    }
  };

  const handleDuplicate = async (ch: ChannelView) => {
    try {
      await api.duplicateChannel(ch.id);
      props.onToast(`已复制 ${ch.name}`, 'success');
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '复制失败', 'error');
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleting) return;
    setDeletingBusy(true);
    try {
      await api.deleteChannel(deleting.id);
      props.onToast(`已删除 ${deleting.name}`, 'info');
      setDeleting(null);
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '删除失败', 'error');
    } finally {
      setDeletingBusy(false);
    }
  };

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('admin.channels.title')}</h1>
          <p className="page-subtitle">{t('admin.channels.subtitle')}</p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className={
              quotaSortMode === 'remaining_asc'
                ? 'btn btn-primary btn-sm'
                : 'btn btn-secondary btn-sm'
            }
            onClick={() =>
              setQuotaSortMode((m) =>
                m === 'remaining_asc' ? 'default' : 'remaining_asc',
              )
            }
            title="按预计剩余 Token 从少到多排序"
          >
            <Gauge size={13} strokeWidth={1.8} />
            {quotaSortMode === 'remaining_asc' ? '已按余量排序' : '按余量排序'}
          </button>
          <button
            type="button"
            className={
              quotaSortMode === 'soonest_exhaust'
                ? 'btn btn-primary btn-sm'
                : 'btn btn-secondary btn-sm'
            }
            onClick={() =>
              setQuotaSortMode((m) =>
                m === 'soonest_exhaust' ? 'default' : 'soonest_exhaust',
              )
            }
            title="按预计最早耗尽排序"
          >
            {quotaSortMode === 'soonest_exhaust' ? '已按临近耗尽' : '临近耗尽'}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={props.onOpenPlayground}
          >
            <Play size={13} strokeWidth={2} />
            {t('admin.overview.playgroundBtn')}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setBatchModalOpen(true)}
          >
            <Upload size={14} strokeWidth={1.8} />
            {t('admin.channels.batchImportBtn')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setEditing(null);
              setModalOpen(true);
            }}
          >
            <Plus size={15} strokeWidth={2} />
            {t('admin.channels.addChannelBtn')}
          </button>
        </div>
      </div>

      {poolQuotaSummary.probeableCount > 0 && (
        <div className="quota-pool-bar">
          <div className="quota-pool-main tabular">
            <span className="quota-pool-label flex-inline-wrap" style={{ gap: 6 }}>
              <Wallet size={14} strokeWidth={1.75} />
              {isEn ? 'Upstream Pool Balance' : '上游用量池剩余'}
            </span>
            <span className="quota-pool-value">
              {poolQuotaSummary.hasUsd
                ? formatUsd(poolQuotaSummary.combinedUsd)
                : poolQuotaSummary.hasCny
                  ? formatCny(poolQuotaSummary.totalCnyOnly)
                  : poolQuotaSummary.unlimitedCount > 0
                    ? '无限额'
                    : '待刷新'}
            </span>
            {poolQuotaSummary.hasUsd && (
              <span className="quota-pool-sub">
                ≈ {formatCny(poolQuotaSummary.combinedCny)}
              </span>
            )}
          </div>
          <div className="quota-pool-meta tabular">
            <span className="pill pill-neutral pill-xs">
              已探测 {poolQuotaSummary.probedCount}/
              {poolQuotaSummary.probeableCount} 渠道
            </span>
            {poolQuotaSummary.unlimitedCount > 0 && (
              <span className="pill pill-accent pill-xs">
                无限额 {poolQuotaSummary.unlimitedCount}
              </span>
            )}
            {poolQuotaSummary.lowOrEmptyCount > 0 && (
              <span className="pill pill-warn pill-xs">
                低额 / 耗尽 {poolQuotaSummary.lowOrEmptyCount}
              </span>
            )}
            {poolQuotaSummary.depletedPoolKeys > 0 && (
              <span className="pill pill-danger pill-xs">
                空 Key 已避让 {poolQuotaSummary.depletedPoolKeys}/
                {poolQuotaSummary.totalPoolKeys}
              </span>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={refreshingAllUsage}
              onClick={() => void handleRefreshAllUsage()}
            >
              {refreshingAllUsage ? (
                <span className="spinner" />
              ) : (
                <RefreshCw size={13} strokeWidth={1.75} />
              )}
              刷新全部额度
            </button>
          </div>
        </div>
      )}

      {(showGroupFilter || dedicatedModelTags.length > 0) && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            marginBottom: 16,
          }}
        >
          {showGroupFilter && (
            <div className="chip-row">
              <button
                type="button"
                className={`chip ${activeGroupFilter === 'all' ? 'selected' : ''}`}
                onClick={() => setGroupFilter('all')}
              >
                全部分组
              </button>
              {channelGroups.map((g) => (
                <button
                  key={g}
                  type="button"
                  className={`chip mono ${activeGroupFilter === g ? 'selected' : ''}`}
                  onClick={() => setGroupFilter(g)}
                >
                  {g}
                </button>
              ))}
            </div>
          )}

          {dedicatedModelTags.length > 0 && (
            <div className="chip-row">
              <button
                type="button"
                className={`chip ${activeModelScopeFilter === 'all' ? 'selected' : ''}`}
                onClick={() => setModelScopeFilter('all')}
              >
                全部模型
              </button>
              <button
                type="button"
                className={`chip ${activeModelScopeFilter === '__default__' ? 'selected' : ''}`}
                onClick={() => setModelScopeFilter('__default__')}
              >
                默认主池
              </button>
              {dedicatedModelTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className={`chip mono ${activeModelScopeFilter === tag ? 'selected' : ''}`}
                  onClick={() => setModelScopeFilter(tag)}
                >
                  {tag}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {props.loading && props.channels.length === 0 ? (
        <div className="skeleton" style={{ height: 180 }} />
      ) : props.channels.length === 0 ? (
        <div className="card empty-state">
          <Server size={32} strokeWidth={1.5} color="var(--meta)" />
          <span>
            还没有配置上游渠道，可接入官方按量、vLLM / Ollama 自部署或订阅转发
          </span>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setEditing(null);
              setModalOpen(true);
            }}
          >
            <Plus size={15} strokeWidth={2} />
            新增第一个渠道
          </button>
        </div>
      ) : (
        sortedTiers.map((tier) => (
          <div className="tier-group" key={tier}>
            <div className="tier-heading">
              Tier {tier} · {tier === 1 ? '优先消耗主池' : '兜底渠道'}
            </div>
            <div className="channel-list">
              {(grouped.get(tier) ?? []).map((ch) => {
                const rt = ch.runtime;
                const w5 = ch.window5h;
                const test = testResults[ch.id];
                const isQuarantined = ch.healthStatus === 'quarantined';
                const isUnquarantining = Boolean(unquarantiningIds[ch.id]);
                const sourceBadge = formatChannelSourceBadge(ch);
                const isSelfHosted = sourceBadge.sourceType === 'self_hosted';
                const isSubRelay =
                  sourceBadge.sourceType === 'subscription_relay';
                const sh = isSelfHosted ? rt?.selfHosted : null;
                const sp = isSubRelay ? rt?.subscriptionProtection : null;
                const effectiveConc =
                  sh?.effectiveMaxConcurrency ?? ch.maxConcurrency;
                const isAutoConc = isSelfHosted && ch.concurrencyMode === 'auto';

                const rawProviderLabel = (ch.providerLabel || '').trim();
                const showProviderLabel =
                  Boolean(rawProviderLabel) &&
                  rawProviderLabel.toLowerCase() !==
                    ch.name.trim().toLowerCase() &&
                  !sourceBadge.label
                    .toLowerCase()
                    .includes(rawProviderLabel.toLowerCase());

                const resetHint = formatResetTime(rt?.quota?.rolling?.resetsAt);
                const balancePair = formatBalancePair(rt?.quota?.balance);
                const balanceText = balancePair
                  ? balancePair.secondary &&
                    !rt?.quota?.balance?.unlimited &&
                    rt?.quota?.balance?.total !== null
                    ? `${balancePair.primary} / ${balancePair.secondary.replace(/^总额\s*/, '')}`
                    : balancePair.primary
                  : formatBalanceSummary(rt?.quota?.balance);
                const keyBalances = rt?.quota?.keyBalances ?? [];
                const hasKeyBreakdown = keyBalances.length > 1;
                const isKeyBreakdownOpen = Boolean(expandedQuotaKeys[ch.id]);
                const chGroup = (ch.channelGroup || 'default').trim() || 'default';
                const modelMapCount = Object.keys(ch.modelMap ?? {}).length;
                const isBalanceEmpty = Boolean(
                  rt?.quota?.balance &&
                    !rt.quota.balance.unlimited &&
                    rt.quota.balance.remaining !== null &&
                    rt.quota.balance.remaining <= 0,
                );
                const diagnosticNote = isQuarantined
                  ? ''
                  : rt?.inCooldown
                    ? `${rt.lastStatusCode ? `HTTP ${rt.lastStatusCode} · ` : ''}${rt.lastError || '触发冷却'}${rt.consecutiveFailures > 1 ? `（连续 ${rt.consecutiveFailures} 次）` : ''}`
                    : rt?.quotaGuarded
                      ? `${rt.quotaGuardReason}${resetHint ? ` · ${resetHint}` : ''}`
                      : sp?.guardedForNewSession && sp.guardReason
                        ? sp.guardReason
                        : rt?.quota?.error
                          ? `探针刷新异常: ${rt.quota.error}`
                          : rt?.probe?.autoRecoveredAt
                            ? `${rt.probe.lastProbeMessage}${rt.probe.lastProbeLatencyMs ? ` (${rt.probe.lastProbeLatencyMs}ms)` : ''}`
                            : '';

                return (
                  <div
                    key={ch.id}
                    className={`channel-card ${ch.enabled ? '' : 'disabled'} ${
                      isQuarantined ? 'quarantined' : ''
                    }`.trim()}
                  >
                    <div className="channel-main">
                      <div className="channel-top">
                        <span className="channel-name">{ch.name}</span>
                        {(ch.isResale || Boolean(ch.upstreamChannelId)) && (
                          <span className="pill pill-accent pill-xs tabular">
                            {ch.hopDepth ? `转售 · ${ch.hopDepth} 跳` : '转售'}
                          </span>
                        )}
                        <span
                          className={`pill pill-xs ${
                            isSelfHosted ? 'pill-accent' : 'pill-neutral'
                          }`}
                        >
                          {sourceBadge.label}
                        </span>
                        {showProviderLabel && (
                          <span className="pill pill-neutral pill-xs">
                            {rawProviderLabel}
                          </span>
                        )}
                        {sh?.modelLoaded === false && (
                          <span
                            className="pill pill-neutral pill-xs"
                            title="模型当前未加载至显存，首次请求将触发热加载"
                          >
                            冷待机
                          </span>
                        )}
                        {sp?.inQuietHours && (
                          <span
                            className="pill pill-neutral pill-xs"
                            title="当前处于夜间静默养号时段"
                          >
                            静默养号中
                          </span>
                        )}
                        {chGroup !== 'default' && (
                          <span
                            className="pill pill-neutral pill-xs mono"
                            title={`渠道分组：${chGroup}`}
                          >
                            {chGroup}
                          </span>
                        )}
                        {ch.ownerMerchantId &&
                          ch.ownerMerchantId !== 'mch_platform' && (
                            <span
                              className="pill pill-neutral pill-xs"
                              title={`所属商家：${merchantNameMap.get(ch.ownerMerchantId) ?? ch.ownerMerchantId}`}
                            >
                              {merchantNameMap.get(ch.ownerMerchantId) ??
                                ch.ownerMerchantId}
                            </span>
                          )}
                        {ch.visibility && ch.visibility !== 'public' && (
                          <span
                            className="pill pill-neutral pill-xs"
                            title="渠道可见范围"
                          >
                            {VISIBILITY_LABEL[ch.visibility] ?? ch.visibility}
                          </span>
                        )}
                        {ch.merchantMultiplier !== undefined &&
                          ch.merchantMultiplier !== null &&
                          ch.merchantMultiplier !== 1 && (
                            <span
                              className="pill pill-neutral pill-xs tabular"
                              title="商家倍率"
                            >
                              ×{ch.merchantMultiplier}
                            </span>
                          )}
                        {balanceText && (
                          <span
                            className={`pill pill-xs tabular ${
                              rt?.quotaGuarded || isBalanceEmpty
                                ? 'pill-warn'
                                : 'pill-accent'
                            }`}
                            title={
                              [
                                ch.lowBalanceGuardCny !== null &&
                                ch.lowBalanceGuardCny !== undefined
                                  ? `低余额避让阈值 ¥${ch.lowBalanceGuardCny}`
                                  : '上游实时余额',
                                rt?.quota?.balance?.planName
                                  ? `套餐: ${rt.quota.balance.planName}`
                                  : '',
                                rt?.quota?.balance?.expiresAt
                                  ? `有效期: ${formatExpiryLabel(rt.quota.balance.expiresAt)}`
                                  : '',
                              ]
                                .filter(Boolean)
                                .join(' · ')
                            }
                          >
                            {balanceText}
                          </span>
                        )}
                        {(rt?.keyPool?.depletedKeys ?? 0) > 0 && (
                          <span
                            className="pill pill-danger pill-xs tabular"
                            title="余额已耗尽或已过期的 Key 将被轮询池自动跳过"
                          >
                            耗尽 {rt?.keyPool?.depletedKeys}/{rt?.keyPool?.totalKeys}{' '}
                            Key
                          </span>
                        )}
                        {(() => {
                          const rep = ch.reputationScore ?? 80;
                          const factor =
                            rep < 60
                              ? 0
                              : Math.round(((Math.min(100, rep) / 80) ** 2) * 100) /
                                100;
                          const verifLabel =
                            ch.verificationStatus === 'verified'
                              ? '已验真'
                              : ch.verificationStatus === 'suspect'
                                ? '观察中'
                                : ch.verificationStatus === 'failed'
                                  ? '未通过'
                                  : '待验';
                          const repCls =
                            ch.verificationStatus === 'failed' || rep < 60
                              ? 'pill-danger'
                              : ch.verificationStatus === 'suspect' || rep < 80
                                ? 'pill-warn'
                                : 'pill-success';
                          return (
                            <span
                              className={`pill ${repCls} pill-xs tabular`}
                              title={`信誉分 ${rep.toFixed(1)} · 路由权重加成 ×${factor.toFixed(2)}`}
                            >
                              信誉 {Math.round(rep)} · {verifLabel}
                              {factor !== 1 && factor > 0
                                ? ` · ×${factor.toFixed(2)}`
                                : ''}
                            </span>
                          );
                        })()}
                        <ChannelStatusPill
                          enabled={ch.enabled}
                          healthStatus={ch.healthStatus}
                          quarantineReason={ch.quarantineReason}
                          runtime={rt}
                        />
                      </div>

                      <div className="channel-meta tabular">
                        <span className="mono">
                          {!ch.upstreamModel || ch.upstreamModel === '*'
                            ? '透传 *'
                            : ch.upstreamModel}
                        </span>
                        {modelMapCount > 0 && (
                          <span
                            className="mono"
                            style={{ color: 'var(--fg-2)' }}
                            title={Object.entries(ch.modelMap)
                              .map(([k, v]) => `${k} → ${v}`)
                              .join('\n')}
                          >
                            映射 {modelMapCount} 项
                          </span>
                        )}
                        {ch.modelPatterns && ch.modelPatterns.length > 0 && (
                          <span
                            className="mono"
                            style={{ color: 'var(--accent)', fontWeight: 500 }}
                            title="专属路由匹配模型"
                          >
                            路由: {ch.modelPatterns.join(', ')}
                          </span>
                        )}
                        <span>
                          {ch.protocols
                            .map((p) => PROTOCOL_LABEL[p] ?? p)
                            .join(' / ')}
                        </span>

                        {sh && sh.kvCacheUsageRatio !== null && (() => {
                          const kvPct = Math.round(
                            Math.max(0, Math.min(1, sh.kvCacheUsageRatio)) * 100,
                          );
                          const kvTone =
                            kvPct >= 92 ? 'danger' : kvPct >= 80 ? 'warn' : '';
                          return (
                            <span
                              className={`telemetry-meter ${kvTone}`.trim()}
                              title={
                                sh.engineCacheHitRate !== null
                                  ? `KV 显存占用 ${kvPct}% · 引擎前缀命中 ${Math.round(sh.engineCacheHitRate * 100)}%`
                                  : `KV 显存占用 ${kvPct}%`
                              }
                            >
                              <span>KV {kvPct}%</span>
                              <span className="micro-bar-track" aria-hidden="true">
                                <span
                                  className={`micro-bar-fill ${kvTone}`.trim()}
                                  style={{ width: `${kvPct}%` }}
                                />
                              </span>
                            </span>
                          );
                        })()}

                        {sh && sh.waitingReqs !== null && (
                          <span
                            style={
                              sh.waitingReqs > 0
                                ? { color: 'var(--warn)', fontWeight: 600 }
                                : undefined
                            }
                          >
                            排队 {sh.waitingReqs}
                          </span>
                        )}

                        <span
                          className="telemetry-inline"
                          title={
                            isAutoConc
                              ? `AIMD 自动并发调优（范围 ${ch.minConcurrency ?? 1}–${ch.maxConcurrency}）`
                              : undefined
                          }
                        >
                          并发 {rt?.activeConcurrency ?? 0}/{effectiveConc}
                          {isAutoConc && (
                            <span className="telemetry-auto-tag">auto</span>
                          )}
                        </span>

                        {sp && (
                          <span
                            style={
                              sp.activeSessions >= sp.maxActiveSessions
                                ? { color: 'var(--warn)', fontWeight: 600 }
                                : undefined
                            }
                          >
                            会话 {sp.activeSessions}/{sp.maxActiveSessions}
                          </span>
                        )}

                        {sp && sp.highestWindowPercent !== null && (() => {
                          const winPct = Math.round(
                            Math.max(0, sp.highestWindowPercent),
                          );
                          const winTone =
                            winPct >= 95
                              ? 'danger'
                              : winPct >= 80
                                ? 'warn'
                                : '';
                          return (
                            <span
                              className={`telemetry-meter ${winTone}`.trim()}
                              title={`5h ${sp.window5hRequests} 次 · 24h ${sp.windowDailyRequests} 次`}
                            >
                              <span>窗口 {winPct}%</span>
                              <span className="micro-bar-track" aria-hidden="true">
                                <span
                                  className={`micro-bar-fill ${winTone}`.trim()}
                                  style={{ width: `${Math.min(100, winPct)}%` }}
                                />
                              </span>
                            </span>
                          );
                        })()}

                        {isSelfHosted &&
                          ch.maxContextTokens !== null &&
                          ch.maxContextTokens !== undefined &&
                          ch.maxContextTokens > 0 && (
                            <span>{formatTokens(ch.maxContextTokens)} ctx</span>
                          )}

                        {ch.rpmLimit !== null && (
                          <span>
                            RPM {rt?.rpmCurrent ?? 0}/{ch.rpmLimit}
                          </span>
                        )}
                        <span>权重 {ch.weight}</span>
                        <span>
                          5h: {w5?.requests5h ?? 0} 次 /{' '}
                          {formatTokens(w5?.tokens5h ?? 0)}
                          {(w5?.errors5h ?? 0) > 0 ? ` · 错 ${w5?.errors5h}` : ''}
                        </span>
                        {rt?.quota &&
                          (rt.quota.rolling ||
                            rt.quota.weekly ||
                            rt.quota.monthly) &&
                          (() => {
                            const maxPct = Math.max(
                              rt.quota.rolling?.percent ?? 0,
                              rt.quota.weekly?.percent ?? 0,
                              rt.quota.monthly?.percent ?? 0,
                            );
                            const toneColor =
                              rt.quotaGuarded || maxPct >= 90
                                ? 'var(--danger)'
                                : maxPct >= 75
                                  ? 'var(--warn)'
                                  : 'var(--fg-2)';
                            const parts: string[] = [];
                            if (rt.quota.rolling)
                              parts.push(`5h ${rt.quota.rolling.percent}%`);
                            if (rt.quota.weekly)
                              parts.push(`周 ${rt.quota.weekly.percent}%`);
                            if (rt.quota.monthly)
                              parts.push(`月 ${rt.quota.monthly.percent}%`);
                            return (
                              <span
                                style={{ color: toneColor, fontWeight: 500 }}
                                title={
                                  [
                                    ch.quotaGuardPercent
                                      ? `阈值 ${ch.quotaGuardPercent}%`
                                      : '',
                                    resetHint,
                                  ]
                                    .filter(Boolean)
                                    .join(' · ') || '官方用量水位'
                                }
                              >
                                水位 {parts.join(' · ')}
                                {resetHint ? ` (${resetHint})` : ''}
                              </span>
                            );
                          })()}
                        {test && (
                          <span
                            style={{
                              color: test.ok
                                ? 'var(--success)'
                                : 'var(--danger)',
                            }}
                          >
                            {test.message}
                          </span>
                        )}
                      </div>

                      <ChannelHealthBar
                        window5h={w5}
                        keyPool={rt?.keyPool}
                        enabled={ch.enabled}
                        quarantined={isQuarantined}
                        cooling={rt?.inCooldown}
                        quotaGuarded={rt?.quotaGuarded}
                      />

                      {((balancePair && balancePair.remainingPercent !== null) ||
                        hasKeyBreakdown ||
                        Boolean(rt?.quota?.balance?.expiresAt)) && (
                        <div className="channel-quota-strip tabular">
                          <div className="channel-quota-strip-head">
                            {balancePair &&
                            balancePair.remainingPercent !== null ? (
                              <div className="channel-quota-bar-wrap">
                                <div
                                  className="quota-meter-track"
                                  aria-hidden="true"
                                >
                                  <div
                                    className={`quota-meter-fill ${
                                      balancePair.remainingPercent <= 15
                                        ? 'is-low'
                                        : balancePair.remainingPercent <= 35
                                          ? 'is-warn'
                                          : ''
                                    }`.trim()}
                                    style={{
                                      width: `${balancePair.remainingPercent}%`,
                                    }}
                                  />
                                </div>
                                <span>剩 {balancePair.remainingPercent}%</span>
                              </div>
                            ) : (
                              <span />
                            )}
                            <div
                              className="flex-inline-wrap"
                              style={{ gap: 10 }}
                            >
                              {rt?.quota?.balance?.expiresAt && (
                                <span>
                                  {formatExpiryLabel(
                                    rt.quota.balance.expiresAt,
                                  )}
                                </span>
                              )}
                              {hasKeyBreakdown && (
                                <button
                                  type="button"
                                  className="link-inline-btn"
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 3,
                                    fontSize: 12,
                                  }}
                                  onClick={() =>
                                    setExpandedQuotaKeys((prev) => ({
                                      ...prev,
                                      [ch.id]: !prev[ch.id],
                                    }))
                                  }
                                >
                                  {isKeyBreakdownOpen ? (
                                    <ChevronDown size={13} strokeWidth={1.8} />
                                  ) : (
                                    <ChevronRight size={13} strokeWidth={1.8} />
                                  )}
                                  {keyBalances.length} 把 Key 明细
                                </button>
                              )}
                            </div>
                          </div>

                          {hasKeyBreakdown && isKeyBreakdownOpen && (
                            <div className="quota-key-list">
                              {keyBalances.map((kb) => {
                                const fmt =
                                  kb.currency === 'CNY'
                                    ? formatCny
                                    : formatUsd;
                                const detail = kb.error
                                  ? kb.error
                                  : kb.unlimited
                                    ? '无限额'
                                    : kb.depleted
                                      ? '已耗尽（自动跳过）'
                                      : kb.remaining !== null
                                        ? `剩 ${fmt(kb.remaining)}${
                                            kb.total !== null
                                              ? ` / ${fmt(kb.total)}`
                                              : ''
                                          }`
                                        : '可用';
                                return (
                                  <div
                                    key={`${kb.keyIndex}-${kb.maskedKey}`}
                                    className={`quota-key-row ${
                                      kb.depleted || kb.error
                                        ? 'is-depleted'
                                        : ''
                                    }`.trim()}
                                  >
                                    <span className="mono">{kb.maskedKey}</span>
                                    <span>
                                      {detail}
                                      {kb.expiresAt
                                        ? ` · ${formatExpiryLabel(kb.expiresAt)}`
                                        : ''}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      {isQuarantined && (
                        <div className="channel-quarantine-reason">
                          <ShieldAlert
                            size={13}
                            strokeWidth={1.8}
                            style={{ flexShrink: 0, marginTop: 2 }}
                          />
                          <span>
                            {ch.quarantineReason ||
                              '疑似封号或凭证失效，已停止流量分发与后台探活'}
                          </span>
                        </div>
                      )}

                      {diagnosticNote && (
                        <div
                          className={`channel-diagnostic ${
                            rt?.inCooldown ||
                            rt?.quotaGuarded ||
                            sp?.guardedForNewSession ||
                            rt?.quota?.error
                              ? 'warn'
                              : 'ok'
                          }`}
                          title={diagnosticNote}
                        >
                          {diagnosticNote}
                        </div>
                      )}
                    </div>

                    <div className="channel-actions">
                      {(ch.visibility === 'team' ||
                        ch.visibility === 'invite') && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() =>
                            setAccessTarget({
                              channel: ch,
                              initialTab:
                                ch.visibility === 'invite' ? 'invite' : 'team',
                            })
                          }
                        >
                          {ch.visibility === 'invite' ? (
                            <KeyRound size={13} strokeWidth={1.7} />
                          ) : (
                            <Users size={13} strokeWidth={1.7} />
                          )}
                          {ch.visibility === 'invite' ? '邀请码' : '团队授权'}
                        </button>
                      )}
                      {isQuarantined ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => void handleUnquarantine(ch, true)}
                            disabled={isUnquarantining}
                          >
                            {isUnquarantining ? (
                              <span className="spinner" />
                            ) : (
                              <ShieldCheck size={13} strokeWidth={1.8} />
                            )}
                            测活恢复
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setForceUnquarantineTarget(ch)}
                            disabled={isUnquarantining}
                            title="跳过测活直接解除隔离"
                          >
                            强制放行
                          </button>
                        </>
                      ) : (
                        <>
                          {(rt?.inCooldown || rt?.quotaGuarded) && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => void handleClearCooldown(ch)}
                            >
                              <RotateCcw size={13} strokeWidth={1.7} />
                              {rt?.inCooldown ? '解除冷却' : '解除保护'}
                            </button>
                          )}
                          {canProbeChannelQuota(ch) && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon"
                              onClick={() => void handleRefreshUsage(ch)}
                              disabled={refreshingUsageId === ch.id}
                              title="刷新余额 / 水位"
                              aria-label="刷新余额或水位"
                            >
                              {refreshingUsageId === ch.id ? (
                                <span className="spinner" />
                              ) : (
                                <RefreshCw size={15} strokeWidth={1.65} />
                              )}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() =>
                              setQuotaDrawerTarget({ id: ch.id, name: ch.name })
                            }
                            title="查看剩余百分比与自然采样估算的可用 Token/请求数（不发起推理）"
                          >
                            <Gauge size={13} strokeWidth={1.7} />
                            余量估算
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => void handleTest(ch)}
                            disabled={testingId === ch.id}
                          >
                            {testingId === ch.id ? (
                              <span className="spinner" />
                            ) : (
                              <Activity size={13} strokeWidth={1.7} />
                            )}
                            测活
                          </button>
                          {props.onOpenDetector && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              title="使用数字指纹与短长对比检测中转站是否换模或掺水"
                              onClick={() => props.onOpenDetector?.(ch.id)}
                            >
                              <Fingerprint size={13} strokeWidth={1.7} />
                              测掺水
                            </button>
                          )}
                        </>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleMysteryProbe(ch)}
                        disabled={probingId === ch.id}
                        title="发送一次神秘顾客验真暗访"
                      >
                        {probingId === ch.id ? (
                          <span className="spinner" />
                        ) : (
                          <Radar size={13} strokeWidth={1.7} />
                        )}
                        暗访
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        onClick={() => void handleDuplicate(ch)}
                        title="复制渠道"
                        aria-label="复制渠道"
                      >
                        <Copy size={15} strokeWidth={1.65} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        onClick={() => {
                          setEditing(ch);
                          setModalOpen(true);
                        }}
                        title="编辑"
                        aria-label="编辑渠道"
                      >
                        <Edit3 size={15} strokeWidth={1.65} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        onClick={() => setDeleting(ch)}
                        disabled={isUnquarantining}
                        title="删除"
                        aria-label="删除渠道"
                      >
                        <Trash2 size={15} strokeWidth={1.65} />
                      </button>
                      <ToggleSwitch
                        checked={ch.enabled}
                        disabled={isUnquarantining}
                        onChange={(val) => void handleToggleEnabled(ch, val)}
                        ariaLabel={`开关 ${ch.name}`}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))
      )}

      {modalOpen && (
        <ChannelModal
          open={modalOpen}
          presets={props.presets}
          merchants={props.merchants}
          featureFlags={props.featureFlags}
          editing={editing}
          onClose={() => setModalOpen(false)}
          onSaved={(msg, tone) => {
            props.onToast(msg, tone ?? 'success');
            props.onReload();
          }}
          onToast={props.onToast}
        />
      )}

      <ChannelAccessModal
        open={Boolean(accessTarget)}
        channel={accessTarget?.channel ?? null}
        portalMode="operator"
        initialTab={accessTarget?.initialTab}
        onClose={() => setAccessTarget(null)}
        onToast={props.onToast}
      />

      <BatchChannelModal
        open={batchModalOpen}
        portalMode="operator"
        existingChannelIds={props.channels
          .filter((ch) => !ch.upstreamChannelId)
          .map((ch) => ch.id)}
        onClose={() => setBatchModalOpen(false)}
        onImported={() => props.onReload()}
        onToast={(msg, tone) =>
          props.onToast(msg, tone === 'err' ? 'error' : 'success')
        }
      />

      <ConfirmDialog
        open={Boolean(forceUnquarantineTarget)}
        title="强制解除隔离"
        message={`确认跳过测活，直接恢复「${forceUnquarantineTarget?.name ?? ''}」吗？若上游风控或凭证异常尚未解除，后续请求可能再次触发隔离。`}
        confirmLabel="强制恢复"
        busy={Boolean(
          forceUnquarantineTarget &&
            unquarantiningIds[forceUnquarantineTarget.id],
        )}
        onConfirm={() => {
          if (forceUnquarantineTarget) {
            void handleUnquarantine(forceUnquarantineTarget, false);
          }
        }}
        onClose={() => setForceUnquarantineTarget(null)}
      />

      <ChannelQuotaEstimateDrawer
        open={Boolean(quotaDrawerTarget)}
        channelId={quotaDrawerTarget?.id ?? null}
        channelName={quotaDrawerTarget?.name}
        initialEstimate={
          quotaDrawerTarget
            ? (quotaEstimatesById[quotaDrawerTarget.id] ?? null)
            : null
        }
        calibrationSlot={
          quotaDrawerTarget ? (
            <ChannelCalibrationPanel
              channelId={quotaDrawerTarget.id}
              defaultModel={
                props.channels.find((c) => c.id === quotaDrawerTarget.id)
                  ?.upstreamModel || 'gpt-4o-mini'
              }
              onFinished={() => props.onReload()}
            />
          ) : null
        }
        onClose={() => setQuotaDrawerTarget(null)}
      />

      <ConfirmDialog
        open={Boolean(deleting)}
        title="删除上游渠道"
        message={`确认删除「${deleting?.name ?? ''}」吗？删除后历史日志会保留，但无法恢复该渠道配置。`}
        confirmLabel="删除"
        danger
        busy={deletingBusy}
        onConfirm={() => void handleDeleteConfirm()}
        onClose={() => setDeleting(null)}
      />
    </div>
  );
}
