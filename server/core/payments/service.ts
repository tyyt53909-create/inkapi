import { decryptSecret } from '../../db/crypto.js';
import { getCreditsRepository } from '../../db/credits-repo.js';
import {
  LedgerRepository,
  type InsertLedgerEntryInput,
} from '../../db/ledger-repo.js';
import { PaymentRepository } from '../../db/payment-repo.js';
import {
  toMicroCnyInt,
  type FlashRepository,
} from '../../db/repositories.js';
import type { FlashDatabase, PaymentsSettings } from '../../db/sqlite.js';
import {
  buildPlanSnapshotFromPlan,
  getSubscriptionRepository,
} from '../../db/subscription-repo.js';
import { getTopupPackRepository } from '../../db/topup-pack-repo.js';
import {
  cnyMicroToCreditsMicroWithTail,
  creditsMicroToCredits,
  creditsPerCnyToMicro,
  scaleCreditsMicroByRatio,
} from '../credits/units.js';
import { buildPaymentProviderFromSettings } from './provider-factory.js';
import {
  MICRO_CNY_PER_CNY,
  PAYG_TOPUP_TIER_MAP,
  PaymentAmountMismatchError,
  PaymentConflictError,
  PaymentNotFoundError,
  PaymentValidationError,
  cnyMicroToForeignMinor,
  microCnyToCny,
  normalizeChannelMethod,
  normalizeStripeCurrency,
  sanitizePaymentHttpUrl,
  validateFxRateMicro,
  type CreateCheckoutResult,
  type OnOrderPaidHook,
  type OnOrderReversedHook,
  type ParsedWebhookEvent,
  type PaymentOrderKind,
  type PaymentOrderRecord,
  type PaymentProvider,
  type PaymentProviderId,
  type PaymentRefundKind,
  type PaymentRefundRecord,
  type ProviderOrderQueryResult,
  type WebhookVerificationInput,
} from './types.js';

import {
  expirePendingOrders,
  validatePaymentAmount,
  handlePaymentWebhook,
  syncPaymentOrderWithProvider,
  type CreateOrderRequest,
  type CreateOrderResult,
  type PaymentServiceDeps,
  type ReverseOrderInput,
  type ReverseOrderResult,
  type SettleOrderPaidInput,
  type SettleOrderPaidResult,
} from './service-helpers.js';

export type {
  CreateOrderRequest,
  CreateOrderResult,
  PaymentServiceDeps,
  ReverseOrderInput,
  ReverseOrderResult,
  SettleOrderPaidInput,
  SettleOrderPaidResult,
};

function safeDecrypt(enc: string, masterSecret: string): string {
  if (!enc || !enc.trim()) return '';
  try {
    return decryptSecret(enc.trim(), masterSecret);
  } catch {
    return '';
  }
}

export class PaymentService {
  public readonly paymentRepo: PaymentRepository;
  private readonly ledgerRepo: LedgerRepository;
  private readonly providerOverrides: Partial<
    Record<PaymentProviderId, PaymentProvider>
  >;
  private readonly orderPaidHooks = new Set<OnOrderPaidHook>();
  private readonly orderReversedHooks = new Set<OnOrderReversedHook>();

  constructor(private readonly deps: PaymentServiceDeps) {
    this.paymentRepo = deps.paymentRepo ?? new PaymentRepository(deps.db);
    this.ledgerRepo = deps.ledgerRepo ?? new LedgerRepository(deps.db);
    this.providerOverrides = { ...(deps.providers ?? {}) };
  }

  /**
   * Registers an atomic hook invoked INSIDE the same SQLite SAVEPOINT when an
   * order transitions from `pending` -> `paid`. Used by Phase 2A Line 2
   * (monthly coding plan activation) and Line 3 (referral reward issuance).
   */
  public onOrderPaid(hook: OnOrderPaidHook): () => void {
    this.orderPaidHooks.add(hook);
    return () => {
      this.orderPaidHooks.delete(hook);
    };
  }

  /**
   * Registers an atomic hook invoked INSIDE the same SQLite SAVEPOINT when a
   * paid order receives a refund or dispute reversal. Used by Phase 2A Line 2
   * (plan revocation) and Line 3 (atomic referral reward clawback).
   */
  public onOrderReversed(hook: OnOrderReversedHook): () => void {
    this.orderReversedHooks.add(hook);
    return () => {
      this.orderReversedHooks.delete(hook);
    };
  }

  public registerProvider(provider: PaymentProvider): void {
    this.providerOverrides[provider.id] = provider;
  }

  public getPaymentsSettings(): PaymentsSettings {
    return this.deps.db.getSystemSettings().payments;
  }

  public resolveProvider(providerId: PaymentProviderId): PaymentProvider {
    const override = this.providerOverrides[providerId];
    if (override) return override;
    return buildPaymentProviderFromSettings(
      providerId,
      this.getPaymentsSettings(),
      this.deps.masterSecret,
    );
  }

