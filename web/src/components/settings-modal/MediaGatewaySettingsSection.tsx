import { Save } from 'lucide-react';
import { useState } from 'react';
import {
  api,
  formatApiError,
  type MediaGatewaySettings,
  type SystemSettings,
} from '../../api';
import { ToggleSwitch } from '../UiPrimitives';

const FALLBACK_MEDIA: MediaGatewaySettings = {
  asyncTasksEnabled: false,
  syncProfileRoutingEnabled: false,
  nativeAsyncEnabled: false,
  videoEnabled: false,
  workerClaimingEnabled: false,
  requireVerifiedProfiles: true,
  publicBaseUrl: '',
  maxActiveImageTasksPerPrincipal: 2,
  maxActiveVideoTasksPerPrincipal: 1,
  maxGlobalOutboundSlots: 4,
  maxPerChannelOutboundSlots: 2,
};

export function MediaGatewaySettingsSection(props: {
  settings: SystemSettings;
  onSettingsUpdated: (next: SystemSettings) => void;
  onUpdated: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const initial: MediaGatewaySettings = {
    ...FALLBACK_MEDIA,
    ...(props.settings.media ?? {}),
  };
  const [form, setForm] = useState<MediaGatewaySettings>(initial);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await api.updateSettings({ media: form });
      props.onSettingsUpdated(res.settings);
      props.onUpdated();
      props.onToast('媒体网关开关已保存', 'success');
    } catch (err) {
      props.onToast(formatApiError(err, '保存媒体网关配置失败'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        }}
      >
        <div>
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>媒体任务网关</h3>
          <p style={{ margin: '2px 0 0', fontSize: 12.5, color: 'var(--muted)' }}>
            所有新增开关默认关闭，停接单时在途任务仍可查询与取件
          </p>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={saving}
          onClick={() => void handleSave()}
        >
          {saving ? <span className="spinner" /> : <Save size={13} strokeWidth={1.7} />}
          保存开关
        </button>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
          gap: 10,
        }}
      >
        {(
          [
            ['asyncTasksEnabled', '异步图片任务接单'],
            ['workerClaimingEnabled', '后台 Worker 领单执行'],
            ['syncProfileRoutingEnabled', '同步图片走统一能力定价'],
            ['nativeAsyncEnabled', 'Sub2API 原生异步开关'],
            ['requireVerifiedProfiles', '仅放行已验证能力配置'],
          ] as const
        ).map(([key, label]) => (
          <div
            key={key}
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border-soft)',
              background: 'var(--surface)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <span style={{ fontSize: 13 }}>{label}</span>
            <ToggleSwitch
              checked={Boolean(form[key])}
              onChange={(v) => setForm((prev) => ({ ...prev, [key]: v }))}
              ariaLabel={label}
            />
          </div>
        ))}
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 10,
        }}
      >
        <div className="form-field" style={{ margin: 0 }}>
          <label className="form-label">外链票据域名 (publicBaseUrl)</label>
          <input
            className="input mono"
            value={form.publicBaseUrl}
            onChange={(e) =>
              setForm((prev) => ({ ...prev, publicBaseUrl: e.target.value }))
            }
            placeholder="留空则使用站内相对路径"
          />
        </div>
        <div className="form-field" style={{ margin: 0 }}>
          <label className="form-label">单 Key 并发图片任务上限</label>
          <input
            type="number"
            min={1}
            max={100}
            className="input tabular"
            value={form.maxActiveImageTasksPerPrincipal}
            onChange={(e) =>
              setForm((prev) => ({
                ...prev,
                maxActiveImageTasksPerPrincipal: Math.max(
                  1,
                  Math.min(100, Number(e.target.value) || 2),
                ),
              }))
            }
          />
        </div>
        <div className="form-field" style={{ margin: 0 }}>
          <label className="form-label">全局外呼并发槽</label>
          <input
            type="number"
            min={1}
            max={200}
            className="input tabular"
            value={form.maxGlobalOutboundSlots}
            onChange={(e) =>
              setForm((prev) => ({
                ...prev,
                maxGlobalOutboundSlots: Math.max(
                  1,
                  Math.min(200, Number(e.target.value) || 4),
                ),
              }))
            }
          />
        </div>
      </div>
    </div>
  );
}
