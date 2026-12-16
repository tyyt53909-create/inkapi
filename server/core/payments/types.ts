import {
  DEFAULT_RECHARGE_CREDITS_PER_CNY,
  cnyMicroToCreditsMicroWithTail,
  creditsMicroToCredits,
  creditsPerCnyToMicro,
  type CreditRoundingMode,
} from '../credits/units.js';

export const MICRO_CNY_PER_CNY = 1_000_000;
export const CREDITS_PER_CNY = 100;
export const MICRO_CNY_PER_CREDIT = 10_000;

export type PaymentProviderId =
  | 'epay'
  | 'stripe'
  | 'alipay_official'
  | 'wechat_official';
export type PaymentChannelMethod = 'alipay' | 'wechat' | 'card';
export type PaymentOrderKind = 'topup' | 'plan';
export type PaymentOrderStatus =
  | 'pending'
  | 'paid'
  | 'failed'
  | 'expired'
  | 'refunded'
  | 'disputed';
export type PaymentRefundKind = 'refund' | 'dispute';
export type PaymentRefundStatus = 'pending' | 'settled' | 'failed';

export const VALID_PAYMENT_PROVIDERS = new Set<PaymentProviderId>([
  'epay',
  'stripe',
  'alipay_official',
  'wechat_official',
]);
export const VALID_PAYMENT_METHODS = new Set<PaymentChannelMethod>([
  'alipay',
  'wechat',
  'card',
]);
export const VALID_PAYMENT_ORDER_KINDS = new Set<PaymentOrderKind>([
  'topup',
  'plan',
]);
export const VALID_PAYMENT_ORDER_STATUSES = new Set<PaymentOrderStatus>([
  'pending',
  'paid',
  'failed',
  'expired',
  'refunded',
  'disputed',
]);

export interface PaygTopupTierSpec {
  id: string;
  name: string;
  badge: string | null;
  amountCny: number;
  amountMicroCny: number;
  baseCredits: number;
  bonusRate: number;
  bonusCredits: number;
  bonusMicroCny: number;
  totalCredits: number;
  totalMicroCny: number;
  limitPerUser: number | null;
  supportedProviders: readonly PaymentProviderId[];
  eligibleForReferral: boolean;
  referralBaseCredits: number;
  highlightNote: string;
}

export interface CodingPlanOfferSpec {
  id: string;
  name: string;
  badge: string;
  priceCny: number;
  priceCredits: number;
  priceMicroCny: number;
  durationDays: number;
  supportedProviders: readonly PaymentProviderId[];
}

