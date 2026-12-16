import { requestJson } from './http';

export type OAuthProviderId = 'github' | 'google' | 'linuxdo';

export interface PublicOAuthProvider {
  id: OAuthProviderId;
  displayName: string;
  buttonLabel: string;
  shortHint: string;
  enabled: boolean;
  startUrl: string;
  bindUrl?: string;
}

export interface OAuthProvidersResponse {
  providers: PublicOAuthProvider[];
  securityHandshakeNote: string;
  noEmailAutoMergeWarning: {
    badge: string;
    title: string;
    body: string;
    secondaryCta: string;
  };
}

export interface OAuthBindingItem {
  id: string;
  provider: OAuthProviderId;
  providerSubjectId: string;
  providerUsername: string;
  providerEmail: string;
  trustLevel: number | null;
  accountCreatedAt: number | null;
  createdAt: number;
}

export interface MyOAuthBindingsResponse {
  hasPassword: boolean;
  canUnbind: boolean;
  bindings: OAuthBindingItem[];
  providers: PublicOAuthProvider[];
}

export interface ReferralRewardItem {
  id: string;
  referrerUserId: string;
  refereeUserId: string;
  sourceOrderId: string;
  provider: 'epay' | 'stripe';
  paidMicroCny: number;
  rewardRateBps: number;
  rewardMicroCny: number;
  status: 'pending_hold' | 'settled' | 'reversed' | 'canceled';
  unlockAt: number;
  withdrawable: boolean;
  note: string;
  createdAt: number;
  settledAt: number | null;
  reversedAt: number | null;
}

export interface MyReferralsResponse {
  referralCode: string;
  referrerUserId: string | null;
  boundAt: number | null;
  referredUserCount: number;
  pendingMicroCny: number;
  settledMicroCny: number;
  reversedMicroCny: number;
  canceledMicroCny: number;
  totalEarnedMicroCny: number;
  rewards: ReferralRewardItem[];
  invitePath: string;
  policy: {
    rewardRateBps: number;
    epayHoldDays: number;
    stripeHoldDaysMin: number;
    stripeHoldDaysMax: number;
    stripeHoldDaysDefault: number;
    withdrawable: false;
    excludedSources: string[];
  };
}

export interface PaygTopupTier {
  id: string;
  name: string;
  badge: string | null;
  amountCny: number;
  amountMicroCny: number;
  baseCredits: number;
  bonusRate: number;
  bonusCredits: number;
  bonusMicroCny: number;
  totalCredits: number;
  totalMicroCny: number;
  limitPerUser: number | null;
  supportedProviders: string[];
  eligibleForReferral: boolean;
  referralBaseCredits: number;
  highlightNote: string;
}

export interface CodingMonthlyPlan {
  id: string;
  name: string;
  badge: string;
  priceCny: number;
  priceCredits: number;
  priceMicroCny: number;
  durationDays: number;
  billingUnit?: 'credits' | 'cny';
  quotas: {
    window5hEnabled?: boolean;
    dailyLimitEnabled?: boolean;
    monthlyLimitEnabled?: boolean;
    window5hCredits: number;
    window5hMicroCny: number;
    dailyCredits: number;
    dailyMicroCny: number;
    monthlyCapCredits: number;
    monthlyCapMicroCny: number;
  };
  valueLeverage: string;
  guardrails: {
    maxConcurrency: number;
    rpmLimit: number;
  };
  targetUsers: string;
}

export interface EstimatorPreset {
  id: string;
  label: string;
  client: string;
  subtitle: string;
  inputs: {
    dailyTurns: number;
    activeDaysPerMonth: number;
    avgInputTokens: number;
    avgOutputTokens: number;
    cacheHitRate: number;
    offPeakShare: number;
    cacheReadMultiplier: number;
  };
}

export interface LiveModelPricingRow {
  pattern: string;
  label: string;
  inputPerMCny: number;
  cacheReadPerMCny: number;
  cacheWritePerMCny: number;
  outputPerMCny: number;
  perRequestCny: number | null;
  inputPerMCredits?: number;
  cacheReadPerMCredits?: number;
  cacheWritePerMCredits?: number;
  outputPerMCredits?: number;
  perRequestCredits?: number | null;
  offPeakDiscount: boolean;
}

