import { RefreshCw, RotateCcw, Server } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api, type ChannelView, type OverviewStats } from '../../api';
import { ChannelHealthBar } from '../../components/ChannelHealthBar';
import { ChannelStatusPill } from '../../components/UiPrimitives';
import {
  canProbeChannelQuota,
  formatBalancePair,
  formatBalanceSummary,
  formatChannelSourceBadge,
  formatResetTime,
  formatTimeShort,
  formatTokens,
} from '../../utils/format';
import type { LogFilterPreset } from '../LogsPage';

export function OverviewChannelsTable(props: {
  stats: OverviewStats | null;
  channels?: ChannelView[];
  onRefresh: () => void;
  onNavigate: (
    tab: 'channels' | 'keys' | 'logs',
    logPreset?: LogFilterPreset,
  ) => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { stats } = props;
  const [clearingId, setClearingId] = useState<string | null>(null);
  const [refreshingUsageId, setRefreshingUsageId] = useState<string | null>(
    null,
  );

  const channelMetaMap = useMemo(() => {
    const map = new Map<string, ChannelView>();
    for (const c of props.channels ?? []) {
      map.set(c.id, c);
    }
    return map;
  }, [props.channels]);

  const handleClearCooldown = async (
    id: string,
    name: string,
    isQuota: boolean,
  ) => {
    setClearingId(id);
    try {
      await api.clearCooldown(id);
      props.onToast(
        isQuota
          ? `已临时解除 ${name} 水位/低余额保护`
          : `已解除 ${name} 冷却`,
        'success',
      );
      props.onRefresh();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setClearingId(null);
    }
  };

  const handleRefreshUsage = async (id: string, name: string) => {
    setRefreshingUsageId(id);
    try {
      const res = await api.refreshChannelUsage(id);
      if (res.ok && res.quota) {
        const parts: string[] = [];
        const balText = formatBalanceSummary(res.quota.balance);
        if (balText) parts.push(balText);
        if (res.quota.rolling) parts.push(`5h ${res.quota.rolling.percent}%`);
        props.onToast(
          `${name} 已更新${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`,
          'success',
        );
      } else {
        props.onToast(res.error || '拉取余额/水位失败', 'error');
      }
      props.onRefresh();
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '拉取余额/水位失败',
        'error',
      );
    } finally {
      setRefreshingUsageId(null);
    }
  };

  return (
    <div className="card">
      <div className="section-header">
        <h2 className="section-title">渠道池状态（5 小时窗口）</h2>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => props.onNavigate('channels')}
        >
          全部
        </button>
      </div>

      {!stats || stats.channels.length === 0 ? (
        <div className="empty-state" style={{ padding: '32px 16px' }}>
          <Server size={28} strokeWidth={1.5} color="var(--meta)" />
          <span>尚未添加上游渠道</span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => props.onNavigate('channels')}
          >
            添加第一个渠道
          </button>
        </div>
      ) : (
        <div className="overview-channel-list">
          {stats.channels.map((ch) => {
            const rt = ch.runtime;
            const fullCh = channelMetaMap.get(ch.id);
            const sourceBadge = formatChannelSourceBadge({
              sourceType: ch.sourceType ?? fullCh?.sourceType,
              providerPreset: ch.providerPreset ?? fullCh?.providerPreset,
              engineType: ch.engineType ?? fullCh?.engineType,
              tier: ch.tier,
              runtime: rt,
            });
            const isSelfHosted = sourceBadge.sourceType === 'self_hosted';
            const isSubRelay = sourceBadge.sourceType === 'subscription_relay';
            const sh = isSelfHosted ? rt.selfHosted : null;
            const sp = isSubRelay ? rt.subscriptionProtection : null;
            const healthStatus = ch.healthStatus ?? fullCh?.healthStatus;
            const quarantineReason =
              ch.quarantineReason ?? fullCh?.quarantineReason;
            const isQuarantined = healthStatus === 'quarantined';
            const concurrencyMode =
              ch.concurrencyMode ?? fullCh?.concurrencyMode;
            const isAutoConc = isSelfHosted && concurrencyMode === 'auto';
            const effectiveConc =
              sh?.effectiveMaxConcurrency ?? ch.maxConcurrency;

            const chGroup =
              (ch.channelGroup ?? fullCh?.channelGroup ?? 'default').trim() ||
              'default';
            const balancePair = formatBalancePair(rt.quota?.balance);
            const balanceText = balancePair
              ? balancePair.secondary &&
                !rt.quota?.balance?.unlimited &&
                rt.quota?.balance?.total !== null
                ? `${balancePair.primary} / ${balancePair.secondary.replace(/^总额\s*/, '')}`
                : balancePair.primary
              : formatBalanceSummary(rt.quota?.balance);
            const isBalanceEmpty = Boolean(
              rt.quota?.balance &&
                !rt.quota.balance.unlimited &&
                rt.quota.balance.remaining !== null &&
                rt.quota.balance.remaining <= 0,
            );
            const quotaProbeType = ch.quotaProbeType ?? fullCh?.quotaProbeType;
            const canProbe = canProbeChannelQuota({
              quotaProbeType: quotaProbeType ?? 'auto',
              sourceType: sourceBadge.sourceType,
              providerPreset: fullCh?.providerPreset,
            });
            const resetHint = formatResetTime(rt.quota?.rolling?.resetsAt);
            const statusNote = isQuarantined
              ? quarantineReason || '疑似封号或凭证失效，已停止自动探活'
              : rt.inCooldown
                ? `${rt.lastStatusCode ? `HTTP ${rt.lastStatusCode} · ` : ''}${rt.lastError || '触发限流/异常冷却'}`
                : rt.quotaGuarded
                  ? `${rt.quotaGuardReason}${resetHint ? ` · ${resetHint}` : ''}`
                  : sp?.guardedForNewSession && sp.guardReason
                    ? sp.guardReason
                    : rt.probe?.autoRecoveredAt
                      ? `${rt.probe.lastProbeMessage}${rt.probe.lastProbeLatencyMs ? ` · ${rt.probe.lastProbeLatencyMs}ms` : ''}`
                      : rt.quota?.error
                        ? `探针获取异常: ${rt.quota.error}`
                        : '';

            return (
              <div key={ch.id} className="overview-channel-row">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    className="overview-channel-head"
                    style={{ flexWrap: 'wrap' }}
                  >
                    <span className="overview-channel-name">{ch.name}</span>
                    <span className="pill pill-neutral pill-xs">
                      T{ch.tier}
                    </span>
                    <span
                      className={`pill pill-xs ${
                        isSelfHosted ? 'pill-accent' : 'pill-neutral'
                      }`}
                    >
                      {sourceBadge.label}
                    </span>
                    {sh?.modelLoaded === false && (
                      <span className="pill pill-neutral pill-xs">冷待机</span>
                    )}
                    {sp?.inQuietHours && (
                      <span className="pill pill-neutral pill-xs">
                        静默养号中
                      </span>
                    )}
                    {chGroup !== 'default' && (
                      <span className="pill pill-neutral pill-xs mono">
                        {chGroup}
                      </span>
                    )}
                    {balanceText && (
                      <span
                        className={`pill pill-xs tabular ${
                          rt.quotaGuarded || isBalanceEmpty
                            ? 'pill-warn'
                            : 'pill-accent'
                        }`}
                      >
                        {balanceText}
                      </span>
                    )}
                    {rt.recentLatency && rt.recentLatency.adaptiveFactor < 1 && (
                      <span
                        className="pill pill-warn pill-xs tabular"
                        title={`近期 P95 ${rt.recentLatency.p95Ms ?? '—'}ms（${rt.recentLatency.samples} 样本），路由权重已自动缩放至 ×${rt.recentLatency.adaptiveFactor}`}
                      >
                        降权 ×{rt.recentLatency.adaptiveFactor}
                      </span>
                    )}
                  </div>
                  <div className="tabular overview-channel-meta">
                    5h: {ch.window5h.requests5h} 次 ·{' '}
                    {formatTokens(ch.window5h.tokens5h)} tok · 并发{' '}
                    {rt.activeConcurrency}/{effectiveConc}
                    {isAutoConc && (
                      <span className="telemetry-auto-tag">auto</span>
                    )}
                    {sh && sh.kvCacheUsageRatio !== null && (
                      <>
                        {' · '}
                        <span
                          style={
                            sh.kvCacheUsageRatio >= 0.92
                              ? { color: 'var(--danger)', fontWeight: 600 }
                              : sh.kvCacheUsageRatio >= 0.8
                                ? { color: 'var(--warn)', fontWeight: 600 }
                                : undefined
                          }
                        >
                          KV {Math.round(sh.kvCacheUsageRatio * 100)}%
                        </span>
                      </>
                    )}
                    {sh && sh.waitingReqs !== null && (
                      <>
                        {' · '}
                        <span
                          style={
                            sh.waitingReqs > 0
                              ? { color: 'var(--warn)', fontWeight: 600 }
                              : undefined
                          }
                        >
                          排队 {sh.waitingReqs}
                        </span>
                      </>
                    )}
                    {sp && (
                      <>
                        {` · 会话 ${sp.activeSessions}/${sp.maxActiveSessions}`}
                        {sp.highestWindowPercent !== null
                          ? ` · 窗口 ${Math.round(sp.highestWindowPercent)}%`
                          : ''}
                      </>
                    )}
                    {rt.quota?.rolling
                      ? ` · 水位 ${rt.quota.rolling.percent}%`
                      : ''}
                    {balancePair && balancePair.remainingPercent !== null && (
                      <>
                        {' · '}
                        <span
                          className={`telemetry-meter ${
                            balancePair.remainingPercent <= 15
                              ? 'danger'
                              : balancePair.remainingPercent <= 35
                                ? 'warn'
                                : ''
                          }`.trim()}
                        >
                          <span>余 {balancePair.remainingPercent}%</span>
                          <span className="micro-bar-track" aria-hidden="true">
                            <span
                              className={`micro-bar-fill ${
                                balancePair.remainingPercent <= 15
                                  ? 'danger'
                                  : balancePair.remainingPercent <= 35
                                    ? 'warn'
                                    : ''
                              }`.trim()}
                              style={{ width: `${balancePair.remainingPercent}%` }}
                            />
                          </span>
                        </span>
                      </>
                    )}
                    {(rt.keyPool?.depletedKeys ?? 0) > 0
                      ? ` · 耗尽 ${rt.keyPool?.depletedKeys}/${rt.keyPool?.totalKeys} Key`
                      : ''}
                    {ch.window5h.p95TtftMs !== null &&
                      ch.window5h.p95TtftMs !== undefined && (
                        <>
                          {' · P95 '}
                          <span
                            className={
                              ch.window5h.p95TtftMs >= 5000
                                ? 'latency-slow'
                                : ''
                            }
                          >
                            {ch.window5h.p95TtftMs}ms
                          </span>
                        </>
                      )}
                    {ch.window5h.errors5h > 0
                      ? ` · 异常 ${ch.window5h.errors5h}`
                      : ''}
                  </div>
                  <ChannelHealthBar
                    window5h={ch.window5h}
                    keyPool={rt.keyPool}
                    enabled={ch.enabled}
                    quarantined={isQuarantined}
                    cooling={rt.inCooldown}
                    quotaGuarded={rt.quotaGuarded}
                    compact
                  />
                  {statusNote && (
                    <div
                      className={`overview-channel-note ${
                        isQuarantined
                          ? 'danger'
                          : rt.inCooldown ||
                              rt.quotaGuarded ||
                              sp?.guardedForNewSession ||
                              rt.quota?.error
                            ? 'warn'
                            : 'ok'
                      }`}
                      title={statusNote}
                    >
                      {statusNote}
                    </div>
                  )}
                </div>

                <div className="overview-channel-right">
                  {!isQuarantined && canProbe && ch.enabled && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon"
                      title="刷新余额 / 水位"
                      aria-label={`刷新 ${ch.name} 余额或水位`}
                      disabled={refreshingUsageId === ch.id}
                      onClick={() => void handleRefreshUsage(ch.id, ch.name)}
                    >
                      {refreshingUsageId === ch.id ? (
                        <span className="spinner" />
                      ) : (
                        <RefreshCw size={13} strokeWidth={1.7} />
                      )}
                    </button>
                  )}
                  {!isQuarantined &&
                    (rt.inCooldown || rt.quotaGuarded) &&
                    ch.enabled && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        title={rt.inCooldown ? '解除冷却' : '解除保护'}
                        aria-label={rt.inCooldown ? '解除冷却' : '解除保护'}
                        disabled={clearingId === ch.id}
                        onClick={() =>
                          void handleClearCooldown(
                            ch.id,
                            ch.name,
                            rt.quotaGuarded && !rt.inCooldown,
                          )
                        }
                      >
                        {clearingId === ch.id ? (
                          <span className="spinner" />
                        ) : (
                          <RotateCcw size={14} strokeWidth={1.7} />
                        )}
                      </button>
                    )}
                  <ChannelStatusPill
                    enabled={ch.enabled}
                    healthStatus={healthStatus}
                    quarantineReason={quarantineReason}
                    runtime={rt}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function OverviewRecentErrorsCard(props: {
  stats: OverviewStats | null;
  onNavigate: (
    tab: 'channels' | 'keys' | 'logs',
    logPreset?: LogFilterPreset,
  ) => void;
}) {
  const { stats } = props;
  if (!stats || stats.recentErrors.length === 0) return null;

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="section-header">
        <h2 className="section-title">最近异常</h2>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => props.onNavigate('logs', { outcome: 'errors' })}
        >
          查看全部异常
        </button>
      </div>
      <div className="table-wrap desktop-only-table">
        <table className="data-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>渠道</th>
              <th>状态</th>
              <th>摘要</th>
            </tr>
          </thead>
          <tbody>
            {stats.recentErrors.map((err) => (
              <tr
                key={err.id}
                className="clickable-row"
                onClick={() => props.onNavigate('logs', { outcome: 'errors' })}
              >
                <td
                  className="tabular"
                  style={{ whiteSpace: 'nowrap', color: 'var(--muted)' }}
                >
                  {formatTimeShort(err.createdAt)}
                </td>
                <td>{err.channelName || '—'}</td>
                <td className="tabular">{err.statusCode}</td>
                <td style={{ color: 'var(--danger)' }}>
                  {err.errorSummary || '请求失败'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mobile-card-list">
        {stats.recentErrors.map((err) => (
          <div
            key={err.id}
            className="mobile-log-card"
            onClick={() => props.onNavigate('logs', { outcome: 'errors' })}
          >
            <div className="mobile-log-top">
              <span style={{ fontWeight: 600 }}>
                {err.channelName || '未路由'}
              </span>
              <span className="pill pill-danger pill-xs tabular">
                {err.statusCode}
              </span>
            </div>
            <div className="mobile-log-err">
              {err.errorSummary || '请求失败'}
            </div>
            <div className="mobile-log-meta tabular">
              {formatTimeShort(err.createdAt)} · {err.requestModel}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
