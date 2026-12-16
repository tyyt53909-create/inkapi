import { MessageCircle, Zap } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, formatApiError, type AuthStatus } from '../api';
import { useT } from '../i18n';
import { LanguageToggleButton } from './LanguageToggleButton';
import { PasswordResetPanel } from './PasswordResetPanel';
import { ThemeToggleButton } from './ThemeToggleButton';
import { UiStyleToggleButton } from './UiStyleToggleButton';
import { SegmentedControl } from './UiPrimitives';
import { OAuthButtons } from './oauth/OAuthButtons';
import { VisitorSupportChat } from './support/SupportChatWidget';

function readOAuthChallengeFromUrl(): string {
  if (typeof window === 'undefined' || !window.location) return '';
  const params = new URLSearchParams(window.location.search);
  return params.get('challenge_id')?.trim() || '';
}

function buildUrlWithoutOAuth2faParams(): string {
  if (typeof window === 'undefined' || !window.location) return '/app/overview';
  const url = new URL(window.location.href);
  url.searchParams.delete('oauth_2fa');
  url.searchParams.delete('challenge_id');
  url.searchParams.delete('provider');
  return `${url.pathname}${url.search}${url.hash}` || '/app/overview';
}

export interface LoginViewProps {
  auth: Pick<
    AuthStatus,
    'passwordConfigured' | 'isLoopback' | 'registrationMode'
  >;
  authMode?: 'login' | 'register';
  loginUsername?: string;
  loginPwd?: string;
  loginErr?: string;
  loggingIn?: boolean;
  need2fa?: boolean;
  totpCode?: string;
  initialOAuthChallengeId?: string;
  onAuthModeChange?: (next: 'login' | 'register') => void;
  onLoginUsernameChange?: (val: string) => void;
  onLoginPwdChange?: (val: string) => void;
  onTotpCodeChange?: (val: string) => void;
  onSubmitLogin?: (e: FormEvent) => void;
  onSubmitTotp?: (e: FormEvent) => void;
  onCancelTotp?: () => void;
  onRegisterSuccess?: (result: {
    grantedCreditCny?: number;
    referralBound?: boolean;
  }) => void | Promise<void>;
}

