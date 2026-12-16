import { useCallback, useEffect, useState } from 'react';
import {
  BarChart3,
  Building2,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  Shield,
  Users,
  Wallet,
} from 'lucide-react';
import type { ApiKeyView, CreditsSettings } from '../../api';
import { formatApiError } from '../../api/http';
import {
  createOrg,
  createOrgByokChannel,
  createOrgCustomRole,
  createOrgKey,
  createOrgProject,
  deleteOrgByokChannel,
  deleteOrgCustomRole,
  deleteOrgKey,
  deleteOrgProject,
  fundOrgWallet,
  getOrgBillingOverview,
  getOrgDetail,
  inviteOrgMember,
  listMyOrgs,
  listOrgByokChannels,
  listOrgKeys,
  listOrgMembers,
  listOrgProjects,
  listOrgRoles,
  removeOrgMember,
  updateOrg,
  updateOrgByokChannel,
  updateOrgCustomRole,
  updateOrgKey,
  updateOrgMember,
  type OrgBillingOverview,
  type OrgByokChannelView,
  type OrgByokStrategy,
  type OrgCustomRoleRecord,
  type OrgDetailResponse,
  type OrgMemberView,
  type OrgProjectView,
  type OrgRoleTemplate,
  type OrgSummaryListItem,
} from '../../api/orgs-api';
import '../../styles/phase2b-orgs.css';
import { OrgBillingPanel } from './OrgBillingPanel';
import { OrgByokPanel } from './OrgByokPanel';
import { OrgMembersPanel } from './OrgMembersPanel';
import {
  ByokChannelModal,
  CreateOrgModal,
  CreateProjectModal,
  FundOrgModal,
  IssueOrgKeyModal,
  MemberFormModal,
} from './OrgModals';
import {
  FALLBACK_ROLE_TEMPLATES,
  OrgRoleManagerModal,
  getDefaultPermissionsForRole,
} from './OrgRoleManagerModal';
import {
  formatMicroCnyToCredits,
  getOrgCopy,
  type OrgUiLocale,
} from './org-copy';

export type OrgSubTab = 'overview' | 'members' | 'byok' | 'billing';

export interface OrgWorkspaceTabProps {
  currentUserId?: string | null;
  currentUserRole?: 'operator' | 'user';
  effectiveCredits?: CreditsSettings;
  isMobile?: boolean;
  locale?: OrgUiLocale;
  onToast?: (text: string, tone?: 'success' | 'error' | 'info') => void;
  onWalletBalanceChanged?: () => void;
  initialOrgs?: OrgSummaryListItem[];
  initialDetail?: OrgDetailResponse | null;
  initialMembers?: OrgMemberView[];
  initialProjects?: OrgProjectView[];
  initialKeys?: ApiKeyView[];
  initialByokChannels?: OrgByokChannelView[];
  initialBilling?: OrgBillingOverview | null;
  initialSubTab?: OrgSubTab;
}

