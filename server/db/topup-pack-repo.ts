import {
  DEFAULT_RECHARGE_CREDITS_PER_CNY,
  cnyMicroToCreditsMicroWithTail,
  creditsMicroToCredits,
  creditsPerCnyToMicro,
  type CreditRoundingMode,
} from '../core/credits/units.js';
import {
  MICRO_CNY_PER_CNY,
  PAYG_TOPUP_TIERS,
  VALID_PAYMENT_PROVIDERS,
  type PaygTopupTierSpec,
  type PaymentProviderId,
} from '../core/payments/types.js';
import { toPlainArray, type FlashDatabase } from './sqlite.js';

export type TopupDisplayUnit = 'credits' | 'cny';

export interface TopupPackRecord extends PaygTopupTierSpec {
  bonusBps: number;
  firstOnlineOnly: boolean;
  displayUnit: TopupDisplayUnit;
  enabled: boolean;
  sortOrder: number;
  updatedAt: number;
}

export interface UpsertTopupPackInput {
  id: string;
  name: string;
  badge?: string | null;
  amountMicroCny: number;
  bonusRate?: number;
  bonusMicroCny?: number;
  limitPerUser?: number | null;
  firstOnlineOnly?: boolean;
  supportedProviders?: readonly PaymentProviderId[];
  eligibleForReferral?: boolean;
  highlightNote?: string;
  displayUnit?: TopupDisplayUnit;
  enabled?: boolean;
  sortOrder?: number;
}

interface TopupPackRow extends Record<string, unknown> {
  id: string;
  name: string;
  badge: string | null;
  amount_micro_cny: number;
  bonus_rate: number;
  bonus_micro_cny: number;
  limit_per_user: number | null;
  first_online_only: number;
  supported_providers_json: string;
  eligible_for_referral: number;
  highlight_note: string;
  display_unit: string;
  enabled: number;
  sort_order: number;
  updated_at: number;
}

export class TopupPackError extends Error {
  constructor(
    public readonly code: 'invalid_input' | 'pack_not_found' | 'pack_disabled',
    message: string,
    public readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'TopupPackError';
  }
}

function parseProviders(raw: string | null | undefined): PaymentProviderId[] {
  const fallback: PaymentProviderId[] = [
    'epay',
    'stripe',
    'alipay_official',
    'wechat_official',
  ];
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return fallback;
    const valid = parsed.filter(
      (p): p is PaymentProviderId =>
        typeof p === 'string' && VALID_PAYMENT_PROVIDERS.has(p as PaymentProviderId),
    );
    return valid.length > 0 ? Array.from(new Set(valid)) : fallback;
  } catch {
    return fallback;
  }
}

function mapPackRow(
  row: TopupPackRow,
  rechargeCreditsPerCny: number,
  roundingMode: CreditRoundingMode,
): TopupPackRecord {
  const amountMicroCny = Math.max(0, Math.round(Number(row.amount_micro_cny ?? 0)));
  const bonusMicroCny = Math.max(0, Math.round(Number(row.bonus_micro_cny ?? 0)));
  const bonusRate =
    Number.isFinite(Number(row.bonus_rate)) && Number(row.bonus_rate) >= 0
      ? Number(row.bonus_rate)
      : amountMicroCny > 0
        ? bonusMicroCny / amountMicroCny
        : 0;
  const totalMicroCny = amountMicroCny + bonusMicroCny;
  const rateMicro = creditsPerCnyToMicro(rechargeCreditsPerCny);
  const baseConv = cnyMicroToCreditsMicroWithTail(
    amountMicroCny,
    rateMicro,
    roundingMode,
  );
  const bonusConv = cnyMicroToCreditsMicroWithTail(
    bonusMicroCny,
    rateMicro,
    roundingMode,
  );
  const baseCredits = creditsMicroToCredits(baseConv.creditsMicro);
  const bonusCredits = creditsMicroToCredits(bonusConv.creditsMicro);
  const totalCredits = creditsMicroToCredits(
    baseConv.creditsMicro + bonusConv.creditsMicro,
  );
  const limitRaw = row.limit_per_user;
  const limitPerUser =
    limitRaw !== null && limitRaw !== undefined && Number(limitRaw) > 0
      ? Math.round(Number(limitRaw))
      : null;

  return {
    id: String(row.id),
    name: String(row.name),
    badge: row.badge && String(row.badge).trim() ? String(row.badge).trim() : null,
    amountCny: Math.round(amountMicroCny) / MICRO_CNY_PER_CNY,
    amountMicroCny,
    baseCredits,
    bonusRate: Math.round(bonusRate * 10_000) / 10_000,
    bonusBps: Math.round(bonusRate * 10_000),
    bonusCredits,
    bonusMicroCny,
    totalCredits,
    totalMicroCny,
    limitPerUser,
    firstOnlineOnly: Number(row.first_online_only ?? 0) !== 0,
    supportedProviders: parseProviders(row.supported_providers_json),
    eligibleForReferral: Number(row.eligible_for_referral ?? 1) !== 0,
    referralBaseCredits: baseCredits,
    highlightNote: String(row.highlight_note ?? ''),
    displayUnit: row.display_unit === 'cny' ? 'cny' : 'credits',
    enabled: Number(row.enabled ?? 1) !== 0,
    sortOrder: Math.round(Number(row.sort_order ?? 0)),
    updatedAt: Math.round(Number(row.updated_at ?? 0)),
  };
}

