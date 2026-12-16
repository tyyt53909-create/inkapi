import { randomHex } from './crypto.js';
import { toPlainArray, type FlashDatabase } from './sqlite.js';
import {
  SubscriptionBucketTracker,
  alignBucketStartMs,
  getSubscriptionBucketTracker,
  getWindow5hMinBucketStartMs,
} from '../core/subscriptions/bucket-tracker.js';
import { creditsToCreditsMicro } from '../core/credits/units.js';
import { getCatalogPlanMetadata, microCnyToCredits } from '../core/subscriptions/plans-catalog.js';
import { DAY_MS, getBeijingDayStartMs } from '../core/time.js';
import {
  SubscriptionError,
  buildPlanSnapshotFromPlan,
  emptyRollbackResult,
  inferPlanResourceTier,
  parseSubscriptionMeta,
  type ActivateUserSubscriptionFromOrderInput,
  type ActivateUserSubscriptionResult,
  type ActiveUserSubscription,
  type PlanBillingUnit,
  type PlanFallbackPolicy,
  type RollbackSubscriptionForOrderRefundInput,
  type RollbackSubscriptionForOrderRefundResult,
  type SubscriptionMeta,
  type SubscriptionOrderContribution,
  type SubscriptionPlanRecord,
  type SubscriptionPlanRow,
  type SubscriptionPlanSnapshot,
  type SubscriptionStatus,
  type SubscriptionUsageDetailView,
  type UpsertSubscriptionPlanInput,
  type UserSubscriptionRecord,
  type UserSubscriptionRow,
} from './subscription-types.js';
import { UNLIMITED_PLAN_QUOTA_MICRO, computePlanRemainingQuota } from '../core/subscriptions/dual-track-billing.js';
import { applySnapshotToPlan, mapPlanRow, mapSubscriptionRow } from './subscription-mappers.js';

export * from './subscription-types.js';

function assertPositiveIntMicro(val: number, fieldName: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    throw new SubscriptionError(
      'invalid_input',
      `${fieldName} 必须为非负整数微元`,
      400,
    );
  }
  return Math.round(val);
}

export class SubscriptionRepository {
  public readonly buckets: SubscriptionBucketTracker;
  private stmtPlanByCode: ReturnType<FlashDatabase['raw']['prepare']> | null =
    null;
  private stmtActiveByUser: ReturnType<FlashDatabase['raw']['prepare']> | null =
    null;
  private stmtActiveByWallet: ReturnType<
    FlashDatabase['raw']['prepare']
  > | null = null;
  private stmtHasAnyActive: ReturnType<FlashDatabase['raw']['prepare']> | null =
    null;
  private hasAnyActiveSub: boolean | null = null;
  private readonly planByCodeCache = new Map<
    string,
    SubscriptionPlanRecord | null
  >();
  private readonly activeByUserCache = new Map<
    string,
    ActiveUserSubscription | null
  >();
  private readonly activeByWalletCache = new Map<
    string,
    ActiveUserSubscription | null
  >();

  constructor(private readonly db: FlashDatabase) {
    this.buckets = getSubscriptionBucketTracker(db);
    this.ensureMetaColumn();
    this.db.registerGroupCommitRollbackHandler(() => {
      this.invalidateCache();
    });
  }

  private ensureMetaColumn(): void {
    try {
      const cols = this.db.raw
        .prepare('PRAGMA table_info(user_subscriptions)')
        .all() as Array<{ name?: string }>;
      if (cols.length > 0 && !cols.some((c) => c.name === 'meta_json')) {
        this.db.raw.exec(
          "ALTER TABLE user_subscriptions ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}';",
        );
      }
    } catch {
      // Ignore if table not yet available
    }
  }

  public invalidateCache(): void {
    this.hasAnyActiveSub = null;
    this.planByCodeCache.clear();
    this.activeByUserCache.clear();
    this.activeByWalletCache.clear();
  }

  private checkHasAnyActiveSub(): boolean {
    if (this.hasAnyActiveSub !== null) {
      return this.hasAnyActiveSub;
    }
    if (!this.stmtHasAnyActive) {
      this.stmtHasAnyActive = this.db.raw.prepare(
        "SELECT 1 AS ok FROM user_subscriptions WHERE status = 'active' LIMIT 1",
      );
    }
    this.hasAnyActiveSub = Boolean(this.stmtHasAnyActive.get());
    return this.hasAnyActiveSub;
  }

