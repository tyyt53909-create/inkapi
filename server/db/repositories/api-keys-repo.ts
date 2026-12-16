import crypto from 'node:crypto';
import { roundMicroCny } from '../../core/billing-chain.js';
import {
  buildCacheStats,
  computeCacheHitRate,
  loadCacheSparklines,
} from '../../core/cache-stats.js';
import { parseAndValidateIpAllowlist } from '../../core/key-pool-and-ip.js';
import { parseAndValidateModelAliases } from '../../core/model-aliases.js';
import { roundCny } from '../../core/pricing.js';
import { SUBSCRIPTION_POOL_ACCOUNT_ID } from '../../core/subscriptions/dual-track-billing.js';
import { getBeijingDayStartMs } from '../../core/time.js';
import { generateClientApiKey, hashToken } from '../crypto.js';
import { toPlainArray, toPlainObject } from '../sqlite.js';
import { RepositoryContext } from './context.js';
import {
  buildQuotaAdjustmentRecord,
  cleanKeyScopeList,
  cleanSourceTypeList,
  cleanStringList,
  insertQuotaAdjustmentRow,
  mapApiKeyRow,
  normalizePriceMultiplier,
  normalizeZero,
  resolveLoggedRowCost,
} from './helpers.js';
import type { MembersRepo } from './members-repo.js';
import {
  InvalidUsageAdjustmentError,
  type AdjustUsageInput,
  type ApiKeyRecord,
  type ApiKeyRow,
  type CreateApiKeyInput,
  type PublicApiKeyView,
  type QuotaAdjustmentRecord,
  type TodayKeyUsageCacheEntry,
  type UpdateApiKeyInput,
  type UserConsumptionBreakdown,
  type UserConsumptionBucket,
  type UserUsageSummary,
} from './types.js';

export class ApiKeysRepo {
  private readonly rawTokenHashCache = new Map<string, string>();
  private static readonly MAX_TOKEN_HASH_CACHE = 512;

  constructor(
    private readonly ctx: RepositoryContext,
    private readonly membersRepo: MembersRepo,
  ) {}

  private mapRow(row: ApiKeyRow): ApiKeyRecord {
    return mapApiKeyRow(row, (id, ts) => this.ctx.mergeLastUsedAt(id, ts));
  }

