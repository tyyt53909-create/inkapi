import { Edit3, Plus, Shield, Trash2, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import type {
  OrgCustomRoleRecord,
  OrgPermission,
  OrgRole,
  OrgRoleTemplate,
} from '../../api/orgs-api';
import type { OrgUiLocale } from './org-copy';

export interface OrgPermissionMeta {
  id: OrgPermission;
  zh: string;
  en: string;
  descZh: string;
  descEn: string;
}

export const ORG_PERMISSION_META: readonly OrgPermissionMeta[] = [
  {
    id: 'keys.manage_own',
    zh: '个人子 Key 与调用',
    en: 'Own Keys & API Calls',
    descZh: '创建/管理本人名下子 Key 并发起模型调用',
    descEn: 'Create/manage own org keys and call models',
  },
  {
    id: 'keys.manage_all',
    zh: '管理全体子 Key',
    en: 'Manage All Keys',
    descZh: '查看、启停、签发与吊销团队全员子 Key',
    descEn: 'View, issue, toggle, and revoke any member key',
  },
  {
    id: 'projects.manage',
    zh: '项目管理',
    en: 'Manage Projects',
    descZh: '创建、修改、归档团队项目与项目月预算',
    descEn: 'Create, update, archive projects and project caps',
  },
  {
    id: 'members.view_all',
    zh: '查看全员预算',
    en: 'View All Members',
    descZh: '查看团队全部成员列表与各自月消耗',
    descEn: 'View all team members and their monthly spend',
  },
  {
    id: 'billing.view_all',
    zh: '团队账单与导出',
    en: 'Team Billing & Export',
    descZh: '查看团队总余额、全员账单并导出 CSV/JSON',
    descEn: 'View org balance, full billing and export CSV/JSON',
  },
  {
    id: 'byok.manage',
    zh: 'BYOK 渠道管理',
    en: 'Manage BYOK',
    descZh: '配置团队自带上游密钥渠道与路由策略',
    descEn: 'Configure team BYOK upstream channels and strategy',
  },
  {
    id: 'members.manage',
    zh: '成员与角色治理',
    en: 'Manage Members & Roles',
    descZh: '邀请/移除成员、分配与自定义团队角色',
    descEn: 'Invite/remove members and manage custom roles',
  },
  {
    id: 'org.manage',
    zh: '团队设置与资金划拨',
    en: 'Org Settings & Funding',
    descZh: '修改团队预算/名称及向团队池划转余额',
    descEn: 'Update org settings, budgets, and fund org pool',
  },
];

export const FALLBACK_ROLE_TEMPLATES: readonly OrgRoleTemplate[] = [
  {
    id: 'member',
    baseRole: 'member',
    name: '成员',
    nameEn: 'Member',
    badge: '日常开发',
    badgeEn: 'Developer',
    description: '仅管理本人名下子 Key 与查看个人消耗，严格隔离队友明细',
    descriptionEn: 'Manage own API keys and personal usage only',
    permissions: ['keys.manage_own'],
    builtIn: true,
  },
  {
    id: 'tech_lead',
    baseRole: 'member',
    name: '技术负责人',
    nameEn: 'Tech Lead',
    badge: '项目与 Key 治理',
    badgeEn: 'Projects & Keys',
    description: '管理项目、全体成员 Key、BYOK 渠道，并查看全员预算与账单',
    descriptionEn: 'Manage projects, all keys, BYOK channels, and full billing',
    permissions: [
      'members.view_all',
      'projects.manage',
      'keys.manage_own',
      'keys.manage_all',
      'billing.view_all',
      'byok.manage',
    ],
    builtIn: true,
  },
  {
    id: 'project_manager',
    baseRole: 'member',
    name: '项目经理',
    nameEn: 'Project Manager',
    badge: '项目与账单跟进',
    badgeEn: 'Projects & Billing',
    description: '管理项目、查看全员消耗与账单导出，并持有本人开发 Key',
    descriptionEn: 'Manage projects, view team billing/exports, hold own keys',
    permissions: [
      'members.view_all',
      'projects.manage',
      'keys.manage_own',
      'billing.view_all',
    ],
    builtIn: true,
  },
  {
    id: 'byok_ops',
    baseRole: 'member',
    name: '运维专员',
    nameEn: 'BYOK / Key Ops',
    badge: '渠道与 Key 运维',
    badgeEn: 'BYOK & Keys Ops',
    description: '负责配置团队 BYOK 渠道与管理团队子 Key，查看成员状态',
    descriptionEn: 'Configure team BYOK channels and manage team API keys',
    permissions: [
      'members.view_all',
      'keys.manage_own',
      'keys.manage_all',
      'byok.manage',
    ],
    builtIn: true,
  },
  {
    id: 'viewer',
    baseRole: 'viewer',
    name: '只读财务',
    nameEn: 'Billing Viewer',
    badge: '审计对账',
    badgeEn: 'Finance Read-Only',
    description: '只读查看全员预算、团队账单与导出 CSV/JSON，不可持有子 Key',
    descriptionEn: 'Read-only access to team billing and exports; no API keys',
    permissions: ['members.view_all', 'billing.view_all'],
    builtIn: true,
  },
  {
    id: 'owner',
    baseRole: 'owner',
    name: '管理员',
    nameEn: 'Owner',
    badge: '全权治理',
    badgeEn: 'Full Admin',
    description: '团队预算、成员与角色、项目、全体 Key、BYOK 与对账导出全部权限',
    descriptionEn: 'Full administrative control over the organization',
    permissions: ORG_PERMISSION_META.map((p) => p.id),
    builtIn: true,
  },
];

export function deriveBaseRoleFromPermissions(
  permissions: readonly OrgPermission[],
): OrgRole {
  const set = new Set(permissions);
  if (set.has('org.manage') && set.has('members.manage')) return 'owner';
  if (set.has('keys.manage_own') || set.has('keys.manage_all')) return 'member';
  return 'viewer';
}

export function getDefaultPermissionsForRole(role: OrgRole): OrgPermission[] {
  if (role === 'owner') return ORG_PERMISSION_META.map((p) => p.id);
  if (role === 'viewer') return ['members.view_all', 'billing.view_all'];
  return ['keys.manage_own'];
}

export function getPermissionLabel(
  perm: OrgPermission,
  locale: OrgUiLocale,
): string {
  const found = ORG_PERMISSION_META.find((p) => p.id === perm);
  if (!found) return perm;
  return locale === 'en' ? found.en : found.zh;
}

export function OrgRoleManagerModal(props: {
  locale: OrgUiLocale;
  templates: OrgRoleTemplate[];
  customRoles: OrgCustomRoleRecord[];
  onClose: () => void;
  onCreateRole: (payload: {
    name: string;
    badge: string;
    description: string;
    permissions: OrgPermission[];
  }) => Promise<void>;
  onUpdateRole: (
    roleId: string,
    payload: {
      name: string;
      badge: string;
      description: string;
      permissions: OrgPermission[];
    },
  ) => Promise<void>;
  onDeleteRole: (roleId: string) => Promise<void>;
}) {
  const isEn = props.locale === 'en';
  const [editing, setEditing] = useState<OrgCustomRoleRecord | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [badge, setBadge] = useState('');
  const [description, setDescription] = useState('');
  const [permissions, setPermissions] = useState<OrgPermission[]>(['keys.manage_own']);
  const [saving, setSaving] = useState(false);

  const openCreate = (seed?: {
    name?: string;
    badge?: string;
    description?: string;
    permissions?: OrgPermission[];
  }) => {
    setEditing(null);
    setCreating(true);
    setName(seed?.name ?? '');
    setBadge(seed?.badge ?? '');
    setDescription(seed?.description ?? '');
    setPermissions(seed?.permissions ? [...seed.permissions] : ['keys.manage_own']);
  };

  const openEdit = (role: OrgCustomRoleRecord) => {
    setCreating(false);
    setEditing(role);
    setName(role.name);
    setBadge(role.badge);
    setDescription(role.description);
    setPermissions([...role.permissions]);
  };

  const togglePerm = (perm: OrgPermission) => {
    setPermissions((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm],
    );
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      if (editing) {
        await props.onUpdateRole(editing.id, {
          name: name.trim(),
          badge: badge.trim(),
          description: description.trim(),
          permissions,
        });
      } else {
        await props.onCreateRole({
          name: name.trim(),
          badge: badge.trim(),
          description: description.trim(),
          permissions,
        });
      }
      setEditing(null);
      setCreating(false);
    } finally {
      setSaving(false);
    }
  };

  const showForm = creating || Boolean(editing);

  const content = (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? 'Team Role Templates & Custom Roles' : '团队角色模板与自定义角色'}
        style={{ maxWidth: 660 }}
      >
        <div className="modal-header">
          <div>
            <h3 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Shield size={16} />
              {isEn ? 'Role Templates & Custom Roles' : '团队角色模板与自定义角色'}
            </h3>
            <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--meta)' }}>
              {isEn
                ? 'Manage reusable custom roles with fine-grained permissions for this team.'
                : '创建可复用的自定义角色并精确勾选 8 项权限；修改已绑定角色会同步生效到对应成员。'}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={props.onClose}
            aria-label="关闭"
          >
            <X size={17} strokeWidth={1.7} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {showForm ? (
            <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
                <label className="form-field">
                  <span>{isEn ? 'Role Name' : '角色名称'}</span>
                  <input
                    className="input"
                    required
                    maxLength={40}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={isEn ? 'e.g. ML Tech Lead' : '例如：算法组长 / 外包研发'}
                  />
                </label>
                <label className="form-field">
                  <span>{isEn ? 'Short Badge (optional)' : '角色徽标/简称（可选）'}</span>
                  <input
                    className="input"
                    maxLength={60}
                    value={badge}
                    onChange={(e) => setBadge(e.target.value)}
                    placeholder={isEn ? 'Projects & BYOK' : '例如：项目与渠道管理'}
                  />
                </label>
              </div>
              <label className="form-field">
                <span>{isEn ? 'Description (optional)' : '职责说明（可选）'}</span>
                <input
                  className="input"
                  maxLength={200}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={isEn ? 'Describe what this role is for' : '简述该角色适用人员与边界'}
                />
              </label>

              <div className="form-field">
                <span>{isEn ? 'Permissions' : '勾选权限内容'}</span>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                    gap: 8,
                  }}
                >
                  {ORG_PERMISSION_META.map((pm) => {
                    const checked = permissions.includes(pm.id);
                    return (
                      <label
                        key={pm.id}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: 8,
                          padding: '8px 10px',
                          borderRadius: 'var(--radius-sm)',
                          border: `1px solid ${
                            checked ? 'var(--accent-border)' : 'var(--border-soft)'
                          }`,
                          background: checked
                            ? 'var(--accent-bg)'
                            : 'var(--surface-subtle)',
                          cursor: 'pointer',
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => togglePerm(pm.id)}
                          style={{ marginTop: 2 }}
                        />
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                          <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                            {isEn ? pm.en : pm.zh}
                          </span>
                          <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                            {isEn ? pm.descEn : pm.descZh}
                          </span>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    setEditing(null);
                    setCreating(false);
                  }}
                >
                  {isEn ? 'Back' : '返回列表'}
                </button>
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving ? '...' : isEn ? 'Save Custom Role' : '保存自定义角色'}
                </button>
              </div>
            </form>
          ) : (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <strong style={{ fontSize: 13.5 }}>
                  {isEn
                    ? `Team Custom Roles (${props.customRoles.length})`
                    : `本团队自定义角色 (${props.customRoles.length})`}
                </strong>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => openCreate()}
                >
                  <Plus size={13} />
                  {isEn ? 'New Custom Role' : '新建自定义角色'}
                </button>
              </div>

              {props.customRoles.length === 0 ? (
                <div
                  style={{
                    padding: '14px 16px',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--surface-subtle)',
                    border: '1px dashed var(--border)',
                    fontSize: 12.5,
                    color: 'var(--muted)',
                  }}
                >
                  {isEn
                    ? 'No custom roles yet. Create one from scratch or clone a built-in template below.'
                    : '暂未创建团队自定义角色，可点击上方新建，或基于下方内置模板一键复制微调。'}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {props.customRoles.map((cr) => (
                    <div
                      key={cr.id}
                      style={{
                        padding: '10px 12px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--border-soft)',
                        background: 'var(--page-sheet)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 13.5 }}>{cr.name}</strong>
                          {cr.badge && (
                            <span className="pill" style={{ fontSize: 11 }}>
                              {cr.badge}
                            </span>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => openEdit(cr)}
                          >
                            <Edit3 size={12} />
                            {isEn ? 'Edit' : '编辑'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => {
                              if (
                                typeof window === 'undefined' ||
                                window.confirm(
                                  isEn
                                    ? `Delete custom role "${cr.name}"? Assigned members keep their current permissions.`
                                    : `确定删除自定义角色「${cr.name}」吗？（已分配该角色的成员会保留当前权限不受影响）`,
                                )
                              ) {
                                void props.onDeleteRole(cr.id);
                              }
                            }}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>
                      {cr.description && (
                        <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                          {cr.description}
                        </div>
                      )}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                        {cr.permissions.map((p) => (
                          <span key={p} className="pill pill-neutral" style={{ fontSize: 11 }}>
                            {getPermissionLabel(p, props.locale)}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <strong style={{ fontSize: 13.5 }}>
                  {isEn
                    ? `Built-in Role Templates (${props.templates.length})`
                    : `内置角色模板 (${props.templates.length})`}
                </strong>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 8 }}>
                  {props.templates.map((tpl) => (
                    <div
                      key={tpl.id}
                      style={{
                        padding: '10px 12px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--border-soft)',
                        background: 'var(--surface-subtle)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 13 }}>
                            {isEn ? tpl.nameEn : tpl.name}
                          </strong>
                          <span className="pill pill-neutral" style={{ fontSize: 10.5 }}>
                            {isEn ? tpl.badgeEn : tpl.badge}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ fontSize: 11.5, padding: '2px 8px' }}
                          onClick={() =>
                            openCreate({
                              name: `${isEn ? tpl.nameEn : tpl.name}${isEn ? ' Custom' : '（自定义）'}`,
                              badge: isEn ? tpl.badgeEn : tpl.badge,
                              description: isEn ? tpl.descriptionEn : tpl.description,
                              permissions: [...tpl.permissions],
                            })
                          }
                        >
                          {isEn ? 'Clone' : '基于此新建'}
                        </button>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.45 }}>
                        {isEn ? tpl.descriptionEn : tpl.description}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) {
    return content;
  }
  return createPortal(content, document.body);
}
