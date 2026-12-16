import { useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, X } from 'lucide-react';
import type {
  OrgByokChannelView,
  OrgByokStrategy,
  OrgCustomRoleRecord,
  OrgMemberView,
  OrgPermission,
  OrgProjectView,
  OrgRole,
  OrgRoleTemplate,
} from '../../api/orgs-api';
import { getOrgCopy, type OrgUiLocale } from './org-copy';
import {
  FALLBACK_ROLE_TEMPLATES,
  ORG_PERMISSION_META,
  deriveBaseRoleFromPermissions,
  getDefaultPermissionsForRole,
  getPermissionLabel,
} from './OrgRoleManagerModal';

interface ModalShellProps {
  title: string;
  subtitle?: string;
  maxWidth?: number;
  onClose: () => void;
  children: React.ReactNode;
}

function ModalShell({ title, subtitle, maxWidth = 480, onClose, children }: ModalShellProps) {
  const content = (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{ maxWidth }}
      >
        <div className="modal-header">
          <div>
            <h3 className="modal-title">{title}</h3>
            {subtitle && (
              <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--meta)' }}>
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={17} strokeWidth={1.7} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) {
    return content;
  }

  return createPortal(content, document.body);
}

export function CreateOrgModal(props: {
  locale: OrgUiLocale;
  creditsPerCny: number;
  onClose: () => void;
  onSubmit: (payload: {
    name: string;
    slug?: string;
    monthlyBudgetMicroCny: number | null;
    byokStrategy: OrgByokStrategy;
  }) => Promise<void>;
}) {
  const copy = getOrgCopy(props.locale);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [budgetCredits, setBudgetCredits] = useState('');
  const [strategy, setStrategy] = useState<OrgByokStrategy>('platform_fallback');
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      const parsedCredits = budgetCredits.trim() ? Number(budgetCredits) : null;
      const monthlyBudgetMicroCny =
        parsedCredits !== null && Number.isFinite(parsedCredits) && parsedCredits >= 0
          ? Math.round((parsedCredits / props.creditsPerCny) * 1_000_000)
          : null;
      await props.onSubmit({
        name: name.trim(),
        slug: slug.trim() || undefined,
        monthlyBudgetMicroCny,
        byokStrategy: strategy,
      });
      props.onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell
      title={copy.actions.createOrg}
      subtitle={
        props.locale === 'en'
          ? 'Create an isolated budget pool for your studio or engineering team.'
          : '按工作室、研发组或独立业务线建池，1 分钟完成预算隔离。'
      }
      onClose={props.onClose}
    >
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <label className="form-field">
          <span>{props.locale === 'en' ? 'Team Name' : '团队名称'}</span>
          <input
            className="input"
            required
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={props.locale === 'en' ? 'e.g. Spark AI Studio' : '例如：星火 AI 工作室'}
          />
        </label>
        <label className="form-field">
          <span>{props.locale === 'en' ? 'Slug (optional)' : '空间标识（可选）'}</span>
          <input
            className="input mono"
            maxLength={48}
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder="spark-studio"
          />
        </label>
        <label className="form-field">
          <span>
            {props.locale === 'en'
              ? 'Monthly Hard Budget (Credits, blank = unlimited)'
              : '团队月度硬预算（积分，留空不限）'}
          </span>
          <input
            className="input"
            type="number"
            min={0}
            step="1"
            value={budgetCredits}
            onChange={(e) => setBudgetCredits(e.target.value)}
            placeholder="50000"
          />
        </label>
        <label className="form-field">
          <span>{copy.byok.strategyLabel}</span>
          <select
            className="input"
            value={strategy}
            onChange={(e) => setStrategy(e.target.value as OrgByokStrategy)}
          >
            <option value="platform_fallback">{copy.byok.modes.platform_fallback.label}</option>
            <option value="byok_first">{copy.byok.modes.byok_first.label}</option>
            <option value="byok_only">{copy.byok.modes.byok_only.label}</option>
          </select>
        </label>
        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={props.onClose}>
            {copy.actions.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? '...' : copy.actions.createOrg}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

export function FundOrgModal(props: {
  locale: OrgUiLocale;
  creditsPerCny: number;
  onClose: () => void;
  onSubmit: (amountMicroCny: number, note?: string) => Promise<void>;
}) {
  const copy = getOrgCopy(props.locale);
  const [amountCredits, setAmountCredits] = useState('10000');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const num = Number(amountCredits);
    if (!Number.isFinite(num) || num <= 0) return;
    setSaving(true);
    try {
      const micro = Math.round((num / props.creditsPerCny) * 1_000_000);
      await props.onSubmit(micro, note.trim() || undefined);
      props.onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell
      title={copy.actions.fundOrg}
      subtitle={
        props.locale === 'en'
          ? 'Atomically transfer credits from your personal wallet into this team pool (100 Credits = ¥1).'
          : '从你的个人钱包原子划转余额至当前团队账池（默认 100 积分 = ¥1，零和账本记账）。'
      }
      onClose={props.onClose}
    >
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <label className="form-field">
          <span>{props.locale === 'en' ? 'Transfer Amount (Credits)' : '划转额度（积分）'}</span>
          <input
            className="input"
            type="number"
            min={1}
            step="1"
            required
            value={amountCredits}
            onChange={(e) => setAmountCredits(e.target.value)}
          />
        </label>
        <label className="form-field">
          <span>{props.locale === 'en' ? 'Note (optional)' : '备注（可选）'}</span>
          <input
            className="input"
            maxLength={200}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={props.locale === 'en' ? 'Monthly sprint budget' : '例如：本月研发算力划拨'}
          />
        </label>
        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={props.onClose}>
            {copy.actions.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? '...' : copy.actions.fundOrg}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

export interface MemberRoleSubmitPayload {
  target?: string;
  role: OrgRole;
  roleTemplateId?: string | null;
  customRoleId?: string | null;
  customRoleName?: string | null;
  customRoleBadge?: string | null;
  permissions?: OrgPermission[] | null;
  saveAsTemplate?: boolean;
  monthlyBudgetMicroCny: number | null;
}

export function MemberFormModal(props: {
  locale: OrgUiLocale;
  creditsPerCny: number;
  editing?: OrgMemberView | null;
  templates?: OrgRoleTemplate[];
  customRoles?: OrgCustomRoleRecord[];
  onClose: () => void;
  onSubmit: (payload: MemberRoleSubmitPayload) => Promise<void>;
}) {
  const copy = getOrgCopy(props.locale);
  const isEn = props.locale === 'en';
  const templates =
    props.templates && props.templates.length > 0
      ? props.templates
      : [...FALLBACK_ROLE_TEMPLATES];
  const customRoles = props.customRoles ?? [];

  const detectInitialSelection = (): string => {
    const ed = props.editing;
    if (!ed) return 'tpl:member';
    if (ed.customRoleId) {
      if (ed.customRoleId.startsWith('tpl:')) {
        const tplId = ed.customRoleId.slice(4);
        if (templates.some((t) => t.id === tplId)) return `tpl:${tplId}`;
      }
      if (customRoles.some((r) => r.id === ed.customRoleId)) {
        return `custom:${ed.customRoleId}`;
      }
    }
    if (ed.customRoleName) {
      return '__custom__';
    }
    return `tpl:${ed.role}`;
  };

  const [target, setTarget] = useState('');
  const [roleChoice, setRoleChoice] = useState<string>(detectInitialSelection);
  const [customName, setCustomName] = useState(
    props.editing?.customRoleName ?? '',
  );
  const [customBadge, setCustomBadge] = useState(
    props.editing?.customRoleBadge ?? '',
  );
  const [customPerms, setCustomPerms] = useState<OrgPermission[]>(() => {
    if (props.editing?.permissions && props.editing.permissions.length > 0) {
      return [...props.editing.permissions];
    }
    return getDefaultPermissionsForRole(props.editing?.role ?? 'member');
  });
  const [saveAsTemplate, setSaveAsTemplate] = useState(false);
  const [budgetCredits, setBudgetCredits] = useState(
    props.editing && props.editing.monthlyBudgetMicroCny !== null
      ? String(
          Math.round(
            (props.editing.monthlyBudgetMicroCny / 1_000_000) *
              props.creditsPerCny,
          ),
        )
      : '',
  );
  const [saving, setSaving] = useState(false);

  const selectedTemplate = roleChoice.startsWith('tpl:')
    ? templates.find((t) => t.id === roleChoice.slice(4)) ?? null
    : null;
  const selectedSavedRole = roleChoice.startsWith('custom:')
    ? customRoles.find((r) => r.id === roleChoice.slice(7)) ?? null
    : null;
  const isCustomMode = roleChoice === '__custom__';

  const activePermissions: OrgPermission[] = isCustomMode
    ? customPerms
    : selectedSavedRole
      ? selectedSavedRole.permissions
      : selectedTemplate
        ? [...selectedTemplate.permissions]
        : ['keys.manage_own'];

  const handleSelectRoleChoice = (val: string) => {
    setRoleChoice(val);
    if (val === '__custom__') {
      if (selectedTemplate) {
        if (!customName.trim()) {
          setCustomName(
            `${isEn ? selectedTemplate.nameEn : selectedTemplate.name}${isEn ? ' Custom' : '（自定义）'}`,
          );
        }
        if (!customBadge.trim()) {
          setCustomBadge(isEn ? selectedTemplate.badgeEn : selectedTemplate.badge);
        }
        setCustomPerms([...selectedTemplate.permissions]);
      } else if (selectedSavedRole) {
        setCustomName(selectedSavedRole.name);
        setCustomBadge(selectedSavedRole.badge);
        setCustomPerms([...selectedSavedRole.permissions]);
      }
    }
  };

  const togglePerm = (perm: OrgPermission) => {
    setCustomPerms((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm],
    );
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!props.editing && !target.trim()) return;
    if (isCustomMode && !customName.trim()) return;
    setSaving(true);
    try {
      const parsed = budgetCredits.trim() ? Number(budgetCredits) : null;
      const micro =
        parsed !== null && Number.isFinite(parsed) && parsed >= 0
          ? Math.round((parsed / props.creditsPerCny) * 1_000_000)
          : null;

      if (isCustomMode) {
        const derivedRole = deriveBaseRoleFromPermissions(customPerms);
        await props.onSubmit({
          target: target.trim() || undefined,
          role: derivedRole,
          roleTemplateId: null,
          customRoleId: null,
          customRoleName: customName.trim(),
          customRoleBadge: customBadge.trim() || null,
          permissions: customPerms,
          saveAsTemplate,
          monthlyBudgetMicroCny: micro,
        });
      } else if (selectedSavedRole) {
        await props.onSubmit({
          target: target.trim() || undefined,
          role: selectedSavedRole.baseRole,
          roleTemplateId: null,
          customRoleId: selectedSavedRole.id,
          customRoleName: selectedSavedRole.name,
          customRoleBadge: selectedSavedRole.badge || null,
          permissions: selectedSavedRole.permissions,
          monthlyBudgetMicroCny: micro,
        });
      } else if (selectedTemplate) {
        const isPlainLegacy =
          selectedTemplate.id === 'owner' ||
          selectedTemplate.id === 'member' ||
          selectedTemplate.id === 'viewer';
        await props.onSubmit({
          target: target.trim() || undefined,
          role: selectedTemplate.baseRole,
          roleTemplateId: isPlainLegacy ? null : selectedTemplate.id,
          customRoleId: null,
          customRoleName: null,
          customRoleBadge: null,
          permissions: null,
          monthlyBudgetMicroCny: micro,
        });
      }
      props.onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell
      title={
        props.editing
          ? `${copy.actions.edit} · ${props.editing.displayName}`
          : copy.actions.inviteMember
      }
      maxWidth={560}
      onClose={props.onClose}
    >
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {!props.editing && (
          <label className="form-field">
            <span>
              {isEn ? 'Username or Verified Email' : '站内用户名或已验证邮箱'}
            </span>
            <input
              className="input"
              required
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder={isEn ? 'alice or alice@studio.dev' : '输入精确用户名或邮箱'}
            />
          </label>
        )}

        <label className="form-field">
          <span>{isEn ? 'Assign Role' : '分配角色'}</span>
          <select
            className="input"
            value={roleChoice}
            onChange={(e) => handleSelectRoleChoice(e.target.value)}
          >
            <optgroup label={isEn ? 'Built-in Role Templates' : '内置角色模板'}>
              {templates.map((tpl) => (
                <option key={tpl.id} value={`tpl:${tpl.id}`}>
                  {isEn ? `${tpl.nameEn} — ${tpl.badgeEn}` : `${tpl.name} — ${tpl.badge}`}
                </option>
              ))}
            </optgroup>
            {customRoles.length > 0 && (
              <optgroup label={isEn ? 'Team Custom Roles' : '本团队自定义角色'}>
                {customRoles.map((cr) => (
                  <option key={cr.id} value={`custom:${cr.id}`}>
                    {cr.badge ? `${cr.name} — ${cr.badge}` : cr.name}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label={isEn ? 'Custom Role Content' : '自由自定义'}>
              <option value="__custom__">
                {isEn
                  ? 'Custom Role — Define custom name & permissions'
                  : '自定义角色内容 — 自由填写名称与勾选权限'}
              </option>
            </optgroup>
          </select>
        </label>

        {/* Permission summary & quick customize button for templates */}
        {!isCustomMode && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--surface-subtle)',
              border: '1px solid var(--border-soft)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                {selectedTemplate
                  ? isEn
                    ? selectedTemplate.descriptionEn
                    : selectedTemplate.description
                  : selectedSavedRole?.description ||
                    (isEn ? 'Included permissions:' : '当前角色包含权限：')}
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ fontSize: 11.5, padding: '2px 8px', flexShrink: 0 }}
                onClick={() => handleSelectRoleChoice('__custom__')}
              >
                {isEn ? 'Customize' : '自定义内容'}
              </button>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
              {activePermissions.map((p) => (
                <span key={p} className="pill pill-neutral" style={{ fontSize: 11 }}>
                  {getPermissionLabel(p, props.locale)}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Inline custom role content editor */}
        {isCustomMode && (
          <div
            style={{
              padding: '12px 14px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--surface-subtle)',
              border: '1px solid var(--accent-border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
              <label className="form-field" style={{ margin: 0 }}>
                <span style={{ fontSize: 12 }}>{isEn ? 'Custom Role Name' : '自定义角色名称'}</span>
                <input
                  className="input"
                  required
                  maxLength={40}
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder={isEn ? 'e.g. Algorithm Lead' : '例如：算法组长 / 外包研发'}
                />
              </label>
              <label className="form-field" style={{ margin: 0 }}>
                <span style={{ fontSize: 12 }}>{isEn ? 'Badge / Tag (optional)' : '角色标签 / 简介（可选）'}</span>
                <input
                  className="input"
                  maxLength={60}
                  value={customBadge}
                  onChange={(e) => setCustomBadge(e.target.value)}
                  placeholder={isEn ? 'Projects & Keys' : '例如：项目与渠道维护'}
                />
              </label>
            </div>

            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)' }}>
              {isEn ? 'Select Permissions' : '勾选角色权限内容'}
            </div>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                gap: 6,
              }}
            >
              {ORG_PERMISSION_META.map((pm) => {
                const checked = customPerms.includes(pm.id);
                return (
                  <label
                    key={pm.id}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 7,
                      padding: '6px 8px',
                      borderRadius: 'var(--radius-sm)',
                      border: `1px solid ${
                        checked ? 'var(--accent-border)' : 'var(--border-soft)'
                      }`,
                      background: checked ? 'var(--accent-bg)' : 'var(--page-sheet)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => togglePerm(pm.id)}
                      style={{ marginTop: 2 }}
                    />
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                      <span style={{ fontSize: 12, fontWeight: 600 }}>
                        {isEn ? pm.en : pm.zh}
                      </span>
                      <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                        {isEn ? pm.descEn : pm.descZh}
                      </span>
                    </div>
                  </label>
                );
              })}
            </div>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={saveAsTemplate}
                onChange={(e) => setSaveAsTemplate(e.target.checked)}
              />
              {isEn
                ? 'Save as reusable custom role template for this team'
                : '同时保存为本团队自定义角色模板（方便后续直接选用）'}
            </label>
          </div>
        )}

        <label className="form-field">
          <span>
            {isEn
              ? 'Member Monthly Cap (Credits, blank = team cap)'
              : '成员月度个人上限（积分，留空受团队总预算约束）'}
          </span>
          <input
            className="input"
            type="number"
            min={0}
            step="1"
            value={budgetCredits}
            onChange={(e) => setBudgetCredits(e.target.value)}
            placeholder="10000"
          />
        </label>
        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={props.onClose}>
            {copy.actions.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? '...' : copy.actions.save}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

export function CreateProjectModal(props: {
  locale: OrgUiLocale;
  creditsPerCny: number;
  onClose: () => void;
  onSubmit: (payload: {
    name: string;
    monthlyBudgetMicroCny: number | null;
  }) => Promise<void>;
}) {
  const copy = getOrgCopy(props.locale);
  const [name, setName] = useState('');
  const [budgetCredits, setBudgetCredits] = useState('');
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      const parsed = budgetCredits.trim() ? Number(budgetCredits) : null;
      const micro =
        parsed !== null && Number.isFinite(parsed) && parsed >= 0
          ? Math.round((parsed / props.creditsPerCny) * 1_000_000)
          : null;
      await props.onSubmit({ name: name.trim(), monthlyBudgetMicroCny: micro });
      props.onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell title={copy.actions.createProject} onClose={props.onClose}>
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <label className="form-field">
          <span>{props.locale === 'en' ? 'Project Name' : '项目名称'}</span>
          <input
            className="input"
            required
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Agent-Refactor"
          />
        </label>
        <label className="form-field">
          <span>
            {props.locale === 'en'
              ? 'Project Monthly Cap (Credits, optional)'
              : '项目月度预算上限（积分，可选）'}
          </span>
          <input
            className="input"
            type="number"
            min={0}
            step="1"
            value={budgetCredits}
            onChange={(e) => setBudgetCredits(e.target.value)}
            placeholder="20000"
          />
        </label>
        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={props.onClose}>
            {copy.actions.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? '...' : copy.actions.save}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

export function IssueOrgKeyModal(props: {
  locale: OrgUiLocale;
  projects: OrgProjectView[];
  onClose: () => void;
  onSubmit: (payload: {
    name: string;
    orgProjectId: string | null;
    dailyCostSoftLimitCny: number | null;
    enforceDailyCostLimit: boolean;
  }) => Promise<string>;
}) {
  const copy = getOrgCopy(props.locale);
  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [dailyCny, setDailyCny] = useState('');
  const [plaintext, setPlaintext] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      const parsedDaily = dailyCny.trim() ? Number(dailyCny) : null;
      const validDaily =
        parsedDaily !== null && Number.isFinite(parsedDaily) && parsedDaily > 0
          ? parsedDaily
          : null;
      const key = await props.onSubmit({
        name: name.trim(),
        orgProjectId: projectId || null,
        dailyCostSoftLimitCny: validDaily,
        enforceDailyCostLimit: validDaily !== null,
      });
      setPlaintext(key);
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = () => {
    if (!plaintext) return;
    void navigator.clipboard?.writeText(plaintext);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <ModalShell title={copy.actions.issueKey} onClose={props.onClose}>
      {plaintext ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="org-key-reveal-box">
            <div style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
              {props.locale === 'en'
                ? 'Copy this team API key now. It will not be shown again.'
                : '请立即复制保存该团队子 Key，关闭后将不再明文展示。'}
            </div>
            <div className="org-key-reveal-code">{plaintext}</div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleCopy}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? copy.actions.copied : copy.actions.copy}
            </button>
          </div>
          <div className="modal-footer">
            <button type="button" className="btn btn-primary" onClick={props.onClose}>
              {props.locale === 'en' ? 'Done' : '我已妥善保存'}
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <label className="form-field">
            <span>{props.locale === 'en' ? 'Key Name' : '子 Key 名称'}</span>
            <input
              className="input"
              required
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={props.locale === 'en' ? 'MacBook Claude Code' : '例如：研发机 Claude Code'}
            />
          </label>
          {props.projects.length > 0 && (
            <label className="form-field">
              <span>{props.locale === 'en' ? 'Project (optional)' : '归属项目（可选）'}</span>
              <select
                className="input"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
              >
                <option value="">{props.locale === 'en' ? 'None' : '不绑定项目'}</option>
                {props.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="form-field">
            <span>
              {props.locale === 'en'
                ? 'Daily Spend Guardrail (CNY, optional)'
                : '单日防跑飞限额（元，可选）'}
            </span>
            <input
              className="input"
              type="number"
              min={0.01}
              step="0.01"
              value={dailyCny}
              onChange={(e) => setDailyCny(e.target.value)}
              placeholder="5.00"
            />
          </label>
          <div className="modal-footer">
            <button type="button" className="btn btn-ghost" onClick={props.onClose}>
              {copy.actions.cancel}
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? '...' : copy.actions.issueKey}
            </button>
          </div>
        </form>
      )}
    </ModalShell>
  );
}

export function ByokChannelModal(props: {
  locale: OrgUiLocale;
  editing?: OrgByokChannelView | null;
  onClose: () => void;
  onSubmit: (payload: {
    name: string;
    providerPreset: string;
    baseUrl: string;
    apiKey?: string;
    protocols: string[];
    models: string[];
  }) => Promise<void>;
}) {
  const copy = getOrgCopy(props.locale);
  const [name, setName] = useState(props.editing?.name ?? '');
  const [providerPreset, setProviderPreset] = useState(
    props.editing?.providerPreset ?? 'custom',
  );
  const [baseUrl, setBaseUrl] = useState(props.editing?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [modelsRaw, setModelsRaw] = useState(
    props.editing?.models.join(', ') ?? '*',
  );
  const [protocol, setProtocol] = useState(
    props.editing?.protocols[0] ?? 'openai-chat',
  );
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !baseUrl.trim()) return;
    if (!props.editing && !apiKey.trim()) return;
    setSaving(true);
    try {
      const models = modelsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await props.onSubmit({
        name: name.trim(),
        providerPreset,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        protocols: [protocol],
        models: models.length > 0 ? models : ['*'],
      });
      props.onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalShell
      title={props.editing ? copy.actions.edit : copy.byok.addButton}
      subtitle={
        props.locale === 'en'
          ? 'Encrypted with AES-256-GCM at rest. Private/loopback URLs are rejected.'
          : '采用 AES-256-GCM 加密存储且永不回显明文；严禁填写内网或回环地址。'
      }
      onClose={props.onClose}
    >
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <label className="form-field">
          <span>{props.locale === 'en' ? 'Channel Name' : 'BYOK 渠道名称'}</span>
          <input
            className="input"
            required
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={props.locale === 'en' ? 'Team DeepSeek Official' : '例如：团队官方 DeepSeek'}
          />
        </label>
        <label className="form-field">
          <span>{props.locale === 'en' ? 'Provider Preset' : '供应商预设'}</span>
          <select
            className="input"
            value={providerPreset}
            onChange={(e) => setProviderPreset(e.target.value)}
          >
            <option value="custom">Custom OpenAI / Anthropic</option>
            <option value="deepseek-official">DeepSeek Official</option>
            <option value="openai-relay">OpenAI Compatible</option>
            <option value="gemini-official">Google Gemini</option>
          </select>
        </label>
        <label className="form-field">
          <span>Base URL</span>
          <input
            className="input mono"
            required
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://api.deepseek.com"
          />
        </label>
        <label className="form-field">
          <span>
            {props.editing
              ? props.locale === 'en'
                ? 'New Upstream API Key (leave blank to keep existing)'
                : '新的上游 API Key（留空保持原加密密钥不变）'
              : props.locale === 'en'
                ? 'Upstream API Key'
                : '上游 API Key'}
          </span>
          <input
            className="input mono"
            type="password"
            required={!props.editing}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="sk-..."
          />
        </label>
        <label className="form-field">
          <span>{props.locale === 'en' ? 'Protocol' : '接入协议'}</span>
          <select
            className="input"
            value={protocol}
            onChange={(e) => setProtocol(e.target.value)}
          >
            <option value="openai-chat">OpenAI Chat (/v1/chat/completions)</option>
            <option value="anthropic">Anthropic (/v1/messages)</option>
            <option value="openai-responses">OpenAI Responses (/v1/responses)</option>
            <option value="gemini">Google Gemini</option>
          </select>
        </label>
        <label className="form-field">
          <span>
            {props.locale === 'en'
              ? 'Matched Models (comma-separated, * = all)'
              : '适用模型（逗号分隔，* 表示全部）'}
          </span>
          <input
            className="input mono"
            value={modelsRaw}
            onChange={(e) => setModelsRaw(e.target.value)}
            placeholder="deepseek-chat, claude-sonnet-4-5"
          />
        </label>
        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={props.onClose}>
            {copy.actions.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? '...' : copy.actions.save}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}
