import crypto from 'node:crypto';
import { roundMicroCny } from '../../core/billing-chain.js';
import {
  InvalidChannelKeyPoolError,
  resolveChannelApiKeys,
} from '../../core/key-pool-and-ip.js';
import { computeCredentialRef } from '../../core/media/state.js';
import { getPresetById } from '../../core/presets.js';
import type { ChannelRuntimeSnapshot } from '../../core/runtime-state.js';
import { canChannelEnablePrivateTarget } from '../../core/ssrf.js';
import {
  validateHealthProbeExpectedStatus,
  validateHealthProbePath,
} from '../../core/upstream.js';
import { encryptSecret, maskApiKey } from '../crypto.js';
import {
  BOOTSTRAP_ADMIN_USERNAME,
  PLATFORM_MERCHANT_ID,
  toPlainArray,
} from '../sqlite.js';
import type { RepositoryContext } from './context.js';
import {
  cleanModelMap,
  cleanRemoveParams,
  cleanSourceTypeList,
  cleanStringList,
  cloneChannel,
  cloneProtectionPolicy,
  mapChannelRow,
  normalizeChannelGroup,
  normalizeChannelMerchantMultiplierRow,
  normalizePromptCacheInjectModeRow,
  normalizeQuotaProbeType,
  normalizeSubscriptionProtectionPolicy,
  normalizeZero,
  safeParseJson,
  validateChannelEngineType,
  validateChannelMerchantMultiplier,
  validateChannelOwnerMerchantId,
  validateChannelSourceType,
  validateChannelVisibility,
  validateConcurrencyMode,
  validateMaxContextTokens,
  validateMinConcurrency,
  validatePromptCacheInjectMode,
} from './helpers.js';
import {
  InvalidChannelFieldError,
  type ApiKeyRecord,
  type ChannelBillingHopSnapshot,
  type ChannelBillingSnapshot,
  type ChannelRecord,
  type ChannelRow,
  type ChannelSourceType,
  type ChannelWindowUsage,
  type CreateChannelInput,
  type MerchantLookupInfo,
  type PartialSubscriptionProtectionPolicy,
  type PublicChannelView,
  type SubscriptionHydrationLogRow,
  type UpdateChannelInput,
} from './types.js';

export class ChannelsRepo {
  constructor(private readonly ctx: RepositoryContext) {}

  public ensureChannelsCache(): ChannelRecord[] {
    if (!this.ctx.cachedChannels) {
      const single = this.ctx.db.singleMerchant;
      const filter = single
        ? "WHERE owner_merchant_id = ? AND COALESCE(upstream_channel_id, '') = ''"
        : '';
      const rows = toPlainArray(
        this.ctx.db.raw
          .prepare(`SELECT * FROM channels ${filter} ORDER BY tier ASC, weight DESC, created_at ASC`)
          .all(...(single ? [PLATFORM_MERCHANT_ID] : [])) as ChannelRow[],
      );
      const list = rows.map((row) =>
        mapChannelRow(row, this.ctx.masterSecret),
      );
      const byId = new Map<string, ChannelRecord>();
      for (const ch of list) {
        if (single) ch.allowResale = false;
        byId.set(ch.id, ch);
      }
      this.ctx.cachedChannels = list;
      this.ctx.cachedChannelsById = byId;
    }
    return this.ctx.cachedChannels;
  }

  public getChannelByIdCached(id: string): ChannelRecord | undefined {
    this.ensureChannelsCache();
    return this.ctx.cachedChannelsById?.get(id);
  }

  private computeChannelHopDepth(rec: ChannelRecord): number {
    this.ensureChannelsCache();
    let depth = 1;
    const visited = new Set<string>([rec.id]);
    let cur: ChannelRecord | undefined = rec;
    while (cur?.upstreamChannelId && depth < 10) {
      if (visited.has(cur.upstreamChannelId)) break;
      const parent: ChannelRecord | undefined =
        this.ctx.cachedChannelsById?.get(cur.upstreamChannelId);
      if (!parent) {
        depth += 1;
        break;
      }
      visited.add(parent.id);
      depth += 1;
      cur = parent;
    }
    return depth;
  }

  public toPublicChannel(
    rec: ChannelRecord,
    extras?: {
      runtime?: ChannelRuntimeSnapshot;
      window5h?: ChannelWindowUsage;
    },
  ): PublicChannelView {
    const hopDepth = this.computeChannelHopDepth(rec);
    const pool =
      rec.apiKeys && rec.apiKeys.length > 0
        ? rec.apiKeys
        : rec.apiKey
          ? [rec.apiKey]
          : [];
    return {
      id: rec.id,
      name: rec.name,
      providerPreset: rec.providerPreset,
      providerLabel: rec.providerLabel,
      baseUrl: rec.baseUrl,
      hasApiKey: pool.length > 0,
      apiKeyMasked: maskApiKey(pool[0] ?? ''),
      apiKeyCount: pool.length,
      maskedApiKeys: pool.map((k) => maskApiKey(k)),
      retiringApiKeyCount: rec.retiringApiKeys?.length ?? 0,
      authType: rec.authType,
      authHeaderName: rec.authHeaderName,
      upstreamModel: rec.upstreamModel,
      modelPatterns: rec.modelPatterns,
      protocols: rec.protocols,
      endpointOverrides: rec.endpointOverrides,
      extraHeaders: rec.extraHeaders,
      channelGroup: rec.channelGroup,
      modelMap: rec.modelMap,
      quotaProbeType: rec.quotaProbeType,
      lowBalanceGuardCny: rec.lowBalanceGuardCny,
      tier: rec.tier,
      weight: rec.weight,
      maxConcurrency: rec.maxConcurrency,
      rpmLimit: rec.rpmLimit,
      quotaGuardPercent: rec.quotaGuardPercent,
      healthProbePath: rec.healthProbePath,
      healthProbeExpectedStatus: rec.healthProbeExpectedStatus,
      enabled: rec.enabled,
      notes: rec.notes,
      ownerMerchantId: rec.ownerMerchantId,
      visibility: rec.visibility,
      sourceType: rec.sourceType,
      merchantMultiplier: rec.merchantMultiplier,
      reputationScore: rec.reputationScore,
      verificationStatus: rec.verificationStatus,
      lastProbedAt: rec.lastProbedAt,
      engineType: rec.engineType,
      maxContextTokens: rec.maxContextTokens,
      concurrencyMode: rec.concurrencyMode,
      minConcurrency: rec.minConcurrency,
      maxActiveUsers: rec.maxActiveUsers ?? null,
      activeUserIdleSec: rec.activeUserIdleSec ?? 600,
      allowedPlanCodes: [...(rec.allowedPlanCodes ?? [])],
      allowPaygAccess: rec.allowPaygAccess !== false,
      speedTier: rec.speedTier ?? 'standard',
      keepWarm: rec.keepWarm,
      protectionPolicy: cloneProtectionPolicy(rec.protectionPolicy),
      healthStatus: rec.healthStatus,
      quarantineReason: rec.quarantineReason,
      quarantinedAt: rec.quarantinedAt,
      allowResale: rec.allowResale,
      allowPrivateTarget: rec.allowPrivateTarget,
      upstreamChannelId: rec.upstreamChannelId,
      riskAcknowledgedAt: rec.riskAcknowledgedAt,
      removeParams: cleanRemoveParams(rec.removeParams),
      promptCacheInjectMode: normalizePromptCacheInjectModeRow(
        rec.promptCacheInjectMode,
      ),
      isResale: Boolean(rec.upstreamChannelId),
      hopDepth,
      resaleDepth: hopDepth,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      runtime: extras?.runtime,
      window5h: extras?.window5h,
    };
  }

