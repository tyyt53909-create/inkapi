import crypto from 'node:crypto';
import {
  readResponseTextLimited,
  upstreamRequest,
} from '../upstream-fetch.js';
import { normalizePemKey } from './alipay-official.js';
import {
  PaymentSignatureError,
  PaymentValidationError,
  type CreateCheckoutInput,
  type CreateCheckoutResult,
  type ParsedWebhookEvent,
  type PaymentOrderRecord,
  type PaymentProvider,
  type ProviderOrderQueryResult,
  type WebhookVerificationInput,
} from './types.js';

export interface WechatOfficialProviderConfig {
  apiBaseUrl: string;
  mchId: string;
  appId: string;
  serialNo: string;
  privateKey: string;
  apiV3Key: string;
  platformPublicKey: string;
  platformPublicKeyId?: string;
  toleranceSec?: number;
  timeoutMs?: number;
}

const DEFAULT_WECHAT_API_BASE = 'https://api.mch.weixin.qq.com';
const DEFAULT_WECHAT_TOLERANCE_SEC = 300;
const DEFAULT_WECHAT_TIMEOUT_MS = 12_000;
const MAX_WECHAT_RESPONSE_BYTES = 256 * 1024;

export function buildWechatV3AuthorizationHeader(params: {
  method: string;
  canonicalUrl: string;
  body: string;
  mchId: string;
  serialNo: string;
  privateKey: string;
  timestampSec?: number;
  nonceStr?: string;
}): string {
  const timestamp = String(params.timestampSec ?? Math.floor(Date.now() / 1000));
  const nonce = params.nonceStr ?? crypto.randomBytes(16).toString('hex');
  const message = `${params.method.toUpperCase()}\n${params.canonicalUrl}\n${timestamp}\n${nonce}\n${params.body}\n`;
  const pem = normalizePemKey(params.privateKey, 'private');
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(message, 'utf8');
  signer.end();
  const signature = signer.sign(pem, 'base64');
  return `WECHATPAY2-SHA256-RSA2048 mchid="${params.mchId}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestamp}",serial_no="${params.serialNo}"`;
}

export function verifyWechatV3CallbackSignature(params: {
  timestamp: string;
  nonce: string;
  rawBody: string;
  signature: string;
  platformPublicKey: string;
  nowMs?: number;
  toleranceSec?: number;
}): void {
  const ts = params.timestamp.trim();
  const nonce = params.nonce.trim();
  const sig = params.signature.trim();
  if (!ts || !/^\d+$/.test(ts) || !nonce || !sig) {
    throw new PaymentSignatureError('缺少微信支付 V3 回调签名请求头');
  }
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const tolerance = params.toleranceSec ?? DEFAULT_WECHAT_TOLERANCE_SEC;
  if (Math.abs(nowSec - Number(ts)) > tolerance) {
    throw new PaymentSignatureError(
      `微信支付回调时间戳超出防重放窗口（±${tolerance}s）`,
    );
  }
  const pem = normalizePemKey(params.platformPublicKey, 'public');
  if (!pem) {
    throw new PaymentSignatureError('微信支付平台公钥未配置');
  }
  const message = `${ts}\n${nonce}\n${params.rawBody}\n`;
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(message, 'utf8');
  verifier.end();
  const ok = verifier.verify(pem, sig, 'base64');
  if (!ok) {
    throw new PaymentSignatureError('微信支付 V3 回调签名校验失败');
  }
}

export function decryptWechatV3Resource(params: {
  ciphertext: string;
  nonce: string;
  associatedData: string;
  apiV3Key: string;
}): Record<string, unknown> {
  const keyBuf = Buffer.from(params.apiV3Key.trim(), 'utf8');
  if (keyBuf.length !== 32) {
    throw new PaymentValidationError('微信支付 APIv3 密钥长度必须为 32 字节');
  }
  const raw = Buffer.from(params.ciphertext, 'base64');
  if (raw.length < 17) {
    throw new PaymentSignatureError('微信支付回调密文格式无效');
  }
  const authTag = raw.subarray(raw.length - 16);
  const encrypted = raw.subarray(0, raw.length - 16);
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    keyBuf,
    Buffer.from(params.nonce, 'utf8'),
  );
  if (params.associatedData) {
    decipher.setAAD(Buffer.from(params.associatedData, 'utf8'));
  }
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]).toString('utf8');
  return JSON.parse(plaintext) as Record<string, unknown>;
}

