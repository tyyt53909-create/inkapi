import {
  Activity,
  ArrowLeft,
  FileSpreadsheet,
  LogOut,
  Monitor,
  Moon,
  Plus,
  Radio,
  Search,
  Server,
  ShieldCheck,
  Store,
  Sun,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  formatApiError,
  type AuthSessionUser,
  type ChannelPreset,
  type CreditsSettings,
  type FeatureFlagsSettings,
  type MeMerchantSummary,
  type MerchantChannelView,
  type MerchantComplaintView,
  type MerchantOverviewResponse,
  type MerchantView,
  type ResaleCatalogItemView,
  type VerificationProbeView,
} from '../api';
import { useIsMobile } from '../hooks/useIsMobile';
import { useI18n } from '../i18n';
import { DEFAULT_CREDITS_SETTINGS } from '../utils/format';
import {
  navigateToRoute,
  type MerchantWorkspaceNavTab,
} from '../utils/router';
import { useTheme } from '../utils/theme';
import { BatchChannelModal } from './BatchChannelModal';
import { AnnouncementBanner } from './AnnouncementBanner';
import {
  CommandPalette,
  useCommandPaletteShortcut,
  type CommandPaletteItem,
} from './CommandPalette';
import { LanguageToggleButton } from './LanguageToggleButton';
import { ReconciliationExportModal } from './ReconciliationExportModal';
import { ThemeToggleButton } from './ThemeToggleButton';
import { UiStyleToggleButton } from './UiStyleToggleButton';
import { SegmentedControl } from './UiPrimitives';
import { MerchantChannelsTab } from './merchant-workspace/MerchantChannelsTab';
import { MerchantModals } from './merchant-workspace/MerchantModals';
import { MerchantOverviewTab } from './merchant-workspace/MerchantOverviewTab';
import { MerchantQualityTab } from './merchant-workspace/MerchantQualityTab';
import { MerchantResaleTab } from './merchant-workspace/MerchantResaleTab';
import {
  MERCHANT_TABS,
  type MerchantTab,
  type OverviewRangeDays,
} from './merchant-workspace/merchant-workspace-constants';