  public async createOrder(
    input: CreateOrderRequest,
  ): Promise<CreateOrderResult> {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const settings = this.getPaymentsSettings();
    const providerId = input.provider;
    const orderKind: PaymentOrderKind = input.orderKind ?? 'topup';

    if (providerId === 'epay' && !settings.epay.enabled) {
      throw new PaymentValidationError('易支付渠道暂未启用');
    }
    if (providerId === 'stripe' && !settings.stripe.enabled) {
      throw new PaymentValidationError('Stripe 渠道暂未启用');
    }
    if (providerId === 'alipay_official' && !settings.alipayOfficial.enabled) {
      throw new PaymentValidationError('支付宝官方直连渠道暂未启用');
    }
    if (providerId === 'wechat_official' && !settings.wechatOfficial.enabled) {
      throw new PaymentValidationError('微信支付官方直连渠道暂未启用');
    }

    const channelMethod = normalizeChannelMethod(
      providerId,
      input.channelMethod,
    );
    if (
      providerId === 'epay' &&
      !settings.epay.methods.includes(channelMethod as 'alipay' | 'wechat')
    ) {
      throw new PaymentValidationError(
        `当前未开启易支付「${channelMethod === 'wechat' ? '微信支付' : '支付宝'}」子通道`,
      );
    }
    if (providerId === 'stripe') {
      const stripeMethodKey =
        channelMethod === 'alipay'
          ? 'alipay'
          : channelMethod === 'wechat'
            ? 'wechat_pay'
            : 'card';
      if (!settings.stripe.paymentMethods.includes(stripeMethodKey)) {
        throw new PaymentValidationError(
          `当前未开启 Stripe「${channelMethod === 'alipay' ? '支付宝' : channelMethod === 'wechat' ? '微信支付' : '信用卡'}」子通道`,
        );
      }
    }

    const wallet = this.deps.repo.getMemberById(input.walletMemberId);
    if (!wallet) {
      throw new PaymentValidationError('当前账号绑定的钱包不存在');
    }
    if (!wallet.enabled) {
      throw new PaymentValidationError('当前钱包已被停用，无法发起支付');
    }
    if (orderKind === 'topup' && wallet.totalCostLimitCny === null) {
      throw new PaymentValidationError(
        '当前钱包为不限额账户，无需在线充值按量积分',
      );
    }

    let amountMicroCny = 0;
    let bonusMicroCny = 0;
    let title = '';
    let lockedPlanMeta: Record<string, unknown> = {};
    const planCode = input.planCode.trim();
    const creditCfg = this.deps.db.getSystemSettings().credits;
    const rateVersion = creditCfg.rateVersion;
    const creditsPerCnyMicro = creditsPerCnyToMicro(
      creditCfg.rechargeCreditsPerCny,
    );
    let baseCreditsMicro = 0;
    let bonusCreditsMicro = 0;
    let roundingTailCreditsMicro = 0;

    if (orderKind === 'topup') {
      const packRepo = getTopupPackRepository(this.deps.db);
      const dbPack = packRepo.getPackById(planCode, {
        rechargeCreditsPerCny: creditCfg.rechargeCreditsPerCny,
        roundingMode: creditCfg.roundingMode,
      });
      const fallbackTier = !dbPack ? PAYG_TOPUP_TIER_MAP.get(planCode) : undefined;
      if (!dbPack && !fallbackTier) {
        throw new PaymentValidationError(`未知的充值档位: ${planCode}`);
      }
      if (dbPack && !dbPack.enabled) {
        throw new PaymentConflictError(
          `充值包「${dbPack.name}」当前已停售，无法创建新订单`,
        );
      }
      const tier = dbPack ?? fallbackTier!;
      const firstOnlineOnly = dbPack
        ? dbPack.firstOnlineOnly
        : tier.id === 'topup_newcomer_9_9';
      if (!tier.supportedProviders.includes(providerId)) {
        throw new PaymentValidationError(
          `档位「${tier.name}」暂不支持 ${providerId === 'stripe' ? 'Stripe' : providerId} 渠道`,
        );
      }
      if (tier.limitPerUser !== null) {
        const boughtCount = this.paymentRepo.countUserPaidOrdersForPlan(
          input.userId,
          tier.id,
        );
        if (boughtCount >= tier.limitPerUser) {
          throw new PaymentConflictError(
            `「${tier.name}」每人限购 ${tier.limitPerUser} 次，您已购买过`,
          );
        }
      }
      if (firstOnlineOnly) {
        const priorOnlineCount = this.paymentRepo.countUserPaidOnlineOrders(
          input.userId,
        );
        if (priorOnlineCount > 0) {
          throw new PaymentConflictError(
            `「${tier.name}」仅限首次在线充值用户购买`,
          );
        }
      }
      amountMicroCny = tier.amountMicroCny;
      bonusMicroCny = tier.bonusMicroCny;
      const baseConv = cnyMicroToCreditsMicroWithTail(
        amountMicroCny,
        creditsPerCnyMicro,
        creditCfg.roundingMode,
      );
      const bonusConv = cnyMicroToCreditsMicroWithTail(
        bonusMicroCny,
        creditsPerCnyMicro,
        creditCfg.roundingMode,
      );
      baseCreditsMicro = baseConv.creditsMicro;
      bonusCreditsMicro = bonusConv.creditsMicro;
      roundingTailCreditsMicro =
        baseConv.tailDiffSubUnits + bonusConv.tailDiffSubUnits;
      const dynamicTotalCredits = creditsMicroToCredits(
        baseCreditsMicro + bonusCreditsMicro,
      );
      title = `Flash Studio ${tier.name} (${dynamicTotalCredits} ${creditCfg.unitName})`;
    } else {
      const subRepo = getSubscriptionRepository(this.deps.db);
      subRepo.invalidateCache();
      const plan = subRepo.getPlanByCode(planCode);
      if (!plan) {
        throw new PaymentValidationError(`未知的月卡套餐: ${planCode}`);
      }
      if (!plan.enabled) {
        throw new PaymentConflictError(
          `套餐「${plan.name}」当前已停售，无法创建新订单`,
        );
      }
      if (plan.priceMicroCny <= 0) {
        throw new PaymentValidationError(`套餐「${plan.name}」价格配置无效`);
      }
      amountMicroCny = plan.priceMicroCny;
      bonusMicroCny = 0;
      const baseConv = cnyMicroToCreditsMicroWithTail(
        amountMicroCny,
        creditsPerCnyMicro,
        creditCfg.roundingMode,
      );
      baseCreditsMicro = baseConv.creditsMicro;
      bonusCreditsMicro = 0;
      roundingTailCreditsMicro = baseConv.tailDiffSubUnits;
      title = `Flash Studio ${plan.name}`;
      const planSnapshot = buildPlanSnapshotFromPlan(plan);
      lockedPlanMeta = {
        planDurationDays: plan.durationDays,
        planPriceMicroCny: plan.priceMicroCny,
        planName: plan.name,
        planVersion: plan.version,
        planSnapshot,
      };
    }

    let currency = 'CNY';
    let fxRateMicro = MICRO_CNY_PER_CNY;
    let originalAmountMinor = Math.round(amountMicroCny / 10_000);

    if (providerId === 'stripe') {
      currency = normalizeStripeCurrency(settings.stripe.defaultCurrency);
      fxRateMicro =
        currency === 'CNY'
          ? MICRO_CNY_PER_CNY
          : validateFxRateMicro(Math.trunc(settings.stripe.fxRateMicro));
      originalAmountMinor =
        currency === 'CNY'
          ? Math.round(amountMicroCny / 10_000)
          : cnyMicroToForeignMinor(amountMicroCny, fxRateMicro, currency);
    }

    const expireMinutes =
      providerId === 'stripe'
        ? Math.max(30, settings.stripeOrderExpireMinutes)
        : settings.epayOrderExpireMinutes;
    const expiresAt = now + expireMinutes * 60_000;

    const order = this.paymentRepo.createOrder({
      userId: input.userId,
      walletMemberId: input.walletMemberId,
      provider: providerId,
      channelMethod,
      orderKind,
      planCode,
      amountMicroCny,
      bonusMicroCny,
      currency,
      originalAmountMinor,
      fxRateMicro,
      rateVersion,
      creditsPerCnyMicro,
      baseCreditsMicro,
      bonusCreditsMicro,
      roundingTailCreditsMicro,
      rawMeta: {
        title,
        expiresAt,
        rateVersion,
        rechargeCreditsPerCny: creditCfg.rechargeCreditsPerCny,
        roundingMode: creditCfg.roundingMode,
        ...lockedPlanMeta,
      },
      now,
    });
    this.deps.db.flushGroupCommit({ rethrow: true });

    const baseOrigin = input.originBaseUrl.replace(/\/+$/, '');
    const notifyUrl =
      providerId === 'epay' && settings.epay.notifyUrl.trim()
        ? settings.epay.notifyUrl.trim()
        : providerId === 'alipay_official' &&
            settings.alipayOfficial.notifyUrl.trim()
          ? settings.alipayOfficial.notifyUrl.trim()
          : providerId === 'wechat_official' &&
              settings.wechatOfficial.notifyUrl.trim()
            ? settings.wechatOfficial.notifyUrl.trim()
            : `${baseOrigin}/api/webhooks/payments/${providerId}`;
    const returnUrl =
      providerId === 'stripe'
        ? settings.stripe.successUrl.trim() ||
          `${baseOrigin}/?payment=success&orderId=${encodeURIComponent(order.id)}`
        : providerId === 'alipay_official'
          ? settings.alipayOfficial.returnUrl.trim() ||
            `${baseOrigin}/?payment=success&orderId=${encodeURIComponent(order.id)}`
          : settings.epay.returnUrl.trim() ||
            `${baseOrigin}/?payment=success&orderId=${encodeURIComponent(order.id)}`;
    const cancelUrl =
      providerId === 'stripe'
        ? settings.stripe.cancelUrl.trim() ||
          `${baseOrigin}/?payment=cancelled&orderId=${encodeURIComponent(order.id)}`
        : `${baseOrigin}/?payment=cancelled&orderId=${encodeURIComponent(order.id)}`;

    const provider = this.resolveProvider(providerId);
    const rawCheckout = await provider.createCheckout({
      order,
      title,
      notifyUrl,
      returnUrl,
      cancelUrl,
      clientIp: input.clientIp,
    });

    if (
      rawCheckout.checkoutUrl !== undefined &&
      !sanitizePaymentHttpUrl(rawCheckout.checkoutUrl)
    ) {
      throw new PaymentValidationError(
        '支付渠道返回的收银台链接协议不安全（仅允许 http:// 或 https://）',
      );
    }
    const checkout: CreateCheckoutResult = {
      ...rawCheckout,
      checkoutUrl:
        rawCheckout.checkoutUrl !== undefined
          ? sanitizePaymentHttpUrl(rawCheckout.checkoutUrl)
          : undefined,
      qrCodeUrl: sanitizePaymentHttpUrl(rawCheckout.qrCodeUrl),
    };

    const updatedOrder =
      this.paymentRepo.updateOrderMeta(
        order.id,
        {
          checkoutUrl: checkout.checkoutUrl ?? null,
          qrCodeUrl: checkout.qrCodeUrl ?? null,
          providerSessionId: checkout.providerSessionId ?? null,
          ...(checkout.providerMeta ?? {}),
        },
        Date.now(),
      ) ?? order;
    this.deps.db.flushGroupCommit({ rethrow: true });

    return { order: updatedOrder, checkout };
  }

