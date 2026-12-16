import crypto from 'node:crypto';
import type { EpaySignType } from '../../db/sqlite.js';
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

export interface EpayProviderConfig {
  apiBaseUrl: string;
  pid: string;
  key: string;
  publicKey?: string;
  signType: EpaySignType;
  timeoutMs?: number;
}

const DEFAULT_EPAY_TIMEOUT_MS = 10_000;
const MAX_EPAY_RESPONSE_BYTES = 128 * 1024;

/**
 * Canonical EPay parameter string:
 * Exclude `sign`, `sign_type`, and empty values; sort ASCII ascending; join as `k=v&...`.
 */
export function buildEpayCanonicalString(
  params: Record<string, string | number | undefined | null>,
): string {
  const keys = Object.keys(params)
    .filter((k) => {
      if (k === 'sign' || k === 'sign_type') return false;
      const val = params[k];
      return val !== undefined && val !== null && String(val).trim() !== '';
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return keys.map((k) => `${k}=${String(params[k])}`).join('&');
}

export function signEpayParams(
  params: Record<string, string | number | undefined | null>,
  key: string,
  signType: EpaySignType = 'MD5',
): string {
  const canonical = buildEpayCanonicalString(params);
  if (signType === 'RSA') {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(canonical, 'utf8');
    signer.end();
    return signer.sign(key, 'base64');
  }
  return crypto
    .createHash('md5')
    .update(`${canonical}${key}`, 'utf8')
    .digest('hex');
}

export function verifyEpaySignature(
  params: Record<string, string | number | undefined | null>,
  signature: string,
  keyOrPublicKey: string,
  signType: EpaySignType = 'MD5',
): boolean {
  const provided = signature.trim();
  if (!provided || !keyOrPublicKey.trim()) return false;
  const canonical = buildEpayCanonicalString(params);

  if (signType === 'RSA') {
    try {
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(canonical, 'utf8');
      verifier.end();
      return verifier.verify(keyOrPublicKey, provided, 'base64');
    } catch {
      return false;
    }
  }

  const expectedHex = crypto
    .createHash('md5')
    .update(`${canonical}${keyOrPublicKey}`, 'utf8')
    .digest('hex')
    .toLowerCase();
  const providedHex = provided.toLowerCase();
  const a = Buffer.from(expectedHex, 'utf8');
  const b = Buffer.from(providedHex, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseEpayWebhookParams(
  input: WebhookVerificationInput,
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (input.queryParams) {
    for (const [k, v] of Object.entries(input.queryParams)) {
      if (v !== undefined && v !== null) merged[k] = String(v);
    }
  }
  const raw = (input.rawBody ?? '').trim();
  if (raw) {
    const contentType = (input.headers['content-type'] ?? '').toLowerCase();
    if (contentType.includes('application/json') || raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(
            parsed as Record<string, unknown>,
          )) {
            if (v !== undefined && v !== null) merged[k] = String(v);
          }
        }
      } catch {
        throw new PaymentSignatureError('易支付回调 JSON 格式无效');
      }
    } else {
      const qs = new URLSearchParams(raw);
      for (const [k, v] of qs.entries()) {
        merged[k] = v;
      }
    }
  }
  return merged;
}

export class EpayPaymentProvider implements PaymentProvider {
  public readonly id = 'epay' as const;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly cfg: EpayProviderConfig) {
    this.baseUrl = cfg.apiBaseUrl.trim().replace(/\/+$/, '');
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_EPAY_TIMEOUT_MS;
  }

  private assertConfigured(): void {
    if (!this.baseUrl || !this.cfg.pid.trim() || !this.cfg.key.trim()) {
      throw new PaymentValidationError(
        '易支付渠道配置不完整（需配置网关地址、商户 PID 与密钥）',
      );
    }
    if (!sanitizePaymentHttpUrl(this.baseUrl)) {
      throw new PaymentValidationError(
        '易支付网关地址必须为合法的 http:// 或 https:// 协议',
      );
    }
  }

  public async createCheckout(
    input: CreateCheckoutInput,
  ): Promise<CreateCheckoutResult> {
    this.assertConfigured();
    const epayType = input.order.channelMethod === 'wechat' ? 'wxpay' : 'alipay';
    const moneyStr = microCnyToYuanFixed2(input.order.amountMicroCny);
    const params: Record<string, string> = {
      pid: this.cfg.pid.trim(),
      type: epayType,
      out_trade_no: input.order.id,
      notify_url: input.notifyUrl,
      return_url: input.returnUrl,
      name: input.title.slice(0, 64),
      money: moneyStr,
      clientip: input.clientIp || '127.0.0.1',
    };
    const sign = signEpayParams(params, this.cfg.key, this.cfg.signType);
    const form = new URLSearchParams({
      ...params,
      sign,
      sign_type: this.cfg.signType,
    });

    const fallbackCheckoutUrl = `${this.baseUrl}/submit.php?${form.toString()}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const resp = await upstreamRequest(`${this.baseUrl}/mapi.php`, {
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
        MAX_EPAY_RESPONSE_BYTES,
      ).catch(() => '');
      if (resp.ok && text.trim().startsWith('{')) {
        const payload = JSON.parse(text) as Record<string, unknown>;
        const code = Number(payload.code ?? 0);
        if (code === 1) {
          const payurl = sanitizePaymentHttpUrl(payload.payurl);
          const qrcode = sanitizePaymentHttpUrl(payload.qrcode);
          const tradeNo =
            typeof payload.trade_no === 'string' && payload.trade_no.trim()
              ? payload.trade_no.trim()
              : undefined;
          return {
            checkoutUrl: payurl ?? fallbackCheckoutUrl,
            qrCodeUrl: qrcode,
            providerSessionId: tradeNo,
            providerMeta: {
              epayType,
              moneyStr,
              mapiAccepted: true,
              tradeNo,
            },
          };
        }
      }
    } catch {
      // Fallback to signed submit.php redirect URL when mapi.php is unavailable
    } finally {
      clearTimeout(timer);
    }

    return {
      checkoutUrl: fallbackCheckoutUrl,
      providerMeta: {
        epayType,
        moneyStr,
        mapiAccepted: false,
      },
    };
  }

  public verifyWebhook(input: WebhookVerificationInput): ParsedWebhookEvent {
    const params = parseEpayWebhookParams(input);
    const sign = params.sign ?? '';
    if (!sign.trim()) {
      throw new PaymentSignatureError('易支付回调缺少签名参数 sign');
    }

    const expectedPid = this.cfg.pid.trim();
    const receivedPid = (params.pid ?? '').trim();
    if (!expectedPid || !receivedPid || receivedPid !== expectedPid) {
      throw new PaymentSignatureError(
        !expectedPid
          ? '易支付商户 PID 未配置，拒绝回调验签'
          : !receivedPid
            ? '易支付回调缺少商户 PID 参数'
            : '易支付回调商户 PID 不匹配',
      );
    }

    let verifyKey: string;
    if (this.cfg.signType === 'RSA') {
      const pubKey = (this.cfg.publicKey ?? '').trim();
      if (!pubKey) {
        throw new PaymentSignatureError(
          '易支付 RSA 模式未配置独立平台公钥，拒绝回退使用商户私钥验签',
        );
      }
      if (/PRIVATE KEY/i.test(pubKey)) {
        throw new PaymentSignatureError(
          '易支付 RSA 验签必须使用独立平台公钥，禁止配置私钥',
        );
      }
      verifyKey = pubKey;
    } else {
      verifyKey = this.cfg.key.trim();
      if (!verifyKey) {
        throw new PaymentSignatureError('易支付 MD5 商户密钥未配置');
      }
    }
    const ok = verifyEpaySignature(params, sign, verifyKey, this.cfg.signType);
    if (!ok) {
      throw new PaymentSignatureError('易支付回调签名校验失败');
    }

    const tradeStatus = (params.trade_status ?? '').trim().toUpperCase();
    if (tradeStatus !== 'TRADE_SUCCESS') {
      return {
        kind: 'ignored',
        provider: 'epay',
        eventType: tradeStatus || 'unknown',
      };
    }

    const orderId = (params.out_trade_no ?? '').trim();
    const externalTxnId = (params.trade_no ?? '').trim();
    const moneyRaw = (params.money ?? '').trim();
    if (!orderId || !externalTxnId || !moneyRaw) {
      throw new PaymentValidationError(
        '易支付回调缺少必要字段（out_trade_no / trade_no / money）',
      );
    }

    const paidAmountMicroCny = decimalYuanToMicroCny(moneyRaw);
    return {
      kind: 'paid',
      provider: 'epay',
      orderId,
      externalTxnId,
      paidAmountMicroCny,
      currency: 'CNY',
      originalAmountMinor: Math.round(paidAmountMicroCny / 10_000),
      rawPayload: params,
    };
  }

  public async queryOrder(
    order: PaymentOrderRecord,
  ): Promise<ProviderOrderQueryResult> {
    this.assertConfigured();
    const qs = new URLSearchParams({
      act: 'order',
      pid: this.cfg.pid.trim(),
      key: this.cfg.key.trim(),
      out_trade_no: order.id,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const resp = await upstreamRequest(
        `${this.baseUrl}/api.php?${qs.toString()}`,
        {
          method: 'GET',
          signal: controller.signal,
          allowPrivateNetwork: false,
          redirectMode: 'manual',
        },
      );
      const text = await readResponseTextLimited(resp, MAX_EPAY_RESPONSE_BYTES);
      if (!resp.ok) {
        throw new PaymentValidationError(
          `易支付查单返回 HTTP ${resp.status}`,
        );
      }
      const payload = JSON.parse(text) as Record<string, unknown>;
      const code = Number(payload.code ?? 0);
      if (code !== 1) {
        return { found: false, status: 'pending', raw: payload };
      }
      const statusNum = Number(payload.status ?? 0);
      const paid = statusNum === 1;
      const tradeNo =
        typeof payload.trade_no === 'string' && payload.trade_no.trim()
          ? payload.trade_no.trim()
          : undefined;
      const moneyRaw =
        payload.money !== undefined && payload.money !== null
          ? String(payload.money).trim()
          : '';
      const paidAmountMicroCny =
        paid && moneyRaw ? decimalYuanToMicroCny(moneyRaw) : undefined;

      return {
        found: true,
        status: paid ? 'paid' : 'pending',
        externalTxnId: tradeNo,
        paidAmountMicroCny,
        currency: 'CNY',
        originalAmountMinor:
          paidAmountMicroCny !== undefined
            ? Math.round(paidAmountMicroCny / 10_000)
            : undefined,
        raw: payload,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
