import { useSingleMerchant } from '../single-merchant';
import {
  Activity,
  ArrowLeft,
  BookOpen,
  Building2,
  Check,
  Copy,
  CreditCard,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  Monitor,
  Moon,
  Plus,
  Radio,
  ScrollText,
  Search,
  SlidersHorizontal,
  Sparkles,
  Store,
  Sun,
  Ticket,
  Wallet,
  Zap,
} from 'lucide-react';
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  api,
  formatApiError,
  type ApiKeyView,
  type AuthSessionUser,
  type ComplaintView,
  type CreditsSettings,
  type DesensitizedUserLogView,
  type FeatureFlagsSettings,
  type MeResponse,
  type MerchantApplicationView,
  type MerchantOnboardingMode,
  type UnlockedChannelAccessView,
  type UserLedgerItemView,
} from '../api';
import { useIsMobile } from '../hooks/useIsMobile';
import { useI18n } from '../i18n';
import {
  DEFAULT_CREDITS_SETTINGS,
  formatCreditsParts,
} from '../utils/format';
import {
  navigateToRoute,
  type UserWorkspaceNavTab,
} from '../utils/router';
import { useTheme, useUiStyle } from '../utils/theme';
import { AnnouncementBanner } from './AnnouncementBanner';
import {
  CommandPalette,
  useCommandPaletteShortcut,
  type CommandPaletteItem,
} from './CommandPalette';
import { FaqGuideDrawer } from './FaqGuideDrawer';
import { KeyConnectivityTestButton } from './KeyConnectivityTestButton';
import { LanguageToggleButton } from './LanguageToggleButton';
import { ThemeToggleButton } from './ThemeToggleButton';
import { UiStyleToggleButton } from './UiStyleToggleButton';
import { CacheInsightModal } from './cache/CacheInsightModal';
import { CashierModal } from './payments/CashierModal';
import {
  AnnouncementsDrawer,
  SEEN_ANNOUNCEMENT_STORAGE_KEY,
} from './user-workspace/AnnouncementsDrawer';
import { UserKeysTab } from './user-workspace/UserKeysTab';
import { UserLedgerTab } from './user-workspace/UserLedgerTab';
import { UserLogsTab } from './user-workspace/UserLogsTab';
import { UserModelsAndPlaygroundTab } from './user-workspace/UserModelsAndPlaygroundTab';
import { UserOverviewTab } from './user-workspace/UserOverviewTab';
import {
  UserSettingsTab,
  type UserSettingsSubTab,
} from './user-workspace/UserSettingsTab';
import { UserWorkspaceModals } from './user-workspace/UserWorkspaceModals';
import {
  SOURCE_PRESET_CARDS,
  fromSourcePreset,
  toSourcePreset,
  type LedgerFilterKind,
  type SourcePreset,
  type WorkspaceTab,
} from './user-workspace/user-workspace-helpers';

type BuyerWorkspaceTab = WorkspaceTab;

const OrgWorkspaceTab = lazy(() =>
  import('./orgs/OrgWorkspaceTab').then((m) => ({
    default: m.OrgWorkspaceTab,
  })),
);

