import crypto from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { AlertNotifier } from '../core/notifier.js';
import { runLedgerReconciliationCheck } from '../core/payments/reconciliation-sentinel.js';
import { evaluatePaymentFeeRisk } from '../core/payments/withdrawal-service.js';
import type { PaymentService } from '../core/payments/service.js';
import {
  MAX_FX_RATE_MICRO,
  MIN_FX_RATE_MICRO,
  PaymentAmountMismatchError,
  PaymentConflictError,
  PaymentError,
  PaymentNotFoundError,
  PaymentSignatureError,
  PaymentValidationError,
  STRIPE_SUPPORTED_CURRENCIES,
  VALID_PAYMENT_ORDER_STATUSES,
  VALID_PAYMENT_PROVIDERS,
  buildPaygTopupTiersForRate,
  isSupportedStripeCurrency,
  type PaymentOrderRecord,
  type PaymentOrderStatus,
  type PaymentProviderId,
  type ProviderOrderQueryResult,
} from '../core/payments/types.js';
import { encryptSecret } from '../db/crypto.js';
import type { IdentityRepository } from '../db/identity-repo.js';
import type { FlashRepository } from '../db/repositories.js';
import type { FlashDatabase, PaymentsSettings } from '../db/sqlite.js';
import { getSubscriptionRepository } from '../db/subscription-repo.js';
import { getTopupPackRepository } from '../db/topup-pack-repo.js';
import {
  createIpFailureLimiter,
  getClientIp,
  requireAuth,
  requireOperator,
} from './auth.js';
import { validateUpstreamBaseUrlWithDns } from './channels.js';

export interface PaymentRoutesDeps {
  config: AppConfig;
  db: FlashDatabase;
  repo: FlashRepository;
  identity: IdentityRepository;
  paymentService: PaymentService;
  notifier?: AlertNotifier;
  operatorGuard?: MiddlewareHandler;
}

const createOrderSchema = z.object({
  provider: z.enum(['epay', 'stripe', 'alipay_official', 'wechat_official']),
  channelMethod: z.string().trim().max(24).optional(),
  orderKind: z.enum(['topup', 'plan']).optional().default('topup'),
  planCode: z.string().trim().min(1, '请选择充值档位或套餐').max(64),
});

const manualReconcileSchema = z.object({
  externalTxnId: z.string().trim().min(1, '请填写渠道交易单号').max(128),
  note: z.string().trim().max(300).optional().default(''),
});

const manualRefundSchema = z.object({
  kind: z.enum(['refund', 'dispute']).optional().default('refund'),
  externalRefundId: z.string().trim().max(128).optional(),
  refundMicroCny: z.number().int().positive().optional(),
  reason: z.string().trim().max(300).optional().default(''),
});