export function encryptWechatV3ResourceForTest(params: {
  plaintextObj: Record<string, unknown>;
  nonce: string;
  associatedData: string;
  apiV3Key: string;
}): string {
  const keyBuf = Buffer.from(params.apiV3Key.trim(), 'utf8');
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    keyBuf,
    Buffer.from(params.nonce, 'utf8'),
  );
  if (params.associatedData) {
    cipher.setAAD(Buffer.from(params.associatedData, 'utf8'));
  }
  const enc = Buffer.concat([
    cipher.update(JSON.stringify(params.plaintextObj), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([enc, tag]).toString('base64');
}

function getHeaderCI(
  headers: Record<string, string | undefined>,
  name: string,
): string {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === 'string') {
      return v;
    }
  }
  return '';
}

export class WechatOfficialPaymentProvider implements PaymentProvider {
  public readonly id = 'wechat_official' as const;
  private readonly baseUrl: string;
  private readonly toleranceSec: number;
  private readonly timeoutMs: number;

  constructor(private readonly cfg: WechatOfficialProviderConfig) {
    this.baseUrl = (cfg.apiBaseUrl || DEFAULT_WECHAT_API_BASE)
      .trim()
      .replace(/\/+$/, '');
    this.toleranceSec = cfg.toleranceSec ?? DEFAULT_WECHAT_TOLERANCE_SEC;
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_WECHAT_TIMEOUT_MS;
  }

  private assertConfigured(): void {
    if (!this.cfg.mchId.trim() || !this.cfg.appId.trim()) {
      throw new PaymentValidationError('微信支付官方直连 mchId 或 appId 未配置');
    }
    if (!this.cfg.serialNo.trim() || !this.cfg.privateKey.trim()) {
      throw new PaymentValidationError('微信支付商户证书序列号或私钥未配置');
    }
  }

