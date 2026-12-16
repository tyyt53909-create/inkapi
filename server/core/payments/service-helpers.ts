import type { LedgerRepository } from '../../db/ledger-repo.js';
import { PaymentRepository } from '../../db/payment-repo.js';
import type { FlashRepository } from '../../db/repositories.js';
import type { FlashDatabase } from '../../db/sqlite.js';
import {
  PaymentAmountMismatchError,
  PaymentNotFoundError,
  type CreateCheckoutResult,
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

export interface PaymentServiceDeps {
  db: FlashDatabase;
  repo: FlashRepository;
  masterSecret: string;
  paymentRepo?: PaymentRepository;
  ledgerRepo?: LedgerRepository;
  providers?: Partial<Record<PaymentProviderId, PaymentProvider>>;
}

export interface CreateOrderRequest {
  userId: string;
  walletMemberId: string;
  provider: PaymentProviderId;
  channelMethod?: string;
  orderKind?: PaymentOrderKind;
  planCode: string;
  originBaseUrl: string;
  clientIp?: string;
  now?: number;
}

export interface CreateOrderResult {
  order: PaymentOrderRecord;
  checkout: CreateCheckoutResult;
}

export interface SettleOrderPaidInput {
  orderId: string;
  provider: PaymentProviderId;
  externalTxnId: string;
  paidAmountMicroCny?: number;
  currency?: string;
  originalAmountMinor?: number;
  source: 'webhook' | 'sync' | 'manual_reconcile';
  actorUserId?: string | null;
  note?: string;
  rawPayload?: Record<string, unknown>;
  now?: number;
}

export interface SettleOrderPaidResult {
  settled: boolean;
  alreadyPaid: boolean;
  order: PaymentOrderRecord;
}

export interface ReverseOrderInput {
  orderId?: string;
  provider: PaymentProviderId;
  externalTxnId?: string;
  externalRefundId: string;
  kind: PaymentRefundKind;
  refundMicroCny?: number;
  originalRefundMinor?: number;
  cumulativeRefundMinor?: number;
  amountMode?: 'incremental' | 'cumulative';
  currency?: string;
  reason?: string;
  actorUserId?: string | null;
  source: 'webhook' | 'manual';
  now?: number;
}

export interface ReverseOrderResult {
  reversed: boolean;
  alreadyProcessed: boolean;
  order: PaymentOrderRecord;
  refund: PaymentRefundRecord;
}

export interface PaymentServiceLifecycleAdapter {
  db: FlashDatabase;
  paymentRepo: PaymentRepository;
  resolveProvider(providerId: PaymentProviderId): PaymentProvider;
  settleOrderPaid(input: SettleOrderPaidInput): SettleOrderPaidResult;
  reverseOrderRefundOrDispute(input: ReverseOrderInput): ReverseOrderResult;
}

export function handlePaymentWebhook(
  svc: PaymentServiceLifecycleAdapter,
  providerId: PaymentProviderId,
  input: WebhookVerificationInput,
): {
  event: ParsedWebhookEvent;
  paidResult?: SettleOrderPaidResult;
  reverseResult?: ReverseOrderResult;
} {
  const provider = svc.resolveProvider(providerId);
  const event = provider.verifyWebhook(input);

  if (event.kind === 'ignored') {
    return { event };
  }

  if (event.kind === 'paid') {
    const paidResult = svc.settleOrderPaid({
      orderId: event.orderId,
      provider: providerId,
      externalTxnId: event.externalTxnId,
      paidAmountMicroCny: event.paidAmountMicroCny,
      currency: event.currency,
      originalAmountMinor: event.originalAmountMinor,
      source: 'webhook',
      rawPayload: event.rawPayload,
      now: input.nowMs,
    });
    return { event, paidResult };
  }

  if (event.refundItems && event.refundItems.length > 0) {
    let lastResult: ReverseOrderResult | undefined;
    let anyReversed = false;
    for (const item of event.refundItems) {
      const res = svc.reverseOrderRefundOrDispute({
        orderId: event.orderId,
        provider: providerId,
        externalTxnId: event.externalTxnId,
        externalRefundId: item.externalRefundId,
        kind: event.kind,
        refundMicroCny: item.refundAmountMicroCny,
        originalRefundMinor: item.originalRefundMinor,
        cumulativeRefundMinor:
          item.cumulativeRefundMinor ?? event.cumulativeRefundMinor,
        amountMode: item.amountMode ?? 'incremental',
        currency: event.currency,
        reason: item.reason,
        source: 'webhook',
        now: input.nowMs,
      });
      if (res.reversed) {
        anyReversed = true;
        lastResult = res;
      } else if (!lastResult) {
        lastResult = res;
      }
    }
    const aggregateResult: ReverseOrderResult | undefined = lastResult
      ? {
          ...lastResult,
          reversed: anyReversed,
          alreadyProcessed: !anyReversed,
        }
      : undefined;
    return { event, reverseResult: aggregateResult };
  }

  const reverseResult = svc.reverseOrderRefundOrDispute({
    orderId: event.orderId,
    provider: providerId,
    externalTxnId: event.externalTxnId,
    externalRefundId: event.externalRefundId,
    kind: event.kind,
    refundMicroCny: event.refundAmountMicroCny,
    originalRefundMinor: event.originalRefundMinor,
    cumulativeRefundMinor: event.cumulativeRefundMinor,
    amountMode: event.amountMode ?? 'incremental',
    currency: event.currency,
    reason: event.reason,
    source: 'webhook',
    now: input.nowMs,
  });
  return { event, reverseResult };
}

export async function syncPaymentOrderWithProvider(
  svc: PaymentServiceLifecycleAdapter,
  orderId: string,
  actorUserId?: string | null,
  now = Date.now(),
): Promise<{
  order: PaymentOrderRecord;
  providerResult: ProviderOrderQueryResult;
  settled: boolean;
}> {
  const order = svc.paymentRepo.getOrderById(orderId);
  if (!order) {
    throw new PaymentNotFoundError(`订单不存在: ${orderId}`);
  }
  if (order.status !== 'pending' && order.status !== 'expired') {
    return {
      order,
      providerResult: {
        found: true,
        status:
          order.status === 'paid'
            ? 'paid'
            : order.status === 'refunded' || order.status === 'disputed'
              ? 'refunded'
              : 'failed',
        externalTxnId: order.externalTxnId ?? undefined,
      },
      settled: false,
    };
  }

  const provider = svc.resolveProvider(order.provider);
  const providerResult = await provider.queryOrder(order);

  if (providerResult.status === 'paid' && providerResult.externalTxnId) {
    const settled = svc.settleOrderPaid({
      orderId: order.id,
      provider: order.provider,
      externalTxnId: providerResult.externalTxnId,
      paidAmountMicroCny: providerResult.paidAmountMicroCny,
      currency: providerResult.currency,
      originalAmountMinor: providerResult.originalAmountMinor,
      source: 'sync',
      actorUserId: actorUserId ?? null,
      rawPayload: providerResult.raw,
      now,
    });
    return {
      order: settled.order,
      providerResult,
      settled: settled.settled,
    };
  }

  if (providerResult.status === 'expired') {
    svc.paymentRepo.updateOrderStatus(order.id, 'expired', now, ['pending']);
    svc.db.flushGroupCommit({ rethrow: true });
    return {
      order: svc.paymentRepo.getOrderById(order.id) ?? order,
      providerResult,
      settled: false,
    };
  }

  return { order, providerResult, settled: false };
}

export function expirePendingOrders(db: FlashDatabase, now: number): number {
  const repo = new PaymentRepository(db);
  const settings = db.getSystemSettings().payments;
  let expired = 0;
  for (const provider of ['epay', 'alipay_official', 'wechat_official', 'stripe'] as const) {
    const minutes = provider === 'stripe'
      ? Math.max(30, settings.stripeOrderExpireMinutes)
      : settings.epayOrderExpireMinutes;
    expired += repo.expireStalePendingOrders(provider, now - minutes * 60_000, now);
  }
  if (expired) db.flushGroupCommit({ rethrow: true });
  return expired;
}

export function validatePaymentAmount(
  db: FlashDatabase,
  existing: PaymentOrderRecord,
  input: SettleOrderPaidInput,
  externalTxnId: string,
  now: number,
): void {
  // Strict amount & currency verification before touching DB state
  if (input.provider !== 'stripe') {
    const official = input.provider === 'alipay_official' || input.provider === 'wechat_official';
    const paidMicro = input.paidAmountMicroCny;
    if (
      (official && input.currency?.trim().toUpperCase() !== existing.currency) ||
      paidMicro === undefined ||
      !Number.isInteger(paidMicro) ||
      paidMicro !== existing.amountMicroCny
    ) {
      db.recordSecurityAudit({
        actorUserId: input.actorUserId ?? null,
        action: 'payment_amount_mismatch',
        targetType: 'payment_order',
        targetId: existing.id,
        details: {
          provider: input.provider,
          expectedAmountMicroCny: existing.amountMicroCny,
          receivedAmountMicroCny: paidMicro ?? null,
          externalTxnId,
          source: input.source,
        },
        now,
      });
      db.flushGroupCommit({ rethrow: true });
      throw new PaymentAmountMismatchError(
        `支付金额或币种与订单不一致（预期 ${existing.amountMicroCny} 微元，收到 ${String(paidMicro ?? 'null')} 微元）`,
      );
    }
  } else if (input.provider === 'stripe') {
    if (
      input.currency &&
      input.currency.trim().toUpperCase() !== existing.currency.toUpperCase()
    ) {
      db.recordSecurityAudit({
        actorUserId: input.actorUserId ?? null,
        action: 'payment_currency_mismatch',
        targetType: 'payment_order',
        targetId: existing.id,
        details: {
          provider: 'stripe',
          expectedCurrency: existing.currency,
          receivedCurrency: input.currency,
          externalTxnId,
          source: input.source,
        },
        now,
      });
      db.flushGroupCommit({ rethrow: true });
      throw new PaymentAmountMismatchError(
        `Stripe 币种不匹配（预期 ${existing.currency}，收到 ${input.currency}）`,
      );
    }
    if (
      input.originalAmountMinor !== undefined &&
      (!Number.isInteger(input.originalAmountMinor) ||
        input.originalAmountMinor !== existing.originalAmountMinor)
    ) {
      db.recordSecurityAudit({
        actorUserId: input.actorUserId ?? null,
        action: 'payment_amount_mismatch',
        targetType: 'payment_order',
        targetId: existing.id,
        details: {
          provider: 'stripe',
          expectedOriginalMinor: existing.originalAmountMinor,
          receivedOriginalMinor: input.originalAmountMinor,
          currency: existing.currency,
          externalTxnId,
          source: input.source,
        },
        now,
      });
      db.flushGroupCommit({ rethrow: true });
      throw new PaymentAmountMismatchError(
        `Stripe 实付分值不匹配（预期 ${existing.originalAmountMinor} ${existing.currency}，收到 ${input.originalAmountMinor}）`,
      );
    }
    if (
      input.source !== 'manual_reconcile' &&
      (input.originalAmountMinor === undefined || !input.currency)
    ) {
      throw new PaymentAmountMismatchError(
        'Stripe 结算校验缺少原币种或原分值字段',
      );
    }
  }
}
