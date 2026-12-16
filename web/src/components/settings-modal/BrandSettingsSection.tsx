import { ExternalLink, Store } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  getSiteBrand,
  updateSiteBrand,
  type SiteBrandSettings,
} from '../../api/site-brand-api';
import { ToggleSwitch } from '../UiPrimitives';

type BrandForm = Omit<SiteBrandSettings, 'updatedAt'>;

const EMPTY_FORM: BrandForm = {
  name: '',
  nameEn: '',
  logoUrl: '',
  accent: '',
  headline: '',
  headlineEn: '',
  subline: '',
  sublineEn: '',
  contactEmail: '',
  contactTelegram: '',
  contactWechat: '',
  poweredBy: true,
};

const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** 白标销售落地页（网关根路径 /）的品牌设置；销售页每次加载都会重新校验，保存后刷新即生效 */
export function BrandSettingsSection(props: {
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const [form, setForm] = useState<BrandForm>(EMPTY_FORM);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    getSiteBrand()
      .then((res) => {
        if (!alive) return;
        const { updatedAt: _u, ...rest } = res.brand;
        setForm({ ...EMPTY_FORM, ...rest });
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : '读取品牌设置失败');
      })
      .finally(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  const set = <K extends keyof BrandForm>(key: K, value: BrandForm[K]) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  const handleSave = async () => {
    setError('');
    const accent = form.accent.trim();
    if (accent && !HEX_RE.test(accent)) {
      setError('主色需为 #RGB 或 #RRGGBB 格式，例如 #8a682d');
      return;
    }
    const logo = form.logoUrl.trim();
    if (logo && !/^https:\/\//i.test(logo) && !/^\/(?!\/)/.test(logo)) {
      setError('Logo 地址只支持 https:// 链接或以 / 开头的站内路径');
      return;
    }
    setSaving(true);
    try {
      const payload: BrandForm = {
        ...form,
        ...Object.fromEntries(
          Object.entries(form).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]),
        ),
      } as BrandForm;
      const res = await updateSiteBrand(payload);
      const { updatedAt: _u, ...rest } = res.brand;
      setForm({ ...EMPTY_FORM, ...rest });
      props.onToast('站点品牌已保存，刷新销售页即可看到', 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存站点品牌失败');
    } finally {
      setSaving(false);
    }
  };

  const previewName = form.name.trim() || 'Flash Studio';
  const previewAccent = HEX_RE.test(form.accent.trim()) ? form.accent.trim() : 'var(--accent)';

  const textField = (
    key: keyof BrandForm,
    label: string,
    max: number,
    placeholder: string,
    full = false,
  ) => (
    <div className={`form-field${full ? ' full' : ''}`}>
      <label className="form-label">{label}</label>
      <input
        className="input"
        maxLength={max}
        value={String(form[key] ?? '')}
        onChange={(e) => set(key, e.target.value as never)}
        placeholder={placeholder}
      />
    </div>
  );

  return (
    <div className="section-divider">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 12,
          gap: 12,
        }}
      >
        <span
          className="form-label"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
        >
          <Store size={13} strokeWidth={1.7} />
          站点品牌（对外销售页）
        </span>
        <a
          className="btn btn-ghost btn-sm"
          href="/"
          target="_blank"
          rel="noopener noreferrer"
        >
          <ExternalLink size={13} strokeWidth={1.7} />
          打开销售页
        </a>
      </div>

      <div className="brand-preview" style={{ ['--brand-accent' as string]: previewAccent }}>
        <span className="brand-preview-seal" aria-hidden="true">
          {form.logoUrl.trim() ? (
            <img src={form.logoUrl.trim()} alt="" />
          ) : (
            <svg viewBox="0 0 24 24">
              <path d="M13 2.5 5 13h6l-1 8.5L19 11h-6z" />
            </svg>
          )}
        </span>
        <span className="brand-preview-text">
          <b>{previewName}</b>
          <small>{form.headline.trim() || '同样的 Claude Code，更稳，也更省。'}</small>
        </span>
        <span className="brand-preview-cta">开始使用</span>
      </div>

      {!loaded ? (
        <div className="skeleton" style={{ height: 160, marginTop: 12 }} />
      ) : (
        <div className="form-grid" style={{ marginTop: 14 }}>
          {textField('name', '站点名称', 40, '留空显示 Flash Studio')}
          {textField('nameEn', '英文名称（可选）', 40, '留空沿用中文名称')}
          {textField('logoUrl', 'Logo 地址（可选）', 512, 'https://… 或 /img/logo.svg')}
          <div className="form-field">
            <label className="form-label">主色（可选）</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="color"
                className="brand-color-input"
                value={HEX_RE.test(form.accent.trim()) && form.accent.trim().length === 7 ? form.accent.trim() : '#8a682d'}
                onChange={(e) => set('accent', e.target.value)}
                aria-label="选择主色"
              />
              <input
                className="input mono"
                maxLength={7}
                value={form.accent}
                onChange={(e) => set('accent', e.target.value)}
                placeholder="#8a682d"
              />
            </div>
          </div>
          {textField('headline', '首屏标题（可选）', 60, '留空使用默认文案', true)}
          {textField('subline', '首屏副标题（可选）', 160, '一句话说明你的服务', true)}
          {textField('headlineEn', '英文标题（可选）', 60, 'Same Claude Code. Steadier, and cheaper.')}
          {textField('sublineEn', '英文副标题（可选）', 160, 'One key for Claude Code, Codex and Cursor.')}
          {textField('contactEmail', '联系邮箱（可选）', 80, 'support@example.com')}
          {textField('contactTelegram', 'Telegram（可选）', 41, '@your_channel')}
          {textField('contactWechat', '微信（可选）', 80, '微信号')}
          <div className="form-field" style={{ justifyContent: 'flex-end' }}>
            <label className="form-label">页脚来源署名</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 36 }}>
              <ToggleSwitch
                checked={form.poweredBy}
                onChange={(v) => set('poweredBy', v)}
                ariaLabel="显示 Powered by Flash Studio 署名"
              />
              <span className="stat-meta" style={{ margin: 0 }}>
                Powered by Flash Studio (Apache-2.0 Core)
              </span>
            </div>
          </div>
        </div>
      )}

      <p className="stat-meta" style={{ marginTop: 10 }}>
        对外商业运营请使用你自己的品牌名，“Flash Studio” 名称与闪电标识的使用规范见 TRADEMARK.md。套餐、价格与实时状态会自动同步，无需在此填写。
      </p>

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
          disabled={saving || !loaded}
        >
          {saving && <span className="spinner" />}
          保存品牌
        </button>
      </div>
    </div>
  );
}
