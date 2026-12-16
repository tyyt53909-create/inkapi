import { ApiError, requestJson } from './http';

export type MediaOperation = 'image_generate' | 'image_edit' | 'video_generate';
export type MediaAdapterId =
  | 'relay-images-sync'
  | 'sub2api-images-async'
  | 'newapi-video';
export type MediaUpstreamSubmitMode = 'sync' | 'native_async';
export type MediaResponseFormatPolicy = 'url' | 'b64_json' | 'omit';
export type MediaBillingStatus = 'held' | 'settled' | 'released' | 'reconciling';
export type MediaTaskClientStatus =
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface MediaSpecRateEntry {
  size?: string;
  quality?: string;
  resolution?: string;
  withAudio?: boolean;
  unitAmount: number;
  baseRequestAmount?: number;
  audioAddonAmount?: number;
  editAddonAmount?: number;
}

export interface MediaPricingRule {
  pricingVersion: number;
  priceSource: 'independent_sale' | 'cost_plus_multiplier' | 'legacy_per_request';
  meteringMode: 'per_image' | 'per_request' | 'token' | 'per_second' | 'combo';
  independentUnit?: 'credits_micro' | 'sale_micro_cny';
  purchaseCurrency?: 'CNY' | 'USD';
  purchaseFxMicroCnyPerUnit?: number;
  saleMultiplierMicro?: number;
  specRates: MediaSpecRateEntry[];
  minBillableSec?: number;
}

export interface MediaEditSpec {
  maxInputImages: number;
  maxImageBytes: number;
  maxTotalUploadBytes: number;
  allowedMimeTypes: Array<'image/png' | 'image/jpeg' | 'image/webp'>;
  supportsMask: boolean;
  maskRequired: boolean;
  maskRequiresAlpha: boolean;
}

export interface ChannelMediaProfileView {
  id: string;
  version: number;
  channelId: string;
  enabled: boolean;
  verifiedAt: number | null;
  lastVerifiedStatus?: 'ok' | 'failed' | null;
  lastVerifiedReason?: string | null;
  entryModel: string;
  upstreamModel: string;
  operation: MediaOperation;
  adapterId: MediaAdapterId;
  credentialGroup: string;
  submitModes: MediaUpstreamSubmitMode[];
  supportsCancel: boolean;
  allowedSizes: string[];
  allowedQualities: string[];
  defaultSize?: string | null;
  defaultQuality?: string | null;
  autoSpecPolicy: 'reject' | 'pin_default' | 'bound_by_max';
  maxBatchN: number;
  partialDeliveryPolicy: 'by_delivered_units' | 'single_unit_only' | 'all_or_nothing';
  supportedResponseFormats: MediaResponseFormatPolicy[];
  defaultResponseFormat: MediaResponseFormatPolicy;
  editSpec?: MediaEditSpec;
  allowedDownloadDomains: string[];
  pricing: MediaPricingRule;
}

export interface ProfileQuotePreviewResult {
  ok: boolean;
  profileId: string;
  operation: MediaOperation;
  executionStrategy: string;
  resolvedSpec: {
    size: string | null;
    quality: string | null;
    n: number;
    upstreamResponseFormat: string;
  };
  quote: {
    purchaseCostMicroCny: number | null;
    saleMicroCny: number | null;
    reservedCreditsMicro: number;
    estimatedSettledCreditsMicro: number;
  };
  saleCreditsPerCny: number;
  unitName: string;
}

export interface ProfileVerifyTrialResult {
  ok: boolean;
  profile: ChannelMediaProfileView;
  durationMs: number;
  itemCount: number;
  estimatedCostMicroCny: number;
  upstreamRequestId: string | null;
  reason: string;
}

export interface MeMediaCatalogItem {
  model: string;
  operation: MediaOperation;
  allowedSizes: string[];
  allowedQualities: string[];
  defaultSize: string | null;
  defaultQuality: string | null;
  maxBatchN: number;
  supportsMask: boolean;
  maskRequired: boolean;
  maskRequiresAlpha: boolean;
  maxInputImages: number;
  channelCount: number;
  minUnitCreditsMicro: string | null;
}

export interface MeMediaCatalogResponse {
  asyncTasksEnabled: boolean;
  nativeAsyncEnabled: boolean;
  unitName: string;
  saleCreditsPerCny: number;
  items: MeMediaCatalogItem[];
}

export interface MeMediaQuoteResponse {
  ok: boolean;
  asyncTasksEnabled: boolean;
  model: string;
  operation: MediaOperation;
  execution_strategy: string;
  resolved_spec: {
    size: string | null;
    quality: string | null;
    n: number;
    upstreamResponseFormat: string;
  };
  channel_count: number;
  reserved_credits_micro: string;
  estimated_settled_credits_micro: string;
  required_micro_cny: string;
  sale_credits_per_cny: number;
  unit_name: string;
}

