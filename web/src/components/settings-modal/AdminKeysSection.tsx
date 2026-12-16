import { Copy, KeyRound, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api, type AdminKeyView, type AdminScope } from '../../api';
import { formatTimeShort } from '../../utils/format';
import { ConfirmDialog } from '../UiPrimitives';
import {
  AdminKeyScopeSelect,
  adminScopeLabel,
} from './AdminKeyScopeSelect';

export function AdminKeysSection(props: {
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const [keys, setKeys] = useState<AdminKeyView[]>([]);
  const [loading, setLoading] = useState(false);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<AdminScope[]>(['stats:read']);
  const [creating, setCreating] = useState(false);
  const [minted, setMinted] = useState<{
    name: string;
    plaintext: string;
  } | null>(null);
  const [revoking, setRevoking] = useState<AdminKeyView | null>(null);
  const [busyId, setBusyId] = useState('');

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listAdminKeys();
      setKeys(res.keys);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '加载失败', 'error');
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleCreate = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      props.onToast('请输入 Admin Key 名称', 'error');
      return;
    }
    setCreating(true);
    try {
      const res = await api.createAdminKey({ name: trimmed, scopes });
      setMinted({ name: res.key.name, plaintext: res.plaintextKey });
      setName('');
      await reload();
      props.onToast('Admin Key 已生成，明文仅显示一次', 'success');
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '创建失败', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleRotate = async (key: AdminKeyView) => {
    setBusyId(key.id);
    try {
      const res = await api.rotateAdminKey(key.id);
      if (res.plaintextKey) {
        setMinted({ name: key.name, plaintext: res.plaintextKey });
      }
      await reload();
      props.onToast('已轮换，明文仅显示一次', 'success');
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '轮换失败', 'error');
    } finally {
      setBusyId('');
    }
  };

  const handleRevoke = async () => {
    if (!revoking) return;
    setBusyId(revoking.id);
    try {
      await api.revokeAdminKey(revoking.id);
      setRevoking(null);
      await reload();
      props.onToast('Admin Key 已吊销', 'success');
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '吊销失败', 'error');
    } finally {
      setBusyId('');
    }
  };

  return (
    <section className="settings-section">
      <div className="section-header">
        <div>
          <h2 className="section-title">
            <ShieldCheck size={15} strokeWidth={2} />
            Admin API Key（机器凭证）
          </h2>
          <p className="section-desc">
            供脚本自动化调用运营查询接口，明文仅在生成 / 轮换时返回一次
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void reload()}
          disabled={loading}
        >
          <RefreshCw size={13} strokeWidth={1.7} />
          刷新
        </button>
      </div>

      {minted && (
        <div className="notice notice-warning" style={{ marginBottom: 12 }}>
          <div style={{ fontWeight: 600 }}>「{minted.name}」明文（仅显示一次）</div>
          <div
            className="mono"
            style={{
              wordBreak: 'break-all',
              fontSize: 12.5,
              margin: '6px 0',
            }}
          >
            {minted.plaintext}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(minted.plaintext)
                  .then(() => props.onToast('已复制', 'success'))
                  .catch(() => props.onToast('复制失败', 'error'));
              }}
            >
              <Copy size={13} strokeWidth={1.7} />
              复制
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setMinted(null)}
            >
              我已保存，关闭
            </button>
          </div>
        </div>
      )}

      <div className="form-grid">
        <div className="form-field">
          <label className="form-label" htmlFor="adm-key-name">
            新 Key 名称
          </label>
          <input
            id="adm-key-name"
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：nightly-report-bot"
            maxLength={80}
          />
        </div>
        <div className="form-field">
          <label className="form-label">权限范围</label>
          <AdminKeyScopeSelect value={scopes} onChange={setScopes} />
        </div>
      </div>
      <div style={{ marginTop: 8 }}>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => void handleCreate()}
          disabled={creating}
        >
          {creating && <span className="spinner" />}
          <KeyRound size={14} strokeWidth={2} />
          生成 Admin Key
        </button>
      </div>

      <div style={{ marginTop: 12 }}>
        {loading && keys.length === 0 ? (
          <div className="skeleton" style={{ height: 80 }} />
        ) : keys.length === 0 ? (
          <div className="empty-state" style={{ padding: '20px 12px' }}>
            <span>尚未创建任何 Admin Key</span>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>名称 / 前缀</th>
                  <th>权限</th>
                  <th>最近使用</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k.id} className={k.enabled ? '' : 'row-disabled'}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{k.name}</div>
                      <div
                        className="mono"
                        style={{ fontSize: 12, color: 'var(--meta)' }}
                      >
                        {k.keyPrefix}••••
                      </div>
                    </td>
                    <td>
                      <div
                        className="flex-inline-wrap"
                        style={{ gap: 4, maxWidth: 220 }}
                      >
                        {k.scopes.length === 0 ? (
                          <span className="pill pill-neutral pill-xs">
                            不限
                          </span>
                        ) : (
                          k.scopes.map((s) => (
                            <span key={s} className="pill pill-accent pill-xs">
                              {adminScopeLabel(s)}
                            </span>
                          ))
                        )}
                        {!k.enabled && (
                          <span className="pill pill-danger pill-xs">
                            已吊销
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="tabular" style={{ fontSize: 12 }}>
                      {k.lastUsedAt
                        ? formatTimeShort(k.lastUsedAt)
                        : '从未使用'}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busyId === k.id || !k.enabled}
                        onClick={() => void handleRotate(k)}
                      >
                        <RefreshCw size={13} strokeWidth={1.7} />
                        轮换
                      </button>{' '}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ color: 'var(--danger)' }}
                        disabled={busyId === k.id || !k.enabled}
                        onClick={() => setRevoking(k)}
                      >
                        <Trash2 size={13} strokeWidth={1.7} />
                        吊销
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={revoking !== null}
        title="吊销 Admin Key"
        message={
          revoking
            ? `确定吊销「${revoking.name}」吗？使用该凭证的脚本将立即 401。`
            : ''
        }
        confirmLabel="确认吊销"
        danger
        busy={busyId !== ''}
        onClose={() => setRevoking(null)}
        onConfirm={() => void handleRevoke()}
      />
    </section>
  );
}
