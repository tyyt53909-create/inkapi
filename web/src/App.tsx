import { SingleMerchantContext } from './single-merchant';
import {
  Activity,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Store,
  Users,
  WifiOff,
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
  type ApiKeyView,
  type AuthStatus,
  type ChannelPreset,
  type ChannelView,
  type CreditsSettings,
  type HealthStatus,
  type MemberView,
  type MerchantView,
  type OverviewStats,
} from './api';
import {
  CommandPalette,
  useCommandPaletteShortcut,
} from './components/CommandPalette';
import { LanguageToggleButton } from './components/LanguageToggleButton';
import { LoginView } from './components/LoginView';
import { buildOperatorCommandItems } from './components/operator-commands';
import { StatusRouteMount } from './components/StatusRouteMount';
import { OperatorSupportDock } from './components/support/SupportChatWidget';
import { ThemeToggleButton } from './components/ThemeToggleButton';
import { UiStyleToggleButton } from './components/UiStyleToggleButton';
import {
  ToastBanner,
  type ToastMessage,
} from './components/UiPrimitives';
import { useI18n } from './i18n';
import type { LogFilterPreset } from './pages/LogsPage';
import { DEFAULT_CREDITS_SETTINGS } from './utils/format';
import {
  useAppRoute,
  type AppRoute,
  type MerchantWorkspaceNavTab,
  type OperatorNavTab,
  type UserWorkspaceNavTab,
} from './utils/router';
import { useTheme } from './utils/theme';

export { LoginView };

const QuotaLookupPage = lazy(() =>
  import('./pages/QuotaLookupPage').then((m) => ({
    default: m.QuotaLookupPage,
  })),
);
const PricingPage = lazy(() =>
  import('./pages/PricingPage').then((m) => ({
    default: m.PricingPage,
  })),
);
const OverviewPage = lazy(() =>
  import('./pages/OverviewPage').then((m) => ({ default: m.OverviewPage })),
);
const ChannelsPage = lazy(() =>
  import('./pages/ChannelsPage').then((m) => ({ default: m.ChannelsPage })),
);
const KeysPage = lazy(() =>
  import('./pages/KeysPage').then((m) => ({ default: m.KeysPage })),
);
const LogsPage = lazy(() =>
  import('./pages/LogsPage').then((m) => ({ default: m.LogsPage })),
);
const AccountsPage = lazy(() =>
  import('./pages/AccountsPage').then((m) => ({ default: m.AccountsPage })),
);
const VerificationPage = lazy(() =>
  import('./pages/VerificationPage').then((m) => ({
    default: m.VerificationPage,
  })),
);
const UserWorkspace = lazy(() =>
  import('./components/UserWorkspace').then((m) => ({
    default: m.UserWorkspace,
  })),
);
const MerchantWorkspace = lazy(() =>
  import('./components/MerchantWorkspace').then((m) => ({
    default: m.MerchantWorkspace,
  })),
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({
    default: m.SettingsModal,
  })),
);
const PlaygroundModal = lazy(() =>
  import('./components/PlaygroundModal').then((m) => ({
    default: m.PlaygroundModal,
  })),
);
const ChannelModal = lazy(() =>
  import('./components/ChannelModal').then((m) => ({
    default: m.ChannelModal,
  })),
);

function QuotaPageFallback() {
  return (
    <div className="login-shell" aria-busy="true" aria-label="页面加载中">
      <div
        className="skeleton"
        style={{ width: 420, maxWidth: '100%', height: 220 }}
      />
    </div>
  );
}

function PageLoadingFallback() {
  return (
    <div className="page-view" aria-busy="true" aria-label="页面加载中">
      <div className="page-header">
        <div
          className="skeleton"
          style={{ width: 140, height: 28, borderRadius: 8 }}
        />
      </div>
      <div className="skeleton" style={{ height: 180 }} />
    </div>
  );
}

function ModalLoadingFallback() {
  return (
    <div className="modal-backdrop" aria-busy="true" aria-label="弹窗加载中">
      <div
        className="modal-panel sm"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: 112,
        }}
      >
        <span className="spinner" />
      </div>
    </div>
  );
}

type NavTab = OperatorNavTab;

const TAB_TITLE: Record<NavTab, string> = {
  overview: '总览',
  channels: '渠道池',
  keys: '子 Key 与接入',
  logs: '请求日志',
  verification: '验货与信誉',
  accounts: '账号与商家',
};