export function MerchantWorkspace(props: {
  user: AuthSessionUser;
  credits?: CreditsSettings;
  featureFlags?: FeatureFlagsSettings;
  defaultCommissionRate?: number;
  initialMerchantId?: string;
  availableMerchants?: MerchantView[];
  isOperatorPreview?: boolean;
  initialTab?: MerchantWorkspaceNavTab;
  onTabChange?: (next: MerchantWorkspaceNavTab) => void;
  onSwitchToBuyerWorkspace: () => void;
  onExitOperatorPreview?: () => void;
  onLogout: () => Promise<void>;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { onToast } = props;
  const { isEn, t } = useI18n();
  const { isDark, toggle: toggleTheme, setPreference: setThemePref } = useTheme();
  const isMobile = useIsMobile();
  const [tab, setTab] = useState<MerchantTab>(props.initialTab ?? 'overview');
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    if (props.initialTab) {
      setTab(props.initialTab);
    }
  }, [props.initialTab]);

  const togglePalette = useCallback(() => {
    setPaletteOpen((prev) => !prev);
  }, []);
  useCommandPaletteShortcut(togglePalette);

  const selectTab = useCallback(
    (next: MerchantTab) => {
      setTab(next);
      if (props.onTabChange) {
        props.onTabChange(next);
      } else {
        navigateToRoute({ area: 'merchant', tab: next });
      }
    },
    [props.onTabChange],
  );
  const [ownedMerchants, setOwnedMerchants] = useState<MeMerchantSummary[]>(
    () =>
      (props.availableMerchants ?? [])
        .filter(
          (m) =>
            m.ownerUserId === props.user.id ||
            props.user.merchantIds?.includes(m.id),
        )
        .map((m) => ({
          ...m,
          reputationScore: m.reputationScore ?? 80,
        })),
  );
  const [activeMerchantId, setActiveMerchantId] = useState<string>(
    props.initialMerchantId ||
      props.availableMerchants?.find(
        (m) =>
          m.ownerUserId === props.user.id ||
          props.user.merchantIds?.includes(m.id),
      )?.id ||
      props.user.merchantIds?.[0] ||
      '',
  );

  const [overviewDays, setOverviewDays] = useState<OverviewRangeDays>('7');
  const [overview, setOverview] = useState<MerchantOverviewResponse | null>(
    null,
  );
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewError, setOverviewError] = useState('');

  // Channels state
  const [channels, setChannels] = useState<MerchantChannelView[]>([]);
  const [channelsLoading, setChannelsLoading] = useState(false);
  const [channelsError, setChannelsError] = useState('');
  const [presets, setPresets] = useState<ChannelPreset[]>([]);

  // Resale catalog state
  const [catalog, setCatalog] = useState<ResaleCatalogItemView[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState('');

  // Probes & complaints state
  const [probes, setProbes] = useState<VerificationProbeView[]>([]);
  const [complaints, setComplaints] = useState<MerchantComplaintView[]>([]);
  const [qualityLoading, setQualityLoading] = useState(false);
  const [qualityError, setQualityError] = useState('');

  // Modals state
  const [depositModalMode, setDepositModalMode] = useState<
    'lock' | 'unlock' | null
  >(null);
  const [packagingItem, setPackagingItem] =
    useState<ResaleCatalogItemView | null>(null);
  const [channelModalOpen, setChannelModalOpen] = useState(false);
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  const [reconcileModalOpen, setReconcileModalOpen] = useState(false);
  const [editingChannel, setEditingChannel] =
    useState<MerchantChannelView | null>(null);
  const [deletingChannel, setDeletingChannel] =
    useState<MerchantChannelView | null>(null);
  const [accessTarget, setAccessTarget] = useState<{
    channel: MerchantChannelView;
    initialTab: 'team' | 'invite';
  } | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  const effectiveCredits = props.credits ?? DEFAULT_CREDITS_SETTINGS;
  const multiHopResaleEnabled = Boolean(props.featureFlags?.multiHopResale);

  useEffect(() => {
    if (!multiHopResaleEnabled && tab === 'resale') {
      setTab('overview');
    }
  }, [multiHopResaleEnabled, tab]);

  // Bootstrap merchant list & presets
  useEffect(() => {
    let active = true;
    void api
      .getPresets()
      .then((res) => {
        if (active && Array.isArray(res.presets)) {
          setPresets(res.presets);
        }
      })
      .catch(() => {});

    void api
      .getMe()
      .then((meRes) => {
        if (!active) return;
        const fromMe = meRes.merchants ?? [];
        if (props.availableMerchants && props.availableMerchants.length > 0) {
          const merged = new Map<string, MeMerchantSummary>();
          for (const m of props.availableMerchants) {
            if (
              m.ownerUserId === props.user.id ||
              props.user.merchantIds?.includes(m.id)
            ) {
              merged.set(m.id, {
                ...m,
                reputationScore: m.reputationScore ?? 80,
              });
            }
          }
          for (const m of fromMe) {
            merged.set(m.id, m);
          }
          const list = Array.from(merged.values());
          setOwnedMerchants(list);
          setActiveMerchantId((curr) =>
            curr && list.some((x) => x.id === curr)
              ? curr
              : (list[0]?.id ?? ''),
          );
        } else if (fromMe.length > 0) {
          setOwnedMerchants(fromMe);
          setActiveMerchantId((curr) =>
            curr && fromMe.some((x) => x.id === curr) ? curr : fromMe[0]!.id,
          );
        }
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [props.availableMerchants, props.user.id, props.user.merchantIds]);

  const merchantQueryId = activeMerchantId || undefined;

  const loadOverview = useCallback(
    async (silent = false) => {
      if (!silent) setOverviewLoading(true);
      setOverviewError('');
      try {
        const daysNum: 7 | 30 = overviewDays === '30' ? 30 : 7;
        const res = await api.getMerchantOverview(daysNum, merchantQueryId);
        setOverview(res);
        if (!activeMerchantId && res.merchant?.id) {
          setActiveMerchantId(res.merchant.id);
        }
      } catch (err) {
        setOverviewError(formatApiError(err, '加载商家总览失败'));
      } finally {
        if (!silent) setOverviewLoading(false);
      }
    },
    [overviewDays, merchantQueryId, activeMerchantId],
  );

  const loadChannels = useCallback(
    async (silent = false) => {
      if (!silent) setChannelsLoading(true);
      setChannelsError('');
      try {
        const res = await api.listMyMerchantChannels(merchantQueryId);
        setChannels(Array.isArray(res.channels) ? res.channels : []);
      } catch (err) {
        const msg = formatApiError(err, '加载渠道失败');
        setChannelsError(msg);
        if (!silent) {
          onToast(msg, 'error');
        }
      } finally {
        if (!silent) setChannelsLoading(false);
      }
    },
    [merchantQueryId, onToast],
  );

  const loadResaleCatalog = useCallback(
    async (silent = false) => {
      if (!silent) setCatalogLoading(true);
      setCatalogError('');
      try {
        const res = await api.listResaleCatalog(merchantQueryId);
        setCatalog(Array.isArray(res.items) ? res.items : []);
      } catch (err) {
        const msg = formatApiError(err, '加载转卖目录失败');
        setCatalogError(msg);
        if (!silent) {
          onToast(msg, 'error');
        }
      } finally {
        if (!silent) setCatalogLoading(false);
      }
    },
    [merchantQueryId, onToast],
  );

  const loadQuality = useCallback(
    async (silent = false) => {
      if (!silent) setQualityLoading(true);
      setQualityError('');
      try {
        const [pRes, cRes] = await Promise.all([
          api.listMyMerchantProbes(merchantQueryId),
          api.listMyMerchantComplaints(merchantQueryId),
        ]);
        setProbes(Array.isArray(pRes.items) ? pRes.items : []);
        setComplaints(Array.isArray(cRes.items) ? cRes.items : []);
      } catch (err) {
        const msg = formatApiError(err, '加载信誉与客诉记录失败');
        setQualityError(msg);
        if (!silent) {
          onToast(msg, 'error');
        }
      } finally {
        if (!silent) setQualityLoading(false);
      }
    },
    [merchantQueryId, onToast],
  );

  useEffect(() => {
    void loadOverview(false);
    void loadChannels(true);
  }, [loadOverview, loadChannels]);

  useEffect(() => {
    if (tab === 'channels') {
      void loadChannels(false);
    } else if (tab === 'resale' && multiHopResaleEnabled) {
      void loadResaleCatalog(false);
    } else if (tab === 'quality') {
      void loadQuality(false);
    }
  }, [
    tab,
    multiHopResaleEnabled,
    loadChannels,
    loadResaleCatalog,
    loadQuality,
  ]);

  const currentMerchant = overview?.merchant ?? null;
  const fallbackStore = ownedMerchants.find((m) => m.id === activeMerchantId);
  const storeName =
    currentMerchant?.name || fallbackStore?.name || '商家工作台';
  const storeStatus =
    currentMerchant?.status ?? fallbackStore?.status ?? 'active';
  const storeRep =
    currentMerchant?.reputationScore ?? fallbackStore?.reputationScore ?? 80;
  const routeFactor =
    currentMerchant?.routeFactor ??
    (storeRep < 60
      ? 0
      : Math.round(((Math.min(100, storeRep) / 80) ** 2) * 100) / 100);
  const effectiveCommissionRate =
    currentMerchant?.effectiveCommissionRate ??
    (currentMerchant?.commissionRate !== null &&
    currentMerchant?.commissionRate !== undefined
      ? currentMerchant.commissionRate
      : (props.defaultCommissionRate ?? 0));

  const settlement = overview?.settlement ?? null;
  const depositBalanceCny = settlement?.depositBalanceCny ?? 0;
  const requiredDepositCny = settlement?.requiredDepositCny ?? 50;

  const tabOptions = useMemo(
    () =>
      MERCHANT_TABS.filter(
        (item) => item.value !== 'resale' || multiHopResaleEnabled,
      ).map((item) => {
        const label =
          item.value === 'overview'
            ? t('merchant.tabs.overview')
            : item.value === 'channels'
              ? channels.length > 0
                ? `${t('merchant.tabs.channels')} (${channels.length})`
                : t('merchant.tabs.channels')
              : item.value === 'resale'
                ? t('merchant.tabs.resale')
                : t('merchant.tabs.quality');
        return { ...item, label };
      }),
    [channels.length, multiHopResaleEnabled, t],
  );

  const handleLogoutClick = async () => {
    setLoggingOut(true);
    try {
      await props.onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className="ws-shell">
      <header className="ws-topbar">
        <div className="ws-topbar-inner">
          <div className="ws-topbar-left">
            <div className="brand" style={{ padding: 0 }}>
              <span className="brand-mark">
                <Zap size={16} strokeWidth={2} />
              </span>
              <div>
                <div className="brand-title">{storeName}</div>
                <div className="brand-sub">{t('merchant.title')}</div>
              </div>
            </div>

            <span
              className={`pill pill-xs ${
                storeStatus === 'active' ? 'pill-success' : 'pill-warn'
              }`}
            >
              <span className="pill-dot" />
              {storeStatus === 'active'
                ? isEn
                  ? t('common.active')
                  : '营业中'
                : t('common.disabled')}
            </span>

            <span className="pill pill-neutral pill-xs tabular">
              {isEn ? 'Rep' : '信誉'} {storeRep.toFixed(1)}
            </span>

            {ownedMerchants.length > 1 && (
              <select
                className="select select-compact"
                value={activeMerchantId}
                onChange={(e) => setActiveMerchantId(e.target.value)}
                aria-label="切换店铺"
              >
                {ownedMerchants.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                    {m.status === 'suspended' ? '（已停用）' : ''}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="ws-topbar-nav">
            <SegmentedControl
              options={tabOptions}
              value={tab}
              onChange={selectTab}
              ariaLabel="商家工作台导航"
            />
          </div>

          <div className="ws-topbar-actions">
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => setPaletteOpen(true)}
              aria-label={t('nav.actions.commandPalette')}
              title={`${t('nav.actions.commandPalette')} (⌘K)`}
            >
              <Search size={15} strokeWidth={1.8} />
            </button>
            <LanguageToggleButton size="compact" />
            <UiStyleToggleButton variant="icon" />
            <ThemeToggleButton variant="icon" />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={props.onSwitchToBuyerWorkspace}
            >
              {t('merchant.switchToBuyer')}
            </button>
            {props.isOperatorPreview && props.onExitOperatorPreview && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={props.onExitOperatorPreview}
              >
                <ArrowLeft size={13} strokeWidth={1.8} />
                {t('nav.actions.backToOperator')}
              </button>
            )}
            {!props.isOperatorPreview && (
              <>
                <span className="pill pill-neutral mono">
                  @{props.user.username}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void handleLogoutClick()}
                  disabled={loggingOut}
                >
                  {loggingOut ? (
                    <span className="spinner" />
                  ) : (
                    <LogOut size={13} strokeWidth={1.8} />
                  )}
                  {t('nav.actions.logout')}
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      <main className="ws-main page-view">
        <AnnouncementBanner
          announcement={overview?.announcement ?? null}
          isMobile={isMobile}
        />

        {storeStatus === 'suspended' && (
          <div
            className="inline-warn-note"
            style={{ marginTop: 0, marginBottom: 16 }}
          >
            <span>
              当前店铺已被停用，名下自有渠道与下游转卖渠道均已暂停路由分发。
            </span>
          </div>
        )}

        {tab === 'overview' && (
          <MerchantOverviewTab
            key={`overview-${activeMerchantId || 'default'}`}
            storeName={storeName}
            storeRep={storeRep}
            routeFactor={routeFactor}
            effectiveCommissionRate={effectiveCommissionRate}
            effectiveCredits={effectiveCredits}
            isMobile={isMobile}
            overview={overview}
            overviewLoading={overviewLoading}
            overviewError={overviewError}
            overviewDays={overviewDays}
            onChangeOverviewDays={setOverviewDays}
            onReloadOverview={() => void loadOverview(false)}
            onOpenCreateChannel={() => {
              setEditingChannel(null);
              setChannelModalOpen(true);
            }}
            onOpenReconciliation={() => setReconcileModalOpen(true)}
            onOpenDeposit={setDepositModalMode}
          />
        )}

        {tab === 'channels' && (
          <MerchantChannelsTab
            key={`channels-${activeMerchantId || 'default'}`}
            channels={channels}
            channelsLoading={channelsLoading}
            channelsError={channelsError}
            merchantQueryId={merchantQueryId}
            multiHopResaleEnabled={multiHopResaleEnabled}
            onReloadChannels={loadChannels}
            onOpenCreateChannel={() => {
              setEditingChannel(null);
              setChannelModalOpen(true);
            }}
            onOpenBatchModal={() => setBatchModalOpen(true)}
            onOpenEditChannel={(ch) => {
              setEditingChannel(ch);
              setChannelModalOpen(true);
            }}
            onRequestDeleteChannel={setDeletingChannel}
            onOpenAccessModal={setAccessTarget}
            onGoToResale={() => selectTab('resale')}
            onToast={props.onToast}
          />
        )}

        {tab === 'resale' && multiHopResaleEnabled && (
          <MerchantResaleTab
            catalog={catalog}
            catalogLoading={catalogLoading}
            catalogError={catalogError}
            isMobile={isMobile}
            onReloadCatalog={loadResaleCatalog}
            onOpenPackaging={setPackagingItem}
          />
        )}

        {tab === 'quality' && (
          <MerchantQualityTab
            key={`quality-${activeMerchantId || 'default'}`}
            probes={probes}
            complaints={complaints}
            qualityLoading={qualityLoading}
            qualityError={qualityError}
            effectiveCredits={effectiveCredits}
            isMobile={isMobile}
            onReloadQuality={loadQuality}
          />
        )}
      </main>

      <MerchantModals
        depositModalMode={depositModalMode}
        depositBalanceCny={depositBalanceCny}
        requiredDepositCny={requiredDepositCny}
        onCloseDepositModal={() => setDepositModalMode(null)}
        packagingItem={packagingItem}
        onClosePackagingModal={() => setPackagingItem(null)}
        onCreatedResaleChannel={() => selectTab('channels')}
        channelModalOpen={channelModalOpen}
        editingChannel={editingChannel}
        presets={presets}
        onCloseChannelModal={() => setChannelModalOpen(false)}
        accessTarget={accessTarget}
        onCloseAccessTarget={() => setAccessTarget(null)}
        deletingChannel={deletingChannel}
        onCloseDeletingChannel={() => setDeletingChannel(null)}
        merchantQueryId={merchantQueryId}
        effectiveCredits={effectiveCredits}
        effectiveCommissionRate={effectiveCommissionRate}
        featureFlags={props.featureFlags}
        onReloadChannels={loadChannels}
        onReloadOverview={loadOverview}
        onToast={props.onToast}
      />

      <BatchChannelModal
        open={batchModalOpen}
        portalMode="merchant"
        merchantId={merchantQueryId}
        existingChannelIds={channels
          .filter((ch) => !ch.isResale && !ch.upstreamChannelId)
          .map((ch) => ch.id)}
        onClose={() => setBatchModalOpen(false)}
        onImported={() => {
          void loadChannels(true);
          void loadOverview(true);
        }}
        onToast={(msg, tone) =>
          props.onToast(msg, tone === 'err' ? 'error' : 'success')
        }
      />

      <ReconciliationExportModal
        open={reconcileModalOpen}
        portalMode="merchant"
        creditRate={effectiveCredits.perCny}
        creditUnitName={effectiveCredits.unitName}
        initialMerchantId={merchantQueryId}
        onClose={() => setReconcileModalOpen(false)}
        onToast={(msg, tone) =>
          props.onToast(msg, tone === 'err' ? 'error' : 'success')
        }
      />

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        items={[
          {
            id: 'm-overview',
            label: '前往商家总览',
            description: '/app/merchant/overview',
            group: '商家导航',
            keywords: ['overview', '总览'],
            icon: <Activity size={14} strokeWidth={1.75} />,
            onSelect: () => selectTab('overview'),
          },
          {
            id: 'm-channels',
            label: '前往我的渠道',
            description: '/app/merchant/channels',
            group: '商家导航',
            keywords: ['channels', '渠道'],
            icon: <Server size={14} strokeWidth={1.75} />,
            onSelect: () => selectTab('channels'),
          },
          ...(multiHopResaleEnabled
            ? [
                {
                  id: 'm-resale',
                  label: '前往转卖市场',
                  description: '/app/merchant/resale',
                  group: '商家导航',
                  keywords: ['resale', '转卖'],
                  icon: <Store size={14} strokeWidth={1.75} />,
                  onSelect: () => selectTab('resale'),
                } satisfies CommandPaletteItem,
              ]
            : []),
          {
            id: 'm-quality',
            label: '前往信誉与客诉',
            description: '/app/merchant/quality',
            group: '商家导航',
            keywords: ['quality', '信誉', '客诉'],
            icon: <ShieldCheck size={14} strokeWidth={1.75} />,
            onSelect: () => selectTab('quality'),
          },
          {
            id: 'm-add-channel',
            label: '新增自有渠道',
            description: '打开渠道配置抽屉',
            group: '快捷操作',
            keywords: ['create', 'channel', '新增渠道'],
            icon: <Plus size={14} strokeWidth={1.8} />,
            onSelect: () => {
              setEditingChannel(null);
              setChannelModalOpen(true);
            },
          },
          {
            id: 'm-reconcile',
            label: '导出对账明细',
            description: '打开对账导出面板',
            group: '快捷操作',
            keywords: ['export', 'reconcile', '对账'],
            icon: <FileSpreadsheet size={14} strokeWidth={1.75} />,
            onSelect: () => setReconcileModalOpen(true),
          },
          {
            id: 'm-status',
            label: '查看公开服务状态页',
            description: '/status',
            group: '公开页面',
            keywords: ['status', '状态页'],
            icon: <Radio size={14} strokeWidth={1.75} />,
            onSelect: () => navigateToRoute({ area: 'status' }),
          },
          {
            id: 'm-theme-toggle',
            label: isDark ? '切换至暖纸浅色主题' : '切换至墨夜暖烛暗色主题',
            description: '立即切换明暗主题',
            group: '外观主题',
            keywords: ['theme', 'dark', 'light', '暗夜', '浅色'],
            icon: isDark ? (
              <Sun size={14} strokeWidth={1.75} />
            ) : (
              <Moon size={14} strokeWidth={1.75} />
            ),
            onSelect: () => {
              const next = toggleTheme();
              props.onToast(
                next === 'dark' ? '已切换至墨夜暖烛暗色模式' : '已切换至暖纸浅色模式',
                'info',
              );
            },
          },
          {
            id: 'm-theme-system',
            label: '主题跟随系统外观',
            description: '同步系统深浅色设置',
            group: '外观主题',
            keywords: ['system', 'auto', '跟随系统'],
            icon: <Monitor size={14} strokeWidth={1.75} />,
            onSelect: () => {
              setThemePref('system');
              props.onToast('主题已设为跟随系统', 'info');
            },
          },
        ]}
      />
    </div>
  );
}
