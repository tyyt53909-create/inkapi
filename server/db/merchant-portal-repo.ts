import {
  MAX_BILLING_CHAIN_HOPS,
  resolveResaleChain,
  type ResaleChainAccessChecker,
  type ResaleChainErrorCode,
  type ResaleChainMerchantInfo,
  type ResaleChainResult,
} from '../core/resale-chain.js';
import { IdentityRepository, type MerchantRecord } from './identity-repo.js';
import {
  cleanSourceTypeList,
  type ChannelRecord,
  type ChannelSourceType,
  type FlashRepository,
} from './repositories.js';
import type { FlashDatabase } from './sqlite.js';
import { ChannelAccessInvitesRepo } from './merchant-portal/access-invites-repo.js';
import { MerchantAnalyticsResaleRepo } from './merchant-portal/analytics-resale-repo.js';
import { MerchantApplicationsRepo } from './merchant-portal/applications-repo.js';
import type {
  AdminMerchantApplicationView,
  ChannelInviteView,
  ChannelTeamGrantView,
  MerchantApplicationStatus,
  MerchantApplicationView,
  MerchantLeaderboardItemView,
  MerchantOverviewAnalytics,
  ResaleCatalogItemView,
  UnlockedChannelAccessView,
} from './merchant-portal/types.js';

export {
  MAX_BILLING_CHAIN_HOPS,
  resolveResaleChain,
  type ResaleChainAccessChecker,
  type ResaleChainErrorCode,
  type ResaleChainMerchantInfo,
  type ResaleChainResult,
};

export {
  MerchantPortalConflictError,
  MerchantPortalForbiddenError,
  MerchantPortalGoneError,
  MerchantPortalNotFoundError,
  MerchantPortalValidationError,
  deriveChannelDisplayModels,
  maskId,
  maskIdentifier,
  maskUsername,
  toUserMerchantApplicationView,
  type AdminMerchantApplicationView,
  type ChannelInviteView,
  type ChannelTeamGrantView,
  type MerchantAnalyticsByChannelItem,
  type MerchantAnalyticsByModelItem,
  type MerchantAnalyticsTrendPoint,
  type MerchantApplicationStatus,
  type MerchantApplicationView,
  type MerchantLeaderboardItem,
  type MerchantLeaderboardItemView,
  type MerchantOverviewAnalytics,
  type ResaleCatalogItemView,
  type UnlockedChannelAccessView,
} from './merchant-portal/types.js';

export class MerchantPortalRepository {
  private readonly identity: IdentityRepository;
  private readonly applicationsRepo: MerchantApplicationsRepo;
  private readonly accessRepo: ChannelAccessInvitesRepo;
  private readonly analyticsResaleRepo: MerchantAnalyticsResaleRepo;

  constructor(
    private readonly db: FlashDatabase,
    identity?: IdentityRepository,
  ) {
    this.identity = identity ?? new IdentityRepository(db);
    this.applicationsRepo = new MerchantApplicationsRepo(db, this.identity);
    this.accessRepo = new ChannelAccessInvitesRepo(db, this.identity);
    this.analyticsResaleRepo = new MerchantAnalyticsResaleRepo(
      db,
      this.identity,
      this.accessRepo,
    );
  }

  public getFeatureFlags() {
    return this.db.getSystemSettingsReadonly().featureFlags;
  }

  // --- 1. Merchant Applications ---

  public getApplicationById(id: string): AdminMerchantApplicationView | null {
    return this.applicationsRepo.getApplicationById(id);
  }

  public getLatestApplicationByUser(
    userId: string,
  ): MerchantApplicationView | null {
    return this.applicationsRepo.getLatestApplicationByUser(userId);
  }

  public listApplications(filter?: {
    status?: MerchantApplicationStatus | 'all';
    limit?: number;
    offset?: number;
  }): { items: AdminMerchantApplicationView[]; pendingCount: number } {
    return this.applicationsRepo.listApplications(filter);
  }

  public submitApplication(params: {
    userId: string;
    proposedName: string;
    intro?: string;
    plannedSourceTypes?: ChannelSourceType[];
    riskAcknowledged?: boolean;
    now?: number;
  }): {
    application: MerchantApplicationView;
    merchant: MerchantRecord | null;
    autoApproved: boolean;
  } {
    return this.applicationsRepo.submitApplication(params);
  }

  public approveApplication(params: {
    id: string;
    reviewedByUserId: string;
    commissionRate?: number | null;
    requiredDepositCny?: number;
    reviewNote?: string;
    now?: number;
  }): { application: AdminMerchantApplicationView; merchant: MerchantRecord } {
    return this.applicationsRepo.approveApplication(params);
  }

  public rejectApplication(params: {
    id: string;
    reviewedByUserId: string;
    reviewNote?: string;
    now?: number;
  }): AdminMerchantApplicationView {
    return this.applicationsRepo.rejectApplication(params);
  }

  // --- 2. Team Grants & Channel Invites ---

  public hasChannelTeamAccess(
    channelId: string,
    userId: string | null | undefined,
    walletMemberId: string | null | undefined,
  ): boolean {
    return this.accessRepo.hasChannelTeamAccess(
      channelId,
      userId,
      walletMemberId,
    );
  }