  public listChannels(): ChannelRecord[] {
    return this.ensureChannelsCache().map((ch) => cloneChannel(ch));
  }

  public listChannelsReadonly(): ChannelRecord[] {
    return this.ensureChannelsCache();
  }

  public getChannelById(id: string): ChannelRecord | undefined {
    const found = this.getChannelByIdCached(id);
    return found ? cloneChannel(found) : undefined;
  }

  public ensureMerchantLookupCache(): Map<string, MerchantLookupInfo> {
    const dbVersion = this.ctx.db.getMerchantCacheVersion();
    if (
      !this.ctx.cachedMerchantsById ||
      this.ctx.merchantCacheVersion !== dbVersion
    ) {
      const rows = toPlainArray(
        this.ctx.db.raw
          .prepare(
            `SELECT
              m.id,
              m.name,
              m.owner_user_id,
              m.status,
              m.commission_rate,
              m.reputation_score,
              m.deposit_balance_cny,
              m.required_deposit_cny,
              m.pending_earning_cny,
              m.settlement_delay_days,
              m.settlement_frozen,
              u.wallet_member_id AS owner_wallet_id
             FROM merchants m
             LEFT JOIN users u ON u.id = m.owner_user_id`,
          )
          .all() as Array<{
          id: string;
          name: string;
          owner_user_id: string;
          status: string;
          commission_rate: number | null;
          reputation_score?: number;
          deposit_balance_cny?: number;
          required_deposit_cny?: number;
          pending_earning_cny?: number;
          settlement_delay_days?: number;
          settlement_frozen?: number;
          owner_wallet_id: string | null;
        }>,
      );
      const map = new Map<string, MerchantLookupInfo>();
      for (const row of rows) {
        map.set(String(row.id), {
          id: String(row.id),
          name: String(row.name),
          ownerUserId: String(row.owner_user_id),
          ownerWalletId: row.owner_wallet_id
            ? String(row.owner_wallet_id)
            : null,
          status: row.status === 'suspended' ? 'suspended' : 'active',
          commissionRate:
            row.commission_rate !== null && row.commission_rate !== undefined
              ? Number(row.commission_rate)
              : null,
          reputationScore:
            typeof row.reputation_score === 'number' &&
            Number.isFinite(row.reputation_score)
              ? Number(row.reputation_score)
              : 80,
          depositBalanceCny: Number(row.deposit_balance_cny ?? 0),
          requiredDepositCny:
            typeof row.required_deposit_cny === 'number' &&
            Number.isFinite(row.required_deposit_cny)
              ? Number(row.required_deposit_cny)
              : 50,
          pendingEarningCny: Number(row.pending_earning_cny ?? 0),
          settlementDelayDays:
            typeof row.settlement_delay_days === 'number' &&
            Number.isFinite(row.settlement_delay_days)
              ? Math.max(0, Math.round(row.settlement_delay_days))
              : 7,
          settlementFrozen: Number(row.settlement_frozen ?? 0) === 1,
        });
      }
      const userRows = toPlainArray(
        this.ctx.db.raw
          .prepare(
            'SELECT id, username, role, status, wallet_member_id, allowed_source_types_json FROM users',
          )
          .all() as Array<{
          id: string;
          username: string;
          role: string;
          status: string;
          wallet_member_id?: string | null;
          allowed_source_types_json?: string;
        }>,
      );
      let bootstrapAdminId: string | null = null;
      const disabledIds = new Set<string>();
      const userMetaMap = new Map<
        string,
        {
          role: 'operator' | 'user';
          status: 'active' | 'disabled';
          walletMemberId: string | null;
          allowedSourceTypes: ChannelSourceType[];
        }
      >();
      for (const u of userRows) {
        const uid = String(u.id);
        const role = u.role === 'operator' ? 'operator' : 'user';
        const status = u.status === 'disabled' ? 'disabled' : 'active';
        if (
          String(u.username || '').toLowerCase() === BOOTSTRAP_ADMIN_USERNAME
        ) {
          bootstrapAdminId = uid;
        }
        if (status === 'disabled') {
          disabledIds.add(uid);
        }
        userMetaMap.set(uid, {
          role,
          status,
          walletMemberId: u.wallet_member_id
            ? String(u.wallet_member_id)
            : null,
          allowedSourceTypes: cleanSourceTypeList(
            safeParseJson<string[]>(u.allowed_source_types_json || '[]', []),
          ),
        });
      }
      this.ctx.cachedBootstrapAdminUserId = bootstrapAdminId;
      this.ctx.cachedDisabledUserIds = disabledIds;
      this.ctx.cachedUserMetaById = userMetaMap;
      this.ctx.cachedMerchantsById = map;
      this.ctx.merchantCacheVersion = dbVersion;
    }
    return this.ctx.cachedMerchantsById;
  }

  public getMerchantLookupById(
    merchantId: string,
  ): MerchantLookupInfo | undefined {
    const trimmed = merchantId?.trim();
    if (!trimmed) return undefined;
    const found = this.ensureMerchantLookupCache().get(trimmed);
    return found ? { ...found } : undefined;
  }

