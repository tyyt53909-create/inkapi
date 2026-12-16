import type { ChannelRuntimeSnapshot } from '../core/runtime-state.js';
import {
  buildCacheStats,
  type CacheStatsPayload,
} from '../core/cache-stats.js';
import type { FlashDatabase } from './sqlite.js';
import { ApiKeysRepo } from './repositories/api-keys-repo.js';
import { ChannelsRepo } from './repositories/channels-repo.js';
import { RepositoryContext } from './repositories/context.js';
import {
  LogsLedgerRepo,
  VALID_LOG_STATUS_GROUPS,
  escapeSqlLike,
  type LogStatusGroup,
  type MediaSettledRequestLogInput,
  type MediaSettledRequestResult,
  type QueryRequestLogsFilter,
  type QueryRequestLogsForExportFilter,
  type QueryUserRequestLogsFilter,
} from './repositories/logs-ledger-repo.js';
import { MembersRepo } from './repositories/members-repo.js';
import { StatsQueriesRepo } from './repositories/stats-queries.js';
import type {
  AdjustUsageInput,
  ApiKeyRecord,
  ChannelBillingSnapshot,
  ChannelRecord,
  ChannelSourceType,
  ChannelWindowUsage,
  CreateApiKeyInput,
  CreateChannelInput,
  CreateMemberInput,
  DesensitizedUserLogView,
  ListQuotaAdjustmentsOptions,
  MemberRecord,
  MerchantLookupInfo,
  PublicApiKeyView,
  PublicChannelView,
  PublicMemberView,
  QuotaAdjustmentRecord,
  RequestLogInput,
  RequestLogView,
  SubscriptionHydrationLogRow,
  UpdateApiKeyInput,
  UpdateChannelInput,
  UpdateMemberInput,
  UserUsageSummary,
} from './repositories/types.js';

export {
  InvalidChannelFieldError,
  InvalidUsageAdjustmentError,
  VALID_CHANNEL_HEALTH_STATUSES,
  VALID_CHANNEL_SOURCE_TYPES,
  VALID_CHANNEL_VISIBILITIES,
  VALID_CONCURRENCY_MODES,
  VALID_PROTECTION_PRESETS,
  VALID_SELF_HOSTED_ENGINE_TYPES,
  type AdjustUsageInput,
  type ApiKeyRecord,
  type AttemptTraceItem,
  type BillingHopLogRecord,
  type ChannelBillingHopSnapshot,
  type ChannelBillingSnapshot,
  type ChannelHealthStatus,
  type ChannelRecord,
  type ChannelSourceType,
  type ChannelVerificationStatus,
  type ChannelVisibility,
  type ChannelWindowUsage,
  type ConcurrencyMode,
  type CreateApiKeyInput,
  type CreateChannelInput,
  type CreateMemberInput,
  type DesensitizedUserLogView,
  type ListQuotaAdjustmentsOptions,
  type MemberRecord,
  type MerchantLookupInfo,
  type PartialSubscriptionProtectionPolicy,
  type ProtectionPreset,
  type PublicApiKeyView,
  type PublicChannelView,
  type PublicMemberView,
  type QuotaAdjustmentAction,
  type QuotaAdjustmentRecord,
  type QuotaAdjustmentTargetType,
  type RequestLogInput,
  type RequestLogView,
  type RequestOutcome,
  type SelfHostedEngineType,
  type SubscriptionHydrationLogRow,
  type SubscriptionProtectionPolicy,
  type SubscriptionProtectionWindows,
  type UpdateApiKeyInput,
  type UpdateChannelInput,
  type UpdateMemberInput,
  type UserUsageSummary,
} from './repositories/types.js';

export {
  cleanSourceTypeList,
  getWalletSpendable,
  getWalletSpendableMicro,
  getWalletThreeBucketsMicro,
  type WalletThreeBucketsMicro,
  normalizeSubscriptionProtectionPolicy,
  toMicroCnyInt,
} from './repositories/helpers.js';

