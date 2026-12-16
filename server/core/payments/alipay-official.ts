import crypto from 'node:crypto';
import type { AlipayOfficialProductMode } from '../../db/sqlite/settings-types.js';
import {
  readResponseTextLimited,
  upstreamRequest,
} from '../upstream-fetch.js';
import {
  PaymentSignatureError,
  PaymentValidationError,
  decimalYuanToMicroCny,
  microCnyToYuanFixed2,
  sanitizePaymentHttpUrl,
  type CreateCheckoutInput,
  type CreateCheckoutResult,
  type ParsedWebhookEvent,
  type PaymentOrderRecord,
  type PaymentProvider,
  type ProviderOrderQueryResult,
  type WebhookVerificationInput,
} from './types.js';

export interface AlipayOfficialProviderConfig {
  apiBaseUrl: string;
  appId: string;
  privateKey: string;
  alipayPublicKey: string;
  productMode: AlipayOfficialProductMode;
  timeoutMs?: number;
}

const DEFAULT_ALIPAY_GATEWAY = 'https://openapi.alipay.com/gateway.do';
const DEFAULT_ALIPAY_TIMEOUT_MS = 12_000;
const MAX_ALIPAY_RESPONSE_BYTES = 256 * 1024;

export function normalizePemKey(
  raw: string,
  kind: 'private' | 'public',
): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('-----BEGIN ')) return trimmed;
  const cleaned = trimmed.replace(/\s+/g, '');
  const lines = cleaned.match(/.{1,64}/g)?.join('\n') ?? cleaned;
  if (kind === 'private') {
    return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`;
  }
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----`;
}

