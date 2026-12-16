import type { ChannelProtocol, ProviderPresetId } from '../presets.js';

export type OrgRole = 'owner' | 'member' | 'viewer';
export type OrgPermission =
  | 'org.manage'
  | 'members.manage'
  | 'members.view_all'
  | 'projects.manage'
  | 'keys.manage_own'
  | 'keys.manage_all'
  | 'billing.view_all'
  | 'byok.manage';

export const ALL_ORG_PERMISSIONS: readonly OrgPermission[] = [
  'org.manage',
  'members.manage',
  'members.view_all',
  'projects.manage',
  'keys.manage_own',
  'keys.manage_all',
  'billing.view_all',
  'byok.manage',
];

export const VALID_ORG_PERMISSIONS = new Set<OrgPermission>(ALL_ORG_PERMISSIONS);

export interface OrgRoleTemplate {
  id: string;
  baseRole: OrgRole;
  name: string;
  nameEn: string;
  badge: string;
  badgeEn: string;
  description: string;
  descriptionEn: string;
  permissions: readonly OrgPermission[];
  builtIn: true;
}

export const BUILT_IN_ORG_ROLE_TEMPLATES: readonly OrgRoleTemplate[] = [
  {
    id: 'owner',
    baseRole: 'owner',
    name: '管理员',
    nameEn: 'Owner',
    badge: '全权治理',
    badgeEn: 'Full Admin',
    description: '团队预算、成员与角色、项目、全体 Key、BYOK 与对账导出全部权限',
    descriptionEn: 'Full control over org funds, members, roles, projects, all keys, BYOK and exports',
    permissions: ALL_ORG_PERMISSIONS,
    builtIn: true,
  },
  {
    id: 'tech_lead',
    baseRole: 'member',
    name: '技术负责人',
    nameEn: 'Tech Lead',
    badge: '项目与 Key 治理',
    badgeEn: 'Projects & Keys',
    description: '可管理项目、全体成员 Key、BYOK 渠道，并查看全员预算与账单（不含资金划拨与成员移除）',
    descriptionEn: 'Manage projects, all team keys, BYOK channels, and view full billing without wallet/member admin',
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
    description: '可创建/管理项目、查看全员消耗与账单导出，并持有本人开发 Key',
    descriptionEn: 'Manage projects, view team billing/exports, and hold personal team keys',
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
    descriptionEn: 'Configure team BYOK channels, manage team API keys, and view team members',
    permissions: [
      'members.view_all',
      'keys.manage_own',
      'keys.manage_all',
      'byok.manage',
    ],
    builtIn: true,
  },
  {
    id: 'member',
    baseRole: 'member',
    name: '成员',
    nameEn: 'Member',
    badge: '日常开发',
    badgeEn: 'Developer',
    description: '仅管理本人名下子 Key 与查看个人消耗，严格隔离队友明细',
    descriptionEn: 'Manage own API keys and personal usage only; teammate details stay isolated',
    permissions: ['keys.manage_own'],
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
    descriptionEn: 'Read-only access to team members, billing overview, and exports; cannot hold API keys',
    permissions: ['members.view_all', 'billing.view_all'],
    builtIn: true,
  },
];

export function getDefaultPermissionsForOrgRole(role: OrgRole): OrgPermission[] {
  if (role === 'owner') return [...ALL_ORG_PERMISSIONS];
  if (role === 'viewer') return ['members.view_all', 'billing.view_all'];
  return ['keys.manage_own'];
}

export function sanitizeOrgPermissions(
  perms: readonly string[] | null | undefined,
): OrgPermission[] {
  if (!Array.isArray(perms)) return [];
  const seen = new Set<OrgPermission>();
  for (const p of perms) {
    if (VALID_ORG_PERMISSIONS.has(p as OrgPermission)) {
      seen.add(p as OrgPermission);
    }
  }
  return ALL_ORG_PERMISSIONS.filter((p) => seen.has(p));
}

export function deriveBaseOrgRoleFromPermissions(
  permissions: readonly OrgPermission[],
): OrgRole {
  const set = new Set(permissions);
  if (set.has('org.manage') && set.has('members.manage')) {
    return 'owner';
  }
  if (set.has('keys.manage_own') || set.has('keys.manage_all')) {
    return 'member';
  }
  return 'viewer';
}