export function UserWorkspace(props: {
  user: AuthSessionUser;
  credits?: CreditsSettings;
  featureFlags?: FeatureFlagsSettings;
  merchantOnboarding?: MerchantOnboardingMode;
  isOperatorPreview?: boolean;
  initialTab?: UserWorkspaceNavTab;
  onTabChange?: (next: UserWorkspaceNavTab) => void;
  onExitPreview?: () => void;
  onOpenMerchantWorkspace?: (merchantId?: string) => void;
  onMerchantCreated?: () => void;
  onLogout: () => Promise<void>;
  onPasswordChanged: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const single = useSingleMerchant();
  const { onToast } = props;
  const { locale, isEn, toggleLocale, t } = useI18n();
  const { isDark, toggle: toggleTheme, setPreference: setThemePref } = useTheme();
  const { setStyle: setUiStyle } = useUiStyle();
  const isMobile = useIsMobile();
  const [tab, setTab] = useState<BuyerWorkspaceTab>(
    props.initialTab ?? 'overview',
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [faqDrawerOpen, setFaqDrawerOpen] = useState(false);
  const [announcementsDrawerOpen, setAnnouncementsDrawerOpen] = useState(false);
  const [seenAnnouncementId, setSeenAnnouncementId] = useState<string | null>(
    () => {
      try {
        return window.localStorage.getItem(SEEN_ANNOUNCEMENT_STORAGE_KEY);
      } catch {
        return null;
      }
    },
  );
  const [settingsSubTab, setSettingsSubTab] =
    useState<UserSettingsSubTab>('preferences');

  useEffect(() => {
    if (props.initialTab) {
      setTab(props.initialTab);
    }
  }, [props.initialTab]);

  const togglePalette = useCallback(() => {
    setPaletteOpen((prev) => !prev);
  }, []);
  useCommandPaletteShortcut(togglePalette);

  const [me, setMe] = useState<MeResponse | null>(null);
  const [meLoading, setMeLoading] = useState(true);
  const [meError, setMeError] = useState('');

  // Keys state
  const [keys, setKeys] = useState<ApiKeyView[]>([]);
  const [keysLoading, setKeysLoading] = useState(true);
  const [mintedKey, setMintedKey] = useState<{
    id?: string;
    name: string;
    plaintext: string;
  } | null>(null);
  const [recentPlaintextKey, setRecentPlaintextKey] = useState<string | null>(
    null,
  );
  const [copiedMinted, setCopiedMinted] = useState(false);

  // Modal triggers
  const [keyModalOpen, setKeyModalOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<ApiKeyView | null>(null);
  const [rotatingKey, setRotatingKey] = useState<ApiKeyView | null>(null);
  const [deletingKey, setDeletingKey] = useState<ApiKeyView | null>(null);
  const [cacheTarget, setCacheTarget] = useState<
    { kind: 'me' } | { kind: 'key'; id: string; name: string } | null
  >(null);
  const [cacheInitialDays, setCacheInitialDays] = useState<7 | 30>(7);
  const [redeemOpen, setRedeemOpen] = useState(false);
  const [highlightedLedgerReqId, setHighlightedLedgerReqId] = useState<
    string | null
  >(null);
  const [cashierOpen, setCashierOpen] = useState(false);
  const [cashierInitial, setCashierInitial] = useState<{
    orderKind?: 'topup' | 'plan';
    planCode?: string;
    defaultTab?: 'epay' | 'stripe' | 'card_key';
  }>({});
  const openCashier = useCallback(
    (opts?: {
      orderKind?: 'topup' | 'plan';
      planCode?: string;
      defaultTab?: 'epay' | 'stripe' | 'card_key';
    }) => {
      setCashierInitial(opts ?? {});
      setCashierOpen(true);
    },
    [],
  );

  // Exclusive channel access & onboarding
  const [unlockedChannels, setUnlockedChannels] = useState<
    UnlockedChannelAccessView[]
  >([]);
  const [channelInviteOpen, setChannelInviteOpen] = useState(false);
  const [merchantApp, setMerchantApp] =
    useState<MerchantApplicationView | null>(null);
  const [merchantOnboardingMode, setMerchantOnboardingMode] =
    useState<MerchantOnboardingMode>(
      props.merchantOnboarding ??
        (props.featureFlags?.merchantSelfService ? 'approval' : 'closed'),
    );
  const [applyModalOpen, setApplyModalOpen] = useState(false);

  useEffect(() => {
    if (props.merchantOnboarding) {
      setMerchantOnboardingMode(props.merchantOnboarding);
    }
  }, [props.merchantOnboarding]);

  // Source preference saving
  const [savingSourcePref, setSavingSourcePref] = useState(false);

  // Logs state
  const [logs, setLogs] = useState<DesensitizedUserLogView[]>([]);
  const [logsTotal, setLogsTotal] = useState(0);
  const [logsPage, setLogsPage] = useState(0);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logKeyFilter, setLogKeyFilter] = useState('');
  const [logSourceFilter, setLogSourceFilter] = useState('');
  const [logOutcomeFilter, setLogOutcomeFilter] = useState('');
  const [logModelFilter, setLogModelFilter] = useState('');
  const [debouncedLogModel, setDebouncedLogModel] = useState('');
  const [logStatusGroup, setLogStatusGroup] = useState('');
  const [logMinDurationMs, setLogMinDurationMs] = useState('');
  const [logQuery, setLogQuery] = useState('');
  const [debouncedLogQuery, setDebouncedLogQuery] = useState('');
  const logsReqRef = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedLogQuery(logQuery);
      setDebouncedLogModel(logModelFilter);
    }, 300);
    return () => clearTimeout(timer);
  }, [logQuery, logModelFilter]);

  // Complaints state
  const [myComplaints, setMyComplaints] = useState<ComplaintView[]>([]);
  const [reportingLog, setReportingLog] =
    useState<DesensitizedUserLogView | null>(null);

  // Ledger state
  const [ledgerItems, setLedgerItems] = useState<UserLedgerItemView[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [ledgerPage, setLedgerPage] = useState(0);
  const [ledgerKind, setLedgerKind] = useState<LedgerFilterKind>('all');
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const ledgerReqRef = useRef(0);

  // Profile & logout state
  const [profileName, setProfileName] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const effectiveCredits =
    me?.credits ?? props.credits ?? DEFAULT_CREDITS_SETTINGS;
  const perCny = effectiveCredits.perCny > 0 ? effectiveCredits.perCny : 100;
  const unitName = effectiveCredits.unitName || '积分';

  const loadWorkspaceBase = useCallback(async (silent = false) => {
    if (!silent) {
      setMeLoading(true);
      setKeysLoading(true);
    }
    setMeError('');
    const [meRes, keysRes, compRes, accessRes, appRes] =
      await Promise.allSettled([
        api.getMe(),
        api.listMyKeys(),
        single ? { items: [] } : api.listMyComplaints(),
        api.listMyChannelAccess(),
        single ? { application: null, merchantOnboarding: 'closed' as const } : api.getMyMerchantApplication(),
      ]);

    if (compRes.status === 'fulfilled') {
      setMyComplaints(compRes.value.items);
    }

    if (accessRes.status === 'fulfilled') {
      setUnlockedChannels(
        Array.isArray(accessRes.value.channels) ? accessRes.value.channels : [],
      );
    }

    if (meRes.status === 'fulfilled') {
      setMe(meRes.value);
      setProfileName(
        meRes.value.user.displayName || meRes.value.user.username || '',
      );
      if (meRes.value.merchantApplication !== undefined) {
        setMerchantApp(meRes.value.merchantApplication);
      }
      if (meRes.value.merchantOnboarding) {
        setMerchantOnboardingMode(meRes.value.merchantOnboarding);
      }
    } else {
      setMeError(formatApiError(meRes.reason, '加载个人资料失败'));
    }

    if (appRes.status === 'fulfilled') {
      setMerchantApp(appRes.value.application);
      if (appRes.value.merchantOnboarding) {
        setMerchantOnboardingMode(appRes.value.merchantOnboarding);
      }
    }

    if (keysRes.status === 'fulfilled') {
      setKeys(keysRes.value.keys ?? []);
    }

    setMeLoading(false);
    setKeysLoading(false);
  }, [single]);

  useEffect(() => {
    void loadWorkspaceBase(false);
  }, [loadWorkspaceBase]);

  const loadMyLogs = useCallback(
    async (pageIndex: number) => {
      const reqId = ++logsReqRef.current;
      setLogsLoading(true);
      try {
        const res = await api.listMyLogs({
          limit: 30,
          offset: pageIndex * 30,
          apiKeyId: logKeyFilter || undefined,
          sourceType: logSourceFilter || undefined,
          outcome: logOutcomeFilter || undefined,
          model: debouncedLogModel.trim() || undefined,
          statusGroup: logStatusGroup || undefined,
          minDurationMs: logMinDurationMs ? Number(logMinDurationMs) : undefined,
          q: debouncedLogQuery.trim() || undefined,
        });
        if (logsReqRef.current !== reqId) return;
        setLogs(res.items ?? []);
        setLogsTotal(res.total ?? 0);
      } catch (err) {
        if (logsReqRef.current !== reqId) return;
        onToast(err instanceof Error ? err.message : '加载日志失败', 'error');
      } finally {
        if (logsReqRef.current === reqId) {
          setLogsLoading(false);
        }
      }
    },
    [
      logKeyFilter,
      logSourceFilter,
      logOutcomeFilter,
      debouncedLogModel,
      logStatusGroup,
      logMinDurationMs,
      debouncedLogQuery,
      onToast,
    ],
  );

  const loadMyLedger = useCallback(
    async (pageIndex: number, kindFilter: LedgerFilterKind) => {
      const reqId = ++ledgerReqRef.current;
      setLedgerLoading(true);
      try {
        const res = await api.listMyLedger({
          kind: kindFilter === 'all' ? undefined : kindFilter,
          limit: 30,
          offset: pageIndex * 30,
        });
        if (ledgerReqRef.current !== reqId) return;
        setLedgerItems(res.items ?? []);
        setLedgerTotal(res.total ?? 0);
      } catch (err) {
        if (ledgerReqRef.current !== reqId) return;
        onToast(err instanceof Error ? err.message : '加载流水失败', 'error');
      } finally {
        if (ledgerReqRef.current === reqId) {
          setLedgerLoading(false);
        }
      }
    },
    [onToast],
  );

  useEffect(() => {
    if (tab === 'logs') {
      void loadMyLogs(logsPage);
    }
  }, [tab, logsPage, loadMyLogs]);

  useEffect(() => {
    if (tab === 'billing') {
      void loadMyLedger(ledgerPage, ledgerKind);
    }
  }, [tab, ledgerPage, ledgerKind, loadMyLedger]);

  const currentSourcePreset = useMemo(
    () =>
      toSourcePreset(
        me?.user?.allowedSourceTypes ?? props.user.allowedSourceTypes,
      ),
    [me?.user?.allowedSourceTypes, props.user.allowedSourceTypes],
  );

  const handleSelectSourcePreset = async (next: SourcePreset) => {
    if (savingSourcePref || next === currentSourcePreset) return;
    setSavingSourcePref(true);
    try {
      const res = await api.updateMePreferences({
        allowedSourceTypes: fromSourcePreset(next),
      });
      setMe((prev) =>
        prev
          ? {
              ...prev,
              user: res.user,
              exposedModels: res.exposedModels,
            }
          : prev,
      );
      const label =
        SOURCE_PRESET_CARDS.find((c) => c.value === next)?.title ?? '来源偏好';
      props.onToast(`已切换为「${label}」`, 'success');
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '保存偏好失败',
        'error',
      );
    } finally {
      setSavingSourcePref(false);
    }
  };

  const handleToggleKey = async (k: ApiKeyView, enabled: boolean) => {
    try {
      await api.updateMyKey(k.id, { enabled });
      props.onToast(
        enabled ? `已启用 ${k.name}` : `已停用 ${k.name}`,
        'info',
      );
      await loadWorkspaceBase(true);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '操作失败', 'error');
    }
  };

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    setSavingProfile(true);
    try {
      const res = await api.updateMePreferences({
        displayName: profileName.trim(),
      });
      setMe((prev) => (prev ? { ...prev, user: res.user } : prev));
      props.onToast('昵称已更新', 'success');
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '保存失败', 'error');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleLogoutClick = async () => {
    setLoggingOut(true);
    try {
      await props.onLogout();
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '退出登录失败',
        'error',
      );
    } finally {
      setLoggingOut(false);
    }
  };

  const copyMintedKey = async () => {
    if (!mintedKey) return;
    try {
      await navigator.clipboard.writeText(mintedKey.plaintext);
      setCopiedMinted(true);
      props.onToast('密钥已复制', 'success');
      if (typeof window !== 'undefined') {
        window.setTimeout(() => setCopiedMinted(false), 1800);
      }
    } catch {
      props.onToast('复制失败，请手动选中复制', 'error');
    }
  };

  const complainedRequestIds = useMemo(
    () => new Set(myComplaints.map((c) => c.requestId)),
    [myComplaints],
  );

  const displayName =
    me?.user?.displayName || props.user.displayName || props.user.username;
  const username = me?.user?.username || props.user.username;
  const mustChangePassword =
    me?.user?.mustChangePassword ?? props.user.mustChangePassword;
  const wallet = me?.wallet ?? null;
  const usage = me?.usageSummary;
  const publicModelId = me?.publicModelId || 'deepseek-v4.1-flash';
  const exposedModels = me?.exposedModels ?? [];
  const ownedMerchantCount =
    me?.merchants?.length ?? props.user.merchantIds?.length ?? 0;
  const hasMerchant = ownedMerchantCount > 0;
  const effectiveMerchantApp = me?.merchantApplication ?? merchantApp;
  const merchantSelfServiceEnabled = !single && Boolean(
    me?.featureFlags?.merchantSelfService ??
      props.featureFlags?.merchantSelfService,
  );
  const publicMarketEnabled = !single && Boolean(
    me?.featureFlags?.publicMarket ?? props.featureFlags?.publicMarket,
  );

  const navItems = useMemo(
    () => [
      { id: 'overview' as const, label: t('nav.userTabs.overview'), icon: LayoutDashboard },
      { id: 'models' as const, label: t('nav.userTabs.models'), icon: Sparkles },
      {
        id: 'keys' as const,
        label: t('nav.userTabs.keys'),
        icon: KeyRound,
        badge: keys.length > 0 ? keys.length : undefined,
      },
      { id: 'logs' as const, label: t('nav.userTabs.logs'), icon: ScrollText },
      { id: 'billing' as const, label: t('nav.userTabs.billing'), icon: Wallet },
      { id: 'orgs' as const, label: t('nav.userTabs.orgs'), icon: Building2 },
      {
        id: 'settings' as const,
        label: t('nav.userTabs.settings'),
        icon: SlidersHorizontal,
        dot: mustChangePassword,
      },
    ],
    [keys.length, mustChangePassword, t],
  );

  const activeTabLabel =
    navItems.find((item) => item.id === tab)?.label ??
    t('nav.userWorkspaceTitle');

  const navigateTab = (
    next: BuyerWorkspaceTab,
    nextSettingsSub?: UserSettingsSubTab,
  ) => {
    setTab(next);
    setDrawerOpen(false);
    if (props.onTabChange) {
      props.onTabChange(next);
    } else {
      navigateToRoute({ area: 'user', tab: next });
    }
    if (next === 'settings' && nextSettingsSub) {
      setSettingsSubTab(nextSettingsSub);
    }
  };

  const avatarChar = (displayName || username || 'U').trim().slice(0, 1).toUpperCase();

  return (
    <div className="app-shell">
      {drawerOpen && (
        <div
          className="drawer-backdrop"
          onClick={() => setDrawerOpen(false)}
        />
      )}

      <aside className={`sidebar ${drawerOpen ? 'open' : ''}`}>
        <div className="brand">
          <span className="brand-mark">
            <Zap size={16} strokeWidth={2} />
          </span>
          <div>
            <div className="brand-title">Flash Studio</div>
            <div className="brand-sub">{t('nav.userWorkspaceTitle')}</div>
          </div>
        </div>

        <div className="sidebar-quickbar">
          <button
            type="button"
            className="cmdk-trigger-btn"
            onClick={() => {
              setDrawerOpen(false);
              setPaletteOpen(true);
            }}
            aria-label={t('nav.actions.commandPalette')}
          >
            <span className="cmdk-trigger-left">
              <Search size={13} strokeWidth={1.8} />
              <span>{t('nav.actions.commandPalette')}</span>
            </span>
            <kbd className="cmdk-kbd">⌘K</kbd>
          </button>
        </div>

        <nav className="nav-list" aria-label={t('nav.userWorkspaceTitle')}>
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${tab === item.id ? 'active' : ''}`}
                onClick={() => navigateTab(item.id)}
              >
                <span className="nav-item-left">
                  <Icon size={16} strokeWidth={1.7} />
                  <span>{item.label}</span>
                </span>
                {item.badge !== undefined && item.badge > 0 && (
                  <span className="nav-badge">{item.badge}</span>
                )}
                {item.dot && (
                  <span
                    className="pulse-dot dot-warn"
                    aria-label="需要修改初始密码"
                  />
                )}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <button
            type="button"
            className="nav-item"
            onClick={() => {
              setDrawerOpen(false);
              setFaqDrawerOpen(true);
            }}
          >
            <span className="nav-item-left">
              <BookOpen size={16} strokeWidth={1.7} />
              <span>{t('nav.actions.faqDrawer')}</span>
            </span>
          </button>

          <a
            href="/status"
            target="_blank"
            rel="noreferrer"
            className="nav-item"
            style={{ textDecoration: 'none' }}
          >
            <span className="nav-item-left">
              <Activity size={16} strokeWidth={1.7} />
              <span>{t('nav.actions.publicStatus')}</span>
            </span>
          </a>

          <button
            type="button"
            className="ws-sidebar-account"
            onClick={() => navigateTab('billing')}
            title={t('nav.userTabs.billing')}
          >
            <span className="ws-sidebar-avatar">{avatarChar}</span>
            <div className="ws-sidebar-user">
              <div className="ws-sidebar-name">{displayName}</div>
              <div className="ws-sidebar-sub tabular">
                {wallet
                  ? wallet.spendableCny !== null
                    ? formatCreditsParts(wallet.spendableCny, effectiveCredits)
                        .primary
                    : t('common.unlimited')
                  : `@${username}`}
              </div>
            </div>
          </button>

          {hasMerchant && merchantSelfServiceEnabled && (
            <button
              type="button"
              className="nav-item"
              onClick={() => {
                setDrawerOpen(false);
                props.onOpenMerchantWorkspace?.(
                  me?.merchants?.[0]?.id ?? props.user.merchantIds?.[0],
                );
              }}
            >
              <span className="nav-item-left">
                <Store size={16} strokeWidth={1.7} />
                <span>{t('nav.actions.merchantWorkspace')}</span>
              </span>
            </button>
          )}
          {props.isOperatorPreview && props.onExitPreview && (
            <button
              type="button"
              className="nav-item"
              onClick={() => {
                setDrawerOpen(false);
                props.onExitPreview?.();
              }}
            >
              <span className="nav-item-left">
                <ArrowLeft size={16} strokeWidth={1.7} />
                <span>{t('nav.actions.backToOperator')}</span>
              </span>
            </button>
          )}
          {!props.isOperatorPreview && (
            <button
              type="button"
              className="nav-item"
              onClick={() => void handleLogoutClick()}
              disabled={loggingOut}
            >
              <span className="nav-item-left">
                {loggingOut ? (
                  <span className="spinner" />
                ) : (
                  <LogOut size={16} strokeWidth={1.7} />
                )}
                <span>{t('nav.actions.logout')}</span>
              </span>
            </button>
          )}
          <div className="sidebar-prefs">
            <LanguageToggleButton size="compact" />
            <UiStyleToggleButton variant="icon" />
            <ThemeToggleButton variant="icon" />
          </div>
        </div>
      </aside>

      <div className="main-wrap">
        <header className="mobile-topbar">
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => setDrawerOpen(true)}
            aria-label={t('nav.userWorkspaceTitle')}
          >
            <Menu size={20} strokeWidth={1.75} />
          </button>
          <span style={{ fontWeight: 600, fontSize: 15 }}>{activeTabLabel}</span>
          <div className="mobile-topbar-actions">
            <LanguageToggleButton size="compact" />
            <UiStyleToggleButton variant="icon" />
            <ThemeToggleButton variant="icon" />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setEditingKey(null);
                setKeyModalOpen(true);
              }}
            >
              <Plus size={14} strokeWidth={2} />
              Key
            </button>
          </div>
        </header>

        <main className="main-content ws-sidebar-main page-view">
          <AnnouncementBanner
            announcement={me?.announcement ?? null}
            lowBalanceAlert={me?.alerts ?? null}
            unitName={unitName}
            isMobile={isMobile}
            onOpenRedeem={() => setRedeemOpen(true)}
            onOpenAlertSettings={() => navigateTab('settings', 'preferences')}
            onOpenHistory={() => setAnnouncementsDrawerOpen(true)}
          />

          {mustChangePassword && (
            <div
              className="inline-warn-note"
              style={{
                marginTop: 0,
                marginBottom: 16,
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <span>当前使用的是初始密码，建议尽快更新密码保障账户安全。</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => navigateTab('settings', 'security')}
              >
                前往修改
              </button>
            </div>
          )}

          {mintedKey && (
            <div className="minted-key-banner">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                  已签发「{mintedKey.name}」（明文仅展示一次，已自动填入一键接入命令）
                </div>
                <code
                  className="mono"
                  style={{
                    display: 'block',
                    marginTop: 4,
                    fontSize: 12.5,
                    wordBreak: 'break-all',
                  }}
                >
                  {mintedKey.plaintext}
                </code>
              </div>
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void copyMintedKey()}
                >
                  {copiedMinted ? (
                    <Check size={13} strokeWidth={2} />
                  ) : (
                    <Copy size={13} strokeWidth={1.7} />
                  )}
                  复制密钥
                </button>
                {mintedKey.id && (
                  <KeyConnectivityTestButton
                    keyId={mintedKey.id}
                    keyName={mintedKey.name}
                    mode="user"
                    onToast={props.onToast}
                  />
                )}
                {tab !== 'keys' && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => navigateTab('keys')}
                  >
                    去一键接入
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setMintedKey(null)}
                >
                  收起
                </button>
              </div>
            </div>
          )}

          {tab === 'overview' && (
            <UserOverviewTab
              displayName={displayName}
              me={me}
              meLoading={meLoading}
              meError={meError}
              wallet={wallet}
              usage={usage}
              effectiveCredits={effectiveCredits}
              unitName={unitName}
              isMobile={isMobile}
              currentSourcePreset={currentSourcePreset}
              exposedModels={exposedModels}
              keys={keys}
              unlockedChannels={unlockedChannels}
              hasMerchant={hasMerchant}
              merchantSelfServiceEnabled={merchantSelfServiceEnabled}
              publicMarketEnabled={publicMarketEnabled}
              merchantOnboardingMode={merchantOnboardingMode}
              effectiveMerchantApp={effectiveMerchantApp}
              onReloadBase={() => void loadWorkspaceBase(false)}
              onOpenCreateKeyModal={() => {
                setEditingKey(null);
                setKeyModalOpen(true);
              }}
              onOpenRedeemModal={() => setRedeemOpen(true)}
              onOpenCashier={openCashier}
              onOpenChannelInviteModal={() => setChannelInviteOpen(true)}
              onOpenApplyModal={() => setApplyModalOpen(true)}
              onOpenAnnouncements={() => setAnnouncementsDrawerOpen(true)}
              hasUnreadAnnouncement={Boolean(
                me?.announcement?.id &&
                  me.announcement.id !== seenAnnouncementId,
              )}
              announcementCount={
                me?.announcements?.length ?? (me?.announcement ? 1 : 0)
              }
              onOpenCache={(days) => {
                setCacheInitialDays(days ?? 7);
                setCacheTarget({ kind: 'me' });
              }}
              onNavigateTab={(nextTab) => navigateTab(nextTab)}
            />
          )}

          {tab === 'models' && (
            <UserModelsAndPlaygroundTab
              keys={keys}
              exposedModels={exposedModels}
              publicModelId={publicModelId}
              effectiveCredits={effectiveCredits}
              unitName={unitName}
              isMobile={isMobile}
              onKeyMinted={(minted) => {
                setMintedKey(minted);
                setRecentPlaintextKey(minted.plaintext);
              }}
              onReloadBase={() => void loadWorkspaceBase(true)}
              onViewLedgerForRequest={(reqId) => {
                setHighlightedLedgerReqId(reqId);
                setLedgerKind('all');
                setLedgerPage(0);
                navigateTab('billing');
                void loadMyLedger(0, 'all');
              }}
              onToast={props.onToast}
            />
          )}

          {tab === 'keys' && (
            <UserKeysTab
              keys={keys}
              keysLoading={keysLoading}
              isMobile={isMobile}
              effectiveCredits={effectiveCredits}
              publicModelId={publicModelId}
              exposedModels={exposedModels}
              recentPlaintextKey={recentPlaintextKey}
              onOpenCreateKeyModal={() => {
                setEditingKey(null);
                setKeyModalOpen(true);
              }}
              onOpenEditKeyModal={(k) => {
                setEditingKey(k);
                setKeyModalOpen(true);
              }}
              onRotateKey={(k) => setRotatingKey(k)}
              onToggleKey={(k, enabled) => void handleToggleKey(k, enabled)}
              onDeleteKey={(k) => setDeletingKey(k)}
              onOpenCache={(k) => {
                setCacheInitialDays(7);
                setCacheTarget({ kind: 'key', id: k.id, name: k.name });
              }}
              onToast={props.onToast}
            />
          )}

          {tab === 'logs' && (
            <UserLogsTab
              keys={keys}
              logs={logs}
              logsTotal={logsTotal}
              logsPage={logsPage}
              logsLoading={logsLoading}
              isMobile={isMobile}
              effectiveCredits={effectiveCredits}
              unitName={unitName}
              logKeyFilter={logKeyFilter}
              onLogKeyFilterChange={(val) => {
                setLogKeyFilter(val);
                setLogsPage(0);
              }}
              logSourceFilter={logSourceFilter}
              onLogSourceFilterChange={(val) => {
                setLogSourceFilter(val);
                setLogsPage(0);
              }}
              logOutcomeFilter={logOutcomeFilter}
              onLogOutcomeFilterChange={(val) => {
                setLogOutcomeFilter(val);
                setLogsPage(0);
              }}
              logModelFilter={logModelFilter}
              onLogModelFilterChange={(val) => {
                setLogModelFilter(val);
                setLogsPage(0);
              }}
              logStatusGroup={logStatusGroup}
              onLogStatusGroupChange={(val) => {
                setLogStatusGroup(val);
                setLogsPage(0);
              }}
              logMinDurationMs={logMinDurationMs}
              onLogMinDurationMsChange={(val) => {
                setLogMinDurationMs(val);
                setLogsPage(0);
              }}
              logQuery={logQuery}
              onLogQueryChange={(val) => {
                setLogQuery(val);
                setLogsPage(0);
              }}
              onPageChange={setLogsPage}
              onRefresh={() => void loadMyLogs(logsPage)}
              myComplaints={myComplaints}
              complainedRequestIds={complainedRequestIds}
              onOpenReportModal={(log) => setReportingLog(log)}
              onNavigateTab={(nextTab) => navigateTab(nextTab)}
              onToast={props.onToast}
            />
          )}

          {tab === 'billing' && (
            <UserLedgerTab
              wallet={wallet}
              ledgerItems={ledgerItems}
              ledgerTotal={ledgerTotal}
              ledgerPage={ledgerPage}
              ledgerKind={ledgerKind}
              ledgerLoading={ledgerLoading}
              isMobile={isMobile}
              effectiveCredits={effectiveCredits}
              unitName={unitName}
              onChangeKind={(k) => {
                setLedgerKind(k);
                setLedgerPage(0);
              }}
              onChangePage={setLedgerPage}
              highlightedRequestId={highlightedLedgerReqId}
              onClearHighlightedRequest={() => setHighlightedLedgerReqId(null)}
              onOpenRedeemModal={() => setRedeemOpen(true)}
              onOpenCashier={openCashier}
              onToast={props.onToast}
            />
          )}

          {tab === 'orgs' && (
            <Suspense
              fallback={
                <div className="org-ws-root" aria-busy="true">
                  <div className="skeleton" style={{ height: 180 }} />
                </div>
              }
            >
              <OrgWorkspaceTab
                currentUserId={me?.user?.id ?? props.user.id}
                currentUserRole={me?.user?.role ?? props.user.role}
                effectiveCredits={effectiveCredits}
                isMobile={isMobile}
                locale={locale}
                onToast={props.onToast}
                onWalletBalanceChanged={() => {
                  void loadWorkspaceBase(true);
                  void loadMyLedger(0, ledgerKind);
                }}
              />
            </Suspense>
          )}

          {tab === 'settings' && (
            <UserSettingsTab
              initialSubTab={settingsSubTab}
              currentSourcePreset={currentSourcePreset}
              savingSourcePref={savingSourcePref}
              onSelectSourcePreset={(preset) =>
                void handleSelectSourcePreset(preset)
              }
              alerts={me?.alerts ?? null}
              privacyRedactionEnabled={Boolean(me?.privacyRedactionEnabled)}
              exposedModels={exposedModels}
              unitName={unitName}
              profileName={profileName}
              onProfileNameChange={setProfileName}
              savingProfile={savingProfile}
              onSaveProfile={(e) => void handleSaveProfile(e)}
              userEmail={me?.user?.email ?? props.user.email ?? null}
              emailVerified={
                me?.user?.emailVerified ?? props.user.emailVerified ?? false
              }
              hasPassword={
                me?.user?.hasPassword ?? props.user.hasPassword ?? true
              }
              onPasswordChanged={props.onPasswordChanged}
              onReloadBase={() => void loadWorkspaceBase(true)}
              onToast={props.onToast}
            />
          )}
        </main>
      </div>

      <CacheInsightModal
        open={cacheTarget !== null}
        onClose={() => setCacheTarget(null)}
        title={
          cacheTarget?.kind === 'key'
            ? `子 Key 缓存 · ${cacheTarget.name}`
            : '我的缓存明细'
        }
        subtitle={
          cacheTarget?.kind === 'key'
            ? '该子 Key 的缓存命中率与模型拆解'
            : '缓存命中率、缓存读量与子 Key / 模型拆解'
        }
        backLabel="返回我的缓存"
        initialDays={cacheInitialDays}
        load={(days) =>
          cacheTarget?.kind === 'key'
            ? api.getMyKeyCache(cacheTarget.id, days)
            : api.getMyCache(days)
        }
        loadKey={(keyId, days) => api.getMyKeyCache(keyId, days)}
      />

      <CashierModal
        open={cashierOpen}
        onClose={() => setCashierOpen(false)}
        defaultTab={cashierInitial.defaultTab}
        initialOrderKind={cashierInitial.orderKind}
        initialPlanCode={cashierInitial.planCode}
        onBalanceUpdated={() => {
          void loadWorkspaceBase(true);
          if (tab === 'billing') {
            void loadMyLedger(0, ledgerKind);
          }
        }}
      />

      <UserWorkspaceModals
        effectiveCredits={effectiveCredits}
        unitName={unitName}
        perCny={perCny}
        exposedModels={exposedModels}
        redeemOpen={redeemOpen}
        onCloseRedeem={() => setRedeemOpen(false)}
        onRedeemed={(wasCredits) => {
          void loadWorkspaceBase(true);
          if (wasCredits && tab === 'billing') {
            void loadMyLedger(0, ledgerKind);
          }
        }}
        keyModalOpen={keyModalOpen}
        editingKey={editingKey}
        onCloseKeyModal={() => setKeyModalOpen(false)}
        onKeyMinted={(minted) => {
          setMintedKey(minted);
          setRecentPlaintextKey(minted.plaintext);
        }}
        rotatingKey={rotatingKey}
        onCloseRotateKey={() => setRotatingKey(null)}
        deletingKey={deletingKey}
        onCloseDeleteKey={() => setDeletingKey(null)}
        reportingLog={reportingLog}
        onCloseReportingLog={() => setReportingLog(null)}
        onComplaintCreated={(complaint) =>
          setMyComplaints((prev) => [complaint, ...prev])
        }
        channelInviteOpen={channelInviteOpen}
        onCloseChannelInvite={() => setChannelInviteOpen(false)}
        applyModalOpen={applyModalOpen}
        onCloseApplyModal={() => setApplyModalOpen(false)}
        merchantOnboardingMode={merchantOnboardingMode}
        effectiveMerchantApp={effectiveMerchantApp}
        onApplicationSubmitted={setMerchantApp}
        onMerchantAutoApproved={(merchantId) => {
          props.onMerchantCreated?.();
          props.onOpenMerchantWorkspace?.(merchantId);
        }}
        onReloadBase={() => void loadWorkspaceBase(true)}
        onToast={props.onToast}
      />
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        items={[
          {
            id: 'u-faq',
            label: '打开文档 & FAQ 排障抽屉',
            description: '客户端接入指南、高频报错人话排查与省钱技巧',
            group: '快捷操作',
            keywords: ['faq', 'help', '文档', '排障', '报错'],
            icon: <BookOpen size={14} strokeWidth={1.75} />,
            onSelect: () => setFaqDrawerOpen(true),
          },
          {
            id: 'u-overview',
            label: '前往概览',
            description: '/app/user/overview · 钱包余额与使用趋势',
            group: '工作台导航',
            keywords: ['overview', '首页', '概览'],
            icon: <LayoutDashboard size={14} strokeWidth={1.75} />,
            onSelect: () => navigateTab('overview'),
          },
          {
            id: 'u-models',
            label: '前往模型与试玩',
            description: '/app/user/models · 模型目录与多模态试玩',
            group: '工作台导航',
            keywords: ['models', 'playground', '模型', '试玩'],
            icon: <Sparkles size={14} strokeWidth={1.75} />,
            onSelect: () => navigateTab('models'),
          },
          {
            id: 'u-keys',
            label: '前往 Key 与接入',
            description: '/app/user/keys · 子 Key 与一键接入命令',
            group: '工作台导航',
            keywords: ['keys', 'apikey', '接入'],
            icon: <KeyRound size={14} strokeWidth={1.75} />,
            onSelect: () => navigateTab('keys'),
          },
          {
            id: 'u-logs',
            label: '前往调用日志',
            description: '/app/user/logs · 查询请求耗时与状态',
            group: '工作台导航',
            keywords: ['logs', '日志'],
            icon: <ScrollText size={14} strokeWidth={1.75} />,
            onSelect: () => navigateTab('logs'),
          },
          {
            id: 'u-billing',
            label: '前往账单流水',
            description: '/app/user/billing · 消费与充值明细',
            group: '工作台导航',
            keywords: ['billing', 'ledger', '账单', '流水'],
            icon: <Wallet size={14} strokeWidth={1.75} />,
            onSelect: () => navigateTab('billing'),
          },
          {
            id: 'u-orgs',
            label: isEn ? 'Go to Team Space' : '前往团队空间',
            description: isEn
              ? '/app/user/orgs · Team budgets, BYOK & financial exports'
              : '/app/user/orgs · 团队三层预算、BYOK 自带密钥与财务对账',
            group: isEn ? 'Workspace' : '工作台导航',
            keywords: ['orgs', 'org', 'team', 'byok', '团队', '团队空间', '预算'],
            icon: <Building2 size={14} strokeWidth={1.75} />,
            onSelect: () => navigateTab('orgs'),
          },
          {
            id: 'u-settings',
            label: '前往偏好与安全',
            description: '/app/user/settings · 来源偏好、邮箱与两步验证',
            group: '工作台导航',
            keywords: ['settings', 'security', '偏好', '安全'],
            icon: <SlidersHorizontal size={14} strokeWidth={1.75} />,
            onSelect: () => navigateTab('settings'),
          },
          {
            id: 'u-new-key',
            label: '新建子 Key',
            description: '签发新的 API 访问密钥',
            group: '快捷操作',
            keywords: ['create', 'key', '新建密钥'],
            icon: <Plus size={14} strokeWidth={1.8} />,
            onSelect: () => {
              setEditingKey(null);
              setKeyModalOpen(true);
            },
          },
          {
            id: 'u-cashier',
            label: '打开在线收银台（支付宝 / 微信 / Stripe / 卡密）',
            description: '充值永久按量积分或开通 Coding 周期月卡',
            group: '快捷操作',
            keywords: ['cashier', 'pay', 'topup', 'stripe', 'epay', '充值', '收银台', '月卡'],
            icon: <CreditCard size={14} strokeWidth={1.75} />,
            onSelect: () => openCashier(),
          },
          {
            id: 'u-redeem',
            label: '兑换充值码',
            description: '输入兑换码为钱包充值积分',
            group: '快捷操作',
            keywords: ['redeem', 'recharge', '充值', '兑换'],
            icon: <Ticket size={14} strokeWidth={1.75} />,
            onSelect: () => setRedeemOpen(true),
          },
          ...(hasMerchant && merchantSelfServiceEnabled
            ? [
                {
                  id: 'u-merchant',
                  label: '进入商家工作台',
                  description: '/app/merchant/overview',
                  group: '快捷操作',
                  keywords: ['merchant', '商家'],
                  icon: <Store size={14} strokeWidth={1.75} />,
                  onSelect: () =>
                    props.onOpenMerchantWorkspace?.(
                      me?.merchants?.[0]?.id ?? props.user.merchantIds?.[0],
                    ),
                } satisfies CommandPaletteItem,
              ]
            : []),
          ...(props.isOperatorPreview && props.onExitPreview
            ? [
                {
                  id: 'u-exit-preview',
                  label: '返回运营后台',
                  description: '/app/overview',
                  group: '快捷操作',
                  keywords: ['operator', 'admin', '运营后台'],
                  icon: <ArrowLeft size={14} strokeWidth={1.75} />,
                  onSelect: () => props.onExitPreview?.(),
                } satisfies CommandPaletteItem,
              ]
            : []),
          {
            id: 'u-status',
            label: '查看公开服务状态页',
            description: '/status · 实时节点可用性',
            group: '公开页面',
            keywords: ['status', '状态页'],
            icon: <Radio size={14} strokeWidth={1.75} />,
            onSelect: () => navigateToRoute({ area: 'status' }),
          },
          {
            id: 'u-lang-toggle',
            label: t('admin.commandPalette.toggleLanguage'),
            description: isEn ? 'Switch to 简体中文' : 'Switch to English',
            group: t('nav.groups.shortcuts'),
            keywords: ['language', 'lang', 'en', 'zh', '语言', '英文', '中文'],
            icon: <Sparkles size={14} strokeWidth={1.75} />,
            onSelect: () => {
              const next = toggleLocale();
              props.onToast(
                next === 'en' ? 'Switched to English' : '已切换为简体中文',
                'info',
              );
            },
          },
          {
            id: 'u-theme-toggle',
            label: isDark
              ? t('nav.actions.themeToLight')
              : t('nav.actions.themeToDark'),
            description: isEn ? 'Toggle light / dark theme' : '立即切换明暗主题',
            group: isEn ? 'Appearance' : '外观主题',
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
            id: 'u-announcements',
            label: isEn ? 'Platform Announcements & History' : '查看平台公告与历史记录',
            description: isEn
              ? 'Read the latest active announcement and archived platform notices'
              : '查看最新生效公告、维护排期与历史归档通知',
            group: isEn ? 'Quick Actions' : '快捷操作',
            keywords: ['announcement', 'notice', 'history', '公告', '通知', '历史'],
            icon: <Megaphone size={14} strokeWidth={1.75} />,
            onSelect: () => setAnnouncementsDrawerOpen(true),
          },
          {
            id: 'u-style-editorial',
            label: t('nav.actions.uiStyleToEditorial'),
            description: t('nav.actions.uiStyleEditorialDesc'),
            group: isEn ? 'Appearance' : '外观主题',
            keywords: ['style', 'editorial', '暖纸', '书阁', '风格'],
            icon: <Sparkles size={14} strokeWidth={1.75} />,
            onSelect: () => {
              setUiStyle('editorial');
              props.onToast('已切换至暖纸书阁设计语言', 'info');
            },
          },
          {
            id: 'u-style-neumorphic',
            label: t('nav.actions.uiStyleToNeumorphic'),
            description: t('nav.actions.uiStyleNeumorphicDesc'),
            group: isEn ? 'Appearance' : '外观主题',
            keywords: ['style', 'neumorphic', '新拟态', '浅色', '柔瓷', '风格'],
            icon: <Sparkles size={14} strokeWidth={1.75} />,
            onSelect: () => {
              setUiStyle('neumorphic');
              props.onToast('已切换至新拟态浅色设计语言', 'info');
            },
          },
          {
            id: 'u-style-cyber',
            label: t('nav.actions.uiStyleToCyber'),
            description: t('nav.actions.uiStyleCyberDesc'),
            group: isEn ? 'Appearance' : '外观主题',
            keywords: ['style', 'cyber', '赛博', '终端', '浅色', '风格'],
            icon: <Sparkles size={14} strokeWidth={1.75} />,
            onSelect: () => {
              setUiStyle('cyber');
              props.onToast('已切换至赛博终端浅色设计语言', 'info');
            },
          },
          {
            id: 'u-style-swiss',
            label: t('nav.actions.uiStyleToSwiss'),
            description: t('nav.actions.uiStyleSwissDesc'),
            group: isEn ? 'Appearance' : '外观主题',
            keywords: ['style', 'swiss', '终端工业', '瑞士', '风格'],
            icon: <Sparkles size={14} strokeWidth={1.75} />,
            onSelect: () => {
              setUiStyle('swiss');
              props.onToast('已切换至终端工业设计语言', 'info');
            },
          },
          {
            id: 'u-theme-system',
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

      <FaqGuideDrawer
        open={faqDrawerOpen}
        onClose={() => setFaqDrawerOpen(false)}
        onNavigateTab={(nextTab) => navigateTab(nextTab)}
        onToast={props.onToast}
      />

      <AnnouncementsDrawer
        open={announcementsDrawerOpen}
        onClose={() => setAnnouncementsDrawerOpen(false)}
        initialActive={me?.announcement ?? null}
        initialItems={me?.announcements ?? []}
        onSeenLatest={(id) => setSeenAnnouncementId(id)}
      />
    </div>
  );
}