export const PAYG_TOPUP_TIERS: readonly PaygTopupTierSpec[] = [
  {
    id: 'topup_newcomer_9_9',
    name: '新人体验包',
    badge: '新人首单限购',
    amountCny: 9.9,
    amountMicroCny: 9_900_000,
    baseCredits: 990,
    bonusRate: 0,
    bonusCredits: 0,
    bonusMicroCny: 0,
    totalCredits: 990,
    totalMicroCny: 9_900_000,
    limitPerUser: 1,
    supportedProviders: ['epay', 'alipay_official', 'wechat_official'],
    eligibleForReferral: true,
    referralBaseCredits: 990,
    highlightNote: '仅限首次在线充值购买 1 次，低门槛跑通全量验真模型与 Coding Agent。',
  },
  {
    id: 'topup_19_9',
    name: '轻量尝鲜包',
    badge: '尝鲜',
    amountCny: 19.9,
    amountMicroCny: 19_900_000,
    baseCredits: 1990,
    bonusRate: 0,
    bonusCredits: 0,
    bonusMicroCny: 0,
    totalCredits: 1990,
    totalMicroCny: 19_900_000,
    limitPerUser: null,
    supportedProviders: ['epay', 'alipay_official', 'wechat_official'],
    eligibleForReferral: true,
    referralBaseCredits: 1990,
    highlightNote: '适合日常轻量对话或作为月卡回退兜底小额备金。',
  },
  {
    id: 'topup_50',
    name: '标准按量包',
    badge: null,
    amountCny: 50,
    amountMicroCny: 50_000_000,
    baseCredits: 5000,
    bonusRate: 0,
    bonusCredits: 0,
    bonusMicroCny: 0,
    totalCredits: 5000,
    totalMicroCny: 50_000_000,
    limitPerUser: null,
    supportedProviders: ['epay', 'stripe', 'alipay_official', 'wechat_official'],
    eligibleForReferral: true,
    referralBaseCredits: 5000,
    highlightNote: '支持支付宝、微信与 Stripe 国际卡结算。',
  },
  {
    id: 'topup_100',
    name: '常用主力包',
    badge: '常用',
    amountCny: 100,
    amountMicroCny: 100_000_000,
    baseCredits: 10000,
    bonusRate: 0,
    bonusCredits: 0,
    bonusMicroCny: 0,
    totalCredits: 10000,
    totalMicroCny: 100_000_000,
    limitPerUser: null,
    supportedProviders: ['epay', 'stripe', 'alipay_official', 'wechat_official'],
    eligibleForReferral: true,
    referralBaseCredits: 10000,
    highlightNote: '兼顾长期个人对话与高并发自动化脚本预算。',
  },
  {
    id: 'topup_500',
    name: '进阶预存包',
    badge: '赠 5%',
    amountCny: 500,
    amountMicroCny: 500_000_000,
    baseCredits: 50000,
    bonusRate: 0.05,
    bonusCredits: 2500,
    bonusMicroCny: 25_000_000,
    totalCredits: 52500,
    totalMicroCny: 525_000_000,
    limitPerUser: null,
    supportedProviders: ['epay', 'stripe', 'alipay_official', 'wechat_official'],
    eligibleForReferral: true,
    referralBaseCredits: 50000,
    highlightNote:
      '实付 50,000 积分加赠 2,500 积分（5%）；邀请返佣仅以实付 50,000 积分为基数，赠金部分不返佣。',
  },
] as const;

export const CODING_PLAN_OFFERS: readonly CodingPlanOfferSpec[] = [
  {
    id: 'plan_coding_lite',
    name: 'Coding Lite 月卡',
    badge: '入门轻量',
    priceCny: 59,
    priceCredits: 5900,
    priceMicroCny: 59_000_000,
    durationDays: 30,
    supportedProviders: ['epay', 'stripe', 'alipay_official', 'wechat_official'],
  },
  {
    id: 'plan_coding_pro',
    name: 'Coding Pro 月卡',
    badge: '主力推荐',
    priceCny: 149,
    priceCredits: 14900,
    priceMicroCny: 149_000_000,
    durationDays: 30,
    supportedProviders: ['epay', 'stripe', 'alipay_official', 'wechat_official'],
  },
  {
    id: 'plan_coding_max',
    name: 'Coding Max 月卡',
    badge: '重度旗舰',
    priceCny: 299,
    priceCredits: 29900,
    priceMicroCny: 299_000_000,
    durationDays: 30,
    supportedProviders: ['epay', 'stripe', 'alipay_official', 'wechat_official'],
  },
] as const;

export const PAYG_TOPUP_TIER_MAP = new Map<string, PaygTopupTierSpec>(
  PAYG_TOPUP_TIERS.map((tier) => [tier.id, tier]),
);

/**
 * Recomputes top-up tier displayed & granted credits dynamically from the
 * active recharge conversion rate (`rechargeCreditsPerCny`), keeping cash
 * prices (`amountCny` / `amountMicroCny`) invariant.
 */
export function buildPaygTopupTiersForRate(
  rechargeCreditsPerCny: number = DEFAULT_RECHARGE_CREDITS_PER_CNY,
  roundingMode: CreditRoundingMode = 'half_up',
): PaygTopupTierSpec[] {
  const rateMicro = creditsPerCnyToMicro(rechargeCreditsPerCny);
  return PAYG_TOPUP_TIERS.map((tier) => {
    const baseConv = cnyMicroToCreditsMicroWithTail(
      tier.amountMicroCny,
      rateMicro,
      roundingMode,
    );
    const bonusConv = cnyMicroToCreditsMicroWithTail(
      tier.bonusMicroCny,
      rateMicro,
      roundingMode,
    );
    const baseCredits = creditsMicroToCredits(baseConv.creditsMicro);
    const bonusCredits = creditsMicroToCredits(bonusConv.creditsMicro);
    const totalCredits = creditsMicroToCredits(
      baseConv.creditsMicro + bonusConv.creditsMicro,
    );
    return {
      ...tier,
      baseCredits,
      bonusCredits,
      totalCredits,
      referralBaseCredits: baseCredits,
    };
  });
}