const optionalHttpUrl = z
  .string()
  .max(512)
  .refine(
    (v) => {
      const t = v.trim();
      if (!t) return true;
      try {
        const u = new URL(t);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'URL 需以 http:// 或 https:// 开头' },
  );

const updatePaymentConfigSchema = z.object({
  epay: z
    .object({
      enabled: z.boolean().optional(),
      apiBaseUrl: optionalHttpUrl.optional(),
      pid: z.string().trim().max(128).optional(),
      key: z.string().max(4096).optional(),
      publicKey: z.string().max(4096).optional(),
      clearKey: z.boolean().optional(),
      clearPublicKey: z.boolean().optional(),
      signType: z.enum(['MD5', 'RSA']).optional(),
      notifyUrl: optionalHttpUrl.optional(),
      returnUrl: optionalHttpUrl.optional(),
      methods: z.array(z.enum(['alipay', 'wechat'])).min(1).max(2).optional(),
      feeRatePct: z.number().min(0).max(30).optional(),
    })
    .optional(),
  stripe: z
    .object({
      enabled: z.boolean().optional(),
      apiBaseUrl: optionalHttpUrl.optional(),
      publishableKey: z.string().trim().max(256).optional(),
      secretKey: z.string().max(512).optional(),
      webhookSecret: z.string().max(512).optional(),
      clearSecretKey: z.boolean().optional(),
      clearWebhookSecret: z.boolean().optional(),
      defaultCurrency: z
        .string()
        .trim()
        .refine((v) => isSupportedStripeCurrency(v), {
          message: `Stripe 仅支持 2 位小数标准币种（${STRIPE_SUPPORTED_CURRENCIES.join(' / ')}）`,
        })
        .optional(),
      fxRateMicro: z
        .number()
        .int()
        .min(MIN_FX_RATE_MICRO)
        .max(MAX_FX_RATE_MICRO)
        .optional(),
      successUrl: optionalHttpUrl.optional(),
      cancelUrl: optionalHttpUrl.optional(),
      paymentMethods: z
        .array(z.enum(['card', 'alipay', 'wechat_pay']))
        .min(1)
        .max(3)
        .optional(),
      feeRatePct: z.number().min(0).max(30).optional(),
    })
    .optional(),
  alipayOfficial: z
    .object({
      enabled: z.boolean().optional(),
      apiBaseUrl: optionalHttpUrl.optional(),
      appId: z.string().trim().max(64).optional(),
      privateKey: z.string().max(8192).optional(),
      alipayPublicKey: z.string().max(8192).optional(),
      clearPrivateKey: z.boolean().optional(),
      clearAlipayPublicKey: z.boolean().optional(),
      productMode: z.enum(['face_to_face', 'page_pay']).optional(),
      notifyUrl: optionalHttpUrl.optional(),
      returnUrl: optionalHttpUrl.optional(),
      feeRatePct: z.number().min(0).max(30).optional(),
    })
    .optional(),
  wechatOfficial: z
    .object({
      enabled: z.boolean().optional(),
      apiBaseUrl: optionalHttpUrl.optional(),
      mchId: z.string().trim().max(64).optional(),
      appId: z.string().trim().max(64).optional(),
      serialNo: z.string().trim().max(128).optional(),
      privateKey: z.string().max(8192).optional(),
      apiV3Key: z.string().max(128).optional(),
      platformPublicKey: z.string().max(8192).optional(),
      platformPublicKeyId: z.string().trim().max(128).optional(),
      clearPrivateKey: z.boolean().optional(),
      clearApiV3Key: z.boolean().optional(),
      clearPlatformPublicKey: z.boolean().optional(),
      notifyUrl: optionalHttpUrl.optional(),
      feeRatePct: z.number().min(0).max(30).optional(),
    })
    .optional(),
  externalShop: z
    .object({
      enabled: z.boolean().optional(),
      shopName: z.string().trim().max(80).optional(),
      shopUrl: optionalHttpUrl.optional(),
      guideText: z.string().trim().max(300).optional(),
    })
    .optional(),
  withdrawal: z
    .object({
      mode: z.enum(['disabled', 'manual_review', 'api_payout']).optional(),
      minAmountCny: z.number().min(1).max(100_000).optional(),
      feeRatePct: z.number().min(0).max(30).optional(),
      fixedFeeCny: z.number().min(0).max(100).optional(),
      cnSettlementDays: z.number().int().min(0).max(90).optional(),
      cardSettlementDays: z.number().int().min(0).max(180).optional(),
      allowedMethods: z
        .array(z.enum(['alipay', 'wechat', 'bank', 'usdt', 'stripe']))
        .min(1)
        .max(5)
        .optional(),
      requireKycNote: z.boolean().optional(),
    })
    .optional(),
  epayOrderExpireMinutes: z.number().int().min(5).max(120).optional(),
  stripeOrderExpireMinutes: z.number().int().min(5).max(180).optional(),
  reconciliationIntervalMinutes: z.number().int().min(5).max(1440).optional(),
});

function toMaskedAdminPaymentsConfig(settings: PaymentsSettings) {
  return {
    epay: {
      enabled: settings.epay.enabled,
      apiBaseUrl: settings.epay.apiBaseUrl,
      pid: settings.epay.pid,
      signType: settings.epay.signType,
      notifyUrl: settings.epay.notifyUrl,
      returnUrl: settings.epay.returnUrl,
      methods: settings.epay.methods,
      feeRatePct: settings.epay.feeRatePct,
      hasKey: Boolean(settings.epay.keyEnc),
      hasPublicKey: Boolean(settings.epay.publicKeyEnc),
    },
    stripe: {
      enabled: settings.stripe.enabled,
      apiBaseUrl: settings.stripe.apiBaseUrl,
      publishableKey: settings.stripe.publishableKey,
      defaultCurrency: settings.stripe.defaultCurrency,
      fxRateMicro: settings.stripe.fxRateMicro,
      successUrl: settings.stripe.successUrl,
      cancelUrl: settings.stripe.cancelUrl,
      paymentMethods: settings.stripe.paymentMethods,
      feeRatePct: settings.stripe.feeRatePct,
      hasSecretKey: Boolean(settings.stripe.secretKeyEnc),
      hasWebhookSecret: Boolean(settings.stripe.webhookSecretEnc),
    },
    alipayOfficial: {
      enabled: settings.alipayOfficial.enabled,
      apiBaseUrl: settings.alipayOfficial.apiBaseUrl,
      appId: settings.alipayOfficial.appId,
      productMode: settings.alipayOfficial.productMode,
      notifyUrl: settings.alipayOfficial.notifyUrl,
      returnUrl: settings.alipayOfficial.returnUrl,
      feeRatePct: settings.alipayOfficial.feeRatePct,
      hasPrivateKey: Boolean(settings.alipayOfficial.privateKeyEnc),
      hasAlipayPublicKey: Boolean(settings.alipayOfficial.alipayPublicKeyEnc),
    },
    wechatOfficial: {
      enabled: settings.wechatOfficial.enabled,
      apiBaseUrl: settings.wechatOfficial.apiBaseUrl,
      mchId: settings.wechatOfficial.mchId,
      appId: settings.wechatOfficial.appId,
      serialNo: settings.wechatOfficial.serialNo,
      platformPublicKeyId: settings.wechatOfficial.platformPublicKeyId,
      notifyUrl: settings.wechatOfficial.notifyUrl,
      feeRatePct: settings.wechatOfficial.feeRatePct,
      hasPrivateKey: Boolean(settings.wechatOfficial.privateKeyEnc),
      hasApiV3Key: Boolean(settings.wechatOfficial.apiV3KeyEnc),
      hasPlatformPublicKey: Boolean(settings.wechatOfficial.platformPublicKeyEnc),
    },
    externalShop: settings.externalShop,
    withdrawal: settings.withdrawal,
    epayOrderExpireMinutes: settings.epayOrderExpireMinutes,
    stripeOrderExpireMinutes: settings.stripeOrderExpireMinutes,
    reconciliationIntervalMinutes: settings.reconciliationIntervalMinutes,
  };
}

function resolveRequestOrigin(c: Context, config: AppConfig): string {
  const url = new URL(c.req.url);
  const protoHeader = config.trustProxy
    ? c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
    : undefined;
  const hostHeader = config.trustProxy
    ? c.req.header('x-forwarded-host')?.split(',')[0]?.trim() ||
      c.req.header('host')?.trim()
    : c.req.header('host')?.trim();
  const proto =
    protoHeader === 'https' || protoHeader === 'http'
      ? protoHeader
      : url.protocol.replace(/:$/, '');
  const host = hostHeader || url.host;
  return `${proto}://${host}`;
}

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024; // 1 MiB hard cap

class WebhookPayloadTooLargeError extends Error {
  constructor() {
    super('Webhook 请求体超过 1 MiB 大小限制');
    this.name = 'WebhookPayloadTooLargeError';
  }
}

async function readWebhookBodyLimited(
  c: Context,
  maxBytes = MAX_WEBHOOK_BODY_BYTES,
): Promise<string> {
  const contentLengthRaw = c.req.header('content-length');
  if (contentLengthRaw !== undefined) {
    const declared = Number(contentLengthRaw.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new WebhookPayloadTooLargeError();
    }
  }
  const stream = c.req.raw.body;
  if (!stream) return '';
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new WebhookPayloadTooLargeError();
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function createSlidingWindowRateLimiter(
  windowMs: number,
  maxRequests: number,
  maxKeys = 4_000,
) {
  const buckets = new Map<string, number[]>();
  return {
    consume(
      key: string,
      now = Date.now(),
    ): { allowed: true } | { allowed: false; retryAfterSec: number } {
      const cutoff = now - windowMs;
      const existing = buckets.get(key);
      const recent = existing ? existing.filter((ts) => ts > cutoff) : [];
      if (recent.length >= maxRequests) {
        const retryAfterSec = Math.max(
          1,
          Math.ceil((recent[0]! + windowMs - now) / 1000),
        );
        buckets.set(key, recent);
        return { allowed: false, retryAfterSec };
      }
      if (!buckets.has(key) && buckets.size >= maxKeys) {
        for (const [k, list] of buckets.entries()) {
          const kept = list.filter((ts) => ts > cutoff);
          if (kept.length === 0) buckets.delete(k);
          else buckets.set(k, kept);
        }
        while (buckets.size >= maxKeys) {
          const oldest = buckets.keys().next().value;
          if (oldest === undefined) break;
          buckets.delete(oldest);
        }
      }
      recent.push(now);
      buckets.set(key, recent);
      return { allowed: true };
    },
  };
}

const SENSITIVE_ORDER_META_KEYS = new Set([
  'lastWebhookPayload',
  'raw',
  'rawPayload',
  'providerRaw',
  'webhookPayload',
]);

function sanitizeOrderForUser<T extends PaymentOrderRecord>(order: T): T {
  const cleanMeta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(order.rawMeta ?? {})) {
    if (!SENSITIVE_ORDER_META_KEYS.has(k)) {
      cleanMeta[k] = v;
    }
  }
  return {
    ...order,
    rawMeta: cleanMeta,
  };
}

function sanitizeProviderResultForUser(
  result: ProviderOrderQueryResult,
): Omit<ProviderOrderQueryResult, 'raw'> {
  const { raw: _raw, ...safe } = result;
  return safe;
}

function handlePaymentError(c: Context, err: unknown): Response {
  if (err instanceof PaymentError) {
    return c.json(
      { error: err.code, message: err.message },
      err.statusCode as 400 | 404 | 409,
    );
  }
  throw err;
}

/**
 * Public signature-verified payment webhook endpoints mounted BEFORE CSRF &
 * Session middleware:
 *   GET|POST /api/webhooks/payments/epay
 *   POST     /api/webhooks/payments/stripe
 */
export function createPaymentWebhooksRoutes(
  deps: Pick<PaymentRoutesDeps, 'config' | 'db' | 'paymentService'>,
): Hono {
  const router = new Hono();
  const webhookFailureLimiter = createIpFailureLimiter(60_000, 30, 4_000);

  const handleEpayCallback = async (c: Context) => {
    const clientIp = getClientIp(c, deps.config);
    const now = Date.now();
    const limitState = webhookFailureLimiter.checkAndBegin(
      `epay|${clientIp}`,
      now,
    );
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        { error: 'too_many_requests', message: '回调请求过于频繁' },
        429,
      );
    }

    try {
      const rawBody =
        c.req.method.toUpperCase() === 'POST'
          ? await readWebhookBodyLimited(c)
          : '';
      const queryParams = c.req.query();
      const headers: Record<string, string | undefined> = {
        'content-type': c.req.header('content-type'),
      };

      deps.paymentService.handleWebhook('epay', {
        rawBody,
        headers,
        queryParams,
        nowMs: now,
      });
      webhookFailureLimiter.clear(`epay|${clientIp}`);
      return c.text('success', 200);
    } catch (err) {
      webhookFailureLimiter.recordFailure(`epay|${clientIp}`, Date.now());
      if (err instanceof WebhookPayloadTooLargeError) {
        deps.db.recordSecurityAudit({
          actorUserId: null,
          action: 'payment_webhook_rejected',
          targetType: 'payment_webhook',
          targetId: 'epay',
          details: {
            ip: clientIp,
            code: 'payload_too_large',
            message: err.message,
          },
          now,
        });
        deps.db.flushGroupCommit({ rethrow: true });
        return c.json(
          { error: 'payload_too_large', message: err.message },
          413,
        );
      }
      if (
        err instanceof PaymentSignatureError ||
        err instanceof PaymentAmountMismatchError ||
        err instanceof PaymentValidationError ||
        err instanceof PaymentNotFoundError ||
        err instanceof PaymentConflictError
      ) {
        deps.db.recordSecurityAudit({
          actorUserId: null,
          action: 'payment_webhook_rejected',
          targetType: 'payment_webhook',
          targetId: 'epay',
          details: {
            ip: clientIp,
            code: err.code,
            message: err.message,
          },
          now,
        });
        deps.db.flushGroupCommit({ rethrow: true });
        return c.json(
          { error: err.code, message: err.message },
          err.statusCode as 400 | 404 | 409,
        );
      }
      throw err;
    } finally {
      limitState.release();
    }
  };

  router.get('/epay', handleEpayCallback);
  router.post('/epay', handleEpayCallback);

  router.post('/stripe', async (c) => {
    const clientIp = getClientIp(c, deps.config);
    const now = Date.now();
    const limitState = webhookFailureLimiter.checkAndBegin(
      `stripe|${clientIp}`,
      now,
    );
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json(
        { error: 'too_many_requests', message: 'Webhook 请求过于频繁' },
        429,
      );
    }

    try {
      // CRITICAL: read exact raw unparsed body (<= 1 MiB) before signature verification
      const rawBody = await readWebhookBodyLimited(c);
      const stripeSignature = c.req.header('stripe-signature');
      const outcome = deps.paymentService.handleWebhook('stripe', {
        rawBody,
        headers: {
          'stripe-signature': stripeSignature,
          'content-type': c.req.header('content-type'),
        },
        nowMs: now,
      });
      webhookFailureLimiter.clear(`stripe|${clientIp}`);
      return c.json(
        {
          received: true,
          eventKind: outcome.event.kind,
          settled: outcome.paidResult?.settled ?? false,
          alreadyPaid: outcome.paidResult?.alreadyPaid ?? false,
          reversed: outcome.reverseResult?.reversed ?? false,
          alreadyProcessed: outcome.reverseResult?.alreadyProcessed ?? false,
        },
        200,
      );
    } catch (err) {
      webhookFailureLimiter.recordFailure(`stripe|${clientIp}`, Date.now());
      if (err instanceof WebhookPayloadTooLargeError) {
        deps.db.recordSecurityAudit({
          actorUserId: null,
          action: 'payment_webhook_rejected',
          targetType: 'payment_webhook',
          targetId: 'stripe',
          details: {
            ip: clientIp,
            code: 'payload_too_large',
            message: err.message,
          },
          now,
        });
        deps.db.flushGroupCommit({ rethrow: true });
        return c.json(
          { error: 'payload_too_large', message: err.message },
          413,
        );
      }
      if (
        err instanceof PaymentSignatureError ||
        err instanceof PaymentAmountMismatchError ||
        err instanceof PaymentValidationError ||
        err instanceof PaymentNotFoundError ||
        err instanceof PaymentConflictError
      ) {
        deps.db.recordSecurityAudit({
          actorUserId: null,
          action: 'payment_webhook_rejected',
          targetType: 'payment_webhook',
          targetId: 'stripe',
          details: {
            ip: clientIp,
            code: err.code,
            message: err.message,
          },
          now,
        });
        deps.db.flushGroupCommit({ rethrow: true });
        return c.json(
          { error: err.code, message: err.message },
          err.statusCode as 400 | 404 | 409,
        );
      }
      throw err;
    } finally {
      limitState.release();
    }
  });

  router.post('/alipay_official', async (c) => {
    const clientIp = getClientIp(c, deps.config);
    const now = Date.now();
    const limitState = webhookFailureLimiter.checkAndBegin(
      `alipay_official|${clientIp}`,
      now,
    );
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.text('fail', 429);
    }
    try {
      const rawBody = await readWebhookBodyLimited(c);
      deps.paymentService.handleWebhook('alipay_official', {
        rawBody,
        headers: { 'content-type': c.req.header('content-type') },
        queryParams: c.req.query(),
        nowMs: now,
      });
      webhookFailureLimiter.clear(`alipay_official|${clientIp}`);
      return c.text('success', 200);
    } catch (err) {
      webhookFailureLimiter.recordFailure(`alipay_official|${clientIp}`, Date.now());
      if (err instanceof WebhookPayloadTooLargeError) {
        return c.text('fail', 413);
      }
      if (
        err instanceof PaymentSignatureError ||
        err instanceof PaymentAmountMismatchError ||
        err instanceof PaymentValidationError ||
        err instanceof PaymentNotFoundError ||
        err instanceof PaymentConflictError
      ) {
        deps.db.recordSecurityAudit({
          actorUserId: null,
          action: 'payment_webhook_rejected',
          targetType: 'payment_webhook',
          targetId: 'alipay_official',
          details: { ip: clientIp, code: err.code, message: err.message },
          now,
        });
        deps.db.flushGroupCommit({ rethrow: true });
        return c.text('fail', err.statusCode as 400 | 404 | 409);
      }
      throw err;
    } finally {
      limitState.release();
    }
  });

  router.post('/wechat_official', async (c) => {
    const clientIp = getClientIp(c, deps.config);
    const now = Date.now();
    const limitState = webhookFailureLimiter.checkAndBegin(
      `wechat_official|${clientIp}`,
      now,
    );
    if (limitState.blocked) {
      c.header('retry-after', String(limitState.retryAfterSec));
      return c.json({ code: 'FAIL', message: '回调请求过于频繁' }, 429);
    }
    try {
      const rawBody = await readWebhookBodyLimited(c);
      deps.paymentService.handleWebhook('wechat_official', {
        rawBody,
        headers: {
          'wechatpay-timestamp': c.req.header('wechatpay-timestamp'),
          'wechatpay-nonce': c.req.header('wechatpay-nonce'),
          'wechatpay-signature': c.req.header('wechatpay-signature'),
          'wechatpay-serial': c.req.header('wechatpay-serial'),
          'content-type': c.req.header('content-type'),
        },
        nowMs: now,
      });
      webhookFailureLimiter.clear(`wechat_official|${clientIp}`);
      return c.json({ code: 'SUCCESS', message: '成功' }, 200);
    } catch (err) {
      webhookFailureLimiter.recordFailure(`wechat_official|${clientIp}`, Date.now());
      if (err instanceof WebhookPayloadTooLargeError) {
        return c.json({ code: 'FAIL', message: err.message }, 413);
      }
      if (
        err instanceof PaymentSignatureError ||
        err instanceof PaymentAmountMismatchError ||
        err instanceof PaymentValidationError ||
        err instanceof PaymentNotFoundError ||
        err instanceof PaymentConflictError
      ) {
        deps.db.recordSecurityAudit({
          actorUserId: null,
          action: 'payment_webhook_rejected',
          targetType: 'payment_webhook',
          targetId: 'wechat_official',
          details: { ip: clientIp, code: err.code, message: err.message },
          now,
        });
        deps.db.flushGroupCommit({ rethrow: true });
        return c.json(
          { code: 'FAIL', message: err.message },
          err.statusCode as 400 | 404 | 409,
        );
      }
      throw err;
    } finally {
      limitState.release();
    }
  });

  return router;
}