  public merchantExists(merchantId: string): boolean {
    const trimmed = merchantId?.trim();
    if (!trimmed) return false;
    return this.ensureMerchantLookupCache().has(trimmed);
  }

  public getMerchantOwnerUserId(merchantId: string): string | null {
    const trimmed = merchantId?.trim();
    if (!trimmed) return null;
    return this.ensureMerchantLookupCache().get(trimmed)?.ownerUserId ?? null;
  }

  public isMerchantActive(merchantId: string): boolean {
    const trimmed = merchantId?.trim();
    if (!trimmed) return false;
    const merchant = this.ensureMerchantLookupCache().get(trimmed);
    if (!merchant) return false;
    return (
      merchant.status !== 'suspended' &&
      !this.ctx.cachedDisabledUserIds.has(merchant.ownerUserId)
    );
  }

  public isMerchantPublicDepositEligible(merchantId: string): boolean {
    const trimmed = merchantId?.trim();
    if (!trimmed) return false;
    if (trimmed === PLATFORM_MERCHANT_ID) return true;
    const merchant = this.ensureMerchantLookupCache().get(trimmed);
    if (!merchant) return false;
    const required = normalizeZero(roundMicroCny(merchant.requiredDepositCny));
    if (required <= 0) return true;
    const current = normalizeZero(roundMicroCny(merchant.depositBalanceCny));
    return current + 1e-9 >= required;
  }

  public getUserWalletMemberId(
    userId: string | null | undefined,
  ): string | null {
    const trimmed = userId?.trim();
    if (!trimmed) return null;
    this.ensureMerchantLookupCache();
    return this.ctx.cachedUserMetaById.get(trimmed)?.walletMemberId ?? null;
  }

  public isUserDisabled(userId: string | null | undefined): boolean {
    const trimmed = userId?.trim();
    if (!trimmed) return false;
    this.ensureMerchantLookupCache();
    return this.ctx.cachedDisabledUserIds.has(trimmed);
  }

  public getKeyOwnerBlockReason(
    record: Pick<ApiKeyRecord, 'ownerUserId' | 'memberId'>,
  ): string | null {
    const ownerId = record.ownerUserId?.trim();
    if (!ownerId) return null;
    this.ensureMerchantLookupCache();
    const meta = this.ctx.cachedUserMetaById.get(ownerId);
    if (!meta) {
      return 'Account owning this API key no longer exists.';
    }
    if (meta.status === 'disabled') {
      return 'Account owning this API key is disabled.';
    }
    if (
      meta.role === 'user' &&
      record.memberId !== null &&
      record.memberId !== meta.walletMemberId
    ) {
      return 'API key wallet no longer matches the owning account wallet.';
    }
    return null;
  }

  public isUserOperator(userId: string | null | undefined): boolean {
    const trimmed = userId?.trim();
    if (!trimmed) return true;
    this.ensureMerchantLookupCache();
    return this.ctx.cachedUserMetaById.get(trimmed)?.role === 'operator';
  }

  public getUserAllowedSourceTypes(
    userId: string | null | undefined,
  ): ChannelSourceType[] {
    const trimmed = userId?.trim();
    if (!trimmed) return [];
    this.ensureMerchantLookupCache();
    const found = this.ctx.cachedUserMetaById.get(trimmed);
    return found ? [...found.allowedSourceTypes] : [];
  }

  public getBootstrapAdminUserId(): string | null {
    this.ensureMerchantLookupCache();
    return this.ctx.cachedBootstrapAdminUserId;
  }

  public snapshotChannelBillingChain(
    channelsInChain: readonly ChannelRecord[],
  ): ChannelBillingSnapshot {
    if (!Array.isArray(channelsInChain) || channelsInChain.length === 0) {
      throw new Error(
        'snapshotChannelBillingChain requires at least one channel',
      );
    }
    const merchantCache = this.ensureMerchantLookupCache();
    const hops: ChannelBillingHopSnapshot[] = channelsInChain.map((ch) => {
      const mId = ch.ownerMerchantId?.trim() || PLATFORM_MERCHANT_ID;
      const merchant = merchantCache.get(mId);
      return {
        channelId: ch.id,
        merchantId: mId,
        ownerWalletId: merchant ? merchant.ownerWalletId : null,
        multiplier: normalizeChannelMerchantMultiplierRow(
          ch.merchantMultiplier,
        ),
        commissionRate: merchant ? merchant.commissionRate : null,
        settlementDelayDays: merchant ? merchant.settlementDelayDays : 0,
      };
    });

    const entry = channelsInChain[0]!;
    const root = channelsInChain[channelsInChain.length - 1]!;
    const entryHop = hops[0]!;
    const rootHop = hops[hops.length - 1]!;

    return {
      channelId: entry.id,
      ownerMerchantId: entryHop.merchantId,
      merchantMultiplier: entryHop.multiplier,
      commissionRate: entryHop.commissionRate,
      ownerWalletId: entryHop.ownerWalletId,
      settlementDelayDays: entryHop.settlementDelayDays,
      sourceType: root.sourceType,
      tier: root.tier,
      servedChannelId: root.id,
      underlyingMerchantId: rootHop.merchantId,
      hops,
    };
  }

  public snapshotChannelBilling(
    channel: ChannelRecord,
  ): ChannelBillingSnapshot {
    return this.snapshotChannelBillingChain([channel]);
  }

  private checkOwnership(input: CreateChannelInput | UpdateChannelInput): void {
    if (this.ctx.db.singleMerchant && (
      (input.ownerMerchantId?.trim() && input.ownerMerchantId.trim() !== PLATFORM_MERCHANT_ID) ||
      input.upstreamChannelId?.trim()
    )) {
      throw new InvalidChannelFieldError('仅允许站长自营的直连渠道');
    }
  }

