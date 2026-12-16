import {
  Check,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  LogIn,
  Plug,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type BridgeSignedInAccount,
  type LoadedPluginProviderInfo,
  type MagpieCatalogPluginItem,
  type MagpieLoginSessionView,
  type MagpiePluginMode,
  type MagpiePluginsCatalogResponse,
  type MagpiePluginsStatusResponse,
  type PluginAuthMethodSummary,
  type PublicMagpiePluginAccount,
} from '../../api';
import { SegmentedControl } from '../UiPrimitives';

export interface SelectedMagpieSubscriptionPayload {
  account: PublicMagpiePluginAccount;
  suggestedName: string;
  suggestedProviderLabel: string;
  suggestedBaseUrl: string;
  suggestedModels: string[];
  isLocalBridge: boolean;
}

interface PendingMethodForm {
  pluginId: string;
  providerId: string;
  providerDisplayName: string;
  method: PluginAuthMethodSummary;
}

export function ChannelMagpiePluginPanel(props: {
  selectedAccountId: string | null;
  initialMode?: MagpiePluginMode;
  onSelectSubscription: (payload: SelectedMagpieSubscriptionPayload) => void;
  onClearSelection: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const [mode, setMode] = useState<MagpiePluginMode>(
    props.initialMode ?? 'native',
  );

  useEffect(() => {
    if (props.initialMode) {
      setMode(props.initialMode);
    }
  }, [props.initialMode]);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<MagpiePluginsStatusResponse | null>(null);
  const [catalog, setCatalog] = useState<MagpiePluginsCatalogResponse | null>(null);
  const [search, setSearch] = useState('');
  const [customSpec, setCustomSpec] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState('');

  // Inline prompt / API-key form for a selected native login method
  const [pendingMethod, setPendingMethod] = useState<PendingMethodForm | null>(null);
  const [promptInputs, setPromptInputs] = useState<Record<string, string>>({});
  const [customAccountLabel, setCustomAccountLabel] = useState('');

  // Active OAuth / Device-code / Bridge login session
  const [activeSession, setActiveSession] = useState<MagpieLoginSessionView | null>(
    null,
  );
  const [manualCode, setManualCode] = useState('');
  const [submittingCode, setSubmittingCode] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  const loadAll = useCallback(async (refreshCatalog = false) => {
    setLoading(true);
    setErrorMsg('');
    try {
      const [st, cat] = await Promise.all([
        api.getMagpiePluginStatus(),
        api.getMagpiePluginCatalog(refreshCatalog),
      ]);
      setStatus(st);
      setCatalog(cat);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载 Magpie 插件状态失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  const emitSelection = useCallback(
    (account: PublicMagpiePluginAccount, overrideGatewayUrl?: string) => {
      const isBridge = account.mode === 'bridge';
      const baseUrl = isBridge
        ? account.extra.magpieGatewayUrl ||
          overrideGatewayUrl ||
          status?.bridge.gatewayUrl ||
          'http://127.0.0.1:3425'
        : account.extra.baseUrl ||
          `https://magpie-plugin.local/${encodeURIComponent(account.providerId)}`;
      const providerLabel =
        account.extra.providerName ||
        (isBridge ? `Magpie · ${account.providerId}` : account.providerId);
      const suggestedName =
        account.accountLabel || `${providerLabel} 订阅`;
      props.onSelectSubscription({
        account,
        suggestedName,
        suggestedProviderLabel: providerLabel,
        suggestedBaseUrl: baseUrl,
        suggestedModels: account.extra.models ?? [],
        isLocalBridge: isBridge,
      });
    },
    [props, status?.bridge.gatewayUrl],
  );

  // Poll active login session while pending/awaiting_code
  useEffect(() => {
    if (
      !activeSession ||
      (activeSession.status !== 'pending' &&
        activeSession.status !== 'awaiting_code')
    ) {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    const sessionId = activeSession.id;
    const poll = async () => {
      try {
        const res = await api.getMagpieLoginSession(sessionId);
        const s = res.session;
        setActiveSession(s);
        if (s.status === 'success') {
          if (pollTimerRef.current) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
          props.onToast(`订阅登录成功：${s.accountLabel}`, 'success');
          await loadAll(false);
          if (s.account) {
            emitSelection(s.account);
          }
        } else if (s.status === 'failed' || s.status === 'cancelled') {
          if (pollTimerRef.current) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
          if (s.status === 'failed' && s.error) {
            props.onToast(`订阅登录失败：${s.error}`, 'error');
          }
        }
      } catch {
        // transient poll error
      }
    };

    pollTimerRef.current = window.setInterval(() => {
      void poll();
    }, 2000);

    return () => {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [activeSession?.id, activeSession?.status, emitSelection, loadAll, props]);

  const handleInstallPlugin = async (packageName: string, targetMode = mode) => {
    const clean = packageName.trim();
    if (!clean) return;
    setBusyKey(`install:${targetMode}:${clean}`);
    setErrorMsg('');
    try {
      const res = await api.installMagpiePlugin({
        mode: targetMode,
        packageName: clean,
      });
      if (!res.ok) {
        throw new Error(res.error || '安装失败');
      }
      props.onToast(
        `已安装插件 ${clean}（${targetMode === 'native' ? '原生模式' : '本机 Magpie'}）`,
        'success',
      );
      setCustomSpec('');
      await loadAll(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '安装插件失败';
      setErrorMsg(msg);
      props.onToast(msg, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUninstallPlugin = async (pluginId: string, targetMode = mode) => {
    setBusyKey(`uninstall:${targetMode}:${pluginId}`);
    setErrorMsg('');
    try {
      await api.uninstallMagpiePlugin({ mode: targetMode, pluginId });
      props.onToast(`已卸载插件 ${pluginId}`, 'info');
      await loadAll(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '卸载失败';
      setErrorMsg(msg);
      props.onToast(msg, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleStartNativeMethod = async (
    pluginId: string,
    provider: LoadedPluginProviderInfo,
    method: PluginAuthMethodSummary,
    overrideInputs?: Record<string, string>,
  ) => {
    const needsForm =
      !overrideInputs && (method.type === 'api' || method.prompts.length > 0);
    if (needsForm) {
      const defaults: Record<string, string> = {};
      for (const p of method.prompts) {
        if (p.type === 'select' && p.options && p.options.length > 0) {
          defaults[p.key] = p.options[0]!.value;
        } else {
          defaults[p.key] = '';
        }
      }
      if (method.type === 'api' && method.prompts.length === 0) {
        defaults.apiKey = '';
      }
      setPromptInputs(defaults);
      setCustomAccountLabel('');
      setPendingMethod({
        pluginId,
        providerId: provider.providerId,
        providerDisplayName: provider.providerId,
        method,
      });
      return;
    }

    setBusyKey(`login:native:${provider.providerId}:${method.index}`);
    setErrorMsg('');
    try {
      const res = await api.startMagpiePluginLogin({
        mode: 'native',
        pluginId,
        providerId: provider.providerId,
        methodIndex: method.index,
        inputs: overrideInputs ?? {},
        accountLabel: customAccountLabel.trim() || undefined,
      });
      setPendingMethod(null);
      setActiveSession(res.session);
      setManualCode('');
      if (res.session.status === 'success') {
        props.onToast(`订阅登录成功：${res.session.accountLabel}`, 'success');
        await loadAll(false);
        if (res.session.account) {
          emitSelection(res.session.account);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '发起登录失败';
      setErrorMsg(msg);
      props.onToast(msg, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleStartBridgeLogin = async (
    bridgeKind: 'plugin' | 'account',
    providerId: string,
  ) => {
    setBusyKey(`login:bridge:${bridgeKind}:${providerId}`);
    setErrorMsg('');
    try {
      const res = await api.startMagpiePluginLogin({
        mode: 'bridge',
        bridgeKind,
        providerId,
      });
      setActiveSession(res.session);
      setManualCode('');
      if (res.session.status === 'success') {
        props.onToast(`订阅登录成功：${res.session.accountLabel}`, 'success');
        await loadAll(false);
        if (res.session.account) {
          emitSelection(res.session.account);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '发起本机 Magpie 登录失败';
      setErrorMsg(msg);
      props.onToast(msg, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleAdoptBridgeAccount = async (acc: BridgeSignedInAccount) => {
    setBusyKey(`adopt:${acc.provider}:${acc.user}`);
    setErrorMsg('');
    try {
      const res = await api.importBridgeAccount({
        providerId: acc.provider,
        user: acc.user,
        plan: acc.plan,
        providerName: acc.name || acc.provider,
        models: acc.models,
      });
      await loadAll(false);
      emitSelection(res.account, res.gatewayUrl);
      props.onToast(`已选用本机 Magpie 订阅：${res.account.accountLabel}`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '关联本机订阅失败';
      setErrorMsg(msg);
      props.onToast(msg, 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSubmitManualCode = async () => {
    if (!activeSession || !manualCode.trim()) return;
    setSubmittingCode(true);
    setErrorMsg('');
    try {
      const res = await api.submitMagpieLoginCode(
        activeSession.id,
        manualCode.trim(),
      );
      setActiveSession(res.session);
      setManualCode('');
      if (res.session.status === 'success') {
        props.onToast(`订阅登录成功：${res.session.accountLabel}`, 'success');
        await loadAll(false);
        if (res.session.account) {
          emitSelection(res.session.account);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '提交授权码失败';
      setErrorMsg(msg);
      props.onToast(msg, 'error');
    } finally {
      setSubmittingCode(false);
    }
  };

  const handleCancelSession = async () => {
    if (!activeSession) return;
    try {
      await api.cancelMagpieLoginSession(activeSession.id);
    } catch {
      // ignore
    }
    setActiveSession(null);
  };

  const handleDeleteAccount = async (account: PublicMagpiePluginAccount) => {
    setBusyKey(`del-acc:${account.id}`);
    try {
      await api.deleteMagpiePluginAccount(account.id);
      if (props.selectedAccountId === account.id) {
        props.onClearSelection();
      }
      props.onToast(`已移除订阅账号 ${account.accountLabel}`, 'info');
      await loadAll(false);
    } catch (err) {
      props.onToast(
        err instanceof Error ? err.message : '移除账号失败',
        'error',
      );
    } finally {
      setBusyKey(null);
    }
  };

  const installedNativePkgSet = useMemo(
    () =>
      new Set(
        (status?.native.installedPlugins ?? []).map((p) =>
          p.packageName.toLowerCase(),
        ),
      ),
    [status?.native.installedPlugins],
  );

  const installedBridgePkgSet = useMemo(
    () =>
      new Set(
        (status?.bridge.installedPlugins ?? []).flatMap((p) => [
          p.packageName.toLowerCase(),
          p.name.toLowerCase(),
        ]),
      ),
    [status?.bridge.installedPlugins],
  );

  const filteredCatalog = useMemo(() => {
    const list: MagpieCatalogPluginItem[] = catalog?.items ?? [];
    const q = search.trim().toLowerCase();
    const matched = q
      ? list.filter(
          (item) =>
            item.name.toLowerCase().includes(q) ||
            item.shortName.toLowerCase().includes(q) ||
            item.packageName.toLowerCase().includes(q) ||
            item.summaryZh.toLowerCase().includes(q) ||
            item.providers.some((p) => p.toLowerCase().includes(q)),
        )
      : list;
    return matched.slice(0, q ? 24 : 12);
  }, [catalog?.items, search]);

  const copyText = (text: string, label: string) => {
    if (navigator.clipboard) {
      void navigator.clipboard.writeText(text);
      props.onToast(`已复制${label}`, 'info');
    }
  };

  const modeOptions: Array<{ value: MagpiePluginMode; label: string }> = [
    { value: 'native', label: '原生插件（独立运行）' },
    {
      value: 'bridge',
      label: status?.bridge.gatewayReachable
        ? `本机 Magpie 桥接（在线）`
        : '本机 Magpie 桥接',
    },
  ];

  return (
    <div
      className="preview-box"
      style={{
        marginTop: 0,
        marginBottom: 16,
        padding: 14,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      {/* Header & mode switch */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div className="flex-inline-wrap" style={{ gap: 6 }}>
          <Plug size={15} strokeWidth={1.8} />
          <strong style={{ fontSize: 13.5 }}>Magpie 订阅插件登录</strong>
          {mode === 'bridge' && status?.bridge && (
            <span
              className={`pill pill-xs ${
                status.bridge.gatewayReachable ? 'pill-accent' : 'pill-neutral'
              }`}
            >
              {status.bridge.gatewayReachable
                ? `Magpie ${status.bridge.cliVersion ?? ''} · ${status.bridge.gatewayUrl}`
                : status.bridge.cliAvailable
                  ? 'CLI 可用 · 网关未启动'
                  : '未检测到本机 Magpie'}
            </span>
          )}
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={loading}
          onClick={() => void loadAll(true)}
          title="刷新插件市场与登录状态"
        >
          <RefreshCw size={13} className={loading ? 'spin' : undefined} />
          刷新
        </button>
      </div>

      <SegmentedControl
        options={modeOptions}
        value={mode}
        onChange={(next) => {
          setMode(next);
          setPendingMethod(null);
          setErrorMsg('');
        }}
        ariaLabel="Magpie 插件运行模式"
        fullWidth
      />

      {errorMsg && (
        <div
          style={{
            fontSize: 12.5,
            color: 'var(--danger)',
            background: 'color-mix(in srgb, var(--danger) 8%, transparent)',
            padding: '8px 10px',
            borderRadius: 8,
          }}
        >
          {errorMsg}
        </div>
      )}

      {/* Active OAuth / Device-code / Bridge login card */}
      {activeSession && (
        <div
          style={{
            border: '1px solid var(--accent)',
            borderRadius: 10,
            padding: 12,
            background: 'color-mix(in srgb, var(--accent) 6%, var(--surface))',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <div className="flex-inline-wrap" style={{ gap: 6 }}>
              {(activeSession.status === 'pending' ||
                activeSession.status === 'awaiting_code') && (
                <span className="spinner" />
              )}
              <strong style={{ fontSize: 13 }}>
                {activeSession.status === 'success'
                  ? `登录成功：${activeSession.accountLabel}`
                  : activeSession.status === 'failed'
                    ? `登录失败：${activeSession.providerId}`
                    : `正在登录 ${activeSession.providerId}（${activeSession.methodLabel}）`}
              </strong>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                activeSession.status === 'pending' ||
                activeSession.status === 'awaiting_code'
                  ? void handleCancelSession()
                  : setActiveSession(null)
              }
            >
              <X size={13} />
              {activeSession.status === 'pending' ||
              activeSession.status === 'awaiting_code'
                ? '取消'
                : '关闭'}
            </button>
          </div>

          {activeSession.instructions && (
            <div style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>
              {activeSession.instructions}
            </div>
          )}

          {activeSession.deviceCode && (
            <div
              className="flex-inline-wrap"
              style={{
                gap: 8,
                padding: '6px 10px',
                borderRadius: 8,
                background: 'var(--surface-2)',
              }}
            >
              <span style={{ fontSize: 12, color: 'var(--meta)' }}>
                设备验证码：
              </span>
              <code
                className="mono"
                style={{ fontSize: 15, fontWeight: 700, letterSpacing: 1 }}
              >
                {activeSession.deviceCode}
              </code>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => copyText(activeSession.deviceCode!, '设备码')}
              >
                <Copy size={12} />
                复制
              </button>
            </div>
          )}

          {activeSession.url && (
            <div className="flex-inline-wrap" style={{ gap: 8 }}>
              <a
                href={activeSession.url}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-primary btn-sm"
              >
                <ExternalLink size={13} />
                在浏览器打开登录页
              </a>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => copyText(activeSession.url!, '登录链接')}
              >
                <Copy size={12} />
                复制链接
              </button>
            </div>
          )}

          {(activeSession.status === 'awaiting_code' ||
            activeSession.oauthMethod === 'code') && (
            <div className="input-row" style={{ marginTop: 4 }}>
              <input
                className="input mono"
                value={manualCode}
                onChange={(e) => setManualCode(e.target.value)}
                placeholder="粘贴浏览器回调的授权码 / Token / Redirect URL"
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={submittingCode || !manualCode.trim()}
                onClick={() => void handleSubmitManualCode()}
              >
                {submittingCode && <span className="spinner" />}
                提交授权码
              </button>
            </div>
          )}

          {activeSession.error && (
            <div style={{ fontSize: 12, color: 'var(--danger)' }}>
              {activeSession.error}
            </div>
          )}
        </div>
      )}

      {/* Inline prompt / API Key form for native method */}
      {pendingMethod && (
        <div
          style={{
            border: '1px solid var(--border-strong)',
            borderRadius: 10,
            padding: 12,
            background: 'var(--surface)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <strong style={{ fontSize: 13 }}>
              {pendingMethod.providerId} · {pendingMethod.method.label}
            </strong>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setPendingMethod(null)}
            >
              <X size={13} />
            </button>
          </div>

          <div className="form-field">
            <label className="form-label">账号备注名（可选）</label>
            <input
              className="input"
              value={customAccountLabel}
              onChange={(e) => setCustomAccountLabel(e.target.value)}
              placeholder={`例如：${pendingMethod.providerId} 主力号`}
            />
          </div>

          {pendingMethod.method.prompts.length > 0 ? (
            pendingMethod.method.prompts.map((p) => (
              <div className="form-field" key={p.key}>
                <label className="form-label">{p.message}</label>
                {p.type === 'select' && p.options ? (
                  <select
                    className="select"
                    value={promptInputs[p.key] ?? ''}
                    onChange={(e) =>
                      setPromptInputs((prev) => ({
                        ...prev,
                        [p.key]: e.target.value,
                      }))
                    }
                  >
                    {p.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                        {opt.hint ? ` (${opt.hint})` : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="input mono"
                    type={
                      /key|token|secret|pass/i.test(p.key) ? 'password' : 'text'
                    }
                    value={promptInputs[p.key] ?? ''}
                    onChange={(e) =>
                      setPromptInputs((prev) => ({
                        ...prev,
                        [p.key]: e.target.value,
                      }))
                    }
                    placeholder={p.placeholder || ''}
                  />
                )}
              </div>
            ))
          ) : (
            <div className="form-field">
              <label className="form-label">API Key / Token</label>
              <input
                className="input mono"
                type="password"
                value={promptInputs.apiKey ?? ''}
                onChange={(e) =>
                  setPromptInputs((prev) => ({
                    ...prev,
                    apiKey: e.target.value,
                  }))
                }
                placeholder="输入该订阅平台的 API Key"
              />
            </div>
          )}

          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyKey !== null}
              onClick={() => {
                const plugin = status?.native.installedPlugins.find(
                  (p) => p.id === pendingMethod.pluginId,
                );
                const prov = plugin?.providerDetails.find(
                  (d) => d.providerId === pendingMethod.providerId,
                );
                if (prov) {
                  void handleStartNativeMethod(
                    pendingMethod.pluginId,
                    prov,
                    pendingMethod.method,
                    promptInputs,
                  );
                }
              }}
            >
              <LogIn size={13} />
              确认并登录
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setPendingMethod(null)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* Signed-in accounts section */}
      {mode === 'native' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--fg-2)',
            }}
          >
            已登录的原生插件订阅（{status?.native.accounts.length ?? 0}）
          </div>
          {(status?.native.accounts ?? []).length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--meta)' }}>
              暂无已登录账号，请在下方安装插件并点击「登录」完成授权。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {(status?.native.accounts ?? []).map((acc) => {
                const isSelected = props.selectedAccountId === acc.id;
                return (
                  <div
                    key={acc.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: isSelected
                        ? '1px solid var(--accent)'
                        : '1px solid var(--border)',
                      background: isSelected
                        ? 'color-mix(in srgb, var(--accent) 8%, var(--surface))'
                        : 'var(--surface)',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div className="flex-inline-wrap" style={{ gap: 6 }}>
                        <span style={{ fontSize: 13, fontWeight: 600 }}>
                          {acc.accountLabel}
                        </span>
                        <span className="pill pill-neutral pill-xs mono">
                          {acc.providerId}
                        </span>
                        <span className="pill pill-accent pill-xs">
                          {acc.authType === 'api' ? 'API Key' : 'OAuth'}
                        </span>
                        {(acc.extra.models?.length ?? 0) > 0 && (
                          <span className="pill pill-neutral pill-xs">
                            {acc.extra.models!.length} 模型
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex-inline-wrap" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className={`btn btn-sm ${
                          isSelected ? 'btn-primary' : 'btn-secondary'
                        }`}
                        onClick={() => emitSelection(acc)}
                      >
                        {isSelected && <Check size={12} />}
                        {isSelected ? '已选用' : '选用此订阅'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        title="移除已保存的登录凭据"
                        disabled={busyKey === `del-acc:${acc.id}`}
                        onClick={() => void handleDeleteAccount(acc)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--fg-2)',
            }}
          >
            本机 Magpie 已登录订阅（{status?.bridge.accounts.length ?? 0}）
          </div>
          {(status?.bridge.accounts ?? []).length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--meta)' }}>
              {status?.bridge.cliAvailable
                ? '本机 Magpie 尚未发现已登录订阅，可在下方直接登录 ChatGPT / Claude / Gemini / Copilot 或安装社区插件。'
                : '本机未安装 Magpie，请切换至「原生插件」模式直接安装运行社区插件。'}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {(status?.bridge.accounts ?? []).map((acc) => {
                const matchedSaved = status?.bridge.savedAccounts.find(
                  (s) =>
                    s.providerId === acc.provider &&
                    (s.extra.magpieAccountUser === acc.user ||
                      s.accountLabel.includes(acc.user)),
                );
                const isSelected = Boolean(
                  matchedSaved && props.selectedAccountId === matchedSaved.id,
                );
                return (
                  <div
                    key={`${acc.provider}:${acc.user}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: isSelected
                        ? '1px solid var(--accent)'
                        : '1px solid var(--border)',
                      background: isSelected
                        ? 'color-mix(in srgb, var(--accent) 8%, var(--surface))'
                        : 'var(--surface)',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div className="flex-inline-wrap" style={{ gap: 6 }}>
                        <span style={{ fontSize: 13, fontWeight: 600 }}>
                          {acc.name || acc.provider}
                        </span>
                        <span
                          className="mono"
                          style={{ fontSize: 12, color: 'var(--fg-2)' }}
                        >
                          {acc.user}
                        </span>
                        {acc.plan && (
                          <span className="pill pill-accent pill-xs">
                            {acc.plan}
                          </span>
                        )}
                        {acc.windows.slice(0, 2).map((w) => (
                          <span
                            key={w.name}
                            className="pill pill-neutral pill-xs tabular"
                          >
                            {w.name} 剩 {w.remaining}%
                          </span>
                        ))}
                        {acc.models.length > 0 && (
                          <span className="pill pill-neutral pill-xs">
                            {acc.models.length} 模型
                          </span>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`btn btn-sm ${
                        isSelected ? 'btn-primary' : 'btn-secondary'
                      }`}
                      disabled={busyKey === `adopt:${acc.provider}:${acc.user}`}
                      onClick={() => void handleAdoptBridgeAccount(acc)}
                    >
                      {isSelected && <Check size={12} />}
                      {isSelected ? '已选用' : '选用此订阅'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Installed plugins (Native) OR Built-in + Installed plugins (Bridge) */}
      {mode === 'native' && (status?.native.installedPlugins ?? []).length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)' }}>
            已安装的原生插件（{status!.native.installedPlugins.length}）
          </div>
          {status!.native.installedPlugins.map((plugin) => (
            <div
              key={plugin.id}
              style={{
                padding: '8px 10px',
                borderRadius: 8,
                border: '1px solid var(--border)',
                background: 'var(--surface)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <div className="flex-inline-wrap" style={{ gap: 6 }}>
                  <strong style={{ fontSize: 12.5 }}>{plugin.displayName}</strong>
                  {plugin.version && (
                    <span className="pill pill-neutral pill-xs mono">
                      v{plugin.version}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busyKey === `uninstall:native:${plugin.id}`}
                  onClick={() => void handleUninstallPlugin(plugin.id, 'native')}
                  title="卸载插件"
                >
                  <Trash2 size={12} />
                </button>
              </div>
              {plugin.loadError && (
                <div style={{ fontSize: 12, color: 'var(--danger)' }}>
                  加载失败：{plugin.loadError}
                </div>
              )}
              {plugin.providerDetails.map((prov) => (
                <div
                  key={prov.providerId}
                  className="flex-inline-wrap"
                  style={{ gap: 6 }}
                >
                  <span className="pill pill-neutral pill-xs mono">
                    {prov.providerId}
                  </span>
                  {prov.methods.map((m) => (
                    <button
                      key={m.index}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={
                        busyKey === `login:native:${prov.providerId}:${m.index}`
                      }
                      onClick={() =>
                        void handleStartNativeMethod(plugin.id, prov, m)
                      }
                    >
                      {m.type === 'api' ? (
                        <KeyRound size={12} />
                      ) : (
                        <LogIn size={12} />
                      )}
                      {m.label}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

      {mode === 'bridge' && status?.bridge.cliAvailable && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)' }}>
            本机 Magpie 内置订阅登录
          </div>
          <div className="chip-row" style={{ gap: 6 }}>
            {(catalog?.builtinBridge ?? []).map((item) => (
              <button
                key={item.id}
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={
                  busyKey === `login:bridge:account:${item.bridgeAccountAgent}`
                }
                onClick={() =>
                  void handleStartBridgeLogin(
                    'account',
                    item.bridgeAccountAgent || item.shortName,
                  )
                }
              >
                <LogIn size={12} />
                登录 {item.name}
              </button>
            ))}
          </div>

          {(status.bridge.installedPlugins ?? []).length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)' }}>
                本机 Magpie 已装插件（{status.bridge.installedPlugins.length}）
              </div>
              {status.bridge.installedPlugins.map((bp) => (
                <div
                  key={bp.packageName}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 8,
                    border: '1px solid var(--border)',
                    background: 'var(--surface)',
                  }}
                >
                  <div className="flex-inline-wrap" style={{ gap: 6 }}>
                    <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                      {bp.name}
                    </span>
                    {bp.providers.map((prov) => (
                      <button
                        key={prov}
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busyKey === `login:bridge:plugin:${prov}`}
                        onClick={() => void handleStartBridgeLogin('plugin', prov)}
                      >
                        <LogIn size={12} />
                        登录 {prov}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busyKey === `uninstall:bridge:${bp.name}`}
                    onClick={() => void handleUninstallPlugin(bp.name, 'bridge')}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Community catalog & custom package install */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)' }}>
            Magpie 社区订阅插件市场（{catalog?.items.length ?? 0}）
          </span>
          <span style={{ fontSize: 11.5, color: 'var(--meta)' }}>
            {catalog?.source === 'remote' ? '已同步 GitHub 社区源' : '内置热门目录'}
          </span>
        </div>

        <div className="input-row stack-mobile" style={{ gap: 6 }}>
          <div style={{ position: 'relative', flex: 1 }}>
            <Search
              size={13}
              style={{
                position: 'absolute',
                left: 10,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--meta)',
                pointerEvents: 'none',
              }}
            />
            <input
              className="input"
              style={{ paddingLeft: 30, height: 34, fontSize: 12.5 }}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索订阅插件：copilot / cline / cursor / workbuddy / trae / kiro…"
            />
          </div>
          <div className="input-row" style={{ gap: 6, flex: 1 }}>
            <input
              className="input mono"
              style={{ height: 34, fontSize: 12 }}
              value={customSpec}
              onChange={(e) => setCustomSpec(e.target.value)}
              placeholder="输入任意包名或短名安装（如 @magpie-community/…）"
            />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ height: 34, flexShrink: 0 }}
              disabled={
                !customSpec.trim() ||
                busyKey !== null ||
                (mode === 'bridge' && !status?.bridge.cliAvailable)
              }
              onClick={() => void handleInstallPlugin(customSpec, mode)}
            >
              <Download size={12} />
              安装
            </button>
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
            gap: 8,
            maxHeight: 240,
            overflowY: 'auto',
            paddingRight: 2,
          }}
        >
          {filteredCatalog.map((item) => {
            const installed =
              mode === 'native'
                ? installedNativePkgSet.has(item.packageName.toLowerCase())
                : installedBridgePkgSet.has(item.packageName.toLowerCase()) ||
                  installedBridgePkgSet.has(item.shortName.toLowerCase());
            const isInstalling =
              busyKey === `install:${mode}:${item.packageName}` ||
              busyKey === `install:${mode}:${item.shortName}`;

            return (
              <div
                key={item.id}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '8px 10px',
                  background: 'var(--surface)',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  gap: 6,
                }}
              >
                <div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                    }}
                  >
                    <strong style={{ fontSize: 12.5 }}>{item.name}</strong>
                    <span className="pill pill-neutral pill-xs mono">
                      {item.providers[0]}
                    </span>
                  </div>
                  <div
                    style={{
                      fontSize: 11.5,
                      color: 'var(--meta)',
                      marginTop: 3,
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    }}
                    title={item.summaryZh || item.summaryEn}
                  >
                    {item.summaryZh || item.summaryEn}
                  </div>
                </div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                  }}
                >
                  <span
                    className="mono"
                    style={{
                      fontSize: 10.5,
                      color: 'var(--meta)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {item.shortName}
                  </span>
                  {installed ? (
                    <span className="pill pill-accent pill-xs">
                      <Check size={10} /> 已安装
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={
                        isInstalling ||
                        (mode === 'bridge' && !status?.bridge.cliAvailable)
                      }
                      onClick={() =>
                        void handleInstallPlugin(
                          mode === 'bridge' ? item.shortName : item.packageName,
                          mode,
                        )
                      }
                    >
                      {isInstalling ? (
                        <span className="spinner" />
                      ) : (
                        <Download size={11} />
                      )}
                      安装
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
