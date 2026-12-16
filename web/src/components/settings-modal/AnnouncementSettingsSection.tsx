import { History, Megaphone, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  api,
  type AnnouncementLevel,
  type SystemSettings,
} from '../../api';
import { ToggleSwitch } from '../UiPrimitives';

function toDatetimeLocalValue(epochMs: number | null | undefined): string {
  if (!epochMs || !Number.isFinite(epochMs)) return '';
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDatetimeLocalValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed).getTime();
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function AnnouncementSettingsSection(props: {
  settings: SystemSettings;
  onSettingsUpdated: (next: SystemSettings) => void;
  onUpdated: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { settings } = props;
  const ann = settings.announcement;

  const [enabled, setEnabled] = useState(Boolean(ann?.enabled));
  const [level, setLevel] = useState<AnnouncementLevel>(ann?.level ?? 'info');
  const [title, setTitle] = useState(ann?.title ?? '');
  const [content, setContent] = useState(ann?.content ?? '');
  const [linkUrl, setLinkUrl] = useState(ann?.linkUrl ?? '');
  const [linkLabel, setLinkLabel] = useState(ann?.linkLabel ?? '');
  const [expiresLocal, setExpiresLocal] = useState(
    toDatetimeLocalValue(ann?.expiresAt ?? null),
  );
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const history = settings.announcementHistory ?? [];

  useEffect(() => {
    const next = settings.announcement;
    setEnabled(Boolean(next?.enabled));
    setLevel(next?.level ?? 'info');
    setTitle(next?.title ?? '');
    setContent(next?.content ?? '');
    setLinkUrl(next?.linkUrl ?? '');
    setLinkLabel(next?.linkLabel ?? '');
    setExpiresLocal(toDatetimeLocalValue(next?.expiresAt ?? null));
  }, [settings.announcement]);

  const handleSave = async () => {
    setError('');
    if (enabled && !title.trim() && !content.trim()) {
      setError('开启置顶公告时，请填写公告标题或正文');
      return;
    }
    if (linkUrl.trim() && !/^https?:\/\//i.test(linkUrl.trim())) {
      setError('跳转链接需以 http:// 或 https:// 开头');
      return;
    }
    const expiresAt = fromDatetimeLocalValue(expiresLocal);
    if (expiresLocal.trim() && expiresAt === null) {
      setError('到期时间格式无效');
      return;
    }

    setSaving(true);
    try {
      const res = await api.updateSettings({
        announcement: {
          enabled,
          level,
          title: title.trim(),
          content: content.trim(),
          linkUrl: linkUrl.trim(),
          linkLabel: linkLabel.trim(),
          expiresAt,
        },
      });
      props.onSettingsUpdated(res.settings);
      props.onUpdated();
      props.onToast('站内公告设置已保存', 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存站内公告失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteHistory = async (id: string) => {
    setDeletingId(id);
    setError('');
    try {
      const res = await api.deleteAnnouncementHistoryItem(id);
      props.onSettingsUpdated(res.settings);
      props.onUpdated();
      props.onToast('已删除该条历史公告', 'info');
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除历史公告失败');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="section-divider">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 12,
        }}
      >
        <span
          className="form-label"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
        >
          <Megaphone size={13} strokeWidth={1.7} />
          站内置顶公告（买家与商家工作台可见）
        </span>
        <ToggleSwitch
          checked={enabled}
          onChange={setEnabled}
          ariaLabel="开启站内置顶公告"
        />
      </div>

      <div className="form-grid">
        <div className="form-field">
          <label className="form-label">样式级别</label>
          <select
            className="select"
            value={level}
            onChange={(e) => setLevel(e.target.value as AnnouncementLevel)}
          >
            <option value="info">常规通知</option>
            <option value="highlight">新模型 / 新特性</option>
            <option value="warning">维护 / 风险预警</option>
          </select>
        </div>

        <div className="form-field">
          <label className="form-label">自动下线时间（可选）</label>
          <input
            className="input tabular"
            type="datetime-local"
            value={expiresLocal}
            onChange={(e) => setExpiresLocal(e.target.value)}
          />
        </div>

        <div className="form-field full">
          <label className="form-label">公告标题</label>
          <input
            className="input"
            maxLength={80}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如：Gemini 2.5 Flash 与 Rerank 检索重排已上线"
          />
        </div>

        <div className="form-field full">
          <label className="form-label">公告正文（可选）</label>
          <textarea
            className="textarea"
            rows={2}
            maxLength={500}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="简要说明维护时段或新能力入口…"
          />
        </div>

        <div className="form-field">
          <label className="form-label">外部详情链接（可选）</label>
          <input
            className="input mono"
            maxLength={512}
            value={linkUrl}
            onChange={(e) => setLinkUrl(e.target.value)}
            placeholder="https://..."
          />
        </div>

        <div className="form-field">
          <label className="form-label">按钮文案（可选）</label>
          <input
            className="input"
            maxLength={24}
            value={linkLabel}
            onChange={(e) => setLinkLabel(e.target.value)}
            placeholder="例如：查看详情"
          />
        </div>
      </div>

      {error && (
        <div className="field-error" style={{ marginTop: 8 }}>
          {error}
        </div>
      )}

      <div
        className="flex-inline-wrap"
        style={{ justifyContent: 'flex-end', marginTop: 12 }}
      >
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => void handleSave()}
          disabled={saving}
        >
          {saving && <span className="spinner" />}
          保存公告
        </button>
      </div>

      {history.length > 0 && (
        <div
          style={{
            marginTop: 16,
            paddingTop: 14,
            borderTop: '1px dashed var(--border-soft)',
          }}
        >
          <div
            className="form-label"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              marginBottom: 8,
            }}
          >
            <History size={13} strokeWidth={1.7} />
            历史公告归档（{history.length} 条 · 用户概览页可随时回看）
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {history.slice(0, 10).map((item) => {
              const isCurrent = Boolean(ann?.enabled && ann.id === item.id);
              const dateText = toDatetimeLocalValue(
                item.publishedAt || item.updatedAt,
              ).replace('T', ' ');
              return (
                <div
                  key={item.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '8px 10px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--surface-subtle)',
                    border: '1px solid var(--border-soft)',
                    fontSize: 12,
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span
                        className={`pill pill-xs ${
                          isCurrent ? 'pill-success' : 'pill-neutral'
                        }`}
                      >
                        {isCurrent ? '当前生效' : '历史归档'}
                      </span>
                      <strong
                        style={{
                          color: 'var(--fg)',
                          fontWeight: 600,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {item.title || item.content.slice(0, 40)}
                      </strong>
                      <span className="tabular" style={{ color: 'var(--muted)', fontSize: 11 }}>
                        {dateText}
                      </span>
                    </div>
                  </div>
                  {!isCurrent && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm"
                      disabled={deletingId === item.id}
                      onClick={() => void handleDeleteHistory(item.id)}
                      title="删除该条历史归档"
                      aria-label="删除该条历史归档"
                    >
                      <Trash2 size={13} strokeWidth={1.7} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