export function LoginView(props: LoginViewProps) {
  const t = useT();
  const {
    auth,
    authMode = 'login',
    loginUsername = '',
    loginPwd = '',
    loginErr = '',
    loggingIn = false,
  } = props;

  const registrationOpen = auth.registrationMode !== 'closed';
  const inviteMode = auth.registrationMode === 'invite';
  const [oauthChallengeId, setOauthChallengeId] = useState<string>(
    () => props.initialOAuthChallengeId?.trim() || readOAuthChallengeFromUrl(),
  );
  const [oauthTotpCode, setOauthTotpCode] = useState('');
  const [oauthTotpErr, setOauthTotpErr] = useState('');
  const [oauthVerifying, setOauthVerifying] = useState(false);

  const isOAuth2fa = !props.need2fa && Boolean(oauthChallengeId);
  const effectiveNeed2fa = Boolean(props.need2fa || oauthChallengeId);
  const isRegisterMode = !effectiveNeed2fa && authMode === 'register';
  const [showReset, setShowReset] = useState(false);
  const [regStep, setRegStep] = useState<'info' | 'code'>('info');
  const [regEmail, setRegEmail] = useState('');
  const [regUsername, setRegUsername] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirmPwd, setRegConfirmPwd] = useState('');
  const [regInviteCode, setRegInviteCode] = useState('');
  const [regCode, setRegCode] = useState('');
  const [regErr, setRegErr] = useState('');
  const [regNotice, setRegNotice] = useState('');
  const [regBusy, setRegBusy] = useState(false);
  const [supportOpen, setSupportOpen] = useState(false);

  const buildRegistrationInvitePayload = () => {
    const cleaned = regInviteCode.trim();
    return inviteMode
      ? { inviteCode: cleaned || undefined }
      : { referralCode: cleaned || undefined };
  };

  const validateRegistrationInfo = (): string | null => {
    const email = regEmail.trim();
    if (!email) return t('auth.registerEmailRequired');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return t('auth.registerEmailInvalid');
    }
    const name = regUsername.trim();
    if (name.length < 2 || name.length > 32) {
      return t('auth.registerNameLenErr');
    }
    if (!/^[a-zA-Z0-9_.-]+$/.test(name)) {
      return t('auth.registerNameInvalidErr');
    }
    if (regPassword.length < 6 || regPassword.length > 128) {
      return t('auth.passwordLenErr');
    }
    if (regPassword !== regConfirmPwd) {
      return t('auth.passwordMismatchErr');
    }
    if (inviteMode && !regInviteCode.trim()) {
      return t('auth.inviteCodeRequiredErr');
    }
    return null;
  };

  const requestRegistrationCode = async () => {
    await api.requestRegisterCode({
      username: regUsername.trim(),
      displayName: regUsername.trim(),
      email: regEmail.trim().toLowerCase(),
      ...buildRegistrationInvitePayload(),
    });
  };

  const handleRegistrationContinue = async (e: FormEvent) => {
    e.preventDefault();
    setRegErr('');
    setRegNotice('');
    const validationError = validateRegistrationInfo();
    if (validationError) {
      setRegErr(validationError);
      return;
    }
    setRegBusy(true);
    try {
      await requestRegistrationCode();
      setRegCode('');
      setRegStep('code');
    } catch (err) {
      setRegErr(formatApiError(err, t('auth.reset.sendCodeFailed')));
    } finally {
      setRegBusy(false);
    }
  };

  const handleRegistrationResend = async () => {
    setRegErr('');
    setRegNotice('');
    const validationError = validateRegistrationInfo();
    if (validationError) {
      setRegErr(validationError);
      setRegStep('info');
      return;
    }
    setRegBusy(true);
    try {
      await requestRegistrationCode();
      setRegNotice(
        t('auth.registerCodeSentAgain', {
          email: regEmail.trim().toLowerCase(),
        }),
      );
    } catch (err) {
      setRegErr(formatApiError(err, t('auth.reset.sendCodeFailed')));
    } finally {
      setRegBusy(false);
    }
  };

  const handleRegistrationCreate = async (e: FormEvent) => {
    e.preventDefault();
    setRegErr('');
    setRegNotice('');
    const code = regCode.trim();
    if (!/^\d{6}$/.test(code)) {
      setRegErr(t('auth.registerCodeRequired'));
      return;
    }
    setRegBusy(true);
    try {
      const res = await api.register({
        username: regUsername.trim(),
        displayName: regUsername.trim(),
        email: regEmail.trim().toLowerCase(),
        code,
        password: regPassword,
        ...buildRegistrationInvitePayload(),
      });
      setRegStep('info');
      setRegCode('');
      setRegEmail('');
      setRegUsername('');
      setRegPassword('');
      setRegConfirmPwd('');
      setRegInviteCode('');
      setRegErr('');
      setRegNotice('');
      await props.onRegisterSuccess?.(res);
    } catch (err) {
      setRegErr(formatApiError(err, t('auth.registerFailed')));
    } finally {
      setRegBusy(false);
    }
  };

  const handleOAuthTotpSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setOauthTotpErr('');
    if (!oauthChallengeId || !oauthTotpCode.trim()) {
      setOauthTotpErr(t('auth.totpRequiredErr'));
      return;
    }
    setOauthVerifying(true);
    try {
      await api.verifyTotpLogin({
        challengeId: oauthChallengeId,
        totpCode: oauthTotpCode.trim(),
      });
      const cleanPath = buildUrlWithoutOAuth2faParams();
      setOauthChallengeId('');
      setOauthTotpCode('');
      if (typeof window !== 'undefined' && window.location) {
        window.location.replace(cleanPath);
      }
    } catch (err) {
      setOauthTotpErr(
        err instanceof Error ? err.message : t('auth.totpFailedErr'),
      );
    } finally {
      setOauthVerifying(false);
    }
  };

  const handleCancelOAuthTotp = () => {
    setOauthChallengeId('');
    setOauthTotpCode('');
    setOauthTotpErr('');
    if (typeof window !== 'undefined' && window.history) {
      window.history.replaceState({}, '', buildUrlWithoutOAuth2faParams());
    }
  };

  if (showReset) {
    return (
      <div className="login-shell">
        <div className="login-theme-corner">
          <LanguageToggleButton size="compact" />
          <UiStyleToggleButton variant="pill" />
          <ThemeToggleButton variant="pill" />
        </div>
        <div className="login-card">
          <PasswordResetPanel onBack={() => setShowReset(false)} />
        </div>
      </div>
    );
  }

  return (
    <div className="login-shell">
      <div className="login-theme-corner">
        <LanguageToggleButton size="compact" />
        <ThemeToggleButton variant="pill" />
      </div>
      <div className="login-card">
        <div className="brand" style={{ padding: '0 0 18px' }}>
          <span className="brand-mark">
            <Zap size={16} strokeWidth={2} />
          </span>
          <div>
            <div className="brand-title">Flash Studio</div>
            <div className="brand-sub">{t('auth.brandSub')}</div>
          </div>
        </div>

        {!effectiveNeed2fa && (
          <div style={{ marginBottom: 16 }}>
            <SegmentedControl
              options={[
                { value: 'login' as const, label: t('auth.modeLogin') },
                {
                  value: 'register' as const,
                  label: inviteMode
                    ? t('auth.modeRegisterInvite')
                    : t('auth.modeRegisterOpen'),
                },
              ]}
              value={isRegisterMode ? 'register' : 'login'}
              onChange={(next) => {
                setRegErr('');
                setRegNotice('');
                props.onAuthModeChange?.(next);
              }}
            />
          </div>
        )}

        {!isRegisterMode && !auth.passwordConfigured && !auth.isLoopback && (
          <div
            className="inline-warn-note"
            style={{ marginTop: 0, marginBottom: 14 }}
          >
            <span>{t('auth.remoteBlockedWarn')}</span>
          </div>
        )}

        {isRegisterMode ? (
          !registrationOpen ? (
            <div
              className="inline-warn-note"
              style={{ marginTop: 0, marginBottom: 14 }}
            >
              <span>{t('auth.registrationClosed')}</span>
            </div>
          ) : regStep === 'info' ? (
            <form onSubmit={(e) => void handleRegistrationContinue(e)}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
                <div className="form-field">
                  <label className="form-label" htmlFor="reg-email">
                    {t('auth.registerEmailLabel')}
                  </label>
                  <input
                    id="reg-email"
                    className="input"
                    type="email"
                    autoComplete="email"
                    value={regEmail}
                    onChange={(e) => setRegEmail(e.target.value)}
                    placeholder={t('auth.registerEmailPlaceholder')}
                    maxLength={254}
                    autoFocus
                    required
                  />
                </div>
                <div className="form-field">
                  <label className="form-label" htmlFor="reg-username">
                    {t('auth.registerNameLabel')}
                  </label>
                  <input
                    id="reg-username"
                    className="input"
                    type="text"
                    autoComplete="username"
                    value={regUsername}
                    onChange={(e) => setRegUsername(e.target.value)}
                    placeholder={t('auth.registerNamePlaceholder')}
                    maxLength={32}
                    required
                  />
                </div>
                <div className="form-field">
                  <label className="form-label" htmlFor="reg-password">
                    {t('auth.loginPassword')}
                  </label>
                  <input
                    id="reg-password"
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={regPassword}
                    onChange={(e) => setRegPassword(e.target.value)}
                    placeholder={t('auth.passwordMinPlaceholder')}
                    minLength={6}
                    maxLength={128}
                    required
                  />
                </div>
                <div className="form-field">
                  <label className="form-label" htmlFor="reg-confirm-password">
                    {t('auth.confirmPasswordLabel')}
                  </label>
                  <input
                    id="reg-confirm-password"
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={regConfirmPwd}
                    onChange={(e) => setRegConfirmPwd(e.target.value)}
                    placeholder={t('auth.confirmPasswordPlaceholder')}
                    minLength={6}
                    maxLength={128}
                    required
                  />
                </div>
                <div className="form-field">
                  <label className="form-label" htmlFor="reg-invite">
                    {inviteMode
                      ? t('auth.inviteCode')
                      : t('auth.referralCodeOptional')}
                  </label>
                  <input
                    id="reg-invite"
                    className="input mono"
                    type="text"
                    value={regInviteCode}
                    onChange={(e) =>
                      setRegInviteCode(e.target.value.toUpperCase())
                    }
                    placeholder={
                      inviteMode
                        ? t('auth.inviteCodePlaceholder')
                        : t('auth.referralCodePlaceholder')
                    }
                    required={inviteMode}
                  />
                  {!inviteMode && (
                    <span className="form-hint">
                      {t('auth.referralCodeHint')}
                    </span>
                  )}
                </div>
                {regErr && <div className="field-error">{regErr}</div>}
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: '100%', marginTop: 18, height: 40 }}
                disabled={regBusy}
              >
                {regBusy && <span className="spinner" />}
                {t('auth.registerContinue')}
              </button>
            </form>
          ) : (
            <form onSubmit={(e) => void handleRegistrationCreate(e)}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
                <div className="inline-warn-note" style={{ margin: 0 }}>
                  <span>
                    {t('auth.registerCodeSentHint', {
                      email: regEmail.trim().toLowerCase(),
                    })}
                  </span>
                </div>
                <div className="form-field">
                  <label className="form-label" htmlFor="reg-code">
                    {t('auth.registerCodeLabel')}
                  </label>
                  <input
                    id="reg-code"
                    className="input mono tabular"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={regCode}
                    onChange={(e) =>
                      setRegCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                    }
                    placeholder={t('auth.registerCodePlaceholder')}
                    maxLength={6}
                    autoFocus
                    required
                  />
                  {regNotice && (
                    <span className="form-hint">{regNotice}</span>
                  )}
                </div>
                {regErr && <div className="field-error">{regErr}</div>}
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: '100%', marginTop: 18, height: 40 }}
                disabled={regBusy}
              >
                {regBusy && <span className="spinner" />}
                {t('auth.registerCreate')}
              </button>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: 8,
                  marginTop: 8,
                }}
              >
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ flex: 1 }}
                  onClick={() => {
                    setRegStep('info');
                    setRegErr('');
                    setRegNotice('');
                  }}
                  disabled={regBusy}
                >
                  {t('auth.registerBack')}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ flex: 1 }}
                  onClick={() => void handleRegistrationResend()}
                  disabled={regBusy}
                >
                  {t('auth.registerResend')}
                </button>
              </div>
            </form>
          )
        ) : effectiveNeed2fa ? (
          <form
            onSubmit={(e) => {
              if (isOAuth2fa) {
                void handleOAuthTotpSubmit(e);
              } else {
                props.onSubmitTotp?.(e);
              }
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="inline-warn-note" style={{ margin: 0 }}>
                <span>{t('auth.totpPrompt')}</span>
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="login-totp">
                  {t('auth.totpLabel')}
                </label>
                <input
                  id="login-totp"
                  className="input mono"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={isOAuth2fa ? oauthTotpCode : (props.totpCode ?? '')}
                  onChange={(e) => {
                    const sanitized = e.target.value
                      .replace(/[^0-9a-zA-Z-]/g, '')
                      .slice(0, 16);
                    if (isOAuth2fa) {
                      setOauthTotpCode(sanitized);
                    } else {
                      props.onTotpCodeChange?.(sanitized);
                    }
                  }}
                  placeholder={t('auth.totpPlaceholder')}
                  maxLength={16}
                  autoFocus
                  required
                />
                {(isOAuth2fa ? oauthTotpErr : loginErr) && (
                  <div className="field-error">
                    {isOAuth2fa ? oauthTotpErr : loginErr}
                  </div>
                )}
              </div>
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              style={{ width: '100%', marginTop: 18, height: 40 }}
              disabled={isOAuth2fa ? oauthVerifying : loggingIn}
            >
              {(isOAuth2fa ? oauthVerifying : loggingIn) && (
                <span className="spinner" />
              )}
              {t('auth.totpSubmit')}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ width: '100%', marginTop: 8, height: 36 }}
              onClick={() => {
                if (isOAuth2fa) {
                  handleCancelOAuthTotp();
                } else {
                  props.onCancelTotp?.();
                }
              }}
              disabled={isOAuth2fa ? oauthVerifying : loggingIn}
            >
              {isOAuth2fa
                ? t('auth.totpCancelOAuth')
                : t('auth.totpCancelPassword')}
            </button>
          </form>
        ) : (
          <form onSubmit={(e) => props.onSubmitLogin?.(e)}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="form-field">
                <label className="form-label" htmlFor="login-username">
                  {t('auth.usernameOrEmail')}
                </label>
                <input
                  id="login-username"
                  className="input"
                  type="text"
                  autoComplete="username"
                  value={loginUsername}
                  onChange={(e) =>
                    props.onLoginUsernameChange?.(e.target.value)
                  }
                  placeholder={t('auth.usernameOrEmailPlaceholder')}
                  autoFocus
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="login-password">
                  {t('auth.password')}
                </label>
                <input
                  id="login-password"
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  value={loginPwd}
                  onChange={(e) => props.onLoginPwdChange?.(e.target.value)}
                  placeholder={t('auth.passwordPlaceholder')}
                  required
                />
                {loginErr && <div className="field-error">{loginErr}</div>}
              </div>
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              style={{ width: '100%', marginTop: 18, height: 40 }}
              disabled={loggingIn}
            >
              {loggingIn && <span className="spinner" />}
              {t('auth.loginSubmit')}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ width: '100%', marginTop: 8 }}
              onClick={() => setShowReset(true)}
            >
              {t('auth.forgotPassword')}
            </button>
          </form>
        )}

        {!effectiveNeed2fa &&
          (!isRegisterMode || (registrationOpen && regStep === 'info')) && (
            <OAuthButtons
              mode={isRegisterMode ? 'register' : 'login'}
              inviteCode={inviteMode ? regInviteCode : undefined}
              registrationMode={auth.registrationMode}
            />
          )}

        <div
          style={{
            marginTop: 16,
            paddingTop: 12,
            borderTop: '1px solid var(--border-soft)',
            display: 'flex',
            justifyContent: 'center',
            gap: 14,
            fontSize: 12,
          }}
        >
          <a href="/pricing" style={{ color: 'var(--accent)', textDecoration: 'none' }}>
            {t('auth.footerPricing')}
          </a>
          <span style={{ color: 'var(--border-strong)' }}>·</span>
          <a href="/status" style={{ color: 'var(--muted)', textDecoration: 'none' }}>
            {t('auth.footerStatus')}
          </a>
          <span style={{ color: 'var(--border-strong)' }}>·</span>
          <button
            type="button"
            className="login-support-link"
            onClick={() => setSupportOpen(true)}
          >
            <MessageCircle size={13} strokeWidth={1.8} />
            <span>{t('support.triggerShort')}</span>
          </button>
        </div>
      </div>
      <VisitorSupportChat
        open={supportOpen}
        onClose={() => setSupportOpen(false)}
        context={{
          source: isRegisterMode ? 'register' : 'login',
          lastError: loginErr || regErr || undefined,
          page:
            typeof window !== 'undefined' ? window.location.pathname : '/app',
        }}
        visitorName={isRegisterMode ? regUsername : loginUsername}
        visitorEmail={isRegisterMode ? regEmail : undefined}
      />
    </div>
  );
}