export {
  VALID_LOG_STATUS_GROUPS,
  escapeSqlLike,
  type LogStatusGroup,
  type MediaSettledRequestLogInput,
  type MediaSettledRequestResult,
  type QueryRequestLogsFilter,
  type QueryRequestLogsForExportFilter,
  type QueryUserRequestLogsFilter,
};

export class FlashRepository {
  private readonly ctx: RepositoryContext;
  private readonly channelsRepo: ChannelsRepo;
  private readonly membersRepo: MembersRepo;
  private readonly apiKeysRepo: ApiKeysRepo;
  private readonly logsLedgerRepo: LogsLedgerRepo;
  private readonly statsQueries: StatsQueriesRepo;

  constructor(
    private readonly db: FlashDatabase,
    masterSecret: string,
  ) {
    this.ctx = new RepositoryContext(db, masterSecret);
    this.channelsRepo = new ChannelsRepo(this.ctx);
    this.membersRepo = new MembersRepo(this.ctx);
    this.apiKeysRepo = new ApiKeysRepo(this.ctx, this.membersRepo);
    this.logsLedgerRepo = new LogsLedgerRepo(
      this.ctx,
      this.channelsRepo,
      this.membersRepo,
      this.apiKeysRepo,
    );
    this.statsQueries = new StatsQueriesRepo(this.ctx);
    this.db.registerGroupCommitRollbackHandler(() => {
      this.invalidateCaches();
    });
  }

  public getDatabase(): FlashDatabase {
    return this.db;
  }

  public getLogRevision(): number {
    return this.ctx.logRevision;
  }

  public invalidateCaches(): void {
    this.ctx.invalidateCaches();
  }

  public setOnWalletCharged(
    listener: ((walletMemberId: string) => void) | null,
  ): void {
    this.ctx.onWalletCharged = listener;
  }

  public setOnWalletRecovered(
    listener: ((walletMemberId: string) => void) | null,
  ): void {
    this.ctx.onWalletRecovered = listener;
  }

  // --- Channels & Merchant/User Lookups ---

  public toPublicChannel(
    rec: ChannelRecord,
    extras?: {
      runtime?: ChannelRuntimeSnapshot;
      window5h?: ChannelWindowUsage;
    },
  ): PublicChannelView {
    return this.channelsRepo.toPublicChannel(rec, extras);
  }

  public listChannels(): ChannelRecord[] {
    return this.channelsRepo.listChannels();
  }

  public listChannelsReadonly(): ChannelRecord[] {
    return this.channelsRepo.listChannelsReadonly();
  }

  public getChannelById(id: string): ChannelRecord | undefined {
    return this.channelsRepo.getChannelById(id);
  }

  public getMerchantLookupById(
    merchantId: string,
  ): MerchantLookupInfo | undefined {
    return this.channelsRepo.getMerchantLookupById(merchantId);
  }

  public merchantExists(merchantId: string): boolean {
    return this.channelsRepo.merchantExists(merchantId);
  }

  public getMerchantOwnerUserId(merchantId: string): string | null {
    return this.channelsRepo.getMerchantOwnerUserId(merchantId);
  }

  public isMerchantActive(merchantId: string): boolean {
    return this.channelsRepo.isMerchantActive(merchantId);
  }

  public isMerchantPublicDepositEligible(merchantId: string): boolean {
    return this.channelsRepo.isMerchantPublicDepositEligible(merchantId);
  }

  public getUserWalletMemberId(
    userId: string | null | undefined,
  ): string | null {
    return this.channelsRepo.getUserWalletMemberId(userId);
  }

  public isUserDisabled(userId: string | null | undefined): boolean {
    return this.channelsRepo.isUserDisabled(userId);
  }

  public getKeyOwnerBlockReason(
    record: Pick<ApiKeyRecord, 'ownerUserId' | 'memberId'>,
  ): string | null {
    return this.channelsRepo.getKeyOwnerBlockReason(record);
  }

  public isUserOperator(userId: string | null | undefined): boolean {
    return this.channelsRepo.isUserOperator(userId);
  }

  public getUserAllowedSourceTypes(
    userId: string | null | undefined,
  ): ChannelSourceType[] {
    return this.channelsRepo.getUserAllowedSourceTypes(userId);
  }

