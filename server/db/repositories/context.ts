import { LedgerRepository } from '../ledger-repo.js';
import type { FlashDatabase } from '../sqlite.js';
import type {
  ApiKeyRecord,
  ChannelRecord,
  ChannelSourceType,
  MemberRecord,
  MerchantLookupInfo,
  PreparedStmt,
  TodayKeyUsageCacheEntry,
  TodayMemberUsageCacheEntry,
} from './types.js';

export interface CachedUserMeta {
  role: 'operator' | 'user';
  status: 'active' | 'disabled';
  walletMemberId: string | null;
  allowedSourceTypes: ChannelSourceType[];
}

export class RepositoryContext {
  public static readonly TOUCH_PERSIST_INTERVAL_MS = 60_000;

  public readonly ledgerRepo: LedgerRepository;

  public cachedChannels: ChannelRecord[] | null = null;
  public cachedChannelsById: Map<string, ChannelRecord> | null = null;
  public cachedMembersById: Map<string, MemberRecord> | null = null;
  public cachedMembersVersion = 0;
  public cachedMerchantsById: Map<string, MerchantLookupInfo> | null = null;
  public cachedDisabledUserIds = new Set<string>();
  public cachedUserMetaById = new Map<string, CachedUserMeta>();
  public cachedBootstrapAdminUserId: string | null = null;
  public merchantCacheVersion = 0;

  public readonly cachedApiKeysByHash = new Map<string, ApiKeyRecord>();
  public readonly cachedApiKeysById = new Map<string, ApiKeyRecord>();
  public readonly lastUsedAtById = new Map<string, number>();
  public readonly lastPersistedTouchById = new Map<string, number>();
  public readonly todayUsageCache = new Map<string, TodayKeyUsageCacheEntry>();
  public readonly memberTodayUsageCache = new Map<
    string,
    TodayMemberUsageCacheEntry
  >();
  public logRevision = 1;
  public onWalletCharged: ((walletMemberId: string) => void) | null = null;
  public onWalletRecovered: ((walletMemberId: string) => void) | null = null;

  public stmtSelectApiKeyById: PreparedStmt | null = null;
  public stmtSelectApiKeyByHash: PreparedStmt | null = null;
  public stmtTouchApiKeyLastUsed: PreparedStmt | null = null;
  public stmtInsertRequestLog: PreparedStmt | null = null;
  public stmtUpdateApiKeyUsageDelta: PreparedStmt | null = null;
  public stmtUpdateMemberUsageDelta: PreparedStmt | null = null;
  public stmtUpdateMemberEarnedDelta: PreparedStmt | null = null;
  public stmtUpdateMerchantEarnedDelta: PreparedStmt | null = null;
  public stmtUpdateMerchantPendingDelta: PreparedStmt | null = null;
  public stmtInsertSettlementHold: PreparedStmt | null = null;
  public stmtListRecentErrorLogs: PreparedStmt | null = null;
  public stmtSelectMemberBudget: PreparedStmt | null = null;
  public stmtSelectKeyBudget: PreparedStmt | null = null;

  constructor(
    public readonly db: FlashDatabase,
    public readonly masterSecret: string,
  ) {
    this.ledgerRepo = new LedgerRepository(db);
  }

  public mergeLastUsedAt(
    id: string,
    dbLastUsedAt: number | null,
  ): number | null {
    const mem = this.lastUsedAtById.get(id);
    if (mem === undefined) return dbLastUsedAt;
    if (dbLastUsedAt === null) return mem;
    return Math.max(dbLastUsedAt, mem);
  }

  public cloneApiKey(k: ApiKeyRecord): ApiKeyRecord {
    return {
      ...k,
      allowedModels: [...k.allowedModels],
      allowedGroups: [...k.allowedGroups],
      allowedSourceTypes: [...k.allowedSourceTypes],
      allowedIps: [...(k.allowedIps ?? [])],
      modelAliases: { ...(k.modelAliases ?? {}) },
      lastUsedAt: this.mergeLastUsedAt(k.id, k.lastUsedAt),
    };
  }

  public invalidateCaches(): void {
    this.cachedChannels = null;
    this.cachedChannelsById = null;
    this.cachedMembersById = null;
    this.cachedMembersVersion = 0;
    this.cachedMerchantsById = null;
    this.cachedDisabledUserIds.clear();
    this.cachedUserMetaById.clear();
    this.cachedBootstrapAdminUserId = null;
    this.merchantCacheVersion = 0;
    this.cachedApiKeysByHash.clear();
    this.cachedApiKeysById.clear();
    this.todayUsageCache.clear();
    this.memberTodayUsageCache.clear();
    this.logRevision += 1;
  }
}
