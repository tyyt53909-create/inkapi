import { requestJson } from './http';

export type PaymentProviderId =
  | 'epay'
  | 'stripe'
  | 'alipay_official'
  | 'wechat_official';
export type PaymentChannelMethod = 'alipay' | 'wechat' | 'card';
export type StripePaymentMethodType = 'card' | 'alipay' | 'wechat_pay';
export type AlipayOfficialProductMode = 'face_to_face' | 'page_pay';
export type WithdrawalMode = 'disabled' | 'manual_review' | 'api_payout';
export type WithdrawalPayoutMethod =
  | 'alipay'
  | 'wechat'
  | 'bank'
  | 'usdt'
  | 'stripe';
export type WithdrawalStatus =
  | 'pending_review'
  | 'approved_processing'
  | 'paid'
  | 'rejected'
  | 'cancelled';
export type PaymentOrderKind = 'topup' | 'plan';
export type PaymentOrderStatus =
  | 'pending'
  | 'paid'
  | 'failed'
  | 'expired'
  | 'refunded'
  | 'disputed';
export type PaymentRefundKind = 'refund' | 'dispute';

export interface PaygTopupTierView {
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
  supportedProviders: PaymentProviderId[];
  eligibleForReferral: boolean;
  referralBaseCredits: number;
  highlightNote: string;
}

export interface CodingPlanOfferView {
  id: string;
  name: string;
  badge: string;
  priceCny: number;
  priceCredits: number;
  priceMicroCny: number;
  durationDays: number;
  supportedProviders: PaymentProviderId[];
}

export interface PaymentConfigResponse {
  credits: {
    unitName: string;
    perCny: number;
  };
  providers: {
    epay: {
      enabled: boolean;
      methods: Array<'alipay' | 'wechat'>;
      expireMinutes: number;
    };
    stripe: {
      enabled: boolean;
      publishableKey: string;
      currency: string;
      fxRateMicro: number;
      paymentMethods?: StripePaymentMethodType[];
      expireMinutes: number;
    };
    alipayOfficial?: {
      enabled: boolean;
      productMode: AlipayOfficialProductMode;
      expireMinutes: number;
    };
    wechatOfficial?: {
      enabled: boolean;
      expireMinutes: number;
    };
  };
  externalShop?: {
    enabled: boolean;
    shopName: string;
    shopUrl: string;
    guideText: string;
  };
  newcomerEligible: boolean;
  tiers: PaygTopupTierView[];
  plans: CodingPlanOfferView[];
}

export interface PaymentOrderView {
  id: string;
  userId: string;
  walletMemberId: string;
  provider: PaymentProviderId;
  channelMethod: PaymentChannelMethod;
  orderKind: PaymentOrderKind;
  planCode: string | null;
  externalTxnId: string | null;
  status: PaymentOrderStatus;
  amountMicroCny: number;
  bonusMicroCny: number;
  currency: string;
  originalAmountMinor: number;
  fxRateMicro: number;
  paidAmountMicroCny: number;
  rawMeta: Record<string, unknown>;
  createdAt: number;
  paidAt: number | null;
  updatedAt: number;
  username?: string | null;
  displayName?: string | null;
}

export interface PaymentRefundView {
  id: string;
  orderId: string;
  provider: PaymentProviderId;
  externalRefundId: string;
  kind: PaymentRefundKind;
  refundMicroCny: number;
  bonusClawbackMicroCny: number;
  status: 'pending' | 'settled' | 'failed';
  reason: string;
  createdAt: number;
  settledAt: number | null;
}

export interface CreateOrderResponse {
  order: PaymentOrderView;
  checkout: {
    checkoutUrl?: string;
    qrCodeUrl?: string;
    providerSessionId?: string;
    providerMeta?: Record<string, unknown>;
  };
}

export interface AdminPaymentsConfigView {
  epay: {
    enabled: boolean;
    apiBaseUrl: string;
    pid: string;
    signType: 'MD5' | 'RSA';
    notifyUrl: string;
    returnUrl: string;
    methods: Array<'alipay' | 'wechat'>;
    feeRatePct?: number;
    hasKey: boolean;
    hasPublicKey: boolean;
  };
  stripe: {
    enabled: boolean;
    apiBaseUrl: string;
    publishableKey: string;
    defaultCurrency: string;
    fxRateMicro: number;
    successUrl: string;
    cancelUrl: string;
    paymentMethods?: StripePaymentMethodType[];
    feeRatePct?: number;
    hasSecretKey: boolean;
    hasWebhookSecret: boolean;
  };
  alipayOfficial?: {
    enabled: boolean;
    apiBaseUrl: string;
    appId: string;
    productMode: AlipayOfficialProductMode;
    notifyUrl: string;
    returnUrl: string;
    feeRatePct: number;
    hasPrivateKey: boolean;
    hasAlipayPublicKey: boolean;
  };
  wechatOfficial?: {
    enabled: boolean;
    apiBaseUrl: string;
    mchId: string;
    appId: string;
    serialNo: string;
    platformPublicKeyId: string;
    notifyUrl: string;
    feeRatePct: number;
    hasPrivateKey: boolean;
    hasApiV3Key: boolean;
    hasPlatformPublicKey: boolean;
  };
  externalShop?: {
    enabled: boolean;
    shopName: string;
    shopUrl: string;
    guideText: string;
  };
  withdrawal?: {
    mode: WithdrawalMode;
    minAmountCny: number;
    feeRatePct: number;
    fixedFeeCny: number;
    cnSettlementDays: number;
    cardSettlementDays: number;
    allowedMethods: WithdrawalPayoutMethod[];
    requireKycNote: boolean;
  };
  epayOrderExpireMinutes: number;
  stripeOrderExpireMinutes: number;
  reconciliationIntervalMinutes: number;
}