  public createApiKey(input: CreateApiKeyInput): {
    record: ApiKeyRecord;
    plaintextKey: string;
  } {
    const id = `key_${crypto.randomBytes(6).toString('hex')}`;
    const generated = generateClientApiKey();
    const now = Date.now();
    const cleanAllowed = cleanStringList(input.allowedModels);
    const cleanGroups = cleanStringList(input.allowedGroups);
    const cleanSourceTypes = cleanSourceTypeList(input.allowedSourceTypes);
    const cleanAllowedIps = parseAndValidateIpAllowlist(input.allowedIps);
    const cleanModelAliases = parseAndValidateModelAliases(input.modelAliases);
    const cleanScopes = cleanKeyScopeList(input.scopes);
    const memberId = input.memberId ? input.memberId.trim() || null : null;
    const ownerUserId = input.ownerUserId
      ? input.ownerUserId.trim() || null
      : null;
    const orgId = input.orgId ? input.orgId.trim() || null : null;
    const orgProjectId = input.orgProjectId
      ? input.orgProjectId.trim() || null
      : null;
    const priceMultiplier = normalizePriceMultiplier(input.priceMultiplier);
    const exposeUpstreamQuota =
      input.exposeUpstreamQuota !== undefined
        ? input.exposeUpstreamQuota
        : this.ctx.db.getSystemSettings().relayQuota.exposeUpstreamPoolByDefault;

    this.ctx.db.raw
      .prepare(
        `INSERT INTO api_keys (
          id, name, key_hash, key_prefix, enabled, member_id, owner_user_id,
          org_id, org_project_id,
          daily_token_soft_limit, daily_cost_soft_limit_cny, total_cost_limit_cny,
          monthly_cost_limit_cny,
          enforce_daily_token_limit, enforce_daily_cost_limit, enforce_total_cost_limit,
          enforce_monthly_cost_limit, scopes_json,
          used_cost_cny, used_tokens, used_requests,
          price_multiplier, expires_at,
          max_concurrency, rpm_limit, tpm_limit, allowed_models_json, allowed_groups_json, allowed_source_types_json, allowed_ips_json, model_aliases_json,
          expose_upstream_quota, last_used_at, created_at
        ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        generated.keyHash,
        generated.keyPrefix,
        memberId,
        ownerUserId,
        orgId,
        orgProjectId,
        input.dailyTokenSoftLimit ?? null,
        input.dailyCostSoftLimitCny ?? null,
        input.totalCostLimitCny ?? null,
        input.monthlyCostLimitCny ?? null,
        input.enforceDailyTokenLimit ? 1 : 0,
        input.enforceDailyCostLimit ? 1 : 0,
        input.enforceTotalCostLimit ? 1 : 0,
        input.enforceMonthlyCostLimit ? 1 : 0,
        JSON.stringify(cleanScopes),
        priceMultiplier,
        input.expiresAt ?? null,
        input.maxConcurrency ?? null,
        input.rpmLimit ?? null,
        input.tpmLimit ?? null,
        JSON.stringify(cleanAllowed),
        JSON.stringify(cleanGroups),
        JSON.stringify(cleanSourceTypes),
        JSON.stringify(cleanAllowedIps),
        JSON.stringify(cleanModelAliases),
        exposeUpstreamQuota ? 1 : 0,
        now,
      );

    this.ctx.cachedApiKeysByHash.clear();
    this.ctx.cachedApiKeysById.clear();
    if (memberId) {
      this.ctx.memberTodayUsageCache.delete(memberId);
    }
    this.ctx.logRevision += 1;
    return {
      record: this.getApiKeyById(id)!,
      plaintextKey: generated.plaintext,
    };
  }

  public getApiKeyByIdCached(id: string): ApiKeyRecord | undefined {
    const cached = this.ctx.cachedApiKeysById.get(id);
    if (cached) return cached;
    if (!this.ctx.stmtSelectApiKeyById) {
      this.ctx.stmtSelectApiKeyById = this.ctx.db.raw.prepare(
        'SELECT * FROM api_keys WHERE id = ?',
      );
    }
    const row = toPlainObject(
      this.ctx.stmtSelectApiKeyById.get(id) as ApiKeyRow | undefined,
    );
    if (!row) return undefined;
    const record = this.mapRow(row);
    this.ctx.cachedApiKeysById.set(record.id, record);
    this.ctx.cachedApiKeysByHash.set(record.keyHash, record);
    return record;
  }

  public getApiKeyById(id: string): ApiKeyRecord | undefined {
    const found = this.getApiKeyByIdCached(id);
    return found ? this.ctx.cloneApiKey(found) : undefined;
  }

  public verifyClientApiKeyReadonly(rawToken: string): ApiKeyRecord | undefined {
    const trimmed = rawToken.trim();
    if (!trimmed) return undefined;
    let keyHash = this.rawTokenHashCache.get(trimmed);
    if (!keyHash) {
      keyHash = hashToken(trimmed);
      if (this.rawTokenHashCache.size >= ApiKeysRepo.MAX_TOKEN_HASH_CACHE) {
        const oldest = this.rawTokenHashCache.keys().next().value;
        if (oldest !== undefined) this.rawTokenHashCache.delete(oldest);
      }
      this.rawTokenHashCache.set(trimmed, keyHash);
    }
    let record = this.ctx.cachedApiKeysByHash.get(keyHash);
    if (!record) {
      if (!this.ctx.stmtSelectApiKeyByHash) {
        this.ctx.stmtSelectApiKeyByHash = this.ctx.db.raw.prepare(
          'SELECT * FROM api_keys WHERE key_hash = ?',
        );
      }
      const row = toPlainObject(
        this.ctx.stmtSelectApiKeyByHash.get(keyHash) as ApiKeyRow | undefined,
      );
      if (!row) return undefined;
      record = this.mapRow(row);
      this.ctx.cachedApiKeysByHash.set(keyHash, record);
      this.ctx.cachedApiKeysById.set(record.id, record);
    }
    if (!record.enabled) return undefined;
    return record;
  }

  public verifyClientApiKey(rawToken: string): ApiKeyRecord | undefined {
    const record = this.verifyClientApiKeyReadonly(rawToken);
    return record ? this.ctx.cloneApiKey(record) : undefined;
  }

  public touchApiKeyUsage(id: string, now = Date.now()): void {
    const prevMem = this.ctx.lastUsedAtById.get(id) ?? 0;
    if (now > prevMem) {
      this.ctx.lastUsedAtById.set(id, now);
    }
    const lastPersisted = this.ctx.lastPersistedTouchById.get(id);
    if (
      lastPersisted === undefined ||
      now - lastPersisted >= RepositoryContext.TOUCH_PERSIST_INTERVAL_MS
    ) {
      this.ctx.lastPersistedTouchById.set(id, now);
      if (!this.ctx.stmtTouchApiKeyLastUsed) {
        this.ctx.stmtTouchApiKeyLastUsed = this.ctx.db.raw.prepare(
          'UPDATE api_keys SET last_used_at = ? WHERE id = ?',
        );
      }
      this.ctx.stmtTouchApiKeyLastUsed.run(now, id);
    }
  }

  private getOrLoadTodayUsage(
    id: string,
    now = Date.now(),
  ): TodayKeyUsageCacheEntry {
    const dayStartMs = getBeijingDayStartMs(now);
    const settingsVersion = this.ctx.db.getSettingsVersion();
    const cached = this.ctx.todayUsageCache.get(id);
    if (
      cached &&
      cached.dayStartMs === dayStartMs &&
      cached.settingsVersion === settingsVersion
    ) {
      return cached;
    }

    const aggRow = this.ctx.db.raw
      .prepare(
        `SELECT
          COALESCE(SUM(l.input_tokens + l.output_tokens), 0) AS today_tokens,
          COALESCE(SUM(CASE
            WHEN l.cost_cny > 0
              AND (
                l.outcome IN ('success', 'failover_success')
                OR l.outcome IN ('client_aborted', 'stream_interrupted')
              )
            THEN l.cost_cny
            ELSE 0
          END), 0) AS locked_estimated_cost,
          COALESCE(SUM(CASE
            WHEN l.cost_cny > 0
              AND COALESCE(c.source_type, 'official_payg') NOT IN ('subscription_relay', 'self_hosted')
              AND (
                l.outcome IN ('success', 'failover_success')
                OR l.outcome IN ('client_aborted', 'stream_interrupted')
              )
            THEN l.cost_cny
            ELSE 0
          END), 0) AS locked_payg_cost,
          COALESCE(SUM(CASE
            WHEN l.cost_cny <= 0
              AND l.byok_channel_id IS NULL
              AND l.outcome IN ('success', 'failover_success')
              AND (l.input_tokens > 0 OR l.output_tokens > 0)
            THEN 1
            ELSE 0
          END), 0) AS fallback_count
         FROM request_logs l
         LEFT JOIN channels c ON c.id = l.channel_id
         WHERE l.api_key_id = ? AND l.created_at >= ?`,
      )
      .get(id, dayStartMs) as
      | {
          today_tokens: number;
          locked_estimated_cost: number;
          locked_payg_cost: number;
          fallback_count: number;
        }
      | undefined;

    let estimated = Number(aggRow?.locked_estimated_cost ?? 0);
    let payg = Number(aggRow?.locked_payg_cost ?? 0);

    if (Number(aggRow?.fallback_count ?? 0) > 0) {
      const rules = this.ctx.db.getSystemSettings().modelPricing;
      const fallbackRows = toPlainArray(
        this.ctx.db.raw
          .prepare(
            `SELECT
              l.created_at,
              l.input_tokens,
              l.cache_read_tokens,
              l.cache_write_tokens,
              l.output_tokens,
              l.request_model,
              l.upstream_model,
              l.cost_cny,
              k.price_multiplier,
              c.tier AS channel_tier,
              c.source_type AS channel_source_type
             FROM request_logs l
             LEFT JOIN api_keys k ON k.id = l.api_key_id
             LEFT JOIN channels c ON c.id = l.channel_id
             WHERE l.api_key_id = ?
               AND l.created_at >= ?
               AND l.byok_channel_id IS NULL
               AND l.outcome IN ('success', 'failover_success')
               AND l.cost_cny <= 0
               AND (l.input_tokens > 0 OR l.output_tokens > 0)`,
          )
          .all(id, dayStartMs) as Array<{
          created_at: number;
          input_tokens: number;
          cache_read_tokens: number;
          cache_write_tokens?: number;
          output_tokens: number;
          request_model: string;
          upstream_model: string;
          cost_cny?: number;
          price_multiplier?: number;
          channel_tier: number | null;
          channel_source_type?: string | null;
        }>,
      );

      for (const r of fallbackRows) {
        const resolved = resolveLoggedRowCost(r, rules);
        estimated += resolved.estimatedCostCny;
        payg += resolved.paygCostCny;
      }
    }

    const entry: TodayKeyUsageCacheEntry = {
      dayStartMs,
      settingsVersion,
      tokens: Number(aggRow?.today_tokens ?? 0),
      rawEstimatedCostCny: estimated,
      rawPaygCostCny: payg,
    };
    this.ctx.todayUsageCache.set(id, entry);
    return entry;
  }

  public getApiKeyTodayTokens(id: string, now = Date.now()): number {
    return this.getOrLoadTodayUsage(id, now).tokens;
  }

  public getApiKeyTodayEstimatedCost(
    id: string,
    now = Date.now(),
  ): { estimatedCostCny: number; paygCostCny: number } {
    const entry = this.getOrLoadTodayUsage(id, now);
    return {
      estimatedCostCny: normalizeZero(roundMicroCny(entry.rawEstimatedCostCny)),
      paygCostCny: normalizeZero(roundMicroCny(entry.rawPaygCostCny)),
    };
  }

  public getApiKeyTodayCostMap(
    now = Date.now(),
  ): Map<string, { estimatedCostCny: number; paygCostCny: number }> {
    const dayStartMs = getBeijingDayStartMs(now);
    const aggRows = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT
            l.api_key_id,
            COALESCE(SUM(CASE
              WHEN l.cost_cny > 0
                AND (
                  l.outcome IN ('success', 'failover_success')
                  OR l.outcome IN ('client_aborted', 'stream_interrupted')
                )
              THEN l.cost_cny
              ELSE 0
            END), 0) AS locked_estimated_cost,
            COALESCE(SUM(CASE
              WHEN l.cost_cny > 0
                AND COALESCE(c.source_type, 'official_payg') NOT IN ('subscription_relay', 'self_hosted')
                AND (
                  l.outcome IN ('success', 'failover_success')
                  OR l.outcome IN ('client_aborted', 'stream_interrupted')
                )
              THEN l.cost_cny
              ELSE 0
            END), 0) AS locked_payg_cost,
            COALESCE(SUM(CASE
              WHEN l.cost_cny <= 0
                AND l.byok_channel_id IS NULL
                AND l.outcome IN ('success', 'failover_success')
                AND (l.input_tokens > 0 OR l.output_tokens > 0)
              THEN 1
              ELSE 0
            END), 0) AS fallback_count
           FROM request_logs l
           LEFT JOIN channels c ON c.id = l.channel_id
           WHERE l.api_key_id IS NOT NULL
             AND l.created_at >= ?
             AND (
               l.outcome IN ('success', 'failover_success')
               OR (l.outcome IN ('client_aborted', 'stream_interrupted') AND l.cost_cny > 0)
             )
           GROUP BY l.api_key_id`,
        )
        .all(dayStartMs) as Array<{
        api_key_id: string;
        locked_estimated_cost: number;
        locked_payg_cost: number;
        fallback_count: number;
      }>,
    );