  /**
   * Atomic CAS payment settlement (`pending` -> `paid`).
   * Strictly verifies exact amount/currency match, credits wallet & double-entry
   * zero-sum ledger inside one SAVEPOINT, runs `onOrderPaid` hooks atomically,
   * and flushes WAL group-commit.
   */
  public settleOrderPaid(input: SettleOrderPaidInput): SettleOrderPaidResult {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const externalTxnId = input.externalTxnId.trim();
    if (!externalTxnId) {
      throw new PaymentValidationError('外部支付交易单号不能为空');
    }

    const existing = this.paymentRepo.getOrderById(input.orderId);
    if (!existing) {
      throw new PaymentNotFoundError(`订单不存在: ${input.orderId}`);
    }
    if (existing.provider !== input.provider) {
      throw new PaymentValidationError(
        `订单渠道不匹配（订单为 ${existing.provider}，回调为 ${input.provider}）`,
      );
    }

    // Fast-path idempotency check by (provider, external_txn_id)
    const byExt = this.paymentRepo.getOrderByExternalTxn(
      input.provider,
      externalTxnId,
    );
    if (byExt) {
      if (byExt.id === existing.id) {
        return { settled: false, alreadyPaid: true, order: byExt };
      }
      this.deps.db.recordSecurityAudit({
        actorUserId: input.actorUserId ?? null,
        action: 'payment_external_txn_collision',
        targetType: 'payment_order',
        targetId: existing.id,
        details: {
          provider: input.provider,
          externalTxnId,
          conflictingOrderId: byExt.id,
          source: input.source,
        },
        now,
      });
      this.deps.db.flushGroupCommit({ rethrow: true });
      throw new PaymentConflictError(
        `外部交易号「${externalTxnId}」已归属订单 ${byExt.id}`,
      );
    }

    if (
      existing.status === 'paid' ||
      existing.status === 'refunded' ||
      existing.status === 'disputed'
    ) {
      if (existing.externalTxnId === externalTxnId) {
        return { settled: false, alreadyPaid: true, order: existing };
      }
      throw new PaymentConflictError(
        `订单 ${existing.id} 已处于终态 ${existing.status}`,
      );
    }

    validatePaymentAmount(this.deps.db, existing, input, externalTxnId, now);

    let result: SettleOrderPaidResult = {
      settled: false,
      alreadyPaid: false,
      order: existing,
    };

    this.deps.db.withSavepoint('sp_payment_settle_paid', () => {
      const beforeOrder = this.paymentRepo.getOrderById(existing.id);
      const wasExpired = beforeOrder?.status === 'expired';

      const cas = this.paymentRepo.casMarkOrderPaid({
        orderId: existing.id,
        externalTxnId,
        paidAmountMicroCny: existing.amountMicroCny,
        allowExpired: true,
        metaPatch: {
          settledSource: input.source,
          settledNote: input.note ?? '',
          ...(wasExpired
            ? { lateSettlement: true, settledFromStatus: 'expired' }
            : {}),
          ...(input.rawPayload ? { lastWebhookPayload: input.rawPayload } : {}),
        },
        now,
      });

      if (!cas.changed || !cas.order) {
        const latest = this.paymentRepo.getOrderById(existing.id);
        if (
          latest &&
          (latest.status === 'paid' ||
            latest.status === 'refunded' ||
            latest.status === 'disputed') &&
          latest.externalTxnId === externalTxnId
        ) {
          result = { settled: false, alreadyPaid: true, order: latest };
          return;
        }
        throw new PaymentConflictError(
          `订单 ${existing.id} 状态已变更（当前为 ${latest?.status ?? 'unknown'}），拒绝重复入账`,
        );
      }

      const paidOrder = cas.order;
      const principalMicro = paidOrder.paidAmountMicroCny;
      const bonusMicro = paidOrder.bonusMicroCny;
      const totalCreditMicro = principalMicro + bonusMicro;

      if (paidOrder.orderKind === 'topup') {
        const memberRow = this.deps.db.raw
          .prepare(
            'SELECT id, name, total_cost_limit_cny, used_cost_cny FROM members WHERE id = ? LIMIT 1',
          )
          .get(paidOrder.walletMemberId) as
          | {
              id: string;
              name: string;
              total_cost_limit_cny: number | null;
              used_cost_cny: number;
            }
          | undefined;
        if (!memberRow) {
          throw new PaymentValidationError('订单关联的钱包不存在');
        }
        if (memberRow.total_cost_limit_cny === null) {
          throw new PaymentValidationError(
            '订单关联的钱包为不限额账户，无法入账按量额度',
          );
        }

        const nextTotalMicro =
          toMicroCnyInt(memberRow.total_cost_limit_cny) + totalCreditMicro;
        const bonusCnyForPromo = microCnyToCny(bonusMicro);
        this.deps.db.raw
          .prepare(
            `UPDATE members
             SET total_cost_limit_cny = ?,
                 promo_credit_cny = ROUND(promo_credit_cny + ?, 6),
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            microCnyToCny(nextTotalMicro),
            bonusCnyForPromo,
            now,
            paidOrder.walletMemberId,
          );

        const principalCny = microCnyToCny(principalMicro);
        const topupNote = `在线支付充值 (${paidOrder.provider}/${paidOrder.channelMethod}) ${paidOrder.id}`;
        const entries: InsertLedgerEntryInput[] = [
          {
            createdAt: now,
            requestId: paidOrder.id,
            accountType: 'wallet',
            accountId: paidOrder.walletMemberId,
            kind: 'payment_topup',
            amountCny: principalCny,
            merchantId: null,
            hop: 0,
            note: topupNote,
          },
          {
            createdAt: now,
            requestId: paidOrder.id,
            accountType: 'platform',
            accountId: 'platform',
            kind: 'payment_topup',
            amountCny: -principalCny,
            merchantId: null,
            hop: 0,
            note: topupNote,
          },
        ];

        if (bonusMicro > 0) {
          const bonusCny = microCnyToCny(bonusMicro);
          const bonusNote = `在线充值阶梯赠金 (${paidOrder.planCode ?? ''}) ${paidOrder.id}`;
          entries.push(
            {
              createdAt: now,
              requestId: paidOrder.id,
              accountType: 'wallet',
              accountId: paidOrder.walletMemberId,
              kind: 'payment_bonus',
              amountCny: bonusCny,
              merchantId: null,
              hop: 0,
              note: bonusNote,
            },
            {
              createdAt: now,
              requestId: paidOrder.id,
              accountType: 'platform',
              accountId: 'platform',
              kind: 'payment_bonus',
              amountCny: -bonusCny,
              merchantId: null,
              hop: 0,
              note: bonusNote,
            },
          );
        }

        this.ledgerRepo.insertEntries(entries, { inTransaction: true, now });

        // Post exact locked integer credits to unified credit wallet & zero-sum credit ledger
        const creditsRepo = getCreditsRepository(this.deps.db);
        const lockedBaseCredits =
          paidOrder.baseCreditsMicro > 0
            ? paidOrder.baseCreditsMicro
            : cnyMicroToCreditsMicroWithTail(
                principalMicro,
                paidOrder.creditsPerCnyMicro,
              ).creditsMicro;
        const lockedBonusCredits =
          bonusMicro > 0
            ? paidOrder.bonusCreditsMicro > 0
              ? paidOrder.bonusCreditsMicro
              : cnyMicroToCreditsMicroWithTail(
                  bonusMicro,
                  paidOrder.creditsPerCnyMicro,
                ).creditsMicro
            : 0;
        if (lockedBaseCredits > 0) {
          creditsRepo.creditWalletCreditsInTransaction({
            memberId: paidOrder.walletMemberId,
            bucket: 'paid',
            creditsMicro: lockedBaseCredits,
            refType: 'payment_topup',
            refId: paidOrder.id,
            idempotencyKey: `pay_topup:${paidOrder.id}`,
            cashCurrency: paidOrder.currency,
            cashAmountMinor: paidOrder.originalAmountMinor,
            cashAmountMicroCny: principalMicro,
            rateVersion: paidOrder.rateVersion,
            creditsPerCnyMicro: paidOrder.creditsPerCnyMicro,
            note: topupNote,
            now,
          });
        }
        if (lockedBonusCredits > 0) {
          creditsRepo.creditWalletCreditsInTransaction({
            memberId: paidOrder.walletMemberId,
            bucket: 'promo',
            creditsMicro: lockedBonusCredits,
            refType: 'payment_bonus',
            refId: paidOrder.id,
            idempotencyKey: `pay_bonus:${paidOrder.id}`,
            cashCurrency: paidOrder.currency,
            cashAmountMinor: 0,
            cashAmountMicroCny: bonusMicro,
            rateVersion: paidOrder.rateVersion,
            creditsPerCnyMicro: paidOrder.creditsPerCnyMicro,
            note: `在线充值阶梯赠金 (${paidOrder.planCode ?? ''}) ${paidOrder.id}`,
            now,
          });
        }
      } else {
        // Monthly plan purchase: zero-sum paired entry keeps wallet balance unchanged
        // while preserving exact payment_orders <-> payment_topup ledger parity.
        const principalCny = microCnyToCny(principalMicro);
        const payNote = `月卡在线支付 (${paidOrder.provider}/${paidOrder.planCode ?? ''}) ${paidOrder.id}`;
        const consumeNote = `月卡套餐开通核销 (${paidOrder.planCode ?? ''}) ${paidOrder.id}`;
        this.ledgerRepo.insertEntries(
          [
            {
              createdAt: now,
              requestId: paidOrder.id,
              accountType: 'wallet',
              accountId: paidOrder.walletMemberId,
              kind: 'payment_topup',
              amountCny: principalCny,
              merchantId: null,
              hop: 0,
              note: payNote,
            },
            {
              createdAt: now,
              requestId: paidOrder.id,
              accountType: 'platform',
              accountId: 'platform',
              kind: 'payment_topup',
              amountCny: -principalCny,
              merchantId: null,
              hop: 0,
              note: payNote,
            },
            {
              createdAt: now,
              requestId: paidOrder.id,
              accountType: 'wallet',
              accountId: paidOrder.walletMemberId,
              kind: 'adjust',
              amountCny: -principalCny,
              merchantId: null,
              hop: 0,
              note: consumeNote,
            },
            {
              createdAt: now,
              requestId: paidOrder.id,
              accountType: 'platform',
              accountId: 'platform',
              kind: 'adjust',
              amountCny: principalCny,
              merchantId: null,
              hop: 0,
              note: consumeNote,
            },
          ],
          { inTransaction: true, now },
        );
      }

      this.deps.db.recordSecurityAudit({
        actorUserId: input.actorUserId ?? null,
        action:
          input.source === 'manual_reconcile'
            ? 'payment_order_manual_reconciled'
            : 'payment_order_paid',
        targetType: 'payment_order',
        targetId: paidOrder.id,
        details: {
          provider: paidOrder.provider,
          channelMethod: paidOrder.channelMethod,
          orderKind: paidOrder.orderKind,
          planCode: paidOrder.planCode,
          externalTxnId: paidOrder.externalTxnId,
          paidAmountMicroCny: paidOrder.paidAmountMicroCny,
          bonusMicroCny: paidOrder.bonusMicroCny,
          source: input.source,
          note: input.note ?? '',
        },
        now,
      });

      if (cas.previousStatus === 'expired') {
        this.deps.db.recordSecurityAudit({
          actorUserId: input.actorUserId ?? null,
          action: 'payment_late_settlement',
          targetType: 'payment_order',
          targetId: paidOrder.id,
          details: {
            provider: paidOrder.provider,
            channelMethod: paidOrder.channelMethod,
            orderKind: paidOrder.orderKind,
            planCode: paidOrder.planCode,
            externalTxnId: paidOrder.externalTxnId,
            paidAmountMicroCny: paidOrder.paidAmountMicroCny,
            previousStatus: 'expired',
            source: input.source,
            note: input.note ?? '',
          },
          now,
        });
      }

      for (const hook of this.orderPaidHooks) {
        hook({ order: paidOrder, now, inTransaction: true });
      }

      result = { settled: true, alreadyPaid: false, order: paidOrder };
    });

    if (result.settled) {
      this.deps.repo.invalidateCaches();
      this.deps.db.bumpMembersVersion();
      this.deps.db.flushGroupCommit({ rethrow: true });
    }
    return result;
  }

  /**
   * Atomic refund / dispute reversal: inserts `payment_refunds` (idempotent on
   * `(provider, external_refund_id)`), claws back wallet balance safely without
   * creating unlimited wallets (debt moves into negative `earned_cny`), writes
   * zero-sum `ledger_entries`, and invokes `onOrderReversed` hooks atomically.
   */
  public reverseOrderRefundOrDispute(
    input: ReverseOrderInput,
  ): ReverseOrderResult {
    const now =
      typeof input.now === 'number' && Number.isFinite(input.now)
        ? Math.floor(input.now)
        : Date.now();
    const externalRefundId = input.externalRefundId.trim();
    if (!externalRefundId) {
      throw new PaymentValidationError('外部退款/拒付单号不能为空');
    }

    const order =
      (input.orderId ? this.paymentRepo.getOrderById(input.orderId) : undefined) ??
      (input.externalTxnId
        ? this.paymentRepo.getOrderByExternalTxn(
            input.provider,
            input.externalTxnId,
          )
        : undefined);
    if (!order) {
      throw new PaymentNotFoundError('未找到关联的支付订单');
    }
    if (order.provider !== input.provider) {
      throw new PaymentValidationError('退款渠道与原订单渠道不匹配');
    }
    if (
      order.status !== 'paid' &&
      order.status !== 'refunded' &&
      order.status !== 'disputed'
    ) {
      throw new PaymentConflictError(
        `订单 ${order.id} 当前状态为 ${order.status}，无法发起退款/拒付冲正`,
      );
    }

    // Fast-path idempotency check
    const existingRefund = this.paymentRepo.getRefundByExternalId(
      input.provider,
      externalRefundId,
    );
    if (existingRefund) {
      return {
        reversed: false,
        alreadyProcessed: true,
        order,
        refund: existingRefund,
      };
    }

    if (
      input.currency &&
      input.currency.trim().toUpperCase() !== order.currency.toUpperCase()
    ) {
      throw new PaymentAmountMismatchError(
        `退款币种与原订单币种不匹配（预期 ${order.currency}，收到 ${input.currency}）`,
      );
    }

    const priorRefunds = this.paymentRepo.sumSettledRefundsForOrder(order.id);
    const priorRefundCount = priorRefunds.count;
    const remainingPrincipalMicro = Math.max(
      0,
      order.paidAmountMicroCny - priorRefunds.refundMicroCny,
    );
    const remainingBonusMicro = Math.max(
      0,
      order.bonusMicroCny - priorRefunds.bonusClawbackMicroCny,
    );

    const convertMinorToMicro = (minor: number): number => {
      if (minor >= order.originalAmountMinor) {
        return order.paidAmountMicroCny;
      }
      return Number(
        (BigInt(order.paidAmountMicroCny) * BigInt(Math.trunc(minor)) +
          BigInt(order.originalAmountMinor) / 2n) /
          BigInt(order.originalAmountMinor),
      );
    };

    const makeAlreadyProcessed = (): ReverseOrderResult => {
      const latestExisting = this.paymentRepo.listRefundsByOrderId(order.id)[0];
      return {
        reversed: false,
        alreadyProcessed: true,
        order,
        refund: latestExisting ?? {
          id: '',
          orderId: order.id,
          provider: input.provider,
          externalRefundId,
          kind: input.kind,
          refundMicroCny: 0,
          bonusClawbackMicroCny: 0,
          status: 'settled',
          reason: input.reason ?? '',
          createdAt: now,
          settledAt: now,
        },
      };
    };

    const amountMode = input.amountMode ?? 'incremental';
    let refundMicroCny: number;

    if (input.kind === 'dispute') {
      if (remainingPrincipalMicro <= 0) {
        refundMicroCny = 0;
      } else {
        let calculatedMicro: number;
        if (input.refundMicroCny !== undefined) {
          calculatedMicro = Math.trunc(input.refundMicroCny);
        } else if (
          input.originalRefundMinor !== undefined &&
          order.originalAmountMinor > 0
        ) {
          calculatedMicro = convertMinorToMicro(input.originalRefundMinor);
        } else {
          calculatedMicro = remainingPrincipalMicro;
        }
        if (!Number.isInteger(calculatedMicro) || calculatedMicro <= 0) {
          throw new PaymentValidationError(
            `拒付金额无效（请求 ${calculatedMicro} 微元，剩余可退 ${remainingPrincipalMicro} 微元）`,
          );
        }
        refundMicroCny = Math.min(calculatedMicro, remainingPrincipalMicro);
      }
    } else if (amountMode === 'cumulative') {
      let targetCumulativeMicro: number;
      if (input.refundMicroCny !== undefined) {
        targetCumulativeMicro = Math.trunc(input.refundMicroCny);
      } else if (
        input.originalRefundMinor !== undefined &&
        order.originalAmountMinor > 0
      ) {
        targetCumulativeMicro = convertMinorToMicro(input.originalRefundMinor);
      } else {
        targetCumulativeMicro = order.paidAmountMicroCny;
      }

      const deltaMicro = targetCumulativeMicro - priorRefunds.refundMicroCny;
      if (deltaMicro <= 0 || remainingPrincipalMicro <= 0) {
        return makeAlreadyProcessed();
      }
      refundMicroCny = Math.min(deltaMicro, remainingPrincipalMicro);
    } else {
      let maxAllowedDelta: number | null = null;
      if (
        input.cumulativeRefundMinor !== undefined &&
        order.originalAmountMinor > 0
      ) {
        const targetCumulativeMicro = convertMinorToMicro(
          input.cumulativeRefundMinor,
        );
        maxAllowedDelta = targetCumulativeMicro - priorRefunds.refundMicroCny;
        if (maxAllowedDelta <= 0 || remainingPrincipalMicro <= 0) {
          return makeAlreadyProcessed();
        }
      } else if (remainingPrincipalMicro <= 0) {
        throw new PaymentConflictError('该订单已全额退款，无剩余可退金额');
      }

      if (input.refundMicroCny !== undefined) {
        refundMicroCny = Math.trunc(input.refundMicroCny);
      } else if (
        input.originalRefundMinor !== undefined &&
        order.originalAmountMinor > 0
      ) {
        if (input.originalRefundMinor >= order.originalAmountMinor) {
          refundMicroCny = remainingPrincipalMicro;
        } else {
          const proportional = convertMinorToMicro(input.originalRefundMinor);
          const roundingTolerance = priorRefundCount + 2;
          const microPerMinor =
            order.paidAmountMicroCny / order.originalAmountMinor;
          const isFullCumulativeMinor =
            input.cumulativeRefundMinor !== undefined &&
            input.cumulativeRefundMinor >= order.originalAmountMinor;
          if (
            proportional >= remainingPrincipalMicro &&
            proportional <= remainingPrincipalMicro + roundingTolerance
          ) {
            refundMicroCny = remainingPrincipalMicro;
          } else if (
            proportional < remainingPrincipalMicro &&
            remainingPrincipalMicro - proportional <= roundingTolerance &&
            (isFullCumulativeMinor || microPerMinor > roundingTolerance * 2)
          ) {
            refundMicroCny = remainingPrincipalMicro;
          } else {
            refundMicroCny = proportional;
          }
        }
      } else {
        refundMicroCny = remainingPrincipalMicro;
      }

      if (maxAllowedDelta !== null) {
        refundMicroCny = Math.min(
          refundMicroCny,
          maxAllowedDelta,
          remainingPrincipalMicro,
        );
      }
    }

    const allowZeroDispute =
      input.kind === 'dispute' && remainingPrincipalMicro === 0;
    if (
      !Number.isInteger(refundMicroCny) ||
      (allowZeroDispute ? refundMicroCny < 0 : refundMicroCny <= 0) ||
      refundMicroCny > remainingPrincipalMicro
    ) {
      throw new PaymentValidationError(
        `退款金额无效（请求 ${refundMicroCny} 微元，剩余可退 ${remainingPrincipalMicro} 微元）`,
      );
    }

    let bonusClawbackMicroCny = 0;
    if (remainingBonusMicro > 0 && refundMicroCny > 0) {
      if (refundMicroCny === remainingPrincipalMicro) {
        bonusClawbackMicroCny = remainingBonusMicro;
      } else if (order.paidAmountMicroCny > 0) {
        const proportional = Number(
          (BigInt(order.bonusMicroCny) * BigInt(refundMicroCny) +
            BigInt(order.paidAmountMicroCny) -
            1n) /
            BigInt(order.paidAmountMicroCny),
        );
        bonusClawbackMicroCny = Math.min(remainingBonusMicro, proportional);
      }
    }

    const orderLockedBaseCredits =
      order.baseCreditsMicro > 0
        ? order.baseCreditsMicro
        : cnyMicroToCreditsMicroWithTail(
            order.paidAmountMicroCny,
            order.creditsPerCnyMicro,
          ).creditsMicro;
    const orderLockedBonusCredits =
      order.bonusMicroCny > 0
        ? order.bonusCreditsMicro > 0
          ? order.bonusCreditsMicro
          : cnyMicroToCreditsMicroWithTail(
              order.bonusMicroCny,
              order.creditsPerCnyMicro,
            ).creditsMicro
        : 0;
    const remainingBaseCredits = Math.max(
      0,
      orderLockedBaseCredits - priorRefunds.refundCreditsMicro,
    );
    const remainingBonusCredits = Math.max(
      0,
      orderLockedBonusCredits - priorRefunds.bonusClawbackCreditsMicro,
    );
    let refundCreditsMicro = 0;
    if (remainingBaseCredits > 0 && refundMicroCny > 0) {
      refundCreditsMicro =
        refundMicroCny === remainingPrincipalMicro
          ? remainingBaseCredits
          : Math.min(
              remainingBaseCredits,
              scaleCreditsMicroByRatio(
                orderLockedBaseCredits,
                refundMicroCny,
                order.paidAmountMicroCny,
                'half_up',
              ),
            );
    }
    let bonusClawbackCreditsMicro = 0;
    if (remainingBonusCredits > 0 && bonusClawbackMicroCny > 0) {
      bonusClawbackCreditsMicro =
        bonusClawbackMicroCny === remainingBonusMicro
          ? remainingBonusCredits
          : Math.min(
              remainingBonusCredits,
              scaleCreditsMicroByRatio(
                orderLockedBonusCredits,
                bonusClawbackMicroCny,
                order.bonusMicroCny,
                'ceil',
              ),
            );
    }

    let outResult!: ReverseOrderResult;

    this.deps.db.withSavepoint('sp_payment_reverse', () => {
      const inserted = this.paymentRepo.insertRefund({
        orderId: order.id,
        provider: input.provider,
        externalRefundId,
        kind: input.kind,
        refundMicroCny,
        bonusClawbackMicroCny,
        refundCreditsMicro,
        bonusClawbackCreditsMicro,
        status: 'settled',
        reason: input.reason ?? '',
        now,
        settledAt: now,
      });

      if (!inserted.inserted) {
        outResult = {
          reversed: false,
          alreadyProcessed: true,
          order: this.paymentRepo.getOrderById(order.id) ?? order,
          refund: inserted.refund,
        };
        return;
      }

      const refund = inserted.refund;
      const nextStatus =
        input.kind === 'dispute'
          ? 'disputed'
          : order.status === 'disputed'
            ? 'disputed'
            : 'refunded';
      this.paymentRepo.updateOrderStatus(order.id, nextStatus, now);

      const totalClawbackMicro = refundMicroCny + bonusClawbackMicroCny;
      const totalClawbackCny = microCnyToCny(totalClawbackMicro);
      const ledgerKind =
        input.kind === 'dispute' ? 'payment_dispute' : 'payment_refund';
      const note =
        input.kind === 'dispute'
          ? `支付拒付冲正 (${order.provider}) ${order.id} / ${externalRefundId}`
          : `支付退款冲正 (${order.provider}) ${order.id} / ${externalRefundId}`;

      if (totalClawbackMicro > 0 && order.orderKind === 'topup') {
        const memberRow = this.deps.db.raw
          .prepare(
            'SELECT id, total_cost_limit_cny, earned_cny FROM members WHERE id = ? LIMIT 1',
          )
          .get(order.walletMemberId) as
          | {
              id: string;
              total_cost_limit_cny: number | null;
              earned_cny: number;
            }
          | undefined;
        if (!memberRow || memberRow.total_cost_limit_cny === null) {
          throw new PaymentValidationError(
            '关联钱包缺失或为不限额账户，无法执行冲正扣减',
          );
        }

        // Preserve bounded wallet invariant: never let total_cost_limit_cny drop below 0
        // (which getWalletSpendableMicro treats as unlimited); overflow debt goes into earned_cny.
        const currentTotalMicro = toMicroCnyInt(memberRow.total_cost_limit_cny);
        const fromTotalMicro = Math.min(currentTotalMicro, totalClawbackMicro);
        const fromEarnedMicro = totalClawbackMicro - fromTotalMicro;
        const nextTotalMicro = currentTotalMicro - fromTotalMicro;
        const nextEarnedMicro =
          toMicroCnyInt(memberRow.earned_cny) - fromEarnedMicro;

        this.deps.db.raw
          .prepare(
            `UPDATE members
             SET total_cost_limit_cny = ?,
                 earned_cny = ?,
                 promo_credit_cny = MAX(promo_used_cny, ROUND(promo_credit_cny - ?, 6)),
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            microCnyToCny(nextTotalMicro),
            microCnyToCny(nextEarnedMicro),
            microCnyToCny(bonusClawbackMicroCny),
            now,
            order.walletMemberId,
          );

        this.ledgerRepo.insertEntries(
          [
            {
              createdAt: now,
              requestId: refund.id,
              accountType: 'wallet',
              accountId: order.walletMemberId,
              kind: ledgerKind,
              amountCny: -totalClawbackCny,
              merchantId: null,
              hop: 0,
              note,
            },
            {
              createdAt: now,
              requestId: refund.id,
              accountType: 'platform',
              accountId: 'platform',
              kind: ledgerKind,
              amountCny: totalClawbackCny,
              merchantId: null,
              hop: 0,
              note,
            },
          ],
          { inTransaction: true, now },
        );

        const creditsRepo = getCreditsRepository(this.deps.db);
        const creditRefType =
          input.kind === 'dispute' ? 'payment_dispute' : 'payment_refund';
        if (refundCreditsMicro > 0) {
          creditsRepo.creditWalletCreditsInTransaction({
            memberId: order.walletMemberId,
            bucket: 'paid',
            creditsMicro: -refundCreditsMicro,
            refType: creditRefType,
            refId: refund.id,
            idempotencyKey: `pay_rev_paid:${refund.id}`,
            cashCurrency: order.currency,
            cashAmountMicroCny: -refundMicroCny,
            rateVersion: order.rateVersion,
            creditsPerCnyMicro: order.creditsPerCnyMicro,
            note,
            now,
          });
        }
        if (bonusClawbackCreditsMicro > 0) {
          creditsRepo.creditWalletCreditsInTransaction({
            memberId: order.walletMemberId,
            bucket: 'promo',
            creditsMicro: -bonusClawbackCreditsMicro,
            refType: creditRefType,
            refId: refund.id,
            idempotencyKey: `pay_rev_bonus:${refund.id}`,
            cashCurrency: order.currency,
            cashAmountMicroCny: -bonusClawbackMicroCny,
            rateVersion: order.rateVersion,
            creditsPerCnyMicro: order.creditsPerCnyMicro,
            note,
            now,
          });
        }
      } else if (totalClawbackMicro > 0) {
        // Monthly plan reversal keeps net wallet balance unchanged while reducing payment ledger
        const offsetNote = `月卡套餐退款核销回退 (${order.planCode ?? ''}) ${order.id}`;
        this.ledgerRepo.insertEntries(
          [
            {
              createdAt: now,
              requestId: refund.id,
              accountType: 'wallet',
              accountId: order.walletMemberId,
              kind: ledgerKind,
              amountCny: -totalClawbackCny,
              merchantId: null,
              hop: 0,
              note,
            },
            {
              createdAt: now,
              requestId: refund.id,
              accountType: 'platform',
              accountId: 'platform',
              kind: ledgerKind,
              amountCny: totalClawbackCny,
              merchantId: null,
              hop: 0,
              note,
            },
            {
              createdAt: now,
              requestId: refund.id,
              accountType: 'wallet',
              accountId: order.walletMemberId,
              kind: 'adjust',
              amountCny: totalClawbackCny,
              merchantId: null,
              hop: 0,
              note: offsetNote,
            },
            {
              createdAt: now,
              requestId: refund.id,
              accountType: 'platform',
              accountId: 'platform',
              kind: 'adjust',
              amountCny: -totalClawbackCny,
              merchantId: null,
              hop: 0,
              note: offsetNote,
            },
          ],
          { inTransaction: true, now },
        );
      }

      const updatedOrder = this.paymentRepo.getOrderById(order.id)!;

      this.deps.db.recordSecurityAudit({
        actorUserId: input.actorUserId ?? null,
        action:
          input.kind === 'dispute'
            ? 'payment_order_disputed'
            : 'payment_order_refunded',
        targetType: 'payment_order',
        targetId: updatedOrder.id,
        details: {
          provider: updatedOrder.provider,
          refundId: refund.id,
          externalRefundId: refund.externalRefundId,
          kind: refund.kind,
          refundMicroCny: refund.refundMicroCny,
          bonusClawbackMicroCny: refund.bonusClawbackMicroCny,
          reason: refund.reason,
          source: input.source,
        },
        now,
      });

      for (const hook of this.orderReversedHooks) {
        hook({ order: updatedOrder, refund, now, inTransaction: true });
      }

      outResult = {
        reversed: true,
        alreadyProcessed: false,
        order: updatedOrder,
        refund,
      };
    });

    if (outResult.reversed) {
      this.deps.repo.invalidateCaches();
      this.deps.db.bumpMembersVersion();
      this.deps.db.flushGroupCommit({ rethrow: true });
    }
    return outResult;
  }