export interface PublicPricingResponse {
  schemaVersion: string;
  currencyAndUnits: {
    displayUnit: string;
    displayUnitLabel: string;
    creditsPerCny: number;
    rechargeCreditsPerCny?: number;
    saleCreditsPerCny?: number;
    upstreamUsdToCnyRate?: number;
    rateVersion?: number;
    microCnyPerCny: number;
    microCnyPerCredit: number;
    conversionSummary: string;
    anchorPill: string;
  };
  paygTopup: {
    walletName: string;
    creditValidity: string;
    validityNote: string;
    tiers: PaygTopupTier[];
    paymentChannels: Array<{
      provider: string;
      displayName: string;
      methods: string[];
      minAmountCny: number;
      eligibleForReferral?: boolean;
    }>;
  };
  offPeakZone: {
    enabled: boolean;
    name: string;
    timezone: string;
    windowStart: string;
    windowEnd: string;
    discountMultiplier: number;
    badgeLabel: string;
    eligibleBillingTracks: string[];
    nonStackingRule: string;
    eligibleModelRule: string;
  };
  codingMonthlyPlans: {
    billingCycleDays: number;
    exhaustionPolicies: Array<{
      id: string;
      label: string;
      description: string;
    }>;
    poolRoutingRules: {
      primaryPool: { id: string; label: string; description: string };
      fallbackPool: { id: string; label: string; description: string };
    };
    plans: CodingMonthlyPlan[];
  };
  codingSavingsEstimator: {
    referenceBenchmarkModel: {
      modelId: string;
      displayLabel: string;
      inputCreditsPer1M: number;
      outputCreditsPer1M: number;
      cacheReadMultiplier: number;
      deepKvCacheReadMultiplier: number;
      cacheWriteMultiplier: number;
      stickySessionAmortizedWriteRatio: number;
      bpeShieldAdditionalNote: string;
    };
    presets: EstimatorPreset[];
  };
  referralProgram: {
    commissionRate: number;
    commissionRateBps: number;
    commissionRateLabel: string;
    epayFreezeDays: number;
    stripeFreezeDaysMin: number;
    stripeFreezeDaysMax: number;
    stripeFreezeDaysDefault: number;
    withdrawable: boolean;
    excludedSources: string[];
    summary: string;
  };
  oauthAntiAbuseGrants: {
    linuxdo: Array<{
      level: number;
      label: string;
      grantCredits: number;
      grantMicroCny: number;
      reason: string;
    }>;
    github: Array<{
      minDays: number;
      maxDays: number | null;
      label: string;
      grantCredits: number;
      grantMicroCny: number;
      reason: string;
    }>;
    google: {
      defaultGrantCredits: number;
      tierLabel: string;
      reason: string;
    };
  };
  credits: {
    unitName: string;
    perCny: number;
    rechargeCreditsPerCny?: number;
    saleCreditsPerCny?: number;
    upstreamUsdToCnyRate?: number;
    rateVersion?: number;
    roundingMode?: 'half_up' | 'floor' | 'ceil';
  };
  liveModelPricing: LiveModelPricingRow[];
  referenceModelPricing: LiveModelPricingRow[];
  exposedModels: string[];
  generatedAt: number;
}

export const oauthReferralApi = {
  getOAuthProviders: () =>
    requestJson<OAuthProvidersResponse>('/api/auth/oauth/providers'),

  getMyOAuthBindings: () =>
    requestJson<MyOAuthBindingsResponse>('/api/me/oauth-bindings'),

  unbindOAuthProvider: (provider: OAuthProviderId) =>
    requestJson<{ ok: boolean; provider: OAuthProviderId }>(
      `/api/me/oauth-bindings/${encodeURIComponent(provider)}`,
      { method: 'DELETE' },
    ),

  getMyReferrals: () => requestJson<MyReferralsResponse>('/api/me/referrals'),

  bindReferralCode: (referralCode: string) =>
    requestJson<{ ok: boolean }>('/api/me/referrals/bind', {
      method: 'POST',
      body: JSON.stringify({ referralCode }),
    }),

  getPublicPricing: () =>
    requestJson<PublicPricingResponse>('/api/public/pricing'),
};
