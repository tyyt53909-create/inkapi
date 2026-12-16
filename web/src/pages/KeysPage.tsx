import { ExternalLink, History, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api, type ApiKeyView, type MemberView } from '../api';
import { CacheInsightModal } from '../components/cache/CacheInsightModal';
import { OnboardingGuide } from '../components/OnboardingGuide';
import { SegmentedControl } from '../components/UiPrimitives';
import { useI18n } from '../i18n';
import { KeyModal } from './keys/KeyModal';
import { KeysListSection } from './keys/KeysListSection';
import { KeysQuotaModals } from './keys/KeysQuotaModals';
import { MemberModal } from './keys/MemberModal';
import { MembersSection } from './keys/MembersSection';
import type { AdjustTarget, PageSubTab } from './keys/keys-helpers';

export function KeysPage(props: {
  keys: ApiKeyView[];
  members: MemberView[];
  availableGroups: string[];
  publicModelId: string;
  globalKeyDailyCostCny: number | null;
  exposeUpstreamPoolByDefault: boolean;
  exposedModels: string[];
  loading: boolean;
  onReload: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const { isEn, t } = useI18n();
  const [subTab, setSubTab] = useState<PageSubTab>('keys');

  const [keyModalOpen, setKeyModalOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<ApiKeyView | null>(null);

  const [memberModalOpen, setMemberModalOpen] = useState(false);
  const [editingMember, setEditingMember] = useState<MemberView | null>(null);

  const [adjustTarget, setAdjustTarget] = useState<AdjustTarget | null>(null);
  const [ledgerModalOpen, setLedgerModalOpen] = useState(false);

  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [sampleKey, setSampleKey] = useState('');
  const [rotatingKey, setRotatingKey] = useState<ApiKeyView | null>(null);
  const [deletingKey, setDeletingKey] = useState<ApiKeyView | null>(null);
  const [deletingMember, setDeletingMember] = useState<MemberView | null>(null);
  const [cacheTarget, setCacheTarget] = useState<
    { kind: 'member' | 'key'; id: string; name: string } | null
  >(null);

  const model = props.publicModelId || 'deepseek-v4.1-flash';

  const subTabOptions = useMemo(
    () => [
      {
        value: 'keys' as const,
        label: `${t('admin.keys.tabKeys')} (${props.keys.length})`,
      },
      {
        value: 'members' as const,
        label: `${t('admin.keys.tabMembers')} (${props.members.length})`,
      },
      { value: 'guide' as const, label: t('admin.keys.tabSetup') },
    ],
    [props.keys.length, props.members.length, t],
  );

  const openCreateKeyModal = () => {
    setEditingKey(null);
    setKeyModalOpen(true);
  };

  const openEditKeyModal = (k: ApiKeyView) => {
    setEditingKey(k);
    setKeyModalOpen(true);
  };

  const openCreateMemberModal = () => {
    setEditingMember(null);
    setMemberModalOpen(true);
  };

  const openEditMemberModal = (m: MemberView) => {
    setEditingMember(m);
    setMemberModalOpen(true);
  };

  const handleToggleKey = async (k: ApiKeyView, enabled: boolean) => {
    try {
      await api.updateKey(k.id, { enabled });
      props.onToast(enabled ? `已启用 ${k.name}` : `已停用 ${k.name}`, 'info');
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '操作失败', 'error');
    }
  };

  const handleToggleMember = async (m: MemberView, enabled: boolean) => {
    try {
      await api.updateMember(m.id, { enabled });
      props.onToast(
        enabled ? `已启用成员 ${m.name}` : `已停用成员 ${m.name}`,
        'info',
      );
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : '操作失败', 'error');
    }
  };

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('admin.keys.title')}</h1>
          <p className="page-subtitle">{t('admin.keys.subtitle')}</p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setLedgerModalOpen(true)}
          >
            <History size={14} strokeWidth={1.7} />
            {isEn ? 'Quota Ledger' : '调额流水'}
          </button>
          <a
            href="/quota"
            target="_blank"
            rel="noreferrer"
            className="btn btn-secondary"
          >
            <ExternalLink size={14} strokeWidth={1.7} />
            {t('nav.actions.publicQuota')}
          </a>
          {subTab === 'members' ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={openCreateMemberModal}
            >
              <Plus size={15} strokeWidth={2} />
              {t('admin.keys.createMemberBtn')}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              onClick={openCreateKeyModal}
            >
              <Plus size={15} strokeWidth={2} />
              {t('admin.keys.createKeyBtn')}
            </button>
          )}
        </div>
      </div>

      <div style={{ marginBottom: 18 }}>
        <SegmentedControl
          options={subTabOptions}
          value={subTab}
          onChange={setSubTab}
        />
      </div>

      {subTab === 'keys' && (
        <KeysListSection
          keys={props.keys}
          loading={props.loading}
          globalKeyDailyCostCny={props.globalKeyDailyCostCny}
          onOpenCreateKey={openCreateKeyModal}
          onOpenEditKey={openEditKeyModal}
          onOpenAdjust={setAdjustTarget}
          onOpenCache={(k) =>
            setCacheTarget({ kind: 'key', id: k.id, name: k.name })
          }
          onRequestRotateKey={setRotatingKey}
          onToggleKey={handleToggleKey}
          onRequestDeleteKey={setDeletingKey}
          onToast={props.onToast}
        />
      )}

      {subTab === 'members' && (
        <MembersSection
          members={props.members}
          loading={props.loading}
          onOpenCreateMember={openCreateMemberModal}
          onOpenEditMember={openEditMemberModal}
          onOpenAdjust={setAdjustTarget}
          onOpenCache={(m) =>
            setCacheTarget({ kind: 'member', id: m.id, name: m.name })
          }
          onToggleMember={handleToggleMember}
          onRequestDeleteMember={setDeletingMember}
        />
      )}

      {subTab === 'guide' && (
        <OnboardingGuide
          publicModelId={model}
          exposedModels={props.exposedModels}
          keys={props.keys}
          recentPlaintextKey={sampleKey || revealedKey}
          initialPlaintextKey={sampleKey || revealedKey}
          onRequestCreateKey={openCreateKeyModal}
          onToast={props.onToast}
        />
      )}

      <CacheInsightModal
        open={cacheTarget !== null}
        onClose={() => setCacheTarget(null)}
        title={
          cacheTarget
            ? `${cacheTarget.kind === 'member' ? '成员缓存' : '子 Key 缓存'} · ${cacheTarget.name}`
            : '缓存明细'
        }
        load={(days) =>
          cacheTarget?.kind === 'member'
            ? api.getMemberCache(cacheTarget.id, days)
            : cacheTarget
              ? api.getKeyCache(cacheTarget.id, days)
              : Promise.reject(new Error('未选择缓存对象'))
        }
        loadKey={
          cacheTarget?.kind === 'member'
            ? (keyId, days) => api.getKeyCache(keyId, days)
            : undefined
        }
      />

      <KeyModal
        open={keyModalOpen}
        editingKey={editingKey}
        members={props.members}
        availableGroups={props.availableGroups}
        exposedModels={props.exposedModels}
        globalKeyDailyCostCny={props.globalKeyDailyCostCny}
        exposeUpstreamPoolByDefault={props.exposeUpstreamPoolByDefault}
        onClose={() => setKeyModalOpen(false)}
        onReload={props.onReload}
        onCreatedPlaintextKey={(plaintextKey) => {
          setRevealedKey(plaintextKey);
          setSampleKey(plaintextKey);
        }}
        onToast={props.onToast}
      />

      <MemberModal
        open={memberModalOpen}
        editingMember={editingMember}
        availableGroups={props.availableGroups}
        exposedModels={props.exposedModels}
        onClose={() => setMemberModalOpen(false)}
        onReload={props.onReload}
        onToast={props.onToast}
      />

      <KeysQuotaModals
        adjustTarget={adjustTarget}
        onUpdateAdjustTarget={setAdjustTarget}
        onCloseAdjust={() => setAdjustTarget(null)}
        ledgerModalOpen={ledgerModalOpen}
        onCloseLedger={() => setLedgerModalOpen(false)}
        revealedKey={revealedKey}
        onCloseRevealedKey={() => setRevealedKey(null)}
        rotatingKey={rotatingKey}
        onCloseRotatingKey={() => setRotatingKey(null)}
        onRotatedPlaintextKey={(plaintextKey) => {
          setRevealedKey(plaintextKey);
          setSampleKey(plaintextKey);
        }}
        deletingKey={deletingKey}
        onCloseDeletingKey={() => setDeletingKey(null)}
        deletingMember={deletingMember}
        onCloseDeletingMember={() => setDeletingMember(null)}
        onReload={props.onReload}
        onToast={props.onToast}
      />
    </div>
  );
}
