import { KeyRound, Mail } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, formatApiError } from '../api';
import { useT } from '../i18n';

type ResetStep = 'email' | 'code' | 'password' | 'done';

export interface PasswordResetPanelProps {
  onBack: () => void;
}

export function PasswordResetPanel({ onBack }: PasswordResetPanelProps) {
  const t = useT();
  const [step, setStep] = useState<ResetStep>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handleRequestCode = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const trimmed = email.trim();
    if (!trimmed) {
      setError(t('auth.reset.emailRequired'));
      return;
    }
    setBusy(true);
    try {
      await api.requestEmailCode({ email: trimmed, purpose: 'reset' });
      setEmail(trimmed.toLowerCase());
      setStep('code');
    } catch (err) {
      setError(formatApiError(err, t('auth.reset.sendCodeFailed')));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmCode = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    if (!/^\d{6}$/.test(code.trim())) {
      setError(t('auth.reset.codeFormatErr'));
      return;
    }
    setBusy(true);
    try {
      const res = await api.confirmEmailCode({
        email,
        code: code.trim(),
        purpose: 'reset',
      });
      if (!res.resetToken) {
        setError(t('auth.reset.codeInvalidErr'));
        return;
      }
      setResetToken(res.resetToken);
      setStep('password');
    } catch (err) {
      setError(formatApiError(err, t('auth.reset.codeVerifyFailed')));
    } finally {
      setBusy(false);
    }
  };

  const handleResetPassword = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    if (newPassword.length < 6 || newPassword.length > 128) {
      setError(t('auth.reset.passwordLenErr'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(t('auth.reset.passwordMismatchErr'));
      return;
    }
    setBusy(true);
    try {
      await api.resetPasswordWithEmail({
        email,
        resetToken,
        newPassword,
      });
      setNewPassword('');
      setConfirmPassword('');
      setStep('done');
    } catch (err) {
      setError(formatApiError(err, t('auth.reset.resetFailed')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="brand" style={{ padding: '0 0 18px' }}>
        <span className="brand-mark">
          <KeyRound size={16} strokeWidth={2} />
        </span>
        <div>
          <div className="brand-title">{t('auth.reset.title')}</div>
          <div className="brand-sub">{t('auth.reset.subtitle')}</div>
        </div>
      </div>

      {step === 'email' && (
        <form onSubmit={(e) => void handleRequestCode(e)}>
          <div className="form-field">
            <label className="form-label" htmlFor="reset-email">
              {t('auth.reset.emailLabel')}
            </label>
            <input
              id="reset-email"
              className="input"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              maxLength={254}
              autoFocus
              required
            />
            <span className="form-hint">{t('auth.reset.emailHint')}</span>
          </div>
          {error && <div className="field-error">{error}</div>}
          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', marginTop: 18, height: 40 }}
            disabled={busy}
          >
            {busy && <span className="spinner" />}
            {t('auth.reset.sendCode')}
          </button>
        </form>
      )}

      {step === 'code' && (
        <form onSubmit={(e) => void handleConfirmCode(e)}>
          <div className="form-field">
            <label className="form-label" htmlFor="reset-code">
              {t('auth.reset.codeLabel')}
            </label>
            <input
              id="reset-code"
              className="input mono tabular"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              placeholder={t('auth.reset.codePlaceholder')}
              maxLength={6}
              autoFocus
              required
            />
            <span className="form-hint">
              {t('auth.reset.codeSentHint', { email })}
            </span>
          </div>
          {error && <div className="field-error">{error}</div>}
          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', marginTop: 18, height: 40 }}
            disabled={busy}
          >
            {busy && <span className="spinner" />}
            {t('auth.reset.verifyContinue')}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ width: '100%', marginTop: 8 }}
            onClick={() => {
              setError('');
              setCode('');
              setStep('email');
            }}
            disabled={busy}
          >
            {t('auth.reset.changeEmail')}
          </button>
        </form>
      )}

      {step === 'password' && (
        <form onSubmit={(e) => void handleResetPassword(e)}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
            <div className="form-field">
              <label className="form-label" htmlFor="reset-new-password">
                {t('auth.reset.newPasswordLabel')}
              </label>
              <input
                id="reset-new-password"
                className="input"
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder={t('auth.passwordMinPlaceholder')}
                minLength={6}
                maxLength={128}
                autoFocus
                required
              />
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="reset-confirm-password">
                {t('auth.reset.confirmPasswordLabel')}
              </label>
              <input
                id="reset-confirm-password"
                className="input"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder={t('auth.reset.confirmPasswordPlaceholder')}
                minLength={6}
                maxLength={128}
                required
              />
            </div>
          </div>
          {error && <div className="field-error">{error}</div>}
          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', marginTop: 18, height: 40 }}
            disabled={busy}
          >
            {busy && <span className="spinner" />}
            {t('auth.reset.resetSubmit')}
          </button>
        </form>
      )}

      {step === 'done' && (
        <div>
          <div className="inline-warn-note" style={{ marginTop: 0 }}>
            <Mail size={14} strokeWidth={1.8} />
            <span>{t('auth.reset.doneNotice')}</span>
          </div>
        </div>
      )}

      <button
        type="button"
        className="btn btn-ghost btn-sm"
        style={{ width: '100%', marginTop: 12 }}
        onClick={onBack}
      >
        {t('auth.reset.backToLogin')}
      </button>
    </div>
  );
}