export function resolveEffectiveOrgPermissions(membership: {
  role: OrgRole;
  permissions?: readonly OrgPermission[] | null;
}): OrgPermission[] {
  if (membership.permissions && membership.permissions.length > 0) {
    return sanitizeOrgPermissions(membership.permissions);
  }
  if (Array.isArray(membership.permissions)) {
    return [];
  }
  return getDefaultPermissionsForOrgRole(membership.role);
}

export function hasOrgPermission(
  membership: {
    role: OrgRole;
    permissions?: readonly OrgPermission[] | null;
  },
  perm: OrgPermission,
): boolean {
  return resolveEffectiveOrgPermissions(membership).includes(perm);
}

export interface OrgCustomRoleRecord {
  id: string;
  orgId: string;
  name: string;
  badge: string;
  description: string;
  permissions: OrgPermission[];
  baseRole: OrgRole;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}
export type OrgByokStrategy = 'byok_first' | 'byok_only' | 'platform_fallback';
export type OrgStatus = 'active' | 'suspended';
export type OrgMembershipStatus = 'active' | 'removed';
export type OrgProjectStatus = 'active' | 'archived';
export type OrgBucketScopeType = 'org' | 'member' | 'project';

export const VALID_ORG_ROLES = new Set<OrgRole>(['owner', 'member', 'viewer']);
export const VALID_ORG_BYOK_STRATEGIES = new Set<OrgByokStrategy>([
  'byok_first',
  'byok_only',
  'platform_fallback',
]);
export const VALID_ORG_STATUSES = new Set<OrgStatus>(['active', 'suspended']);

export const DEFAULT_ORG_ALERT_THRESHOLDS: readonly number[] = [80, 90];
export const BYOK_CHANNEL_ID_PREFIX = 'byok_';

export function isOrgByokChannelId(channelId: string | null | undefined): boolean {
  return typeof channelId === 'string' && channelId.startsWith(BYOK_CHANNEL_ID_PREFIX);
}

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * Returns `YYYY-MM` natural calendar month in Beijing time (UTC+8).
 * Monthly budgets reset on the 1st of each month at 00:00 Asia/Shanghai.
 */
export function getBeijingMonthKey(timestampMs = Date.now()): string {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/**
 * Converts a `YYYY-MM` Beijing month key to `[startMs, nextMonthStartMs)` UTC epoch bounds.
 */
export function getBeijingMonthRangeMs(monthKey: string): {
  startMs: number;
  endMs: number;
} {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey.trim());
  if (!match) {
    throw new OrgValidationError('月份格式必须为 YYYY-MM（例如 2026-12）');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    throw new OrgValidationError('无效的月份（需在 01–12 之间）');
  }
  const startUtcMs = Date.UTC(year, month - 1, 1, 0, 0, 0, 0) - BEIJING_OFFSET_MS;
  const nextUtcMs =
    month === 12
      ? Date.UTC(year + 1, 0, 1, 0, 0, 0, 0) - BEIJING_OFFSET_MS
      : Date.UTC(year, month, 1, 0, 0, 0, 0) - BEIJING_OFFSET_MS;
  return { startMs: startUtcMs, endMs: nextUtcMs };
}

export class OrgValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgValidationError';
  }
}

export class OrgPermissionError extends Error {
  constructor(message = '无权执行该团队操作') {
    super(message);
    this.name = 'OrgPermissionError';
  }
}

export class OrgNotFoundError extends Error {
  constructor(message = '团队或资源不存在') {
    super(message);
    this.name = 'OrgNotFoundError';
  }
}

export class OrgConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgConflictError';
  }
}

export class OrgInsufficientFundsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgInsufficientFundsError';
  }
}

export interface OrganizationRecord {
  id: string;
  name: string;
  slug: string;
  ownerUserId: string;
  walletBalanceMicroCny: number;
  usedMicroCny: number;
  monthlyBudgetMicroCny: number | null;
  byokStrategy: OrgByokStrategy;
  alertThresholds: number[];
  status: OrgStatus;
  createdAt: number;
  updatedAt: number;
}

