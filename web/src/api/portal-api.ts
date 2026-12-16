import { ApiError, buildMerchantUrl, requestJson } from './http';
import type {
  ApiKeyView,
  AuthSessionUser,
  ChannelInviteView,
  ChannelQuotaSnapshot,
  ChannelSourceType,
  ChannelTeamGrantView,
  CacheStatsPayload,
  ComplaintReasonCode,
  ComplaintView,
  DesensitizedUserLogView,
  DetectEnginePayload,
  DetectEngineResponse,
  FeatureFlagsSettings,
  MeResponse,
  MeWalletSummary,
  MerchantApplicationView,
  MerchantChannelPayload,
  MerchantChannelView,
  MerchantComplaintView,
  MerchantOnboardingMode,
  MerchantOverviewResponse,
  ResaleCatalogItemView,
  SelfHostedEngineType,
  UnlockedChannelAccessView,
  UnquarantineResponse,
  UserLedgerItemView,
  VerificationProbeView,
} from './types';
import type {
  MeAnnouncementsResponse,
  UpdateUserAlertsPayload,
  UserAlertSettingsView,
} from './v015-types';
import type {
  MeSessionsResponse,
  PlaygroundImageRequest,
  PlaygroundImageResponse,
  PlaygroundRerankRequest,
  PlaygroundRerankResponse,
} from './v016-types';
import type {
  MeUsageStatsResponse,
  PlaygroundSpeechRequest,
  PlaygroundSpeechResult,
  PlaygroundTranscribeRequest,
  PlaygroundTranscribeResult,
  RotateApiKeyResponse,
} from './v017-types';
import type {
  CreateSelfKeyPayloadV014,
  LedgerExportFilters,
  LogExportFormat,
  LogQueryFilters,
  ModelsCatalogResponse,
  PlaygroundChatRequest,
  PlaygroundChatResult,
  PlaygroundChatUsage,
  PlaygroundStreamCallbacks,
  UpdateSelfKeyPayloadV014,
} from './v014-types';

function extractNormalizedUsage(raw: unknown): PlaygroundChatUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const inputTokens = Math.max(0, Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0);
  const outputTokens = Math.max(
    0,
    Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0,
  );
  const details =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : null;
  const cacheReadTokens = Math.max(
    0,
    Number(details?.cached_tokens ?? u.cache_read_input_tokens ?? 0) || 0,
  );
  const totalTokens = Math.max(
    inputTokens + outputTokens,
    Number(u.total_tokens ?? 0) || 0,
  );
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) return null;
  return { inputTokens, outputTokens, cacheReadTokens, totalTokens };
}

function estimateFallbackTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii / 1.6));
}

function listMyLogsRequest(params?: LogQueryFilters) {
  const qs = new URLSearchParams();
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    }
  }
  const query = qs.toString();
  return requestJson<{ items: DesensitizedUserLogView[]; total: number }>(
    `/api/me/logs${query ? `?${query}` : ''}`,
  );
}