  public listPlans(options?: {
    includeDisabled?: boolean;
  }): SubscriptionPlanRecord[] {
    const whereSql = options?.includeDisabled ? '' : 'WHERE enabled = 1';
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM subscription_plans
           ${whereSql}
           ORDER BY sort_order ASC, price_micro_cny ASC, code ASC`,
        )
        .all() as SubscriptionPlanRow[],
    );
    return rows.map(mapPlanRow);
  }

  public getPlanByCode(code: string): SubscriptionPlanRecord | null {
    const cleanCode = code.trim();
    if (!cleanCode) return null;
    const cached = this.planByCodeCache.get(cleanCode);
    if (cached !== undefined) return cached;
    if (!this.stmtPlanByCode) {
      this.stmtPlanByCode = this.db.raw.prepare(
        'SELECT * FROM subscription_plans WHERE code = ? LIMIT 1',
      );
    }
    const row = this.stmtPlanByCode.get(cleanCode) as
      | SubscriptionPlanRow
      | undefined;
    const mapped = row ? mapPlanRow(row) : null;
    this.planByCodeCache.set(cleanCode, mapped);
    return mapped;
  }

  public upsertPlan(input: UpsertSubscriptionPlanInput): SubscriptionPlanRecord {
    const code = input.code?.trim();
    const name = input.name?.trim();
    if (!code || !/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(code)) {
      throw new SubscriptionError(
        'invalid_input',
        '套餐 code 格式不合法（仅允许字母、数字、下划线和连字符）',
        400,
      );
    }
    if (!name || name.length > 80) {
      throw new SubscriptionError(
        'invalid_input',
        '套餐名称不能为空且不超过 80 字',
        400,
      );
    }

    const priceMicroCny = assertPositiveIntMicro(
      input.priceMicroCny,
      'priceMicroCny',
    );
    const window5hMicroCny = assertPositiveIntMicro(
      input.window5hMicroCny,
      'window5hMicroCny',
    );
    const dailyLimitMicroCny = assertPositiveIntMicro(
      input.dailyLimitMicroCny,
      'dailyLimitMicroCny',
    );
    const monthlyLimitMicroCny = assertPositiveIntMicro(
      input.monthlyLimitMicroCny,
      'monthlyLimitMicroCny',
    );
    const existingPlan = this.getPlanByCode(code);
    const resolveCreditsMicro = (
      explicitCreditsMicro: number | undefined,
      explicitCredits: number | undefined,
      microCnyVal: number,
      prevMicroCny: number | undefined,
      prevCreditsMicro: number | undefined,
      prevCredits: number | undefined,
      fieldBase: string,
    ): number => {
      if (
        explicitCreditsMicro !== undefined &&
        explicitCreditsMicro !== prevCreditsMicro
      ) {
        return assertPositiveIntMicro(
          explicitCreditsMicro,
          `${fieldBase}CreditsMicro`,
        );
      }
      if (explicitCredits !== undefined && explicitCredits !== prevCredits) {
        return assertPositiveIntMicro(
          creditsToCreditsMicro(explicitCredits),
          `${fieldBase}Credits`,
        );
      }
      if (prevMicroCny !== undefined && microCnyVal !== prevMicroCny) {
        return microCnyVal;
      }
      if (explicitCreditsMicro !== undefined) {
        return assertPositiveIntMicro(
          explicitCreditsMicro,
          `${fieldBase}CreditsMicro`,
        );
      }
      if (explicitCredits !== undefined) {
        return assertPositiveIntMicro(
          creditsToCreditsMicro(explicitCredits),
          `${fieldBase}Credits`,
        );
      }
      return microCnyVal;
    };

    const window5hCreditsMicro = resolveCreditsMicro(
      input.window5hCreditsMicro,
      input.window5hCredits,
      window5hMicroCny,
      existingPlan?.window5hMicroCny,
      existingPlan?.window5hCreditsMicro,
      existingPlan?.window5hCredits,
      'window5h',
    );
    const dailyLimitCreditsMicro = resolveCreditsMicro(
      input.dailyLimitCreditsMicro,
      input.dailyLimitCredits,
      dailyLimitMicroCny,
      existingPlan?.dailyLimitMicroCny,
      existingPlan?.dailyLimitCreditsMicro,
      existingPlan?.dailyLimitCredits,
      'dailyLimit',
    );
    const monthlyLimitCreditsMicro = resolveCreditsMicro(
      input.monthlyLimitCreditsMicro,
      input.monthlyLimitCredits,
      monthlyLimitMicroCny,
      existingPlan?.monthlyLimitMicroCny,
      existingPlan?.monthlyLimitCreditsMicro,
      existingPlan?.monthlyLimitCredits,
      'monthlyLimit',
    );
    const effectiveWindow5hMicro =
      window5hMicroCny > 0 ? window5hMicroCny : window5hCreditsMicro;
    const effectiveDailyMicro =
      dailyLimitMicroCny > 0 ? dailyLimitMicroCny : dailyLimitCreditsMicro;
    const effectiveMonthlyMicro =
      monthlyLimitMicroCny > 0 ? monthlyLimitMicroCny : monthlyLimitCreditsMicro;
    const resourceTier =
      input.resourceTier?.trim() || inferPlanResourceTier(code);
    const defaultFallbackPolicy: PlanFallbackPolicy =
      input.defaultFallbackPolicy === 'hard_stop'
        ? 'hard_stop'
        : 'fallback_to_wallet';
    const durationDays =
      input.durationDays !== undefined
        ? Math.max(1, Math.min(365, Math.round(input.durationDays)))
        : 30;
    const preferChannelGroup =
      input.preferChannelGroup?.trim() || 'economy_pool';
    const fallbackChannelGroup =
      input.fallbackChannelGroup?.trim() || 'official_pool';
    const allowedModels = Array.isArray(input.allowedModels)
      ? Array.from(
          new Set(
            input.allowedModels
              .map((m) => String(m).trim())
              .filter(Boolean),
          ),
        )
      : [];
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : 1;
    const sortOrder =
      input.sortOrder !== undefined && Number.isFinite(input.sortOrder)
        ? Math.round(input.sortOrder)
        : (existingPlan?.sortOrder ?? 50);
    const window5hEnabled =
      input.window5hEnabled !== undefined
        ? input.window5hEnabled
          ? 1
          : 0
        : existingPlan
          ? existingPlan.window5hEnabled
            ? 1
            : 0
          : 1;
    const dailyLimitEnabled =
      input.dailyLimitEnabled !== undefined
        ? input.dailyLimitEnabled
          ? 1
          : 0
        : existingPlan
          ? existingPlan.dailyLimitEnabled
            ? 1
            : 0
          : 1;
    const monthlyLimitEnabled =
      input.monthlyLimitEnabled !== undefined
        ? input.monthlyLimitEnabled
          ? 1
          : 0
        : existingPlan
          ? existingPlan.monthlyLimitEnabled
            ? 1
            : 0
          : 1;
    const badge =
      input.badge !== undefined
        ? String(input.badge).trim().slice(0, 40)
        : (existingPlan?.badge ?? getCatalogPlanMetadata(code)?.badge ?? '');
    const valueLeverage =
      input.valueLeverage !== undefined
        ? String(input.valueLeverage).trim().slice(0, 200)
        : (existingPlan?.valueLeverage ??
          getCatalogPlanMetadata(code)?.valueLeverage ??
          '');
    const maxConcurrency =
      input.maxConcurrency !== undefined && Number.isFinite(input.maxConcurrency)
        ? Math.max(1, Math.min(500, Math.round(input.maxConcurrency)))
        : (existingPlan?.maxConcurrency ??
          getCatalogPlanMetadata(code)?.maxConcurrency ??
          3);
    const rpmLimit =
      input.rpmLimit !== undefined && Number.isFinite(input.rpmLimit)
        ? Math.max(1, Math.min(100_000, Math.round(input.rpmLimit)))
        : (existingPlan?.rpmLimit ??
          getCatalogPlanMetadata(code)?.rpmLimit ??
          30);
    const targetUsers =
      input.targetUsers !== undefined
        ? String(input.targetUsers).trim().slice(0, 240)
        : (existingPlan?.targetUsers ??
          getCatalogPlanMetadata(code)?.targetUsers ??
          '');
    const billingUnit: PlanBillingUnit =
      input.billingUnit === 'cny'
        ? 'cny'
        : input.billingUnit === 'credits'
          ? 'credits'
          : (existingPlan?.billingUnit ?? 'credits');
    const now = Date.now();

    this.db.raw
      .prepare(
        `INSERT INTO subscription_plans (
          code, version, name, price_micro_cny, duration_days,
          window_5h_enabled, daily_limit_enabled, monthly_limit_enabled,
          window_5h_micro_cny, daily_limit_micro_cny, monthly_limit_micro_cny,
          window_5h_credits_micro, daily_limit_credits_micro, monthly_limit_credits_micro,
          resource_tier, default_fallback_policy,
          prefer_channel_group, fallback_channel_group, allowed_models_json,
          enabled, sort_order, updated_at,
          badge, value_leverage, max_concurrency, rpm_limit, target_users, billing_unit
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code) DO UPDATE SET
          version = subscription_plans.version + 1,
          name = excluded.name,
          price_micro_cny = excluded.price_micro_cny,
          duration_days = excluded.duration_days,
          window_5h_enabled = excluded.window_5h_enabled,
          daily_limit_enabled = excluded.daily_limit_enabled,
          monthly_limit_enabled = excluded.monthly_limit_enabled,
          window_5h_micro_cny = excluded.window_5h_micro_cny,
          daily_limit_micro_cny = excluded.daily_limit_micro_cny,
          monthly_limit_micro_cny = excluded.monthly_limit_micro_cny,
          window_5h_credits_micro = excluded.window_5h_credits_micro,
          daily_limit_credits_micro = excluded.daily_limit_credits_micro,
          monthly_limit_credits_micro = excluded.monthly_limit_credits_micro,
          resource_tier = excluded.resource_tier,
          default_fallback_policy = excluded.default_fallback_policy,
          prefer_channel_group = excluded.prefer_channel_group,
          fallback_channel_group = excluded.fallback_channel_group,
          allowed_models_json = excluded.allowed_models_json,
          enabled = excluded.enabled,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at,
          badge = excluded.badge,
          value_leverage = excluded.value_leverage,
          max_concurrency = excluded.max_concurrency,
          rpm_limit = excluded.rpm_limit,
          target_users = excluded.target_users,
          billing_unit = excluded.billing_unit`,
      )
      .run(
        code,
        name,
        priceMicroCny,
        durationDays,
        window5hEnabled,
        dailyLimitEnabled,
        monthlyLimitEnabled,
        effectiveWindow5hMicro,
        effectiveDailyMicro,
        effectiveMonthlyMicro,
        window5hCreditsMicro,
        dailyLimitCreditsMicro,
        monthlyLimitCreditsMicro,
        resourceTier,
        defaultFallbackPolicy,
        preferChannelGroup,
        fallbackChannelGroup,
        JSON.stringify(allowedModels),
        enabled,
        sortOrder,
        now,
        badge,
        valueLeverage,
        maxConcurrency,
        rpmLimit,
        targetUsers,
        billingUnit,
      );

    this.invalidateCache();
    return this.getPlanByCode(code)!;
  }

  public deletePlan(code: string): { deleted: boolean } {
    const cleanCode = code.trim();
    if (!cleanCode) {
      throw new SubscriptionError('invalid_input', '套餐 code 不能为空', 400);
    }
    const existing = this.getPlanByCode(cleanCode);
    if (!existing) {
      throw new SubscriptionError('plan_not_found', `未找到套餐 ${cleanCode}`, 404);
    }
    const activeRef = this.db.raw
      .prepare(
        "SELECT COUNT(1) AS cnt FROM user_subscriptions WHERE plan_code = ? AND status = 'active'",
      )
      .get(cleanCode) as { cnt?: number } | undefined;
    if (Number(activeRef?.cnt ?? 0) > 0) {
      throw new SubscriptionError(
        'invalid_input',
        `套餐「${existing.name}」仍有 ${Number(activeRef?.cnt ?? 0)} 位在用订阅用户，请先停售下架而非直接删除`,
        409,
      );
    }
    this.db.raw
      .prepare('DELETE FROM subscription_plans WHERE code = ?')
      .run(cleanCode);
    this.invalidateCache();
    return { deleted: true };
  }

  public getSubscriptionById(id: string): UserSubscriptionRecord | null {
    const cleanId = id.trim();
    if (!cleanId) return null;
    const row = this.db.raw
      .prepare('SELECT * FROM user_subscriptions WHERE id = ? LIMIT 1')
      .get(cleanId) as UserSubscriptionRow | undefined;
    return row ? mapSubscriptionRow(row) : null;
  }

  public getSubscriptionBySourceOrderId(
    sourceOrderId: string,
  ): UserSubscriptionRecord | null {
    const clean = sourceOrderId.trim();
    if (!clean) return null;
    const row = this.db.raw
      .prepare(
        'SELECT * FROM user_subscriptions WHERE source_order_id = ? LIMIT 1',
      )
      .get(clean) as UserSubscriptionRow | undefined;
    return row ? mapSubscriptionRow(row) : null;
  }

  public getActiveSubscriptionForUser(
    userId: string,
    now = Date.now(),
  ): ActiveUserSubscription | null {
    const cleanUserId = userId.trim();
    if (!cleanUserId) return null;
    if (!this.checkHasAnyActiveSub()) return null;
    const cached = this.activeByUserCache.get(cleanUserId);
    if (cached !== undefined) {
      if (!cached) return null;
      if (cached.subscription.expiresAt > now) return cached;
      this.invalidateCache();
    }
    if (!this.stmtActiveByUser) {
      this.stmtActiveByUser = this.db.raw.prepare(
        `SELECT * FROM user_subscriptions
         WHERE user_id = ? AND status = 'active'
         ORDER BY expires_at DESC, created_at DESC
         LIMIT 1`,
      );
    }
    const row = this.stmtActiveByUser.get(cleanUserId) as
      | UserSubscriptionRow
      | undefined;
    if (!row) {
      if (this.activeByUserCache.size > 4096) this.activeByUserCache.clear();
      this.activeByUserCache.set(cleanUserId, null);
      return null;
    }
    const hydrated = this.hydrateActiveRow(row, now);
    if (this.activeByUserCache.size > 4096) this.activeByUserCache.clear();
    this.activeByUserCache.set(cleanUserId, hydrated);
    return hydrated;
  }

  public getActiveSubscriptionForWallet(
    walletMemberId: string,
    now = Date.now(),
  ): ActiveUserSubscription | null {
    const cleanWalletId = walletMemberId.trim();
    if (!cleanWalletId) return null;
    if (!this.checkHasAnyActiveSub()) return null;
    const cached = this.activeByWalletCache.get(cleanWalletId);
    if (cached !== undefined) {
      if (!cached) return null;
      if (cached.subscription.expiresAt > now) return cached;
      this.invalidateCache();
    }
    if (!this.stmtActiveByWallet) {
      this.stmtActiveByWallet = this.db.raw.prepare(
        `SELECT * FROM user_subscriptions
         WHERE wallet_member_id = ? AND status = 'active'
         ORDER BY expires_at DESC, created_at DESC
         LIMIT 1`,
      );
    }
    const row = this.stmtActiveByWallet.get(cleanWalletId) as
      | UserSubscriptionRow
      | undefined;
    if (!row) {
      if (this.activeByWalletCache.size > 4096) {
        this.activeByWalletCache.clear();
      }
      this.activeByWalletCache.set(cleanWalletId, null);
      return null;
    }
    const hydrated = this.hydrateActiveRow(row, now);
    if (this.activeByWalletCache.size > 4096) {
      this.activeByWalletCache.clear();
    }
    this.activeByWalletCache.set(cleanWalletId, hydrated);
    return hydrated;
  }

  public getActiveSubscriptionForCaller(
    ownerUserId?: string | null,
    walletMemberId?: string | null,
    now = Date.now(),
  ): ActiveUserSubscription | null {
    if (!this.checkHasAnyActiveSub()) return null;
    if (ownerUserId) {
      const byUser = this.getActiveSubscriptionForUser(ownerUserId, now);
      if (byUser) return byUser;
    }
    if (walletMemberId) {
      const byWallet = this.getActiveSubscriptionForWallet(walletMemberId, now);
      if (byWallet) return byWallet;
    }
    return null;
  }

  private hydrateActiveRow(
    row: UserSubscriptionRow,
    now: number,
  ): ActiveUserSubscription | null {
    const sub = mapSubscriptionRow(row);
    if (sub.expiresAt <= now) {
      try {
        this.db.raw
          .prepare(
            "UPDATE user_subscriptions SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'active'",
          )
          .run(now, sub.id);
      } catch {
        // Ignore transient write error during read-time expiration sweep
      }
      this.invalidateCache();
      return null;
    }
    const livePlan = this.getPlanByCode(sub.planCode);
    const effectivePlan = applySnapshotToPlan(livePlan, sub);
    if (!effectivePlan) return null;
    return { subscription: sub, plan: effectivePlan };
  }

  public listUserSubscriptions(options?: {
    userId?: string;
    status?: SubscriptionStatus;
    limit?: number;
    offset?: number;
  }): {
    items: Array<UserSubscriptionRecord & { planName: string }>;
    total: number;
  } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options?.userId?.trim()) {
      clauses.push('s.user_id = ?');
      params.push(options.userId.trim());
    }
    if (options?.status) {
      clauses.push('s.status = ?');
      params.push(options.status);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(
      1,
      Math.min(200, Math.floor(options?.limit ?? 50)),
    );
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));

    const countRow = this.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM user_subscriptions s ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined;

    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT s.*, COALESCE(p.name, s.plan_code) AS plan_name
           FROM user_subscriptions s
           LEFT JOIN subscription_plans p ON p.code = s.plan_code
           ${whereSql}
           ORDER BY s.created_at DESC, s.id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as Array<
        UserSubscriptionRow & { plan_name: string }
      >,
    );

    return {
      items: rows.map((row) => ({
        ...mapSubscriptionRow(row),
        planName: String(row.plan_name ?? row.plan_code),
      })),
      total: Number(countRow?.cnt ?? 0),
    };
  }

  /**
   * Idempotent activation entrypoint for Line 1 payment webhooks & operator manual grants.
   * Same `sourceOrderId` replays cleanly without double-extending.
   */
  public activateUserSubscriptionFromOrder(
    input: ActivateUserSubscriptionFromOrderInput,
  ): ActivateUserSubscriptionResult {
    const userId = input.userId?.trim();
    const planCode = input.planCode?.trim();
    const sourceOrderId = input.sourceOrderId?.trim();
    if (!userId) {
      throw new SubscriptionError('invalid_input', 'userId 不能为空', 400);
    }
    if (!planCode) {
      throw new SubscriptionError('invalid_input', 'planCode 不能为空', 400);
    }
    if (!sourceOrderId) {
      throw new SubscriptionError(
        'invalid_input',
        'sourceOrderId 不能为空（用于幂等防重）',
        400,
      );
    }

    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();

    this.invalidateCache();
    try {
      return this.db.withSavepoint('sp_activate_user_subscription', () => {
      // 1. Idempotency check by source_order_id
      const existingByOrder = this.getSubscriptionBySourceOrderId(sourceOrderId);
      if (existingByOrder) {
        const existingPlan = applySnapshotToPlan(
          this.getPlanByCode(existingByOrder.planCode),
          existingByOrder,
        );
        if (!existingPlan) {
          throw new SubscriptionError(
            'plan_not_found',
            `套餐 ${existingByOrder.planCode} 不存在`,
            404,
          );
        }
        return {
          subscription: existingByOrder,
          plan: existingPlan,
          idempotentReplay: true,
          extendedExisting: false,
        };
      }

      // 2. Validate target plan
      const plan = this.getPlanByCode(planCode);
      if (!plan) {
        throw new SubscriptionError(
          'plan_not_found',
          `套餐 "${planCode}" 不存在`,
          404,
        );
      }
      if (!plan.enabled && !input.allowDisabledPlan) {
        throw new SubscriptionError(
          'plan_disabled',
          `套餐 "${plan.name}" 当前已停售`,
          409,
        );
      }

      // 3. Resolve walletMemberId from users table if not passed
      let walletMemberId = input.walletMemberId?.trim() || null;
      if (!walletMemberId) {
        const userRow = this.db.raw
          .prepare('SELECT wallet_member_id FROM users WHERE id = ? LIMIT 1')
          .get(userId) as { wallet_member_id?: string | null } | undefined;
        if (userRow?.wallet_member_id) {
          walletMemberId = String(userRow.wallet_member_id);
        }
      }

      const durationDays = Math.max(
        1,
        Math.min(365, Math.round(input.durationDays ?? plan.durationDays)),
      );
      const durationMs = durationDays * DAY_MS;

      // 4. Check existing active subscription for this user
      const activeExisting = this.getActiveSubscriptionForUser(userId, now);
      let startedAt = now;
      let expiresAt = now + durationMs;
      const autoFallbackDefault =
        input.planSnapshot?.fallbackPolicy === 'hard_stop'
          ? false
          : plan.defaultFallbackPolicy === 'hard_stop'
            ? false
            : true;
      let autoFallbackWallet = input.autoFallbackWallet ?? autoFallbackDefault;
      let extendedExisting = false;
      const orderContributions: SubscriptionOrderContribution[] = [];

      if (activeExisting) {
        const prev = activeExisting.subscription;
        if (input.autoFallbackWallet === undefined) {
          autoFallbackWallet = prev.autoFallbackWallet;
        }
        if (prev.planCode === plan.code && prev.expiresAt > now) {
          startedAt = prev.startedAt;
          expiresAt = prev.expiresAt + durationMs;
          extendedExisting = true;
          const prevMetaRow = this.db.raw
            .prepare('SELECT meta_json FROM user_subscriptions WHERE id = ? LIMIT 1')
            .get(prev.id) as { meta_json?: string | null } | undefined;
          const prevMeta = parseSubscriptionMeta(prevMetaRow?.meta_json);
          if (
            prevMeta.orderContributions &&
            prevMeta.orderContributions.length > 0
          ) {
            for (const entry of prevMeta.orderContributions) {
              orderContributions.push({ ...entry });
            }
          } else if (prev.sourceOrderId) {
            orderContributions.push({
              orderId: prev.sourceOrderId,
              addedDurationMs: Math.max(0, prev.expiresAt - prev.startedAt),
              refundedDurationMs: 0,
              activatedAt: prev.createdAt,
            });
          }
        }
        // Supersede previous active subscription row while preserving its source_order_id audit record
        this.db.raw
          .prepare(
            "UPDATE user_subscriptions SET status = 'expired', updated_at = ? WHERE id = ?",
          )
          .run(now, prev.id);
      }

      orderContributions.push({
        orderId: sourceOrderId,
        addedDurationMs: durationMs,
        refundedDurationMs: 0,
        activatedAt: now,
      });

      const resolvedSnapshot: SubscriptionPlanSnapshot = input.planSnapshot
        ? {
            ...input.planSnapshot,
            fallbackPolicy: autoFallbackWallet
              ? 'fallback_to_wallet'
              : 'hard_stop',
          }
        : buildPlanSnapshotFromPlan(
            plan,
            autoFallbackWallet ? 'fallback_to_wallet' : 'hard_stop',
          );

      const newId = `sub_${randomHex(6)}`;
      this.db.raw
        .prepare(
          `INSERT INTO user_subscriptions (
            id, user_id, wallet_member_id, plan_code, plan_version, plan_snapshot_json, status,
            started_at, expires_at, source_order_id, auto_fallback_wallet,
            meta_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId,
          userId,
          walletMemberId,
          plan.code,
          resolvedSnapshot.version,
          JSON.stringify(resolvedSnapshot),
          startedAt,
          expiresAt,
          sourceOrderId,
          autoFallbackWallet ? 1 : 0,
          JSON.stringify({ orderContributions }),
          now,
          now,
        );

      // Carry over active-cycle 5m buckets on same-plan renewal so 5h/daily/monthly limits stay exact
      if (activeExisting && extendedExisting) {
        const cycleDurationMs = resolvedSnapshot.durationDays * DAY_MS;
        const currentCycleStart =
          startedAt +
          Math.floor(Math.max(0, now - startedAt) / cycleDurationMs) *
            cycleDurationMs;
        const copySinceMs = Math.min(
          alignBucketStartMs(currentCycleStart),
          getWindow5hMinBucketStartMs(now),
          getBeijingDayStartMs(now),
        );
        this.buckets.copyBucketsToSubscription(
          activeExisting.subscription.id,
          newId,
          copySinceMs,
          true,
        );
      }

      const created = this.getSubscriptionById(newId)!;
      const effectivePlan = applySnapshotToPlan(plan, created) ?? plan;
      return {
        subscription: created,
        plan: effectivePlan,
        idempotentReplay: false,
        extendedExisting,
      };
      });
    } finally {
      this.invalidateCache();
    }
  }

  public extendSubscription(
    subscriptionId: string,
    extendDays: number,
    now = Date.now(),
  ): UserSubscriptionRecord {
    const safeDays = Math.round(extendDays);
    if (!Number.isFinite(safeDays) || safeDays < 1 || safeDays > 365) {
      throw new SubscriptionError(
        'invalid_input',
        '延期天数必须在 1 到 365 天之间',
        400,
      );
    }
    const existing = this.getSubscriptionById(subscriptionId);
    if (!existing) {
      throw new SubscriptionError('subscription_not_found', '订阅记录不存在', 404);
    }
    const baseMs = Math.max(now, existing.expiresAt);
    const nextExpiresAt = baseMs + safeDays * DAY_MS;
    this.db.raw
      .prepare(
        `UPDATE user_subscriptions
         SET status = 'active',
             expires_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(nextExpiresAt, now, existing.id);
    this.invalidateCache();
    return this.getSubscriptionById(existing.id)!;
  }

  public cancelSubscription(
    subscriptionId: string,
    now = Date.now(),
  ): UserSubscriptionRecord {
    const existing = this.getSubscriptionById(subscriptionId);
    if (!existing) {
      throw new SubscriptionError('subscription_not_found', '订阅记录不存在', 404);
    }
    this.db.raw
      .prepare(
        `UPDATE user_subscriptions
         SET status = 'canceled',
             updated_at = ?
         WHERE id = ?`,
      )
      .run(now, existing.id);
    this.invalidateCache();
    return this.getSubscriptionById(existing.id)!;
  }

  /**
   * Precisely rolls back duration contributed by a refunded/disputed plan order
   * (whether initial purchase or same-plan renewal) without falsely canceling
   * sibling paid renewals or letting refunded renewals linger for free.
   */
  public rollbackSubscriptionForOrderRefund(
    input: RollbackSubscriptionForOrderRefundInput,
  ): RollbackSubscriptionForOrderRefundResult {
    const cleanOrderId = input.sourceOrderId?.trim();
    const cleanUserId = input.userId?.trim() ?? '';
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const rawRatio = input.refundRatio === undefined ? 1 : Number(input.refundRatio);
    const refundRatio = Number.isFinite(rawRatio) ? Math.max(0, Math.min(1, rawRatio)) : 1;

    if (!cleanOrderId || refundRatio <= 0) {
      return emptyRollbackResult();
    }

    this.invalidateCache();
    try {
      return this.db.withSavepoint('sp_rollback_subscription_refund', () => {
        const sourceRow = this.db.raw
          .prepare('SELECT * FROM user_subscriptions WHERE source_order_id = ? LIMIT 1')
          .get(cleanOrderId) as UserSubscriptionRow | undefined;

        const effectiveUserId = cleanUserId || (sourceRow ? String(sourceRow.user_id) : '');
        if (!effectiveUserId || (sourceRow && cleanUserId && String(sourceRow.user_id) !== cleanUserId)) {
          return emptyRollbackResult();
        }

        const activeRow = this.db.raw
          .prepare(
            `SELECT * FROM user_subscriptions
             WHERE user_id = ? AND status = 'active'
             ORDER BY expires_at DESC, created_at DESC
             LIMIT 1`,
          )
          .get(effectiveUserId) as UserSubscriptionRow | undefined;

        let targetRow: UserSubscriptionRow | undefined;
        let targetMeta: SubscriptionMeta = {};
        let contribution: SubscriptionOrderContribution | undefined;

        if (activeRow) {
          targetMeta = parseSubscriptionMeta(activeRow.meta_json);
          const existingContributions = targetMeta.orderContributions ?? [];
          const found = existingContributions.find((c) => c.orderId === cleanOrderId);
          if (found) {
            targetRow = activeRow;
            contribution = found;
          } else {
            const belongsToActiveChain =
              String(activeRow.source_order_id ?? '') === cleanOrderId ||
              (sourceRow !== undefined &&
                String(sourceRow.plan_code) === String(activeRow.plan_code) &&
                Math.round(Number(sourceRow.started_at)) === Math.round(Number(activeRow.started_at)));

            if (belongsToActiveChain) {
              if (sourceRow && String(sourceRow.status) === 'canceled') {
                const currentExpires = Math.round(Number(activeRow.expires_at));
                return {
                  matched: true,
                  action: 'idempotent_replay' as const,
                  subscription: mapSubscriptionRow(activeRow),
                  deductedDurationMs: 0,
                  previousExpiresAt: currentExpires,
                  nextExpiresAt: currentExpires,
                };
              }
              const plan = this.getPlanByCode(String(activeRow.plan_code));
              const fallbackDays =
                typeof input.durationDays === 'number' &&
                Number.isFinite(input.durationDays) &&
                input.durationDays > 0
                  ? Math.max(1, Math.min(365, Math.round(input.durationDays)))
                  : (plan?.durationDays ?? 30);
              contribution = {
                orderId: cleanOrderId,
                addedDurationMs: fallbackDays * DAY_MS,
                refundedDurationMs: 0,
                activatedAt: Math.round(Number(sourceRow?.created_at ?? activeRow.created_at)),
              };
              targetMeta = { ...targetMeta, orderContributions: [...existingContributions, contribution] };
              targetRow = activeRow;
            }
          }
        }

        if (!targetRow || !contribution) {
          if (!sourceRow) return emptyRollbackResult();
          const sourceExpires = Math.round(Number(sourceRow.expires_at));
          if (String(sourceRow.status) === 'canceled') {
            return {
              matched: true,
              action: 'idempotent_replay' as const,
              subscription: mapSubscriptionRow(sourceRow),
              deductedDurationMs: 0,
              previousExpiresAt: sourceExpires,
              nextExpiresAt: sourceExpires,
            };
          }
          if (refundRatio >= 1) {
            this.db.raw
              .prepare("UPDATE user_subscriptions SET status = 'canceled', updated_at = ? WHERE id = ?")
              .run(now, String(sourceRow.id));
            return {
              matched: true,
              action: 'canceled' as const,
              subscription: this.getSubscriptionById(String(sourceRow.id))!,
              deductedDurationMs: 0,
              previousExpiresAt: sourceExpires,
              nextExpiresAt: sourceExpires,
            };
          }
          return {
            matched: true,
            action: 'none' as const,
            subscription: mapSubscriptionRow(sourceRow),
            deductedDurationMs: 0,
            previousExpiresAt: sourceExpires,
            nextExpiresAt: sourceExpires,
          };
        }

        const prevExpiresAt = Math.round(Number(targetRow.expires_at));
        const remainingContributionMs = Math.max(
          0,
          contribution.addedDurationMs - contribution.refundedDurationMs,
        );
        const markSupersededSourceCanceled = (): void => {
          if (
            sourceRow &&
            String(sourceRow.id) !== String(targetRow!.id) &&
            String(sourceRow.status) !== 'canceled'
          ) {
            this.db.raw
              .prepare("UPDATE user_subscriptions SET status = 'canceled', updated_at = ? WHERE id = ?")
              .run(now, String(sourceRow.id));
          }
        };

        if (remainingContributionMs <= 0) {
          markSupersededSourceCanceled();
          return {
            matched: true,
            action: 'idempotent_replay' as const,
            subscription: mapSubscriptionRow(targetRow),
            deductedDurationMs: 0,
            previousExpiresAt: prevExpiresAt,
            nextExpiresAt: prevExpiresAt,
          };
        }

        const requestedDeductMs =
          refundRatio >= 1
            ? contribution.addedDurationMs
            : Math.round(contribution.addedDurationMs * refundRatio);
        const deductMs = Math.min(remainingContributionMs, Math.max(0, requestedDeductMs));
        contribution.refundedDurationMs = Math.min(
          contribution.addedDurationMs,
          contribution.refundedDurationMs + deductMs,
        );

        const nextExpiresAt = prevExpiresAt - deductMs;
        const nextStatus: SubscriptionStatus = nextExpiresAt <= now ? 'canceled' : 'active';
        this.db.raw
          .prepare(
            `UPDATE user_subscriptions
             SET status = ?, expires_at = ?, meta_json = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(nextStatus, nextExpiresAt, JSON.stringify(targetMeta), now, String(targetRow.id));

        if (contribution.refundedDurationMs >= contribution.addedDurationMs) {
          markSupersededSourceCanceled();
        }

        return {
          matched: true,
          action: nextStatus === 'canceled' ? ('canceled' as const) : ('shortened' as const),
          subscription: this.getSubscriptionById(String(targetRow.id))!,
          deductedDurationMs: deductMs,
          previousExpiresAt: prevExpiresAt,
          nextExpiresAt,
        };
      });
    } finally {
      this.invalidateCache();
    }
  }

  public cancelSubscriptionBySourceOrder(
    sourceOrderId: string,
    opts?:
      | number
      | {
          userId?: string;
          refundRatio?: number;
          durationDays?: number;
          now?: number;
        },
  ): RollbackSubscriptionForOrderRefundResult {
    const normalized =
      typeof opts === 'number' ? { now: opts } : (opts ?? {});
    let userId = normalized.userId?.trim() ?? '';
    if (!userId) {
      const sub = this.getSubscriptionBySourceOrderId(sourceOrderId);
      if (sub) userId = sub.userId;
    }
    return this.rollbackSubscriptionForOrderRefund({
      userId,
      sourceOrderId,
      refundRatio: normalized.refundRatio,
      durationDays: normalized.durationDays,
      now: normalized.now,
    });
  }

  public setAutoFallbackWallet(
    subscriptionId: string,
    userId: string,
    autoFallbackWallet: boolean,
    now = Date.now(),
  ): UserSubscriptionRecord {
    const existing = this.getSubscriptionById(subscriptionId);
    if (!existing || existing.userId !== userId) {
      throw new SubscriptionError('subscription_not_found', '订阅记录不存在', 404);
    }
    this.db.raw
      .prepare(
        `UPDATE user_subscriptions
         SET auto_fallback_wallet = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(autoFallbackWallet ? 1 : 0, now, existing.id);
    this.invalidateCache();
    return this.getSubscriptionById(existing.id)!;
  }

  public precheckSubscriptionOrder(
    userId: string,
    planCode: string,
    now = Date.now(),
  ): {
    eligible: boolean;
    action: 'new' | 'renew' | 'upgrade' | 'switch';
    plan: SubscriptionPlanRecord;
    currentSubscription: UserSubscriptionRecord | null;
    currentPlan: SubscriptionPlanRecord | null;
    projectedStartedAt: number;
    projectedExpiresAt: number;
    priceMicroCny: number;
    priceCredits: number;
    note: string;
  } {
    const plan = this.getPlanByCode(planCode);
    if (!plan) {
      throw new SubscriptionError(
        'plan_not_found',
        `套餐 "${planCode}" 不存在`,
        404,
      );
    }
    if (!plan.enabled) {
      throw new SubscriptionError(
        'plan_disabled',
        `套餐 "${plan.name}" 当前暂未开放购买`,
        409,
      );
    }
    const active = this.getActiveSubscriptionForUser(userId, now);
    const durationMs = plan.durationDays * DAY_MS;

    if (!active) {
      return {
        eligible: true,
        action: 'new',
        plan,
        currentSubscription: null,
        currentPlan: null,
        projectedStartedAt: now,
        projectedExpiresAt: now + durationMs,
        priceMicroCny: plan.priceMicroCny,
        priceCredits: plan.priceCredits,
        note: `新开通 ${plan.name}，有效期 ${plan.durationDays} 天。`,
      };
    }

    if (active.plan.code === plan.code) {
      return {
        eligible: true,
        action: 'renew',
        plan,
        currentSubscription: active.subscription,
        currentPlan: active.plan,
        projectedStartedAt: active.subscription.startedAt,
        projectedExpiresAt: active.subscription.expiresAt + durationMs,
        priceMicroCny: plan.priceMicroCny,
        priceCredits: plan.priceCredits,
        note: `续费 ${plan.name}，将在现有到期时间基础上顺延 ${plan.durationDays} 天。`,
      };
    }

    const isUpgrade = plan.priceMicroCny > active.plan.priceMicroCny;
    return {
      eligible: true,
      action: isUpgrade ? 'upgrade' : 'switch',
      plan,
      currentSubscription: active.subscription,
      currentPlan: active.plan,
      projectedStartedAt: now,
      projectedExpiresAt: now + durationMs,
      priceMicroCny: plan.priceMicroCny,
      priceCredits: plan.priceCredits,
      note: isUpgrade
        ? `从 ${active.plan.name} 升级至 ${plan.name}，立即生效并刷新 5h/日/月配额。`
        : `从 ${active.plan.name} 切换至 ${plan.name}，立即生效并按新档位配额结算。`,
    };
  }

  public getSubscriptionUsageDetail(
    active: ActiveUserSubscription,
    now = Date.now(),
    pendingPlanMicroCny = 0,
  ): SubscriptionUsageDetailView {
    const safePending = Math.max(0, Math.round(pendingPlanMicroCny));
    const usage = this.buckets.getWindowUsage(
      active.subscription.id,
      active.subscription.startedAt,
      now,
      active.plan.durationDays * DAY_MS,
    );

    const quota = computePlanRemainingQuota({
      window5hEnabled: active.plan.window5hEnabled,
      dailyLimitEnabled: active.plan.dailyLimitEnabled,
      monthlyLimitEnabled: active.plan.monthlyLimitEnabled,
      window5hLimitMicroCny: active.plan.window5hMicroCny,
      dailyLimitMicroCny: active.plan.dailyLimitMicroCny,
      monthlyLimitMicroCny: active.plan.monthlyLimitMicroCny,
      used5hMicroCny: usage.window5hSpentMicroCny,
      usedDailyMicroCny: usage.dailySpentMicroCny,
      usedMonthlyMicroCny: usage.monthlySpentMicroCny,
      pendingPlanMicroCny: safePending,
    });
    const remaining5hMicroCny = quota.remaining5hMicroCny;
    const remainingDailyMicroCny = quota.remainingDailyMicroCny;
    const remainingMonthlyMicroCny = quota.remainingMonthlyMicroCny;
    const planRemainingMicroCny = quota.planRemainingMicroCny;
    const limitingWindow = quota.limitingWindow;

    const pct = (enabled: boolean, used: number, limit: number): number => {
      if (!enabled) return 0;
      if (limit <= 0) return 100;
      return Math.min(100, Math.round((used / limit) * 1000) / 10);
    };

    const remainingDays = Math.max(
      0,
      Math.ceil((active.subscription.expiresAt - now) / DAY_MS),
    );

    return {
      subscription: active.subscription,
      plan: active.plan,
      usage,
      pendingPlanMicroCny: safePending,
      remaining5hMicroCny,
      remainingDailyMicroCny,
      remainingMonthlyMicroCny,
      planRemainingMicroCny,
      planRemainingCredits:
        planRemainingMicroCny >= UNLIMITED_PLAN_QUOTA_MICRO
          ? 0
          : microCnyToCredits(planRemainingMicroCny),
      limitingWindow,
      window5hPercent: pct(
        active.plan.window5hEnabled,
        usage.window5hSpentMicroCny + safePending,
        active.plan.window5hMicroCny,
      ),
      dailyPercent: pct(
        active.plan.dailyLimitEnabled,
        usage.dailySpentMicroCny + safePending,
        active.plan.dailyLimitMicroCny,
      ),
      monthlyPercent: pct(
        active.plan.monthlyLimitEnabled,
        usage.monthlySpentMicroCny + safePending,
        active.plan.monthlyLimitMicroCny,
      ),
      remainingDays,
    };
  }
}

const repoRegistry = new WeakMap<FlashDatabase, SubscriptionRepository>();

export function getSubscriptionRepository(
  db: FlashDatabase,
): SubscriptionRepository {
  let repo = repoRegistry.get(db);
  if (!repo) {
    repo = new SubscriptionRepository(db);
    repoRegistry.set(db, repo);
  }
  return repo;
}

/**
 * Standalone exported helper for payment callback integration (Phase 2A Line 1).
 * Idempotent by `sourceOrderId` and executes atomically within a SQLite SAVEPOINT.
 */
export function activateUserSubscriptionFromOrder(
  db: FlashDatabase,
  input: ActivateUserSubscriptionFromOrderInput,
): ActivateUserSubscriptionResult {
  return getSubscriptionRepository(db).activateUserSubscriptionFromOrder(input);
}

/**
 * Standalone exported helper for payment refund/dispute reversal (Phase 2A Audit P0-8).
 * Precisely rolls back only the duration contributed by `sourceOrderId`, preserving
 * sibling paid same-plan renewals and preventing free-riding on refunded renewals.
 */
export function rollbackSubscriptionForOrderRefund(
  db: FlashDatabase,
  input: RollbackSubscriptionForOrderRefundInput,
): RollbackSubscriptionForOrderRefundResult {
  return getSubscriptionRepository(db).rollbackSubscriptionForOrderRefund(input);
}

export function cancelSubscriptionBySourceOrder(
  db: FlashDatabase,
  sourceOrderId: string,
  opts?:
    | number
    | {
        userId?: string;
        refundRatio?: number;
        durationDays?: number;
        now?: number;
      },
): RollbackSubscriptionForOrderRefundResult {
  return getSubscriptionRepository(db).cancelSubscriptionBySourceOrder(
    sourceOrderId,
    opts,
  );
}