  public createChannel(input: CreateChannelInput): ChannelRecord {
    this.checkOwnership(input);
    const id = `ch_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    let resolvedKeys: string[];
    try {
      resolvedKeys = resolveChannelApiKeys({
        apiKey: input.apiKey,
        apiKeys: input.apiKeys,
      });
    } catch (err) {
      if (err instanceof InvalidChannelKeyPoolError) {
        throw new InvalidChannelFieldError(err.message);
      }
      throw err;
    }
    const primaryKey = resolvedKeys[0] ?? '';
    const apiKeyEnc = primaryKey
      ? encryptSecret(primaryKey, this.ctx.masterSecret)
      : '';
    const apiKeysEncJson = JSON.stringify(
      resolvedKeys.map((k) => encryptSecret(k, this.ctx.masterSecret)),
    );

    const cleanModelPatterns = cleanStringList(input.modelPatterns);
    const channelGroup = normalizeChannelGroup(input.channelGroup);
    const cleanedModelMap = cleanModelMap(input.modelMap);
    const quotaProbeType = normalizeQuotaProbeType(input.quotaProbeType);
    const lowBalanceGuardCny =
      input.lowBalanceGuardCny !== undefined &&
      input.lowBalanceGuardCny !== null &&
      Number.isFinite(input.lowBalanceGuardCny) &&
      input.lowBalanceGuardCny >= 0
        ? Math.round(input.lowBalanceGuardCny * 100) / 100
        : null;

    const preset = getPresetById(input.providerPreset);
    const tier = input.tier ?? 1;
    const maxConcurrency = input.maxConcurrency ?? 6;
    const ownerMerchantId = validateChannelOwnerMerchantId(
      input.ownerMerchantId,
    );
    const visibility = validateChannelVisibility(input.visibility);
    const sourceType = validateChannelSourceType(
      input.sourceType,
      preset?.defaultSourceType ?? 'official_payg',
    );
    const merchantMultiplier = validateChannelMerchantMultiplier(
      input.merchantMultiplier,
    );
    const engineType = validateChannelEngineType(
      input.engineType,
      preset?.defaultEngineType ?? 'auto',
    );
    const maxContextTokens = validateMaxContextTokens(input.maxContextTokens);
    const concurrencyMode = validateConcurrencyMode(
      input.concurrencyMode,
      preset?.defaultConcurrencyMode ?? 'manual',
    );
    const minConcurrency = validateMinConcurrency(
      input.minConcurrency,
      maxConcurrency,
      preset?.defaultMinConcurrency ?? 1,
    );
    const keepWarm =
      input.keepWarm !== undefined
        ? Boolean(input.keepWarm)
        : Boolean(preset?.defaultKeepWarm ?? false);
    const protectionPolicy = normalizeSubscriptionProtectionPolicy(
      input.protectionPolicy ??
        (preset?.defaultProtectionPreset
          ? { preset: preset.defaultProtectionPreset }
          : undefined),
    );

    const allowResale =
      input.allowResale !== undefined ? Boolean(input.allowResale) : true;
    const allowPrivateTarget = Boolean(input.allowPrivateTarget);
    if (
      allowPrivateTarget &&
      !canChannelEnablePrivateTarget({ ownerMerchantId, sourceType })
    ) {
      throw new InvalidChannelFieldError(
        'allowPrivateTarget is only allowed for platform-owned (mch_platform) self_hosted channels',
      );
    }
    const upstreamChannelId =
      typeof input.upstreamChannelId === 'string' &&
      input.upstreamChannelId.trim().length > 0
        ? input.upstreamChannelId.trim()
        : null;
    const riskAcknowledgedAt =
      typeof input.riskAcknowledgedAt === 'number' &&
      Number.isFinite(input.riskAcknowledgedAt)
        ? Math.floor(input.riskAcknowledgedAt)
        : null;
    const removeParams = cleanRemoveParams(input.removeParams);
    const promptCacheInjectMode = validatePromptCacheInjectMode(
      input.promptCacheInjectMode,
      'off',
    );

    const probePathCheck = validateHealthProbePath(input.healthProbePath);
    if (!probePathCheck.ok) {
      throw new InvalidChannelFieldError(probePathCheck.message);
    }
    const probeStatusCheck = validateHealthProbeExpectedStatus(
      input.healthProbeExpectedStatus,
    );
    if (!probeStatusCheck.ok) {
      throw new InvalidChannelFieldError(probeStatusCheck.message);
    }
    const healthProbePath = upstreamChannelId ? '' : probePathCheck.value;
    const healthProbeExpectedStatus = upstreamChannelId
      ? ''
      : probeStatusCheck.value;

    const merchantInfo = this.ensureMerchantLookupCache().get(ownerMerchantId);
    const initialReputationScore = merchantInfo
      ? Math.min(80, Math.max(0, merchantInfo.reputationScore))
      : 80;

    const maxActiveUsers =
      typeof input.maxActiveUsers === 'number' &&
      Number.isFinite(input.maxActiveUsers) &&
      input.maxActiveUsers > 0
        ? Math.min(1000, Math.floor(input.maxActiveUsers))
        : null;
    const activeUserIdleSec =
      typeof input.activeUserIdleSec === 'number' &&
      Number.isFinite(input.activeUserIdleSec)
        ? Math.max(30, Math.min(86_400, Math.floor(input.activeUserIdleSec)))
        : 600;
    const allowedPlanCodes = cleanStringList(input.allowedPlanCodes);
    const allowPaygAccess = input.allowPaygAccess === false ? 0 : 1;
    const speedTier =
      input.speedTier === 'ultra_fast' ? 'ultra_fast' : 'standard';

    this.ctx.db.raw
      .prepare(
        `INSERT INTO channels (
          id, name, provider_preset, provider_label, base_url, api_key_enc, api_keys_enc_json,
          auth_type, auth_header_name, upstream_model, model_patterns_json, protocols_json,
          endpoint_overrides_json, extra_headers_json, channel_group, model_map_json,
          quota_probe_type, low_balance_guard_cny, tier, weight,
          max_concurrency, rpm_limit, quota_guard_percent, health_probe_path, health_probe_expected_status,
          enabled, notes,
          owner_merchant_id, visibility, source_type, merchant_multiplier,
          reputation_score, engine_type, max_context_tokens, concurrency_mode, min_concurrency,
          keep_warm, protection_policy_json, health_status, quarantine_reason, quarantined_at,
          allow_resale, allow_private_target, upstream_channel_id, risk_acknowledged_at,
          remove_params_json, prompt_cache_inject_mode,
          max_active_users, active_user_idle_sec, allowed_plan_codes_json, allow_payg_access, speed_tier,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.providerPreset,
        (input.providerLabel ?? '').trim(),
        (input.baseUrl ?? '').trim().replace(/\/+$/, ''),
        apiKeyEnc,
        apiKeysEncJson,
        input.authType ?? 'bearer',
        (input.authHeaderName ?? '').trim(),
        (input.upstreamModel ?? '*').trim(),
        JSON.stringify(cleanModelPatterns),
        JSON.stringify(input.protocols),
        JSON.stringify(input.endpointOverrides ?? {}),
        JSON.stringify(input.extraHeaders ?? {}),
        channelGroup,
        JSON.stringify(cleanedModelMap),
        quotaProbeType,
        lowBalanceGuardCny,
        tier,
        input.weight ?? 100,
        maxConcurrency,
        input.rpmLimit ?? null,
        input.quotaGuardPercent ?? null,
        healthProbePath,
        healthProbeExpectedStatus,
        input.enabled === false ? 0 : 1,
        (input.notes ?? '').trim(),
        ownerMerchantId,
        visibility,
        sourceType,
        merchantMultiplier,
        initialReputationScore,
        engineType,
        maxContextTokens,
        concurrencyMode,
        minConcurrency,
        keepWarm ? 1 : 0,
        JSON.stringify(protectionPolicy),
        'healthy',
        '',
        null,
        !this.ctx.db.singleMerchant && allowResale ? 1 : 0,
        allowPrivateTarget ? 1 : 0,
        upstreamChannelId,
        riskAcknowledgedAt,
        JSON.stringify(removeParams),
        promptCacheInjectMode,
        maxActiveUsers,
        activeUserIdleSec,
        JSON.stringify(allowedPlanCodes),
        allowPaygAccess,
        speedTier,
        now,
        now,
      );

    this.ctx.cachedChannels = null;
    this.ctx.cachedChannelsById = null;
    this.ctx.db.invalidateChannelAccessCache();
    this.ctx.logRevision += 1;
    return this.getChannelById(id)!;
  }

