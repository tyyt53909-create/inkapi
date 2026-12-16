import {
  Edit3,
  FolderKanban,
  KeyRound,
  Plus,
  Shield,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import type { ApiKeyView, CreditsSettings } from '../../api';
import type {
  OrgMemberView,
  OrgPermission,
  OrgProjectView,
  OrgRole,
} from '../../api/orgs-api';
import { ToggleSwitch } from '../UiPrimitives';
import {
  formatMicroCnyToCredits,
  getOrgCopy,
  type OrgUiLocale,
} from './org-copy';
import { getDefaultPermissionsForRole, getPermissionLabel } from './OrgRoleManagerModal';

export interface OrgMembersPanelProps {
  orgId: string;
  myRole: OrgRole;
  myPermissions?: OrgPermission[];
  members: OrgMemberView[];
  projects: OrgProjectView[];
  keys: ApiKeyView[];
  loading: boolean;
  effectiveCredits: CreditsSettings;
  locale: OrgUiLocale;
  onInviteMember: () => void;
  onManageRoles?: () => void;
  onEditMember: (member: OrgMemberView) => void;
  onRemoveMember: (member: OrgMemberView) => void;
  onCreateProject: () => void;
  onDeleteProject: (project: OrgProjectView) => void;
  onIssueKey: () => void;
  onToggleKey: (key: ApiKeyView, enabled: boolean) => void;
  onDeleteKey: (key: ApiKeyView) => void;
}

export function OrgMembersPanel(props: OrgMembersPanelProps) {
  const {
    myRole,
    myPermissions,
    members,
    projects,
    keys,
    loading,
    effectiveCredits,
    locale,
  } = props;
  const copy = getOrgCopy(locale);
  const perms =
    myPermissions && myPermissions.length > 0
      ? myPermissions
      : getDefaultPermissionsForRole(myRole);
  const canManageMembers = perms.includes('members.manage');
  const canViewAllMembers = perms.includes('members.view_all');
  const canManageProjects = perms.includes('projects.manage');
  const canManageKeys =
    perms.includes('keys.manage_own') || perms.includes('keys.manage_all');
  const perCny = effectiveCredits.perCny || 100;
  const unitName = effectiveCredits.unitName || '积分';

  const projectNameById = new Map(projects.map((p) => [p.id, p.name]));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Members Section */}
      <div className="card">
        <div className="section-header">
          <div>
            <h2 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Users size={16} strokeWidth={1.8} />
              {locale === 'en' ? 'Team Members & Monthly Caps' : '团队成员与月度预算上限'}
            </h2>
            <p className="section-subtitle">
              {!canViewAllMembers
                ? locale === 'en'
                  ? 'Member view: only your own monthly cap and spend are visible.'
                  : '成员视图：仅展示你本人的月度上限与消耗，严格隔离队友明细。'
                : locale === 'en'
                  ? 'Assign built-in templates or custom roles with fine-grained permissions and monthly caps.'
                  : '支持内置角色模板与自定义角色内容（细粒度权限），并为每位成员设置独立月度硬预算。'}
            </p>
          </div>
          {canManageMembers && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {props.onManageRoles && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={props.onManageRoles}
                >
                  <Shield size={14} strokeWidth={1.9} />
                  {locale === 'en' ? 'Custom Roles' : '自定义角色'}
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={props.onInviteMember}
              >
                <UserPlus size={14} strokeWidth={2} />
                {copy.actions.inviteMember}
              </button>
            </div>
          )}
        </div>

        {loading && members.length === 0 ? (
          <div className="skeleton" style={{ height: 100 }} />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{locale === 'en' ? 'Member' : '成员'}</th>
                  <th>{locale === 'en' ? 'Role' : '角色'}</th>
                  <th>{locale === 'en' ? 'Monthly Cap' : '个人月上限'}</th>
                  <th>{locale === 'en' ? 'This Month Used' : '本月已消耗'}</th>
                  {canManageMembers && <th style={{ textAlign: 'right' }}>{locale === 'en' ? 'Actions' : '操作'}</th>}
                </tr>
              </thead>
              <tbody>
                {members.map((m) => {
                  const hasMemberSpend =
                    m.monthSpentMicroCny !== null &&
                    m.monthSpentMicroCny !== undefined &&
                    m.monthByokSpentMicroCny !== null &&
                    m.monthByokSpentMicroCny !== undefined;
                  const totalUsedMicro = hasMemberSpend
                    ? m.monthSpentMicroCny! + m.monthByokSpentMicroCny!
                    : null;
                  const usedFmt =
                    totalUsedMicro !== null
                      ? formatMicroCnyToCredits(
                          totalUsedMicro,
                          perCny,
                          unitName,
                          locale,
                        )
                      : null;
                  const capFmt =
                    m.monthlyBudgetMicroCny !== null &&
                    m.monthlyBudgetMicroCny !== undefined
                      ? formatMicroCnyToCredits(
                          m.monthlyBudgetMicroCny,
                          perCny,
                          unitName,
                          locale,
                        )
                      : null;
                  const pct =
                    totalUsedMicro !== null &&
                    m.monthlyBudgetMicroCny &&
                    m.monthlyBudgetMicroCny > 0
                      ? Math.min(
                          100,
                          Math.round(
                            (totalUsedMicro / m.monthlyBudgetMicroCny) * 100,
                          ),
                        )
                      : 0;
                  const barTone =
                    pct >= 90 ? 'danger' : pct >= 80 ? 'warn' : '';
                  const roleMeta = copy.roles[m.role];
                  return (
                    <tr key={m.userId}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{m.displayName}</div>
                        <div className="mono" style={{ fontSize: 12, color: 'var(--meta)' }}>
                          @{m.username}
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span className={`org-role-pill role-${m.role}`}>
                              {m.customRoleName || roleMeta.name}
                            </span>
                            {m.customRoleBadge && (
                              <span style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                                {m.customRoleBadge}
                              </span>
                            )}
                          </div>
                          {m.permissions && m.permissions.length > 0 && m.customRoleName && (
                            <div
                              style={{ fontSize: 11, color: 'var(--meta)' }}
                              title={m.permissions
                                .map((p) => getPermissionLabel(p, locale))
                                .join(' · ')}
                            >
                              {m.permissions
                                .slice(0, 3)
                                .map((p) => getPermissionLabel(p, locale))
                                .join(' · ')}
                              {m.permissions.length > 3
                                ? ` +${m.permissions.length - 3}`
                                : ''}
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="tabular">
                        {capFmt ? (
                          <div>
                            <div>{capFmt.primary}</div>
                            <div style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                              {capFmt.secondary}
                            </div>
                          </div>
                        ) : !hasMemberSpend ? (
                          <span style={{ color: 'var(--meta)' }}>—</span>
                        ) : (
                          <span style={{ color: 'var(--meta)' }}>
                            {copy.actions.unlimited}
                          </span>
                        )}
                      </td>
                      <td className="tabular" style={{ minWidth: 160 }}>
                        <div>
                          {usedFmt ? (
                            <>
                              {usedFmt.primary}{' '}
                              <span style={{ fontSize: 11.5, color: 'var(--meta)' }}>
                                ({usedFmt.secondary})
                              </span>
                            </>
                          ) : (
                            '—'
                          )}
                        </div>
                        {totalUsedMicro !== null &&
                          m.monthlyBudgetMicroCny !== null &&
                          m.monthlyBudgetMicroCny > 0 && (
                            <div className="org-progress-track">
                              <div
                                className={`org-progress-fill ${barTone}`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          )}
                      </td>
                      {canManageMembers && (
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: 6 }}>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => props.onEditMember(m)}
                              title={copy.actions.edit}
                            >
                              <Edit3 size={13} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => props.onRemoveMember(m)}
                              title={copy.actions.remove}
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Projects Section */}
      <div className="card">
        <div className="section-header">
          <div>
            <h2 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <FolderKanban size={16} strokeWidth={1.8} />
              {locale === 'en' ? 'Projects / Cost Centers' : '团队项目 / 成本中心'}
            </h2>
          </div>
          {canManageProjects && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={props.onCreateProject}
            >
              <Plus size={14} strokeWidth={2} />
              {copy.actions.createProject}
            </button>
          )}
        </div>

        {projects.length === 0 ? (
          <div className="empty-state" style={{ padding: '24px 12px' }}>
            <FolderKanban size={24} strokeWidth={1.5} color="var(--meta)" />
            <span>
              {locale === 'en'
                ? 'No projects yet. Group team API keys by project to track per-project monthly spend.'
                : '尚未创建项目标签。创建后可将团队子 Key 归属到指定项目，月底自动按项目拆分账单。'}
            </span>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{locale === 'en' ? 'Project' : '项目名称'}</th>
                  <th>{locale === 'en' ? 'Monthly Budget' : '月度预算'}</th>
                  <th>{locale === 'en' ? 'Month Spend' : '本月消耗'}</th>
                  <th>{locale === 'en' ? 'Requests' : '调用次数'}</th>
                  {canManageProjects && <th style={{ textAlign: 'right' }}>{locale === 'en' ? 'Actions' : '操作'}</th>}
                </tr>
              </thead>
              <tbody>
                {projects.map((p) => {
                  const hasProjectSpend =
                    p.monthSpentMicroCny !== null &&
                    p.monthSpentMicroCny !== undefined &&
                    p.monthByokSpentMicroCny !== null &&
                    p.monthByokSpentMicroCny !== undefined;
                  const usedFmt = hasProjectSpend
                    ? formatMicroCnyToCredits(
                        p.monthSpentMicroCny! + p.monthByokSpentMicroCny!,
                        perCny,
                        unitName,
                        locale,
                      )
                    : null;
                  const isMaskedProject =
                    !hasProjectSpend &&
                    (p.monthRequestCount === null ||
                      p.monthRequestCount === undefined);
                  const capFmt =
                    p.monthlyBudgetMicroCny !== null &&
                    p.monthlyBudgetMicroCny !== undefined
                      ? formatMicroCnyToCredits(
                          p.monthlyBudgetMicroCny,
                          perCny,
                          unitName,
                          locale,
                        )
                      : null;
                  return (
                    <tr key={p.id}>
                      <td style={{ fontWeight: 600 }}>{p.name}</td>
                      <td className="tabular">
                        {capFmt
                          ? capFmt.primary
                          : isMaskedProject
                            ? '—'
                            : copy.actions.unlimited}
                      </td>
                      <td className="tabular">
                        {usedFmt ? usedFmt.primary : '—'}
                      </td>
                      <td className="tabular">
                        {p.monthRequestCount !== null &&
                        p.monthRequestCount !== undefined
                          ? p.monthRequestCount
                          : '—'}
                      </td>
                      {canManageProjects && (
                        <td style={{ textAlign: 'right' }}>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => props.onDeleteProject(p)}
                            title={copy.actions.remove}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Org Virtual API Keys Section */}
      {canManageKeys && (
        <div className="card">
          <div className="section-header">
            <div>
              <h2 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <KeyRound size={16} strokeWidth={1.8} />
                {locale === 'en' ? 'Team API Keys' : '团队专属子 Key'}
              </h2>
              <p className="section-subtitle">
                {locale === 'en'
                  ? 'Billed exclusively against the Team Pool & Org BYOK channels — never touches personal wallets.'
                  : '强制走团队资金池与团队 BYOK 策略结算，绝不误扣成员个人钱包或月卡。'}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={props.onIssueKey}
            >
              <Plus size={14} strokeWidth={2} />
              {copy.actions.issueKey}
            </button>
          </div>

          {keys.length === 0 ? (
            <div className="empty-state" style={{ padding: '24px 12px' }}>
              <KeyRound size={24} strokeWidth={1.5} color="var(--meta)" />
              <span>
                {locale === 'en'
                  ? 'No team API keys issued yet.'
                  : '尚未签发团队子 Key，点击右上角即可签发。'}
              </span>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>{locale === 'en' ? 'Name & Prefix' : '名称 / 前缀'}</th>
                    <th>{locale === 'en' ? 'Project' : '归属项目'}</th>
                    <th>{locale === 'en' ? 'Guardrails' : '子 Key 限额'}</th>
                    <th>{locale === 'en' ? 'Enabled' : '状态'}</th>
                    <th style={{ textAlign: 'right' }}>{locale === 'en' ? 'Actions' : '操作'}</th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => {
                    const projId = (k as ApiKeyView & { orgProjectId?: string | null })
                      .orgProjectId;
                    return (
                      <tr key={k.id}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{k.name}</div>
                          <div className="mono" style={{ fontSize: 12, color: 'var(--meta)' }}>
                            {k.keyPrefix}
                          </div>
                        </td>
                        <td>
                          {projId ? (
                            <span className="org-role-pill">
                              {projectNameById.get(projId) ?? projId}
                            </span>
                          ) : (
                            <span style={{ color: 'var(--meta)' }}>—</span>
                          )}
                        </td>
                        <td className="tabular" style={{ fontSize: 12.5 }}>
                          {k.dailyCostSoftLimitCny !== null
                            ? `${locale === 'en' ? 'Daily' : '日限'} ¥${k.dailyCostSoftLimitCny}`
                            : ''}
                          {k.totalCostLimitCny !== null
                            ? ` ${locale === 'en' ? 'Total' : '总限'} ¥${k.totalCostLimitCny}`
                            : ''}
                          {k.dailyCostSoftLimitCny === null &&
                          k.totalCostLimitCny === null
                            ? copy.actions.unlimited
                            : ''}
                        </td>
                        <td>
                          <ToggleSwitch
                            checked={k.enabled}
                            onChange={(v) => props.onToggleKey(k, v)}
                            ariaLabel={k.name}
                          />
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => props.onDeleteKey(k)}
                            title={copy.actions.remove}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
