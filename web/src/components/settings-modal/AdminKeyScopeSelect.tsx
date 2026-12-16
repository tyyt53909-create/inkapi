import type { AdminScope } from '../../api';

export const ADMIN_SCOPE_OPTIONS: Array<{
  value: AdminScope;
  label: string;
}> = [
  { value: 'stats:read', label: '查看统计' },
  { value: 'logs:read', label: '查看日志' },
  { value: 'channels:probe', label: '手动探活' },
  { value: 'keys:write', label: '管理子 Key / 成员' },
  { value: 'super', label: '超级权限' },
];

export function adminScopeLabel(scope: string): string {
  return ADMIN_SCOPE_OPTIONS.find((o) => o.value === scope)?.label ?? scope;
}

export function toggleAdminScopeValue(
  prev: AdminScope[],
  value: AdminScope,
): AdminScope[] {
  if (value === 'super') return ['super'];
  const withoutSuper = prev.filter((s) => s !== 'super');
  return withoutSuper.includes(value)
    ? withoutSuper.filter((s) => s !== value)
    : [...withoutSuper, value];
}

export function AdminKeyScopeSelect(props: {
  value: AdminScope[];
  onChange: (next: AdminScope[]) => void;
}) {
  return (
    <div className="chip-row">
      {ADMIN_SCOPE_OPTIONS.map((opt) => {
        const selected = props.value.includes(opt.value);
        return (
          <button
            key={opt.value}
            type="button"
            className={`chip ${selected ? 'selected' : ''}`}
            style={{ height: 26, fontSize: 11.5 }}
            onClick={() =>
              props.onChange(toggleAdminScopeValue(props.value, opt.value))
            }
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