  public updateChannel(
    id: string,
    input: UpdateChannelInput,
  ): ChannelRecord | undefined {
    this.checkOwnership(input);
    const existing = this.getChannelById(id);
    if (!existing) return undefined;

    const now = Date.now();
    let resolvedKeys: string[];
    try {
      resolvedKeys = resolveChannelApiKeys({
        apiKey: input.apiKey,
        apiKeys: input.apiKeys,
        clearApiKey: input.clearApiKey,
        existingApiKeys: existing.apiKeys,
        existingApiKey: existing.apiKey,
      });
    } catch (err) {
      if (err instanceof InvalidChannelKeyPoolError) {
        throw new InvalidChannelFieldError(err.message);
      }
      throw err;
    }
    const nextApiKey = resolvedKeys[0] ?? '';
    const apiKeyEnc = nextApiKey
      ? encryptSecret(nextApiKey, this.ctx.masterSecret)
      : '';
    const apiKeysEncJson = JSON.stringify(
      resolvedKeys.map((k) => encryptSecret(k, this.ctx.masterSecret)),
    );

    // Lightweight retiringKeys lifecycle: preserve removed keys solely for polling
    // active in-flight async media tasks unless emergency forceRevokeRemovedKeys is set.
    const nextRetiringKeys = this.computeNextRetiringKeys({
      channelId: existing.id,
      previousActiveKeys:
        existing.apiKeys && existing.apiKeys.length > 0
          ? existing.apiKeys
          : existing.apiKey
            ? [existing.apiKey]
            : [],
      previousRetiringKeys: existing.retiringApiKeys ?? [],
      nextActiveKeys: resolvedKeys,
      forceRevokeRemovedKeys: input.forceRevokeRemovedKeys === true,
    });
    const retiringApiKeysEncJson = JSON.stringify(
      nextRetiringKeys.map((k) => encryptSecret(k, this.ctx.masterSecret)),
    );

    const nextModelPatterns =
      input.modelPatterns !== undefined
        ? cleanStringList(input.modelPatterns)
        : existing.modelPatterns;
    const nextChannelGroup =
      input.channelGroup !== undefined
        ? normalizeChannelGroup(input.channelGroup)
        : existing.channelGroup;
    const nextModelMap =
      input.modelMap !== undefined
        ? cleanModelMap(input.modelMap)
        : existing.modelMap;
    const nextQuotaProbeType =
      input.quotaProbeType !== undefined
        ? normalizeQuotaProbeType(input.quotaProbeType)
        : existing.quotaProbeType;
    const nextLowBalanceGuardCny =
      input.lowBalanceGuardCny !== undefined
        ? input.lowBalanceGuardCny !== null &&
          Number.isFinite(input.lowBalanceGuardCny) &&
          input.lowBalanceGuardCny >= 0
          ? Math.round(input.lowBalanceGuardCny * 100) / 100
          : null
        : existing.lowBalanceGuardCny;

    const nextTier = input.tier ?? existing.tier;
    const nextMaxConcurrency = input.maxConcurrency ?? existing.maxConcurrency;
    const nextOwnerMerchantId =
      input.ownerMerchantId !== undefined
        ? validateChannelOwnerMerchantId(input.ownerMerchantId)
        : existing.ownerMerchantId;
    const nextVisibility =
      input.visibility !== undefined
        ? validateChannelVisibility(input.visibility)
        : existing.visibility;
    const nextSourceType =
      input.sourceType !== undefined
        ? validateChannelSourceType(input.sourceType, existing.sourceType)
        : existing.sourceType;
    const nextMerchantMultiplier =
      input.merchantMultiplier !== undefined
        ? validateChannelMerchantMultiplier(input.merchantMultiplier)
        : existing.merchantMultiplier;
    const nextEngineType =
      input.engineType !== undefined
        ? validateChannelEngineType(input.engineType)
        : existing.engineType;
    const switchingAwayFromSelfHosted =
      existing.sourceType === 'self_hosted' && nextSourceType !== 'self_hosted';
    const nextMaxContextTokens = switchingAwayFromSelfHosted
      ? null
      : input.maxContextTokens !== undefined
        ? validateMaxContextTokens(input.maxContextTokens)
        : existing.maxContextTokens;
    const nextConcurrencyMode =
      input.concurrencyMode !== undefined
        ? validateConcurrencyMode(input.concurrencyMode)
        : existing.concurrencyMode;
    const nextMinConcurrency = validateMinConcurrency(
      input.minConcurrency,
      nextMaxConcurrency,
      existing.minConcurrency,
    );
    const nextKeepWarm = switchingAwayFromSelfHosted
      ? false
      : input.keepWarm !== undefined
        ? Boolean(input.keepWarm)
        : existing.keepWarm;
    const nextProtectionPolicy = (() => {
      if (input.protectionPolicy === undefined) {
        return existing.protectionPolicy;
      }
      const switchingNamedPreset =
        input.protectionPolicy.preset !== undefined &&
        input.protectionPolicy.preset !== existing.protectionPolicy.preset &&
        input.protectionPolicy.preset !== 'custom';
      if (switchingNamedPreset) {
        return normalizeSubscriptionProtectionPolicy(input.protectionPolicy);
      }
      const nextPolicyInput: PartialSubscriptionProtectionPolicy = {
        ...existing.protectionPolicy,
        ...input.protectionPolicy,
      };
      if (input.protectionPolicy.windows !== undefined) {
        nextPolicyInput.windows = {
          ...existing.protectionPolicy.windows,
          ...input.protectionPolicy.windows,
        };
      }
      return normalizeSubscriptionProtectionPolicy(nextPolicyInput);
    })();

    const nextAllowResale =
      input.allowResale !== undefined
        ? Boolean(input.allowResale)
        : existing.allowResale;
    const nextAllowPrivateTarget =
      input.allowPrivateTarget !== undefined
        ? Boolean(input.allowPrivateTarget)
        : existing.allowPrivateTarget;
    if (
      nextAllowPrivateTarget &&
      !canChannelEnablePrivateTarget({
        ownerMerchantId: nextOwnerMerchantId,
        sourceType: nextSourceType,
      })
    ) {
      throw new InvalidChannelFieldError(
        'allowPrivateTarget is only allowed for platform-owned (mch_platform) self_hosted channels',
      );
    }
    const nextUpstreamChannelId =
      input.upstreamChannelId !== undefined
        ? typeof input.upstreamChannelId === 'string' &&
          input.upstreamChannelId.trim().length > 0
          ? input.upstreamChannelId.trim()
          : null
        : existing.upstreamChannelId;
    const nextRiskAcknowledgedAt =
      input.riskAcknowledgedAt !== undefined
        ? typeof input.riskAcknowledgedAt === 'number' &&
          Number.isFinite(input.riskAcknowledgedAt)
          ? Math.floor(input.riskAcknowledgedAt)
          : null
        : existing.riskAcknowledgedAt;
    const nextRemoveParams =
      input.removeParams !== undefined
        ? cleanRemoveParams(input.removeParams)
        : cleanRemoveParams(existing.removeParams);
    const nextPromptCacheInjectMode =
      input.promptCacheInjectMode !== undefined
        ? validatePromptCacheInjectMode(input.promptCacheInjectMode)
        : normalizePromptCacheInjectModeRow(existing.promptCacheInjectMode);

    let nextHealthProbePath = existing.healthProbePath;
    if (input.healthProbePath !== undefined) {
      const check = validateHealthProbePath(input.healthProbePath);
      if (!check.ok) throw new InvalidChannelFieldError(check.message);
      nextHealthProbePath = check.value;
    }
    let nextHealthProbeExpectedStatus = existing.healthProbeExpectedStatus;
    if (input.healthProbeExpectedStatus !== undefined) {
      const check = validateHealthProbeExpectedStatus(
        input.healthProbeExpectedStatus,
      );
      if (!check.ok) throw new InvalidChannelFieldError(check.message);
      nextHealthProbeExpectedStatus = check.value;
    }
    if (nextUpstreamChannelId) {
      nextHealthProbePath = '';
      nextHealthProbeExpectedStatus = '';
    }

    const nextMaxActiveUsers =
      input.maxActiveUsers !== undefined
        ? typeof input.maxActiveUsers === 'number' &&
          Number.isFinite(input.maxActiveUsers) &&
          input.maxActiveUsers > 0
          ? Math.min(1000, Math.floor(input.maxActiveUsers))
          : null
        : existing.maxActiveUsers;
    const nextActiveUserIdleSec =
      input.activeUserIdleSec !== undefined
        ? Math.max(30, Math.min(86_400, Math.floor(input.activeUserIdleSec)))
        : existing.activeUserIdleSec;
    const nextAllowedPlanCodes =
      input.allowedPlanCodes !== undefined
        ? cleanStringList(input.allowedPlanCodes)
        : existing.allowedPlanCodes;
    const nextAllowPaygAccess =
      input.allowPaygAccess !== undefined
        ? input.allowPaygAccess
        : existing.allowPaygAccess;
    const nextSpeedTier =
      input.speedTier !== undefined
        ? input.speedTier === 'ultra_fast'
          ? 'ultra_fast'
          : 'standard'
        : existing.speedTier;

    this.ctx.db.raw
      .prepare(
        `UPDATE channels SET
          name = ?,
          provider_preset = ?,
          provider_label = ?,
          base_url = ?,
          api_key_enc = ?,
          api_keys_enc_json = ?,
          retiring_api_keys_enc_json = ?,
          auth_type = ?,
          auth_header_name = ?,
          upstream_model = ?,
          model_patterns_json = ?,
          protocols_json = ?,
          endpoint_overrides_json = ?,
          extra_headers_json = ?,
          channel_group = ?,
          model_map_json = ?,
          quota_probe_type = ?,
          low_balance_guard_cny = ?,
          tier = ?,
          weight = ?,
          max_concurrency = ?,
          rpm_limit = ?,
          quota_guard_percent = ?,
          health_probe_path = ?,
          health_probe_expected_status = ?,
          enabled = ?,
          notes = ?,
          owner_merchant_id = ?,
          visibility = ?,
          source_type = ?,
          merchant_multiplier = ?,
          engine_type = ?,
          max_context_tokens = ?,
          concurrency_mode = ?,
          min_concurrency = ?,
          keep_warm = ?,
          protection_policy_json = ?,
          allow_resale = ?,
          allow_private_target = ?,
          upstream_channel_id = ?,
          risk_acknowledged_at = ?,
          remove_params_json = ?,
          prompt_cache_inject_mode = ?,
          max_active_users = ?,
          active_user_idle_sec = ?,
          allowed_plan_codes_json = ?,
          allow_payg_access = ?,
          speed_tier = ?,
          updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.name !== undefined ? input.name.trim() : existing.name,
        input.providerPreset ?? existing.providerPreset,
        input.providerLabel !== undefined
          ? input.providerLabel.trim()
          : existing.providerLabel,
        input.baseUrl !== undefined
          ? input.baseUrl.trim().replace(/\/+$/, '')
          : existing.baseUrl,
        apiKeyEnc,
        apiKeysEncJson,
        retiringApiKeysEncJson,
        input.authType ?? existing.authType,
        input.authHeaderName !== undefined
          ? input.authHeaderName.trim()
          : existing.authHeaderName,
        input.upstreamModel !== undefined
          ? input.upstreamModel.trim()
          : existing.upstreamModel,
        JSON.stringify(nextModelPatterns),
        JSON.stringify(input.protocols ?? existing.protocols),
        JSON.stringify(input.endpointOverrides ?? existing.endpointOverrides),
        JSON.stringify(input.extraHeaders ?? existing.extraHeaders),
        nextChannelGroup,
        JSON.stringify(nextModelMap),
        nextQuotaProbeType,
        nextLowBalanceGuardCny,
        nextTier,
        input.weight ?? existing.weight,
        nextMaxConcurrency,
        input.rpmLimit !== undefined ? input.rpmLimit : existing.rpmLimit,
        input.quotaGuardPercent !== undefined
          ? input.quotaGuardPercent
          : existing.quotaGuardPercent,
        nextHealthProbePath,
        nextHealthProbeExpectedStatus,
        input.enabled !== undefined
          ? input.enabled
            ? 1
            : 0
          : existing.enabled
            ? 1
            : 0,
        input.notes !== undefined ? input.notes.trim() : existing.notes,
        nextOwnerMerchantId,
        nextVisibility,
        nextSourceType,
        nextMerchantMultiplier,
        nextEngineType,
        nextMaxContextTokens,
        nextConcurrencyMode,
        nextMinConcurrency,
        nextKeepWarm ? 1 : 0,
        JSON.stringify(nextProtectionPolicy),
        !this.ctx.db.singleMerchant && nextAllowResale ? 1 : 0,
        nextAllowPrivateTarget ? 1 : 0,
        nextUpstreamChannelId,
        nextRiskAcknowledgedAt,
        JSON.stringify(nextRemoveParams),
        nextPromptCacheInjectMode,
        nextMaxActiveUsers ?? null,
        nextActiveUserIdleSec ?? 600,
        JSON.stringify(nextAllowedPlanCodes ?? []),
        nextAllowPaygAccess !== false ? 1 : 0,
        nextSpeedTier ?? 'standard',
        now,
        id,
      );

    this.ctx.cachedChannels = null;
    this.ctx.cachedChannelsById = null;
    this.ctx.todayUsageCache.clear();
    this.ctx.memberTodayUsageCache.clear();
    this.ctx.db.invalidateChannelAccessCache();
    this.ctx.logRevision += 1;
    return this.getChannelById(id);
  }

  public quarantineChannel(
    id: string,
    reason: string,
    now = Date.now(),
  ): ChannelRecord | undefined {
    const existing = this.getChannelById(id);
    if (!existing) return undefined;
    const cleanReason = reason.trim().slice(0, 500);
    this.ctx.db.raw
      .prepare(
        `UPDATE channels
         SET health_status = 'quarantined',
             quarantine_reason = ?,
             quarantined_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(cleanReason, now, now, id);
    this.ctx.cachedChannels = null;
    this.ctx.cachedChannelsById = null;
    this.ctx.db.invalidateChannelAccessCache();
    this.ctx.logRevision += 1;
    return this.getChannelById(id);
  }

  public unquarantineChannel(
    id: string,
    now = Date.now(),
  ): ChannelRecord | undefined {
    const existing = this.getChannelById(id);
    if (!existing) return undefined;
    this.ctx.db.raw
      .prepare(
        `UPDATE channels
         SET health_status = 'healthy',
             quarantine_reason = '',
             quarantined_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(now, id);
    this.ctx.cachedChannels = null;
    this.ctx.cachedChannelsById = null;
    this.ctx.db.invalidateChannelAccessCache();
    this.ctx.logRevision += 1;
    return this.getChannelById(id);
  }

  public listRecentSubscriptionLogsForHydration(
    sinceMs: number,
  ): SubscriptionHydrationLogRow[] {
    const rows = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT
             COALESCE(l.served_channel_id, l.channel_id) AS channel_id,
             l.created_at,
             COALESCE(l.input_tokens, 0) + COALESCE(l.output_tokens, 0) AS tokens,
             COALESCE(l.cost_cny, 0) AS cost_cny
           FROM request_logs l
           INNER JOIN channels c ON c.id = COALESCE(l.served_channel_id, l.channel_id)
           WHERE c.source_type = 'subscription_relay'
             AND l.created_at >= ?
             AND l.outcome IN ('success', 'failover_success', 'client_aborted', 'stream_interrupted')
           ORDER BY channel_id ASC, l.created_at ASC`,
        )
        .all(sinceMs) as Array<{
        channel_id: string;
        created_at: number;
        tokens: number;
        cost_cny: number;
      }>,
    );

    return rows.map((row) => ({
      channelId: String(row.channel_id),
      createdAt: Number(row.created_at) || 0,
      tokens: Math.max(0, Number(row.tokens) || 0),
      costCny: Math.max(0, Number(row.cost_cny) || 0),
    }));
  }