  public hasChannelInviteAccess(
    channelId: string,
    userId: string | null | undefined,
    walletMemberId: string | null | undefined,
  ): boolean {
    return this.accessRepo.hasChannelInviteAccess(
      channelId,
      userId,
      walletMemberId,
    );
  }

  public hasChannelTeamOrInviteAccess(
    channelId: string,
    userId: string | null | undefined,
    walletMemberId: string | null | undefined,
  ): boolean {
    return this.accessRepo.hasChannelTeamOrInviteAccess(
      channelId,
      userId,
      walletMemberId,
    );
  }

  public hasChannelVisibilityAccessForResale(
    channel: Pick<ChannelRecord, 'id' | 'visibility'>,
    userId: string | null | undefined,
    walletMemberId: string | null | undefined,
  ): boolean {
    return this.accessRepo.hasChannelVisibilityAccessForResale(
      channel,
      userId,
      walletMemberId,
    );
  }

  public listChannelAccess(channelId: string): {
    teamGrants: ChannelTeamGrantView[];
    invites: ChannelInviteView[];
  } {
    return this.accessRepo.listChannelAccess(channelId);
  }

  public addTeamGrant(
    channelId: string,
    targetIdentifier: string,
    grantedByUserId: string,
    note = '',
    now = Date.now(),
  ): ChannelTeamGrantView {
    return this.accessRepo.addTeamGrant(
      channelId,
      targetIdentifier,
      grantedByUserId,
      note,
      now,
    );
  }

  public removeTeamGrant(channelId: string, grantId: string): boolean {
    return this.accessRepo.removeTeamGrant(channelId, grantId);
  }

  public createChannelInvites(
    channelId: string,
    merchantId: string,
    opts?: {
      count?: number;
      maxUses?: number;
      expiresInDays?: number | null;
      expiresAt?: number | null;
      note?: string;
      now?: number;
    },
  ): ChannelInviteView[] {
    return this.accessRepo.createChannelInvites(channelId, merchantId, opts);
  }

  public updateChannelInvite(
    channelId: string,
    inviteId: string,
    opts: { enabled: boolean },
  ): ChannelInviteView | undefined {
    return this.accessRepo.updateChannelInvite(channelId, inviteId, opts);
  }

  public deleteChannelInvite(channelId: string, inviteId: string): boolean {
    return this.accessRepo.deleteChannelInvite(channelId, inviteId);
  }

  public redeemChannelInvite(
    rawCode: string,
    userId: string,
    walletMemberId: string | null,
    repo: FlashRepository,
    now = Date.now(),
  ): UnlockedChannelAccessView {
    return this.accessRepo.redeemChannelInvite(
      rawCode,
      userId,
      walletMemberId,
      repo,
      now,
    );
  }

  public listUserUnlockedChannels(
    userId: string,
    walletMemberId: string | null,
    repo: FlashRepository,
  ): UnlockedChannelAccessView[] {
    return this.accessRepo.listUserUnlockedChannels(
      userId,
      walletMemberId,
      repo,
    );
  }

  // --- 3. Resale Chain & Analytics ---

  public buildMerchantLookupFn(
    repo: FlashRepository,
  ): (merchantId: string) => ResaleChainMerchantInfo | undefined {
    return this.analyticsResaleRepo.buildMerchantLookupFn(repo);
  }

  public resolveChannelChain(
    entryChannel: ChannelRecord,
    channelsById: ReadonlyMap<string, ChannelRecord>,
    repo: FlashRepository,
    opts?: {
      skipEntryEnabledCheck?: boolean;
      skipEntryActiveCheck?: boolean;
    },
  ): ResaleChainResult {
    return this.analyticsResaleRepo.resolveChannelChain(
      entryChannel,
      channelsById,
      repo,
      opts,
    );
  }

  public validateChannelResaleMutation(params: {
    candidateChannel: ChannelRecord;
    repo: FlashRepository;
  }): ResaleChainResult {
    return this.analyticsResaleRepo.validateChannelResaleMutation(params);
  }

  public listResaleCatalogForMerchant(
    merchantId: string,
    repo: FlashRepository,
  ): ResaleCatalogItemView[] {
    return this.analyticsResaleRepo.listResaleCatalogForMerchant(
      merchantId,
      repo,
    );
  }

  public getMerchantOverviewAnalytics(
    merchantId: string,
    days: 7 | 30 = 7,
    now = Date.now(),
  ): MerchantOverviewAnalytics {
    return this.analyticsResaleRepo.getMerchantOverviewAnalytics(
      merchantId,
      days,
      now,
    );
  }

  public getMerchantsLeaderboard(
    days: 7 | 30 = 7,
    now = Date.now(),
  ): MerchantLeaderboardItemView[] {
    return this.analyticsResaleRepo.getMerchantsLeaderboard(days, now);
  }
}

const merchantPortalRepoByDb = new WeakMap<
  FlashDatabase,
  MerchantPortalRepository
>();

export function getMerchantPortalRepository(
  db: FlashDatabase,
  provided?: MerchantPortalRepository,
): MerchantPortalRepository {
  if (provided) return provided;
  let cached = merchantPortalRepoByDb.get(db);
  if (!cached) {
    cached = new MerchantPortalRepository(db);
    merchantPortalRepoByDb.set(db, cached);
  }
  return cached;
}

export { cleanSourceTypeList };
