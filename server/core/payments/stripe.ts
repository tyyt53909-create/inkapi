import crypto from 'node:crypto';
import {
  readResponseTextLimited,
  upstreamRequest,
} from '../upstream-fetch.js';
import {
  PaymentSignatureError,
  PaymentValidationError,
  normalizeStripeCurrency,
  sanitizePaymentHttpUrl,
  type CreateCheckoutInput,
  type CreateCheckoutResult,
  type ParsedRefundItem,
  type ParsedWebhookEvent,
  type PaymentOrderRecord,
  type PaymentProvider,
  type ProviderOrderQueryResult,
  type WebhookVerificationInput,
} from './types.js';

export interface StripeProviderConfig {
  apiBaseUrl: string;
  secretKey: string;
  webhookSecret: string;
  paymentMethods?: Array<'card' | 'alipay' | 'wechat_pay'>;
  toleranceSec?: number;
  timeoutMs?: number;
}

const DEFAULT_STRIPE_API_BASE = 'https://api.stripe.com';
const DEFAULT_STRIPE_TOLERANCE_SEC = 300;
const DEFAULT_STRIPE_TIMEOUT_MS = 12_000;
const MAX_STRIPE_RESPONSE_BYTES = 256 * 1024;

export function buildStripeSignatureHeader(
  rawBody: string,
  webhookSecret: string,
  timestampSec: number,
): string {
  const mac = crypto
    .createHmac('sha256', webhookSecret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${mac}`;
}

/**
 * Verifies Stripe-Signature against the exact RAW unparsed request body with
 * constant-time HMAC-SHA256 comparison and ±toleranceSec anti-replay window.
 */
export function verifyStripeSignatureHeader(params: {
  rawBody: string;
  signatureHeader: string;
  webhookSecret: string;
  nowMs?: number;
  toleranceSec?: number;
}): { timestampSec: number } {
  const sigHeader = (params.signatureHeader ?? '').trim();
  const secret = (params.webhookSecret ?? '').trim();
  if (!sigHeader || !secret) {
    throw new PaymentSignatureError('缺少 Stripe-Signature 请求头或 Webhook 密钥');
  }

  let timestampSec: number | null = null;
  const v1Sigs: string[] = [];

  for (const part of sigHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't' && /^\d+$/.test(value)) {
      timestampSec = Number(value);
    } else if (key === 'v1' && value) {
      v1Sigs.push(value.toLowerCase());
    }
  }

  if (timestampSec === null || v1Sigs.length === 0) {
    throw new PaymentSignatureError('Stripe-Signature 请求头格式无效');
  }

  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const toleranceSec = params.toleranceSec ?? DEFAULT_STRIPE_TOLERANCE_SEC;
  if (Math.abs(nowSec - timestampSec) > toleranceSec) {
    throw new PaymentSignatureError(
      `Stripe Webhook 时间戳超出防重放窗口（±${toleranceSec}s）`,
    );
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${params.rawBody}`, 'utf8')
    .digest('hex')
    .toLowerCase();
  const expectedBuf = Buffer.from(expectedHex, 'utf8');

  let matched = false;
  for (const candidate of v1Sigs) {
    const candidateBuf = Buffer.from(candidate, 'utf8');
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, candidateBuf)
    ) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    throw new PaymentSignatureError('Stripe Webhook 签名校验失败');
  }

  return { timestampSec };
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function asIntMinor(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isInteger(val) && val >= 0) {
    return val;
  }
  return undefined;
}

export class StripePaymentProvider implements PaymentProvider {
  public readonly id = 'stripe' as const;
  private readonly baseUrl: string;
  private readonly toleranceSec: number;
  private readonly timeoutMs: number;

  constructor(private readonly cfg: StripeProviderConfig) {
    this.baseUrl = (cfg.apiBaseUrl || DEFAULT_STRIPE_API_BASE)
      .trim()
      .replace(/\/+$/, '');
    this.toleranceSec = cfg.toleranceSec ?? DEFAULT_STRIPE_TOLERANCE_SEC;
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_STRIPE_TIMEOUT_MS;
  }