  public getBootstrapAdminUserId(): string | null {
    return this.channelsRepo.getBootstrapAdminUserId();
  }

  public snapshotChannelBillingChain(
    channelsInChain: readonly ChannelRecord[],
  ): ChannelBillingSnapshot {
    return this.channelsRepo.snapshotChannelBillingChain(channelsInChain);
  }

  public snapshotChannelBilling(
    channel: ChannelRecord,
  ): ChannelBillingSnapshot {
    return this.channelsRepo.snapshotChannelBilling(channel);
  }

  public createChannel(input: CreateChannelInput): ChannelRecord {
    return this.channelsRepo.createChannel(input);
  }

  public updateChannel(
    id: string,
    input: UpdateChannelInput,
  ): ChannelRecord | undefined {
    return this.channelsRepo.updateChannel(id, input);
  }

  public pruneIdleRetiringKeys(channelId: string): number {
    return this.channelsRepo.pruneIdleRetiringKeys(channelId);
  }

  public quarantineChannel(
    id: string,
    reason: string,
    now = Date.now(),
  ): ChannelRecord | undefined {
    return this.channelsRepo.quarantineChannel(id, reason, now);
  }

  public unquarantineChannel(
    id: string,
    now = Date.now(),
  ): ChannelRecord | undefined {
    return this.channelsRepo.unquarantineChannel(id, now);
  }

  public listRecentSubscriptionLogsForHydration(
    sinceMs: number,
  ): SubscriptionHydrationLogRow[] {
    return this.channelsRepo.listRecentSubscriptionLogsForHydration(sinceMs);
  }

  public deleteChannel(id: string): boolean {
    return this.channelsRepo.deleteChannel(id);
  }

  public duplicateChannel(id: string): ChannelRecord | undefined {
    return this.channelsRepo.duplicateChannel(id);
  }

  public getChannelWindowUsageMap(
    windowMs = 5 * 60 * 60 * 1000,
    now = Date.now(),
  ): Map<string, ChannelWindowUsage> {
    return this.channelsRepo.getChannelWindowUsageMap(windowMs, now);
  }

  // --- Members ---

  public listMembers(): MemberRecord[] {
    return this.membersRepo.listMembers();
  }

  public getMemberById(id: string): MemberRecord | undefined {
    return this.membersRepo.getMemberById(id);
  }

  public getMemberByName(name: string): MemberRecord | undefined {
    return this.membersRepo.getMemberByName(name);
  }

  public createMember(input: CreateMemberInput): MemberRecord {
    return this.membersRepo.createMember(input);
  }

  public updateMember(
    id: string,
    input: UpdateMemberInput,
    options?: { pendingCostCny?: number; actorUserId?: string | null },
  ): MemberRecord | undefined {
    return this.membersRepo.updateMember(id, input, options);
  }

  public deleteMember(id: string): boolean {
    return this.membersRepo.deleteMember(id);
  }

  public listQuotaAdjustments(
    options?: ListQuotaAdjustmentsOptions,
  ): QuotaAdjustmentRecord[] {
    return this.membersRepo.listQuotaAdjustments(options);
  }

  public adjustMemberUsageWithRecord(
    id: string,
    input: AdjustUsageInput,
    options?: { pendingCostCny?: number },
  ):
    | { member: MemberRecord; adjustment: QuotaAdjustmentRecord | null }
    | undefined {
    return this.membersRepo.adjustMemberUsageWithRecord(id, input, options);
  }

  public adjustMemberUsage(
    id: string,
    input: AdjustUsageInput,
  ): MemberRecord | undefined {
    return this.membersRepo.adjustMemberUsage(id, input);
  }

  public creditWalletInTransaction(
    params: Parameters<MembersRepo['creditWalletInTransaction']>[0],
  ): MemberRecord {
    return this.membersRepo.creditWalletInTransaction(params);
  }

  public getMemberTodayEstimatedCost(
    memberId: string,
    now = Date.now(),
  ): {
    estimatedCostCny: number;
    paygCostCny: number;
    tokens: number;
    requests: number;
  } {
    return this.membersRepo.getMemberTodayEstimatedCost(memberId, now);
  }

