import type { ChannelSourceType } from './repositories.js';

export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SESSION_TOUCH_THROTTLE_MS = 5 * 60 * 1000;

export type UserRole = 'operator' | 'user';
export type UserStatus = 'active' | 'disabled';
export type MerchantStatus = 'active' | 'suspended';

export const VALID_USER_ROLES = new Set<UserRole>(['operator', 'user']);
export const VALID_USER_STATUSES = new Set<UserStatus>(['active', 'disabled']);
export const VALID_MERCHANT_STATUSES = new Set<MerchantStatus>([
  'active',
  'suspended',
]);

export class IdentityValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdentityValidationError';
  }
}

export class IdentityConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdentityConflictError';
  }
}

export class ProtectedResourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtectedResourceError';
  }
}

export interface UserRecord {
  id: string;
  username: string;
  displayName: string;
  passwordHash: string;
  role: UserRole;
  status: UserStatus;
  walletMemberId: string | null;
  allowedSourceTypes: ChannelSourceType[];
  mustChangePassword: boolean;
  email: string | null;
  emailVerifiedAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number | null;
}

export interface PublicUserView {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  walletMemberId: string | null;
  allowedSourceTypes: ChannelSourceType[];
  mustChangePassword: boolean;
  email: string | null;
  emailVerifiedAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number | null;
}

export interface CreateUserInput {
  username: string;
  displayName?: string;
  password?: string;
  passwordHash?: string;
  role?: UserRole;
  status?: UserStatus;
  walletMemberId?: string | null;
  allowedSourceTypes?: ChannelSourceType[];
  mustChangePassword?: boolean;
}

export interface UpdateUserInput {
  displayName?: string;
  role?: UserRole;
  status?: UserStatus;
  walletMemberId?: string | null;
  allowedSourceTypes?: ChannelSourceType[];
  mustChangePassword?: boolean;
  lastLoginAt?: number | null;
}

export interface ListUsersFilter {
  role?: UserRole;
  status?: UserStatus;
  q?: string;
}

export interface SessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
  ip: string;
  userAgent: string;
}

export interface CreateSessionInput {
  userId: string;
  ttlMs?: number;
  ip?: string;
  userAgent?: string;
  now?: number;
}

export interface TouchSessionOptions {
  now?: number;
  ttlMs?: number;
  slideExpiry?: boolean;
  throttleMs?: number;
}