function currentBeijingMonth(): string {
  const shifted = new Date(Date.now() + 8 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

const DEFAULT_CREDITS: CreditsSettings = {
  perCny: 100,
  unitName: '积分',
};

export function OrgWorkspaceTab(props: OrgWorkspaceTabProps) {
  const locale: OrgUiLocale = props.locale ?? 'zh-CN';
  const copy = getOrgCopy(locale);
  const credits = props.effectiveCredits ?? DEFAULT_CREDITS;
  const perCny = credits.perCny || 100;
  const unitName = credits.unitName || '积分';

  const [orgs, setOrgs] = useState<OrgSummaryListItem[]>(
    () => props.initialOrgs ?? [],
  );
  const [selectedOrgId, setSelectedOrgId] = useState<string>(
    () => props.initialDetail?.org.id ?? props.initialOrgs?.[0]?.org.id ?? '',
  );
  const [activeSubTab, setActiveSubTab] = useState<OrgSubTab>(
    () => props.initialSubTab ?? 'overview',
  );
  const [monthKey, setMonthKey] = useState<string>(currentBeijingMonth);

  const [listLoading, setListLoading] = useState(
    () => props.initialOrgs === undefined,
  );
  const [detailLoading, setDetailLoading] = useState(false);

  const [detail, setDetail] = useState<OrgDetailResponse | null>(
    () => props.initialDetail ?? null,
  );
  const [members, setMembers] = useState<OrgMemberView[]>(
    () => props.initialMembers ?? [],
  );
  const [projects, setProjects] = useState<OrgProjectView[]>(
    () => props.initialProjects ?? [],
  );
  const [keys, setKeys] = useState<ApiKeyView[]>(
    () => props.initialKeys ?? [],
  );
  const [byokChannels, setByokChannels] = useState<OrgByokChannelView[]>(
    () => props.initialByokChannels ?? [],
  );
  const [billing, setBilling] = useState<OrgBillingOverview | null>(
    () => props.initialBilling ?? null,
  );
  const [roleTemplates, setRoleTemplates] = useState<OrgRoleTemplate[]>(() => [
    ...FALLBACK_ROLE_TEMPLATES,
  ]);
  const [customRoles, setCustomRoles] = useState<OrgCustomRoleRecord[]>([]);

  const [showCreateOrg, setShowCreateOrg] = useState(false);
  const [showFundOrg, setShowFundOrg] = useState(false);
  const [showInviteMember, setShowInviteMember] = useState(false);
  const [showRoleManager, setShowRoleManager] = useState(false);
  const [editingMember, setEditingMember] = useState<OrgMemberView | null>(null);
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [showIssueKey, setShowIssueKey] = useState(false);
  const [showByokModal, setShowByokModal] = useState(false);
  const [editingByok, setEditingByok] = useState<OrgByokChannelView | null>(null);

  const notify = useCallback(
    (msg: string, tone: 'success' | 'error' | 'info' = 'info') => {
      props.onToast?.(msg, tone);
    },
    [props.onToast],
  );

  const refreshOrgList = useCallback(
    async (preferOrgId?: string) => {
      setListLoading(true);
      try {
        const res = await listMyOrgs();
        setOrgs(res.items);
        setSelectedOrgId((prev) => {
          if (preferOrgId && res.items.some((x) => x.org.id === preferOrgId)) {
            return preferOrgId;
          }
          if (prev && res.items.some((x) => x.org.id === prev)) {
            return prev;
          }
          return res.items[0]?.org.id ?? '';
        });
      } catch (err) {
        notify(formatApiError(err, '加载团队列表失败'), 'error');
      } finally {
        setListLoading(false);
      }
    },
    [notify],
  );

  const refreshSelectedOrg = useCallback(
    async (orgId: string, targetMonth: string) => {
      if (!orgId) return;
      setDetailLoading(true);
      try {
        const [d, memRes, projRes, billRes, rolesRes] = await Promise.all([
          getOrgDetail(orgId),
          listOrgMembers(orgId),
          listOrgProjects(orgId),
          getOrgBillingOverview(orgId, targetMonth),
          listOrgRoles(orgId).catch(() => null),
        ]);
        setDetail(d);
        setMembers(memRes.items);
        setProjects(projRes.items);
        setBilling(billRes);
        if (rolesRes) {
          if (rolesRes.templates.length > 0) {
            setRoleTemplates(rolesRes.templates);
          }
          setCustomRoles(rolesRes.customRoles);
        }

        const effectivePerms =
          d.membership.permissions && d.membership.permissions.length > 0
            ? d.membership.permissions
            : getDefaultPermissionsForRole(d.membership.role);
        const canAccessKeys =
          effectivePerms.includes('keys.manage_own') ||
          effectivePerms.includes('keys.manage_all');
        const canAccessByok =
          canAccessKeys || effectivePerms.includes('byok.manage');

        if (canAccessKeys || canAccessByok) {
          const [keyRes, byokRes] = await Promise.all([
            canAccessKeys
              ? listOrgKeys(orgId).catch(() => ({ items: [] as ApiKeyView[] }))
              : Promise.resolve({ items: [] as ApiKeyView[] }),
            canAccessByok
              ? listOrgByokChannels(orgId).catch(() => ({
                  strategy: d.org.byokStrategy,
                  items: [] as OrgByokChannelView[],
                }))
              : Promise.resolve({
                  strategy: d.org.byokStrategy,
                  items: [] as OrgByokChannelView[],
                }),
          ]);
          setKeys(keyRes.items);
          setByokChannels(byokRes.items);
        } else {
          setKeys([]);
          setByokChannels([]);
        }
      } catch (err) {
        notify(formatApiError(err, '加载团队详情失败'), 'error');
      } finally {
        setDetailLoading(false);
      }
    },
    [notify],
  );

  useEffect(() => {
    void refreshOrgList();
  }, [refreshOrgList]);

  useEffect(() => {
    if (selectedOrgId) {
      void refreshSelectedOrg(selectedOrgId, monthKey);
    }
  }, [selectedOrgId, monthKey, refreshSelectedOrg]);

  const myRole = detail?.membership.role ?? 'member';
  const myPermissions =
    detail?.membership.permissions && detail.membership.permissions.length > 0
      ? detail.membership.permissions
      : getDefaultPermissionsForRole(myRole);
  const isOwner = myPermissions.includes('org.manage');

  if (listLoading && orgs.length === 0) {
    return (
      <div className="org-ws-root">
        <div className="skeleton" style={{ height: 180 }} />
      </div>
    );
  }

  if (orgs.length === 0) {
    return (
      <div className="org-ws-root">
        <div className="org-hero-card">
          <div>
            <div className="org-eyebrow">{copy.eyebrow}</div>
            <h1 className="org-hero-title">{copy.emptyNoOrg.title}</h1>
            <p className="org-hero-subtitle">{copy.emptyNoOrg.description}</p>
          </div>
          <div>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowCreateOrg(true)}
            >
              <Plus size={15} strokeWidth={2} />
              {copy.emptyNoOrg.primaryCta}
            </button>
          </div>
          <div className="org-empty-highlights">
            {copy.highlights.map((h, i) => (
              <div key={i} className="org-empty-highlight-card">
                <h4>{h.title}</h4>
                <p>{h.description}</p>
              </div>
            ))}
          </div>
        </div>

        {showCreateOrg && (
          <CreateOrgModal
            locale={locale}
            creditsPerCny={perCny}
            onClose={() => setShowCreateOrg(false)}
            onSubmit={async (payload) => {
              try {
                const res = await createOrg(payload);
                notify(
                  locale === 'en'
                    ? `Created team space "${res.org.name}"`
                    : `已创建团队预算空间「${res.org.name}」`,
                  'success',
                );
                await refreshOrgList(res.org.id);
              } catch (err) {
                notify(formatApiError(err, '创建团队失败'), 'error');
                throw err;
              }
            }}
          />
        )}
      </div>
    );
  }

  const org = detail?.org;
  const hasOrgWallet =
    org?.walletBalanceMicroCny !== null &&
    org?.walletBalanceMicroCny !== undefined;
  const walletFmt = hasOrgWallet
    ? formatMicroCnyToCredits(
        org.walletBalanceMicroCny!,
        perCny,
        unitName,
        locale,
      )
    : null;
  const orgBudgetFmt =
    org?.monthlyBudgetMicroCny !== null && org?.monthlyBudgetMicroCny !== undefined
      ? formatMicroCnyToCredits(
          org.monthlyBudgetMicroCny,
          perCny,
          unitName,
          locale,
        )
      : null;
  const hasOrgMonthSpend =
    detail?.orgMonthSpentMicroCny !== null &&
    detail?.orgMonthSpentMicroCny !== undefined &&
    detail?.orgMonthByokSpentMicroCny !== null &&
    detail?.orgMonthByokSpentMicroCny !== undefined;
  const orgMonthUsedFmt = hasOrgMonthSpend
    ? formatMicroCnyToCredits(
        detail.orgMonthSpentMicroCny! + detail.orgMonthByokSpentMicroCny!,
        perCny,
        unitName,
        locale,
      )
    : null;

  return (
    <div className="org-ws-root">
      {/* Header & Org Switcher */}
      <div className="org-hero-card">
        <div className="org-hero-top">
          <div>
            <div className="org-eyebrow">{copy.eyebrow}</div>
            <h1 className="org-hero-title">
              {org?.name ?? copy.title}
            </h1>
            <p className="org-hero-subtitle">{copy.subtitle}</p>
          </div>

          <div className="org-switcher-bar">
            <select
              className="org-switcher-select"
              value={selectedOrgId}
              onChange={(e) => setSelectedOrgId(e.target.value)}
              aria-label="Select organization"
            >
              {orgs.map((item) => (
                <option key={item.org.id} value={item.org.id}>
                  {item.org.name} ({copy.roles[item.role].name})
                </option>
              ))}
            </select>

            <span className={`org-role-pill role-${myRole}`}>
              {detail?.membership.customRoleName
                ? `${detail.membership.customRoleName}${
                    detail.membership.customRoleBadge
                      ? ` · ${detail.membership.customRoleBadge}`
                      : ''
                  }`
                : `${copy.roles[myRole].name} · ${copy.roles[myRole].badge}`}
            </span>

            {isOwner && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setShowFundOrg(true)}
              >
                <Wallet size={14} />
                {copy.actions.fundOrg}
              </button>
            )}

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setShowCreateOrg(true)}
            >
              <Plus size={14} />
              {copy.actions.createOrg}
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void refreshSelectedOrg(selectedOrgId, monthKey)}
              title={copy.actions.refresh}
            >
              <RefreshCw size={14} />
            </button>
          </div>
        </div>

        {/* Sub-navigation */}
        <div className="org-subtabs">
          <button
            type="button"
            className={`org-subtab-btn ${activeSubTab === 'overview' ? 'active' : ''}`}
            onClick={() => setActiveSubTab('overview')}
          >
            <Building2 size={15} />
            {copy.tabs.overview}
          </button>
          <button
            type="button"
            className={`org-subtab-btn ${activeSubTab === 'members' ? 'active' : ''}`}
            onClick={() => setActiveSubTab('members')}
          >
            <Users size={15} />
            {copy.tabs.members}
          </button>
          <button
            type="button"
            className={`org-subtab-btn ${activeSubTab === 'byok' ? 'active' : ''}`}
            onClick={() => setActiveSubTab('byok')}
          >
            <KeyRound size={15} />
            {copy.tabs.byok}
          </button>
          <button
            type="button"
            className={`org-subtab-btn ${activeSubTab === 'billing' ? 'active' : ''}`}
            onClick={() => setActiveSubTab('billing')}
          >
            <BarChart3 size={15} />
            {copy.tabs.billing}
          </button>
        </div>
      </div>

      {/* Overview Sub-tab */}
      {activeSubTab === 'overview' && org && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div className="org-metrics-grid">
            <div className="org-metric-card ink">
              <span className="org-metric-label">
                <Wallet size={13} />
                {locale === 'en' ? 'Team Wallet Pool' : '团队共享账池余额'}
              </span>
              <span className="org-metric-value">
                {walletFmt ? walletFmt.primary : '—'}
              </span>
              <span className="org-metric-sub">
                {walletFmt ? walletFmt.secondary : '—'}
              </span>
            </div>
            <div className="org-metric-card">
              <span className="org-metric-label">{copy.billing.metrics.orgMonthlyUsed}</span>
              <span className="org-metric-value">
                {orgMonthUsedFmt ? orgMonthUsedFmt.primary : '—'}
              </span>
              <span className="org-metric-sub">
                {orgBudgetFmt
                  ? `/ ${orgBudgetFmt.primary}`
                  : hasOrgMonthSpend
                    ? copy.actions.unlimited
                    : '—'}
              </span>
            </div>
            <div className="org-metric-card">
              <span className="org-metric-label">
                <Shield size={13} />
                {copy.byok.strategyLabel}
              </span>
              <span className="org-metric-value" style={{ fontSize: 15 }}>
                {copy.byok.modes[org.byokStrategy].label}
              </span>
              <span className="org-metric-sub">
                {byokChannels.filter((c) => c.enabled).length} BYOK{' '}
                {locale === 'en' ? 'active' : '个启用'}
              </span>
            </div>
            <div className="org-metric-card">
              <span className="org-metric-label">
                <Users size={13} />
                {locale === 'en' ? 'Members / Projects' : '成员 / 项目'}
              </span>
              <span className="org-metric-value">
                {members.length} / {projects.length}
              </span>
              <span className="org-metric-sub mono">{org.slug}</span>
            </div>
          </div>

          {/* 3-Layer Budget Guardrail Explainer */}
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <h2 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Layers size={16} strokeWidth={1.8} />
                {copy.budgetHierarchy.title}
              </h2>
              <p className="section-subtitle">{copy.budgetHierarchy.summary}</p>
            </div>
            <div className="org-guardrail-grid">
              {copy.budgetHierarchy.layers.map((layer, idx) => (
                <div key={idx} className="org-guardrail-layer">
                  <div className="org-guardrail-layer-title">{layer.label}</div>
                  <div className="org-guardrail-layer-purpose">{layer.purpose}</div>
                  <div className="org-guardrail-layer-desc">{layer.behavior}</div>
                </div>
              ))}
            </div>
            <div style={{ fontSize: 12, color: 'var(--meta)' }}>
              {copy.budgetHierarchy.resetNote}
            </div>
          </div>
        </div>
      )}

      {/* Members, Projects & Keys Sub-tab */}
      {activeSubTab === 'members' && org && (
        <OrgMembersPanel
          orgId={org.id}
          myRole={myRole}
          myPermissions={myPermissions}
          members={members}
          projects={projects}
          keys={keys}
          loading={detailLoading}
          effectiveCredits={credits}
          locale={locale}
          onInviteMember={() => setShowInviteMember(true)}
          onManageRoles={() => setShowRoleManager(true)}
          onEditMember={(m) => setEditingMember(m)}
          onRemoveMember={async (m) => {
            try {
              await removeOrgMember(org.id, m.userId);
              notify(
                locale === 'en' ? 'Member removed' : `已移除成员 ${m.displayName}`,
                'success',
              );
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '移除成员失败'), 'error');
            }
          }}
          onCreateProject={() => setShowCreateProject(true)}
          onDeleteProject={async (p) => {
            try {
              await deleteOrgProject(org.id, p.id);
              notify(
                locale === 'en' ? 'Project deleted' : `已删除项目「${p.name}」`,
                'success',
              );
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '删除项目失败'), 'error');
            }
          }}
          onIssueKey={() => setShowIssueKey(true)}
          onToggleKey={async (k, enabled) => {
            try {
              await updateOrgKey(org.id, k.id, { enabled });
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '更新子 Key 失败'), 'error');
            }
          }}
          onDeleteKey={async (k) => {
            try {
              await deleteOrgKey(org.id, k.id);
              notify(
                locale === 'en' ? 'Team key deleted' : `已删除团队子 Key「${k.name}」`,
                'success',
              );
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '删除子 Key 失败'), 'error');
            }
          }}
        />
      )}

      {/* BYOK Sub-tab */}
      {activeSubTab === 'byok' && org && (
        <OrgByokPanel
          myRole={myRole}
          myPermissions={myPermissions}
          strategy={org.byokStrategy}
          channels={byokChannels}
          loading={detailLoading}
          locale={locale}
          onChangeStrategy={async (nextStrategy: OrgByokStrategy) => {
            try {
              await updateOrg(org.id, { byokStrategy: nextStrategy });
              notify(
                locale === 'en' ? 'BYOK strategy updated' : '已更新团队 BYOK 路由策略',
                'success',
              );
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '更新策略失败'), 'error');
            }
          }}
          onAddChannel={() => {
            setEditingByok(null);
            setShowByokModal(true);
          }}
          onEditChannel={(ch) => {
            setEditingByok(ch);
            setShowByokModal(true);
          }}
          onToggleChannel={async (ch, enabled) => {
            try {
              await updateOrgByokChannel(org.id, ch.id, { enabled });
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '更新 BYOK 渠道失败'), 'error');
            }
          }}
          onDeleteChannel={async (ch) => {
            try {
              await deleteOrgByokChannel(org.id, ch.id);
              notify(
                locale === 'en' ? 'BYOK channel removed' : `已删除 BYOK 渠道「${ch.name}」`,
                'success',
              );
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '删除 BYOK 渠道失败'), 'error');
            }
          }}
        />
      )}

      {/* Billing & Export Sub-tab */}
      {activeSubTab === 'billing' && org && (
        <OrgBillingPanel
          orgId={org.id}
          myRole={myRole}
          myPermissions={myPermissions}
          monthKey={monthKey}
          onChangeMonth={setMonthKey}
          billing={billing}
          loading={detailLoading}
          effectiveCredits={credits}
          locale={locale}
        />
      )}

      {/* Modals */}
      {showCreateOrg && (
        <CreateOrgModal
          locale={locale}
          creditsPerCny={perCny}
          onClose={() => setShowCreateOrg(false)}
          onSubmit={async (payload) => {
            try {
              const res = await createOrg(payload);
              notify(
                locale === 'en'
                  ? `Created "${res.org.name}"`
                  : `已创建团队「${res.org.name}」`,
                'success',
              );
              await refreshOrgList(res.org.id);
            } catch (err) {
              notify(formatApiError(err, '创建团队失败'), 'error');
              throw err;
            }
          }}
        />
      )}

      {showFundOrg && org && (
        <FundOrgModal
          locale={locale}
          creditsPerCny={perCny}
          onClose={() => setShowFundOrg(false)}
          onSubmit={async (amountMicroCny, note) => {
            try {
              await fundOrgWallet(org.id, {
                amountMicroCny,
                source: 'personal_wallet',
                note,
              });
              notify(
                locale === 'en' ? 'Team pool funded' : '团队账池划转成功',
                'success',
              );
              props.onWalletBalanceChanged?.();
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '划转失败'), 'error');
              throw err;
            }
          }}
        />
      )}

      {(showInviteMember || editingMember) && org && (
        <MemberFormModal
          locale={locale}
          creditsPerCny={perCny}
          editing={editingMember}
          templates={roleTemplates}
          customRoles={customRoles}
          onClose={() => {
            setShowInviteMember(false);
            setEditingMember(null);
          }}
          onSubmit={async (payload) => {
            try {
              let resolvedCustomRoleId = payload.customRoleId ?? null;
              if (
                payload.saveAsTemplate &&
                payload.customRoleName &&
                payload.permissions
              ) {
                const savedRole = await createOrgCustomRole(org.id, {
                  name: payload.customRoleName,
                  badge: payload.customRoleBadge ?? '',
                  description: '',
                  permissions: payload.permissions,
                });
                resolvedCustomRoleId = savedRole.role.id;
              }
              if (editingMember) {
                await updateOrgMember(org.id, editingMember.userId, {
                  role: payload.role,
                  roleTemplateId: payload.roleTemplateId,
                  customRoleId: resolvedCustomRoleId,
                  customRoleName: payload.customRoleName,
                  customRoleBadge: payload.customRoleBadge,
                  permissions: payload.permissions,
                  monthlyBudgetMicroCny: payload.monthlyBudgetMicroCny,
                });
                notify(
                  locale === 'en' ? 'Member updated' : '已更新成员角色与预算',
                  'success',
                );
              } else {
                const target = payload.target ?? '';
                const isEmail = target.includes('@');
                await inviteOrgMember(org.id, {
                  ...(isEmail ? { email: target } : { username: target }),
                  role: payload.role,
                  roleTemplateId: payload.roleTemplateId,
                  customRoleId: resolvedCustomRoleId,
                  customRoleName: payload.customRoleName,
                  customRoleBadge: payload.customRoleBadge,
                  permissions: payload.permissions,
                  monthlyBudgetMicroCny: payload.monthlyBudgetMicroCny,
                });
                notify(
                  locale === 'en' ? 'Member invited' : '成员已加入团队',
                  'success',
                );
              }
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '操作成员失败'), 'error');
              throw err;
            }
          }}
        />
      )}

      {showRoleManager && org && (
        <OrgRoleManagerModal
          locale={locale}
          templates={roleTemplates}
          customRoles={customRoles}
          onClose={() => setShowRoleManager(false)}
          onCreateRole={async (payload) => {
            try {
              await createOrgCustomRole(org.id, payload);
              notify(
                locale === 'en' ? 'Custom role created' : `已创建自定义角色「${payload.name}」`,
                'success',
              );
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '创建自定义角色失败'), 'error');
              throw err;
            }
          }}
          onUpdateRole={async (roleId, payload) => {
            try {
              await updateOrgCustomRole(org.id, roleId, payload);
              notify(
                locale === 'en' ? 'Custom role updated' : `已更新自定义角色「${payload.name}」`,
                'success',
              );
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '更新自定义角色失败'), 'error');
              throw err;
            }
          }}
          onDeleteRole={async (roleId) => {
            try {
              await deleteOrgCustomRole(org.id, roleId);
              notify(
                locale === 'en' ? 'Custom role deleted' : '已删除自定义角色模板',
                'success',
              );
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '删除自定义角色失败'), 'error');
            }
          }}
        />
      )}

      {showCreateProject && org && (
        <CreateProjectModal
          locale={locale}
          creditsPerCny={perCny}
          onClose={() => setShowCreateProject(false)}
          onSubmit={async (payload) => {
            try {
              await createOrgProject(org.id, payload);
              notify(
                locale === 'en' ? 'Project created' : '项目已创建',
                'success',
              );
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '创建项目失败'), 'error');
              throw err;
            }
          }}
        />
      )}

      {showIssueKey && org && (
        <IssueOrgKeyModal
          locale={locale}
          projects={projects.filter((p) => p.status === 'active')}
          onClose={() => setShowIssueKey(false)}
          onSubmit={async (payload) => {
            try {
              const res = await createOrgKey(org.id, payload);
              notify(
                locale === 'en' ? 'Team key issued' : '团队子 Key 已签发',
                'success',
              );
              await refreshSelectedOrg(org.id, monthKey);
              return res.plaintextKey;
            } catch (err) {
              notify(formatApiError(err, '签发子 Key 失败'), 'error');
              throw err;
            }
          }}
        />
      )}

      {showByokModal && org && (
        <ByokChannelModal
          locale={locale}
          editing={editingByok}
          onClose={() => {
            setShowByokModal(false);
            setEditingByok(null);
          }}
          onSubmit={async (payload) => {
            try {
              if (editingByok) {
                await updateOrgByokChannel(org.id, editingByok.id, payload);
                notify(
                  locale === 'en' ? 'BYOK channel updated' : '已更新 BYOK 渠道',
                  'success',
                );
              } else {
                await createOrgByokChannel(org.id, {
                  ...payload,
                  apiKey: payload.apiKey ?? '',
                });
                notify(
                  locale === 'en' ? 'BYOK channel added' : '已加密挂载 BYOK 渠道',
                  'success',
                );
              }
              await refreshSelectedOrg(org.id, monthKey);
            } catch (err) {
              notify(formatApiError(err, '保存 BYOK 渠道失败'), 'error');
              throw err;
            }
          }}
        />
      )}
    </div>
  );
}