  public listMembersWithUsage(now = Date.now()): PublicMemberView[] {
    return this.membersRepo.listMembersWithUsage(now);
  }

  public getMemberWithUsageById(
    id: string,
    now = Date.now(),
  ): PublicMemberView | undefined {
    return this.membersRepo.getMemberWithUsageById(id, now);
  }

  public getMemberCacheStats(
    memberId: string,
    days: 7 | 30,
    now = Date.now(),
  ): CacheStatsPayload {
    return buildCacheStats({
      db: this.db,
      scope: { kind: 'member', memberId },
      days,
      now,
    });
  }

  // --- API Keys ---

  public createApiKey(input: CreateApiKeyInput): {
    record: ApiKeyRecord;
    plaintextKey: string;
  } {
    return this.apiKeysRepo.createApiKey(input);
  }

  public getApiKeyById(id: string): ApiKeyRecord | undefined {
    return this.apiKeysRepo.getApiKeyById(id);
  }

  public getApiKeyByIdReadonly(id: string): ApiKeyRecord | undefined {
    return this.apiKeysRepo.getApiKeyByIdCached(id);
  }

  public verifyClientApiKey(rawToken: string): ApiKeyRecord | undefined {
    return this.apiKeysRepo.verifyClientApiKey(rawToken);
  }

  public verifyClientApiKeyReadonly(rawToken: string): ApiKeyRecord | undefined {
    return this.apiKeysRepo.verifyClientApiKeyReadonly(rawToken);
  }

  public touchApiKeyUsage(id: string, now = Date.now()): void {
    return this.apiKeysRepo.touchApiKeyUsage(id, now);
  }

  public getApiKeyTodayTokens(id: string, now = Date.now()): number {
    return this.apiKeysRepo.getApiKeyTodayTokens(id, now);
  }

  public getApiKeyTodayEstimatedCost(
    id: string,
    now = Date.now(),
  ): { estimatedCostCny: number; paygCostCny: number } {
    return this.apiKeysRepo.getApiKeyTodayEstimatedCost(id, now);
  }

  public getApiKeyTodayCostMap(
    now = Date.now(),
  ): Map<string, { estimatedCostCny: number; paygCostCny: number }> {
    return this.apiKeysRepo.getApiKeyTodayCostMap(now);
  }

  public listApiKeysWithUsage(
    now = Date.now(),
    options?: { includeCache?: boolean; ownerUserId?: string | null },
  ): PublicApiKeyView[] {
    return this.apiKeysRepo.listApiKeysWithUsage(now, options);
  }

  public getApiKeyWithUsageById(
    id: string,
    now = Date.now(),
  ): PublicApiKeyView | undefined {
    return this.apiKeysRepo.getApiKeyWithUsageById(id, now);
  }

  public getApiKeyCacheStats(
    keyId: string,
    days: 7 | 30,
    now = Date.now(),
  ): CacheStatsPayload {
    return buildCacheStats({
      db: this.db,
      scope: { kind: 'key', keyId },
      days,
      now,
    });
  }

  public getOwnerCacheStats(
    ownerUserId: string,
    days: 7 | 30,
    now = Date.now(),
  ): CacheStatsPayload {
    return buildCacheStats({
      db: this.db,
      scope: { kind: 'owner', ownerUserId },
      days,
      now,
    });
  }

  public updateApiKey(
    id: string,
    input: UpdateApiKeyInput,
  ): ApiKeyRecord | undefined {
    return this.apiKeysRepo.updateApiKey(id, input);
  }

  public adjustApiKeyUsageWithRecord(
    id: string,
    input: AdjustUsageInput,
  ):
    | { apiKey: ApiKeyRecord; adjustment: QuotaAdjustmentRecord | null }
    | undefined {
    return this.apiKeysRepo.adjustApiKeyUsageWithRecord(id, input);
  }

  public adjustApiKeyUsage(
    id: string,
    input: AdjustUsageInput,
  ): ApiKeyRecord | undefined {
    return this.apiKeysRepo.adjustApiKeyUsage(id, input);
  }

