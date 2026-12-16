import { useSingleMerchant } from '../../single-merchant';
import { Save, Store, Wallet } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { formatApiError } from '../../api/http';
import {
  paymentsApi,
  type AdminPaymentsConfigView,
  type AlipayOfficialProductMode,
  type StripePaymentMethodType,
  type WithdrawalMode,
  type WithdrawalPayoutMethod,
} from '../../api/payments-api';

const STRIPE_METHODS: Array<{ id: StripePaymentMethodType; label: string }> = [
  { id: 'card', label: '国际信用卡 / Apple Pay' },
  { id: 'alipay', label: '支付宝 (Alipay)' },
  { id: 'wechat_pay', label: '微信支付 (WeChat Pay)' },
];

const PAYOUT_METHODS: Array<{ id: WithdrawalPayoutMethod; label: string }> = [
  { id: 'alipay', label: '支付宝' },
  { id: 'wechat', label: '微信' },
  { id: 'bank', label: '银行卡' },
  { id: 'usdt', label: 'USDT' },
  { id: 'stripe', label: 'Stripe' },
];

export interface OperatorChannelsPolicySectionProps {
  onSaved?: () => void;
}

export function OperatorChannelsPolicySection(
  props: OperatorChannelsPolicySectionProps,
) {
  const single = useSingleMerchant();
  const [cfg, setCfg] = useState<AdminPaymentsConfigView | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Stripe enhanced fields
  const [stripeMethods, setStripeMethods] = useState<StripePaymentMethodType[]>(
    ['card'],
  );
  const [stripeFeePct, setStripeFeePct] = useState('3.4');

  // Alipay Official
  const [aliEnabled, setAliEnabled] = useState(false);
  const [aliAppId, setAliAppId] = useState('');
  const [aliMode, setAliMode] =
    useState<AlipayOfficialProductMode>('face_to_face');
  const [aliPrivKey, setAliPrivKey] = useState('');
  const [aliPubKey, setAliPubKey] = useState('');
  const [aliFeePct, setAliFeePct] = useState('0.6');

  // WeChat Pay V3 Official
  const [wxEnabled, setWxEnabled] = useState(false);
  const [wxMchId, setWxMchId] = useState('');
  const [wxAppId, setWxAppId] = useState('');
  const [wxSerialNo, setWxSerialNo] = useState('');
  const [wxPrivKey, setWxPrivKey] = useState('');
  const [wxV3Key, setWxV3Key] = useState('');
  const [wxPlatPubKey, setWxPlatPubKey] = useState('');
  const [wxFeePct, setWxFeePct] = useState('0.6');

  // External Shop
  const [shopEnabled, setShopEnabled] = useState(false);
  const [shopName, setShopName] = useState('');
  const [shopUrl, setShopUrl] = useState('');
  const [shopGuide, setShopGuide] = useState('');

  // Withdrawal Policy
  const [wdMode, setWdMode] = useState<WithdrawalMode>('disabled');
  const [wdMinCny, setWdMinCny] = useState('100');
  const [wdFeePct, setWdFeePct] = useState('1.0');
  const [wdFixedFee, setWdFixedFee] = useState('0');
  const [wdCnDays, setWdCnDays] = useState('7');
  const [wdCardDays, setWdCardDays] = useState('21');
  const [wdMethods, setWdMethods] = useState<WithdrawalPayoutMethod[]>([
    'alipay',
    'bank',
  ]);
  const [wdRequireKyc, setWdRequireKyc] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    paymentsApi
      .adminGetConfig()
      .then((res) => {
        if (!active) return;
        const c = res.config;
        setCfg(c);
        setStripeMethods(c.stripe.paymentMethods ?? ['card']);
        setStripeFeePct(String(c.stripe.feeRatePct ?? 3.4));

        if (c.alipayOfficial) {
          setAliEnabled(c.alipayOfficial.enabled);
          setAliAppId(c.alipayOfficial.appId);
          setAliMode(c.alipayOfficial.productMode);
          setAliFeePct(String(c.alipayOfficial.feeRatePct ?? 0.6));
        }
        if (c.wechatOfficial) {
          setWxEnabled(c.wechatOfficial.enabled);
          setWxMchId(c.wechatOfficial.mchId);
          setWxAppId(c.wechatOfficial.appId);
          setWxSerialNo(c.wechatOfficial.serialNo);
          setWxFeePct(String(c.wechatOfficial.feeRatePct ?? 0.6));
        }
        if (c.externalShop) {
          setShopEnabled(c.externalShop.enabled);
          setShopName(c.externalShop.shopName);
          setShopUrl(c.externalShop.shopUrl);
          setShopGuide(c.externalShop.guideText);
        }
        if (c.withdrawal) {
          setWdMode(c.withdrawal.mode);
          setWdMinCny(String(c.withdrawal.minAmountCny));
          setWdFeePct(String(c.withdrawal.feeRatePct));
          setWdFixedFee(String(c.withdrawal.fixedFeeCny));
          setWdCnDays(String(c.withdrawal.cnSettlementDays));
          setWdCardDays(String(c.withdrawal.cardSettlementDays));
          setWdMethods(c.withdrawal.allowedMethods);
          setWdRequireKyc(c.withdrawal.requireKycNote);
        }
      })
      .catch((err) => {
        if (active) setError(formatApiError(err, '加载通道配置失败'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const toggleStripeMethod = (m: StripePaymentMethodType) => {
    setStripeMethods((prev) => {
      if (prev.includes(m)) {
        return prev.length > 1 ? prev.filter((x) => x !== m) : prev;
      }
      return [...prev, m];
    });
  };

  const toggleWdMethod = (m: WithdrawalPayoutMethod) => {
    setWdMethods((prev) => {
      if (prev.includes(m)) {
        return prev.length > 1 ? prev.filter((x) => x !== m) : prev;
      }
      return [...prev, m];
    });
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const payload: Record<string, unknown> = {
        stripe: {
          paymentMethods: stripeMethods,
          feeRatePct: Number(stripeFeePct) || 3.4,
        },
        alipayOfficial: {
          enabled: aliEnabled,
          appId: aliAppId.trim(),
          productMode: aliMode,
          feeRatePct: Number(aliFeePct) || 0.6,
          ...(aliPrivKey.trim() ? { privateKey: aliPrivKey.trim() } : {}),
          ...(aliPubKey.trim() ? { alipayPublicKey: aliPubKey.trim() } : {}),
        },
        wechatOfficial: {
          enabled: wxEnabled,
          mchId: wxMchId.trim(),
          appId: wxAppId.trim(),
          serialNo: wxSerialNo.trim(),
          feeRatePct: Number(wxFeePct) || 0.6,
          ...(wxPrivKey.trim() ? { privateKey: wxPrivKey.trim() } : {}),
          ...(wxV3Key.trim() ? { apiV3Key: wxV3Key.trim() } : {}),
          ...(wxPlatPubKey.trim()
            ? { platformPublicKey: wxPlatPubKey.trim() }
            : {}),
        },
        externalShop: {
          enabled: shopEnabled,
          shopName: shopName.trim(),
          shopUrl: shopUrl.trim(),
          guideText: shopGuide.trim(),
        },
        withdrawal: single ? undefined : {
          mode: wdMode,
          minAmountCny: Number(wdMinCny) || 100,
          feeRatePct: Number(wdFeePct) || 1.0,
          fixedFeeCny: Number(wdFixedFee) || 0,
          cnSettlementDays: Number(wdCnDays) || 7,
          cardSettlementDays: Number(wdCardDays) || 21,
          allowedMethods: wdMethods,
          requireKycNote: wdRequireKyc,
        },
      };
      const res = await paymentsApi.adminUpdateConfig(payload);
      setCfg(res.config);
      setAliPrivKey('');
      setAliPubKey('');
      setWxPrivKey('');
      setWxV3Key('');
      setWxPlatPubKey('');
      setNotice('收款通道配置已保存');
      props.onSaved?.();
    } catch (err) {
      setError(formatApiError(err, '保存配置失败'));
    } finally {
      setSaving(false);
    }
  };

  if (loading && !cfg) {
    return (
      <div className="card" style={{ padding: 20, color: 'var(--muted)' }}>
        加载通道配置中…
      </div>
    );
  }

  return (
    <form
      onSubmit={(e) => void handleSave(e)}
      style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
    >
      {error && <div className="inline-error-bar">{error}</div>}
      {notice && (
        <div
          className="card"
          style={{ padding: '10px 14px', fontSize: 13, color: 'var(--ok)' }}
        >
          {notice}
        </div>
      )}

      {/* 1. Withdrawal Policy Card */}
      {!single && (
      <div className="card" style={{ padding: 18 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
          <Wallet size={16} />
          <h3 style={{ margin: 0, fontSize: 15 }}>商家提现策略与防套利护栏</h3>
        </div>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
            gap: 12,
          }}
        >
          <label className="field">
            <span>提现模式开关</span>
            <select
              className="input"
              value={wdMode}
              onChange={(e) => setWdMode(e.target.value as WithdrawalMode)}
            >
              <option value="disabled">关闭（默认 · 仅站内积分消费）</option>
              <option value="manual_review">人工审核 + 手动打款（推荐）</option>
              <option value="api_payout">自动打款插件位（高阶）</option>
            </select>
          </label>
          <label className="field">
            <span>最低提现门槛（元）</span>
            <input
              type="number"
              min="1"
              step="1"
              className="input"
              value={wdMinCny}
              onChange={(e) => setWdMinCny(e.target.value)}
            />
          </label>
          <label className="field">
            <span>提现手续费率（%）</span>
            <input
              type="number"
              min="0"
              max="30"
              step="0.1"
              className="input"
              value={wdFeePct}
              onChange={(e) => setWdFeePct(e.target.value)}
            />
          </label>
          <label className="field">
            <span>固定提现费（元/笔）</span>
            <input
              type="number"
              min="0"
              max="100"
              step="0.5"
              className="input"
              value={wdFixedFee}
              onChange={(e) => setWdFixedFee(e.target.value)}
            />
          </label>
          <label className="field">
            <span>国内扫码结算冻结（天）</span>
            <input
              type="number"
              min="0"
              max="90"
              className="input"
              value={wdCnDays}
              onChange={(e) => setWdCnDays(e.target.value)}
            />
          </label>
          <label className="field">
            <span>外卡防拒付冻结（天）</span>
            <input
              type="number"
              min="0"
              max="180"
              className="input"
              value={wdCardDays}
              onChange={(e) => setWdCardDays(e.target.value)}
            />
          </label>
        </div>
        <div style={{ marginTop: 12, display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>允许收款方式：</span>
          {PAYOUT_METHODS.map((m) => (
            <label key={m.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={wdMethods.includes(m.id)}
                onChange={() => toggleWdMethod(m.id)}
              />
              {m.label}
            </label>
          ))}
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12.5, marginLeft: 12 }}>
            <input
              type="checkbox"
              checked={wdRequireKyc}
              onChange={(e) => setWdRequireKyc(e.target.checked)}
            />
            强制要求填写实名核验备注
          </label>
        </div>
      </div>

      )}

      {/* 2. Stripe Alipay/WeChat + External Shop Card */}
      <div className="card" style={{ padding: 18 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
          <Store size={16} />
          <h3 style={{ margin: 0, fontSize: 15 }}>Stripe 支付方式 & 外部小店发卡引导</h3>
        </div>
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>Stripe 已启子通道：</span>
          {STRIPE_METHODS.map((m) => (
            <label key={m.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={stripeMethods.includes(m.id)}
                onChange={() => toggleStripeMethod(m.id)}
              />
              {m.label}
            </label>
          ))}
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
            <span>通道费率(%)</span>
            <input
              type="number"
              step="0.1"
              className="input"
              style={{ width: 72 }}
              value={stripeFeePct}
              onChange={(e) => setStripeFeePct(e.target.value)}
            />
          </label>
        </div>

        <div
          style={{
            borderTop: '1px solid var(--border-soft)',
            paddingTop: 12,
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: 12,
          }}
        >
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={shopEnabled}
              onChange={(e) => setShopEnabled(e.target.checked)}
            />
            启用「外部小店购卡」跳转按钮（闲鱼 / 淘宝 / 发卡网）
          </label>
          <label className="field">
            <span>小店名称</span>
            <input
              className="input"
              placeholder="如：官方发卡小店"
              value={shopName}
              onChange={(e) => setShopName(e.target.value)}
            />
          </label>
          <label className="field">
            <span>购卡链接（https://...）</span>
            <input
              className="input"
              placeholder="https://..."
              value={shopUrl}
              onChange={(e) => setShopUrl(e.target.value)}
            />
          </label>
          <label className="field">
            <span>引导文案</span>
            <input
              className="input"
              placeholder="拍下后复制卡密回来兑换即可秒到账"
              value={shopGuide}
              onChange={(e) => setShopGuide(e.target.value)}
            />
          </label>
        </div>
      </div>

      {/* 3. Alipay & WeChat Official Direct */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
          gap: 16,
        }}
      >
        <div className="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: 14 }}>支付宝官方直连（RSA2）</strong>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={aliEnabled}
                onChange={(e) => setAliEnabled(e.target.checked)}
              />
              启用
            </label>
          </div>
          <label className="field">
            <span>AppID</span>
            <input className="input" value={aliAppId} onChange={(e) => setAliAppId(e.target.value)} placeholder="202100..." />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 100px', gap: 8 }}>
            <label className="field">
              <span>产品模式</span>
              <select
                className="input"
                value={aliMode}
                onChange={(e) => setAliMode(e.target.value as AlipayOfficialProductMode)}
              >
                <option value="face_to_face">当面付扫码</option>
                <option value="page_pay">电脑网站支付</option>
              </select>
            </label>
            <label className="field">
              <span>费率(%)</span>
              <input type="number" step="0.1" className="input" value={aliFeePct} onChange={(e) => setAliFeePct(e.target.value)} />
            </label>
          </div>
          <label className="field">
            <span>应用私钥 {cfg?.alipayOfficial?.hasPrivateKey ? '（已加密保存，留空不改）' : ''}</span>
            <textarea className="input" rows={2} value={aliPrivKey} onChange={(e) => setAliPrivKey(e.target.value)} placeholder="粘贴 PKCS8 私钥" />
          </label>
          <label className="field">
            <span>支付宝公钥 {cfg?.alipayOfficial?.hasAlipayPublicKey ? '（已加密保存，留空不改）' : ''}</span>
            <textarea className="input" rows={2} value={aliPubKey} onChange={(e) => setAliPubKey(e.target.value)} placeholder="粘贴支付宝公钥" />
          </label>
        </div>

        <div className="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: 14 }}>微信支付 V3 官方直连（Native 扫码）</strong>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={wxEnabled}
                onChange={(e) => setWxEnabled(e.target.checked)}
              />
              启用
            </label>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <label className="field">
              <span>商户号 MchID</span>
              <input className="input" value={wxMchId} onChange={(e) => setWxMchId(e.target.value)} />
            </label>
            <label className="field">
              <span>AppID</span>
              <input className="input" value={wxAppId} onChange={(e) => setWxAppId(e.target.value)} />
            </label>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px', gap: 8 }}>
            <label className="field">
              <span>商户证书序列号</span>
              <input className="input" value={wxSerialNo} onChange={(e) => setWxSerialNo(e.target.value)} />
            </label>
            <label className="field">
              <span>费率(%)</span>
              <input type="number" step="0.1" className="input" value={wxFeePct} onChange={(e) => setWxFeePct(e.target.value)} />
            </label>
          </div>
          <label className="field">
            <span>APIv3 密钥（32位）{cfg?.wechatOfficial?.hasApiV3Key ? '（已保存）' : ''}</span>
            <input type="password" className="input" value={wxV3Key} onChange={(e) => setWxV3Key(e.target.value)} placeholder="留空不修改" />
          </label>
          <label className="field">
            <span>商户私钥 / 平台公钥 {cfg?.wechatOfficial?.hasPrivateKey ? '（已保存）' : ''}</span>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <textarea className="input" rows={2} value={wxPrivKey} onChange={(e) => setWxPrivKey(e.target.value)} placeholder="商户私钥 PEM" />
              <textarea className="input" rows={2} value={wxPlatPubKey} onChange={(e) => setWxPlatPubKey(e.target.value)} placeholder="微信支付公钥 PEM" />
            </div>
          </label>
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button type="submit" className="btn btn-primary" disabled={saving}>
          <Save size={14} /> {saving ? '保存中…' : '保存通道配置'}
        </button>
      </div>
    </form>
  );
}
