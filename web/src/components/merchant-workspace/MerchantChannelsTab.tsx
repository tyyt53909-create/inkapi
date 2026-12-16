import {
  Activity,
  Edit3,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  Users,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  api,
  formatApiError,
  type ChannelVisibility,
  type MerchantChannelView,
} from '../../api';
import { formatChannelSourceBadge, PROTOCOL_LABEL } from '../../utils/format';
import {
  ChannelStatusPill,
  SegmentedControl,
  ToggleSwitch,
} from '../UiPrimitives';
import {
  VISIBILITY_LABELS,
  type ChannelKindFilter,
} from './merchant-workspace-constants';

export function MerchantChannelsTab(props: {
  channels: MerchantChannelView[];
  channelsLoading: boolean;
  channelsError: string;
  merchantQueryId?: string;
  multiHopResaleEnabled: boolean;
  onReloadChannels: (silent?: boolean) => Promise<void>;
  onOpenCreateChannel: () => void;
  onOpenBatchModal: () => void;
  onOpenEditChannel: (ch: MerchantChannelView) => void;
  onRequestDeleteChannel: (ch: MerchantChannelView) => void;
  onOpenAccessModal: (target: {
    channel: MerchantChannelView;
    initialTab: 'team' | 'invite';
  }) => void;
  onGoToResale: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const {
    channels,
    channelsLoading,
    channelsError,
    merchantQueryId,
    multiHopResaleEnabled,
  } = props;

  const [channelKindFilter, setChannelKindFilter] =
    useState<ChannelKindFilter>('all');
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);
  const [unquarantiningId, setUnquarantiningId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});

  const filteredChannels = useMemo(() => {
    return channels.filter((ch) => {
      const isResale = Boolean(ch.isResale || ch.upstreamChannelId);
      if (channelKindFilter === 'direct') return !isResale;
      if (channelKindFilter === 'resale') return isResale;
      return true;
    });
  }, [channels, channelKindFilter]);

  const handleToggleChannel = async (
    ch: MerchantChannelView,
    enabled: boolean,
  ) => {
    try {
      await api.updateMyMerchantChannel(ch.id, { enabled }, merchantQueryId);
      props.onToast(
        enabled ? `已启用 ${ch.name}` : `已停用 ${ch.name}`,
        'info',
      );
      await props.onReloadChannels(true);
    } catch (err) {
      props.onToast(formatApiError(err, '状态更新失败'), 'error');
    }
  };

  const handleTestChannel = async (ch: MerchantChannelView) => {
    setTestingChannelId(ch.id);
    try {
      const res = await api.testMyMerchantChannel(ch.id, merchantQueryId);
      setTestResults((prev) => ({
        ...prev,
        [ch.id]: {
          ok: res.ok,
          message: res.ok
            ? `${res.latencyMs}ms · ${res.preview || '连通正常'}`
            : res.error || `HTTP ${res.statusCode}`,
        },
      }));
      props.onToast(
        res.ok
          ? `${ch.name} 测活通过 (${res.latencyMs}ms)`
          : `${ch.name} 测活未通过`,
        res.ok ? 'success' : 'error',
      );
      await props.onReloadChannels(true);
    } catch (err) {
      props.onToast(formatApiError(err, '测活失败'), 'error');
    } finally {
      setTestingChannelId(null);
    }
  };

  const handleUnquarantineChannel = async (ch: MerchantChannelView) => {
    setUnquarantiningId(ch.id);
    try {
      const res = await api.unquarantineMyMerchantChannel(
        ch.id,
        merchantQueryId,
        { runTest: true },
      );
      if (res.ok) {
        const latency = res.latencyMs ?? res.testResult?.latencyMs;
        props.onToast(
          `${ch.name} 测活通过，已解除隔离${latency ? ` (${latency}ms)` : ''}`,
          'success',
        );
      } else {
        props.onToast(
          res.error || res.testResult?.error || '测活未通过，仍保持隔离',
          'error',
        );
      }
      await props.onReloadChannels(true);
    } catch (err) {
      props.onToast(formatApiError(err, '解除隔离失败'), 'error');
    } finally {
      setUnquarantiningId(null);
    }
  };

  return (
    <>
      <div className="ws-filter-bar">
        <SegmentedControl<ChannelKindFilter>
          value={channelKindFilter}
          onChange={setChannelKindFilter}
          options={
            multiHopResaleEnabled
              ? [
                  { value: 'all', label: `全部（${channels.length}）` },
                  { value: 'direct', label: '自有直连' },
                  { value: 'resale', label: '包装转卖' },
                ]
              : [
                  { value: 'all', label: `全部（${channels.length}）` },
                  { value: 'direct', label: '自有直连' },
                ]
          }
        />

        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void props.onReloadChannels(false)}
            disabled={channelsLoading}
          >
            <RefreshCw
              size={13}
              strokeWidth={1.7}
              className={channelsLoading ? 'icon-spin' : ''}
            />
            刷新
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={props.onOpenBatchModal}
          >
            <Upload size={13} strokeWidth={1.8} />
            批量上号 / 测活
          </button>
          {multiHopResaleEnabled && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={props.onGoToResale}
            >
              <Layers size={13} strokeWidth={1.7} />
              去转卖市场
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={props.onOpenCreateChannel}
          >
            <Plus size={14} strokeWidth={2} />
            新增自有渠道
          </button>
        </div>
      </div>

      {channelsError && (
        <div className="inline-error-bar" style={{ marginBottom: 12 }}>
          <span>{channelsError}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void props.onReloadChannels(false)}
          >
            重试
          </button>
        </div>
      )}

      {channelsLoading && channels.length === 0 ? (
        <div className="skeleton" style={{ height: 160 }} />
      ) : channelsError && channels.length === 0 ? null : filteredChannels.length ===
        0 ? (
        <div className="card empty-state">
          <Server size={30} strokeWidth={1.5} color="var(--meta)" />
          <span>
            {channels.length === 0
              ? multiHopResaleEnabled
                ? '尚未上架任何渠道，可接入自有算力或前往转卖市场包装上架'
                : '尚未上架任何渠道，点击下方新增自有渠道即可接入算力'
              : '当前筛选下暂无渠道'}
          </span>
          {channels.length === 0 && (
            <div
              className="flex-inline-wrap"
              style={{ justifyContent: 'center', gap: 8 }}
            >
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={props.onOpenCreateChannel}
              >
                <Plus size={14} strokeWidth={2} />
                新增自有渠道
              </button>
              {multiHopResaleEnabled && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={props.onGoToResale}
                >
                  浏览转卖市场
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="channel-list">
          {filteredChannels.map((ch) => {
            const rt = ch.runtime;
            const isResale = Boolean(ch.isResale || ch.upstreamChannelId);
            const hopDepth = ch.hopDepth ?? (isResale ? 2 : 1);
            const isQuarantined = ch.healthStatus === 'quarantined';
            const sourceBadge = formatChannelSourceBadge(ch);
            const isSelfHosted = sourceBadge.sourceType === 'self_hosted';
            const isSubRelay = sourceBadge.sourceType === 'subscription_relay';
            const sh = isSelfHosted ? rt?.selfHosted : null;
            const sp = isSubRelay ? rt?.subscriptionProtection : null;
            const effectiveConc =
              sh?.effectiveMaxConcurrency ?? ch.maxConcurrency;
            const isAutoConc = isSelfHosted && ch.concurrencyMode === 'auto';
            const vis: ChannelVisibility = ch.visibility ?? 'public';
            const test = testResults[ch.id];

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
                    {isResale && (
                      <span className="pill pill-accent pill-xs tabular">
                        转售 · {hopDepth} 跳
                      </span>
                    )}
                    <span
                      className={`pill pill-xs ${
                        isSelfHosted ? 'pill-accent' : 'pill-neutral'
                      }`}
                    >
                      {sourceBadge.label}
                    </span>
                    <span className="pill pill-neutral pill-xs">
                      {VISIBILITY_LABELS[vis] ?? vis}
                    </span>
                    <span className="pill pill-neutral pill-xs tabular">
                      ×{ch.merchantMultiplier ?? 1}
                    </span>
                    {(multiHopResaleEnabled || isResale) && (
                      <span
                        className={`pill pill-xs ${
                          ch.allowResale !== false && hopDepth < 3
                            ? 'pill-success'
                            : 'pill-neutral'
                        }`}
                      >
                        {ch.allowResale !== false && hopDepth < 3
                          ? '允许被转卖'
                          : '禁转卖'}
                      </span>
                    )}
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
                    {ch.modelPatterns && ch.modelPatterns.length > 0 && (
                      <span
                        className="mono"
                        style={{ color: 'var(--accent)', fontWeight: 500 }}
                      >
                        模型: {ch.modelPatterns.join(', ')}
                      </span>
                    )}
                    <span>
                      {(ch.protocols ?? [])
                        .map((p) => PROTOCOL_LABEL[p] ?? p)
                        .join(' / ')}
                    </span>

                    {!isResale &&
                      sh &&
                      sh.kvCacheUsageRatio !== null &&
                      (() => {
                        const kvPct = Math.round(
                          Math.max(0, Math.min(1, sh.kvCacheUsageRatio)) * 100,
                        );
                        const kvTone =
                          kvPct >= 92 ? 'danger' : kvPct >= 80 ? 'warn' : '';
                        return (
                          <span
                            className={`telemetry-meter ${kvTone}`.trim()}
                          >
                            <span>KV {kvPct}%</span>
                            <span
                              className="micro-bar-track"
                              aria-hidden="true"
                            >
                              <span
                                className={`micro-bar-fill ${kvTone}`.trim()}
                                style={{ width: `${kvPct}%` }}
                              />
                            </span>
                          </span>
                        );
                      })()}

                    {!isResale && (
                      <span className="telemetry-inline">
                        并发 {rt?.activeConcurrency ?? 0}/{effectiveConc}
                        {isAutoConc && (
                          <span className="telemetry-auto-tag">auto</span>
                        )}
                      </span>
                    )}

                    {!isResale && sp && (
                      <span>
                        会话 {sp.activeSessions}/{sp.maxActiveSessions}
                      </span>
                    )}

                    {!isResale &&
                      sp &&
                      sp.highestWindowPercent !== null &&
                      (() => {
                        const winPct = Math.round(
                          Math.max(0, sp.highestWindowPercent),
                        );
                        const winTone =
                          winPct >= 95 ? 'danger' : winPct >= 80 ? 'warn' : '';
                        return (
                          <span
                            className={`telemetry-meter ${winTone}`.trim()}
                          >
                            <span>窗口 {winPct}%</span>
                            <span
                              className="micro-bar-track"
                              aria-hidden="true"
                            >
                              <span
                                className={`micro-bar-fill ${winTone}`.trim()}
                                style={{ width: `${Math.min(100, winPct)}%` }}
                              />
                            </span>
                          </span>
                        );
                      })()}

                    {isResale && ch.upstreamChannelName && (
                      <span>
                        上游：{ch.upstreamChannelName}
                        {ch.upstreamMerchantName
                          ? `（${ch.upstreamMerchantName}）`
                          : ''}
                      </span>
                    )}

                    {test && (
                      <span
                        style={{
                          color: test.ok ? 'var(--success)' : 'var(--danger)',
                        }}
                      >
                        {test.message}
                      </span>
                    )}
                  </div>

                  {isQuarantined && (
                    <div className="channel-quarantine-reason">
                      <ShieldAlert
                        size={13}
                        strokeWidth={1.8}
                        style={{ flexShrink: 0, marginTop: 2 }}
                      />
                      <span>
                        {ch.quarantineReason ||
                          '疑似风控或凭证异常，已停止自动分发'}
                      </span>
                    </div>
                  )}
                </div>

                <div className="channel-actions">
                  {vis === 'team' || vis === 'invite' ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        props.onOpenAccessModal({
                          channel: ch,
                          initialTab: vis === 'invite' ? 'invite' : 'team',
                        })
                      }
                    >
                      {vis === 'invite' ? (
                        <KeyRound size={13} strokeWidth={1.7} />
                      ) : (
                        <Users size={13} strokeWidth={1.7} />
                      )}
                      {vis === 'invite' ? '邀请码' : '团队授权'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon"
                      title="可见范围授权（团队白名单 / 邀请码）"
                      aria-label={`管理 ${ch.name} 授权`}
                      onClick={() =>
                        props.onOpenAccessModal({
                          channel: ch,
                          initialTab: 'team',
                        })
                      }
                    >
                      <Users size={15} strokeWidth={1.65} />
                    </button>
                  )}

                  {isQuarantined ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={unquarantiningId === ch.id}
                      onClick={() => void handleUnquarantineChannel(ch)}
                    >
                      {unquarantiningId === ch.id ? (
                        <span className="spinner" />
                      ) : (
                        <ShieldCheck size={13} strokeWidth={1.8} />
                      )}
                      测活恢复
                    </button>
                  ) : (
                    !isResale && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={testingChannelId === ch.id}
                        onClick={() => void handleTestChannel(ch)}
                      >
                        {testingChannelId === ch.id ? (
                          <span className="spinner" />
                        ) : (
                          <Activity size={13} strokeWidth={1.7} />
                        )}
                        测活
                      </button>
                    )
                  )}

                  <button
                    type="button"
                    className="btn btn-ghost btn-icon"
                    onClick={() => props.onOpenEditChannel(ch)}
                    title="编辑"
                    aria-label={`编辑 ${ch.name}`}
                  >
                    <Edit3 size={15} strokeWidth={1.65} />
                  </button>

                  <button
                    type="button"
                    className="btn btn-ghost btn-icon"
                    onClick={() => props.onRequestDeleteChannel(ch)}
                    title="删除"
                    aria-label={`删除 ${ch.name}`}
                  >
                    <Trash2 size={15} strokeWidth={1.65} />
                  </button>

                  <ToggleSwitch
                    checked={ch.enabled}
                    onChange={(val) => void handleToggleChannel(ch, val)}
                    ariaLabel={`启停 ${ch.name}`}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