  public async createCheckout(
    input: CreateCheckoutInput,
  ): Promise<CreateCheckoutResult> {
    this.assertConfigured();
    const totalFen = Math.max(1, Math.round(input.order.amountMicroCny / 10_000));
    const canonicalPath = '/v3/pay/transactions/native';
    const payload = JSON.stringify({
      appid: this.cfg.appId.trim(),
      mchid: this.cfg.mchId.trim(),
      description: input.title.slice(0, 127),
      out_trade_no: input.order.id,
      notify_url: input.notifyUrl,
      amount: {
        total: totalFen,
        currency: 'CNY',
      },
    });
    const authHeader = buildWechatV3AuthorizationHeader({
      method: 'POST',
      canonicalUrl: canonicalPath,
      body: payload,
      mchId: this.cfg.mchId.trim(),
      serialNo: this.cfg.serialNo.trim(),
      privateKey: this.cfg.privateKey,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await upstreamRequest(`${this.baseUrl}${canonicalPath}`, {
        method: 'POST',
        headers: {
          authorization: authHeader,
          accept: 'application/json',
          'content-type': 'application/json; charset=utf-8',
        },
        body: payload,
        signal: controller.signal,
        allowPrivateNetwork: false,
        redirectMode: 'manual',
      });
      const text = await readResponseTextLimited(
        resp,
        MAX_WECHAT_RESPONSE_BYTES,
      );
      if (!resp.ok) {
        throw new PaymentValidationError(
          `微信支付 Native 下单失败 (HTTP ${resp.status}): ${text.slice(0, 160)}`,
        );
      }
      const data = JSON.parse(text) as { code_url?: string };
      const codeUrl = (data.code_url ?? '').trim();
      if (!codeUrl.startsWith('weixin://')) {
        throw new PaymentValidationError('微信支付返回的 code_url 无效');
      }
      return {
        qrCodeUrl: codeUrl,
        providerMeta: { nativeCodeUrl: codeUrl },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public verifyWebhook(
    input: WebhookVerificationInput,
  ): ParsedWebhookEvent {
    verifyWechatV3CallbackSignature({
      timestamp: getHeaderCI(input.headers, 'wechatpay-timestamp'),
      nonce: getHeaderCI(input.headers, 'wechatpay-nonce'),
      rawBody: input.rawBody,
      signature: getHeaderCI(input.headers, 'wechatpay-signature'),
      platformPublicKey: this.cfg.platformPublicKey,
      nowMs: input.nowMs,
      toleranceSec: this.toleranceSec,
    });

    let envelope: {
      event_type?: string;
      resource?: {
        ciphertext?: string;
        nonce?: string;
        associated_data?: string;
      };
    };
    try {
      envelope = JSON.parse(input.rawBody) as typeof envelope;
    } catch {
      throw new PaymentValidationError('微信支付回调体不是合法 JSON');
    }

    const res = envelope.resource;
    if (!res?.ciphertext || !res?.nonce) {
      throw new PaymentValidationError('微信支付回调缺少加密资源字段');
    }

    const decrypted = decryptWechatV3Resource({
      ciphertext: res.ciphertext,
      nonce: res.nonce,
      associatedData: res.associated_data ?? '',
      apiV3Key: this.cfg.apiV3Key,
    });

    const mchid = String(decrypted.mchid ?? '').trim();
    if (this.cfg.mchId.trim() && mchid !== this.cfg.mchId.trim()) {
      throw new PaymentSignatureError('微信支付回调商户号 mchid 不匹配');
    }
    const orderId = String(decrypted.out_trade_no ?? '').trim();
    if (!orderId) {
      throw new PaymentValidationError('微信支付回调缺少 out_trade_no');
    }
    const externalTxnId =
      String(decrypted.transaction_id ?? '').trim() || `wechat_${orderId}`;
    const tradeState = String(decrypted.trade_state ?? '')
      .trim()
      .toUpperCase();
    const amountObj = decrypted.amount as
      | { total?: number; currency?: string }
      | undefined;
    const totalFen =
      typeof amountObj?.total === 'number' && Number.isInteger(amountObj.total)
        ? amountObj.total
        : undefined;
    const paidAmountMicroCny =
      totalFen !== undefined ? totalFen * 10_000 : undefined;

    if (tradeState === 'SUCCESS') {
      return {
        kind: 'paid',
        provider: 'wechat_official',
        orderId,
        externalTxnId,
        paidAmountMicroCny,
        currency: amountObj?.currency,
        rawPayload: decrypted,
      };
    }
    return {
      kind: 'ignored',
      provider: 'wechat_official',
      eventType: tradeState || envelope.event_type || 'UNKNOWN',
    };
  }

  public async queryOrder(
    order: PaymentOrderRecord,
  ): Promise<ProviderOrderQueryResult> {
    this.assertConfigured();
    const canonicalPath = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(order.id)}?mchid=${encodeURIComponent(this.cfg.mchId.trim())}`;
    const authHeader = buildWechatV3AuthorizationHeader({
      method: 'GET',
      canonicalUrl: canonicalPath,
      body: '',
      mchId: this.cfg.mchId.trim(),
      serialNo: this.cfg.serialNo.trim(),
      privateKey: this.cfg.privateKey,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await upstreamRequest(`${this.baseUrl}${canonicalPath}`, {
        method: 'GET',
        headers: {
          authorization: authHeader,
          accept: 'application/json',
        },
        signal: controller.signal,
        allowPrivateNetwork: false,
        redirectMode: 'manual',
      });
      const text = await readResponseTextLimited(
        resp,
        MAX_WECHAT_RESPONSE_BYTES,
      );
      if (!resp.ok) {
        throw new PaymentValidationError(
          `微信支付查单失败 (HTTP ${resp.status})`,
        );
      }
      const data = JSON.parse(text) as {
        trade_state?: string;
        transaction_id?: string;
        amount?: { total?: number; currency?: string };
      };
      const st = (data.trade_state ?? '').toUpperCase();
      if (st === 'SUCCESS') {
        return {
          found: true,
          status: 'paid',
          externalTxnId: data.transaction_id,
          paidAmountMicroCny:
            typeof data.amount?.total === 'number'
              ? data.amount.total * 10_000
              : undefined,
          currency: data.amount?.currency,
          raw: data as Record<string, unknown>,
        };
      }
      if (st === 'CLOSED' || st === 'REVOKED') {
        return {
          found: true,
          status: 'expired',
          externalTxnId: data.transaction_id,
          raw: data as Record<string, unknown>,
        };
      }
      return {
        found: Boolean(st),
        status: 'pending',
        externalTxnId: data.transaction_id,
        raw: data as Record<string, unknown>,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