export interface OrgMembershipRecord {
  orgId: string;
  userId: string;
  role: OrgRole;
  customRoleId: string | null;
  customRoleName: string | null;
  customRoleBadge: string | null;
  permissions: OrgPermission[];
  monthlyBudgetMicroCny: number | null;
  status: OrgMembershipStatus;
  invitedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OrgMemberView extends OrgMembershipRecord {
  username: string;
  displayName: string;
  monthSpentMicroCny: number;
  monthByokSpentMicroCny: number;
  monthRequestCount: number;
}

export interface OrgProjectRecord {
  id: string;
  orgId: string;
  name: string;
  monthlyBudgetMicroCny: number | null;
  status: OrgProjectStatus;
  createdAt: number;
  updatedAt: number;
}

export interface OrgProjectView extends OrgProjectRecord {
  monthSpentMicroCny: number;
  monthByokSpentMicroCny: number;
  monthRequestCount: number;
}

export interface OrgByokChannelRecord {
  id: string;
  orgId: string;
  name: string;
  providerPreset: ProviderPresetId;
  baseUrl: string;
  apiKey: string;
  keyPrefix: string;
  protocols: ChannelProtocol[];
  models: string[];
  enabled: boolean;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PublicOrgByokChannelView {
  id: string;
  orgId: string;
  name: string;
  providerPreset: ProviderPresetId;
  baseUrl: string;
  keyPrefix: string;
  hasApiKey: boolean;
  protocols: ChannelProtocol[];
  models: string[];
  enabled: boolean;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OrgUsageBucketRecord {
  orgId: string;
  monthKey: string;
  scopeType: OrgBucketScopeType;
  scopeId: string;
  spentMicroCny: number;
  byokSpentMicroCny: number;
  requestCount: number;
}

export interface OrgBudgetAlertRecord {
  id: string;
  orgId: string;
  monthKey: string;
  scopeType: OrgBucketScopeType;
  scopeId: string;
  thresholdPct: number;
  spentMicroCny: number;
  budgetMicroCny: number;
  createdAt: number;
}

export interface OrgSummaryListItem {
  org: OrganizationRecord;
  role: OrgRole;
  customRoleName?: string | null;
  customRoleBadge?: string | null;
  permissions?: OrgPermission[];
  memberMonthlyBudgetMicroCny: number | null;
  monthKey: string;
  orgMonthSpentMicroCny: number;
  orgMonthByokSpentMicroCny: number;
  memberMonthSpentMicroCny: number;
  activeMemberCount: number;
  byokChannelCount: number;
}

export interface OrgMemberBillingItem {
  userId: string;
  username: string;
  displayName: string;
  role: OrgRole;
  customRoleName?: string | null;
  monthlyBudgetMicroCny: number | null;
  spentMicroCny: number;
  byokSpentMicroCny: number;
  requestCount: number;
  budgetUtilizationPct: number | null;
}

export interface OrgProjectBillingItem {
  projectId: string;
  projectName: string;
  status: OrgProjectStatus;
  monthlyBudgetMicroCny: number | null;
  spentMicroCny: number;
  byokSpentMicroCny: number;
  requestCount: number;
  budgetUtilizationPct: number | null;
}

export interface OrgModelBillingItem {
  model: string;
  channelType: 'platform' | 'byok';
  byokChannelId: string | null;
  byokChannelName: string | null;
  requestCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  platformSpentMicroCny: number;
}

export interface OrgBillingOverview {
  orgId: string;
  orgName: string;
  orgSlug: string;
  monthKey: string;
  viewerRole: OrgRole;
  scopedToSelf: boolean;
  walletBalanceMicroCny: number;
  orgMonthlyBudgetMicroCny: number | null;
  orgMonthSpentMicroCny: number;
  orgMonthByokSpentMicroCny: number;
  orgMonthRemainingMicroCny: number | null;
  orgMonthRequestCount: number;
  byokRequestCount: number;
  byokRequestSharePct: number;
  activeMembersCount: number;
  cacheReadTokens: number;
  estimatedCacheSavedMicroCny: number;
  bpeClampedTokens: number;
  alerts: OrgBudgetAlertRecord[];
  byMember: OrgMemberBillingItem[];
  byProject: OrgProjectBillingItem[];
  byModel: OrgModelBillingItem[];
}

export interface OrgSettlementContext {
  orgId: string;
  orgProjectId: string | null;
  ownerUserId: string | null;
  byokStrategy: OrgByokStrategy;
  alertThresholds: number[];
  orgMonthlyBudgetMicroCny: number | null;
  memberMonthlyBudgetMicroCny: number | null;
  projectMonthlyBudgetMicroCny: number | null;
}
