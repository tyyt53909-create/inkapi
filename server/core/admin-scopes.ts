/**
 * Admin API key scopes (v0.18 M1).
 *
 * Sub-key `scopes` gate proxy protocols; admin-key scopes gate which
 * operator API surface a `fs-admin-*` credential may touch. The empty
 * list means unlimited (same convention as `allowed_source_types_json`).
 */

export const ADMIN_SCOPES = [
  'stats:read',
  'logs:read',
  'channels:probe',
  'keys:write',
  'super',
] as const;

export type AdminScope = (typeof ADMIN_SCOPES)[number];

const ADMIN_SCOPE_SET: ReadonlySet<string> = new Set(ADMIN_SCOPES);

export const ADMIN_SCOPE_LABELS: Record<AdminScope, string> = {
  'stats:read': '查看统计看板',
  'logs:read': '查看请求日志',
  'channels:probe': '手动探测渠道',
  'keys:write': '管理子 Key / 成员',
  super: '超级权限（全部）',
};

/**
 * Clean an admin scope list. Mirrors `cleanSourceTypeList` in
 * `server/db/repositories/helpers.ts`: trims, dedupes, drops unknown
 * values; empty input stays empty (unlimited); a full set collapses
 * to empty as well.
 */
export function cleanAdminScopeList(
  items?: readonly string[] | null,
): AdminScope[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set<AdminScope>();
  const out: AdminScope[] = [];
  for (const raw of items) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (
      ADMIN_SCOPE_SET.has(clean) &&
      !seen.has(clean as AdminScope)
    ) {
      seen.add(clean as AdminScope);
      out.push(clean as AdminScope);
    }
  }
  if (out.includes('super')) return ['super'];
  return out.length === ADMIN_SCOPES.length ? [] : out;
}

/**
 * Whether `scopes` grants `required`. Empty scopes mean unlimited;
 * `super` grants everything.
 */
export function hasAdminScope(
  scopes: readonly string[] | undefined | null,
  required: AdminScope,
): boolean {
  if (!Array.isArray(scopes) || scopes.length === 0) return true;
  if (scopes.includes('super')) return true;
  return scopes.includes(required);
}

/** Empty scopes mean unlimited, and `super` grants everything. */
export function hasUnlimitedAdminScopes(
  scopes: readonly string[] | undefined | null,
): boolean {
  return !Array.isArray(scopes) || scopes.length === 0 || scopes.includes('super');
}

/**
 * Whether `caller` may mint/manage a credential whose scopes are `target`
 * without privilege escalation.
 *
 * - Unlimited callers (operator session passes `null`, empty list, or `super`)
 *   may manage anything.
 * - A scoped caller may only grant/manage a non-empty subset of its own
 *   scopes. Empty target scopes mean "unlimited", so they require an
 *   unlimited caller; `super` can never be granted by a non-super key.
 */
export function adminScopesCover(
  caller: readonly string[] | undefined | null,
  target: readonly string[] | undefined | null,
): boolean {
  if (hasUnlimitedAdminScopes(caller)) return true;
  if (!Array.isArray(target) || target.length === 0) return false;
  if (target.includes('super')) return false;
  return target.every((scope) => caller!.includes(scope));
}
