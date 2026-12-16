import { decryptSecret } from '../../db/crypto.js';
import type { PaymentsSettings } from '../../db/sqlite.js';
import { AlipayOfficialPaymentProvider } from './alipay-official.js';
import { EpayPaymentProvider } from './epay.js';
import { StripePaymentProvider } from './stripe.js';
import type { PaymentProvider, PaymentProviderId } from './types.js';
import { WechatOfficialPaymentProvider } from './wechat-official.js';

function safeDecrypt(ciphertext: string, masterSecret: string): string {
  if (!ciphertext.trim()) return '';
  return decryptSecret(ciphertext, masterSecret);
}

export function buildPaymentProviderFromSettings(
  providerId: PaymentProviderId,
  settings: PaymentsSettings,
  masterSecret: string,
): PaymentProvider {
  if (providerId === 'epay') {
    return new EpayPaymentProvider({
      apiBaseUrl: settings.epay.apiBaseUrl,
      pid: settings.epay.pid,
      key: safeDecrypt(settings.epay.keyEnc, masterSecret),
      publicKey: safeDecrypt(settings.epay.publicKeyEnc, masterSecret),
      signType: settings.epay.signType,
    });
  }
  if (providerId === 'alipay_official') {
    return new AlipayOfficialPaymentProvider({
      apiBaseUrl: settings.alipayOfficial.apiBaseUrl,
      appId: settings.alipayOfficial.appId,
      privateKey: safeDecrypt(
        settings.alipayOfficial.privateKeyEnc,
        masterSecret,
      ),
      alipayPublicKey: safeDecrypt(
        settings.alipayOfficial.alipayPublicKeyEnc,
        masterSecret,
      ),
      productMode: settings.alipayOfficial.productMode,
    });
  }
  if (providerId === 'wechat_official') {
    return new WechatOfficialPaymentProvider({
      apiBaseUrl: settings.wechatOfficial.apiBaseUrl,
      mchId: settings.wechatOfficial.mchId,
      appId: settings.wechatOfficial.appId,
      serialNo: settings.wechatOfficial.serialNo,
      privateKey: safeDecrypt(
        settings.wechatOfficial.privateKeyEnc,
        masterSecret,
      ),
      apiV3Key: safeDecrypt(settings.wechatOfficial.apiV3KeyEnc, masterSecret),
      platformPublicKey: safeDecrypt(
        settings.wechatOfficial.platformPublicKeyEnc,
        masterSecret,
      ),
      platformPublicKeyId: settings.wechatOfficial.platformPublicKeyId,
    });
  }
  return new StripePaymentProvider({
    apiBaseUrl: settings.stripe.apiBaseUrl,
    secretKey: safeDecrypt(settings.stripe.secretKeyEnc, masterSecret),
    webhookSecret: safeDecrypt(settings.stripe.webhookSecretEnc, masterSecret),
    paymentMethods: settings.stripe.paymentMethods,
  });
}
