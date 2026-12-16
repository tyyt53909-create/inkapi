import type { ActiveAnnouncementView } from './v015-types';
import type {
  ChannelProtocol,
  ChannelSourceType,
  ChannelVisibility,
} from './channel-types';
import type {
  ComplaintReasonCode,
  ComplaintStatus,
  ComplaintView,
  MerchantAnalyticsTrendPoint,
  MerchantStatus,
  MerchantView,
  VerificationProbeView,
} from './domain-types';

export interface MerchantAnalyticsChannelRow {
  channelId: string;
  channelName: string;
  isResale: boolean;
  requests: number;
  tokens: number;
  grossCny: number;
  netEarningCny: number;
  platformCommissionCny: number;
}

export interface MerchantAnalyticsModelRow {
  model: string;
  requests: number;
  tokens: number;
  netEarningCny: number;
}

export interface MerchantOverviewResponse {
  merchant: MerchantView & {
    effectiveCommissionRate?: number;
    routeFactor?: number;
  };
  wallet: {
    id: string;
    name: string;
    spendableCny: number | null;
    earnedCny: number;
    lockedCny: number;
    usedCostCny?: number;
  } | null;
  settlement: {
    withdrawalEnabled: false | boolean;
    pendingEarningCny: number;
    frozenEarningCny: number;
    settledTotalCny?: number;
    earnedTotalCny?: number;
    depositBalanceCny: number;
    requiredDepositCny: number;
    settlementDelayDays: number;
    settlementFrozen: boolean;
    enabledPublicChannelCount?: number;
    openComplaintCount?: number;
    upcomingCalendar: Array<{
      date: string;
      holdCount: number;
      amountCny: number;
    }>;
  };
  analytics: {
    days: number;
    totalRequests: number;
    totalTokens: number;
    grossCny: number;
    netEarningCny: number;
    platformCommissionCny: number;
    trend: MerchantAnalyticsTrendPoint[];
    byChannel: MerchantAnalyticsChannelRow[];
    byModel: MerchantAnalyticsModelRow[];
  };
  announcement?: ActiveAnnouncementView | null;
}

export interface ResaleCatalogItemView {
  channelId: string;
  channelName: string;
  merchantId: string;
  merchantName: string;
  sourceType: ChannelSourceType;
  protocols: ChannelProtocol[];
  upstreamModel: string;
  modelPatterns: string[];
  currentHopDepth: number;
  compoundUpstreamMultiplier: number;
  reputationScore: number;
  verificationStatus: string;
  visibility: ChannelVisibility;
}

export interface MerchantComplaintView {
  id: string;
  createdAt: number;
  requestId: string;
  complainantMasked: string;
  merchantId: string;
  merchantName?: string | null;
  channelId: string;
  channelName?: string | null;
  reasonCode: ComplaintReasonCode;
  userEvidence: string;
  requestSnapshot: ComplaintView['requestSnapshot'];
  followupProbeId: string | null;
  followupProbe?: VerificationProbeView | null;
  status: ComplaintStatus;
  resolvedAt: number | null;
  resolutionNote: string;
  refundCny: number;
  compensationCny: number;
}

export interface MerchantLeaderboardItemView {
  merchantId: string;
  merchantName: string;
  ownerUsername: string;
  status: MerchantStatus;
  reputationScore: number;
  commissionRate: number | null;
  depositBalanceCny: number;
  activeChannelCount: number;
  resaleChannelCount: number;
  requests: number;
  tokens: number;
  netEarningCny: number;
  pendingEarningCny: number;
  platformCommissionCny: number;
}

export type AdminScope =
  | 'stats:read'
  | 'logs:read'
  | 'channels:probe'
  | 'keys:write'
  | 'super';

export interface AdminKeyView {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: AdminScope[];
  expiresAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
  createdByUserId: string | null;
  enabled: boolean;
}