  public deleteChannel(id: string): boolean {
    if (this.ctx.db.singleMerchant) {
      if (!this.getChannelByIdCached(id)) return false;
      if (this.ctx.db.raw.prepare('SELECT 1 FROM channels WHERE upstream_channel_id = ?').get(id)) {
        throw new InvalidChannelFieldError('历史转卖记录仍引用该渠道，请保留并停用');
      }
    }
    const now = Date.now();
    const deleted = this.ctx.db.withSavepoint('sp_delete_channel', () => {
      this.ctx.db.raw
        .prepare(
          'UPDATE channels SET enabled = 0, updated_at = ? WHERE upstream_channel_id = ? AND enabled = 1',
        )
        .run(now, id);
      this.ctx.db.raw
        .prepare('DELETE FROM channel_team_grants WHERE channel_id = ?')
        .run(id);
      this.ctx.db.raw
        .prepare('DELETE FROM channel_invites WHERE channel_id = ?')
        .run(id);
      this.ctx.db.raw
        .prepare('DELETE FROM channel_invite_grants WHERE channel_id = ?')
        .run(id);
      const result = this.ctx.db.raw
        .prepare('DELETE FROM channels WHERE id = ?')
        .run(id);
      return Number(result.changes) > 0;
    });

    this.ctx.cachedChannels = null;
    this.ctx.cachedChannelsById = null;
    this.ctx.todayUsageCache.clear();
    this.ctx.memberTodayUsageCache.clear();
    this.ctx.db.invalidateChannelAccessCache();
    this.ctx.logRevision += 1;
    return deleted;
  }