  private assertApiConfigured(): void {
    if (!this.cfg.secretKey.trim()) {
      throw new PaymentValidationError('Stripe Secret Key 未配置');
    }
  }

  public async createCheckout(
    input: CreateCheckoutInput,
  ): Promise<CreateCheckoutResult> {
    this.assertApiConfigured();
    const currency = normalizeStripeCurrency(input.order.currency).toLowerCase();
    const nowSec = Math.floor(Date.now() / 1000);
    const minExpiresAtSec = nowSec + 1800; // Stripe Checkout minimum: 30 minutes
    const maxExpiresAtSec = nowSec + 86_400; // Stripe Checkout maximum: 24 hours
    const rawExpiresAtMs = Number(input.order.rawMeta?.expiresAt);
    const requestedExpiresAtSec = Number.isFinite(rawExpiresAtMs)
      ? Math.floor(rawExpiresAtMs / 1000)
      : minExpiresAtSec;
    const stripeExpiresAtSec = Math.min(
      maxExpiresAtSec,
      Math.max(minExpiresAtSec, requestedExpiresAtSec),
    );

    const form = new URLSearchParams();
    form.set('mode', 'payment');
    form.set('client_reference_id', input.order.id);
    const configuredMethods: Array<'card' | 'alipay' | 'wechat_pay'> =
      Array.isArray(this.cfg.paymentMethods) && this.cfg.paymentMethods.length > 0
        ? [...this.cfg.paymentMethods]
        : ['card'];
    const requestedStripeMethod =
      input.order.channelMethod === 'alipay'
        ? 'alipay'
        : input.order.channelMethod === 'wechat'
          ? 'wechat_pay'
          : 'card';
    const effectiveMethods: Array<'card' | 'alipay' | 'wechat_pay'> =
      configuredMethods.includes(requestedStripeMethod)
        ? [
            requestedStripeMethod,
            ...configuredMethods.filter((m) => m !== requestedStripeMethod),
          ]
        : [...configuredMethods];
    effectiveMethods.forEach((method, idx) => {
      form.set(`payment_method_types[${idx}]`, method);
    });
    if (effectiveMethods.includes('wechat_pay')) {
      form.set('payment_method_options[wechat_pay][client]', 'web');
    }
    form.set('success_url', input.returnUrl);
    form.set('cancel_url', input.cancelUrl);
    form.set('expires_at', String(stripeExpiresAtSec));
    form.set('metadata[order_id]', input.order.id);
    form.set('metadata[user_id]', input.order.userId);
    form.set('payment_intent_data[metadata][order_id]', input.order.id);
    form.set('payment_intent_data[metadata][user_id]', input.order.userId);
    form.set('line_items[0][quantity]', '1');
    form.set('line_items[0][price_data][currency]', currency);
    form.set(
      'line_items[0][price_data][unit_amount]',
      String(input.order.originalAmountMinor),
    );
    form.set(
      'line_items[0][price_data][product_data][name]',
      input.title.slice(0, 120),
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const resp = await upstreamRequest(
        `${this.baseUrl}/v1/checkout/sessions`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.cfg.secretKey.trim()}`,
            'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
            'idempotency-key': `checkout_${input.order.id}`,
          },
          body: form.toString(),
          signal: controller.signal,
          allowPrivateNetwork: false,
          redirectMode: 'manual',
        },
      );
      const text = await readResponseTextLimited(
        resp,
        MAX_STRIPE_RESPONSE_BYTES,
      );
      if (!resp.ok) {
        throw new PaymentValidationError(
          `Stripe 创建结账会话失败 (HTTP ${resp.status}): ${text.slice(0, 180)}`,
        );
      }
      const data = asRecord(JSON.parse(text));
      const checkoutUrl = sanitizePaymentHttpUrl(data.url);
      const sessionId = asNonEmptyString(data.id);
      if (!checkoutUrl || !sessionId) {
        throw new PaymentValidationError(
          'Stripe 返回的 Checkout Session 缺少合法的 http(s) 支付链接或会话 ID',
        );
      }
      return {
        checkoutUrl,
        providerSessionId: sessionId,
        providerMeta: {
          providerSessionId: sessionId,
          paymentIntentId: asNonEmptyString(data.payment_intent),
          stripeExpiresAtSec,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public verifyWebhook(input: WebhookVerificationInput): ParsedWebhookEvent {
    const sigHeader =
      input.headers['stripe-signature'] ??
      input.headers['Stripe-Signature'] ??
      '';
    verifyStripeSignatureHeader({
      rawBody: input.rawBody,
      signatureHeader: sigHeader,
      webhookSecret: this.cfg.webhookSecret,
      nowMs: input.nowMs,
      toleranceSec: this.toleranceSec,
    });

    let event: Record<string, unknown>;
    try {
      event = asRecord(JSON.parse(input.rawBody));
    } catch {
      throw new PaymentSignatureError('Stripe Webhook JSON 负载解析失败');
    }

    const eventType = asNonEmptyString(event.type) ?? '';
    const dataObj = asRecord(asRecord(event.data).object);
    const metadata = asRecord(dataObj.metadata);

    if (eventType === 'checkout.session.completed') {
      const paymentStatus = (
        asNonEmptyString(dataObj.payment_status) ?? ''
      ).toLowerCase();
      if (paymentStatus !== 'paid') {
        return { kind: 'ignored', provider: 'stripe', eventType };
      }
      const orderId =
        asNonEmptyString(metadata.order_id) ??
        asNonEmptyString(dataObj.client_reference_id);
      const externalTxnId =
        asNonEmptyString(dataObj.payment_intent) ??
        asNonEmptyString(dataObj.id);
      const currency = asNonEmptyString(dataObj.currency)?.toUpperCase();
      const originalAmountMinor = asIntMinor(dataObj.amount_total);
      if (!orderId || !externalTxnId || !currency || originalAmountMinor === undefined) {
        throw new PaymentValidationError(
          'Stripe checkout.session.completed 缺少 order_id / payment_intent / currency / amount_total',
        );
      }
      return {
        kind: 'paid',
        provider: 'stripe',
        orderId,
        externalTxnId,
        currency,
        originalAmountMinor,
        rawPayload: event,
      };
    }

    if (eventType === 'payment_intent.succeeded') {
      const orderId = asNonEmptyString(metadata.order_id);
      const externalTxnId = asNonEmptyString(dataObj.id);
      const currency = asNonEmptyString(dataObj.currency)?.toUpperCase();
      const originalAmountMinor = asIntMinor(dataObj.amount_received);
      if (
        !orderId ||
        !externalTxnId ||
        !currency ||
        originalAmountMinor === undefined ||
        originalAmountMinor <= 0
      ) {
        throw new PaymentValidationError(
          'Stripe payment_intent.succeeded 缺少 order_id / id / currency / amount_received',
        );
      }
      return {
        kind: 'paid',
        provider: 'stripe',
        orderId,
        externalTxnId,
        currency,
        originalAmountMinor,
        rawPayload: event,
      };
    }

    if (
      eventType === 'refund.created' ||
      eventType === 'charge.refund.updated'
    ) {
      const refundStatus = (
        asNonEmptyString(dataObj.status) ?? 'succeeded'
      ).toLowerCase();
      if (refundStatus === 'failed' || refundStatus === 'canceled') {
        return { kind: 'ignored', provider: 'stripe', eventType };
      }
      const orderId = asNonEmptyString(metadata.order_id);
      const externalTxnId =
        asNonEmptyString(dataObj.payment_intent) ??
        asNonEmptyString(dataObj.charge);
      const externalRefundId = asNonEmptyString(dataObj.id);
      const currency = asNonEmptyString(dataObj.currency)?.toUpperCase();
      const originalRefundMinor = asIntMinor(dataObj.amount);
      const reason =
        asNonEmptyString(dataObj.reason) ?? `stripe_${eventType}`;
      if (
        (!orderId && !externalTxnId) ||
        !externalRefundId ||
        originalRefundMinor === undefined ||
        originalRefundMinor <= 0
      ) {
        throw new PaymentValidationError(
          `Stripe ${eventType} 缺少订单关联、退款单号或有效分值`,
        );
      }
      return {
        kind: 'refund',
        provider: 'stripe',
        orderId,
        externalTxnId,
        externalRefundId,
        currency,
        originalRefundMinor,
        amountMode: 'incremental',
        reason,
        rawPayload: event,
      };
    }

    if (eventType === 'charge.refunded') {
      const orderId = asNonEmptyString(metadata.order_id);
      const externalTxnId =
        asNonEmptyString(dataObj.payment_intent) ??
        asNonEmptyString(dataObj.id);
      const currency = asNonEmptyString(dataObj.currency)?.toUpperCase();
      const cumulativeRefundMinor = asIntMinor(dataObj.amount_refunded);
      const defaultReason =
        asNonEmptyString(dataObj.failure_message) ?? 'stripe_charge_refunded';
      const refundsObj = asRecord(dataObj.refunds);
      const refundList = Array.isArray(refundsObj.data)
        ? (refundsObj.data as unknown[])
        : [];
      const refundItems: ParsedRefundItem[] = [];
      for (const rawItem of refundList) {
        const item = asRecord(rawItem);
        const itemStatus = (
          asNonEmptyString(item.status) ?? 'succeeded'
        ).toLowerCase();
        if (itemStatus === 'failed' || itemStatus === 'canceled') {
          continue;
        }
        const itemId = asNonEmptyString(item.id);
        const itemAmount = asIntMinor(item.amount);
        if (itemId && itemAmount !== undefined && itemAmount > 0) {
          refundItems.push({
            externalRefundId: itemId,
            originalRefundMinor: itemAmount,
            cumulativeRefundMinor:
              cumulativeRefundMinor !== undefined && cumulativeRefundMinor > 0
                ? cumulativeRefundMinor
                : undefined,
            amountMode: 'incremental',
            reason: asNonEmptyString(item.reason) ?? defaultReason,
          });
        }
      }
      // Stripe lists newest refunds first; reverse to apply chronologically
      if (refundItems.length > 1) {
        refundItems.reverse();
      }
      if (
        refundItems.length > 0 &&
        refundsObj.has_more === true &&
        cumulativeRefundMinor !== undefined &&
        cumulativeRefundMinor > 0
      ) {
        refundItems.push({
          externalRefundId: `${asNonEmptyString(dataObj.id) ?? 'chg'}_cumulative_${cumulativeRefundMinor}`,
          originalRefundMinor: cumulativeRefundMinor,
          cumulativeRefundMinor,
          amountMode: 'cumulative',
          reason: defaultReason,
        });
      }

      if (refundItems.length > 0) {
        if (!orderId && !externalTxnId) {
          throw new PaymentValidationError(
            'Stripe charge.refunded 缺少订单关联信息',
          );
        }
        const primary = refundItems[refundItems.length - 1]!;
        return {
          kind: 'refund',
          provider: 'stripe',
          orderId,
          externalTxnId,
          externalRefundId: primary.externalRefundId,
          currency,
          originalRefundMinor: primary.originalRefundMinor,
          cumulativeRefundMinor:
            cumulativeRefundMinor !== undefined && cumulativeRefundMinor > 0
              ? cumulativeRefundMinor
              : undefined,
          amountMode: 'incremental',
          refundItems,
          reason: primary.reason,
          rawPayload: event,
        };
      }

      const externalRefundId = `${asNonEmptyString(dataObj.id) ?? 'chg'}_refund_${String(cumulativeRefundMinor ?? 0)}`;
      if (
        (!orderId && !externalTxnId) ||
        cumulativeRefundMinor === undefined ||
        cumulativeRefundMinor <= 0
      ) {
        throw new PaymentValidationError(
          'Stripe charge.refunded 缺少订单关联或累计退款分值',
        );
      }
      return {
        kind: 'refund',
        provider: 'stripe',
        orderId,
        externalTxnId,
        externalRefundId,
        currency,
        originalRefundMinor: cumulativeRefundMinor,
        amountMode: 'cumulative',
        reason: defaultReason,
        rawPayload: event,
      };
    }

    if (eventType === 'charge.dispute.created') {
      const orderId = asNonEmptyString(metadata.order_id);
      const externalTxnId =
        asNonEmptyString(dataObj.payment_intent) ??
        asNonEmptyString(dataObj.charge);
      const externalRefundId =
        asNonEmptyString(dataObj.id) ??
        `dp_${externalTxnId ?? 'unknown'}_${Date.now()}`;
      const currency = asNonEmptyString(dataObj.currency)?.toUpperCase();
      const originalRefundMinor = asIntMinor(dataObj.amount);
      const reason =
        asNonEmptyString(dataObj.reason) ?? 'stripe_dispute_chargeback';

      if ((!orderId && !externalTxnId) || originalRefundMinor === undefined) {
        throw new PaymentValidationError(
          'Stripe charge.dispute.created 缺少订单关联或拒付分值',
        );
      }
      return {
        kind: 'dispute',
        provider: 'stripe',
        orderId,
        externalTxnId,
        externalRefundId,
        currency,
        originalRefundMinor,
        reason,
        rawPayload: event,
      };
    }

    return {
      kind: 'ignored',
      provider: 'stripe',
      eventType: eventType || 'unknown',
    };
  }

  public async queryOrder(
    order: PaymentOrderRecord,
  ): Promise<ProviderOrderQueryResult> {
    this.assertApiConfigured();
    const sessionId = asNonEmptyString(order.rawMeta.providerSessionId);
    const paymentIntentId =
      asNonEmptyString(order.externalTxnId) ??
      asNonEmptyString(order.rawMeta.paymentIntentId);

    if (!sessionId && !paymentIntentId) {
      return { found: false, status: 'pending' };
    }

    const endpoint = sessionId
      ? `${this.baseUrl}/v1/checkout/sessions/${encodeURIComponent(sessionId)}`
      : `${this.baseUrl}/v1/payment_intents/${encodeURIComponent(paymentIntentId!)}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const resp = await upstreamRequest(endpoint, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${this.cfg.secretKey.trim()}`,
        },
        signal: controller.signal,
        allowPrivateNetwork: false,
        redirectMode: 'manual',
      });
      const text = await readResponseTextLimited(
        resp,
        MAX_STRIPE_RESPONSE_BYTES,
      );
      if (resp.status === 404) {
        return { found: false, status: 'pending' };
      }
      if (!resp.ok) {
        throw new PaymentValidationError(
          `Stripe 查单返回 HTTP ${resp.status}`,
        );
      }
      const data = asRecord(JSON.parse(text));
      if (sessionId) {
        const paymentStatus = (
          asNonEmptyString(data.payment_status) ?? ''
        ).toLowerCase();
        const sessionStatus = (
          asNonEmptyString(data.status) ?? ''
        ).toLowerCase();
        const paid = paymentStatus === 'paid';
        const expired = sessionStatus === 'expired';
        return {
          found: true,
          status: paid ? 'paid' : expired ? 'expired' : 'pending',
          externalTxnId:
            asNonEmptyString(data.payment_intent) ??
            asNonEmptyString(data.id),
          currency: asNonEmptyString(data.currency)?.toUpperCase(),
          originalAmountMinor: asIntMinor(data.amount_total),
          raw: data,
        };
      }

      const piStatus = (asNonEmptyString(data.status) ?? '').toLowerCase();
      return {
        found: true,
        status:
          piStatus === 'succeeded'
            ? 'paid'
            : piStatus === 'canceled'
              ? 'failed'
              : 'pending',
        externalTxnId: asNonEmptyString(data.id),
        currency: asNonEmptyString(data.currency)?.toUpperCase(),
        originalAmountMinor: asIntMinor(data.amount_received),
        raw: data,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