export const CODING_PLAN_OFFER_MAP = new Map<string, CodingPlanOfferSpec>(
  CODING_PLAN_OFFERS.map((plan) => [plan.id, plan]),
);

export interface PaymentOrderRecord {
  id: string;
  userId: string;
  walletMemberId: string;
  provider: PaymentProviderId;
  channelMethod: PaymentChannelMethod;
  orderKind: PaymentOrderKind;
  planCode: string | null;
  externalTxnId: string | null;
  status: PaymentOrderStatus;
  amountMicroCny: number;
  bonusMicroCny: number;
  currency: string;
  originalAmountMinor: number;
  fxRateMicro: number;
  paidAmountMicroCny: number;
  rateVersion: number;
  creditsPerCnyMicro: number;
  baseCreditsMicro: number;
  bonusCreditsMicro: number;
  roundingTailCreditsMicro: number;
  rawMeta: Record<string, unknown>;
  createdAt: number;
  paidAt: number | null;
  updatedAt: number;
}

export interface PaymentOrderAdminView extends PaymentOrderRecord {
  username: string | null;
  displayName: string | null;
  settledRefundMicroCny?: number;
  remainingRefundableMicroCny?: number;
}

export interface PaymentRefundRecord {
  id: string;
  orderId: string;
  provider: PaymentProviderId;
  externalRefundId: string;
  kind: PaymentRefundKind;
  refundMicroCny: number;
  bonusClawbackMicroCny: number;
  refundCreditsMicro: number;
  bonusClawbackCreditsMicro: number;
  status: PaymentRefundStatus;
  reason: string;
  createdAt: number;
  settledAt: number | null;
}

export interface ReconciliationRunRecord {
  id: string;
  checkedAt: number;
  ledgerZeroSumOk: boolean;
  walletInvariantOk: boolean;
  paymentLedgerMatchOk: boolean;
  diffMicroCny: number;
  details: Record<string, unknown>;
}

export interface CreateCheckoutInput {
  order: PaymentOrderRecord;
  title: string;
  notifyUrl: string;
  returnUrl: string;
  cancelUrl: string;
  clientIp?: string;
}

export interface CreateCheckoutResult {
  checkoutUrl?: string;
  qrCodeUrl?: string;
  providerSessionId?: string;
  providerMeta?: Record<string, unknown>;
}

export interface WebhookVerificationInput {
  rawBody: string;
  headers: Record<string, string | undefined>;
  queryParams?: Record<string, string>;
  nowMs?: number;
}

export interface ParsedRefundItem {
  externalRefundId: string;
  refundAmountMicroCny?: number;
  originalRefundMinor?: number;
  cumulativeRefundMinor?: number;
  amountMode?: 'incremental' | 'cumulative';
  reason: string;
}

export type ParsedWebhookEvent =
  | {
      kind: 'paid';
      provider: PaymentProviderId;
      orderId: string;
      externalTxnId: string;
      paidAmountMicroCny?: number;
      currency?: string;
      originalAmountMinor?: number;
      rawPayload: Record<string, unknown>;
    }
  | {
      kind: 'refund' | 'dispute';
      provider: PaymentProviderId;
      orderId?: string;
      externalTxnId?: string;
      externalRefundId: string;
      refundAmountMicroCny?: number;
      currency?: string;
      originalRefundMinor?: number;
      cumulativeRefundMinor?: number;
      amountMode?: 'incremental' | 'cumulative';
      refundItems?: ParsedRefundItem[];
      reason: string;
      rawPayload: Record<string, unknown>;
    }
  | {
      kind: 'ignored';
      provider: PaymentProviderId;
      eventType: string;
    };

export interface ProviderOrderQueryResult {
  found: boolean;
  status: 'pending' | 'paid' | 'failed' | 'expired' | 'refunded';
  externalTxnId?: string;
  paidAmountMicroCny?: number;
  currency?: string;
  originalAmountMinor?: number;
  raw?: Record<string, unknown>;
}