export interface PaymentFeeRiskCheckView {
  level: 'safe' | 'warning' | 'danger';
  withdrawalMode: WithdrawalMode;
  maxInboundFeeRatePct: number;
  maxInboundChannelName: string;
  minMerchantCommissionPct: number;
  withdrawalFeeRatePct: number;
  effectiveOutboundFeePct: number;
  netMarginPct: number;
  recommendedMinTotalOutboundPct: number;
  summary: string;
  warnings: string[];
}

export interface WithdrawalRiskSnapshotView {
  reputationScore: number;
  openComplaintsCount: number;
  recent30dComplaintsCount: number;
  cardFundingRatioPct: number;
  isFirstWithdrawal: boolean;
  requestedAmountCny: number;
}

export interface WithdrawalRecordView {
  id: string;
  merchantId: string;
  userId: string;
  walletMemberId: string;
  amountMicroCny: number;
  feeMicroCny: number;
  netPayoutMicroCny: number;
  payoutMethod: WithdrawalPayoutMethod;
  payoutAccountMasked: string;
  status: WithdrawalStatus;
  riskSnapshot: WithdrawalRiskSnapshotView;
  externalPayoutRef: string;
  reviewerUserId: string | null;
  reviewNote: string;
  createdAt: number;
  reviewedAt: number | null;
  paidAt: number | null;
  updatedAt: number;
}

export interface WithdrawalAdminItemView extends WithdrawalRecordView {
  merchantName: string | null;
  username: string | null;
  displayName: string | null;
}

export interface MerchantWithdrawalSummaryView {
  mode: WithdrawalMode;
  minAmountCny: number;
  feeRatePct: number;
  fixedFeeCny: number;
  allowedMethods: WithdrawalPayoutMethod[];
  requireKycNote: boolean;
  withdrawableEarnedCny: number;
  withdrawalLockedCny: number;
  pendingEarningCny: number;
  earnedCny: number;
  walletSpendableCny: number | null;
}

export interface ReconciliationRunView {
  id: string;
  checkedAt: number;
  ledgerZeroSumOk: boolean;
  walletInvariantOk: boolean;
  paymentLedgerMatchOk: boolean;
  diffMicroCny: number;
  details: Record<string, unknown>;
}