export function App() {
  const { route, navigateRoute } = useAppRoute();

  if (route.area === 'quota') {
    return (
      <Suspense fallback={<QuotaPageFallback />}>
        <QuotaLookupPage />
      </Suspense>
    );
  }

  if (route.area === 'status') {
    return <StatusRouteMount />;
  }

  if (route.area === 'pricing') {
    return (
      <Suspense fallback={<QuotaPageFallback />}>
        <PricingPage />
      </Suspense>
    );
  }

  return (
    <SingleMerchantContext.Provider value={true}>
      <AdminConsoleApp route={route} navigateRoute={navigateRoute} />
    </SingleMerchantContext.Provider>
  );
}

function AdminConsoleApp(props: {
  route: Exclude<
    AppRoute,
    { area: 'quota' } | { area: 'status' } | { area: 'pricing' }
  >;
  navigateRoute: (route: AppRoute, options?: { replace?: boolean }) => void;
}) {
  const { route, navigateRoute } = props;
  const { isEn, toggleLocale, t } = useI18n();
  const { isDark, toggle: toggleTheme, setPreference: setThemePref } = useTheme();
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [connError, setConnError] = useState('');
  const [retryingConn, setRetryingConn] = useState(false);

  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [loginUsername, setLoginUsername] = useState('');
  const [loginPwd, setLoginPwd] = useState('');
  const [loginErr, setLoginErr] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [need2fa, setNeed2fa] = useState(false);
  const [loginChallengeId, setLoginChallengeId] = useState('');
  const [totpCode, setTotpCode] = useState('');

  const [tab, setTab] = useState<NavTab>(() =>
    route.area === 'operator' ? route.tab : 'overview',
  );
  const [portalOverride, setPortalOverride] = useState<
    'none' | 'user' | 'merchant'
  >(() =>
    route.area === 'user'
      ? 'user'
      : route.area === 'merchant'
        ? 'merchant'
        : 'none',
  );
  const [userRouteTab, setUserRouteTab] = useState<UserWorkspaceNavTab>(() =>
    route.area === 'user' ? route.tab : 'overview',
  );
  const [merchantRouteTab, setMerchantRouteTab] =
    useState<MerchantWorkspaceNavTab>(() =>
      route.area === 'merchant' ? route.tab : 'overview',
    );
  const [selectedMerchantId, setSelectedMerchantId] = useState<
    string | undefined
  >(undefined);
  const [logPreset, setLogPreset] = useState<LogFilterPreset | undefined>(
    undefined,
  );
  const [detectorChannelId, setDetectorChannelId] = useState<string | null>(
    null,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [playgroundOpen, setPlaygroundOpen] = useState(false);
  const [quickChannelOpen, setQuickChannelOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const [stats, setStats] = useState<OverviewStats | null>(null);
  const [channels, setChannels] = useState<ChannelView[]>([]);
  const [presets, setPresets] = useState<ChannelPreset[]>([]);
  const [keys, setKeys] = useState<ApiKeyView[]>([]);
  const [members, setMembers] = useState<MemberView[]>([]);
  const [merchants, setMerchants] = useState<MerchantView[]>([]);
  const [publicModelId, setPublicModelId] = useState('deepseek-v4.1-flash');
  const [globalKeyDailyCostCny, setGlobalKeyDailyCostCny] = useState<
    number | null
  >(null);
  const [exposeUpstreamPoolByDefault, setExposeUpstreamPoolByDefault] =
    useState(true);
  const [creditsSettings, setCreditsSettings] = useState<CreditsSettings>(
    DEFAULT_CREDITS_SETTINGS,
  );
  const [platformCommissionRate, setPlatformCommissionRate] = useState(0);
  const [exposedModels, setExposedModels] = useState<string[]>([]);
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [healthOffline, setHealthOffline] = useState(false);

  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const pollingInFlightRef = useRef(false);

  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimer = useRef<number | null>(null);
  const authEpochRef = useRef(0);
  const operatorAbortRef = useRef<AbortController | null>(null);
  const isOperatorRef = useRef(false);
  isOperatorRef.current = Boolean(
    auth?.authenticated && auth.user?.role !== 'user',
  );

  const resetAuthEpoch = useCallback(() => {
    authEpochRef.current += 1;
    if (operatorAbortRef.current) {
      operatorAbortRef.current.abort();
      operatorAbortRef.current = null;
    }
    if (toastTimer.current && typeof window !== 'undefined') {
      window.clearTimeout(toastTimer.current);
      toastTimer.current = null;
    }
    setToast(null);
  }, []);

  const showToast = useCallback(
    (text: string, tone: 'success' | 'error' | 'info' = 'info') => {
      if (!isOperatorRef.current && text.includes('请先登录管理控制台')) {
        return;
      }
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
      setToast({ id: Date.now(), text, tone });
      toastTimer.current = window.setTimeout(() => setToast(null), 2600);
    },
    [],
  );

  const refreshHealth = useCallback(async () => {
    const epoch = authEpochRef.current;
    try {
      const h = await api.getHealth();
      if (epoch !== authEpochRef.current) return;
      setHealth(h);
      setHealthOffline(false);
    } catch {
      if (epoch !== authEpochRef.current) return;
      setHealthOffline(true);
    }
  }, []);

  const refreshExposedModels = useCallback(async () => {
    const epoch = authEpochRef.current;
    try {
      const modelsRes = await api.getPlaygroundModels();
      if (epoch !== authEpochRef.current) return;
      setExposedModels(modelsRes.models);
    } catch {
      // Keep previous exposed models silently
    }
  }, []);

  const refreshOverview = useCallback(
    async (silent = false) => {
      const epoch = authEpochRef.current;
      if (!silent) setRefreshing(true);
      try {
        const ov = await api.getOverview();
        if (epoch !== authEpochRef.current) return;
        setStats(ov);
        setHealthOffline(false);
      } catch (err) {
        if (epoch !== authEpochRef.current) return;
        if (!silent) {
          showToast(err instanceof Error ? err.message : '数据加载失败', 'error');
        }
      } finally {
        if (!silent && epoch === authEpochRef.current) setRefreshing(false);
      }
    },
    [showToast],
  );

  const refreshChannels = useCallback(
    async (silent = false) => {
      const epoch = authEpochRef.current;
      if (!silent) setRefreshing(true);
      try {
        const chs = await api.listChannels();
        if (epoch !== authEpochRef.current) return;
        setChannels(chs.channels);
        setHealthOffline(false);
      } catch (err) {
        if (epoch !== authEpochRef.current) return;
        if (!silent) {
          showToast(err instanceof Error ? err.message : '加载渠道列表失败', 'error');
        }
      } finally {
        if (!silent && epoch === authEpochRef.current) setRefreshing(false);
      }
    },
    [showToast],
  );

  const openPlayground = useCallback(() => {
    setPlaygroundOpen(true);
    void refreshExposedModels();
  }, [refreshExposedModels]);

  const refreshKeys = useCallback(
    async (silent = false) => {
      const epoch = authEpochRef.current;
      if (!silent) setRefreshing(true);
      try {
        const [ks, ms] = await Promise.all([
          api.listKeys(),
          api.listMembers(),
        ]);
        if (epoch !== authEpochRef.current) return;
        setKeys(ks.keys);
        setMembers(ms.members);
      } catch (err) {
        if (epoch !== authEpochRef.current) return;
        if (!silent) {
          showToast(err instanceof Error ? err.message : '加载子 Key 与成员失败', 'error');
        }
      } finally {
        if (!silent && epoch === authEpochRef.current) setRefreshing(false);
      }
    },
    [showToast],
  );

  const loadWorkspaceBootstrap = useCallback(async () => {
    const epoch = authEpochRef.current;
    if (operatorAbortRef.current) {
      operatorAbortRef.current.abort();
    }
    const controller =
      typeof AbortController !== 'undefined' ? new AbortController() : null;
    operatorAbortRef.current = controller;
    setInitialLoading(true);
    try {
      const [ov, chs, pre, ks, ms, setRes, h, modelsRes] =
        await Promise.all([
          api.getOverview(),
          api.listChannels(),
          api.getPresets(),
          api.listKeys(),
          api.listMembers(),
          api.getSettings(),
          api.getHealth().catch(() => null),
          api.getPlaygroundModels().catch(() => null),
        ]);
      if (epoch !== authEpochRef.current || controller?.signal.aborted) return;
      setStats(ov);
      setChannels(chs.channels);
      setPresets(pre.presets);
      setKeys(ks.keys);
      setMembers(ms.members);
      setPublicModelId(setRes.settings.publicModelId);
      setGlobalKeyDailyCostCny(
        setRes.settings.alertThresholds?.keyDailyCostCny ?? null,
      );
      setExposeUpstreamPoolByDefault(
        setRes.settings.relayQuota?.exposeUpstreamPoolByDefault ?? true,
      );
      if (setRes.settings.credits) {
        setCreditsSettings(setRes.settings.credits);
      }
      if (
        typeof setRes.settings.platformCommissionRate === 'number' &&
        Number.isFinite(setRes.settings.platformCommissionRate)
      ) {
        setPlatformCommissionRate(setRes.settings.platformCommissionRate);
      }
      if (modelsRes) setExposedModels(modelsRes.models);
      if (h) {
        setHealth(h);
        setHealthOffline(false);
      }
    } catch (err) {
      if (epoch !== authEpochRef.current || controller?.signal.aborted) return;
      showToast(err instanceof Error ? err.message : '数据加载失败', 'error');
    } finally {
      if (epoch === authEpochRef.current) {
        setInitialLoading(false);
      }
    }
  }, [showToast]);

  const checkAuth = useCallback(async () => {
    setRetryingConn(true);
    setConnError('');
    try {
      const status = await api.getPublicAuthStatus();
      setAuth(status);
      if (status.credits) {
        setCreditsSettings(status.credits);
      }
      if (status.authenticated && status.user?.role !== 'user') {
        void loadWorkspaceBootstrap();
      }
    } catch (err) {
      setConnError(
        err instanceof Error
          ? `无法连接 Flash Studio 网关（${err.message}）`
          : '无法连接 Flash Studio 网关，请确认本地服务已启动',
      );
    } finally {
      setRetryingConn(false);
    }
  }, [loadWorkspaceBootstrap]);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  // Keep console view synchronized with browser History API URL changes
  useEffect(() => {
    if (route.area === 'operator') {
      setPortalOverride('none');
      setTab(route.tab);
    } else if (route.area === 'user') {
      setPortalOverride('user');
      setUserRouteTab(route.tab);
    } else if (route.area === 'merchant') {
      setPortalOverride('merchant');
      setMerchantRouteTab(route.tab);
    }
  }, [route]);

  // Smoothly normalize `/` to canonical `/app/...` URL once session role is known
  useEffect(() => {
    if (!auth?.authenticated) return;
    const isBuyer = auth.user?.role === 'user';
    if (route.area === 'merchant') {
      navigateRoute(isBuyer ? { area: 'user', tab: 'overview' } : { area: 'operator', tab: 'overview' }, { replace: true });
      return;
    }
    if (isBuyer && route.area === 'operator') {
      navigateRoute({ area: 'user', tab: 'overview' }, { replace: true });
      return;
    }
    if (!isBuyer && route.area === 'operator' && route.fromRoot) {
      navigateRoute({ area: 'operator', tab: route.tab }, { replace: true });
    }
  }, [auth?.authenticated, auth?.user?.role, route, navigateRoute]);

  const isOperatorConsoleActive = Boolean(
    auth?.authenticated &&
      auth.user?.role !== 'user' &&
      portalOverride === 'none',
  );

  const toggleOperatorPalette = useCallback(() => {
    if (!isOperatorConsoleActive) return;
    setPaletteOpen((prev) => !prev);
  }, [isOperatorConsoleActive]);

  useCommandPaletteShortcut(toggleOperatorPalette);

  // Silent background refresh scoped to the active tab, with in-flight lock
  useEffect(() => {
    if (
      !auth?.authenticated ||
      auth.user?.role === 'user' ||
      portalOverride !== 'none' ||
      !autoRefresh
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (pollingInFlightRef.current) return;
      pollingInFlightRef.current = true;

      const tasks: Array<Promise<unknown>> = [refreshHealth()];
      if (tab === 'overview') {
        tasks.push(refreshOverview(true));
      } else if (tab === 'channels') {
        tasks.push(refreshChannels(true));
      } else if (tab === 'keys') {
        tasks.push(refreshKeys(true));
      }

      void Promise.allSettled(tasks).finally(() => {
        pollingInFlightRef.current = false;
      });
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [
    auth?.authenticated,
    auth?.user?.role,
    portalOverride,
    autoRefresh,
    tab,
    refreshOverview,
    refreshChannels,
    refreshKeys,
    refreshHealth,
  ]);

  const availableGroups = useMemo(() => {
    const set = new Set<string>(['default']);
    for (const ch of channels) {
      const g = (ch.channelGroup || 'default').trim();
      if (g) set.add(g);
    }
    return Array.from(set).sort((a, b) => {
      if (a === 'default') return -1;
      if (b === 'default') return 1;
      return a.localeCompare(b);
    });
  }, [channels]);

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setLoginErr('');
    if (!auth?.passwordConfigured && !auth?.isLoopback && !loginUsername.trim()) {
      setLoginErr(
        '管理员尚未配置密码，请输入已有账号用户名登录，或配置 FLASH_STUDIO_ADMIN_PASSWORD',
      );
      return;
    }
    setLoggingIn(true);
    try {
      const res = await api.login(loginPwd, loginUsername);
      if (res.need2fa && res.challengeId) {
        setNeed2fa(true);
        setLoginChallengeId(res.challengeId);
        setTotpCode('');
        setLoginErr('');
        return;
      }
      resetAuthEpoch();
      setLoginPwd('');
      setLoginUsername('');
      await checkAuth();
    } catch (err) {
      setLoginErr(err instanceof Error ? err.message : '登录失败');
    } finally {
      setLoggingIn(false);
    }
  };

  const handleVerifyTotp = async (e: FormEvent) => {
    e.preventDefault();
    setLoginErr('');
    if (!loginChallengeId) {
      setNeed2fa(false);
      return;
    }
    if (!totpCode.trim()) {
      setLoginErr('请输入 6 位验证码');
      return;
    }
    setLoggingIn(true);
    try {
      await api.verifyTotpLogin({
        challengeId: loginChallengeId,
        totpCode: totpCode.trim(),
      });
      resetAuthEpoch();
      setNeed2fa(false);
      setLoginChallengeId('');
      setTotpCode('');
      setLoginPwd('');
      setLoginUsername('');
      await checkAuth();
    } catch (err) {
      setLoginErr(err instanceof Error ? err.message : '两步验证失败');
    } finally {
      setLoggingIn(false);
    }
  };

  const handleCancelTotp = () => {
    setNeed2fa(false);
    setLoginChallengeId('');
    setTotpCode('');
    setLoginErr('');
  };

  const handleRegisterSuccess = async (res: {
    grantedCreditCny?: number;
  }) => {
    resetAuthEpoch();
    setLoginPwd('');
    setLoginUsername('');
    setAuthMode('login');
    showToast(
      (res.grantedCreditCny ?? 0) > 0
        ? '注册成功，初始赠金已入账'
        : '注册成功，欢迎进入个人工作台',
      'success',
    );
    await checkAuth();
  };

  const handleLogout = async () => {
    resetAuthEpoch();
    try {
      await api.logout();
      resetAuthEpoch();
      isOperatorRef.current = false;
      setStats(null);
      setChannels([]);
      setKeys([]);
      setMembers([]);
      setMerchants([]);
      setTab('overview');
      setPortalOverride('none');
      setSelectedMerchantId(undefined);
      setSettingsOpen(false);
      setPlaygroundOpen(false);
      setQuickChannelOpen(false);
      setPaletteOpen(false);
      setDrawerOpen(false);
      navigateRoute({ area: 'operator', tab: 'overview' }, { replace: true });
      setNeed2fa(false);
      setLoginChallengeId('');
      setTotpCode('');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '退出登录失败', 'error');
    } finally {
      await checkAuth();
    }
  };

  if (connError && !auth) {
    return (
      <div className="login-shell">
        <div className="login-card" style={{ textAlign: 'center' }}>
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
            <WifiOff size={28} strokeWidth={1.6} color="var(--danger)" />
          </div>
          <div className="brand-title" style={{ marginBottom: 8 }}>
            网关连接失败
          </div>
          <p style={{ margin: '0 0 18px', color: 'var(--muted)', fontSize: 13 }}>
            {connError}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            style={{ width: '100%', height: 40 }}
            onClick={() => void checkAuth()}
            disabled={retryingConn}
          >
            {retryingConn ? (
              <span className="spinner" />
            ) : (
              <RefreshCw size={14} strokeWidth={1.7} />
            )}
            重新连接
          </button>
        </div>
      </div>
    );
  }

  if (!auth) {
    return (
      <div className="login-shell">
        <div className="skeleton" style={{ width: 320, height: 180 }} />
      </div>
    );
  }

  if (!auth.authenticated) {
    return (
      <LoginView
        auth={auth}
        authMode={authMode}
        loginUsername={loginUsername}
        loginPwd={loginPwd}
        loginErr={loginErr}
        loggingIn={loggingIn}
        need2fa={need2fa}
        totpCode={totpCode}
        onTotpCodeChange={setTotpCode}
        onSubmitTotp={(e) => void handleVerifyTotp(e)}
        onCancelTotp={handleCancelTotp}
        onAuthModeChange={(next) => {
          setAuthMode(next);
          setLoginErr('');
        }}
        onLoginUsernameChange={setLoginUsername}
        onLoginPwdChange={setLoginPwd}
        onSubmitLogin={(e) => void handleLogin(e)}
        onRegisterSuccess={handleRegisterSuccess}
      />
    );
  }

  const activeSessionUser = auth.user ?? {
    id: 'usr_admin',
    username: 'admin',
    displayName: '管理员',
    role: 'operator' as const,
    walletMemberId: null,
    merchantIds: ['mch_platform'],
    mustChangePassword: false,
  };

  const featureFlags = auth.featureFlags ?? {
    multiHopResale: false,
    merchantSelfService: false,
    fraudArbitration3x: false,
    publicMarket: false,
  };

  if (portalOverride === 'merchant' && featureFlags.merchantSelfService) {
    const isOperator = activeSessionUser.role === 'operator';
    const ownMerchants = isOperator
      ? merchants.filter(
          (m) =>
            m.ownerUserId === activeSessionUser.id ||
            activeSessionUser.merchantIds.includes(m.id),
        )
      : undefined;
    return (
      <>
        <Suspense fallback={<QuotaPageFallback />}>
          <MerchantWorkspace
            user={activeSessionUser}
            credits={auth.credits ?? creditsSettings}
            featureFlags={featureFlags}
            defaultCommissionRate={platformCommissionRate}
            initialMerchantId={selectedMerchantId}
            availableMerchants={ownMerchants}
            isOperatorPreview={isOperator}
            initialTab={merchantRouteTab}
            onTabChange={(nextTab) => {
              setMerchantRouteTab(nextTab);
              navigateRoute({ area: 'merchant', tab: nextTab });
            }}
            onSwitchToBuyerWorkspace={() => {
              setPortalOverride(isOperator ? 'user' : 'none');
              navigateRoute({ area: 'user', tab: userRouteTab });
              void checkAuth();
            }}
            onExitOperatorPreview={
              isOperator
                ? () => {
                    setPortalOverride('none');
                    navigateRoute({ area: 'operator', tab });
                    void refreshChannels(true);
                    void refreshOverview(true);
                    void checkAuth();
                  }
                : undefined
            }
            onLogout={handleLogout}
            onToast={showToast}
          />
        </Suspense>
        <ToastBanner toast={toast} />
      </>
    );
  }

  if (activeSessionUser.role === 'user' || portalOverride === 'user') {
    const isOperator = activeSessionUser.role === 'operator';
    return (
      <>
        <Suspense fallback={<QuotaPageFallback />}>
          <UserWorkspace
            user={activeSessionUser}
            credits={auth.credits ?? creditsSettings}
            featureFlags={featureFlags}
            merchantOnboarding={auth.merchantOnboarding}
            isOperatorPreview={isOperator}
            initialTab={userRouteTab}
            onTabChange={(nextTab) => {
              setUserRouteTab(nextTab);
              navigateRoute({ area: 'user', tab: nextTab });
            }}
            onExitPreview={
              isOperator
                ? () => {
                    setPortalOverride('none');
                    navigateRoute({ area: 'operator', tab });
                    void refreshKeys(true);
                    void checkAuth();
                  }
                : undefined
            }
            onOpenMerchantWorkspace={
              featureFlags.merchantSelfService
                ? (mId) => {
                    setSelectedMerchantId(mId);
                    setPortalOverride('merchant');
                    navigateRoute({ area: 'merchant', tab: 'overview' });
                  }
                : undefined
            }
            onMerchantCreated={() => void checkAuth()}
            onLogout={handleLogout}
            onPasswordChanged={() => void checkAuth()}
            onToast={showToast}
          />
        </Suspense>
        <ToastBanner toast={toast} />
      </>
    );
  }

  const channelBadgeCount =
    tab === 'overview' && stats ? stats.runtime.totalChannels : channels.length;

  const navItems: Array<{
    id: NavTab;
    label: string;
    icon: typeof Activity;
    badge?: number;
  }> = [
    { id: 'overview', label: t('nav.operatorTabs.overview'), icon: Activity },
    {
      id: 'channels',
      label: t('nav.operatorTabs.channels'),
      icon: Server,
      badge: channelBadgeCount,
    },
    {
      id: 'keys',
      label: t('nav.operatorTabs.keys'),
      icon: KeyRound,
      badge: keys.length,
    },
    { id: 'logs', label: t('nav.operatorTabs.logs'), icon: ScrollText },
    {
      id: 'verification',
      label: t('nav.operatorTabs.verification'),
      icon: ShieldCheck,
    },
    { id: 'accounts', label: t('nav.operatorTabs.accounts'), icon: Users },
  ];

  const selectTab = (next: NavTab, preset?: LogFilterPreset) => {
    const prevTab = tab;
    setTab(next);
    setDrawerOpen(false);
    navigateRoute({ area: 'operator', tab: next });
    if (next === 'logs') {
      setLogPreset(preset);
    } else {
      setLogPreset(undefined);
    }
    if (next === 'overview') {
      void refreshOverview(true);
    } else if (next === 'channels') {
      void refreshChannels(true);
    } else if (next === 'keys') {
      void refreshKeys(true);
    } else if (next === 'logs') {
      if (channels.length === 0 || prevTab === 'overview') {
        void refreshChannels(true);
      }
    } else if (next === 'accounts') {
      if (members.length === 0) {
        void refreshKeys(true);
      }
    }
  };

  const coolingCount =
    tab === 'channels'
      ? channels.filter((c) => c.enabled && c.runtime?.inCooldown).length
      : (stats?.runtime.coolingChannels ??
        channels.filter((c) => c.enabled && c.runtime?.inCooldown).length);
  const liveTone = healthOffline || health?.status === 'degraded'
    ? 'danger'
    : coolingCount > 0
      ? 'warn'
      : 'ok';
  const liveLabel =
    liveTone === 'danger'
      ? isEn
        ? 'Gateway Offline'
        : '网关连接异常'
      : liveTone === 'warn'
        ? isEn
          ? `${coolingCount} Cooling`
          : `${coolingCount} 渠道冷却中`
        : health?.version
          ? isEn
            ? `Running · v${health.version}`
            : `运行中 · v${health.version}`
          : isEn
            ? 'Gateway Running'
            : '网关运行中';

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
            <div className="brand-sub">{t('nav.operatorConsoleTitle')}</div>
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

        <nav className="nav-list" aria-label={t('nav.operatorConsoleTitle')}>
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${tab === item.id ? 'active' : ''}`}
                onClick={() => selectTab(item.id)}
              >
                <span className="nav-item-left">
                  <Icon size={16} strokeWidth={1.7} />
                  <span>{item.label}</span>
                </span>
                {item.badge !== undefined && item.badge > 0 && (
                  <span className="nav-badge">{item.badge}</span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div className={`live-pill live-${liveTone}`}>
            <span className={`pulse-dot dot-${liveTone}`} />
            <span className="tabular">{liveLabel}</span>
          </div>
          <button
            type="button"
            className="nav-item"
            onClick={() => {
              setDrawerOpen(false);
              setPortalOverride('user');
              navigateRoute({ area: 'user', tab: userRouteTab });
            }}
          >
            <span className="nav-item-left">
              <LayoutDashboard size={16} strokeWidth={1.7} />
              <span>{t('nav.userWorkspaceTitle')}</span>
            </span>
          </button>
          {featureFlags.merchantSelfService && (
            <button
              type="button"
              className="nav-item"
              onClick={() => {
                setDrawerOpen(false);
                setSelectedMerchantId(
                  auth.user?.merchantIds?.[0] ??
                    merchants.find((m) => m.ownerUserId === activeSessionUser.id)
                      ?.id ??
                    'mch_platform',
                );
                setPortalOverride('merchant');
                navigateRoute({ area: 'merchant', tab: merchantRouteTab });
              }}
            >
              <span className="nav-item-left">
                <Store size={16} strokeWidth={1.7} />
                <span>{t('nav.actions.merchantWorkspace')}</span>
              </span>
            </button>
          )}
          <button
            type="button"
            className="nav-item"
            onClick={() => {
              setDrawerOpen(false);
              setSettingsOpen(true);
            }}
          >
            <span className="nav-item-left">
              <Settings size={16} strokeWidth={1.7} />
              <span>{t('nav.actions.settings')}</span>
            </span>
          </button>
          {(auth.passwordConfigured || (Boolean(auth.user) && !auth.loopbackBypass)) && (
            <button
              type="button"
              className="nav-item"
              onClick={() => void handleLogout()}
            >
              <span className="nav-item-left">
                <LogOut size={16} strokeWidth={1.7} />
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
            aria-label={t('nav.operatorConsoleTitle')}
          >
            <Menu size={18} strokeWidth={1.7} />
          </button>
          <span className="brand-title">
            {navItems.find((item) => item.id === tab)?.label ?? TAB_TITLE[tab]}
          </span>
          <div className="mobile-topbar-actions">
            <LanguageToggleButton size="compact" />
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => setPaletteOpen(true)}
              aria-label={t('nav.actions.commandPalette')}
            >
              <Search size={17} strokeWidth={1.75} />
            </button>
            <UiStyleToggleButton variant="icon" />
            <ThemeToggleButton variant="icon" />
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => setSettingsOpen(true)}
              aria-label={t('nav.actions.settings')}
            >
              <Settings size={17} strokeWidth={1.7} />
            </button>
          </div>
        </header>

        <main className="main-content">
          <Suspense fallback={<PageLoadingFallback />}>
            {tab === 'overview' && (
              <OverviewPage
                stats={stats}
                channels={channels}
                credits={creditsSettings}
                hasKeys={keys.length > 0}
                loading={initialLoading}
                refreshing={refreshing}
                autoRefresh={autoRefresh}
                onToggleAutoRefresh={setAutoRefresh}
                onRefresh={() => void refreshOverview(false)}
                onOpenPlayground={openPlayground}
                onNavigate={(next, preset) => selectTab(next, preset)}
                onToast={showToast}
              />
            )}
            {tab === 'channels' && (
              <ChannelsPage
                channels={channels}
                presets={presets}
                merchants={merchants}
                featureFlags={featureFlags}
                loading={initialLoading}
                onReload={() => {
                  void refreshChannels(true);
                  void refreshOverview(true);
                  void refreshExposedModels();
                }}
                onOpenPlayground={openPlayground}
                onOpenDetector={(chId) => {
                  setDetectorChannelId(chId);
                  selectTab('verification');
                }}
                onToast={showToast}
              />
            )}
            {tab === 'keys' && (
              <KeysPage
                keys={keys}
                members={members}
                availableGroups={availableGroups}
                publicModelId={publicModelId}
                globalKeyDailyCostCny={globalKeyDailyCostCny}
                exposeUpstreamPoolByDefault={exposeUpstreamPoolByDefault}
                exposedModels={exposedModels}
                loading={initialLoading}
                onReload={() => void refreshKeys(true)}
                onToast={showToast}
              />
            )}
            {tab === 'logs' && (
              <LogsPage
                channels={channels}
                keys={keys}
                merchants={merchants}
                credits={creditsSettings}
                initialFilter={logPreset}
                onToast={showToast}
              />
            )}
            {tab === 'verification' && (
              <VerificationPage
                channels={channels}
                credits={creditsSettings}
                featureFlags={featureFlags}
                initialDetectorChannelId={detectorChannelId}
                onToast={showToast}
                onChannelsChanged={() => {
                  void refreshChannels(true);
                  void refreshOverview(true);
                }}
              />
            )}
            {tab === 'accounts' && (
              <AccountsPage
                members={members}
                credits={creditsSettings}
                featureFlags={featureFlags}
                defaultCommissionRate={platformCommissionRate}
                currentUserId={auth.user?.id ?? null}
                onReloadMembers={() => void refreshKeys(true)}
                onMerchantsChanged={setMerchants}
                onToast={showToast}
              />
            )}
          </Suspense>
        </main>
      </div>

      {playgroundOpen && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <PlaygroundModal
            open={playgroundOpen}
            models={exposedModels}
            defaultModel={publicModelId}
            onClose={() => setPlaygroundOpen(false)}
            onRan={() => {
              if (tab === 'channels') {
                void refreshChannels(true);
              } else {
                void refreshOverview(true);
              }
            }}
          />
        </Suspense>
      )}

      {settingsOpen && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <SettingsModal
            open={settingsOpen}
            auth={auth}
            onClose={() => setSettingsOpen(false)}
            onUpdated={() => {
              const epoch = authEpochRef.current;
              void api
                .getSettings()
                .then((r) => {
                  if (epoch !== authEpochRef.current) return;
                  setPublicModelId(r.settings.publicModelId);
                  setGlobalKeyDailyCostCny(
                    r.settings.alertThresholds?.keyDailyCostCny ?? null,
                  );
                  setExposeUpstreamPoolByDefault(
                    r.settings.relayQuota?.exposeUpstreamPoolByDefault ?? true,
                  );
                  if (r.settings.credits) {
                    setCreditsSettings(r.settings.credits);
                  }
                  if (
                    typeof r.settings.platformCommissionRate === 'number' &&
                    Number.isFinite(r.settings.platformCommissionRate)
                  ) {
                    setPlatformCommissionRate(r.settings.platformCommissionRate);
                  }
                })
                .catch(() => {});
              void refreshExposedModels();
              void refreshChannels(true);
              void refreshOverview(true);
            }}
            onAuthChanged={() => void checkAuth()}
            onToast={showToast}
          />
        </Suspense>
      )}

      {quickChannelOpen && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <ChannelModal
            open={quickChannelOpen}
            presets={presets}
            merchants={merchants}
            featureFlags={featureFlags}
            editing={null}
            onClose={() => setQuickChannelOpen(false)}
            onSaved={(msg, tone) => {
              showToast(msg, tone ?? 'success');
              void refreshChannels(true);
              void refreshOverview(true);
              void refreshExposedModels();
            }}
            onToast={showToast}
          />
        </Suspense>
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        items={buildOperatorCommandItems({
          isDark,
          isEn,
          t,
          onToggleLocale: toggleLocale,
          merchantSelfService: Boolean(featureFlags.merchantSelfService),
          onSelectTab: (next) => selectTab(next),
          onOpenNewChannel: () => setQuickChannelOpen(true),
          onOpenPlayground: openPlayground,
          onOpenSettings: () => setSettingsOpen(true),
          onOpenUserPortal: () => {
            setPortalOverride('user');
            navigateRoute({ area: 'user', tab: userRouteTab });
          },
          onOpenMerchantPortal: () => {
            setSelectedMerchantId(
              auth.user?.merchantIds?.[0] ??
                merchants.find((m) => m.ownerUserId === activeSessionUser.id)
                  ?.id ??
                'mch_platform',
            );
            setPortalOverride('merchant');
            navigateRoute({ area: 'merchant', tab: merchantRouteTab });
          },
          onOpenStatusPage: () => navigateRoute({ area: 'status' }),
          onOpenQuotaPage: () => navigateRoute({ area: 'quota' }),
          onToggleTheme: toggleTheme,
          onSetThemePref: setThemePref,
          onToast: showToast,
        })}
      />

      <OperatorSupportDock />
      <ToastBanner toast={toast} />
    </div>
  );
}