  public duplicateChannel(id: string): ChannelRecord | undefined {
    const existing = this.getChannelById(id);
    if (!existing) return undefined;

    return this.createChannel({
      name: `${existing.name} (副本)`,
      providerPreset: existing.providerPreset,
      providerLabel: existing.providerLabel,
      baseUrl: existing.baseUrl,
      apiKey: existing.apiKey,
      authType: existing.authType,
      authHeaderName: existing.authHeaderName,
      upstreamModel: existing.upstreamModel,
      modelPatterns: existing.modelPatterns,
      protocols: existing.protocols,
      endpointOverrides: existing.endpointOverrides,
      extraHeaders: existing.extraHeaders,
      channelGroup: existing.channelGroup,
      modelMap: existing.modelMap,
      quotaProbeType: existing.quotaProbeType,
      lowBalanceGuardCny: existing.lowBalanceGuardCny,
      tier: existing.tier,
      weight: existing.weight,
      maxConcurrency: existing.maxConcurrency,
      rpmLimit: existing.rpmLimit,
      quotaGuardPercent: existing.quotaGuardPercent,
      healthProbePath: existing.healthProbePath,
      healthProbeExpectedStatus: existing.healthProbeExpectedStatus,
      enabled: existing.enabled,
      notes: existing.notes,
      ownerMerchantId: existing.ownerMerchantId,
      visibility: existing.visibility,
      sourceType: existing.sourceType,
      merchantMultiplier: existing.merchantMultiplier,
      engineType: existing.engineType,
      maxContextTokens: existing.maxContextTokens,
      concurrencyMode: existing.concurrencyMode,
      minConcurrency: existing.minConcurrency,
      keepWarm: existing.keepWarm,
      protectionPolicy: cloneProtectionPolicy(existing.protectionPolicy),
      allowResale: existing.allowResale,
      allowPrivateTarget: existing.allowPrivateTarget,
      upstreamChannelId: existing.upstreamChannelId,
      riskAcknowledgedAt: existing.riskAcknowledgedAt,
      removeParams: cleanRemoveParams(existing.removeParams),
      promptCacheInjectMode: normalizePromptCacheInjectModeRow(
        existing.promptCacheInjectMode,
      ),
    });
  }