    const map = new Map<
      string,
      { estimatedCostCny: number; paygCostCny: number }
    >();
    let totalFallbackCount = 0;
    for (const r of aggRows) {
      map.set(r.api_key_id, {
        estimatedCostCny: Number(r.locked_estimated_cost ?? 0),
        paygCostCny: Number(r.locked_payg_cost ?? 0),
      });
      totalFallbackCount += Number(r.fallback_count ?? 0);
    }

    if (totalFallbackCount > 0) {
      const rules = this.ctx.db.getSystemSettings().modelPricing;
      const fallbackRows = toPlainArray(
        this.ctx.db.raw
          .prepare(
            `SELECT
              l.api_key_id,
              l.created_at,
              l.input_tokens,
              l.cache_read_tokens,
              l.cache_write_tokens,
              l.output_tokens,
              l.request_model,
              l.upstream_model,
              l.cost_cny,
              k.price_multiplier,
              c.tier AS channel_tier,
              c.source_type AS channel_source_type
             FROM request_logs l
             LEFT JOIN api_keys k ON k.id = l.api_key_id
             LEFT JOIN channels c ON c.id = l.channel_id
             WHERE l.api_key_id IS NOT NULL
               AND l.created_at >= ?
               AND l.byok_channel_id IS NULL
               AND l.outcome IN ('success', 'failover_success')
               AND l.cost_cny <= 0
               AND (l.input_tokens > 0 OR l.output_tokens > 0)`,
          )
          .all(dayStartMs) as Array<{
          api_key_id: string;
          created_at: number;
          input_tokens: number;
          cache_read_tokens: number;
          cache_write_tokens?: number;
          output_tokens: number;
          request_model: string;
          upstream_model: string;
          cost_cny?: number;
          price_multiplier?: number;
          channel_tier: number | null;
          channel_source_type?: string | null;
        }>,
      );

      for (const r of fallbackRows) {
        const resolved = resolveLoggedRowCost(r, rules);
        const cur = map.get(r.api_key_id) ?? {
          estimatedCostCny: 0,
          paygCostCny: 0,
        };
        cur.estimatedCostCny += resolved.estimatedCostCny;
        cur.paygCostCny += resolved.paygCostCny;
        map.set(r.api_key_id, cur);
      }
    }

