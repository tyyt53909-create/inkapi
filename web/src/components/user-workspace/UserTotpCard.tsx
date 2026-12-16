import QRCode from 'qrcode';
import { Check, KeyRound, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api';

export interface UserTotpCardProps {
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}

const NOTE: React.CSSProperties = {
  margin: '0 0 10px',
  color: 'var(--fg-2)',
  fontSize: 13,
};
const BOX: React.CSSProperties = {
  padding: '8px 10px',
  borderRadius: 8,
  background: 'var(--bg-3)',
  fontSize: 13,
};

export function UserTotpCard(props: UserTotpCardProps) {
  const [enabled, setEnabled] = useState(false);
  const [remaining, setRemaining] = useState(0);
  const [loading, setLoading] = useState(true);
  const [secret, setSecret] = useState('');
  const [otpauthUrl, setOtpauthUrl] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [confirmCode, setConfirmCode] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [offPwd, setOffPwd] = useState('');
  const [offCode, setOffCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const refresh = useCallback(async () => {
    try {
      const s = await api.getTotpStatus();
      setEnabled(s.enabled);
      setRemaining(s.backupCodesRemaining);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '加载两步验证状态失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!otpauthUrl) {
      setQrDataUrl('');
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(otpauthUrl, { width: 192, margin: 1 })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [otpauthUrl]);

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      props.onToast(`${label}已复制`, 'success');
    } catch {
      props.onToast('复制失败，请手动选择复制', 'error');
    }
  };

  const startSetup = async () => {
    setErr('');
    setBusy(true);
    try {
      const res = await api.setupTotp();
      setSecret(res.secret);
      setOtpauthUrl(res.otpauthUrl);
      setConfirmCode('');
      setBackupCodes([]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '开启失败');
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (e: FormEvent) => {
    e.preventDefault();
    setErr('');
    if (!confirmCode.trim()) {
      setErr('请输入验证器中的 6 位验证码');
      return;
    }
    setBusy(true);
    try {
      const res = await api.confirmTotp(confirmCode.trim());
      setBackupCodes(res.backupCodes);
      setSecret('');
      setOtpauthUrl('');
      setConfirmCode('');
      await refresh();
      props.onToast('两步验证已开启', 'success');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '验证码不正确');
    } finally {
      setBusy(false);
    }
  };

  const disable = async (e: FormEvent) => {
    e.preventDefault();
    setErr('');
    if (!offPwd) {
      setErr('请输入登录密码');
      return;
    }
    if (!offCode.trim()) {
      setErr('请输入 6 位验证码');
      return;
    }
    setBusy(true);
    try {
      await api.disableTotp({ password: offPwd, code: offCode.trim() });
      setOffPwd('');
      setOffCode('');
      await refresh();
      props.onToast('两步验证已关闭', 'info');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '关闭失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <div className="section-header">
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <ShieldCheck size={16} strokeWidth={1.7} color="var(--muted)" />
          <h2 className="section-title">两步验证（TOTP）</h2>
        </div>
        {!loading && (
          <span className={`pill pill-xs ${enabled ? 'pill-accent' : 'pill-neutral'}`}>
            {enabled ? '已开启' : '未开启'}
          </span>
        )}
      </div>
      {loading ? (
        <div className="skeleton" style={{ height: 64 }} />
      ) : backupCodes.length > 0 ? (
          <div>
            <p style={NOTE}>请立即保存 10 个备份码（仅展示一次）：验证器不可用时可用任意一个代替验证码，每个仅可使用一次。</p>
            <div className="mono" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 12 }}>
              {backupCodes.map((c) => (
                <span key={c} style={BOX}>{c}</span>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyText(backupCodes.join('\n'), '备份码')}>复制全部</button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => { setBackupCodes([]); void refresh(); }}>
                <Check size={14} strokeWidth={2} />我已妥善保存
              </button>
            </div>
          </div>
      ) : !enabled ? (
        secret ? (
          <div>
            <p style={NOTE}>用验证器 App 扫描二维码（或手动输入密钥），再输入 6 位验证码完成绑定。</p>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 12 }}>
              {qrDataUrl ? (
                <img src={qrDataUrl} alt="TOTP 绑定二维码" width={192} height={192} style={{ borderRadius: 12, border: '1px solid var(--line)' }} />
              ) : (
                <div className="skeleton" style={{ width: 192, height: 192 }} />
              )}
              <div style={{ flex: '1 1 200px', minWidth: 200 }}>
                <div className="form-label">密钥明文</div>
                <div className="mono" style={{ ...BOX, wordBreak: 'break-all', marginBottom: 8 }}>{secret}</div>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyText(secret, '密钥')}>复制密钥</button>
              </div>
            </div>
            <form onSubmit={(e) => void confirm(e)}>
              <div className="input-row">
                <input className="input mono" value={confirmCode} onChange={(e) => setConfirmCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                  placeholder="6 位验证码" inputMode="numeric" maxLength={6} aria-label="确认验证码" />
                <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
                  {busy && <span className="spinner" />}确认绑定
                </button>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                  onClick={() => { setSecret(''); setOtpauthUrl(''); setConfirmCode(''); setErr(''); }}>取消</button>
              </div>
            </form>
          </div>
        ) : (
          <div>
            <p style={NOTE}>开启后登录需输入验证器 6 位验证码，验证器丢失时可用备份码登录。</p>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void startSetup()} disabled={busy}>
              {busy && <span className="spinner" />}<KeyRound size={14} strokeWidth={1.8} />开启两步验证
            </button>
          </div>
        )
      ) : (
        <div>
          <p style={NOTE}>当前已开启，剩余可用备份码 <strong>{remaining}</strong> 个。关闭需同时验证登录密码与验证码。</p>
          <form onSubmit={(e) => void disable(e)}>
            <div className="form-grid">
              <div className="form-field">
                <label className="form-label" htmlFor="totp-off-pwd">登录密码</label>
                <input id="totp-off-pwd" className="input" type="password" autoComplete="current-password"
                  value={offPwd} onChange={(e) => setOffPwd(e.target.value)} placeholder="输入登录密码" maxLength={128} required />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="totp-off-code">验证码 / 备份码</label>
                <input id="totp-off-code" className="input mono" value={offCode}
                  onChange={(e) => setOffCode(e.target.value.replace(/[^0-9a-zA-Z-]/g, '').slice(0, 16))}
                  placeholder="6 位验证码" maxLength={16} required />
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
              <button type="submit" className="btn btn-secondary btn-sm" disabled={busy}>
                {busy && <span className="spinner" />}关闭两步验证
              </button>
            </div>
          </form>
        </div>
      )}
      {err && <div className="field-error" style={{ marginTop: 10 }}>{err}</div>}
    </div>
  );
}