  private listActiveMediaCredentialRefs(channelId: string): Set<string> {
    try {
      const rows = this.ctx.db.raw
        .prepare(
          `SELECT DISTINCT a.credential_ref AS ref
           FROM media_attempts a
           JOIN media_tasks t ON t.id = a.task_id
           WHERE a.channel_id = ?
             AND a.credential_ref <> ''
             AND t.status NOT IN ('succeeded', 'failed', 'cancelled')`,
        )
        .all(channelId) as Array<{ ref?: string }>;
      return new Set(rows.map((r) => String(r.ref ?? '')).filter(Boolean));
    } catch {
      return new Set();
    }
  }

  private computeNextRetiringKeys(params: {
    channelId: string;
    previousActiveKeys: readonly string[];
    previousRetiringKeys: readonly string[];
    nextActiveKeys: readonly string[];
    forceRevokeRemovedKeys: boolean;
  }): string[] {
    if (params.forceRevokeRemovedKeys) {
      return [];
    }
    const activeSet = new Set(params.nextActiveKeys);
    const activeRefs = this.listActiveMediaCredentialRefs(params.channelId);
    if (activeRefs.size === 0) {
      return [];
    }
    const candidates = [
      ...params.previousRetiringKeys,
      ...params.previousActiveKeys,
    ];
    const kept: string[] = [];
    const seen = new Set<string>();
    for (const key of candidates) {
      const clean = key.trim();
      if (!clean || activeSet.has(clean) || seen.has(clean)) continue;
      const ref = computeCredentialRef(clean, this.ctx.masterSecret);
      if (activeRefs.has(ref)) {
        seen.add(clean);
        kept.push(clean);
      }
    }
    return kept;
  }

  /**
   * Prunes any `retiringApiKeys` on a channel whose in-flight async media tasks
   * have all reached terminal states. Returns the number of retired keys removed.
   */
  public pruneIdleRetiringKeys(channelId: string): number {
    const ch = this.getChannelById(channelId);
    if (!ch || !ch.retiringApiKeys || ch.retiringApiKeys.length === 0) {
      return 0;
    }
    const activeRefs = this.listActiveMediaCredentialRefs(channelId);
    const remaining = ch.retiringApiKeys.filter((k) =>
      activeRefs.has(computeCredentialRef(k, this.ctx.masterSecret)),
    );
    if (remaining.length === ch.retiringApiKeys.length) {
      return 0;
    }
    const encJson = JSON.stringify(
      remaining.map((k) => encryptSecret(k, this.ctx.masterSecret)),
    );
    this.ctx.db.raw
      .prepare(
        'UPDATE channels SET retiring_api_keys_enc_json = ?, updated_at = ? WHERE id = ?',
      )
      .run(encJson, Date.now(), channelId);
    this.ctx.cachedChannels = null;
    this.ctx.cachedChannelsById = null;
    return ch.retiringApiKeys.length - remaining.length;
  }

  public getChannelWindowUsageMap(
    windowMs = 5 * 60 * 60 * 1000,
    now = Date.now(),
  ): Map<string, ChannelWindowUsage> {
    const since = now - windowMs;
    const rows = toPlainArray(
      this.ctx.db.raw
        .prepare(
          `SELECT
            channel_id,
            COUNT(*) AS requests_count,
            COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(CASE WHEN outcome = 'error' OR outcome = 'stream_interrupted' THEN 1 ELSE 0 END), 0) AS error_count
           FROM request_logs
           WHERE created_at >= ? AND channel_id IS NOT NULL
           GROUP BY channel_id`,
        )
        .all(since) as Array<{
        channel_id: string;
        requests_count: number;
        total_tokens: number;
        cache_read_tokens: number;
        error_count: number;
      }>,
    );

    const map = new Map<string, ChannelWindowUsage>();
    for (const row of rows) {
      map.set(row.channel_id, {
        requests5h: Number(row.requests_count) || 0,
        tokens5h: Number(row.total_tokens) || 0,
        cacheReadTokens5h: Number(row.cache_read_tokens) || 0,
        errors5h: Number(row.error_count) || 0,
      });
    }
    return map;
  }
}
