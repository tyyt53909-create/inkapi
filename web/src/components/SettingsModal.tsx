import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type AuthStatus,
  type ModelPricingRule,
  type SystemSettings,
  type WebhookDeliveryRecord,
} from '../api';
import { SheetDrawer, type SheetDrawerNavItem } from './SheetDrawer';
import { AdminKeysSection } from './settings-modal/AdminKeysSection';
import { AlertAndBackupSection } from './settings-modal/AlertAndBackupSection';
import { AnnouncementSettingsSection } from './settings-modal/AnnouncementSettingsSection';
import { BrandSettingsSection } from './settings-modal/BrandSettingsSection';
import { UiStyleToggleButton } from './UiStyleToggleButton';
import { MediaGatewaySettingsSection } from './settings-modal/MediaGatewaySettingsSection';
import { PlatformGovernanceSection } from './settings-modal/PlatformGovernanceSection';
import { PlansAndPacksSettingsSection } from './settings-modal/PlansAndPacksSettingsSection';
import { PricingSettingsSection } from './settings-modal/PricingSettingsSection';
import { PrivacyRedactionSection } from './settings-modal/PrivacyRedactionSection';
import { RoutingGroupsSection } from './settings-modal/RoutingGroupsSection';
import { RoutingSettingsSection } from './settings-modal/RoutingSettingsSection';
import { UserSessionsCard } from './user-workspace/UserSessionsCard';

const SETTINGS_NAV_ITEMS: SheetDrawerNavItem[] = [
  { id: 'routing', label: '路由策略' },
  { id: 'privacy', label: '隐私脱敏' },
  { id: 'groups', label: '路由组' },
  { id: 'governance', label: '平台治理' },
  { id: 'announcement', label: '站内公告' },
  { id: 'brand', label: '站点品牌' },
  { id: 'alerts', label: '告警与备份' },
  { id: 'plans-packs', label: '套餐与充值包' },
  { id: 'pricing', label: '模型定价' },
  { id: 'media', label: '媒体网关' },
  { id: 'admin-keys', label: '管理 Key' },
  { id: 'sessions', label: '安全会话' },
];

export function SettingsModal(props: {
  open: boolean;
  auth: AuthStatus;
  onClose: () => void;
  onUpdated: () => void;
  onAuthChanged: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const [settings, setSettings] = useState<SystemSettings | null>(null);
  const [pricingPresets, setPricingPresets] = useState<ModelPricingRule[]>([]);
  const [whDelivery, setWhDelivery] = useState<WebhookDeliveryRecord | null>(
    null,
  );
  const [whHistory, setWhHistory] = useState<WebhookDeliveryRecord[]>([]);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(false);
  const [activeSection, setActiveSection] = useState('routing');

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const [res, presetsRes] = await Promise.all([
        api.getSettings(),
        api.getPresets().catch(() => null),
      ]);
      if (presetsRes?.pricingPresets) {
        setPricingPresets(presetsRes.pricingPresets);
      }
      setSettings(res.settings);
      setWhDelivery(res.webhookDelivery ?? null);
      setWhHistory(res.webhookDeliveryHistory ?? []);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '加载设置失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!props.open) return;
    void loadSettings();
  }, [props.open, loadSettings]);

  const scrollToSection = (sectionId: string) => {
    setActiveSection(sectionId);
    if (typeof document !== 'undefined') {
      const target = document.getElementById(`settings-sec-${sectionId}`);
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <SheetDrawer
      open={props.open}
      title="网关设置"
      subtitle="按分区快速跳转配置路由策略、隐私脱敏、定价、告警与安全会话"
      size="xl"
      onClose={props.onClose}
      navItems={SETTINGS_NAV_ITEMS}
      activeNavId={activeSection}
      onSelectNav={scrollToSection}
      footer={
        <>
          <span className="sheet-footer-meta">
            各分区支持独立保存，保存后立即写入配置库
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void loadSettings()}
            disabled={loading}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新配置
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={props.onClose}
          >
            完成
          </button>
        </>
      }
    >
      {loadError ? (
        <div className="empty-state" style={{ padding: '32px 12px' }}>
          <span style={{ color: 'var(--danger-text)' }}>{loadError}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void loadSettings()}
          >
            <RefreshCw size={13} strokeWidth={1.7} />
            重试加载
          </button>
        </div>
      ) : loading || !settings ? (
        <div className="skeleton" style={{ height: 220 }} />
      ) : (
        <>
          <div id="settings-sec-routing" className="sheet-section">
            <RoutingSettingsSection
              settings={settings}
              onSettingsUpdated={setSettings}
              onClose={props.onClose}
              onUpdated={props.onUpdated}
              onToast={props.onToast}
            />
          </div>

          <div id="settings-sec-privacy" className="sheet-section">
            <PrivacyRedactionSection
              settings={settings}
              onSettingsUpdated={setSettings}
              onUpdated={props.onUpdated}
              onToast={props.onToast}
            />
          </div>

          <div id="settings-sec-groups" className="sheet-section">
            <RoutingGroupsSection
              settings={settings}
              onSettingsUpdated={setSettings}
              onUpdated={props.onUpdated}
              onToast={props.onToast}
            />
          </div>

          <div id="settings-sec-governance" className="sheet-section">
            <PlatformGovernanceSection
              settings={settings}
              auth={props.auth}
              onSettingsUpdated={setSettings}
              onUpdated={props.onUpdated}
              onAuthChanged={props.onAuthChanged}
              onToast={props.onToast}
            />
          </div>

          <div id="settings-sec-announcement" className="sheet-section">
            <AnnouncementSettingsSection
              settings={settings}
              onSettingsUpdated={setSettings}
              onUpdated={props.onUpdated}
              onToast={props.onToast}
            />
          </div>

          <div id="settings-sec-brand" className="sheet-section">
            <div style={{ marginBottom: 18 }}>
              <div
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  color: 'var(--fg)',
                  marginBottom: 8,
                }}
              >
                界面设计语言（全站实时切换 · 功能完全一致）
              </div>
              <UiStyleToggleButton variant="cards" />
            </div>
            <BrandSettingsSection onToast={props.onToast} />
          </div>

          <div id="settings-sec-alerts" className="sheet-section">
            <AlertAndBackupSection
              settings={settings}
              initialWebhookDelivery={whDelivery}
              initialWebhookHistory={whHistory}
              onSettingsUpdated={setSettings}
              onReloadSettings={loadSettings}
              onUpdated={props.onUpdated}
              onToast={props.onToast}
            />
          </div>

          <div id="settings-sec-plans-packs" className="sheet-section">
            <PlansAndPacksSettingsSection
              onUpdated={() => {
                void loadSettings();
                props.onUpdated();
              }}
              onToast={props.onToast}
            />
          </div>

          <div id="settings-sec-pricing" className="sheet-section">
            <PricingSettingsSection
              settings={settings}
              pricingPresets={pricingPresets}
              onSettingsUpdated={setSettings}
              onUpdated={props.onUpdated}
              onToast={props.onToast}
            />
          </div>

          <div id="settings-sec-media" className="sheet-section">
            <MediaGatewaySettingsSection
              settings={settings}
              onSettingsUpdated={setSettings}
              onUpdated={props.onUpdated}
              onToast={props.onToast}
            />
          </div>

          <div id="settings-sec-admin-keys" className="sheet-section">
            <AdminKeysSection onToast={props.onToast} />
          </div>

          <div id="settings-sec-sessions" className="sheet-section">
            <UserSessionsCard compact onToast={props.onToast} />
          </div>
        </>
      )}
    </SheetDrawer>
  );
}
