import { requestJson } from './http';
import type { ApiKeyView } from './domain-types';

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
export type OrgByokStrategy = 'byok_first' | 'byok_only' | 'platform_fallback';
export type OrgStatus = 'active' | 'suspended';

export interface OrgRoleTemplate {
  id: string;
  baseRole: OrgRole;
  name: string;
  nameEn: string;
  badge: string;
  badgeEn: string;
  description: string;
  descriptionEn: string;
  permissions: OrgPermission[];
  builtIn: true;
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

export interface OrganizationRecord {
  id: string;
  name: string;
  slug: string;
  ownerUserId: string;
  walletBalanceMicroCny: number | null;
  usedMicroCny: number | null;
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
  customRoleId?: string | null;
  customRoleName?: string | null;
  customRoleBadge?: string | null;
  permissions?: OrgPermission[];
  monthlyBudgetMicroCny: number | null;
  status: 'active' | 'removed';
  invitedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OrgSummaryListItem {
  org: OrganizationRecord;
  role: OrgRole;
  customRoleName?: string | null;
  customRoleBadge?: string | null;
  permissions?: OrgPermission[];
  memberMonthlyBudgetMicroCny: number | null;
  monthKey: string;
  orgMonthSpentMicroCny: number | null;
  orgMonthByokSpentMicroCny: number | null;
  memberMonthSpentMicroCny: number;
  activeMemberCount: number;
  byokChannelCount: number;
}

export interface OrgDetailResponse {
  org: OrganizationRecord;
  membership: OrgMembershipRecord;
  monthKey: string;
  orgMonthSpentMicroCny: number | null;
  orgMonthByokSpentMicroCny: number | null;
  memberMonthSpentMicroCny: number;
  memberMonthByokSpentMicroCny: number;
}

export interface OrgMemberView extends OrgMembershipRecord {
  username: string;
  displayName: string;
  monthSpentMicroCny: number | null;
  monthByokSpentMicroCny: number | null;
  monthRequestCount: number | null;
}

export interface OrgProjectView {
  id: string;
  orgId: string;
  name: string;
  monthlyBudgetMicroCny: number | null;
  status: 'active' | 'archived';
  createdAt: number;
  updatedAt: number;
  monthSpentMicroCny: number | null;
  monthByokSpentMicroCny: number | null;
  monthRequestCount: number | null;
}

export interface OrgByokChannelView {
  id: string;
  orgId: string;
  name: string;
  providerPreset: string;
  baseUrl: string;
  keyPrefix: string;
  hasApiKey: boolean;
  protocols: string[];
  models: string[];
  enabled: boolean;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OrgBudgetAlertRecord {
  id: string;
  orgId: string;
  monthKey: string;
  scopeType: 'org' | 'member' | 'project';
  scopeId: string;
  thresholdPct: number;
  spentMicroCny: number;
  budgetMicroCny: number;
  createdAt: number;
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
  status: 'active' | 'archived';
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

export function listMyOrgs(): Promise<{ items: OrgSummaryListItem[] }> {
  return requestJson('/api/orgs');
}

export function createOrg(payload: {
  name: string;
  slug?: string;
  monthlyBudgetMicroCny?: number | null;
  byokStrategy?: OrgByokStrategy;
  alertThresholds?: number[];
}): Promise<{ org: OrganizationRecord; role: OrgRole }> {
  return requestJson('/api/orgs', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function getOrgDetail(orgId: string): Promise<OrgDetailResponse> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}`);
}

export function updateOrg(
  orgId: string,
  payload: {
    name?: string;
    monthlyBudgetMicroCny?: number | null;
    byokStrategy?: OrgByokStrategy;
    alertThresholds?: number[];
    status?: OrgStatus;
  },
): Promise<{ org: OrganizationRecord }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export function fundOrgWallet(
  orgId: string,
  payload: {
    amountMicroCny: number;
    source?: 'personal_wallet' | 'platform';
    note?: string;
  },
): Promise<{ org: OrganizationRecord; transferredMicroCny: number }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/fund`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function listOrgMembers(
  orgId: string,
): Promise<{ items: OrgMemberView[]; scopedToSelf: boolean }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/members`);
}

export function listOrgRoles(orgId: string): Promise<{
  permissions: OrgPermission[];
  templates: OrgRoleTemplate[];
  customRoles: OrgCustomRoleRecord[];
}> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/roles`);
}

export function createOrgCustomRole(
  orgId: string,
  payload: {
    name: string;
    badge?: string;
    description?: string;
    permissions: OrgPermission[];
  },
): Promise<{ role: OrgCustomRoleRecord }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/roles`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateOrgCustomRole(
  orgId: string,
  roleId: string,
  payload: {
    name?: string;
    badge?: string;
    description?: string;
    permissions?: OrgPermission[];
  },
): Promise<{ role: OrgCustomRoleRecord }> {
  return requestJson(
    `/api/orgs/${encodeURIComponent(orgId)}/roles/${encodeURIComponent(roleId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
}

export function deleteOrgCustomRole(
  orgId: string,
  roleId: string,
): Promise<{ ok: boolean }> {
  return requestJson(
    `/api/orgs/${encodeURIComponent(orgId)}/roles/${encodeURIComponent(roleId)}`,
    { method: 'DELETE' },
  );
}

export function inviteOrgMember(
  orgId: string,
  payload: {
    username?: string;
    email?: string;
    userId?: string;
    role: OrgRole;
    roleTemplateId?: string | null;
    customRoleId?: string | null;
    customRoleName?: string | null;
    customRoleBadge?: string | null;
    permissions?: OrgPermission[] | null;
    monthlyBudgetMicroCny?: number | null;
  },
): Promise<{ member: OrgMembershipRecord }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/members`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateOrgMember(
  orgId: string,
  userId: string,
  payload: {
    role?: OrgRole;
    roleTemplateId?: string | null;
    customRoleId?: string | null;
    customRoleName?: string | null;
    customRoleBadge?: string | null;
    permissions?: OrgPermission[] | null;
    monthlyBudgetMicroCny?: number | null;
  },
): Promise<{ member: OrgMembershipRecord }> {
  return requestJson(
    `/api/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
}

export function removeOrgMember(
  orgId: string,
  userId: string,
): Promise<{ ok: boolean }> {
  return requestJson(
    `/api/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
    { method: 'DELETE' },
  );
}

export function listOrgProjects(
  orgId: string,
): Promise<{ items: OrgProjectView[] }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/projects`);
}

export function createOrgProject(
  orgId: string,
  payload: { name: string; monthlyBudgetMicroCny?: number | null },
): Promise<{ project: OrgProjectView }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/projects`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateOrgProject(
  orgId: string,
  projectId: string,
  payload: {
    name?: string;
    monthlyBudgetMicroCny?: number | null;
    status?: 'active' | 'archived';
  },
): Promise<{ project: OrgProjectView }> {
  return requestJson(
    `/api/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}`,
    { method: 'PATCH', body: JSON.stringify(payload) },
  );
}

export function deleteOrgProject(
  orgId: string,
  projectId: string,
): Promise<{ ok: boolean }> {
  return requestJson(
    `/api/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}`,
    { method: 'DELETE' },
  );
}

export function listOrgKeys(orgId: string): Promise<{ items: ApiKeyView[] }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/keys`);
}

