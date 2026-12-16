import {
  Check,
  Database,
  Download,
  KeyRound,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api, type UserAlertSettingsView } from '../../api';
import { clearUserPreferences, loadUserPreferences, saveUserPreferences } from '../../utils/preferences';
import { useI18n } from '../../i18n';
import { LanguageToggleButton } from '../LanguageToggleButton';
import { ThemeToggleButton } from '../ThemeToggleButton';
import { UiStyleToggleButton } from '../UiStyleToggleButton';
import { SegmentedControl, ToggleSwitch } from '../UiPrimitives';
import { UserAlertSettingsCard } from './UserAlertSettingsCard';
import { UserEmailCard } from './UserEmailCard';
import { UserSessionsCard } from './UserSessionsCard';
import { UserTotpCard } from './UserTotpCard';
import { OAuthBindingsCard } from '../oauth/OAuthBindingsCard';
import { ReferralDashboardCard } from '../referrals/ReferralDashboardCard';
import {
  SOURCE_PRESET_CARDS,
  type AccountSourceState,
  type SourcePreset,
} from './user-workspace-helpers';

export type UserSettingsSubTab = 'preferences' | 'security';

export interface UserSettingsTabProps {
  initialSubTab?: UserSettingsSubTab;
  currentSourcePreset: AccountSourceState;
  savingSourcePref: boolean;
  onSelectSourcePreset: (preset: SourcePreset) => void;
  alerts?: UserAlertSettingsView | null;
  privacyRedactionEnabled?: boolean;
  exposedModels?: string[];
  unitName: string;
  profileName: string;
  onProfileNameChange: (val: string) => void;
  savingProfile: boolean;
  onSaveProfile: (e: FormEvent) => void;
  userEmail?: string | null;
  emailVerified?: boolean;
  hasPassword?: boolean;
  onPasswordChanged: () => void;
  onReloadBase: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}