export interface MeMediaAssetView {
  asset_id: string;
  index: number;
  mime_type: string;
  bytes: number;
  width: number | null;
  height: number | null;
  expires_at: number;
  expired: boolean;
  download_path: string | null;
  url: string | null;
}

export interface MeMediaTaskView {
  id: string;
  task_id: string;
  request_id: string;
  operation: MediaOperation;
  model: string;
  status: MediaTaskClientStatus;
  phase: string;
  progress_pct: number | null;
  poll_url: string;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  cancel_requested: boolean;
  billing: {
    status: MediaBillingStatus;
    reserved_credits_micro: string;
    settled_credits_micro?: string;
    released_credits_micro?: string;
  };
  result?: {
    data: MeMediaAssetView[];
  };
  error?: {
    code: string;
    message: string;
  };
}

export interface MediaAdminChannelStat {
  channelId: string;
  channelName: string;
  channelEnabled: boolean;
  profileCount: number;
  enabledProfileCount: number;
  verifiedProfileCount: number;
  salesPaused: boolean;
  totalTasks: number;
  succeededTasks: number;
  failedTasks: number;
  cancelledTasks: number;
  reconcilingTasks: number;
  activeTasks: number;
  deliverySuccessRate: number | null;
  avgQueueWaitMs: number | null;
  avgTotalDurationMs: number | null;
  activeHoldMicroCny: number;
  reconcilingHoldMicroCny: number;
  assetBytes: number;
  assetCount: number;
}

export interface MediaAdminOverviewResponse {
  settings: {
    asyncTasksEnabled: boolean;
    syncProfileRoutingEnabled: boolean;
    nativeAsyncEnabled: boolean;
    videoEnabled: boolean;
    workerClaimingEnabled: boolean;
    requireVerifiedProfiles: boolean;
    publicBaseUrl: string;
  };
  summary: {
    totalTasks: number;
    succeededTasks: number;
    failedTasks: number;
    cancelledTasks: number;
    reconcilingTasks: number;
    activeTasks: number;
    activeHoldMicroCny: number;
    reconcilingHoldMicroCny: number;
    assetBytes: number;
    assetCount: number;
    varianceCount7d: number;
  };
  alerts: Array<{ severity: 'warn' | 'danger'; code: string; message: string }>;
  channels: MediaAdminChannelStat[];
}