export function createOrgKey(
  orgId: string,
  payload: {
    name: string;
    ownerUserId?: string;
    orgProjectId?: string | null;
    dailyCostSoftLimitCny?: number | null;
    totalCostLimitCny?: number | null;
    enforceDailyCostLimit?: boolean;
    enforceTotalCostLimit?: boolean;
    maxConcurrency?: number | null;
    rpmLimit?: number | null;
  },
): Promise<{ key: ApiKeyView; plaintextKey: string }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/keys`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateOrgKey(
  orgId: string,
  keyId: string,
  payload: {
    name?: string;
    enabled?: boolean;
    orgProjectId?: string | null;
    dailyCostSoftLimitCny?: number | null;
    totalCostLimitCny?: number | null;
    enforceDailyCostLimit?: boolean;
    enforceTotalCostLimit?: boolean;
  },
): Promise<{ key: ApiKeyView }> {
  return requestJson(
    `/api/orgs/${encodeURIComponent(orgId)}/keys/${encodeURIComponent(keyId)}`,
    { method: 'PATCH', body: JSON.stringify(payload) },
  );
}

export function deleteOrgKey(
  orgId: string,
  keyId: string,
): Promise<{ ok: boolean }> {
  return requestJson(
    `/api/orgs/${encodeURIComponent(orgId)}/keys/${encodeURIComponent(keyId)}`,
    { method: 'DELETE' },
  );
}

export function listOrgByokChannels(
  orgId: string,
): Promise<{ strategy: OrgByokStrategy; items: OrgByokChannelView[] }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/byok-channels`);
}

export function createOrgByokChannel(
  orgId: string,
  payload: {
    name: string;
    providerPreset?: string;
    baseUrl: string;
    apiKey: string;
    protocols?: string[];
    models?: string[];
    enabled?: boolean;
  },
): Promise<{ channel: OrgByokChannelView }> {
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/byok-channels`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateOrgByokChannel(
  orgId: string,
  channelId: string,
  payload: {
    name?: string;
    providerPreset?: string;
    baseUrl?: string;
    apiKey?: string;
    protocols?: string[];
    models?: string[];
    enabled?: boolean;
  },
): Promise<{ channel: OrgByokChannelView }> {
  return requestJson(
    `/api/orgs/${encodeURIComponent(orgId)}/byok-channels/${encodeURIComponent(channelId)}`,
    { method: 'PATCH', body: JSON.stringify(payload) },
  );
}

export function deleteOrgByokChannel(
  orgId: string,
  channelId: string,
): Promise<{ ok: boolean }> {
  return requestJson(
    `/api/orgs/${encodeURIComponent(orgId)}/byok-channels/${encodeURIComponent(channelId)}`,
    { method: 'DELETE' },
  );
}

export function getOrgBillingOverview(
  orgId: string,
  month?: string,
): Promise<OrgBillingOverview> {
  const qs = month ? `?month=${encodeURIComponent(month)}` : '';
  return requestJson(`/api/orgs/${encodeURIComponent(orgId)}/billing${qs}`);
}

export function buildOrgBillingExportUrl(
  orgId: string,
  format: 'csv' | 'json',
  month?: string,
): string {
  const qs = new URLSearchParams({ format });
  if (month) qs.set('month', month);
  return `/api/orgs/${encodeURIComponent(orgId)}/billing/export?${qs.toString()}`;
}