export function formatAlipayTimestamp(nowMs = Date.now()): string {
  // Alipay expects yyyy-MM-dd HH:mm:ss in Asia/Shanghai (UTC+8)
  const d = new Date(nowMs + 8 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export function buildAlipayCanonicalString(
  params: Record<string, string | undefined | null>,
  excludeSignType = false,
): string {
  const keys = Object.keys(params)
    .filter((k) => {
      if (k === 'sign') return false;
      if (excludeSignType && k === 'sign_type') return false;
      const v = params[k];
      return v !== undefined && v !== null && String(v).trim() !== '';
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return keys.map((k) => `${k}=${String(params[k])}`).join('&');
}

export function signAlipayRsa2(
  params: Record<string, string | undefined | null>,
  privateKeyRaw: string,
): string {
  const pem = normalizePemKey(privateKeyRaw, 'private');
  if (!pem) {
    throw new PaymentValidationError('支付宝应用私钥未配置');
  }
  const canonical = buildAlipayCanonicalString(params, false);
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(canonical, 'utf8');
  signer.end();
  return signer.sign(pem, 'base64');
}

export function verifyAlipayRsa2Notification(
  params: Record<string, string | undefined | null>,
  alipayPublicKeyRaw: string,
): boolean {
  const sign = (params.sign ?? '').trim();
  const signType = (params.sign_type ?? 'RSA2').trim().toUpperCase();
  if (!sign || signType !== 'RSA2') return false;
  const pem = normalizePemKey(alipayPublicKeyRaw, 'public');
  if (!pem) return false;
  const canonical = buildAlipayCanonicalString(params, true);
  try {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(canonical, 'utf8');
    verifier.end();
    return verifier.verify(pem, sign, 'base64');
  } catch {
    return false;
  }
}

function parseFormBody(rawBody: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawBody.trim()) return out;
  const sp = new URLSearchParams(rawBody);
  for (const [k, v] of sp.entries()) {
    out[k] = v;
  }
  return out;
}

export class AlipayOfficialPaymentProvider implements PaymentProvider {
  public readonly id = 'alipay_official' as const;
  private readonly gatewayUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly cfg: AlipayOfficialProviderConfig) {
    this.gatewayUrl = (cfg.apiBaseUrl || DEFAULT_ALIPAY_GATEWAY).trim();
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_ALIPAY_TIMEOUT_MS;
  }

  private assertConfigured(): void {
    if (!this.cfg.appId.trim()) {
      throw new PaymentValidationError('支付宝官方直连 AppID 未配置');
    }
    if (!this.cfg.privateKey.trim()) {
      throw new PaymentValidationError('支付宝官方直连应用私钥未配置');
    }
  }

  public async createCheckout(
    input: CreateCheckoutInput,
  ): Promise<CreateCheckoutResult> {
    this.assertConfigured();
    const totalAmount = microCnyToYuanFixed2(input.order.amountMicroCny);
    const subject = input.title.slice(0, 128);

    if (this.cfg.productMode === 'page_pay') {
      const bizContent = JSON.stringify({
        out_trade_no: input.order.id,
        product_code: 'FAST_INSTANT_TRADE_PAY',
        total_amount: totalAmount,
        subject,
      });
      const params: Record<string, string> = {
        app_id: this.cfg.appId.trim(),
        method: 'alipay.trade.page.pay',
        format: 'JSON',
        charset: 'utf-8',
        sign_type: 'RSA2',
        timestamp: formatAlipayTimestamp(),
        version: '1.0',
        notify_url: input.notifyUrl,
        return_url: input.returnUrl,
        biz_content: bizContent,
      };
      params.sign = signAlipayRsa2(params, this.cfg.privateKey);
      const url = new URL(this.gatewayUrl);
      for (const [k, v] of Object.entries(params)) {
        url.searchParams.set(k, v);
      }
      const checkoutUrl = sanitizePaymentHttpUrl(url.toString());
      if (!checkoutUrl) {
        throw new PaymentValidationError('支付宝网关地址无效');
      }
      return {
        checkoutUrl,
        providerMeta: { productMode: 'page_pay' },
      };
    }

    // Default: face_to_face (`alipay.trade.precreate`) returning QR code
    const bizContent = JSON.stringify({
      out_trade_no: input.order.id,
      total_amount: totalAmount,
      subject,
    });
    const params: Record<string, string> = {
      app_id: this.cfg.appId.trim(),
      method: 'alipay.trade.precreate',
      format: 'JSON',
      charset: 'utf-8',
      sign_type: 'RSA2',
      timestamp: formatAlipayTimestamp(),
      version: '1.0',
      notify_url: input.notifyUrl,
      biz_content: bizContent,
    };
    params.sign = signAlipayRsa2(params, this.cfg.privateKey);

    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      form.set(k, v);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await upstreamRequest(this.gatewayUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
        body: form.toString(),
        signal: controller.signal,
        allowPrivateNetwork: false,
        redirectMode: 'manual',
      });
      const text = await readResponseTextLimited(
        resp,
        MAX_ALIPAY_RESPONSE_BYTES,
      );
      if (!resp.ok) {
        throw new PaymentValidationError(
          `支付宝当面付下单失败 (HTTP ${resp.status}): ${text.slice(0, 160)}`,
        );
      }
      const parsed = JSON.parse(text) as {
        alipay_trade_precreate_response?: {
          code?: string;
          msg?: string;
          sub_msg?: string;
          qr_code?: string;
          out_trade_no?: string;
        };
      };
      const resBody = parsed.alipay_trade_precreate_response;
      if (!resBody || resBody.code !== '10000' || !resBody.qr_code) {
        throw new PaymentValidationError(
          `支付宝当面付返回异常: ${resBody?.sub_msg || resBody?.msg || text.slice(0, 160)}`,
        );
      }
      const qrCode = sanitizePaymentHttpUrl(resBody.qr_code);
      if (!qrCode) {
        throw new PaymentValidationError('支付宝返回的二维码链接不合法');
      }
      return {
        checkoutUrl: qrCode,
        qrCodeUrl: qrCode,
        providerMeta: { productMode: 'face_to_face' },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public verifyWebhook(
    input: WebhookVerificationInput,
  ): ParsedWebhookEvent {
    const params: Record<string, string> = {
      ...(input.queryParams ?? {}),
      ...parseFormBody(input.rawBody),
    };
    if (!verifyAlipayRsa2Notification(params, this.cfg.alipayPublicKey)) {
      throw new PaymentSignatureError('支付宝官方回调 RSA2 签名校验失败');
    }
    const appId = (params.app_id ?? '').trim();
    if (this.cfg.appId.trim() && appId !== this.cfg.appId.trim()) {
      throw new PaymentSignatureError('支付宝回调 app_id 不匹配');
    }
    const orderId = (params.out_trade_no ?? '').trim();
    if (!orderId) {
      throw new PaymentValidationError('支付宝回调缺少 out_trade_no');
    }
    const tradeStatus = (params.trade_status ?? '').trim().toUpperCase();
    const externalTxnId = (params.trade_no ?? '').trim() || `alipay_${orderId}`;
    const paidAmountMicroCny = params.total_amount
      ? decimalYuanToMicroCny(params.total_amount)
      : undefined;

    if (tradeStatus === 'TRADE_SUCCESS' || tradeStatus === 'TRADE_FINISHED') {
      return {
        kind: 'paid',
        provider: 'alipay_official',
        orderId,
        externalTxnId,
        paidAmountMicroCny,
        currency: 'CNY',
        rawPayload: params,
      };
    }
    return {
      kind: 'ignored',
      provider: 'alipay_official',
      eventType: tradeStatus || 'UNKNOWN',
    };
  }

  public async queryOrder(
    order: PaymentOrderRecord,
  ): Promise<ProviderOrderQueryResult> {
    this.assertConfigured();
    const params: Record<string, string> = {
      app_id: this.cfg.appId.trim(),
      method: 'alipay.trade.query',
      format: 'JSON',
      charset: 'utf-8',
      sign_type: 'RSA2',
      timestamp: formatAlipayTimestamp(),
      version: '1.0',
      biz_content: JSON.stringify({ out_trade_no: order.id }),
    };
    params.sign = signAlipayRsa2(params, this.cfg.privateKey);
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      form.set(k, v);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await upstreamRequest(this.gatewayUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
        body: form.toString(),
        signal: controller.signal,
        allowPrivateNetwork: false,
        redirectMode: 'manual',
      });
      const text = await readResponseTextLimited(
        resp,
        MAX_ALIPAY_RESPONSE_BYTES,
      );
      if (!resp.ok) {
        throw new PaymentValidationError(
          `支付宝查单失败 (HTTP ${resp.status})`,
        );
      }
      const parsed = JSON.parse(text) as {
        alipay_trade_query_response?: {
          code?: string;
          trade_status?: string;
          trade_no?: string;
          total_amount?: string;
        };
      };
      const resBody = parsed.alipay_trade_query_response;
      const st = (resBody?.trade_status ?? '').toUpperCase();
      if (st === 'TRADE_SUCCESS' || st === 'TRADE_FINISHED') {
        return {
          found: true,
          status: 'paid',
          externalTxnId: resBody?.trade_no,
          paidAmountMicroCny: resBody?.total_amount
            ? decimalYuanToMicroCny(resBody.total_amount)
            : undefined,
          currency: 'CNY',
          raw: (resBody ?? {}) as Record<string, unknown>,
        };
      }
      if (st === 'TRADE_CLOSED') {
        return {
          found: true,
          status: 'expired',
          externalTxnId: resBody?.trade_no,
          raw: (resBody ?? {}) as Record<string, unknown>,
        };
      }
      return {
        found: resBody?.code === '10000',
        status: 'pending',
        externalTxnId: resBody?.trade_no,
        raw: (resBody ?? {}) as Record<string, unknown>,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
