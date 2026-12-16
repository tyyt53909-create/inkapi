import crypto from 'node:crypto';
import type { ChannelProtocol } from '../../core/presets.js';
import type { MerchantStatus } from '../identity-repo.js';
import type {
  ChannelRecord,
  ChannelSourceType,
  ChannelVerificationStatus,
  ChannelVisibility,
} from '../repositories.js';

// 32-char unambiguous alphabet (256 % 32 === 0 -> zero modulo bias)
const CHANNEL_INVITE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export type MerchantApplicationStatus = 'pending' | 'approved' | 'rejected';

export class MerchantPortalValidationError extends Error {
  constructor(
    message: string,
    public readonly code = 'invalid_request',
  ) {
    super(message);
    this.name = 'MerchantPortalValidationError';
  }
}

export class MerchantPortalForbiddenError extends Error {
  constructor(
    message: string,
    public readonly code = 'forbidden',
  ) {
    super(message);
    this.name = 'MerchantPortalForbiddenError';
  }
}

export class MerchantPortalNotFoundError extends Error {
  constructor(
    message: string,
    public readonly code = 'not_found',
  ) {
    super(message);
    this.name = 'MerchantPortalNotFoundError';
  }
}

export class MerchantPortalConflictError extends Error {
  constructor(
    message: string,
    public readonly code = 'conflict',
  ) {
    super(message);
    this.name = 'MerchantPortalConflictError';
  }
}

export class MerchantPortalGoneError extends Error {
  constructor(
    message: string,
    public readonly code = 'code_gone',
  ) {
    super(message);
    this.name = 'MerchantPortalGoneError';
  }
}

export interface MerchantApplicationView {
  id: string;
  userId: string;
  proposedName: string;
  intro: string;
  plannedSourceTypes: ChannelSourceType[];
  riskAcknowledged: boolean;
  status: MerchantApplicationStatus;
  reviewNote: string;
  createdMerchantId: string | null;
  createdAt: number;
  reviewedAt: number | null;
}

export interface AdminMerchantApplicationView extends MerchantApplicationView {
  applicantUsername?: string;
  reviewedByUsername?: string | null;
}

export function toUserMerchantApplicationView(
  app: AdminMerchantApplicationView,
): MerchantApplicationView {
  return {
    id: app.id,
    userId: app.userId,
    proposedName: app.proposedName,
    intro: app.intro,
    plannedSourceTypes: app.plannedSourceTypes,
    riskAcknowledged: app.riskAcknowledged,
    status: app.status,
    reviewNote: app.reviewNote,
    createdMerchantId: app.createdMerchantId,
    createdAt: app.createdAt,
    reviewedAt: app.reviewedAt,
  };
}

export interface ChannelTeamGrantView {
  id: string;
  channelId: string;
  targetType: 'user' | 'wallet';
  targetMasked: string;
  note: string;
  createdAt: number;
}

export interface ChannelInviteView {
  id: string;
  channelId: string;
  code: string;
  maxUses: number;
  usedCount: number;
  expiresAt: number | null;
  enabled: boolean;
  note: string;
  createdAt: number;
}

export interface UnlockedChannelAccessView {
  channelId: string;
  channelName: string;
  merchantName: string;
  sourceType: ChannelSourceType;
  visibility: 'team' | 'invite';
  isResale: boolean;
  grantType: 'team' | 'invite';
  grantedAt: number;
  models: string[];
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
  verificationStatus: ChannelVerificationStatus;
  visibility: ChannelVisibility;
}

export interface MerchantAnalyticsTrendPoint {
  date: string;
  requests: number;
  netEarningCny: number;
  grossCny: number;
}

export interface MerchantAnalyticsByChannelItem {
  channelId: string;
  channelName: string;
  isResale: boolean;
  requests: number;
  tokens: number;
  grossCny: number;
  netEarningCny: number;
  platformCommissionCny: number;
}

export interface MerchantAnalyticsByModelItem {
  model: string;
  requests: number;
  tokens: number;
  netEarningCny: number;
}

export interface MerchantOverviewAnalytics {
  days: number;
  totalRequests: number;
  totalTokens: number;
  grossCny: number;
  netEarningCny: number;
  platformCommissionCny: number;
  trend: MerchantAnalyticsTrendPoint[];
  byChannel: MerchantAnalyticsByChannelItem[];
  byModel: MerchantAnalyticsByModelItem[];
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

export type MerchantLeaderboardItem = MerchantLeaderboardItemView;

export function normalizeZero(val: number): number {
  return Object.is(val, -0) ? 0 : val;
}

export function isUniqueConstraintError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.toLowerCase().includes('unique constraint failed')
  );
}

export function safeParseJson<T>(
  raw: string | null | undefined,
  fallback: T,
): T {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function maskId(rawId: string): string {
  const clean = rawId.trim();
  if (!clean) return '***';
  const underscoreIdx = clean.indexOf('_');
  if (underscoreIdx > 0 && clean.length > underscoreIdx + 5) {
    return `${clean.slice(0, underscoreIdx + 5)}…`;
  }
  if (clean.length <= 6) {
    return `${clean.slice(0, 2)}***`;
  }
  return `${clean.slice(0, 6)}…`;
}

export function maskUsername(username: string): string {
  const clean = username.trim();
  if (!clean) return '***';
  if (clean.length <= 2) {
    return `${clean[0]}***`;
  }
  if (clean.length <= 4) {
    return `${clean[0]}***${clean[clean.length - 1]}`;
  }
  return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
}

export function maskIdentifier(
  targetType: 'user' | 'wallet',
  targetId: string,
  username?: string | null,
): string {
  if (targetType === 'wallet') {
    return `钱包 ${maskId(targetId)}`;
  }
  if (username && username.trim()) {
    return maskUsername(username);
  }
  return maskId(targetId);
}

export function generateChannelInviteCode(): string {
  const bytes = crypto.randomBytes(8);
  let p1 = '';
  let p2 = '';
  for (let i = 0; i < 4; i += 1) {
    p1 += CHANNEL_INVITE_ALPHABET[bytes[i]! & 31];
    p2 += CHANNEL_INVITE_ALPHABET[bytes[i + 4]! & 31];
  }
  return `CH-${p1}-${p2}`;
}

export function deriveChannelDisplayModels(
  ch: ChannelRecord,
  fallbackPublicModelId: string,
): string[] {
  if (ch.modelPatterns.length > 0) {
    return [...ch.modelPatterns];
  }
  const mapKeys = Object.keys(ch.modelMap ?? {});
  if (mapKeys.length > 0) {
    return mapKeys;
  }
  const up = ch.upstreamModel.trim();
  if (up && up !== '*') {
    return [up];
  }
  return [fallbackPublicModelId || 'deepseek-v4.1-flash'];
}