export interface MediaAdminTaskItem {
  taskId: string;
  requestId: string;
  channelId: string;
  channelName: string;
  profileId: string;
  operation: MediaOperation;
  executionStrategy: string;
  model: string;
  status: string;
  clientStatus: MediaTaskClientStatus;
  billingStatus: MediaBillingStatus;
  attemptCount: number;
  pollCount: number;
  collectRetryCount: number;
  hasUpstreamTaskId: boolean;
  upstreamTaskId: string | null;
  upstreamRequestId: string | null;
  reservedMicroCny: number;
  settledMicroCny: number;
  releasedMicroCny: number;
  activeHoldMicroCny: number;
  estimatedPurchaseMicroCny: number | null;
  upstreamCostMicroCny: number | null;
  holdExpiresAt: number;
  deadlineAt: number;
  errorCode: string;
  errorMessage: string;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface MediaAdminTaskDetail {
  task: {
    taskId: string;
    requestId: string;
    channelId: string;
    channelName: string;
    profileId: string;
    operation: MediaOperation;
    executionStrategy: string;
    model: string;
    status: string;
    version: number;
    attemptCount: number;
    pollCount: number;
    collectRetryCount: number;
    holdExpiresAt: number;
    deadlineAt: number;
    errorCode: string;
    errorMessage: string;
    createdAt: number;
    updatedAt: number;
    completedAt: number | null;
  };
  attempts: Array<{
    id: string;
    attemptNo: number;
    channelId: string;
    upstreamModel: string;
    adapterId: string;
    trustedInstance: string;
    credentialRefPrefix: string;
    state: string;
    sendStartedAt: number;
    acceptedAt: number | null;
    upstreamTaskId: string | null;
    upstreamRequestId: string | null;
    errorCode: string;
    errorSummary: string;
    createdAt: number;
    updatedAt: number;
  }>;
  events: Array<{
    id: string;
    eventType: string;
    source: string;
    taskVersion: number;
    fromStatus: string | null;
    toStatus: string | null;
    reason: string;
    createdAt: number;
  }>;
  holds: Array<{
    id: string;
    seq: number;
    tier: string;
    reservedMicroCny: number;
    settledMicroCny: number;
    releasedMicroCny: number;
    reservedCreditsMicro: number;
    settledCreditsMicro: number;
    releasedCreditsMicro: number;
    status: string;
    authorizedAt: number;
    updatedAt: number;
  }>;
  receipt: {
    id: string;
    status: string;
    settledMicroCny: number;
    releasedMicroCny: number;
    settledCreditsMicro: number;
    releasedCreditsMicro: number;
    createdAt: number;
  } | null;
  assets: Array<{
    id: string;
    role: string;
    seq: number;
    mimeType: string;
    bytes: number;
    width: number | null;
    height: number | null;
    visibility: string;
    expiresAt: number;
  }>;
  costRecords: Array<Record<string, unknown>>;
}

export const mediaApi = {
  // ---- Channel Media Profiles (Operator) ----
  listChannelMediaProfiles(channelId: string) {
    return requestJson<{
      channelId: string;
      profiles: ChannelMediaProfileView[];
    }>(`/api/channels/${encodeURIComponent(channelId)}/media-profiles`);
  },

  saveChannelMediaProfile(
    channelId: string,
    profile: Partial<ChannelMediaProfileView>,
  ) {
    if (profile.id) {
      return requestJson<{ profile: ChannelMediaProfileView }>(
        `/api/channels/${encodeURIComponent(channelId)}/media-profiles/${encodeURIComponent(profile.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify(profile),
        },
      );
    }
    return requestJson<{ profile: ChannelMediaProfileView }>(
      `/api/channels/${encodeURIComponent(channelId)}/media-profiles`,
      {
        method: 'POST',
        body: JSON.stringify(profile),
      },
    );
  },

  deleteChannelMediaProfile(channelId: string, profileId: string) {
    return requestJson<{ ok: boolean }>(
      `/api/channels/${encodeURIComponent(channelId)}/media-profiles/${encodeURIComponent(profileId)}`,
      { method: 'DELETE' },
    );
  },

  quoteChannelMediaProfile(
    channelId: string,
    profileId: string,
    payload: {
      n?: number;
      size?: string;
      quality?: string;
      delivery?: 'sync' | 'async';
      hasMask?: boolean;
    },
  ) {
    return requestJson<ProfileQuotePreviewResult>(
      `/api/channels/${encodeURIComponent(channelId)}/media-profiles/${encodeURIComponent(profileId)}/quote`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  verifyChannelMediaProfileTrial(
    channelId: string,
    profileId: string,
    payload: {
      maxCostCny: number;
      prompt?: string;
      size?: string;
      quality?: string;
    },
  ) {
    return requestJson<ProfileVerifyTrialResult>(
      `/api/channels/${encodeURIComponent(channelId)}/media-profiles/${encodeURIComponent(profileId)}/verify-trial`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  // ---- User Workbench (/api/me/media/*) ----
  getMeMediaCatalog(keyId?: string) {
    const qs = keyId ? `?keyId=${encodeURIComponent(keyId)}` : '';
    return requestJson<MeMediaCatalogResponse>(`/api/me/media/catalog${qs}`);
  },

  quoteMeMedia(payload: {
    keyId: string;
    operation: 'image_generate' | 'image_edit';
    model: string;
    prompt?: string;
    n?: number;
    size?: string;
    quality?: string;
    inputImageCount?: number;
    hasMask?: boolean;
  }) {
    return requestJson<MeMediaQuoteResponse>('/api/me/media/quote', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async submitMeMediaTask(params: {
    keyId: string;
    operation: 'image_generate' | 'image_edit';
    model: string;
    prompt: string;
    n: number;
    size?: string;
    quality?: string;
    idempotencyKey: string;
    maxCreditsMicro: string;
    images?: File[];
    mask?: File | null;
    signal?: AbortSignal;
  }): Promise<MeMediaTaskView> {
    if (params.operation === 'image_edit') {
      const fd = new FormData();
      fd.set('keyId', params.keyId);
      fd.set('operation', 'image_edit');
      fd.set('model', params.model);
      fd.set('prompt', params.prompt);
      fd.set('n', String(params.n));
      if (params.size) fd.set('size', params.size);
      if (params.quality) fd.set('quality', params.quality);
      fd.set('idempotency_key', params.idempotencyKey);
      fd.set('max_credits_micro', params.maxCreditsMicro);
      for (const img of params.images ?? []) {
        fd.append('image', img);
      }
      if (params.mask) {
        fd.set('mask', params.mask);
      }
      const res = await fetch('/api/me/media/tasks', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Idempotency-Key': params.idempotencyKey,
          'X-Requested-With': 'FlashStudio',
        },
        body: fd,
        signal: params.signal,
      });
      const data = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!res.ok) {
        const nested =
          data?.error && typeof data.error === 'object'
            ? (data.error as Record<string, unknown>).message
            : undefined;
        const code = data?.error && typeof data.error === 'object'
          ? (data.error as Record<string, unknown>).code
          : undefined;
        throw new ApiError(
          (typeof nested === 'string' && nested) ||
            (typeof data?.message === 'string' && data.message) ||
            `提交失败 (${res.status})`,
          res.status,
          typeof code === 'string' ? code : undefined,
        );
      }
      return data as unknown as MeMediaTaskView;
    }

    return requestJson<MeMediaTaskView>('/api/me/media/tasks', {
      method: 'POST',
      headers: { 'Idempotency-Key': params.idempotencyKey },
      body: JSON.stringify({
        keyId: params.keyId,
        operation: 'image_generate',
        model: params.model,
        prompt: params.prompt,
        n: params.n,
        size: params.size,
        quality: params.quality,
        idempotency_key: params.idempotencyKey,
        max_credits_micro: params.maxCreditsMicro,
      }),
      signal: params.signal,
    });
  },

  listMeMediaTasks(params?: {
    status?: string;
    operation?: string;
    limit?: number;
    offset?: number;
  }) {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.operation) qs.set('operation', params.operation);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<{
      total: number;
      limit: number;
      offset: number;
      items: MeMediaTaskView[];
    }>(`/api/me/media/tasks${suffix}`);
  },

  getMeMediaTask(taskId: string) {
    return requestJson<MeMediaTaskView>(
      `/api/me/media/tasks/${encodeURIComponent(taskId)}`,
    );
  },

  cancelMeMediaTask(taskId: string) {
    return requestJson<MeMediaTaskView>(
      `/api/me/media/tasks/${encodeURIComponent(taskId)}/cancel`,
      { method: 'POST' },
    );
  },

  // ---- Operator Media Audit & Ops (/api/media-admin/*) ----
  getMediaAdminOverview() {
    return requestJson<MediaAdminOverviewResponse>('/api/media-admin/overview');
  },

  listMediaAdminTasks(params?: {
    status?: string;
    channelId?: string;
    onlyAbnormal?: boolean;
    limit?: number;
    offset?: number;
  }) {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.channelId) qs.set('channelId', params.channelId);
    if (params?.onlyAbnormal) qs.set('onlyAbnormal', '1');
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<{
      total: number;
      limit: number;
      offset: number;
      items: MediaAdminTaskItem[];
    }>(`/api/media-admin/tasks${suffix}`);
  },

  getMediaAdminTaskDetail(taskId: string) {
    return requestJson<MediaAdminTaskDetail>(
      `/api/media-admin/tasks/${encodeURIComponent(taskId)}`,
    );
  },

  retryMediaTaskCollect(taskId: string, reason = '') {
    return requestJson<{ ok: boolean; taskId: string; status: string }>(
      `/api/media-admin/tasks/${encodeURIComponent(taskId)}/retry-collect`,
      { method: 'POST', body: JSON.stringify({ reason }) },
    );
  },

  repollMediaTask(taskId: string, reason = '') {
    return requestJson<{ ok: boolean; taskId: string; status: string }>(
      `/api/media-admin/tasks/${encodeURIComponent(taskId)}/repoll`,
      { method: 'POST', body: JSON.stringify({ reason }) },
    );
  },

  releaseMediaTaskHold(taskId: string, reason: string) {
    return requestJson<{ ok: boolean; taskId: string; status: string }>(
      `/api/media-admin/tasks/${encodeURIComponent(taskId)}/release-hold`,
      { method: 'POST', body: JSON.stringify({ reason }) },
    );
  },

  reconcileMediaTaskBill(
    taskId: string,
    payload: {
      actualPurchaseMicroCny: number;
      upstreamRequestId?: string;
      reason?: string;
    },
  ) {
    return requestJson<{
      ok: boolean;
      taskId: string;
      varianceMicroCny: number;
      exceededUserCharge: boolean;
    }>(`/api/media-admin/tasks/${encodeURIComponent(taskId)}/reconcile-bill`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  pauseMediaChannelSales(channelId: string, paused: boolean) {
    return requestJson<{
      ok: boolean;
      channelId: string;
      paused: boolean;
      affectedProfiles: number;
    }>(
      `/api/media-admin/channels/${encodeURIComponent(channelId)}/pause-sales`,
      { method: 'POST', body: JSON.stringify({ paused }) },
    );
  },
};