  public deleteApiKey(id: string): boolean {
    return this.apiKeysRepo.deleteApiKey(id);
  }

  public countApiKeysByOwner(ownerUserId: string): number {
    return this.apiKeysRepo.countApiKeysByOwner(ownerUserId);
  }

  public getApiKeyByIdAndOwner(
    id: string,
    ownerUserId: string,
  ): ApiKeyRecord | undefined {
    return this.apiKeysRepo.getApiKeyByIdAndOwner(id, ownerUserId);
  }

  public listApiKeysWithUsageByOwner(
    ownerUserId: string,
    now = Date.now(),
    options?: { includeCache?: boolean },
  ): PublicApiKeyView[] {
    return this.apiKeysRepo.listApiKeysWithUsageByOwner(
      ownerUserId,
      now,
      options,
    );
  }

  public deleteApiKeyByOwner(id: string, ownerUserId: string): boolean {
    return this.apiKeysRepo.deleteApiKeyByOwner(id, ownerUserId);
  }

  public rotateApiKeySecret(id: string):
    | {
        record: ApiKeyRecord;
        plaintextKey: string;
        previousKeyPrefix: string;
      }
    | undefined {
    return this.apiKeysRepo.rotateApiKeySecret(id);
  }

  public rotateApiKeySecretByOwner(
    id: string,
    ownerUserId: string,
  ):
    | {
        record: ApiKeyRecord;
        plaintextKey: string;
        previousKeyPrefix: string;
      }
    | undefined {
    return this.apiKeysRepo.rotateApiKeySecretByOwner(id, ownerUserId);
  }

  public getUserUsageSummary(
    ownerUserId: string,
    now = Date.now(),
    walletMemberId?: string | null,
  ): UserUsageSummary {
    return this.apiKeysRepo.getUserUsageSummary(
      ownerUserId,
      now,
      walletMemberId,
    );
  }

  // --- Request Logs & Ledger ---

  public insertRequestLog(input: RequestLogInput): string {
    return this.logsLedgerRepo.insertRequestLog(input);
  }

  public recordSettledMediaRequestInTx(
    input: MediaSettledRequestLogInput,
  ): MediaSettledRequestResult {
    return this.logsLedgerRepo.recordSettledMediaRequestInTx(input);
  }

  public invalidateUsageCachesAfterExternalTx(): void {
    this.logsLedgerRepo.invalidateUsageCachesAfterExternalTx();
  }

  public queryRequestLogs(
    filter: QueryRequestLogsFilter = {},
  ): { items: RequestLogView[]; total: number } {
    return this.logsLedgerRepo.queryRequestLogs(filter);
  }

  public queryUserRequestLogs(
    ownerUserId: string,
    filter: QueryUserRequestLogsFilter = {},
  ): { items: DesensitizedUserLogView[]; total: number } {
    return this.logsLedgerRepo.queryUserRequestLogs(ownerUserId, filter);
  }

  public listRecentErrorLogs(limit = 5): RequestLogView[] {
    return this.statsQueries.listRecentErrorLogs(limit);
  }

  public queryRequestLogsForExport(
    filter: QueryRequestLogsForExportFilter = {},
  ): Array<
    RequestLogView & {
      channelTier: number | null;
      channelSourceType: string | null;
      requestUnits: number;
    }
  > {
    return this.logsLedgerRepo.queryRequestLogsForExport(filter);
  }

  public recordTokenInflationStrike(opts: {
    channelId: string;
    merchantId: string;
    requestId: string;
    now?: number;
  }): { struck: boolean; hourlyCount: number; alreadyPenalized: boolean } {
    return this.logsLedgerRepo.recordTokenInflationStrike(opts);
  }

  public pruneLogsOlderThan(days: number): number {
    return this.logsLedgerRepo.pruneLogsOlderThan(days);
  }

  public async pruneLogsOlderThanBatched(
    retentionDays: number,
    now = Date.now(),
    batchSize = 2000,
  ): Promise<number> {
    return this.logsLedgerRepo.pruneLogsOlderThanBatched(
      retentionDays,
      now,
      batchSize,
    );
  }
}
