import { requestJson } from './http';

export type SubscriptionStatus = 'active' | 'expired' | 'canceled';
export type LimitingQuotaWindow = 'window_5h' | 'daily' | 'monthly';

export type PlanBillingUnit = 'credits' | 'cny';
export type PlanFallbackPolicy = 'fallback_to_wallet' | 'hard_stop';

export interface SubscriptionPlanView {
  code: string;
  version?: number;
  name: string;
  priceMicroCny: number;
  priceCny: number;
  priceCredits: number;
  durationDays: number;
  window5hEnabled?: boolean;
  dailyLimitEnabled?: boolean;
  monthlyLimitEnabled?: boolean;
  window5hMicroCny: number;
  window5hCredits: number;
  dailyLimitMicroCny: number;
  dailyLimitCredits: number;
  monthlyLimitMicroCny: number;
  monthlyLimitCredits: number;
  resourceTier?: string;
  defaultFallbackPolicy?: PlanFallbackPolicy;
  preferChannelGroup: string;
  fallbackChannelGroup: string;
  allowedModels: string[];
  enabled: boolean;
  sortOrder: number;
  updatedAt: number;
  badge: string;
  valueLeverage: string;
  maxConcurrency: number;
  rpmLimit: number;
  targetUsers: string;
  billingUnit?: PlanBillingUnit;
}

