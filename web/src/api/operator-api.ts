import type {
  DetectorCatalogInfo,
  DetectorChallenge,
  DetectorRunReport,
  RunDetectorPayload,
} from './detector-types';
import { requestJson } from './http';
import type {
  AdjustUsagePayload,
  AdminKeyView,
  AdminMerchantApplicationView,
  AdminScope,
  ApiKeyView,
  AuthSessionUser,
  AuthStatus,
  ChannelInviteView,
  ChannelPayload,
  CacheStatsPayload,
  ChannelPreset,
  ChannelProtocol,
  ChannelQuotaSnapshot,
  ChannelRuntimeSnapshot,
  ChannelSourceType,
  ChannelTeamGrantView,
  ChannelVerificationStatus,
  ChannelView,
  ComplaintStatus,
  ComplaintView,
  ConfigExportBundle,
  ConfigImportResult,
  CreateMemberPayload,
  CreateMerchantPayload,
  CreateUserPayload,
  DailyReportSummary,
  DetectEnginePayload,
  DetectEngineResponse,
  DiagnosticsPayload,
  HealthStatus,
  KeyQuotaReport,
  LedgerEntry,
  LoginResponse,
  LedgerSummary,
  MagpieSnapshotPayload,
  MagpieSnapshotSyncResult,
  MarketReputationItem,
  MemberView,
  MerchantLeaderboardItemView,
  MerchantSettlementSummary,
  MerchantView,
  ModelPricingRule,
  OverviewStats,
  PlaygroundRunResult,
  PrivacyRedactionSettings,
  PrivacyRedactionTestResponse,
  ProbeVerdict,
  QuotaAdjustmentRecord,
  QuotaAdjustmentTargetType,
  RedeemCodeKind,
  RedeemCodeUsageView,
  RedeemCodeView,
  RequestLogView,
  SelfHostedEngineType,
  SystemSettings,
  TrendsPayload,
  UnquarantineResponse,
  UpdateMemberPayload,
  UpdateMerchantPayload,
  UpdateUserPayload,
  UserView,
  VerificationProbeView,
  VerificationProbesResponse,
  WebhookDeliveryRecord,
  WebhookSettings,
} from './types';
import type { LogQueryFilters } from './v014-types';
import type {
  HourlyStatsPayload,
  SecurityAuditListResponse,
  SecurityAuditQueryParams,
} from './v016-types';
import type { RotateApiKeyResponse } from './v017-types';

function listOperatorLogs(params?: LogQueryFilters) {
  const qs = new URLSearchParams();
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    }
  }
  const query = qs.toString();
  return requestJson<{ items: RequestLogView[]; total: number }>(
    `/api/logs${query ? `?${query}` : ''}`,
  );
}