export interface PaymentProvider {
  readonly id: PaymentProviderId;
  createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult>;
  verifyWebhook(input: WebhookVerificationInput): ParsedWebhookEvent;
  queryOrder(order: PaymentOrderRecord): Promise<ProviderOrderQueryResult>;
}

export interface OrderPaidHookContext {
  order: PaymentOrderRecord;
  now: number;
  inTransaction: true;
}

export interface OrderReversedHookContext {
  order: PaymentOrderRecord;
  refund: PaymentRefundRecord;
  now: number;
  inTransaction: true;
}

export type OnOrderPaidHook = (ctx: OrderPaidHookContext) => void;
export type OnOrderReversedHook = (ctx: OrderReversedHookContext) => void;

export class PaymentError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400,
    public readonly code: string = 'payment_error',
  ) {
    super(message);
    this.name = 'PaymentError';
  }
}

export class PaymentValidationError extends PaymentError {
  constructor(message: string) {
    super(message, 400, 'invalid_request');
    this.name = 'PaymentValidationError';
  }
}

export class PaymentNotFoundError extends PaymentError {
  constructor(message: string) {
    super(message, 404, 'not_found');
    this.name = 'PaymentNotFoundError';
  }
}

export class PaymentConflictError extends PaymentError {
  constructor(message: string) {
    super(message, 409, 'conflict');
    this.name = 'PaymentConflictError';
  }
}

export class PaymentSignatureError extends PaymentError {
  constructor(message: string) {
    super(message, 400, 'invalid_signature');
    this.name = 'PaymentSignatureError';
  }
}

export class PaymentAmountMismatchError extends PaymentError {
  constructor(message: string) {
    super(message, 400, 'amount_mismatch');
    this.name = 'PaymentAmountMismatchError';
  }
}

export function microCnyToCny(micro: number): number {
  if (!Number.isFinite(micro) || micro === 0) return 0;
  return micro / MICRO_CNY_PER_CNY;
}

export function microCnyToYuanFixed2(micro: number): string {
  const safeMicro = Math.max(0, Math.round(micro));
  const fen = Math.round(safeMicro / 10_000);
  const yuan = Math.floor(fen / 100);
  const remFen = fen % 100;
  return `${yuan}.${String(remFen).padStart(2, '0')}`;
}

/**
 * Exact decimal string / number to integer micro-CNY parser without IEEE-754
 * multiplication drift (1 CNY = 1,000,000 micro-CNY).
 */
export function decimalYuanToMicroCny(raw: string | number): number {
  const str =
    typeof raw === 'number'
      ? Number.isFinite(raw)
        ? raw.toFixed(6)
        : ''
      : String(raw ?? '').trim();
  if (!str) {
    throw new PaymentValidationError('金额不能为空');
  }
  const match = /^([0-9]+)(?:\.([0-9]{1,6})[0-9]*)?$/.exec(str);
  if (!match) {
    throw new PaymentValidationError(`金额格式无效: ${str}`);
  }
  const intPart = Number(match[1]);
  const fracPart = Number((match[2] ?? '').padEnd(6, '0'));
  const total = intPart * MICRO_CNY_PER_CNY + fracPart;
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new PaymentValidationError(`金额超出安全整数范围: ${str}`);
  }
  return total;
}

export const STRIPE_SUPPORTED_CURRENCIES = [
  'USD',
  'EUR',
  'GBP',
  'HKD',
  'SGD',
  'CAD',
  'AUD',
  'CNY',
] as const;

export type StripeSupportedCurrency =
  (typeof STRIPE_SUPPORTED_CURRENCIES)[number];

export const STRIPE_CURRENCY_EXPONENTS: Readonly<
  Record<StripeSupportedCurrency, number>
> = {
  USD: 2,
  EUR: 2,
  GBP: 2,
  HKD: 2,
  SGD: 2,
  CAD: 2,
  AUD: 2,
  CNY: 2,
};

export const MIN_FX_RATE_MICRO = 100_000;
export const MAX_FX_RATE_MICRO = 100_000_000;