export const portalApi = {
  getMe: () => requestJson<MeResponse>('/api/me'),
  getMeAnnouncements: () =>
    requestJson<MeAnnouncementsResponse>('/api/me/announcements'),
  getMyModelsCatalog: () =>
    requestJson<ModelsCatalogResponse>('/api/me/models-catalog'),
  streamMyPlaygroundChat: async (
    payload: PlaygroundChatRequest,
    signal?: AbortSignal,
    callbacks?: PlaygroundStreamCallbacks,
  ): Promise<PlaygroundChatResult> => {
    const startedAt =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const nowTime = () =>
      typeof performance !== 'undefined' ? performance.now() : Date.now();

    const res = await fetch('/api/me/playground/chat', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });

    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      const nestedErr =
        data?.error && typeof data.error === 'object'
          ? (data.error as Record<string, unknown>).message
          : undefined;
      const msg =
        (typeof nestedErr === 'string' && nestedErr) ||
        (typeof data?.message === 'string' && data.message) ||
        `请求失败 (${res.status})`;
      throw new ApiError(msg, res.status);
    }

    const requestId = res.headers.get('x-flash-studio-request-id');
    const rawSource = res.headers.get('x-flash-studio-source');
    const sourceType =
      rawSource === 'official_payg' ||
      rawSource === 'self_hosted' ||
      rawSource === 'subscription_relay'
        ? rawSource
        : null;

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json') || !res.body) {
      const json = (await res.json()) as Record<string, unknown>;
      const durationMs = Math.max(1, Math.round(nowTime() - startedAt));
      const choices = Array.isArray(json.choices) ? json.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      const msg = (first?.message as Record<string, unknown> | undefined) ?? {};
      const content = typeof msg.content === 'string' ? msg.content : '';
      const reasoningContent =
        typeof msg.reasoning_content === 'string'
          ? msg.reasoning_content
          : typeof msg.reasoning === 'string'
            ? msg.reasoning
            : '';
      if (content || reasoningContent) {
        callbacks?.onDelta?.({ content, reasoningContent });
      }
      const usage = extractNormalizedUsage(json.usage);
      const outTok =
        usage?.outputTokens ??
        estimateFallbackTokens(`${reasoningContent}${content}`);
      const tokensPerSec =
        outTok > 0 && durationMs > 0
          ? Math.round((outTok / (durationMs / 1000)) * 10) / 10
          : null;
      return {
        requestId,
        sourceType,
        content,
        reasoningContent,
        ttftMs: durationMs,
        durationMs,
        tokensPerSec,
        usage,
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let reasoningContent = '';
    let ttftMs: number | null = null;
    let usage: PlaygroundChatUsage | null = null;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(dataStr) as Record<string, unknown>;
      } catch {
        return;
      }
      if (parsed.error && typeof parsed.error === 'object') {
        const errMsg = String(
          (parsed.error as Record<string, unknown>).message || '流式生成中断',
        );
        throw new ApiError(errMsg, 502);
      }
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      const delta = (first?.delta as Record<string, unknown> | undefined) ?? {};
      const deltaContent =
        typeof delta.content === 'string' ? delta.content : '';
      const deltaReasoning =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
      if (deltaContent || deltaReasoning) {
        if (ttftMs === null) {
          ttftMs = Math.max(1, Math.round(nowTime() - startedAt));
        }
        content += deltaContent;
        reasoningContent += deltaReasoning;
        callbacks?.onDelta?.({
          content: deltaContent || undefined,
          reasoningContent: deltaReasoning || undefined,
        });
      }
      const chunkUsage = extractNormalizedUsage(parsed.usage);
      if (chunkUsage) {
        usage = chunkUsage;
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          processLine(line);
          newlineIdx = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const leftover of buffer.split('\n')) {
          processLine(leftover);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    }

    const durationMs = Math.max(1, Math.round(nowTime() - startedAt));
    const finalUsage = usage as PlaygroundChatUsage | null;
    const outTok =
      finalUsage?.outputTokens ??
      estimateFallbackTokens(`${reasoningContent}${content}`);
    const tokensPerSec =
      outTok > 0 && durationMs > 0
        ? Math.round((outTok / (durationMs / 1000)) * 10) / 10
        : null;

    return {
      requestId,
      sourceType,
      content,
      reasoningContent,
      ttftMs,
      durationMs,
      tokensPerSec,
      usage: finalUsage,
    };
  },
  updateMePreferences: (payload: {
    displayName?: string;
    allowedSourceTypes?: ChannelSourceType[];
  }) =>
    requestJson<{ user: AuthSessionUser; exposedModels: string[] }>(
      '/api/me/preferences',
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),
  listMyKeys: () => requestJson<{ keys: ApiKeyView[] }>('/api/me/keys'),
  createMyKey: (payload: CreateSelfKeyPayloadV014) =>
    requestJson<{ key: ApiKeyView; plaintextKey: string }>('/api/me/keys', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateMyKey: (id: string, payload: UpdateSelfKeyPayloadV014) =>
    requestJson<{ key: ApiKeyView }>(`/api/me/keys/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteMyKey: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/me/keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  rotateMyKey: (id: string) =>
    requestJson<RotateApiKeyResponse>(
      `/api/me/keys/${encodeURIComponent(id)}/rotate`,
      {
        method: 'POST',
        body: '{}',
      },
    ),
  getMyUsageStats: (days: 7 | 30 = 7) =>
    requestJson<MeUsageStatsResponse>(`/api/me/stats?days=${days}`),
  getMyCache: (days: 7 | 30 = 7) =>
    requestJson<CacheStatsPayload>(`/api/me/cache?days=${days}`),
  getMyKeyCache: (id: string, days: 7 | 30 = 7) =>
    requestJson<CacheStatsPayload>(
      `/api/me/keys/${encodeURIComponent(id)}/cache?days=${days}`,
    ),
  listMyLogs: (params?: LogQueryFilters) => listMyLogsRequest(params),
  getMyLogs: (params?: LogQueryFilters) => listMyLogsRequest(params),
  buildMyLogsExportUrl: (format: LogExportFormat, filters?: LogQueryFilters) => {
    const qs = new URLSearchParams();
    qs.set('format', format);
    if (filters) {
      for (const [k, v] of Object.entries(filters)) {
        if (v !== undefined && v !== '' && k !== 'offset') {
          qs.set(k, String(v));
        }
      }
    }
    return `/api/me/logs/export?${qs.toString()}`;
  },
  buildMyLedgerExportUrl: (
    format: LogExportFormat,
    filters?: LedgerExportFilters,
  ) => {
    const qs = new URLSearchParams();
    qs.set('format', format);
    if (filters?.kind && filters.kind !== 'all') qs.set('kind', filters.kind);
    if (filters?.sinceMs !== undefined) qs.set('sinceMs', String(filters.sinceMs));
    if (filters?.untilMs !== undefined) qs.set('untilMs', String(filters.untilMs));
    if (filters?.limit !== undefined) qs.set('limit', String(filters.limit));
    return `/api/me/ledger/export?${qs.toString()}`;
  },
  listMyLedger: (params?: {
    kind?: string;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.kind) qs.set('kind', params.kind);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    if (params?.offset !== undefined) qs.set('offset', String(params.offset));
    const query = qs.toString();
    return requestJson<{
      items: UserLedgerItemView[];
      total: number;
      limit: number;
      offset: number;
    }>(`/api/me/ledger${query ? `?${query}` : ''}`);
  },
  redeemCredits: (code: string) =>
    requestJson<{
      ok: boolean;
      code: string;
      creditCny: number;
      wallet: MeWalletSummary;
    }>('/api/me/redeem', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  getMyAlerts: () =>
    requestJson<{ alerts: UserAlertSettingsView }>('/api/me/alerts'),
  updateMyAlerts: (payload: UpdateUserAlertsPayload) =>
    requestJson<{ alerts: UserAlertSettingsView }>('/api/me/alerts', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  testMyAlerts: () =>
    requestJson<{ ok: boolean; statusCode: number; error: string }>(
      '/api/me/alerts/test',
      {
        method: 'POST',
        body: '{}',
      },
    ),
  submitComplaint: (payload: {
    requestId: string;
    reasonCode: ComplaintReasonCode;
    userEvidence?: string;
  }) =>
    requestJson<{ complaint: ComplaintView }>('/api/complaints', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listMyComplaints: () =>
    requestJson<{ items: ComplaintView[] }>('/api/me/complaints'),

  getMyMerchantApplication: () =>
    requestJson<{
      application: MerchantApplicationView | null;
      merchantOnboarding: MerchantOnboardingMode;
      featureFlags?: FeatureFlagsSettings;
    }>('/api/me/merchant-application'),
  submitMerchantApplication: (payload: {
    proposedName: string;
    intro?: string;
    plannedSourceTypes?: ChannelSourceType[];
    riskAcknowledged?: boolean;
  }) =>
    requestJson<{
      application: MerchantApplicationView;
      merchant: {
        id: string;
        name: string;
        status: 'active' | 'suspended';
      } | null;
      autoApproved: boolean;
    }>('/api/me/merchant-application', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listMyChannelAccess: () =>
    requestJson<{ channels: UnlockedChannelAccessView[] }>(
      '/api/me/channel-access',
    ),
  redeemChannelInvite: (code: string) =>
    requestJson<{ ok: true; grant: UnlockedChannelAccessView }>(
      '/api/me/channel-invites/redeem',
      {
        method: 'POST',
        body: JSON.stringify({ code }),
      },
    ),

  getMerchantOverview: (days: 7 | 30 = 7, merchantId?: string) =>
    requestJson<MerchantOverviewResponse>(
      buildMerchantUrl('/api/merchant/overview', merchantId, { days }),
    ),
  lockMyMerchantDeposit: (
    payload: { amountCny: number; note?: string },
    merchantId?: string,
  ) =>
    requestJson<{
      ok: boolean;
      merchantId: string;
      depositBalanceCny: number;
      walletLockedCny: number;
    }>(buildMerchantUrl('/api/merchant/deposit/lock', merchantId), {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  unlockMyMerchantDeposit: (
    payload: { amountCny: number; note?: string },
    merchantId?: string,
  ) =>
    requestJson<{
      ok: boolean;
      merchantId: string;
      depositBalanceCny: number;
      walletLockedCny: number;
    }>(buildMerchantUrl('/api/merchant/deposit/unlock', merchantId), {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listMyMerchantChannels: (merchantId?: string) =>
    requestJson<{ channels: MerchantChannelView[] }>(
      buildMerchantUrl('/api/merchant/channels', merchantId),
    ),
  createMyMerchantChannel: (
    payload: MerchantChannelPayload,
    merchantId?: string,
  ) =>
    requestJson<{ channel: MerchantChannelView }>(
      buildMerchantUrl('/api/merchant/channels', merchantId),
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  updateMyMerchantChannel: (
    id: string,
    payload: Partial<MerchantChannelPayload>,
    merchantId?: string,
  ) =>
    requestJson<{ channel: MerchantChannelView }>(
      buildMerchantUrl(
        `/api/merchant/channels/${encodeURIComponent(id)}`,
        merchantId,
      ),
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),
  deleteMyMerchantChannel: (id: string, merchantId?: string) =>
    requestJson<{ ok: boolean }>(
      buildMerchantUrl(
        `/api/merchant/channels/${encodeURIComponent(id)}`,
        merchantId,
      ),
      { method: 'DELETE' },
    ),
  detectMyMerchantEngine: (payload: DetectEnginePayload, merchantId?: string) =>
    requestJson<DetectEngineResponse>(
      buildMerchantUrl('/api/merchant/channels/detect-engine', merchantId),
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  probeMyMerchantModels: (
    payload: Record<string, unknown>,
    merchantId?: string,
  ) =>
    requestJson<{
      ok: boolean;
      statusCode: number;
      latencyMs: number;
      url: string;
      models: string[];
      engineType?: SelfHostedEngineType;
      modelDetails?: DetectEngineResponse['modelDetails'];
      error?: string;
    }>(buildMerchantUrl('/api/merchant/channels/probe-models', merchantId), {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  probeMyMerchantQuota: (
    payload: Record<string, unknown>,
    merchantId?: string,
  ) =>
    requestJson<{
      ok: boolean;
      latencyMs: number;
      quota: ChannelQuotaSnapshot | null;
      error: string;
    }>(buildMerchantUrl('/api/merchant/channels/probe-quota', merchantId), {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  testMyMerchantChannel: (id: string, merchantId?: string) =>
    requestJson<{
      ok: boolean;
      statusCode: number;
      latencyMs: number;
      protocol: string;
      preview: string;
      error: string;
    }>(
      buildMerchantUrl(
        `/api/merchant/channels/${encodeURIComponent(id)}/test`,
        merchantId,
      ),
      { method: 'POST' },
    ),
  unquarantineMyMerchantChannel: (
    id: string,
    merchantId?: string,
    payload?: { runTest?: boolean; model?: string },
  ) =>
    requestJson<UnquarantineResponse>(
      buildMerchantUrl(
        `/api/merchant/channels/${encodeURIComponent(id)}/unquarantine`,
        merchantId,
      ),
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      },
    ),
  getMyMerchantChannelAccess: (channelId: string, merchantId?: string) =>
    requestJson<{
      teamGrants: ChannelTeamGrantView[];
      invites: ChannelInviteView[];
    }>(
      buildMerchantUrl(
        `/api/merchant/channels/${encodeURIComponent(channelId)}/access`,
        merchantId,
      ),
    ),
  addMyMerchantTeamGrant: (
    channelId: string,
    payload: { targetIdentifier: string; note?: string },
    merchantId?: string,
  ) =>
    requestJson<{ grant: ChannelTeamGrantView }>(
      buildMerchantUrl(
        `/api/merchant/channels/${encodeURIComponent(channelId)}/team-grants`,
        merchantId,
      ),
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  deleteMyMerchantTeamGrant: (
    channelId: string,
    grantId: string,
    merchantId?: string,
  ) =>
    requestJson<{ ok: boolean }>(
      buildMerchantUrl(
        `/api/merchant/channels/${encodeURIComponent(channelId)}/team-grants/${encodeURIComponent(grantId)}`,
        merchantId,
      ),
      { method: 'DELETE' },
    ),
  createMyMerchantChannelInvites: (
    channelId: string,
    payload: {
      count?: number;
      maxUses?: number;
      expiresInDays?: number | null;
      note?: string;
    },
    merchantId?: string,
  ) =>
    requestJson<{ invites: ChannelInviteView[] }>(
      buildMerchantUrl(
        `/api/merchant/channels/${encodeURIComponent(channelId)}/invites`,
        merchantId,
      ),
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  updateMyMerchantChannelInvite: (
    channelId: string,
    inviteId: string,
    payload: { enabled: boolean },
    merchantId?: string,
  ) =>
    requestJson<{ invite?: ChannelInviteView; ok?: boolean }>(
      buildMerchantUrl(
        `/api/merchant/channels/${encodeURIComponent(channelId)}/invites/${encodeURIComponent(inviteId)}`,
        merchantId,
      ),
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),
  deleteMyMerchantChannelInvite: (
    channelId: string,
    inviteId: string,
    merchantId?: string,
  ) =>
    requestJson<{ ok: boolean }>(
      buildMerchantUrl(
        `/api/merchant/channels/${encodeURIComponent(channelId)}/invites/${encodeURIComponent(inviteId)}`,
        merchantId,
      ),
      { method: 'DELETE' },
    ),
  listResaleCatalog: (merchantId?: string) =>
    requestJson<{ items: ResaleCatalogItemView[] }>(
      buildMerchantUrl('/api/merchant/resale-catalog', merchantId),
    ),
  listMyMerchantProbes: (merchantId?: string) =>
    requestJson<{ items: VerificationProbeView[] }>(
      buildMerchantUrl('/api/merchant/probes', merchantId),
    ),
  listMyMerchantComplaints: (merchantId?: string) =>
    requestJson<{ items: MerchantComplaintView[] }>(
      buildMerchantUrl('/api/merchant/complaints', merchantId),
    ),
  playgroundGenerateImages: (
    payload: PlaygroundImageRequest,
    signal?: AbortSignal,
  ) =>
    requestJson<PlaygroundImageResponse>('/api/me/playground/images', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),
  playgroundRerank: (
    payload: PlaygroundRerankRequest,
    signal?: AbortSignal,
  ) =>
    requestJson<PlaygroundRerankResponse>('/api/me/playground/rerank', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),
  playgroundSynthesizeSpeech: async (
    payload: PlaygroundSpeechRequest,
    signal?: AbortSignal,
  ): Promise<PlaygroundSpeechResult> => {
    const nowTime = () =>
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const startedAt = nowTime();
    const res = await fetch('/api/me/playground/audio/speech', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      const nestedErr =
        data?.error && typeof data.error === 'object'
          ? (data.error as Record<string, unknown>).message
          : undefined;
      const msg =
        (typeof nestedErr === 'string' && nestedErr) ||
        (typeof data?.message === 'string' && data.message) ||
        `语音合成失败 (${res.status})`;
      throw new ApiError(msg, res.status);
    }
    const blob = await res.blob();
    const durationMs = Math.max(1, Math.round(nowTime() - startedAt));
    const mimeType = res.headers.get('content-type') || blob.type || 'audio/mpeg';
    return {
      blob,
      mimeType,
      byteLength: blob.size,
      durationMs,
      requestId: res.headers.get('x-flash-studio-request-id'),
    };
  },
  playgroundTranscribeAudio: async (
    payload: PlaygroundTranscribeRequest,
    signal?: AbortSignal,
  ): Promise<PlaygroundTranscribeResult> => {
    const nowTime = () =>
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const startedAt = nowTime();
    const rawFormat = payload.responseFormat ?? 'json';
    const fd = new FormData();
    fd.append('keyId', payload.keyId);
    fd.append('model', payload.model);
    fd.append('file', payload.file, payload.fileName || 'audio.wav');
    if (payload.language?.trim()) fd.append('language', payload.language.trim());
    if (payload.prompt?.trim()) fd.append('prompt', payload.prompt.trim());
    fd.append('responseFormat', rawFormat);

    const res = await fetch('/api/me/playground/audio/transcriptions', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'X-Requested-With': 'FlashStudio',
        'X-Flash-Studio-Key-Id': payload.keyId,
      },
      body: fd,
      signal,
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      const nestedErr =
        data?.error && typeof data.error === 'object'
          ? (data.error as Record<string, unknown>).message
          : undefined;
      const msg =
        (typeof nestedErr === 'string' && nestedErr) ||
        (typeof data?.message === 'string' && data.message) ||
        `语音转写失败 (${res.status})`;
      throw new ApiError(msg, res.status);
    }
    const durationMs = Math.max(1, Math.round(nowTime() - startedAt));
    const requestId = res.headers.get('x-flash-studio-request-id');
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      const json = (await res.json()) as Record<string, unknown>;
      return {
        text: typeof json.text === 'string' ? json.text : '',
        language: typeof json.language === 'string' ? json.language : undefined,
        durationSec:
          typeof json.duration === 'number' && Number.isFinite(json.duration)
            ? json.duration
            : undefined,
        rawFormat,
        durationMs,
        requestId,
      };
    }
    const text = await res.text();
    return {
      text,
      rawFormat,
      durationMs,
      requestId,
    };
  },
  listMySessions: () => requestJson<MeSessionsResponse>('/api/me/sessions'),
  revokeMySession: (id: string) =>
    requestJson<{ ok: boolean; revokedCurrent?: boolean }>(
      `/api/me/sessions/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  revokeMyOtherSessions: () =>
    requestJson<{ ok: boolean; revokedCount: number }>(
      '/api/me/sessions/revoke-others',
      { method: 'POST', body: '{}' },
    ),
};
