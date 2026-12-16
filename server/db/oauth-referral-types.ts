import type { OAuthProviderId } from '../core/oauth/anti-abuse.js';

export const DEFAULT_REFERRAL_REWARD_RATE_BPS = 800; // 8%
export const EPAY_REFERRAL_HOLD_DAYS = 7;
export const STRIPE_REFERRAL_HOLD_DAYS_MIN = 14;
export const STRIPE_REFERRAL_HOLD_DAYS_MAX = 30;
export const STRIPE_REFERRAL_HOLD_DAYS_DEFAULT = 21;

export const ELIGIBLE_REFERRAL_PROVIDERS = new Set(['epay', 'stripe']);

export class OAuthStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthStateError';
  }
}

export class OAuthSubjectConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthSubjectConflictError';
  }
}

export class OAuthLastAuthMethodError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthLastAuthMethodError';
  }
}

export class ReferralValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReferralValidationError';
  }
}

export class ReferralConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReferralConflictError';
  }
}

export type OAuthStateMode = 'login' | 'bind';
export type ReferralRewardStatus =
  | 'pending_hold'
  | 'settled'
  | 'reversed'
  | 'canceled';

export interface OAuthIdentityRecord {
  id: string;
  userId: string;
  provider: OAuthProviderId;
  providerSubjectId: string;
  providerUsername: string;
  providerEmail: string;
  trustLevel: number | null;
  accountCreatedAt: number | null;
  createdAt: number;
}

export interface OAuthAuthStateRecord {
  stateHash: string;
  provider: OAuthProviderId;
  codeVerifier: string;
  mode: OAuthStateMode;
  userId: string | null;
  redirectTo: string;
  referralCode: string | null;
  nonceHash: string | null;
  inviteCode: string | null;
  expiresAt: number;
  consumedAt: number | null;
  createdAt: number;
}

export interface OAuthWelcomeGrantResult {
  granted: boolean;
  grantMicroCny: number;
  grantCredits: number;
  tierLabel: string;
  reason: string;
  blockedReason?:
    | 'zero_tier'
    | 'already_claimed_user'
    | 'already_claimed_subject'
    | 'ip_rate_limited'
    | 'wallet_unavailable';
}

export interface UserReferralRecord {
  userId: string;
  referralCode: string;
  referrerUserId: string | null;
  boundAt: number | null;
  createdAt: number;
}

export interface ReferralRewardRecord {
  id: string;
  referrerUserId: string;
  refereeUserId: string;
  sourceOrderId: string;
  provider: 'epay' | 'stripe';
  paidMicroCny: number;
  rewardRateBps: number;
  rewardMicroCny: number;
  rewardCreditsMicro: number;
  rewardCredits: number;
  rateVersion: number;
  creditsPerCnyMicro: number;
  status: ReferralRewardStatus;
  unlockAt: number;
  withdrawable: boolean;
  note: string;
  createdAt: number;
  settledAt: number | null;
  reversedAt: number | null;
}

export interface RecordReferralRewardInput {
  refereeUserId: string;
  sourceOrderId: string;
  provider: string;
  paidMicroCny: number;
  baseCreditsMicro?: number;
  rateVersion?: number;
  creditsPerCnyMicro?: number;
  rewardRateBps?: number;
  holdDays?: number;
  withdrawable?: boolean;
  note?: string;
  now?: number;
}

export interface RecordReferralRewardResult {
  created: boolean;
  reason:
    | 'ok'
    | 'ineligible_source'
    | 'invalid_amount'
    | 'no_referrer'
    | 'self_referral_blocked'
    | 'zero_reward'
    | 'duplicate_order';
  reward: ReferralRewardRecord | null;
}

export interface SettleDueReferralRewardsResult {
  settledCount: number;
  settledMicroCny: number;
  skippedCount: number;
  items: ReferralRewardRecord[];
}

export interface ReverseReferralRewardInput {
  sourceOrderId: string;
  reason?: string;
  now?: number;
}

export interface ReverseReferralRewardResult {
  reversed: boolean;
  reason: 'ok' | 'not_found' | 'already_reversed' | 'wallet_unavailable';
  action: 'none' | 'canceled_pending_hold' | 'reversed_settled_wallet';
  clawedBackMicroCny: number;
  reward: ReferralRewardRecord | null;
}

export interface UserReferralDashboardSummary {
  referralCode: string;
  referrerUserId: string | null;
  boundAt: number | null;
  referredUserCount: number;
  pendingMicroCny: number;
  settledMicroCny: number;
  reversedMicroCny: number;
  canceledMicroCny: number;
  totalEarnedMicroCny: number;
  rewards: ReferralRewardRecord[];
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