export function isSupportedStripeCurrency(
  raw: string | null | undefined,
): raw is StripeSupportedCurrency {
  if (typeof raw !== 'string') return false;
  const upper = raw.trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(STRIPE_CURRENCY_EXPONENTS, upper);
}

export function normalizeStripeCurrency(
  raw: string | null | undefined,
): StripeSupportedCurrency {
  const upper = (raw ?? '').trim().toUpperCase();
  if (!isSupportedStripeCurrency(upper)) {
    throw new PaymentValidationError(
      `不支持的 Stripe 结算币种「${upper || '(空)'}」，仅支持 2 位小数标准币种：${STRIPE_SUPPORTED_CURRENCIES.join(' / ')}`,
    );
  }
  return upper;
}

export function getCurrencyMinorExponent(
  currency: string | null | undefined,
): number {
  const normalized = normalizeStripeCurrency(currency);
  return STRIPE_CURRENCY_EXPONENTS[normalized];
}

export function validateFxRateMicro(fxRateMicro: number): number {
  if (
    typeof fxRateMicro !== 'number' ||
    !Number.isInteger(fxRateMicro) ||
    fxRateMicro < MIN_FX_RATE_MICRO ||
    fxRateMicro > MAX_FX_RATE_MICRO
  ) {
    throw new PaymentValidationError(
      `锁定汇率 fxRateMicro 无效，需为 ${MIN_FX_RATE_MICRO} 至 ${MAX_FX_RATE_MICRO} 之间的整数微元`,
    );
  }
  return fxRateMicro;
}

/**
 * Strictly validates external payment redirect / QR URLs so only http:// and
 * https:// schemes are accepted (rejecting javascript:, data:, //, etc.).
 */
export function sanitizePaymentHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  if (trimmed.startsWith('//')) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Converts CNY integer micro-CNY to foreign minor units (e.g. USD cents) using
 * the locked integer fxRateMicro (e.g. 7_200_000 for 1 USD = 7.20 CNY) and the
 * validated currency exponent table. Uses BigInt rounding to eliminate
 * floating-point drift.
 */
export function cnyMicroToForeignMinor(
  amountMicroCny: number,
  fxRateMicro: number,
  currency: string = 'USD',
): number {
  if (!Number.isInteger(amountMicroCny) || amountMicroCny <= 0) {
    throw new PaymentValidationError('汇率或金额微元参数无效');
  }
  validateFxRateMicro(fxRateMicro);
  const exponent = getCurrencyMinorExponent(currency);
  const minorScale = 10n ** BigInt(exponent);
  const num = BigInt(amountMicroCny) * minorScale;
  const den = BigInt(fxRateMicro);
  const rounded = (num + den / 2n) / den;
  const result = Number(rounded);
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new PaymentValidationError('外币折算分值无效');
  }
  return result;
}

export function normalizeChannelMethod(
  provider: PaymentProviderId,
  rawMethod?: string | null,
): PaymentChannelMethod {
  const cleaned = (rawMethod ?? '').trim().toLowerCase();
  if (provider === 'stripe') {
    if (!cleaned || cleaned === 'card' || cleaned === 'apple_pay') {
      return 'card';
    }
    if (cleaned === 'alipay') return 'alipay';
    if (cleaned === 'wechat' || cleaned === 'wechat_pay' || cleaned === 'wxpay') {
      return 'wechat';
    }
    throw new PaymentValidationError(`Stripe 不支持的支付方式: ${cleaned}`);
  }
  if (provider === 'alipay_official') {
    if (!cleaned || cleaned === 'alipay') return 'alipay';
    throw new PaymentValidationError(`支付宝官方直连仅支持 alipay，收到: ${cleaned}`);
  }
  if (provider === 'wechat_official') {
    if (!cleaned || cleaned === 'wechat' || cleaned === 'wxpay') return 'wechat';
    throw new PaymentValidationError(`微信支付官方直连仅支持 wechat，收到: ${cleaned}`);
  }
  if (cleaned === 'alipay') return 'alipay';
  if (cleaned === 'wechat' || cleaned === 'wxpay') return 'wechat';
  throw new PaymentValidationError(
    `易支付仅支持 alipay 或 wechat（wxpay），收到: ${cleaned || '(空)'}`,
  );
}