  public handleWebhook(
    providerId: PaymentProviderId,
    input: WebhookVerificationInput,
  ): {
    event: ParsedWebhookEvent;
    paidResult?: SettleOrderPaidResult;
    reverseResult?: ReverseOrderResult;
  } {
    return handlePaymentWebhook(
      {
        db: this.deps.db,
        paymentRepo: this.paymentRepo,
        resolveProvider: (p) => this.resolveProvider(p),
        settleOrderPaid: (i) => this.settleOrderPaid(i),
        reverseOrderRefundOrDispute: (i) => this.reverseOrderRefundOrDispute(i),
      },
      providerId,
      input,
    );
  }

  public async syncOrderWithProvider(
    orderId: string,
    actorUserId?: string | null,
    now = Date.now(),
  ): Promise<{
    order: PaymentOrderRecord;
    providerResult: ProviderOrderQueryResult;
    settled: boolean;
  }> {
    return syncPaymentOrderWithProvider(
      {
        db: this.deps.db,
        paymentRepo: this.paymentRepo,
        resolveProvider: (p) => this.resolveProvider(p),
        settleOrderPaid: (i) => this.settleOrderPaid(i),
        reverseOrderRefundOrDispute: (i) => this.reverseOrderRefundOrDispute(i),
      },
      orderId,
      actorUserId,
      now,
    );
  }

  public expireOverdueOrders(now = Date.now()): number {
    return expirePendingOrders(this.deps.db, now);
  }
}