export class TopupPackRepository {
  constructor(private readonly db: FlashDatabase) {}

  private resolveCreditConfig(): {
    rechargeCreditsPerCny: number;
    roundingMode: CreditRoundingMode;
  } {
    const cfg = this.db.getSystemSettings().credits;
    return {
      rechargeCreditsPerCny:
        cfg?.rechargeCreditsPerCny ?? DEFAULT_RECHARGE_CREDITS_PER_CNY,
      roundingMode: cfg?.roundingMode ?? 'half_up',
    };
  }

  public listPacks(options?: {
    includeDisabled?: boolean;
    rechargeCreditsPerCny?: number;
    roundingMode?: CreditRoundingMode;
  }): TopupPackRecord[] {
    const cfg = this.resolveCreditConfig();
    const rate = options?.rechargeCreditsPerCny ?? cfg.rechargeCreditsPerCny;
    const rounding = options?.roundingMode ?? cfg.roundingMode;
    const whereSql = options?.includeDisabled ? '' : 'WHERE enabled = 1';
    const rows = toPlainArray(
      this.db.raw
        .prepare(
          `SELECT * FROM topup_packs
           ${whereSql}
           ORDER BY sort_order ASC, amount_micro_cny ASC, id ASC`,
        )
        .all() as TopupPackRow[],
    );
    return rows.map((row) => mapPackRow(row, rate, rounding));
  }

  public getPackById(
    id: string,
    options?: {
      rechargeCreditsPerCny?: number;
      roundingMode?: CreditRoundingMode;
    },
  ): TopupPackRecord | null {
    const cleanId = id.trim();
    if (!cleanId) return null;
    const row = this.db.raw
      .prepare('SELECT * FROM topup_packs WHERE id = ? LIMIT 1')
      .get(cleanId) as TopupPackRow | undefined;
    if (!row) return null;
    const cfg = this.resolveCreditConfig();
    return mapPackRow(
      row,
      options?.rechargeCreditsPerCny ?? cfg.rechargeCreditsPerCny,
      options?.roundingMode ?? cfg.roundingMode,
    );
  }