/**
 * Authenticated user + operator payment routes mounted at `/api/payments`.
 */
export function createPaymentsRoutes(deps: PaymentRoutesDeps): Hono {
  const router = new Hono();
  const opGuard = deps.operatorGuard ?? requireOperator();
  const createOrderLimiter = createSlidingWindowRateLimiter(60_000, 10, 4_000);
  const checkOrderLimiter = createSlidingWindowRateLimiter(60_000, 12, 4_000);

  // ---- User Cashier Routes ----
  router.get('/config', requireAuth(), (c) => {
    const user = c.get('user')!;
    const sys = deps.db.getSystemSettings();
    const payments = sys.payments;
    const priorOnline = deps.paymentService.paymentRepo.countUserPaidOnlineOrders(
      user.id,
    );
    const newcomerBought =
      deps.paymentService.paymentRepo.countUserPaidOrdersForPlan(
        user.id,
        'topup_newcomer_9_9',
      );
    const subRepo = getSubscriptionRepository(deps.db);
    subRepo.invalidateCache();
    const livePlans = subRepo
      .listPlans({ includeDisabled: false })
      .map((plan) => ({
        id: plan.code,
        version: plan.version,
        resourceTier: plan.resourceTier,
        defaultFallbackPolicy: plan.defaultFallbackPolicy,
        name: plan.name,
        badge: plan.badge,
        priceCny: plan.priceCny,
        priceCredits: plan.priceCredits,
        priceMicroCny: plan.priceMicroCny,
        durationDays: plan.durationDays,
        billingUnit: plan.billingUnit,
        quotas: {
          window5hEnabled: plan.window5hEnabled,
          dailyLimitEnabled: plan.dailyLimitEnabled,
          monthlyLimitEnabled: plan.monthlyLimitEnabled,
          window5hCredits: plan.window5hCredits,
          window5hMicroCny: plan.window5hMicroCny,
          dailyCredits: plan.dailyLimitCredits,
          dailyMicroCny: plan.dailyLimitMicroCny,
          monthlyCapCredits: plan.monthlyLimitCredits,
          monthlyCapMicroCny: plan.monthlyLimitMicroCny,
        },
        supportedProviders: [
          'epay',
          'stripe',
          'alipay_official',
          'wechat_official',
        ] as const,
      }));
    const dynamicTiers = getTopupPackRepository(deps.db).listPacks({
      includeDisabled: false,
      rechargeCreditsPerCny: sys.credits.rechargeCreditsPerCny,
      roundingMode: sys.credits.roundingMode,
    });
    return c.json({
      credits: sys.credits,
      providers: {
        epay: {
          enabled: payments.epay.enabled,
          methods: payments.epay.methods,
          expireMinutes: payments.epayOrderExpireMinutes,
        },
        stripe: {
          enabled: payments.stripe.enabled,
          publishableKey: payments.stripe.publishableKey,
          currency: payments.stripe.defaultCurrency.toUpperCase(),
          fxRateMicro: payments.stripe.fxRateMicro,
          paymentMethods: payments.stripe.paymentMethods,
          expireMinutes: payments.stripeOrderExpireMinutes,
        },
        alipayOfficial: {
          enabled: payments.alipayOfficial.enabled,
          productMode: payments.alipayOfficial.productMode,
          expireMinutes: payments.epayOrderExpireMinutes,
        },
        wechatOfficial: {
          enabled: payments.wechatOfficial.enabled,
          expireMinutes: payments.epayOrderExpireMinutes,
        },
      },
      externalShop: payments.externalShop.enabled
        ? {
            enabled: true,
            shopName: payments.externalShop.shopName,
            shopUrl: payments.externalShop.shopUrl,
            guideText: payments.externalShop.guideText,
          }
        : { enabled: false, shopName: '', shopUrl: '', guideText: '' },
      newcomerEligible: priorOnline === 0 && newcomerBought === 0,
      tiers: dynamicTiers,
      plans: livePlans,
    });
  });

  router.post('/orders', requireAuth(), async (c) => {
    const sessionUser = c.get('user')!;
    const rate = createOrderLimiter.consume(sessionUser.id);
    if (!rate.allowed) {
      c.header('retry-after', String(rate.retryAfterSec));
      return c.json(
        {
          error: 'too_many_requests',
          message: '创建支付订单过于频繁，请稍后再试',
        },
        429,
      );
    }

    const body = await c.req.json().catch(() => null);
    const parsed = createOrderSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '参数无效',
        },
        400,
      );
    }

    const freshUser = deps.identity.getUserById(sessionUser.id);
    const walletMemberId =
      freshUser?.walletMemberId ?? sessionUser.walletMemberId;
    if (!walletMemberId) {
      return c.json(
        { error: 'invalid_request', message: '当前账号尚未绑定钱包' },
        400,
      );
    }

    try {
      const created = await deps.paymentService.createOrder({
        userId: sessionUser.id,
        walletMemberId,
        provider: parsed.data.provider,
        channelMethod: parsed.data.channelMethod,
        orderKind: parsed.data.orderKind,
        planCode: parsed.data.planCode,
        originBaseUrl: resolveRequestOrigin(c, deps.config),
        clientIp: getClientIp(c, deps.config),
      });
      if (sessionUser.role !== 'operator') {
        return c.json(
          {
            order: sanitizeOrderForUser(created.order),
            checkout: {
              checkoutUrl: created.checkout.checkoutUrl,
              qrCodeUrl: created.checkout.qrCodeUrl,
              providerSessionId: created.checkout.providerSessionId,
            },
          },
          201,
        );
      }
      return c.json(created, 201);
    } catch (err) {
      return handlePaymentError(c, err);
    }
  });

  router.get('/orders', requireAuth(), (c) => {
    const user = c.get('user')!;
    const rawStatus = c.req.query('status')?.trim();
    const status =
      rawStatus && VALID_PAYMENT_ORDER_STATUSES.has(rawStatus as PaymentOrderStatus)
        ? (rawStatus as PaymentOrderStatus)
        : undefined;
    const limit = Number(c.req.query('limit') ?? 20);
    const offset = Number(c.req.query('offset') ?? 0);
    const res = deps.paymentService.paymentRepo.listOrders({
      userId: user.id,
      status,
      limit: Number.isFinite(limit) ? limit : 20,
      offset: Number.isFinite(offset) ? offset : 0,
    });
    if (user.role !== 'operator') {
      return c.json({
        ...res,
        items: res.items.map((item) => sanitizeOrderForUser(item)),
      });
    }
    return c.json(res);
  });

  router.get('/orders/:id', requireAuth(), (c) => {
    const user = c.get('user')!;
    const order = deps.paymentService.paymentRepo.getOrderById(c.req.param('id'));
    if (!order || (order.userId !== user.id && user.role !== 'operator')) {
      return c.json({ error: 'not_found', message: '订单不存在' }, 404);
    }
    const refunds = deps.paymentService.paymentRepo.listRefundsByOrderId(order.id);
    return c.json({
      order: user.role === 'operator' ? order : sanitizeOrderForUser(order),
      refunds,
    });
  });

  router.post('/orders/:id/check', requireAuth(), async (c) => {
    const user = c.get('user')!;
    const rate = checkOrderLimiter.consume(user.id);
    if (!rate.allowed) {
      c.header('retry-after', String(rate.retryAfterSec));
      return c.json(
        {
          error: 'too_many_requests',
          message: '查单请求过于频繁，请稍后再试',
        },
        429,
      );
    }

    const orderId = c.req.param('id');
    const order = deps.paymentService.paymentRepo.getOrderById(orderId);
    if (!order || (order.userId !== user.id && user.role !== 'operator')) {
      return c.json({ error: 'not_found', message: '订单不存在' }, 404);
    }
    try {
      const synced = await deps.paymentService.syncOrderWithProvider(
        orderId,
        user.id,
      );
      if (user.role !== 'operator') {
        return c.json({
          order: sanitizeOrderForUser(synced.order),
          providerResult: sanitizeProviderResultForUser(synced.providerResult),
          settled: synced.settled,
        });
      }
      return c.json(synced);
    } catch (err) {
      return handlePaymentError(c, err);
    }
  });

  // ---- Operator Admin Routes ----
  router.use('/admin/*', opGuard);

  router.get('/admin/config', (c) => {
    const settings = deps.db.getSystemSettings().payments;
    return c.json({ config: toMaskedAdminPaymentsConfig(settings) });
  });

  const handleUpdateConfig = async (c: Context) => {
    const body = await c.req.json().catch(() => null);
    const parsed = updatePaymentConfigSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '支付渠道配置无效',
        },
        400,
      );
    }

    const current = deps.db.getSystemSettings().payments;
    if (deps.db.singleMerchant && parsed.data.withdrawal?.mode && parsed.data.withdrawal.mode !== 'disabled') {
      return c.json({ error: 'single_merchant_only' }, 403);
    }
    const epayPatch = parsed.data.epay;
    const stripePatch = parsed.data.stripe;

    const nextEpayBase =
      epayPatch?.apiBaseUrl !== undefined
        ? epayPatch.apiBaseUrl.trim().replace(/\/+$/, '')
        : current.epay.apiBaseUrl;
    if (nextEpayBase) {
      const check = await validateUpstreamBaseUrlWithDns(nextEpayBase, {
        allowPrivateNetwork: false,
      });
      if (!check.ok) {
        return c.json(
          {
            error: 'invalid_request',
            message: `易支付网关地址不符合安全策略：${check.message}`,
          },
          400,
        );
      }
    }

    const nextStripeBase =
      stripePatch?.apiBaseUrl !== undefined && stripePatch.apiBaseUrl.trim()
        ? stripePatch.apiBaseUrl.trim().replace(/\/+$/, '')
        : current.stripe.apiBaseUrl;
    if (nextStripeBase) {
      const check = await validateUpstreamBaseUrlWithDns(nextStripeBase, {
        allowPrivateNetwork: false,
      });
      if (!check.ok) {
        return c.json(
          {
            error: 'invalid_request',
            message: `Stripe API 地址不符合安全策略：${check.message}`,
          },
          400,
        );
      }
    }

    const nextEpayKeyEnc = epayPatch?.clearKey
      ? ''
      : epayPatch?.key && epayPatch.key.trim()
        ? encryptSecret(epayPatch.key.trim(), deps.config.secret)
        : current.epay.keyEnc;
    const nextEpayPubEnc = epayPatch?.clearPublicKey
      ? ''
      : epayPatch?.publicKey && epayPatch.publicKey.trim()
        ? encryptSecret(epayPatch.publicKey.trim(), deps.config.secret)
        : current.epay.publicKeyEnc;

    const nextStripeSecEnc = stripePatch?.clearSecretKey
      ? ''
      : stripePatch?.secretKey && stripePatch.secretKey.trim()
        ? encryptSecret(stripePatch.secretKey.trim(), deps.config.secret)
        : current.stripe.secretKeyEnc;
    const nextStripeWhEnc = stripePatch?.clearWebhookSecret
      ? ''
      : stripePatch?.webhookSecret && stripePatch.webhookSecret.trim()
        ? encryptSecret(stripePatch.webhookSecret.trim(), deps.config.secret)
        : current.stripe.webhookSecretEnc;

    const alipayPatch = parsed.data.alipayOfficial;
    const wechatPatch = parsed.data.wechatOfficial;
    const externalShopPatch = parsed.data.externalShop;
    const withdrawalPatch = parsed.data.withdrawal;

    const nextAlipayBase =
      alipayPatch?.apiBaseUrl !== undefined && alipayPatch.apiBaseUrl.trim()
        ? alipayPatch.apiBaseUrl.trim().replace(/\/+$/, '')
        : current.alipayOfficial.apiBaseUrl;
    if (alipayPatch?.apiBaseUrl !== undefined && nextAlipayBase) {
      const check = await validateUpstreamBaseUrlWithDns(nextAlipayBase, {
        allowPrivateNetwork: false,
      });
      if (!check.ok) {
        return c.json(
          {
            error: 'invalid_request',
            message: `支付宝网关地址不符合安全策略：${check.message}`,
          },
          400,
        );
      }
    }

    const nextWechatBase =
      wechatPatch?.apiBaseUrl !== undefined && wechatPatch.apiBaseUrl.trim()
        ? wechatPatch.apiBaseUrl.trim().replace(/\/+$/, '')
        : current.wechatOfficial.apiBaseUrl;
    if (wechatPatch?.apiBaseUrl !== undefined && nextWechatBase) {
      const check = await validateUpstreamBaseUrlWithDns(nextWechatBase, {
        allowPrivateNetwork: false,
      });
      if (!check.ok) {
        return c.json(
          {
            error: 'invalid_request',
            message: `微信支付网关地址不符合安全策略：${check.message}`,
          },
          400,
        );
      }
    }

    const nextAlipayPrivEnc = alipayPatch?.clearPrivateKey
      ? ''
      : alipayPatch?.privateKey && alipayPatch.privateKey.trim()
        ? encryptSecret(alipayPatch.privateKey.trim(), deps.config.secret)
        : current.alipayOfficial.privateKeyEnc;
    const nextAlipayPubEnc = alipayPatch?.clearAlipayPublicKey
      ? ''
      : alipayPatch?.alipayPublicKey && alipayPatch.alipayPublicKey.trim()
        ? encryptSecret(alipayPatch.alipayPublicKey.trim(), deps.config.secret)
        : current.alipayOfficial.alipayPublicKeyEnc;

    const nextWechatPrivEnc = wechatPatch?.clearPrivateKey
      ? ''
      : wechatPatch?.privateKey && wechatPatch.privateKey.trim()
        ? encryptSecret(wechatPatch.privateKey.trim(), deps.config.secret)
        : current.wechatOfficial.privateKeyEnc;
    const nextWechatV3KeyEnc = wechatPatch?.clearApiV3Key
      ? ''
      : wechatPatch?.apiV3Key && wechatPatch.apiV3Key.trim()
        ? encryptSecret(wechatPatch.apiV3Key.trim(), deps.config.secret)
        : current.wechatOfficial.apiV3KeyEnc;
    const nextWechatPlatPubEnc = wechatPatch?.clearPlatformPublicKey
      ? ''
      : wechatPatch?.platformPublicKey && wechatPatch.platformPublicKey.trim()
        ? encryptSecret(wechatPatch.platformPublicKey.trim(), deps.config.secret)
        : current.wechatOfficial.platformPublicKeyEnc;

    const nextPayments: PaymentsSettings = {
      epay: {
        enabled: epayPatch?.enabled ?? current.epay.enabled,
        apiBaseUrl: nextEpayBase,
        pid: epayPatch?.pid !== undefined ? epayPatch.pid : current.epay.pid,
        keyEnc: nextEpayKeyEnc,
        publicKeyEnc: nextEpayPubEnc,
        signType: epayPatch?.signType ?? current.epay.signType,
        notifyUrl:
          epayPatch?.notifyUrl !== undefined
            ? epayPatch.notifyUrl.trim()
            : current.epay.notifyUrl,
        returnUrl:
          epayPatch?.returnUrl !== undefined
            ? epayPatch.returnUrl.trim()
            : current.epay.returnUrl,
        methods: epayPatch?.methods ?? current.epay.methods,
        feeRatePct: epayPatch?.feeRatePct ?? current.epay.feeRatePct,
      },
      stripe: {
        enabled: stripePatch?.enabled ?? current.stripe.enabled,
        apiBaseUrl: nextStripeBase,
        publishableKey:
          stripePatch?.publishableKey !== undefined
            ? stripePatch.publishableKey
            : current.stripe.publishableKey,
        secretKeyEnc: nextStripeSecEnc,
        webhookSecretEnc: nextStripeWhEnc,
        defaultCurrency:
          stripePatch?.defaultCurrency?.toLowerCase() ??
          current.stripe.defaultCurrency,
        fxRateMicro: stripePatch?.fxRateMicro ?? current.stripe.fxRateMicro,
        successUrl:
          stripePatch?.successUrl !== undefined
            ? stripePatch.successUrl.trim()
            : current.stripe.successUrl,
        cancelUrl:
          stripePatch?.cancelUrl !== undefined
            ? stripePatch.cancelUrl.trim()
            : current.stripe.cancelUrl,
        paymentMethods:
          stripePatch?.paymentMethods ?? current.stripe.paymentMethods,
        feeRatePct: stripePatch?.feeRatePct ?? current.stripe.feeRatePct,
      },
      alipayOfficial: {
        enabled: alipayPatch?.enabled ?? current.alipayOfficial.enabled,
        apiBaseUrl: nextAlipayBase,
        appId:
          alipayPatch?.appId !== undefined
            ? alipayPatch.appId
            : current.alipayOfficial.appId,
        privateKeyEnc: nextAlipayPrivEnc,
        alipayPublicKeyEnc: nextAlipayPubEnc,
        productMode:
          alipayPatch?.productMode ?? current.alipayOfficial.productMode,
        notifyUrl:
          alipayPatch?.notifyUrl !== undefined
            ? alipayPatch.notifyUrl.trim()
            : current.alipayOfficial.notifyUrl,
        returnUrl:
          alipayPatch?.returnUrl !== undefined
            ? alipayPatch.returnUrl.trim()
            : current.alipayOfficial.returnUrl,
        feeRatePct:
          alipayPatch?.feeRatePct ?? current.alipayOfficial.feeRatePct,
      },
      wechatOfficial: {
        enabled: wechatPatch?.enabled ?? current.wechatOfficial.enabled,
        apiBaseUrl: nextWechatBase,
        mchId:
          wechatPatch?.mchId !== undefined
            ? wechatPatch.mchId
            : current.wechatOfficial.mchId,
        appId:
          wechatPatch?.appId !== undefined
            ? wechatPatch.appId
            : current.wechatOfficial.appId,
        serialNo:
          wechatPatch?.serialNo !== undefined
            ? wechatPatch.serialNo
            : current.wechatOfficial.serialNo,
        privateKeyEnc: nextWechatPrivEnc,
        apiV3KeyEnc: nextWechatV3KeyEnc,
        platformPublicKeyEnc: nextWechatPlatPubEnc,
        platformPublicKeyId:
          wechatPatch?.platformPublicKeyId !== undefined
            ? wechatPatch.platformPublicKeyId
            : current.wechatOfficial.platformPublicKeyId,
        notifyUrl:
          wechatPatch?.notifyUrl !== undefined
            ? wechatPatch.notifyUrl.trim()
            : current.wechatOfficial.notifyUrl,
        feeRatePct:
          wechatPatch?.feeRatePct ?? current.wechatOfficial.feeRatePct,
      },
      externalShop: {
        enabled: externalShopPatch?.enabled ?? current.externalShop.enabled,
        shopName:
          externalShopPatch?.shopName !== undefined
            ? externalShopPatch.shopName
            : current.externalShop.shopName,
        shopUrl:
          externalShopPatch?.shopUrl !== undefined
            ? externalShopPatch.shopUrl.trim()
            : current.externalShop.shopUrl,
        guideText:
          externalShopPatch?.guideText !== undefined
            ? externalShopPatch.guideText
            : current.externalShop.guideText,
      },
      withdrawal: {
        mode: withdrawalPatch?.mode ?? current.withdrawal.mode,
        minAmountCny:
          withdrawalPatch?.minAmountCny ?? current.withdrawal.minAmountCny,
        feeRatePct:
          withdrawalPatch?.feeRatePct ?? current.withdrawal.feeRatePct,
        fixedFeeCny:
          withdrawalPatch?.fixedFeeCny ?? current.withdrawal.fixedFeeCny,
        cnSettlementDays:
          withdrawalPatch?.cnSettlementDays ??
          current.withdrawal.cnSettlementDays,
        cardSettlementDays:
          withdrawalPatch?.cardSettlementDays ??
          current.withdrawal.cardSettlementDays,
        allowedMethods:
          withdrawalPatch?.allowedMethods ?? current.withdrawal.allowedMethods,
        requireKycNote:
          withdrawalPatch?.requireKycNote ?? current.withdrawal.requireKycNote,
      },
      epayOrderExpireMinutes:
        parsed.data.epayOrderExpireMinutes ?? current.epayOrderExpireMinutes,
      stripeOrderExpireMinutes:
        parsed.data.stripeOrderExpireMinutes ?? current.stripeOrderExpireMinutes,
      reconciliationIntervalMinutes:
        parsed.data.reconciliationIntervalMinutes ??
        current.reconciliationIntervalMinutes,
    };

    deps.db.updateSystemSettings({ payments: nextPayments });
    deps.db.recordSecurityAudit({
      actorUserId: c.get('user')?.id ?? null,
      action: 'payment_config_updated',
      targetType: 'settings',
      targetId: 'payments',
      details: {
        epayEnabled: nextPayments.epay.enabled,
        epaySignType: nextPayments.epay.signType,
        stripeEnabled: nextPayments.stripe.enabled,
        stripeCurrency: nextPayments.stripe.defaultCurrency,
        stripeFxRateMicro: nextPayments.stripe.fxRateMicro,
      },
    });
    deps.db.flushGroupCommit({ rethrow: true });

    return c.json({
      config: toMaskedAdminPaymentsConfig(deps.db.getSystemSettings().payments),
    });
  };

  router.put('/admin/config', handleUpdateConfig);
  router.patch('/admin/config', handleUpdateConfig);

  router.get('/admin/risk-check', (c) => {
    return c.json({ risk: evaluatePaymentFeeRisk(deps.db) });
  });

  router.get('/admin/orders', (c) => {
    const rawStatus = c.req.query('status')?.trim();
    if (
      rawStatus &&
      !VALID_PAYMENT_ORDER_STATUSES.has(rawStatus as PaymentOrderStatus)
    ) {
      return c.json(
        { error: 'invalid_request', message: '无效的订单状态筛选参数' },
        400,
      );
    }
    const rawProvider = c.req.query('provider')?.trim();
    if (
      rawProvider &&
      !VALID_PAYMENT_PROVIDERS.has(rawProvider as PaymentProviderId)
    ) {
      return c.json(
        { error: 'invalid_request', message: '无效的支付渠道筛选参数' },
        400,
      );
    }
    const rawFrom = c.req.query('fromMs')
      ? Number(c.req.query('fromMs'))
      : undefined;
    const rawTo = c.req.query('toMs') ? Number(c.req.query('toMs')) : undefined;
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const rawOffset = Number(c.req.query('offset') ?? 0);

    const list = deps.paymentService.paymentRepo.listOrders({
      status: rawStatus as PaymentOrderStatus | undefined,
      provider: rawProvider as PaymentProviderId | undefined,
      userId: c.req.query('userId')?.trim() || undefined,
      externalTxnId: c.req.query('externalTxnId')?.trim() || undefined,
      q: c.req.query('q')?.trim() || undefined,
      fromMs: Number.isFinite(rawFrom) ? rawFrom : undefined,
      toMs: Number.isFinite(rawTo) ? rawTo : undefined,
      limit: Number.isFinite(rawLimit) ? rawLimit : 50,
      offset: Number.isFinite(rawOffset) ? rawOffset : 0,
    });

    const summaryRows = deps.db.raw
      .prepare(
        `SELECT status, COUNT(*) AS cnt, COALESCE(SUM(amount_micro_cny), 0) AS total_micro
         FROM payment_orders
         GROUP BY status`,
      )
      .all() as Array<{ status: string; cnt: number; total_micro: number }>;
    const summaryByStatus: Record<string, { count: number; amountMicroCny: number }> =
      {};
    for (const row of summaryRows) {
      summaryByStatus[String(row.status)] = {
        count: Number(row.cnt ?? 0),
        amountMicroCny: Math.trunc(Number(row.total_micro ?? 0)),
      };
    }

    return c.json({
      ...list,
      summaryByStatus,
    });
  });

  router.get('/admin/orders/:id', (c) => {
    const order = deps.paymentService.paymentRepo.getOrderById(c.req.param('id'));
    if (!order) {
      return c.json({ error: 'not_found', message: '订单不存在' }, 404);
    }
    const refunds = deps.paymentService.paymentRepo.listRefundsByOrderId(order.id);
    return c.json({ order, refunds });
  });

  router.post('/admin/orders/:id/sync', async (c) => {
    const actorUserId = c.get('user')?.id ?? null;
    try {
      const res = await deps.paymentService.syncOrderWithProvider(
        c.req.param('id'),
        actorUserId,
      );
      return c.json(res);
    } catch (err) {
      return handlePaymentError(c, err);
    }
  });

  router.post('/admin/orders/:id/reconcile', async (c) => {
    const orderId = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = manualReconcileSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '补单参数无效',
        },
        400,
      );
    }

    const order = deps.paymentService.paymentRepo.getOrderById(orderId);
    if (!order) {
      return c.json({ error: 'not_found', message: '订单不存在' }, 404);
    }

    try {
      const settled = deps.paymentService.settleOrderPaid({
        orderId: order.id,
        provider: order.provider,
        externalTxnId: parsed.data.externalTxnId,
        paidAmountMicroCny: order.amountMicroCny,
        currency: order.currency,
        originalAmountMinor: order.originalAmountMinor,
        source: 'manual_reconcile',
        actorUserId: c.get('user')?.id ?? null,
        note: parsed.data.note || '管理员核验流水后人工幂等补单',
      });
      return c.json(settled);
    } catch (err) {
      return handlePaymentError(c, err);
    }
  });

  router.post('/admin/orders/:id/refund', async (c) => {
    const orderId = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = manualRefundSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: parsed.error.issues[0]?.message ?? '退款参数无效',
        },
        400,
      );
    }

    const order = deps.paymentService.paymentRepo.getOrderById(orderId);
    if (!order) {
      return c.json({ error: 'not_found', message: '订单不存在' }, 404);
    }

    const externalRefundId =
      parsed.data.externalRefundId?.trim() ||
      `manual_${parsed.data.kind}_${crypto.randomBytes(6).toString('hex')}`;

    try {
      const reversed = deps.paymentService.reverseOrderRefundOrDispute({
        orderId: order.id,
        provider: order.provider,
        externalRefundId,
        kind: parsed.data.kind,
        refundMicroCny: parsed.data.refundMicroCny,
        reason: parsed.data.reason || '管理员手工退款/拒付冲正',
        actorUserId: c.get('user')?.id ?? null,
        source: 'manual',
      });
      return c.json(reversed);
    } catch (err) {
      return handlePaymentError(c, err);
    }
  });

  router.post('/admin/reconcile-check', (c) => {
    const result = runLedgerReconciliationCheck({
      db: deps.db,
      notifier: deps.notifier,
      actorUserId: c.get('user')?.id ?? null,
      trigger: 'manual',
    });
    return c.json(result);
  });

  router.get('/admin/reconciliation-runs', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? 30);
    const runs = deps.paymentService.paymentRepo.listReconciliationRuns(
      Number.isFinite(rawLimit) ? rawLimit : 30,
    );
    return c.json({
      latest: runs[0] ?? null,
      runs,
    });
  });

  return router;
}