export function UserSettingsTab(props: UserSettingsTabProps) {
  const { isEn, t } = useI18n();
  const hasPassword = props.hasPassword !== false;
  const [subTab, setSubTab] = useState<UserSettingsSubTab>(
    props.initialSubTab ?? 'preferences',
  );
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [savingPwd, setSavingPwd] = useState(false);
  const [pwdError, setPwdError] = useState('');
  const [oauthRefreshKey, setOauthRefreshKey] = useState(0);
  const [initialPreferences] = useState(loadUserPreferences);
  const [prefModel, setPrefModel] = useState(initialPreferences.defaultModel);
  const [prefTemperature, setPrefTemperature] = useState(
    initialPreferences.defaultTemperature,
  );
  const [prefMaxTokens, setPrefMaxTokens] = useState(
    initialPreferences.defaultMaxTokens,
  );
  const [prefShowUsageFooter, setPrefShowUsageFooter] = useState(
    initialPreferences.showUsageFooter,
  );
  const [prefStatsRange, setPrefStatsRange] = useState<'7' | '30'>(
    initialPreferences.defaultStatsRange,
  );
  const [savingPrefs, setSavingPrefs] = useState(false);

  useEffect(() => {
    if (props.initialSubTab) {
      setSubTab(props.initialSubTab);
    }
  }, [props.initialSubTab]);

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    setPwdError('');

    if (hasPassword && !currentPassword) {
      setPwdError('请输入当前密码');
      return;
    }
    if (newPassword.length < 6 || newPassword.length > 128) {
      setPwdError('新密码长度需为 6–128 位');
      return;
    }
    if (hasPassword && newPassword === currentPassword) {
      setPwdError('新密码不能与当前密码相同');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwdError('两次输入的新密码不一致');
      return;
    }

    setSavingPwd(true);
    try {
      await api.changePassword(
        hasPassword ? { currentPassword, newPassword } : { newPassword },
      );
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setOauthRefreshKey((k) => k + 1);
      props.onToast(hasPassword ? '密码已更新' : '登录密码已设置', 'success');
      props.onPasswordChanged();
      props.onReloadBase();
    } catch (err) {
      setPwdError(
        err instanceof Error
          ? err.message
          : hasPassword
            ? '修改密码失败'
            : '设置密码失败',
      );
    } finally {
      setSavingPwd(false);
    }
  };

  const handleSavePreferences = () => {
    const temp = Number(prefTemperature);
    const maxTokens = Number(prefMaxTokens);
    if (!Number.isFinite(temp) || temp < 0 || temp > 2) {
      props.onToast('Temperature 需在 0–2 之间', 'error');
      return;
    }
    if (
      !Number.isFinite(maxTokens) ||
      maxTokens < 1 ||
      maxTokens > 32768 ||
      !Number.isInteger(maxTokens)
    ) {
      props.onToast('Max Tokens 需为 1–32768 的整数', 'error');
      return;
    }
    setSavingPrefs(true);
    saveUserPreferences({
      defaultModel: prefModel,
      defaultTemperature: String(temp),
      defaultMaxTokens: String(maxTokens),
      showUsageFooter: prefShowUsageFooter,
      defaultStatsRange: prefStatsRange,
    });
    setSavingPrefs(false);
    props.onToast('偏好已保存，下次进入试玩 / 概览时生效', 'success');
  };

  const handleResetPreferences = () => {
    clearUserPreferences();
    setPrefModel('');
    setPrefTemperature('0.7');
    setPrefMaxTokens('2048');
    setPrefShowUsageFooter(true);
    setPrefStatsRange('7');
    props.onToast('已恢复默认偏好', 'success');
  };

  const openExport = (path: string) => {
    window.open(path, '_blank', 'noopener');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div className="page-header" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="page-title">{t('workspace.settings.title')}</h1>
          <p className="page-subtitle">{t('workspace.settings.subtitle')}</p>
        </div>
        <SegmentedControl<UserSettingsSubTab>
          value={subTab}
          onChange={setSubTab}
          ariaLabel={t('workspace.settings.title')}
          options={[
            {
              value: 'preferences',
              label: isEn ? 'Compute & Alerts' : '算力偏好与预警',
            },
            {
              value: 'security',
              label: isEn ? 'Account & Security' : '账号与安全',
            },
          ]}
        />
      </div>

      {subTab === 'preferences' ? (
        <div className="ws-settings-grid">
          <div className="card">
            <div className="section-header" style={{ marginBottom: 8 }}>
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <SlidersHorizontal size={16} strokeWidth={1.7} color="var(--muted)" />
                <h2 className="section-title">
                  {t('workspace.settings.languageCardTitle')}
                </h2>
              </div>
              <span className="pill pill-neutral pill-xs">
                {isEn ? 'Synced with Website' : '与官网双向同步'}
              </span>
            </div>
            <p style={{ margin: '0 0 12px', fontSize: 12.5, color: 'var(--muted)' }}>
              {t('workspace.settings.languageCardDesc')}
            </p>
            <div className="flex-inline-wrap" style={{ gap: 10, marginBottom: 14 }}>
              <LanguageToggleButton size="full" />
              <ThemeToggleButton variant="pill" />
            </div>
            <div
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: 'var(--fg-2)',
                marginBottom: 8,
              }}
            >
              {t('nav.actions.uiStyleSectionLabel')}
            </div>
            <UiStyleToggleButton variant="cards" />
          </div>

          <UserAlertSettingsCard
            alerts={props.alerts}
            unitName={props.unitName}
            onReloadBase={props.onReloadBase}
            onToast={props.onToast}
          />

          <div className="card">
            <div className="section-header" style={{ marginBottom: 8 }}>
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <ShieldCheck size={16} strokeWidth={1.7} color="var(--muted)" />
                <h2 className="section-title">
                  {t('workspace.settings.sourcePolicyTitle')}
                </h2>
              </div>
              <span className="pill pill-neutral pill-xs">
                {isEn ? 'Global Default' : '全局默认'}
              </span>
            </div>

            <div className="ws-pref-options">
              {SOURCE_PRESET_CARDS.map((opt) => {
                const active = props.currentSourcePreset === opt.value;
                const title = isEn
                  ? opt.value === 'all'
                    ? t('workspace.settings.sourceAll')
                    : opt.value === 'no_sub'
                      ? t('workspace.settings.sourceNoRelay')
                      : t('workspace.settings.sourceOfficialOnly')
                  : opt.title;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`ws-pref-option ${active ? 'active' : ''}`}
                    onClick={() => props.onSelectSourcePreset(opt.value)}
                    disabled={props.savingSourcePref}
                  >
                    <div>
                      <div className="ws-pref-title">{title}</div>
                      {!isEn && <div className="ws-pref-sub">{opt.sub}</div>}
                    </div>
                    {active && (
                      <Check size={16} strokeWidth={2.2} color="var(--accent)" />
                    )}
                  </button>
                );
              })}
            </div>

            <div className="priv-status-strip">
              <span className="flex-inline-wrap" style={{ gap: 6 }}>
                <ShieldCheck
                  size={14}
                  strokeWidth={1.8}
                  color={
                    props.privacyRedactionEnabled
                      ? 'var(--accent)'
                      : 'var(--meta)'
                  }
                />
                <span>
                  {isEn
                    ? 'Reversible Prompt Redaction Firewall'
                    : '网关隐私脱敏防火墙'}
                </span>
              </span>
              <span
                className={`pill pill-xs ${props.privacyRedactionEnabled ? 'pill-accent' : 'pill-neutral'}`}
              >
                {props.privacyRedactionEnabled
                  ? isEn
                    ? 'Active · Masks secrets outbound & restores in-stream'
                    : '已开启 · 发前屏蔽密钥并自动还原'
                  : t('common.disabled')}
              </span>
            </div>
          </div>

          <div className="card">
            <div className="section-header" style={{ marginBottom: 8 }}>
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <SlidersHorizontal
                  size={16}
                  strokeWidth={1.7}
                  color="var(--muted)"
                />
                <h2 className="section-title">试玩默认参数</h2>
              </div>
              <span className="pill pill-neutral pill-xs">本机偏好</span>
            </div>

            <div className="form-grid">
              <div className="form-field full">
                <label className="form-label" htmlFor="ws-pref-model">
                  默认模型
                </label>
                <select
                  id="ws-pref-model"
                  className="select mono"
                  value={prefModel}
                  onChange={(e) => setPrefModel(e.target.value)}
                >
                  <option value="">跟随当前公开模型</option>
                  {(props.exposedModels ?? []).map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="ws-pref-temp">
                  Temperature（0–2）
                </label>
                <input
                  id="ws-pref-temp"
                  className="input tabular"
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  value={prefTemperature}
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setPrefTemperature(e.target.value)}
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="ws-pref-max-tokens">
                  Max Tokens
                </label>
                <input
                  id="ws-pref-max-tokens"
                  className="input tabular"
                  type="number"
                  min={1}
                  max={32768}
                  step={1}
                  value={prefMaxTokens}
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setPrefMaxTokens(e.target.value)}
                />
              </div>
            </div>

            <div
              className="flex-inline-wrap"
              style={{
                justifyContent: 'space-between',
                gap: 10,
                marginTop: 14,
                paddingTop: 12,
                borderTop: '1px solid var(--border-soft)',
              }}
            >
              <div>
                <div className="ws-pref-title">回答下显示耗时与费用</div>
                <div className="ws-pref-sub">
                  关闭后只保留回答正文和思考时间线
                </div>
              </div>
              <ToggleSwitch
                checked={prefShowUsageFooter}
                onChange={setPrefShowUsageFooter}
                ariaLabel="显示回答耗时与费用"
              />
            </div>

            <div
              className="flex-inline-wrap"
              style={{ justifyContent: 'flex-end', gap: 8, marginTop: 14 }}
            >
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={handleResetPreferences}
              >
                恢复默认
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleSavePreferences}
                disabled={savingPrefs}
              >
                {savingPrefs && <span className="spinner" />}
                保存偏好
              </button>
            </div>
          </div>

          <div className="card ws-settings-span-2">
            <div className="section-header" style={{ marginBottom: 8 }}>
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <Database size={16} strokeWidth={1.7} color="var(--muted)" />
                <h2 className="section-title">显示与数据</h2>
              </div>
            </div>

            <div className="ws-settings-wide-row">
              <div className="form-field ws-settings-range-field">
                <span className="form-label">概览默认统计窗口</span>
                <SegmentedControl<'7' | '30'>
                  options={[
                    { value: '7', label: '近 7 天' },
                    { value: '30', label: '近 30 天' },
                  ]}
                  value={prefStatsRange}
                  onChange={setPrefStatsRange}
                  ariaLabel="默认统计窗口"
                />
              </div>

              <div className="ws-settings-export-block">
                <div className="form-label" style={{ marginBottom: 8 }}>
                  导出我的数据
                </div>
                <div className="ws-settings-export-grid">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => openExport(api.buildMyLogsExportUrl('csv'))}
                  >
                    <Download size={13} strokeWidth={1.7} />
                    调用日志 CSV
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => openExport(api.buildMyLogsExportUrl('json'))}
                  >
                    <Download size={13} strokeWidth={1.7} />
                    调用日志 JSON
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => openExport(api.buildMyLedgerExportUrl('csv'))}
                  >
                    <Download size={13} strokeWidth={1.7} />
                    账单流水 CSV
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => openExport(api.buildMyLedgerExportUrl('json'))}
                  >
                    <Download size={13} strokeWidth={1.7} />
                    账单流水 JSON
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="card">
            <div className="section-header">
              <div className="flex-inline-wrap" style={{ gap: 8 }}>
                <Sparkles size={16} strokeWidth={1.7} color="var(--muted)" />
                <h2 className="section-title">个人资料</h2>
              </div>
            </div>
            <form
              onSubmit={props.onSaveProfile}
              className="input-row stack-mobile"
            >
              <input
                className="input"
                value={props.profileName}
                onChange={(e) => props.onProfileNameChange(e.target.value)}
                placeholder="显示昵称"
                maxLength={60}
                aria-label="显示昵称"
              />
              <button
                type="submit"
                className="btn btn-secondary"
                disabled={props.savingProfile}
              >
                {props.savingProfile && <span className="spinner" />}
                保存昵称
              </button>
            </form>
          </div>

          <div className="ws-settings-grid">
            <UserEmailCard
              email={props.userEmail ?? null}
              emailVerified={Boolean(props.emailVerified)}
              onReload={props.onReloadBase}
              onToast={props.onToast}
            />

            <div className="card">
              <div className="section-header">
                <div className="flex-inline-wrap" style={{ gap: 8 }}>
                  <KeyRound size={16} strokeWidth={1.7} color="var(--muted)" />
                  <h2 className="section-title">
                    {hasPassword ? '修改登录密码' : '设置登录密码'}
                  </h2>
                </div>
              </div>

              {!hasPassword && (
                <p
                  style={{
                    margin: '0 0 12px',
                    fontSize: 12.5,
                    lineHeight: 1.55,
                    color: 'var(--muted)',
                  }}
                >
                  当前账号尚未设置本地登录密码（通过第三方 OAuth 注册）。设置密码后可使用用户名密码登录，并支持解绑第三方账号。
                </p>
              )}

              <form onSubmit={(e) => void handleChangePassword(e)}>
                <div className="form-grid">
                  {hasPassword && (
                    <div className="form-field full">
                      <label className="form-label" htmlFor="ws-current-pwd">
                        当前密码
                      </label>
                      <input
                        id="ws-current-pwd"
                        className="input"
                        type="password"
                        autoComplete="current-password"
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        placeholder="输入当前登录密码"
                        maxLength={128}
                        required
                      />
                    </div>
                  )}
                  <div className="form-field">
                    <label className="form-label" htmlFor="ws-new-pwd">
                      新密码
                    </label>
                    <input
                      id="ws-new-pwd"
                      className="input"
                      type="password"
                      autoComplete="new-password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="至少 6 位"
                      minLength={6}
                      maxLength={128}
                      required
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-label" htmlFor="ws-confirm-pwd">
                      确认新密码
                    </label>
                    <input
                      id="ws-confirm-pwd"
                      className="input"
                      type="password"
                      autoComplete="new-password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="再次输入新密码"
                      minLength={6}
                      maxLength={128}
                      required
                    />
                  </div>
                </div>

                {pwdError && (
                  <div className="field-error" style={{ marginTop: 10 }}>
                    {pwdError}
                  </div>
                )}

                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'flex-end',
                    marginTop: 14,
                  }}
                >
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={savingPwd}
                  >
                    {savingPwd && <span className="spinner" />}
                    {hasPassword ? '更新密码' : '设置密码'}
                  </button>
                </div>
              </form>
            </div>
          </div>

          <OAuthBindingsCard key={oauthRefreshKey} onToast={props.onToast} />
          <ReferralDashboardCard onToast={props.onToast} />
          <UserTotpCard onToast={props.onToast} />
          <UserSessionsCard onToast={props.onToast} />
        </div>
      )}
    </div>
  );
}