  public upsertPack(input: UpsertTopupPackInput): TopupPackRecord {
    const id = input.id?.trim();
    const name = input.name?.trim();
    if (!id || !/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(id)) {
      throw new TopupPackError(
        'invalid_input',
        '充值包 ID 格式不合法（仅允许字母、数字、下划线和连字符，2–64 位）',
        400,
      );
    }
    if (!name || name.length > 80) {
      throw new TopupPackError(
        'invalid_input',
        '充值包名称不能为空且不超过 80 字',
        400,
      );
    }
    if (
      !Number.isFinite(input.amountMicroCny) ||
      !Number.isInteger(input.amountMicroCny) ||
      input.amountMicroCny <= 0
    ) {
      throw new TopupPackError('invalid_input', '充值金额必须大于 0', 400);
    }

    const existing = this.getPackById(id);
    const amountMicroCny = input.amountMicroCny;
    let bonusRate = 0;
    let bonusMicroCny = 0;
    if (input.bonusRate !== undefined && Number.isFinite(input.bonusRate)) {
      if (input.bonusRate < 0 || input.bonusRate > 5) {
        throw new TopupPackError(
          'invalid_input',
          '赠送比例需在 0% 至 500% 之间',
          400,
        );
      }
      bonusRate = Math.round(input.bonusRate * 10_000) / 10_000;
      bonusMicroCny = Math.round(amountMicroCny * bonusRate);
    } else if (
      input.bonusMicroCny !== undefined &&
      Number.isFinite(input.bonusMicroCny) &&
      input.bonusMicroCny >= 0
    ) {
      bonusMicroCny = Math.round(input.bonusMicroCny);
      bonusRate =
        amountMicroCny > 0
          ? Math.round((bonusMicroCny / amountMicroCny) * 10_000) / 10_000
          : 0;
    } else if (existing) {
      bonusRate = existing.bonusRate;
      bonusMicroCny = Math.round(amountMicroCny * bonusRate);
    }

    const badge =
      input.badge !== undefined
        ? input.badge && input.badge.trim()
          ? input.badge.trim().slice(0, 40)
          : null
        : (existing?.badge ?? null);
    const limitPerUser =
      input.limitPerUser !== undefined
        ? input.limitPerUser !== null &&
          Number.isFinite(input.limitPerUser) &&
          input.limitPerUser > 0
          ? Math.round(input.limitPerUser)
          : null
        : (existing?.limitPerUser ?? null);
    const firstOnlineOnly =
      input.firstOnlineOnly !== undefined
        ? input.firstOnlineOnly
          ? 1
          : 0
        : existing?.firstOnlineOnly
          ? 1
          : 0;
    const providers =
      input.supportedProviders && input.supportedProviders.length > 0
        ? Array.from(
            new Set(
              input.supportedProviders.filter((p) =>
                VALID_PAYMENT_PROVIDERS.has(p),
              ),
            ),
          )
        : existing?.supportedProviders
          ? [...existing.supportedProviders]
          : (['epay', 'stripe', 'alipay_official', 'wechat_official'] as PaymentProviderId[]);
    if (providers.length === 0) {
      throw new TopupPackError('invalid_input', '至少需要选择一个支付渠道', 400);
    }
    const eligibleForReferral =
      input.eligibleForReferral !== undefined
        ? input.eligibleForReferral
          ? 1
          : 0
        : existing
          ? existing.eligibleForReferral
            ? 1
            : 0
          : 1;
    const highlightNote =
      input.highlightNote !== undefined
        ? String(input.highlightNote).trim().slice(0, 300)
        : (existing?.highlightNote ?? '');
    const displayUnit: TopupDisplayUnit =
      input.displayUnit === 'cny'
        ? 'cny'
        : input.displayUnit === 'credits'
          ? 'credits'
          : (existing?.displayUnit ?? 'credits');
    const enabled =
      input.enabled !== undefined
        ? input.enabled
          ? 1
          : 0
        : existing
          ? existing.enabled
            ? 1
            : 0
          : 1;
    const sortOrder =
      input.sortOrder !== undefined && Number.isFinite(input.sortOrder)
        ? Math.round(input.sortOrder)
        : (existing?.sortOrder ?? 100);
    const now = Date.now();

    this.db.raw
      .prepare(
        `INSERT INTO topup_packs (
          id, name, badge, amount_micro_cny, bonus_rate, bonus_micro_cny,
          limit_per_user, first_online_only, supported_providers_json,
          eligible_for_referral, highlight_note, display_unit, enabled,
          sort_order, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          badge = excluded.badge,
          amount_micro_cny = excluded.amount_micro_cny,
          bonus_rate = excluded.bonus_rate,
          bonus_micro_cny = excluded.bonus_micro_cny,
          limit_per_user = excluded.limit_per_user,
          first_online_only = excluded.first_online_only,
          supported_providers_json = excluded.supported_providers_json,
          eligible_for_referral = excluded.eligible_for_referral,
          highlight_note = excluded.highlight_note,
          display_unit = excluded.display_unit,
          enabled = excluded.enabled,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        name,
        badge,
        amountMicroCny,
        bonusRate,
        bonusMicroCny,
        limitPerUser,
        firstOnlineOnly,
        JSON.stringify(providers),
        eligibleForReferral,
        highlightNote,
        displayUnit,
        enabled,
        sortOrder,
        now,
      );

    return this.getPackById(id)!;
  }

  public deletePack(id: string): { deleted: boolean } {
    const cleanId = id.trim();
    if (!cleanId) {
      throw new TopupPackError('invalid_input', '充值包 ID 不能为空', 400);
    }
    const existing = this.getPackById(cleanId);
    if (!existing) {
      throw new TopupPackError('pack_not_found', `未找到充值包 ${cleanId}`, 404);
    }
    this.db.raw.prepare('DELETE FROM topup_packs WHERE id = ?').run(cleanId);
    return { deleted: true };
  }

  public resetDefaultPacksIfEmpty(): void {
    const row = this.db.raw
      .prepare('SELECT COUNT(1) AS cnt FROM topup_packs')
      .get() as { cnt?: number } | undefined;
    if (Number(row?.cnt ?? 0) > 0) return;
    const now = Date.now();
    const stmt = this.db.raw.prepare(
      `INSERT OR IGNORE INTO topup_packs (
        id, name, badge, amount_micro_cny, bonus_rate, bonus_micro_cny,
        limit_per_user, first_online_only, supported_providers_json,
        eligible_for_referral, highlight_note, display_unit, enabled,
        sort_order, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'credits', 1, ?, ?)`,
    );
    PAYG_TOPUP_TIERS.forEach((tier, idx) => {
      stmt.run(
        tier.id,
        tier.name,
        tier.badge ?? null,
        tier.amountMicroCny,
        tier.bonusRate,
        tier.bonusMicroCny,
        tier.limitPerUser ?? null,
        tier.id === 'topup_newcomer_9_9' ? 1 : 0,
        JSON.stringify(tier.supportedProviders),
        tier.eligibleForReferral ? 1 : 0,
        tier.highlightNote,
        (idx + 1) * 10,
        now,
      );
    });
  }
}

const repoRegistry = new WeakMap<FlashDatabase, TopupPackRepository>();

export function getTopupPackRepository(db: FlashDatabase): TopupPackRepository {
  let repo = repoRegistry.get(db);
  if (!repo) {
    repo = new TopupPackRepository(db);
    repoRegistry.set(db, repo);
  }
  return repo;
}
