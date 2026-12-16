import {
  CheckCircle2,
  Edit3,
  KeyRound,
  Lock,
  Plus,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type {
  OrgByokChannelView,
  OrgByokStrategy,
  OrgPermission,
  OrgRole,
} from '../../api/orgs-api';
import { ToggleSwitch } from '../UiPrimitives';
import { getOrgCopy, type OrgUiLocale } from './org-copy';
import { getDefaultPermissionsForRole } from './OrgRoleManagerModal';

export interface OrgByokPanelProps {
  myRole: OrgRole;
  myPermissions?: OrgPermission[];
  strategy: OrgByokStrategy;
  channels: OrgByokChannelView[];
  loading: boolean;
  locale: OrgUiLocale;
  onChangeStrategy: (strategy: OrgByokStrategy) => void;
  onAddChannel: () => void;
  onEditChannel: (channel: OrgByokChannelView) => void;
  onToggleChannel: (channel: OrgByokChannelView, enabled: boolean) => void;
  onDeleteChannel: (channel: OrgByokChannelView) => void;
}

const STRATEGIES: OrgByokStrategy[] = [
  'byok_first',
  'byok_only',
  'platform_fallback',
];

export function OrgByokPanel(props: OrgByokPanelProps) {
  const { myRole, myPermissions, strategy, channels, loading, locale } = props;
  const copy = getOrgCopy(locale);
  const perms =
    myPermissions && myPermissions.length > 0
      ? myPermissions
      : getDefaultPermissionsForRole(myRole);
  const isOwner = perms.includes('byok.manage');
  const canViewByok =
    isOwner ||
    perms.includes('keys.manage_own') ||
    perms.includes('keys.manage_all');

  if (!canViewByok) {
    return (
      <div className="card">
        <div className="empty-state" style={{ padding: '36px 16px' }}>
          <Lock size={28} strokeWidth={1.6} color="var(--meta)" />
          <span>
            {locale === 'en'
              ? 'Billing Viewers cannot view or manage upstream BYOK credentials.'
              : '只读财务（Viewer）角色无权查看或管理团队 BYOK 上游密钥。'}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="section-header" style={{ marginBottom: 0 }}>
          <div>
            <h2 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <ShieldCheck size={17} strokeWidth={1.8} />
              {copy.byok.title}
            </h2>
            <p className="section-subtitle">{copy.byok.summary}</p>
          </div>
          {isOwner && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={props.onAddChannel}
            >
              <Plus size={14} strokeWidth={2} />
              {copy.byok.addButton}
            </button>
          )}
        </div>

        <div>
          <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 8 }}>
            {copy.byok.strategyLabel}
          </div>
          <div className="org-strategy-grid">
            {STRATEGIES.map((mode) => {
              const info = copy.byok.modes[mode];
              const selected = strategy === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  disabled={!isOwner}
                  className={`org-strategy-card ${selected ? 'selected' : ''}`}
                  onClick={() => isOwner && props.onChangeStrategy(mode)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <strong style={{ fontSize: 13.5, color: 'var(--fg)' }}>{info.label}</strong>
                    {selected && <CheckCircle2 size={15} color="var(--accent)" />}
                  </div>
                  <span style={{ fontSize: 12.5, lineHeight: 1.55, color: 'var(--fg-2)' }}>
                    {info.description}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="org-privacy-box">
          {copy.byok.privacyGuarantees.map((line, i) => (
            <div key={i} className="org-privacy-item">
              <Lock size={14} strokeWidth={1.8} style={{ flexShrink: 0, marginTop: 2 }} color="var(--accent)" />
              <span>{line}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="card">
        <div className="section-header">
          <h3 className="section-title">
            {locale === 'en' ? 'Configured BYOK Channels' : '已挂载的团队 BYOK 渠道'}
          </h3>
        </div>

        {loading && channels.length === 0 ? (
          <div className="skeleton" style={{ height: 100 }} />
        ) : channels.length === 0 ? (
          <div className="empty-state" style={{ padding: '28px 16px' }}>
            <KeyRound size={26} strokeWidth={1.5} color="var(--meta)" />
            <div style={{ fontWeight: 600 }}>{copy.byok.emptyTitle}</div>
            <span style={{ maxWidth: 480, textAlign: 'center' }}>{copy.byok.emptyDesc}</span>
            {isOwner && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={props.onAddChannel}
              >
                <Plus size={14} />
                {copy.byok.addButton}
              </button>
            )}
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{locale === 'en' ? 'Channel' : '渠道名称'}</th>
                  <th>{locale === 'en' ? 'Endpoint & Key' : '上游地址与脱敏密钥'}</th>
                  <th>{locale === 'en' ? 'Models / Protocols' : '模型与协议'}</th>
                  <th>{locale === 'en' ? 'Status' : '启停'}</th>
                  {isOwner && <th style={{ textAlign: 'right' }}>{locale === 'en' ? 'Actions' : '操作'}</th>}
                </tr>
              </thead>
              <tbody>
                {channels.map((ch) => (
                  <tr key={ch.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{ch.name}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                        {ch.providerPreset}
                      </div>
                    </td>
                    <td>
                      <div className="mono" style={{ fontSize: 12 }}>
                        {ch.baseUrl}
                      </div>
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                        {ch.keyPrefix} · AES-256-GCM
                      </div>
                    </td>
                    <td>
                      <div style={{ fontSize: 12.5 }}>{ch.models.join(', ')}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                        {ch.protocols.join(' · ')}
                      </div>
                    </td>
                    <td>
                      <ToggleSwitch
                        checked={ch.enabled}
                        disabled={!isOwner}
                        onChange={(v) => isOwner && props.onToggleChannel(ch, v)}
                        ariaLabel={ch.name}
                      />
                    </td>
                    {isOwner && (
                      <td style={{ textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', gap: 6 }}>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => props.onEditChannel(ch)}
                            title={copy.actions.edit}
                          >
                            <Edit3 size={13} />
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => props.onDeleteChannel(ch)}
                            title={copy.actions.remove}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