export const paymentsApi = {
  getConfig: () => requestJson<PaymentConfigResponse>('/api/payments/config'),

  createOrder: (payload: {
    provider: PaymentProviderId;
    channelMethod?: PaymentChannelMethod | 'wxpay';
    orderKind?: PaymentOrderKind;
    planCode: string;
  }) =>
    requestJson<CreateOrderResponse>('/api/payments/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listMyOrders: (params?: {
    status?: PaymentOrderStatus;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<{
      items: PaymentOrderView[];
      total: number;
      limit: number;
      offset: number;
    }>(`/api/payments/orders${suffix}`);
  },

  getMyOrder: (orderId: string) =>
    requestJson<{ order: PaymentOrderView; refunds: PaymentRefundView[] }>(
      `/api/payments/orders/${encodeURIComponent(orderId)}`,
    ),

  checkMyOrder: (orderId: string) =>
    requestJson<{
      order: PaymentOrderView;
      settled: boolean;
      providerResult: { found: boolean; status: string };
    }>(`/api/payments/orders/${encodeURIComponent(orderId)}/check`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  redeemCardKey: (code: string) =>
    requestJson<{
      ok: boolean;
      code: string;
      creditCny: number;
      wallet: {
        id: string;
        name: string;
        spendableCny: number | null;
      };
    }>('/api/me/redeem', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),

  // ---- Operator Admin APIs ----
  adminGetConfig: () =>
    requestJson<{ config: AdminPaymentsConfigView }>(
      '/api/payments/admin/config',
    ),

  adminUpdateConfig: (payload: Record<string, unknown>) =>
    requestJson<{ config: AdminPaymentsConfigView }>(
      '/api/payments/admin/config',
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
    ),

  adminListOrders: (params?: {
    status?: PaymentOrderStatus | '';
    provider?: PaymentProviderId | '';
    userId?: string;
    externalTxnId?: string;
    q?: string;
    fromMs?: number;
    toMs?: number;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.provider) qs.set('provider', params.provider);
    if (params?.userId) qs.set('userId', params.userId);
    if (params?.externalTxnId) qs.set('externalTxnId', params.externalTxnId);
    if (params?.q) qs.set('q', params.q);
    if (params?.fromMs) qs.set('fromMs', String(params.fromMs));
    if (params?.toMs) qs.set('toMs', String(params.toMs));
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<{
      items: PaymentOrderView[];
      total: number;
      limit: number;
      offset: number;
      summaryByStatus: Record<
        string,
        { count: number; amountMicroCny: number }
      >;
    }>(`/api/payments/admin/orders${suffix}`);
  },

  adminSyncOrder: (orderId: string) =>
    requestJson<{
      order: PaymentOrderView;
      settled: boolean;
      providerResult: { found: boolean; status: string };
    }>(`/api/payments/admin/orders/${encodeURIComponent(orderId)}/sync`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  adminReconcileOrder: (
    orderId: string,
    payload: { externalTxnId: string; note?: string },
  ) =>
    requestJson<{
      settled: boolean;
      alreadyPaid: boolean;
      order: PaymentOrderView;
    }>(`/api/payments/admin/orders/${encodeURIComponent(orderId)}/reconcile`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  adminRefundOrder: (
    orderId: string,
    payload: {
      kind: PaymentRefundKind;
      externalRefundId?: string;
      refundMicroCny?: number;
      reason?: string;
    },
  ) =>
    requestJson<{
      reversed: boolean;
      alreadyProcessed: boolean;
      order: PaymentOrderView;
      refund: PaymentRefundView;
    }>(`/api/payments/admin/orders/${encodeURIComponent(orderId)}/refund`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  adminRunReconciliationCheck: () =>
    requestJson<{
      run: ReconciliationRunView;
      allOk: boolean;
      ledgerSumMicro: number;
      paymentLedgerDiffMicro: number;
    }>('/api/payments/admin/reconcile-check', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  adminListReconciliationRuns: (limit = 20) =>
    requestJson<{
      latest: ReconciliationRunView | null;
      runs: ReconciliationRunView[];
    }>(`/api/payments/admin/reconciliation-runs?limit=${limit}`),

  adminGetRiskCheck: () =>
    requestJson<{ risk: PaymentFeeRiskCheckView }>('/api/payments/admin/risk-check'),
};

export const withdrawalsApi = {
  merchantGetSummary: () =>
    requestJson<{ summary: MerchantWithdrawalSummaryView }>(
      '/api/withdrawals/merchant/summary',
    ),

  merchantList: (params?: { status?: WithdrawalStatus | ''; limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<{ items: WithdrawalRecordView[]; total: number }>(
      `/api/withdrawals/merchant${suffix}`,
    );
  },

  merchantCreate: (payload: {
    amountCny: number;
    payoutMethod: WithdrawalPayoutMethod;
    payoutAccount: string;
    kycNote?: string;
  }) =>
    requestJson<{ withdrawal: WithdrawalRecordView }>('/api/withdrawals/merchant', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  merchantCancel: (id: string) =>
    requestJson<{ withdrawal: WithdrawalRecordView }>(
      `/api/withdrawals/merchant/${encodeURIComponent(id)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) },
    ),

  adminList: (params?: {
    status?: WithdrawalStatus | '';
    merchantId?: string;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.merchantId) qs.set('merchantId', params.merchantId);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson<{ items: WithdrawalAdminItemView[]; total: number }>(
      `/api/withdrawals/admin${suffix}`,
    );
  },

  adminRevealAccount: (id: string) =>
    requestJson<{
      id: string;
      payoutMethod: WithdrawalPayoutMethod;
      payoutAccountPlain: string;
    }>(`/api/withdrawals/admin/${encodeURIComponent(id)}/reveal-account`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  adminApprove: (id: string, note = '') =>
    requestJson<{ withdrawal: WithdrawalRecordView }>(
      `/api/withdrawals/admin/${encodeURIComponent(id)}/approve`,
      { method: 'POST', body: JSON.stringify({ note }) },
    ),

  adminMarkPaid: (id: string, payload: { externalPayoutRef: string; note?: string }) =>
    requestJson<{ withdrawal: WithdrawalRecordView }>(
      `/api/withdrawals/admin/${encodeURIComponent(id)}/mark-paid`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  adminReject: (id: string, reason: string) =>
    requestJson<{ withdrawal: WithdrawalRecordView }>(
      `/api/withdrawals/admin/${encodeURIComponent(id)}/reject`,
      { method: 'POST', body: JSON.stringify({ reason }) },
    ),
};
