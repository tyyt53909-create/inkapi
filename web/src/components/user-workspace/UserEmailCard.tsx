import { Mail, ShieldCheck } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, formatApiError } from '../../api';

export interface UserEmailCardProps {
  email?: string | null;
  emailVerified?: boolean;
  onReload: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}

export function UserEmailCard(props: UserEmailCardProps) {
  const [editing, setEditing] = useState(false);
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [emailInput, setEmailInput] = useState(props.email ?? '');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const verified = Boolean(props.email && props.emailVerified);

  const handleSendCode = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const trimmed = emailInput.trim();
    if (!trimmed) {
      setError('请输入邮箱地址');
      return;
    }
    setBusy(true);
    try {
      await api.requestEmailCode({ email: trimmed, purpose: 'bind' });
      setEmailInput(trimmed.toLowerCase());
      setStep('code');
      props.onToast('验证码已发送，请查收邮箱', 'success');
    } catch (err) {
      setError(formatApiError(err, '验证码发送失败'));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirm = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    if (!/^\d{6}$/.test(code.trim())) {
      setError('请输入 6 位数字验证码');
      return;
    }
    setBusy(true);
    try {
      await api.confirmEmailCode({
        email: emailInput,
        code: code.trim(),
        purpose: 'bind',
      });
      setCode('');
      setStep('email');
      setEditing(false);
      props.onToast('邮箱绑定成功', 'success');
      props.onReload();
    } catch (err) {
      setError(formatApiError(err, '邮箱绑定失败'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <div className="section-header" style={{ marginBottom: 8 }}>
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <Mail size={16} strokeWidth={1.7} color="var(--muted)" />
          <h2 className="section-title">邮箱验证</h2>
        </div>
        <span
          className={`pill pill-xs ${verified ? 'pill-accent' : 'pill-neutral'}`}
        >
          {verified ? '已验证' : '未绑定'}
        </span>
      </div>

      {!editing && verified ? (
        <div>
          <div className="flex-inline-wrap" style={{ gap: 8 }}>
            <ShieldCheck size={15} strokeWidth={1.8} color="var(--accent)" />
            <span className="mono">{props.email}</span>
          </div>
          <p className="form-hint" style={{ marginTop: 8 }}>
            该邮箱可用于登录、找回密码，以及接收安全提醒。
          </p>
          <div
            className="flex-inline-wrap"
            style={{ justifyContent: 'flex-end', marginTop: 12 }}
          >
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setEmailInput('');
                setStep('email');
                setError('');
                setEditing(true);
              }}
            >
              更换邮箱
            </button>
          </div>
        </div>
      ) : (
        <div>
          <p className="form-hint" style={{ marginTop: 0, marginBottom: 10 }}>
            绑定并验证邮箱后，可使用邮箱登录和自助找回密码。
          </p>
          {step === 'email' ? (
            <form onSubmit={(e) => void handleSendCode(e)}>
              <div className="form-field">
                <label className="form-label" htmlFor="ws-email">
                  邮箱地址
                </label>
                <input
                  id="ws-email"
                  className="input"
                  type="email"
                  autoComplete="email"
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="you@example.com"
                  maxLength={254}
                  required
                />
              </div>
              {error && (
                <div className="field-error" style={{ marginTop: 10 }}>
                  {error}
                </div>
              )}
              <div
                className="flex-inline-wrap"
                style={{ justifyContent: 'flex-end', gap: 8, marginTop: 14 }}
              >
                {verified && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      setEditing(false);
                      setError('');
                    }}
                    disabled={busy}
                  >
                    取消
                  </button>
                )}
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                >
                  {busy && <span className="spinner" />}
                  发送验证码
                </button>
              </div>
            </form>
          ) : (
            <form onSubmit={(e) => void handleConfirm(e)}>
              <div className="form-field">
                <label className="form-label" htmlFor="ws-email-code">
                  验证码
                </label>
                <input
                  id="ws-email-code"
                  className="input mono tabular"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                  placeholder="6 位数字"
                  maxLength={6}
                  autoFocus
                  required
                />
                <span className="form-hint">
                  验证码已发送至 {emailInput}，10 分钟内有效
                </span>
              </div>
              {error && (
                <div className="field-error" style={{ marginTop: 10 }}>
                  {error}
                </div>
              )}
              <div
                className="flex-inline-wrap"
                style={{ justifyContent: 'flex-end', gap: 8, marginTop: 14 }}
              >
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setStep('email');
                    setCode('');
                    setError('');
                  }}
                  disabled={busy}
                >
                  更换邮箱
                </button>
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                >
                  {busy && <span className="spinner" />}
                  确认绑定
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