export interface UserSubscriptionView {
  id: string;
  userId: string;
  walletMemberId: string | null;
  planCode: string;
  status: SubscriptionStatus;
  startedAt: number;
  expiresAt: number;
  sourceOrderId: string | null;
  autoFallbackWallet: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SubscriptionWindowUsageView {
  subscriptionId: string;
  asOfMs: number;
  window5hSpentMicroCny: number;
  window5hRequests: number;
  window5hTokens: number;
  dailySpentMicroCny: number;
  dailyRequests: number;
  dailyTokens: number;
  monthlySpentMicroCny: number;
  monthlyRequests: number;
  monthlyTokens: number;
  active5hBucketCount: number;
  nextWindow5hReleaseAtMs: number | null;
}

export interface SubscriptionUsageDetailView {
  subscription: UserSubscriptionView;
  plan: SubscriptionPlanView;
  usage: SubscriptionWindowUsageView;
  pendingPlanMicroCny: number;
  remaining5hMicroCny: number;
  remainingDailyMicroCny: number;
  remainingMonthlyMicroCny: number;
  planRemainingMicroCny: number;
  planRemainingCredits: number;
  limitingWindow: LimitingQuotaWindow | null;
  window5hPercent: number;
  dailyPercent: number;
  monthlyPercent: number;
  remainingDays: number;
}

export type TopupProviderId =
  | 'epay'
  | 'stripe'
  | 'alipay_official'
  | 'wechat_official';

export interface PaygTopupTierView {
  id: string;
  name: string;
  badge: string | null;
  amountCny: number;
  amountMicroCny: number;
  baseCredits: number;
  bonusRate: number;
  bonusBps: number;
  bonusCredits: number;
  bonusMicroCny: number;
  totalCredits: number;
  totalMicroCny: number;
  limitPerUser: number | null;
  firstOnlineOnly?: boolean;
  supportedProviders: TopupProviderId[];
  eligibleForReferral: boolean;
  referralBaseCredits: number;
  highlightNote: string;
  displayUnit?: PlanBillingUnit;
  enabled?: boolean;
  sortOrder?: number;
  updatedAt?: number;
}

export interface OffPeakWindowStatusView {
  enabled: boolean;
  isOffPeak: boolean;
  discountMultiplier: number;
  badgeLabel: string;
  timezone: 'Asia/Shanghai';
  windowStart: '00:30';
  windowEnd: '08:30';
  beijingTimeLabel: string;
  remainingOffPeakMinutes: number;
  minutesUntilNextOffPeak: number;
  currentOffPeakEndMs: number | null;
  nextOffPeakStartMs: number;
  nonStackingRule: string;
}

export interface MeSubscriptionsOverviewResponse {
  plans: SubscriptionPlanView[];
  activeSubscription: SubscriptionUsageDetailView | null;
  wallet: {
    memberId: string | null;
    spendableCny: number | null;
    spendableMicroCny: number | null;
    spendableCredits: number | null;
    creditsPerCny: number;
    conversionSummary: string;
    validityNote: string;
  };
  topupTiers: PaygTopupTierView[];
  offPeak: OffPeakWindowStatusView;
  offPeakZone: {
    enabled: boolean;
    name: string;
    nonStackingRule: string;
    eligibleModelRule: string;
  };
}

export interface SubscriptionPrecheckResponse {
  precheck: {
    eligible: boolean;
    action: 'new' | 'renew' | 'upgrade' | 'switch';
    plan: SubscriptionPlanView;
    currentSubscription: UserSubscriptionView | null;
    currentPlan: SubscriptionPlanView | null;
    projectedStartedAt: number;
    projectedExpiresAt: number;
    priceMicroCny: number;
    priceCredits: number;
    note: string;
  };
}

export interface TopupBonusPreviewResponse {
  preview: {
    amountMicroCny: number;
    amountCny: number;
    baseCredits: number;
    bonusRate: number;
    bonusMicroCny: number;
    bonusCredits: number;
    totalMicroCny: number;
    totalCredits: number;
    referralBaseMicroCny: number;
    referralBaseCredits: number;
    matchedTierId: string | null;
    badge: string | null;
  };
  topupTiers: PaygTopupTierView[];
}

export function fetchMeSubscriptionsOverview(): Promise<MeSubscriptionsOverviewResponse> {
  return requestJson<MeSubscriptionsOverviewResponse>('/api/me/subscriptions');
}

export function fetchMeSubscriptionUsage(): Promise<{
  activeSubscription: SubscriptionUsageDetailView | null;
  offPeak: OffPeakWindowStatusView;
}> {
  return requestJson('/api/me/subscriptions/usage');
}

export function fetchOffPeakStatus(): Promise<{
  offPeak: OffPeakWindowStatusView;
}> {
  return requestJson('/api/me/subscriptions/off-peak');
}

export function fetchTopupBonusPreview(params: {
  amountCny?: number;
  amountMicroCny?: number;
  tierId?: string;
}): Promise<TopupBonusPreviewResponse> {
  const qs = new URLSearchParams();
  if (params.amountMicroCny !== undefined) {
    qs.set('amountMicroCny', String(Math.round(params.amountMicroCny)));
  } else if (params.amountCny !== undefined) {
    qs.set('amountCny', String(params.amountCny));
  }
  if (params.tierId) {
    qs.set('tierId', params.tierId);
  }
  return requestJson(`/api/me/subscriptions/topup-preview?${qs.toString()}`);
}

export function precheckSubscriptionPlan(
  planCode: string,
): Promise<SubscriptionPrecheckResponse> {
  return requestJson<SubscriptionPrecheckResponse>(
    '/api/me/subscriptions/precheck',
    {
      method: 'POST',
      body: JSON.stringify({ planCode }),
    },
  );
}

export function updateSubscriptionAutoFallback(
  autoFallbackWallet: boolean,
): Promise<{ subscription: UserSubscriptionView }> {
  return requestJson<{ subscription: UserSubscriptionView }>(
    '/api/me/subscriptions/policy',
    {
      method: 'PATCH',
      body: JSON.stringify({ autoFallbackWallet }),
    },
  );
}

// --- Operator management APIs (/api/subscriptions) ---

export function fetchOperatorSubscriptionPlans(): Promise<{
  plans: SubscriptionPlanView[];
  topupTiers: PaygTopupTierView[];
  credits?: {
    unitName: string;
    perCny: number;
    rechargeCreditsPerCny?: number;
    saleCreditsPerCny?: number;
  };
  offPeak: OffPeakWindowStatusView;
}> {
  return requestJson('/api/subscriptions/plans');
}

export function upsertOperatorSubscriptionPlan(
  code: string,
  payload: {
    name: string;
    priceMicroCny: number;
    durationDays?: number;
    window5hEnabled?: boolean;
    dailyLimitEnabled?: boolean;
    monthlyLimitEnabled?: boolean;
    window5hMicroCny: number;
    dailyLimitMicroCny: number;
    monthlyLimitMicroCny: number;
    window5hCredits?: number;
    dailyLimitCredits?: number;
    monthlyLimitCredits?: number;
    resourceTier?: string;
    defaultFallbackPolicy?: PlanFallbackPolicy;
    preferChannelGroup?: string;
    fallbackChannelGroup?: string;
    allowedModels?: string[];
    enabled?: boolean;
    sortOrder?: number;
    badge?: string;
    valueLeverage?: string;
    maxConcurrency?: number;
    rpmLimit?: number;
    targetUsers?: string;
    billingUnit?: PlanBillingUnit;
  },
): Promise<{ plan: SubscriptionPlanView }> {
  return requestJson(`/api/subscriptions/plans/${encodeURIComponent(code)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function deleteOperatorSubscriptionPlan(
  code: string,
): Promise<{ deleted: boolean }> {
  return requestJson(`/api/subscriptions/plans/${encodeURIComponent(code)}`, {
    method: 'DELETE',
  });
}

export function upsertOperatorTopupPack(
  id: string,
  payload: {
    name: string;
    badge?: string | null;
    amountMicroCny: number;
    bonusRate?: number;
    limitPerUser?: number | null;
    firstOnlineOnly?: boolean;
    supportedProviders?: TopupProviderId[];
    eligibleForReferral?: boolean;
    highlightNote?: string;
    displayUnit?: PlanBillingUnit;
    enabled?: boolean;
    sortOrder?: number;
  },
): Promise<{ pack: PaygTopupTierView }> {
  return requestJson(
    `/api/subscriptions/topup-packs/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
  );
}

export function deleteOperatorTopupPack(
  id: string,
): Promise<{ deleted: boolean }> {
  return requestJson(
    `/api/subscriptions/topup-packs/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    },
  );
}

export function activateOperatorUserSubscription(payload: {
  userId: string;
  walletMemberId?: string | null;
  planCode: string;
  sourceOrderId?: string;
  durationDays?: number;
  autoFallbackWallet?: boolean;
}): Promise<{
  subscription: UserSubscriptionView;
  plan: SubscriptionPlanView;
  idempotentReplay: boolean;
  extendedExisting: boolean;
}> {
  return requestJson('/api/subscriptions/activate', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function extendOperatorUserSubscription(
  subscriptionId: string,
  extendDays: number,
): Promise<{ subscription: UserSubscriptionView }> {
  return requestJson(
    `/api/subscriptions/${encodeURIComponent(subscriptionId)}/extend`,
    {
      method: 'POST',
      body: JSON.stringify({ extendDays }),
    },
  );
}

export function cancelOperatorUserSubscription(
  subscriptionId: string,
): Promise<{ subscription: UserSubscriptionView }> {
  return requestJson(
    `/api/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
    {
      method: 'POST',
    },
  );
}