    for (const [keyId, val] of map.entries()) {
      map.set(keyId, {
        estimatedCostCny: roundCny(val.estimatedCostCny),
        paygCostCny: roundCny(val.paygCostCny),
      });
    }
    return map;
  }

  public listApiKeysWithUsage(
    now = Date.now(),
    options?: { includeCache?: boolean; ownerUserId?: string | null },
  ): PublicApiKeyView[] {
    const dayStartMs = getBeijingDayStartMs(now);
    const includeCache = options?.includeCache !== false;
    const ownerUserId = options?.ownerUserId?.trim() ?? '';

    const keyRows = ownerUserId
      ? toPlainArray(
          this.ctx.db.raw
            .prepare(
              'SELECT * FROM api_keys WHERE owner_user_id = ? ORDER BY created_at DESC',
            )
            .all(ownerUserId) as ApiKeyRow[],
        )
      : toPlainArray(
          this.ctx.db.raw
            .prepare('SELECT * FROM api_keys ORDER BY created_at DESC')
            .all() as ApiKeyRow[],
        );
    const keys = keyRows.map((r) => this.mapRow(r));
    if (keys.length === 0) return [];

    const statsRows = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT
            api_key_id,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS today_requests,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN input_tokens + output_tokens ELSE 0 END), 0) AS today_tokens,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN input_tokens ELSE 0 END), 0) AS today_input_tokens,
            COALESCE(SUM(CASE WHEN created_at >= ? THEN cache_read_tokens ELSE 0 END), 0) AS today_cache_read_tokens
           FROM request_logs
           WHERE api_key_id IS NOT NULL AND created_at >= ?
           GROUP BY api_key_id`,
        )
        .all(dayStartMs, dayStartMs, dayStartMs, dayStartMs, dayStartMs) as Array<{
        api_key_id: string;
        today_requests: number;
        today_tokens: number;
        today_input_tokens: number;
        today_cache_read_tokens: number;
      }>,
    );

    const statsMap = new Map(statsRows.map((row) => [row.api_key_id, row]));
    const cacheSparklines = includeCache
      ? loadCacheSparklines({
          db: this.ctx.db,
          scope: 'key',
          days: 7,
          now,
          ownerUserId: ownerUserId || undefined,
        })
      : new Map<string, never>();
    const costMap = this.getApiKeyTodayCostMap(now);
    const membersMap = this.membersRepo.ensureMembersCache();

    return keys.map((k) => {
      const s = statsMap.get(k.id);
      const c = costMap.get(k.id);
      const cache = cacheSparklines.get(k.id);
      const todayInputTokens = Number(s?.today_input_tokens ?? 0);
      const todayCacheReadTokens = Number(s?.today_cache_read_tokens ?? 0);
      const memberName = k.memberId
        ? (membersMap.get(k.memberId)?.name ?? null)
        : null;
      const usedCost = normalizeZero(roundMicroCny(k.usedCostCny));
      return {
        id: k.id,
        name: k.name,
        keyPrefix: k.keyPrefix,
        enabled: k.enabled,
        memberId: k.memberId,
        memberName,
        ownerUserId: k.ownerUserId,
        orgId: k.orgId ?? null,
        orgProjectId: k.orgProjectId ?? null,
        dailyTokenSoftLimit: k.dailyTokenSoftLimit,
        dailyCostSoftLimitCny: k.dailyCostSoftLimitCny,
        totalCostLimitCny: k.totalCostLimitCny,
        monthlyCostLimitCny: k.monthlyCostLimitCny,
        enforceDailyTokenLimit: k.enforceDailyTokenLimit,
        enforceDailyCostLimit: k.enforceDailyCostLimit,
        enforceTotalCostLimit: k.enforceTotalCostLimit,
        enforceMonthlyCostLimit: k.enforceMonthlyCostLimit,
        scopes: [...k.scopes],
        usedCostCny: usedCost,
        usedTokens: k.usedTokens,
        usedRequests: k.usedRequests,
        totalEstimatedCostCny: usedCost,
        priceMultiplier: k.priceMultiplier,
        expiresAt: k.expiresAt,
        maxConcurrency: k.maxConcurrency,
        rpmLimit: k.rpmLimit,
        tpmLimit: k.tpmLimit,
        allowedModels: k.allowedModels,
        allowedGroups: k.allowedGroups,
        allowedSourceTypes: k.allowedSourceTypes,
        allowedIps: k.allowedIps,
        modelAliases: k.modelAliases,
        exposeUpstreamQuota: k.exposeUpstreamQuota,
        lastUsedAt: k.lastUsedAt,
        createdAt: k.createdAt,
        todayTokens: Number(s?.today_tokens ?? 0),
        todayRequests: Number(s?.today_requests ?? 0),
        todayEstimatedCostCny: c?.estimatedCostCny ?? 0,
        todayPaygCostCny: c?.paygCostCny ?? 0,
        totalTokens: k.usedTokens,
        totalRequests: k.usedRequests,
        todayInputTokens,
        todayCacheReadTokens,
        todayCacheHitRate: computeCacheHitRate(
          todayCacheReadTokens,
          todayInputTokens,
        ),
        inputTokens7d: cache?.inputTokens ?? 0,
        cacheReadTokens7d: cache?.cacheReadTokens ?? 0,
        cacheHitRate7d: cache?.hitRate ?? 0,
        cacheHitSpark7d: cache?.spark ?? new Array(7).fill(0),
      };
    });
  }

  public getApiKeyWithUsageById(
    id: string,
    now = Date.now(),
  ): PublicApiKeyView | undefined {
    const keyRow = toPlainObject(
      this.ctx.db.raw
        .prepare('SELECT * FROM api_keys WHERE id = ?')
        .get(id) as ApiKeyRow | undefined,
    );
    if (!keyRow) return undefined;
    const k = this.mapRow(keyRow);

    const dayStartMs = getBeijingDayStartMs(now);

    const s = this.ctx.db.raw
      .prepare(
        `SELECT
          COUNT(*) AS today_requests,
          COALESCE(SUM(input_tokens + output_tokens), 0) AS today_tokens,
          COALESCE(SUM(input_tokens), 0) AS today_input_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS today_cache_read_tokens
         FROM request_logs
         WHERE api_key_id = ? AND created_at >= ?`,
      )
      .get(id, dayStartMs) as
      | {
          today_requests: number;
          today_tokens: number;
          today_input_tokens: number;
          today_cache_read_tokens: number;
        }
      | undefined;

    const cacheStats = buildCacheStats({
      db: this.ctx.db,
      scope: { kind: 'key', keyId: id },
      days: 7,
      now,
    });

    const todayCost = this.getApiKeyTodayEstimatedCost(k.id, now);
    const memberName = k.memberId
      ? (this.membersRepo.getMemberById(k.memberId)?.name ?? null)
      : null;
    const usedCost = normalizeZero(roundMicroCny(k.usedCostCny));

    return {
      id: k.id,
      name: k.name,
      keyPrefix: k.keyPrefix,
      enabled: k.enabled,
      memberId: k.memberId,
      memberName,
      ownerUserId: k.ownerUserId,
      orgId: k.orgId ?? null,
      orgProjectId: k.orgProjectId ?? null,
      dailyTokenSoftLimit: k.dailyTokenSoftLimit,
      dailyCostSoftLimitCny: k.dailyCostSoftLimitCny,
      totalCostLimitCny: k.totalCostLimitCny,
      monthlyCostLimitCny: k.monthlyCostLimitCny,
      enforceDailyTokenLimit: k.enforceDailyTokenLimit,
      enforceDailyCostLimit: k.enforceDailyCostLimit,
      enforceTotalCostLimit: k.enforceTotalCostLimit,
      enforceMonthlyCostLimit: k.enforceMonthlyCostLimit,
      scopes: [...k.scopes],
      usedCostCny: usedCost,
      usedTokens: k.usedTokens,
      usedRequests: k.usedRequests,
      totalEstimatedCostCny: usedCost,
      priceMultiplier: k.priceMultiplier,
      expiresAt: k.expiresAt,
      maxConcurrency: k.maxConcurrency,
      rpmLimit: k.rpmLimit,
      tpmLimit: k.tpmLimit,
      allowedModels: k.allowedModels,
      allowedGroups: k.allowedGroups,
      allowedSourceTypes: k.allowedSourceTypes,
      allowedIps: k.allowedIps,
      modelAliases: k.modelAliases,
      exposeUpstreamQuota: k.exposeUpstreamQuota,
      lastUsedAt: k.lastUsedAt,
      createdAt: k.createdAt,
      todayTokens: Number(s?.today_tokens ?? 0),
      todayRequests: Number(s?.today_requests ?? 0),
      todayEstimatedCostCny: todayCost.estimatedCostCny,
      todayPaygCostCny: todayCost.paygCostCny,
      totalTokens: k.usedTokens,
      totalRequests: k.usedRequests,
      todayInputTokens: Number(s?.today_input_tokens ?? 0),
      todayCacheReadTokens: Number(s?.today_cache_read_tokens ?? 0),
      todayCacheHitRate: computeCacheHitRate(
        Number(s?.today_cache_read_tokens ?? 0),
        Number(s?.today_input_tokens ?? 0),
      ),
      inputTokens7d: cacheStats.totals.inputTokens,
      cacheReadTokens7d: cacheStats.totals.cacheReadTokens,
      cacheHitRate7d: cacheStats.totals.cacheHitRate,
      cacheHitSpark7d: cacheStats.daily.map((point) => point.cacheHitRate),
    };
  }

  public updateApiKey(
    id: string,
    input: UpdateApiKeyInput,
  ): ApiKeyRecord | undefined {
    const existing = this.getApiKeyById(id);
    if (!existing) return undefined;

    const nextAllowed =
      input.allowedModels !== undefined
        ? cleanStringList(input.allowedModels)
        : existing.allowedModels;
    const nextGroups =
      input.allowedGroups !== undefined
        ? cleanStringList(input.allowedGroups)
        : existing.allowedGroups;
    const nextSourceTypes =
      input.allowedSourceTypes !== undefined
        ? cleanSourceTypeList(input.allowedSourceTypes)
        : existing.allowedSourceTypes;
    const nextAllowedIps =
      input.allowedIps !== undefined
        ? parseAndValidateIpAllowlist(input.allowedIps)
        : existing.allowedIps;
    const nextModelAliases =
      input.modelAliases !== undefined
        ? parseAndValidateModelAliases(input.modelAliases)
        : existing.modelAliases;
    const nextMemberId =
      input.memberId !== undefined
        ? input.memberId
          ? input.memberId.trim() || null
          : null
        : existing.memberId;
    const nextOwnerUserId =
      input.ownerUserId !== undefined
        ? input.ownerUserId
          ? input.ownerUserId.trim() || null
          : null
        : existing.ownerUserId;
    const nextOrgId =
      input.orgId !== undefined
        ? input.orgId
          ? input.orgId.trim() || null
          : null
        : (existing.orgId ?? null);
    const nextOrgProjectId =
      input.orgProjectId !== undefined
        ? input.orgProjectId
          ? input.orgProjectId.trim() || null
          : null
        : (existing.orgProjectId ?? null);
    const nextPriceMultiplier =
      input.priceMultiplier !== undefined
        ? normalizePriceMultiplier(input.priceMultiplier)
        : existing.priceMultiplier;
    const nextScopes =
      input.scopes !== undefined ? cleanKeyScopeList(input.scopes) : existing.scopes;

    this.ctx.db.raw
      .prepare(
        `UPDATE api_keys SET
          name = ?,
          enabled = ?,
          member_id = ?,
          owner_user_id = ?,
          org_id = ?,
          org_project_id = ?,
          daily_token_soft_limit = ?,
          daily_cost_soft_limit_cny = ?,
          total_cost_limit_cny = ?,
          monthly_cost_limit_cny = ?,
          enforce_daily_token_limit = ?,
          enforce_daily_cost_limit = ?,
          enforce_total_cost_limit = ?,
          enforce_monthly_cost_limit = ?,
          scopes_json = ?,
          price_multiplier = ?,
          expires_at = ?,
          max_concurrency = ?,
          rpm_limit = ?,
          tpm_limit = ?,
          allowed_models_json = ?,
          allowed_groups_json = ?,
          allowed_source_types_json = ?,
          allowed_ips_json = ?,
          model_aliases_json = ?,
          expose_upstream_quota = ?
         WHERE id = ?`,
      )
      .run(
        input.name !== undefined ? input.name.trim() : existing.name,
        input.enabled !== undefined
          ? input.enabled
            ? 1
            : 0
          : existing.enabled
            ? 1
            : 0,
        nextMemberId,
        nextOwnerUserId,
        nextOrgId,
        nextOrgProjectId,
        input.dailyTokenSoftLimit !== undefined
          ? input.dailyTokenSoftLimit
          : existing.dailyTokenSoftLimit,
        input.dailyCostSoftLimitCny !== undefined
          ? input.dailyCostSoftLimitCny
          : existing.dailyCostSoftLimitCny,
        input.totalCostLimitCny !== undefined
          ? input.totalCostLimitCny
          : existing.totalCostLimitCny,
        input.monthlyCostLimitCny !== undefined
          ? input.monthlyCostLimitCny
          : existing.monthlyCostLimitCny,
        input.enforceDailyTokenLimit !== undefined
          ? input.enforceDailyTokenLimit
            ? 1
            : 0
          : existing.enforceDailyTokenLimit
            ? 1
            : 0,
        input.enforceDailyCostLimit !== undefined
          ? input.enforceDailyCostLimit
            ? 1
            : 0
          : existing.enforceDailyCostLimit
            ? 1
            : 0,
        input.enforceTotalCostLimit !== undefined
          ? input.enforceTotalCostLimit
            ? 1
            : 0
          : existing.enforceTotalCostLimit
            ? 1
            : 0,
        input.enforceMonthlyCostLimit !== undefined
          ? input.enforceMonthlyCostLimit
            ? 1
            : 0
          : existing.enforceMonthlyCostLimit
            ? 1
            : 0,
        JSON.stringify(nextScopes),
        nextPriceMultiplier,
        input.expiresAt !== undefined ? input.expiresAt : existing.expiresAt,
        input.maxConcurrency !== undefined
          ? input.maxConcurrency
          : existing.maxConcurrency,
        input.rpmLimit !== undefined ? input.rpmLimit : existing.rpmLimit,
        input.tpmLimit !== undefined ? input.tpmLimit : existing.tpmLimit,
        JSON.stringify(nextAllowed),
        JSON.stringify(nextGroups),
        JSON.stringify(nextSourceTypes),
        JSON.stringify(nextAllowedIps),
        JSON.stringify(nextModelAliases),
        input.exposeUpstreamQuota !== undefined
          ? input.exposeUpstreamQuota
            ? 1
            : 0
          : existing.exposeUpstreamQuota
            ? 1
            : 0,
        id,
      );

    this.ctx.cachedApiKeysByHash.clear();
    this.ctx.cachedApiKeysById.clear();
    const multiplierChanged = existing.priceMultiplier !== nextPriceMultiplier;
    if (multiplierChanged) {
      this.ctx.todayUsageCache.delete(id);
    }
    if (existing.memberId !== nextMemberId || multiplierChanged) {
      if (existing.memberId) {
        this.ctx.memberTodayUsageCache.delete(existing.memberId);
      }
      if (nextMemberId) {
        this.ctx.memberTodayUsageCache.delete(nextMemberId);
      }
    }
    this.ctx.logRevision += 1;
    return this.getApiKeyById(id);
  }

  public adjustApiKeyUsageWithRecord(
    id: string,
    input: AdjustUsageInput,
  ):
    | { apiKey: ApiKeyRecord; adjustment: QuotaAdjustmentRecord | null }
    | undefined {
    const existing = this.getApiKeyById(id);
    if (!existing) return undefined;

    const now = Date.now();
    let nextTotalLimit = existing.totalCostLimitCny;
    if (
      typeof input.addTotalLimitCny === 'number' &&
      Number.isFinite(input.addTotalLimitCny) &&
      input.addTotalLimitCny !== 0
    ) {
      if (existing.totalCostLimitCny === null && input.addTotalLimitCny < 0) {
        throw new InvalidUsageAdjustmentError(
          '未设置总额度上限时无法执行扣减',
        );
      }
      nextTotalLimit = Math.max(
        0,
        roundMicroCny((existing.totalCostLimitCny ?? 0) + input.addTotalLimitCny),
      );
    }

    let nextUsedCost = existing.usedCostCny;
    let nextUsedTokens = existing.usedTokens;
    let nextUsedRequests = existing.usedRequests;

    if (input.resetUsed) {
      nextUsedCost = 0;
      nextUsedTokens = 0;
      nextUsedRequests = 0;
    }
    if (
      typeof input.setUsedCostCny === 'number' &&
      Number.isFinite(input.setUsedCostCny)
    ) {
      nextUsedCost = Math.max(0, roundMicroCny(input.setUsedCostCny));
    }
    if (
      typeof input.addUsedCostCny === 'number' &&
      Number.isFinite(input.addUsedCostCny) &&
      input.addUsedCostCny !== 0
    ) {
      nextUsedCost = Math.max(
        0,
        roundMicroCny(nextUsedCost + input.addUsedCostCny),
      );
    }

    const adjustment = buildQuotaAdjustmentRecord({
      now,
      targetType: 'api_key',
      targetId: existing.id,
      targetName: existing.name,
      input,
      beforeTotalLimitCny: existing.totalCostLimitCny,
      afterTotalLimitCny: nextTotalLimit,
      beforeUsedCostCny: existing.usedCostCny,
      afterUsedCostCny: nextUsedCost,
    });

    this.ctx.db.withSavepoint('sp_adjust_apikey_usage', () => {
      this.ctx.db.raw
        .prepare(
          `UPDATE api_keys SET
            total_cost_limit_cny = ?,
            used_cost_cny = ?,
            used_tokens = ?,
            used_requests = ?
           WHERE id = ?`,
        )
        .run(
          nextTotalLimit,
          nextUsedCost,
          nextUsedTokens,
          nextUsedRequests,
          id,
        );

      if (adjustment) {
        insertQuotaAdjustmentRow(this.ctx.db, adjustment);
      }
    });

    this.ctx.cachedApiKeysByHash.clear();
    this.ctx.cachedApiKeysById.clear();
    this.ctx.logRevision += 1;
    const apiKey = this.getApiKeyById(id);
    if (!apiKey) return undefined;
    return { apiKey, adjustment };
  }

  public adjustApiKeyUsage(
    id: string,
    input: AdjustUsageInput,
  ): ApiKeyRecord | undefined {
    return this.adjustApiKeyUsageWithRecord(id, input)?.apiKey;
  }

  public deleteApiKey(id: string): boolean {
    const existing = this.getApiKeyById(id);
    const result = this.ctx.db.raw
      .prepare('DELETE FROM api_keys WHERE id = ?')
      .run(id);
    this.ctx.cachedApiKeysByHash.clear();
    this.ctx.cachedApiKeysById.clear();
    this.ctx.lastUsedAtById.delete(id);
    this.ctx.lastPersistedTouchById.delete(id);
    this.ctx.todayUsageCache.delete(id);
    if (existing?.memberId) {
      this.ctx.memberTodayUsageCache.delete(existing.memberId);
    }
    this.ctx.logRevision += 1;
    return Number(result.changes) > 0;
  }

  public countApiKeysByOwner(ownerUserId: string): number {
    const trimmed = ownerUserId.trim();
    if (!trimmed) return 0;
    const row = this.ctx.db.raw
      .prepare('SELECT COUNT(*) AS cnt FROM api_keys WHERE owner_user_id = ?')
      .get(trimmed) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public getApiKeyByIdAndOwner(
    id: string,
    ownerUserId: string,
  ): ApiKeyRecord | undefined {
    const found = this.getApiKeyById(id);
    if (
      !found ||
      !found.ownerUserId ||
      found.ownerUserId !== ownerUserId.trim()
    ) {
      return undefined;
    }
    return found;
  }

  public listApiKeysWithUsageByOwner(
    ownerUserId: string,
    now = Date.now(),
    options?: { includeCache?: boolean },
  ): PublicApiKeyView[] {
    const trimmed = ownerUserId.trim();
    if (!trimmed) return [];
    return this.listApiKeysWithUsage(now, {
      ownerUserId: trimmed,
      includeCache: options?.includeCache,
    });
  }

  public deleteApiKeyByOwner(id: string, ownerUserId: string): boolean {
    const existing = this.getApiKeyByIdAndOwner(id, ownerUserId);
    if (!existing) return false;
    const result = this.ctx.db.raw
      .prepare('DELETE FROM api_keys WHERE id = ? AND owner_user_id = ?')
      .run(id, ownerUserId.trim());
    this.ctx.cachedApiKeysByHash.clear();
    this.ctx.cachedApiKeysById.clear();
    this.ctx.lastUsedAtById.delete(id);
    this.ctx.lastPersistedTouchById.delete(id);
    this.ctx.todayUsageCache.delete(id);
    if (existing.memberId) {
      this.ctx.memberTodayUsageCache.delete(existing.memberId);
    }
    this.ctx.logRevision += 1;
    return Number(result.changes) > 0;
  }

  public rotateApiKeySecret(id: string):
    | {
        record: ApiKeyRecord;
        plaintextKey: string;
        previousKeyPrefix: string;
      }
    | undefined {
    const existing = this.getApiKeyById(id);
    if (!existing) return undefined;

    const generated = generateClientApiKey();
    const previousKeyPrefix = existing.keyPrefix;

    this.ctx.db.withSavepoint('sp_rotate_api_key_secret', () => {
      this.ctx.db.raw
        .prepare(
          'UPDATE api_keys SET key_hash = ?, key_prefix = ? WHERE id = ?',
        )
        .run(generated.keyHash, generated.keyPrefix, existing.id);
    });

    this.ctx.cachedApiKeysByHash.clear();
    this.ctx.cachedApiKeysById.clear();
    this.ctx.logRevision += 1;

    const updated = this.getApiKeyById(existing.id);
    if (!updated) return undefined;
    return {
      record: updated,
      plaintextKey: generated.plaintext,
      previousKeyPrefix,
    };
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
    const existing = this.getApiKeyByIdAndOwner(id, ownerUserId);
    if (!existing) return undefined;
    return this.rotateApiKeySecret(existing.id);
  }

  private buildConsumptionBucket(micro: {
    paidMicro: number;
    generalPromoMicro: number;
    planMicro: number;
    couponMicro: number;
  }): UserConsumptionBucket {
    const paidMicro = Math.max(0, Math.round(micro.paidMicro));
    const generalPromoMicro = Math.max(0, Math.round(micro.generalPromoMicro));
    const paygMicro = paidMicro + generalPromoMicro;
    const planMicro = Math.max(0, Math.round(micro.planMicro));
    const couponMicro = Math.max(0, Math.round(micro.couponMicro));
    const totalMicro = paygMicro + planMicro + couponMicro;
    return {
      paygCostCny: normalizeZero(roundMicroCny(paygMicro / 1_000_000)),
      paidCostCny: normalizeZero(roundMicroCny(paidMicro / 1_000_000)),
      generalPromoCostCny: normalizeZero(
        roundMicroCny(generalPromoMicro / 1_000_000),
      ),
      planCostCny: normalizeZero(roundMicroCny(planMicro / 1_000_000)),
      couponCostCny: normalizeZero(roundMicroCny(couponMicro / 1_000_000)),
      totalCostCny: normalizeZero(roundMicroCny(totalMicro / 1_000_000)),
    };
  }

  public getUserConsumptionBreakdown(
    ownerUserId: string,
    walletMemberId?: string | null,
    now = Date.now(),
  ): UserConsumptionBreakdown {
    const cleanUserId = ownerUserId.trim();
    let resolvedMemberId = walletMemberId?.trim() || null;
    if (!resolvedMemberId && cleanUserId) {
      const userRow = this.ctx.db.raw
        .prepare('SELECT wallet_member_id FROM users WHERE id = ? LIMIT 1')
        .get(cleanUserId) as { wallet_member_id?: string | null } | undefined;
      resolvedMemberId = userRow?.wallet_member_id?.trim() || null;
    }

    const dayStartMs = getBeijingDayStartMs(now);

    const snapRow = this.ctx.db.raw
      .prepare(
        `SELECT
           COALESCE(SUM(paid_deducted_micro_cny), 0) AS total_paid_micro,
           COALESCE(SUM(general_promo_deducted_micro_cny), 0) AS total_general_promo_micro,
           COALESCE(SUM(plan_deducted_micro_cny), 0) AS total_plan_micro,
           COALESCE(SUM(scoped_promo_deducted_micro_cny), 0) AS total_coupon_micro,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN paid_deducted_micro_cny ELSE 0 END), 0) AS today_paid_micro,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN general_promo_deducted_micro_cny ELSE 0 END), 0) AS today_general_promo_micro,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN plan_deducted_micro_cny ELSE 0 END), 0) AS today_plan_micro,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN scoped_promo_deducted_micro_cny ELSE 0 END), 0) AS today_coupon_micro
         FROM request_billing_snapshots
         WHERE status IN ('settled', 'reconciled')
           AND (
             user_id = ?
             OR (? IS NOT NULL AND wallet_member_id = ?)
           )`,
      )
      .get(
        dayStartMs,
        dayStartMs,
        dayStartMs,
        dayStartMs,
        cleanUserId,
        resolvedMemberId,
        resolvedMemberId,
      ) as
      | {
          total_paid_micro?: number;
          total_general_promo_micro?: number;
          total_plan_micro?: number;
          total_coupon_micro?: number;
          today_paid_micro?: number;
          today_general_promo_micro?: number;
          today_plan_micro?: number;
          today_coupon_micro?: number;
        }
      | undefined;

    let totalPaidMicro = Number(snapRow?.total_paid_micro ?? 0);
    const totalGeneralPromoMicro = Number(
      snapRow?.total_general_promo_micro ?? 0,
    );
    let totalPlanMicro = Number(snapRow?.total_plan_micro ?? 0);
    const totalCouponMicro = Number(snapRow?.total_coupon_micro ?? 0);

    let todayPaidMicro = Number(snapRow?.today_paid_micro ?? 0);
    const todayGeneralPromoMicro = Number(
      snapRow?.today_general_promo_micro ?? 0,
    );
    let todayPlanMicro = Number(snapRow?.today_plan_micro ?? 0);
    const todayCouponMicro = Number(snapRow?.today_coupon_micro ?? 0);

    // Fallback for historical/legacy usage_charge ledger entries that were settled
    // before request_billing_snapshots existed (never double-counts snapshotted requests).
    if (resolvedMemberId) {
      const legacyWalletRow = this.ctx.db.raw
        .prepare(
          `SELECT
             COALESCE(SUM(-l.amount_cny), 0) AS total_cny,
             COALESCE(SUM(CASE WHEN l.created_at >= ? THEN -l.amount_cny ELSE 0 END), 0) AS today_cny
           FROM ledger_entries l
           WHERE l.account_type = 'wallet'
             AND l.account_id = ?
             AND l.kind = 'usage_charge'
             AND l.amount_cny < 0
             AND (
               l.request_id IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM request_billing_snapshots s
                 WHERE s.request_id = l.request_id AND s.status IN ('settled', 'reconciled')
               )
             )`,
        )
        .get(dayStartMs, resolvedMemberId) as
        | { total_cny?: number; today_cny?: number }
        | undefined;
      totalPaidMicro += Math.round(
        Number(legacyWalletRow?.total_cny ?? 0) * 1_000_000,
      );
      todayPaidMicro += Math.round(
        Number(legacyWalletRow?.today_cny ?? 0) * 1_000_000,
      );
    }

    const subRows = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT id
           FROM user_subscriptions
           WHERE user_id = ?
              OR (? IS NOT NULL AND wallet_member_id = ?)`,
        )
        .all(cleanUserId, resolvedMemberId, resolvedMemberId) as Array<{
        id: string;
      }>,
    );

    if (subRows.length > 0) {
      const subIdSet = new Set(subRows.map((r) => r.id));
      const legacyPlanRows = toPlainArray(
        this.ctx.db.raw
          .prepare(
            `SELECT l.created_at, l.amount_cny, l.note
             FROM ledger_entries l
             WHERE l.account_type = 'platform'
               AND l.account_id = ?
               AND l.kind = 'usage_charge'
               AND l.amount_cny < 0
               AND (
                 l.request_id IS NULL
                 OR NOT EXISTS (
                   SELECT 1 FROM request_billing_snapshots s
                   WHERE s.request_id = l.request_id AND s.status IN ('settled', 'reconciled')
                 )
               )`,
          )
          .all(SUBSCRIPTION_POOL_ACCOUNT_ID) as Array<{
          created_at: number;
          amount_cny: number;
          note: string;
        }>,
      );
      for (const row of legacyPlanRows) {
        const note = typeof row.note === 'string' ? row.note : '';
        const lastColon = note.lastIndexOf(':');
        const subId = lastColon >= 0 ? note.slice(lastColon + 1) : '';
        if (!subId || !subIdSet.has(subId)) continue;
        const deltaMicro = Math.round(Math.max(0, -Number(row.amount_cny)) * 1_000_000);
        totalPlanMicro += deltaMicro;
        if (Number(row.created_at) >= dayStartMs) {
          todayPlanMicro += deltaMicro;
        }
      }
    }

    return {
      today: this.buildConsumptionBucket({
        paidMicro: todayPaidMicro,
        generalPromoMicro: todayGeneralPromoMicro,
        planMicro: todayPlanMicro,
        couponMicro: todayCouponMicro,
      }),
      total: this.buildConsumptionBucket({
        paidMicro: totalPaidMicro,
        generalPromoMicro: totalGeneralPromoMicro,
        planMicro: totalPlanMicro,
        couponMicro: totalCouponMicro,
      }),
    };
  }

  public getUserUsageSummary(
    ownerUserId: string,
    now = Date.now(),
    walletMemberId?: string | null,
  ): UserUsageSummary {
    const keys = this.listApiKeysWithUsageByOwner(ownerUserId, now, {
      includeCache: false,
    }).filter((k) => !k.orgId);
    let todayRequests = 0;
    let todayTokens = 0;
    let todayCostCny = 0;
    let totalRequests = 0;
    let totalTokens = 0;
    let totalCostCny = 0;
    for (const k of keys) {
      todayRequests += k.todayRequests;
      todayTokens += k.todayTokens;
      todayCostCny += k.todayEstimatedCostCny;
      totalRequests += k.usedRequests;
      totalTokens += k.usedTokens;
      totalCostCny += k.usedCostCny;
    }

    const since24h = now - 24 * 60 * 60 * 1000;
    const ttftRow = this.ctx.db.raw
      .prepare(
        `SELECT AVG(l.ttft_ms) AS avg_ttft
         FROM request_logs l
         INNER JOIN api_keys k ON k.id = l.api_key_id
         WHERE k.owner_user_id = ?
           AND k.org_id IS NULL
           AND l.org_id IS NULL
           AND l.created_at >= ?
           AND l.ttft_ms IS NOT NULL
           AND l.outcome IN ('success', 'failover_success')`,
      )
      .get(ownerUserId.trim(), since24h) as
      | { avg_ttft?: number | null }
      | undefined;

    const avgTtftMs24h =
      ttftRow?.avg_ttft !== null &&
      ttftRow?.avg_ttft !== undefined &&
      Number.isFinite(Number(ttftRow.avg_ttft))
        ? Math.round(Number(ttftRow.avg_ttft))
        : null;

    const breakdown = this.getUserConsumptionBreakdown(
      ownerUserId,
      walletMemberId,
      now,
    );

    return {
      todayRequests,
      todayTokens,
      todayCostCny: normalizeZero(roundMicroCny(todayCostCny)),
      totalRequests,
      totalTokens,
      totalCostCny: normalizeZero(roundMicroCny(totalCostCny)),
      avgTtftMs24h,
      breakdown,
    };
  }
}