export const operatorApi = {
  getHealth: () => requestJson<HealthStatus>('/health'),
  getAuthMe: () => requestJson<AuthStatus>('/api/auth/me'),
  getPublicAuthStatus: () => requestJson<AuthStatus>('/api/auth/status'),
  fetchKeyQuota: (apiKey: string, refresh = false) =>
    requestJson<KeyQuotaReport>(refresh ? '/v1/quota?refresh=1' : '/v1/quota', {
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
      },
    }),
  login: (password: string, username?: string) => {
    const trimmedUser = username?.trim();
    return requestJson<LoginResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(
        trimmedUser ? { username: trimmedUser, password } : { password },
      ),
    });
  },
  verifyTotpLogin: (payload: { challengeId: string; totpCode: string }) =>
    requestJson<{ ok: boolean; user: AuthSessionUser; viaBackupCode: boolean }>(
      '/api/auth/login/verify-totp',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  getTotpStatus: () =>
    requestJson<{ enabled: boolean; backupCodesRemaining: number }>(
      '/api/me/totp/status',
    ),
  setupTotp: () =>
    requestJson<{ ok: boolean; secret: string; otpauthUrl: string }>(
      '/api/me/totp/setup',
      { method: 'POST', body: JSON.stringify({}) },
    ),
  confirmTotp: (code: string) =>
    requestJson<{ ok: boolean; backupCodes: string[] }>(
      '/api/me/totp/confirm',
      {
        method: 'POST',
        body: JSON.stringify({ code }),
      },
    ),
  disableTotp: (payload: { password: string; code: string }) =>
    requestJson<{ ok: boolean }>('/api/me/totp/disable', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  resetUserTotp: (id: string) =>
    requestJson<{ ok: boolean; wasEnabled: boolean }>(
      `/api/users/${encodeURIComponent(id)}/reset-totp`,
      { method: 'POST' },
    ),
  requestRegisterCode: (payload: {
    username: string;
    email: string;
    displayName?: string;
    inviteCode?: string;
    referralCode?: string;
  }) =>
    requestJson<{
      ok: boolean;
      expiresInSec?: number;
      resendAfterSec?: number;
    }>('/api/auth/register/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  register: (payload: {
    username: string;
    displayName?: string;
    email?: string;
    code?: string;
    password: string;
    inviteCode?: string;
    referralCode?: string;
  }) =>
    requestJson<{
      ok: boolean;
      user: AuthSessionUser;
      grantedCreditCny: number;
      referralBound?: boolean;
    }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  logout: () =>
    requestJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  setPassword: (payload: { currentPassword?: string; newPassword: string }) =>
    requestJson<{ ok: boolean }>('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  changePassword: (payload: { currentPassword?: string; newPassword: string }) =>
    requestJson<{ ok: boolean }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  requestEmailCode: (payload: { email: string; purpose: 'bind' | 'reset' }) =>
    requestJson<{
      ok: boolean;
      expiresInSec?: number;
      resendAfterSec?: number;
      alreadyVerified?: boolean;
    }>('/api/auth/email/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  confirmEmailCode: (payload: {
    email: string;
    code: string;
    purpose: 'bind' | 'reset';
  }) =>
    requestJson<{
      ok: boolean;
      email?: string;
      resetToken?: string;
      expiresInSec?: number;
    }>('/api/auth/email/confirm', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  resetPasswordWithEmail: (payload: {
    email: string;
    resetToken: string;
    newPassword: string;
  }) =>
    requestJson<{ ok: boolean }>('/api/auth/password/reset', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listRedeemCodes: (params?: {
    kind?: RedeemCodeKind;
    enabled?: boolean;
    q?: string;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.kind) qs.set('kind', params.kind);
    if (params?.enabled !== undefined) qs.set('enabled', String(params.enabled));
    if (params?.q) qs.set('q', params.q);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    if (params?.offset !== undefined) qs.set('offset', String(params.offset));
    const query = qs.toString();
    return requestJson<{ items: RedeemCodeView[]; total: number }>(
      `/api/redeem-codes${query ? `?${query}` : ''}`,
    );
  },
  createRedeemCodes: (payload: {
    kind: RedeemCodeKind;
    code?: string;
    count?: number;
    prefix?: string;
    creditCny: number;
    maxUses?: number;
    expiresAt?: number | null;
    enabled?: boolean;
    note?: string;
  }) =>
    requestJson<{ codes: RedeemCodeView[] }>('/api/redeem-codes', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listRedeemCodeUsages: (id: string, limit = 50) =>
    requestJson<{ usages: RedeemCodeUsageView[] }>(
      `/api/redeem-codes/${encodeURIComponent(id)}/usages?limit=${limit}`,
    ),
  updateRedeemCode: (
    id: string,
    payload: {
      enabled?: boolean;
      maxUses?: number;
      expiresAt?: number | null;
      note?: string;
    },
  ) =>
    requestJson<{ code: RedeemCodeView }>(
      `/api/redeem-codes/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),
  deleteRedeemCode: (id: string) =>
    requestJson<{ ok: boolean }>(
      `/api/redeem-codes/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),

  listUsers: () => requestJson<{ users: UserView[] }>('/api/users'),
  createUser: (payload: CreateUserPayload) =>
    requestJson<{ user: UserView }>('/api/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateUser: (id: string, payload: UpdateUserPayload) =>
    requestJson<{ user: UserView }>(`/api/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteUser: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  resetUserPassword: (id: string, newPassword: string) =>
    requestJson<{ ok: boolean }>(
      `/api/users/${encodeURIComponent(id)}/reset-password`,
      {
        method: 'POST',
        body: JSON.stringify({ newPassword }),
      },
    ),
  revokeUserSessions: (id: string) =>
    requestJson<{ ok: boolean }>(
      `/api/users/${encodeURIComponent(id)}/revoke-sessions`,
      {
        method: 'POST',
      },
    ),

  listMerchants: () => requestJson<{ merchants: MerchantView[] }>('/api/merchants'),
  createMerchant: (payload: CreateMerchantPayload) =>
    requestJson<{ merchant: MerchantView }>('/api/merchants', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateMerchant: (id: string, payload: UpdateMerchantPayload) =>
    requestJson<{ merchant: MerchantView }>(
      `/api/merchants/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),

  listLedger: (params?: {
    account_type?: string;
    account_id?: string;
    merchant_id?: string;
    request_id?: string;
    from?: number | string;
    to?: number | string;
    page?: number;
    pageSize?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '') qs.set(k, String(v));
      }
    }
    const query = qs.toString();
    return requestJson<{ entries: LedgerEntry[]; total: number }>(
      `/api/ledger${query ? `?${query}` : ''}`,
    );
  },
  getLegacyHolds: () => requestJson<{
    settlements: Array<{ merchantId: string; status: 'pending' | 'frozen'; entries: number; amountMicroCny: number }>;
    wallets: Array<{ memberId: string; lockedCny: number; withdrawalLockedCny: number }>;
    deposits: Array<{ merchantId: string; depositCny: number }>;
    withdrawals: Array<{ id: string; merchantId: string; status: 'pending_review' | 'approved_processing'; amountMicroCny: number }>;
  }>('/api/ledger/legacy-holds'),
  getLedgerSummary: (days = 7) =>
    requestJson<LedgerSummary>(`/api/ledger/summary?days=${days}`),

  getPresets: () =>
    requestJson<{
      presets: ChannelPreset[];
      pricingPresets?: ModelPricingRule[];
    }>('/api/presets'),
  listQuotaAdjustments: (params?: {
    targetType?: QuotaAdjustmentTargetType;
    targetId?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.targetType) qs.set('targetType', params.targetType);
    if (params?.targetId) qs.set('targetId', params.targetId);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return requestJson<{ adjustments: QuotaAdjustmentRecord[] }>(
      `/api/stats/adjustments${query ? `?${query}` : ''}`,
    );
  },
  getOverview: () => requestJson<OverviewStats>('/api/stats/overview'),
  getTrends: (days = 7) =>
    requestJson<TrendsPayload>(`/api/stats/trends?days=${days}`),
  getDiagnostics: (days = 7, slowMs = 5000) =>
    requestJson<DiagnosticsPayload>(
      `/api/stats/diagnostics?days=${days}&slowMs=${slowMs}`,
    ),
  getMagpieSnapshot: () =>
    requestJson<MagpieSnapshotPayload>('/api/stats/magpie-snapshot'),
  syncMagpieSnapshot: () =>
    requestJson<MagpieSnapshotSyncResult>('/api/stats/magpie-snapshot/sync', {
      method: 'POST',
    }),

  listChannels: () => requestJson<{ channels: ChannelView[] }>('/api/channels'),
  createChannel: (payload: ChannelPayload) =>
    requestJson<{ channel: ChannelView }>('/api/channels', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateChannel: (id: string, payload: Partial<ChannelPayload>) =>
    requestJson<{ channel: ChannelView }>(`/api/channels/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteChannel: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/channels/${id}`, { method: 'DELETE' }),
  duplicateChannel: (id: string) =>
    requestJson<{ channel: ChannelView }>(`/api/channels/${id}/duplicate`, {
      method: 'POST',
    }),
  clearCooldown: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/channels/${id}/clear-cooldown`, {
      method: 'POST',
    }),
  unquarantineChannel: (
    id: string,
    payload?: { runTest?: boolean; model?: string },
  ) =>
    requestJson<UnquarantineResponse>(
      `/api/channels/${encodeURIComponent(id)}/unquarantine`,
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      },
    ),
  detectChannelEngine: (payload: DetectEnginePayload) =>
    requestJson<DetectEngineResponse>('/api/channels/detect-engine', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  refreshChannelUsage: (id: string) =>
    requestJson<{
      ok: boolean;
      quota: ChannelQuotaSnapshot | null;
      runtime: ChannelRuntimeSnapshot;
      error: string;
    }>(`/api/channels/${id}/refresh-usage`, {
      method: 'POST',
    }),
  refreshAllChannelsUsage: () =>
    requestJson<{ ok: boolean; refreshedAt: number }>(
      '/api/channels/refresh-all-usage',
      { method: 'POST' },
    ),
  probeChannelQuota: (payload: Record<string, unknown>) =>
    requestJson<{
      ok: boolean;
      latencyMs: number;
      quota: ChannelQuotaSnapshot | null;
      error: string;
    }>('/api/channels/probe-quota', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  testChannel: (id: string) =>
    requestJson<{
      ok: boolean;
      statusCode: number;
      latencyMs: number;
      protocol: string;
      preview: string;
      error: string;
    }>(`/api/channels/${id}/test`, { method: 'POST' }),
  probeModels: (payload: Record<string, unknown>) =>
    requestJson<{
      ok: boolean;
      statusCode: number;
      latencyMs: number;
      url: string;
      models: string[];
      engineType?: SelfHostedEngineType;
      modelDetails?: DetectEngineResponse['modelDetails'];
      error?: string;
    }>('/api/channels/probe-models', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getChannelAccess: (channelId: string) =>
    requestJson<{
      teamGrants: ChannelTeamGrantView[];
      invites: ChannelInviteView[];
    }>(`/api/channels/${encodeURIComponent(channelId)}/access`),
  addChannelTeamGrant: (
    channelId: string,
    payload: { targetIdentifier: string; note?: string },
  ) =>
    requestJson<{ grant: ChannelTeamGrantView }>(
      `/api/channels/${encodeURIComponent(channelId)}/team-grants`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  deleteChannelTeamGrant: (channelId: string, grantId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/channels/${encodeURIComponent(channelId)}/team-grants/${encodeURIComponent(grantId)}`,
      { method: 'DELETE' },
    ),
  createChannelInvites: (
    channelId: string,
    payload: {
      count?: number;
      maxUses?: number;
      expiresInDays?: number | null;
      note?: string;
    },
  ) =>
    requestJson<{ invites: ChannelInviteView[] }>(
      `/api/channels/${encodeURIComponent(channelId)}/invites`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  updateChannelInvite: (
    channelId: string,
    inviteId: string,
    payload: { enabled: boolean },
  ) =>
    requestJson<{ invite?: ChannelInviteView; ok?: boolean }>(
      `/api/channels/${encodeURIComponent(channelId)}/invites/${encodeURIComponent(inviteId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),
  deleteChannelInvite: (channelId: string, inviteId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/channels/${encodeURIComponent(channelId)}/invites/${encodeURIComponent(inviteId)}`,
      { method: 'DELETE' },
    ),

  listMembers: () => requestJson<{ members: MemberView[] }>('/api/members'),
  createMember: (payload: CreateMemberPayload) =>
    requestJson<{ member: MemberView }>('/api/members', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateMember: (id: string, payload: UpdateMemberPayload) =>
    requestJson<{ member: MemberView }>(`/api/members/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteMember: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/members/${id}`, { method: 'DELETE' }),
  adjustMemberUsage: (id: string, payload: AdjustUsagePayload) =>
    requestJson<{
      member: MemberView;
      adjustment?: QuotaAdjustmentRecord | null;
    }>(`/api/members/${id}/adjust-usage`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listMemberAdjustments: (id: string, limit?: number) =>
    requestJson<{ adjustments: QuotaAdjustmentRecord[] }>(
      `/api/members/${id}/adjustments${limit !== undefined ? `?limit=${limit}` : ''}`,
    ),
  getMemberCache: (id: string, days: 7 | 30 = 7) =>
    requestJson<CacheStatsPayload>(
      `/api/members/${encodeURIComponent(id)}/cache?days=${days}`,
    ),

  listKeys: () => requestJson<{ keys: ApiKeyView[] }>('/api/keys'),
  getKeyCache: (id: string, days: 7 | 30 = 7) =>
    requestJson<CacheStatsPayload>(
      `/api/keys/${encodeURIComponent(id)}/cache?days=${days}`,
    ),
  createKey: (payload: {
    name: string;
    memberId?: string | null;
    dailyTokenSoftLimit?: number | null;
    dailyCostSoftLimitCny?: number | null;
    totalCostLimitCny?: number | null;
    enforceDailyTokenLimit?: boolean;
    enforceDailyCostLimit?: boolean;
    enforceTotalCostLimit?: boolean;
    priceMultiplier?: number;
    expiresAt?: number | null;
    maxConcurrency?: number | null;
    rpmLimit?: number | null;
    tpmLimit?: number | null;
    allowedModels?: string[];
    allowedGroups?: string[];
    allowedSourceTypes?: ChannelSourceType[];
    scopes?: string[];
    allowedIps?: string[];
    modelAliases?: Record<string, string>;
    exposeUpstreamQuota?: boolean;
  }) =>
    requestJson<{ key: ApiKeyView; plaintextKey: string }>('/api/keys', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateKey: (
    id: string,
    payload: {
      name?: string;
      enabled?: boolean;
      memberId?: string | null;
      dailyTokenSoftLimit?: number | null;
      dailyCostSoftLimitCny?: number | null;
      totalCostLimitCny?: number | null;
      enforceDailyTokenLimit?: boolean;
      enforceDailyCostLimit?: boolean;
      enforceTotalCostLimit?: boolean;
      priceMultiplier?: number;
      expiresAt?: number | null;
      maxConcurrency?: number | null;
      rpmLimit?: number | null;
      tpmLimit?: number | null;
      allowedModels?: string[];
      allowedGroups?: string[];
      allowedSourceTypes?: ChannelSourceType[];
      scopes?: string[];
      allowedIps?: string[];
      modelAliases?: Record<string, string>;
      exposeUpstreamQuota?: boolean;
    },
  ) =>
    requestJson<{ key: ApiKeyView }>(`/api/keys/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  adjustApiKeyUsage: (id: string, payload: AdjustUsagePayload) =>
    requestJson<{
      key: ApiKeyView;
      adjustment?: QuotaAdjustmentRecord | null;
    }>(`/api/keys/${id}/adjust-usage`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listApiKeyAdjustments: (id: string, limit?: number) =>
    requestJson<{ adjustments: QuotaAdjustmentRecord[] }>(
      `/api/keys/${id}/adjustments${limit !== undefined ? `?limit=${limit}` : ''}`,
    ),
  deleteKey: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/keys/${id}`, { method: 'DELETE' }),
  rotateKey: (id: string) =>
    requestJson<RotateApiKeyResponse>(
      `/api/keys/${encodeURIComponent(id)}/rotate`,
      {
        method: 'POST',
        body: '{}',
      },
    ),

  listAdminKeys: () =>
    requestJson<{ keys: AdminKeyView[] }>('/api/admin-keys'),
  createAdminKey: (payload: {
    name: string;
    scopes?: AdminScope[];
    expiresAt?: number | null;
  }) =>
    requestJson<{ key: AdminKeyView; plaintextKey: string }>(
      '/api/admin-keys',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  revokeAdminKey: (id: string) =>
    requestJson<{ key?: AdminKeyView }>(
      `/api/admin-keys/${encodeURIComponent(id)}/revoke`,
      {
        method: 'POST',
        body: '{}',
      },
    ),
  rotateAdminKey: (id: string) =>
    requestJson<{ key?: AdminKeyView; plaintextKey: string }>(
      `/api/admin-keys/${encodeURIComponent(id)}/rotate`,
      {
        method: 'POST',
        body: '{}',
      },
    ),

  listLogs: (params?: LogQueryFilters) => listOperatorLogs(params),
  getLogs: (params?: LogQueryFilters) => listOperatorLogs(params),
  getLogsExportUrl: (params?: LogQueryFilters) => {
    const qs = new URLSearchParams();
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '') qs.set(k, String(v));
      }
    }
    const query = qs.toString();
    return `/api/logs/export.csv${query ? `?${query}` : ''}`;
  },
  pruneLogs: (days?: number) =>
    requestJson<{ ok: boolean; deleted: number }>(
      `/api/logs/prune${days !== undefined ? `?days=${days}` : ''}`,
      { method: 'DELETE' },
    ),

  getSettings: () =>
    requestJson<{
      settings: SystemSettings;
      webhookDelivery?: WebhookDeliveryRecord | null;
      webhookDeliveryHistory?: WebhookDeliveryRecord[];
    }>('/api/settings'),
  updateSettings: (payload: Partial<SystemSettings>) =>
    requestJson<{
      settings: SystemSettings;
      webhookDelivery?: WebhookDeliveryRecord | null;
      webhookDeliveryHistory?: WebhookDeliveryRecord[];
    }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteAnnouncementHistoryItem: (id: string) =>
    requestJson<{ settings: SystemSettings }>(
      `/api/settings/announcement-history/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  testPrivacyRedaction: (payload: {
    text: string;
    config?: Partial<PrivacyRedactionSettings>;
  }) =>
    requestJson<PrivacyRedactionTestResponse>(
      '/api/settings/privacy-redaction/test',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  exportConfig: (includeSecrets = false) =>
    requestJson<ConfigExportBundle>(
      `/api/settings/export?includeSecrets=${includeSecrets ? 'true' : 'false'}`,
    ),
  importConfig: (payload: {
    mode: 'merge' | 'replace';
    dryRun?: boolean;
    bundle: unknown;
  }) =>
    requestJson<ConfigImportResult>('/api/settings/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  testWebhook: (payload: Partial<WebhookSettings>) =>
    requestJson<{
      ok: boolean;
      statusCode: number;
      latencyMs: number;
      error: string;
      webhookDelivery?: WebhookDeliveryRecord | null;
      webhookDeliveryHistory?: WebhookDeliveryRecord[];
    }>('/api/settings/webhook-test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  sendDailyReport: (dryRun = false) =>
    requestJson<{
      ok: boolean;
      dryRun?: boolean;
      statusCode?: number;
      latencyMs?: number;
      error?: string;
      summary: DailyReportSummary;
      webhookDelivery?: WebhookDeliveryRecord | null;
      webhookDeliveryHistory?: WebhookDeliveryRecord[];
    }>('/api/settings/daily-report/send', {
      method: 'POST',
      body: JSON.stringify({ dryRun }),
    }),
  getPlaygroundModels: () =>
    requestJson<{ models: string[] }>('/api/playground/models'),
  runPlayground: (payload: {
    model: string;
    protocol: ChannelProtocol;
    prompt: string;
    sessionId?: string;
  }) =>
    requestJson<PlaygroundRunResult>('/api/playground/run', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listVerificationProbes: (params?: {
    channelId?: string;
    verdict?: ProbeVerdict;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '') qs.set(k, String(v));
      }
    }
    const query = qs.toString();
    return requestJson<VerificationProbesResponse>(
      `/api/verification/probes${query ? `?${query}` : ''}`,
    );
  },
  getDetectorCatalog: () =>
    requestJson<DetectorCatalogInfo>('/api/verification/detector/catalog'),
  getDetectorChallenges: (count = 2) =>
    requestJson<{ challenges: DetectorChallenge[] }>(
      `/api/verification/detector/challenges?count=${count}`,
    ),
  runModelDetector: (payload: RunDetectorPayload) =>
    requestJson<{ ok: boolean; report: DetectorRunReport }>(
      '/api/verification/detector/run',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  analyzeManualDetector: (payload: {
    targetModel: string;
    referenceModelId?: string | null;
    outputs: Array<{ text: string; expectedCount: number }>;
  }) =>
    requestJson<{ ok: boolean; report: DetectorRunReport }>(
      '/api/verification/detector/analyze',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  probeChannelNow: (
    channelId: string,
    payload?: { suite?: 'P1' | 'P3' | 'P5' | 'P6'; stream?: boolean },
  ) =>
    requestJson<{
      ok: boolean;
      skipped?: boolean;
      skipReason?: string;
      probe?: VerificationProbeView;
      newVerificationStatus?: ChannelVerificationStatus;
      confirmedFailed?: boolean;
    }>(`/api/channels/${channelId}/probe-now`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),
  getMarketReputation: () =>
    requestJson<{ items: MarketReputationItem[]; generatedAt: number }>(
      '/api/market/reputation',
    ),
  listComplaints: (params?: {
    status?: ComplaintStatus;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && String(v) !== '') qs.set(k, String(v));
      }
    }
    const query = qs.toString();
    return requestJson<{ items: ComplaintView[]; total: number }>(
      `/api/complaints${query ? `?${query}` : ''}`,
    );
  },
  resolveComplaint: (
    id: string,
    payload: {
      decision: 'rejected' | 'upheld_refund_1x' | 'upheld_fraud_4x';
      resolutionNote?: string;
    },
  ) =>
    requestJson<{
      ok: boolean;
      complaint: ComplaintView;
      refundCny: number;
      compensationCny: number;
      merchantDepositAutoPaused: boolean;
    }>(`/api/complaints/${id}/resolve`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  lockMerchantDeposit: (
    merchantId: string,
    payload: { amountCny: number; note?: string },
  ) =>
    requestJson<{
      ok: boolean;
      merchantId: string;
      depositBalanceCny: number;
      walletLockedCny: number;
    }>(`/api/merchants/${merchantId}/deposit/lock`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  unlockMerchantDeposit: (
    merchantId: string,
    payload: { amountCny: number; note?: string },
  ) =>
    requestJson<{
      ok: boolean;
      merchantId: string;
      depositBalanceCny: number;
      walletLockedCny: number;
    }>(`/api/merchants/${merchantId}/deposit/unlock`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getMerchantSettlementSummary: (merchantId: string) =>
    requestJson<{ summary: MerchantSettlementSummary }>(
      `/api/merchants/${merchantId}/settlement-summary`,
    ),
  settleDueHolds: () =>
    requestJson<{
      ok: boolean;
      settledHolds: number;
      settledMerchants: number;
      totalSettledCny: number;
    }>('/api/merchants/settle-due', { method: 'POST' }),

  listMerchantApplications: (
    status: 'pending' | 'approved' | 'rejected' | 'all' = 'all',
  ) =>
    requestJson<{
      items: AdminMerchantApplicationView[];
      pendingCount: number;
    }>(`/api/merchant-applications?status=${encodeURIComponent(status)}`),
  approveMerchantApplication: (
    id: string,
    payload?: {
      commissionRate?: number | null;
      requiredDepositCny?: number;
      reviewNote?: string;
    },
  ) =>
    requestJson<{
      ok?: boolean;
      application: AdminMerchantApplicationView;
      merchant: MerchantView;
    }>(`/api/merchant-applications/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),
  rejectMerchantApplication: (
    id: string,
    payload?: { reviewNote?: string },
  ) =>
    requestJson<{
      ok?: boolean;
      application: AdminMerchantApplicationView;
    }>(`/api/merchant-applications/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),
  getMerchantsLeaderboard: (days: 7 | 30 = 7) =>
    requestJson<{ items: MerchantLeaderboardItemView[]; days?: number }>(
      `/api/merchants/leaderboard?days=${days}`,
    ),
  getHourlyStats: (hours = 24) =>
    requestJson<HourlyStatsPayload>(`/api/stats/hourly?hours=${hours}`),
  listSecurityAuditLogs: (params?: SecurityAuditQueryParams) => {
    const qs = new URLSearchParams();
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '') qs.set(k, String(v));
      }
    }
    const query = qs.toString();
    return requestJson<SecurityAuditListResponse>(
      `/api/security-audit${query ? `?${query}` : ''}`,
    );
  },
  buildSecurityAuditExportUrl: (
    format: 'csv' | 'json',
    params?: SecurityAuditQueryParams,
  ) => {
    const qs = new URLSearchParams();
    qs.set('format', format);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '' && k !== 'limit' && k !== 'offset') {
          qs.set(k, String(v));
        }
      }
    }
    return `/api/security-audit/export?${qs.toString()}`;
  },
};
