import { useSingleMerchant } from '../../single-merchant';
import { Coins } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import {
  api,
  type AuthStatus,
  type MerchantOnboardingMode,
  type RegistrationMode,
  type SystemSettings,
} from '../../api';
import { ToggleSwitch } from '../UiPrimitives';

export function PlatformGovernanceSection(props: {
  settings: SystemSettings;
  auth: AuthStatus;
  onSettingsUpdated: (next: SystemSettings) => void;
  onUpdated: () => void;
  onAuthChanged: () => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const single = useSingleMerchant();
  const { settings } = props;

  const [platformCommissionPctStr, setPlatformCommissionPctStr] = useState(
    typeof settings.platformCommissionRate === 'number' &&
      Number.isFinite(settings.platformCommissionRate)
      ? String(Math.round(settings.platformCommissionRate * 10000) / 100)
      : '0',
  );
  const [creditsUnitName, setCreditsUnitName] = useState(
    settings.credits?.unitName || '积分',
  );
  const [creditsPerCnyStr, setCreditsPerCnyStr] = useState(
    String(settings.credits?.perCny ?? 100),
  );
  const [registrationMode, setRegistrationMode] = useState<RegistrationMode>(
    settings.registrationMode ?? 'closed',
  );
  const [merchantOnboarding, setMerchantOnboarding] =
    useState<MerchantOnboardingMode>(settings.merchantOnboarding ?? 'closed');
  const [ffMerchantSelfService, setFfMerchantSelfService] = useState(
    Boolean(settings.featureFlags?.merchantSelfService),
  );
  const [ffMultiHopResale, setFfMultiHopResale] = useState(
    Boolean(settings.featureFlags?.multiHopResale),
  );
  const [ffFraudArbitration3x, setFfFraudArbitration3x] = useState(
    Boolean(settings.featureFlags?.fraudArbitration3x),
  );
  const [ffPublicMarket, setFfPublicMarket] = useState(
    Boolean(settings.featureFlags?.publicMarket),
  );
  const [rechargeNotice, setRechargeNotice] = useState(
    settings.rechargeNotice ?? '',
  );
  const [verifEnabled, setVerifEnabled] = useState(
    Boolean(settings.verification?.enabled ?? true),
  );
  const [tokenAuditEnabled, setTokenAuditEnabled] = useState(
    Boolean(settings.verification?.tokenAuditEnabled ?? true),
  );
  const [verifDailyBudgetStr, setVerifDailyBudgetStr] = useState(
    String(settings.verification?.dailyBudgetCny ?? 10),
  );
  const [verifDefaultDepositStr, setVerifDefaultDepositStr] = useState(
    String(settings.verification?.defaultDepositCny ?? 50),
  );
  const [verifDelayDaysStr, setVerifDelayDaysStr] = useState(
    String(settings.verification?.defaultSettlementDelayDays ?? 7),
  );
  const [verifMaxCompStr, setVerifMaxCompStr] = useState(
    String(settings.verification?.maxSingleCompensationCny ?? 5),
  );
  const [savingPlatformBilling, setSavingPlatformBilling] = useState(false);
  const [platformBillingError, setPlatformBillingError] = useState('');

  // Independent password form
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [savingPwd, setSavingPwd] = useState(false);
  const [pwdError, setPwdError] = useState('');

  useEffect(() => {
    setPlatformCommissionPctStr(
      typeof settings.platformCommissionRate === 'number' &&
        Number.isFinite(settings.platformCommissionRate)
        ? String(Math.round(settings.platformCommissionRate * 10000) / 100)
        : '0',
    );
    setCreditsUnitName(settings.credits?.unitName || '积分');
    setCreditsPerCnyStr(String(settings.credits?.perCny ?? 100));
    setRegistrationMode(settings.registrationMode ?? 'closed');
    setMerchantOnboarding(settings.merchantOnboarding ?? 'closed');
    setFfMerchantSelfService(
      Boolean(settings.featureFlags?.merchantSelfService),
    );
    setFfMultiHopResale(Boolean(settings.featureFlags?.multiHopResale));
    setFfFraudArbitration3x(Boolean(settings.featureFlags?.fraudArbitration3x));
    setFfPublicMarket(Boolean(settings.featureFlags?.publicMarket));
    setRechargeNotice(settings.rechargeNotice ?? '');
    if (settings.verification) {
      setVerifEnabled(Boolean(settings.verification.enabled));
      setTokenAuditEnabled(Boolean(settings.verification.tokenAuditEnabled));
      setVerifDailyBudgetStr(String(settings.verification.dailyBudgetCny ?? 10));
      setVerifDefaultDepositStr(
        String(settings.verification.defaultDepositCny ?? 50),
      );
      setVerifDelayDaysStr(
        String(settings.verification.defaultSettlementDelayDays ?? 7),
      );
      setVerifMaxCompStr(
        String(settings.verification.maxSingleCompensationCny ?? 5),
      );
    }
  }, [settings]);

  const isSecondaryOperator = Boolean(
    props.auth.user && props.auth.user.username.toLowerCase() !== 'admin',
  );

  const handleSavePlatformBilling = async () => {
    setPlatformBillingError('');
    const pct = Number(platformCommissionPctStr.trim());
    if (
      platformCommissionPctStr.trim() === '' ||
      !Number.isFinite(pct) ||
      pct < 0 ||
      pct > 100
    ) {
      setPlatformBillingError('全站默认抽成比例需为 0–100 之间的百分比数字');
      return;
    }
    const unitName = creditsUnitName.trim();
    if (!unitName || unitName.length > 16) {
      setPlatformBillingError('积分单位名称需为 1–16 个字符');
      return;
    }
    const perCny = Number(creditsPerCnyStr.trim());
    if (!Number.isFinite(perCny) || perCny <= 0 || perCny > 1_000_000) {
      setPlatformBillingError(
        '每 ¥1 折算数量需为大于 0 且不超过 1,000,000 的数字',
      );
      return;
    }

    const dailyBudgetCny = Number(verifDailyBudgetStr.trim());
    const defaultDepositCny = Number(verifDefaultDepositStr.trim());
    const defaultSettlementDelayDays = Math.round(
      Number(verifDelayDaysStr.trim()),
    );
    const maxSingleCompensationCny = Number(verifMaxCompStr.trim());
    if (
      !Number.isFinite(dailyBudgetCny) ||
      dailyBudgetCny < 0 ||
      !Number.isFinite(defaultDepositCny) ||
      defaultDepositCny < 0 ||
      !Number.isFinite(defaultSettlementDelayDays) ||
      defaultSettlementDelayDays < 0 ||
      defaultSettlementDelayDays > 90 ||
      !Number.isFinite(maxSingleCompensationCny) ||
      maxSingleCompensationCny < 0
    ) {
      setPlatformBillingError(
        '验货预算、押金、结算天数与赔付上限需为合法非负数字',
      );
      return;
    }

    const platformCommissionRate = Math.round(pct * 100) / 10000;
    setSavingPlatformBilling(true);
    try {
      const res = await api.updateSettings({
        platformCommissionRate,
        registrationMode,
        merchantOnboarding,
        featureFlags: {
          merchantSelfService: ffMerchantSelfService,
          multiHopResale: ffMultiHopResale,
          fraudArbitration3x: ffFraudArbitration3x,
          publicMarket: ffPublicMarket,
        },
        rechargeNotice: rechargeNotice.trim().slice(0, 500),
        credits: {
          unitName,
          perCny: Math.round(perCny * 10000) / 10000,
        },
        verification: {
          ...(settings.verification ?? {
            maxDailyUserMerchantCompensationCny: 10,
            inflationDriftThresholdPct: 12,
            inflationCapMultiplier: 1.1,
            inflationFraudThresholdPct: 30,
            inflationFraudMinDeltaTokens: 100,
            inflationHourlyStrikeLimit: 5,
          }),
          enabled: verifEnabled,
          tokenAuditEnabled,
          dailyBudgetCny: Math.round(dailyBudgetCny * 100) / 100,
          defaultDepositCny: Math.round(defaultDepositCny * 100) / 100,
          defaultSettlementDelayDays,
          maxSingleCompensationCny:
            Math.round(maxSingleCompensationCny * 100) / 100,
        },
      });
      props.onSettingsUpdated(res.settings);
      props.onToast('平台规则与积分设置已保存', 'success');
      props.onUpdated();
      props.onAuthChanged();
    } catch (err) {
      setPlatformBillingError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingPlatformBilling(false);
    }
  };

  const handleSavePassword = async (e: FormEvent) => {
    e.preventDefault();
    setPwdError('');
    if (newPassword.length < 6 || newPassword.length > 128) {
      setPwdError('新密码长度需为 6–128 位');
      return;
    }
    if (isSecondaryOperator && !currentPassword) {
      setPwdError('请输入当前密码');
      return;
    }
    setSavingPwd(true);
    try {
      if (isSecondaryOperator) {
        await api.changePassword({
          currentPassword,
          newPassword,
        });
        props.onToast('账号密码已更新', 'success');
      } else {
        await api.setPassword({
          currentPassword: currentPassword || undefined,
          newPassword,
        });
        props.onToast('管理员密码已更新，旧登录态已失效', 'success');
      }
      setCurrentPassword('');
      setNewPassword('');
      props.onAuthChanged();
    } catch (err) {
      setPwdError(err instanceof Error ? err.message : '设置密码失败');
    } finally {
      setSavingPwd(false);
    }
  };

  return (
    <>
      <div className="section-divider">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 12,
          }}
        >
          <span
            className="form-label"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <Coins size={13} strokeWidth={1.8} />
            {single ? '积分与注册设置' : '平台抽成与积分换算'}
          </span>
        </div>

        <div className="form-grid">
          {!single && <>
          <div className="form-field">
            <label className="form-label" htmlFor="st-platform-commission">
              全站默认抽成比例（%，0–100）
            </label>
            <input
              id="st-platform-commission"
              className="input tabular"
              type="number"
              step="any"
              min={0}
              max={100}
              value={platformCommissionPctStr}
              onChange={(e) => setPlatformCommissionPctStr(e.target.value)}
              placeholder="0"
            />
          </div>
          </>}

          <div className="form-field">
            <label className="form-label" htmlFor="st-credits-per-cny">
              每 ¥1 折算数量
            </label>
            <input
              id="st-credits-per-cny"
              className="input tabular"
              type="number"
              step="any"
              min={0.01}
              max={1000000}
              value={creditsPerCnyStr}
              onChange={(e) => setCreditsPerCnyStr(e.target.value)}
              placeholder="100"
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="st-credits-unit">
              积分显示单位
            </label>
            <input
              id="st-credits-unit"
              className="input"
              value={creditsUnitName}
              onChange={(e) => setCreditsUnitName(e.target.value)}
              placeholder="积分"
              maxLength={16}
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="st-reg-mode">
              新用户注册准入
            </label>
            <select
              id="st-reg-mode"
              className="select"
              value={registrationMode}
              onChange={(e) =>
                setRegistrationMode(e.target.value as RegistrationMode)
              }
            >
              <option value="closed">关闭自助注册（仅管理员建号）</option>
              <option value="invite">凭邀请码注册</option>
              <option value="open">开放自助注册</option>
            </select>
          </div>

          {!single && <>
          <div className="form-field full">
            <label className="form-label" htmlFor="st-mch-onboarding">
              商家入驻准入
            </label>
            <select
              id="st-mch-onboarding"
              className="select"
              value={merchantOnboarding}
              onChange={(e) =>
                setMerchantOnboarding(e.target.value as MerchantOnboardingMode)
              }
            >
              <option value="closed">关闭自助入驻（熟人内测默认）</option>
              <option value="approval">需运营方审核</option>
              <option value="open">开放自助即刻开通</option>
            </select>
          </div>

          <div className="form-field full">
            <label className="form-label">双边市场实验特性开关（默认关闭）</label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="form-toggle-row">
                <span style={{ fontSize: 13 }}>开放商家自助入驻与商家工作台</span>
                <ToggleSwitch
                  checked={ffMerchantSelfService}
                  onChange={setFfMerchantSelfService}
                  ariaLabel="开放商家自助入驻与商家工作台"
                />
              </div>
              <div className="form-toggle-row">
                <span style={{ fontSize: 13 }}>开放 1–3 跳多级包装转卖市场</span>
                <ToggleSwitch
                  checked={ffMultiHopResale}
                  onChange={setFfMultiHopResale}
                  ariaLabel="开放多级包装转卖市场"
                />
              </div>
              <div className="form-toggle-row">
                <span style={{ fontSize: 13 }}>
                  开放客诉实锤作假「退一赔三」仲裁
                </span>
                <ToggleSwitch
                  checked={ffFraudArbitration3x}
                  onChange={setFfFraudArbitration3x}
                  ariaLabel="开放客诉实锤退一赔三仲裁"
                />
              </div>
              <div className="form-toggle-row">
                <span style={{ fontSize: 13 }}>
                  开放第三方公开算力市场与排行榜
                </span>
                <ToggleSwitch
                  checked={ffPublicMarket}
                  onChange={setFfPublicMarket}
                  ariaLabel="开放第三方公开算力市场与排行榜"
                />
              </div>
            </div>
          </div>
          </>}

          <div className="form-field full">
            <label className="form-label" htmlFor="st-recharge-notice">
              充值 / 领码说明（可选，展示在用户钱包卡片）
            </label>
            <input
              id="st-recharge-notice"
              className="input"
              value={rechargeNotice}
              onChange={(e) => setRechargeNotice(e.target.value)}
              placeholder="例如：内部成员可在飞书群联系 @管理员 领取积分兑换码"
              maxLength={300}
            />
          </div>

          {!single && <>
          <div className="form-field">
            <label className="form-label" htmlFor="st-verif-budget">
              每日抽检预算上限（元）
            </label>
            <input
              id="st-verif-budget"
              className="input tabular"
              type="number"
              min="0"
              step="1"
              value={verifDailyBudgetStr}
              onChange={(e) => setVerifDailyBudgetStr(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="st-verif-deposit">
              公开渠道默认押金（元）
            </label>
            <input
              id="st-verif-deposit"
              className="input tabular"
              type="number"
              min="0"
              step="1"
              value={verifDefaultDepositStr}
              onChange={(e) => setVerifDefaultDepositStr(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="st-verif-delay">
              商家收益 T+N 延迟结算（天）
            </label>
            <input
              id="st-verif-delay"
              className="input tabular"
              type="number"
              min="0"
              max="90"
              step="1"
              value={verifDelayDaysStr}
              onChange={(e) => setVerifDelayDaysStr(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="st-verif-comp">
              作假退一赔三单笔封顶（元）
            </label>
            <input
              id="st-verif-comp"
              className="input tabular"
              type="number"
              min="0"
              step="0.5"
              value={verifMaxCompStr}
              onChange={(e) => setVerifMaxCompStr(e.target.value)}
            />
          </div>
          </>}

          <div className="form-field full">
            <div className="flex-inline-wrap" style={{ gap: 20 }}>
              <label
                className="flex-inline-wrap"
                style={{ gap: 8, cursor: 'pointer' }}
              >
                <ToggleSwitch
                  checked={tokenAuditEnabled}
                  onChange={setTokenAuditEnabled}
                  ariaLabel="启用平台独立 BPE 防虚报"
                />
                <span style={{ fontSize: 13 }}>平台独立 BPE 防虚报</span>
              </label>
              {!single && (
              <label
                className="flex-inline-wrap"
                style={{ gap: 8, cursor: 'pointer' }}
              >
                <ToggleSwitch
                  checked={verifEnabled}
                  onChange={setVerifEnabled}
                  ariaLabel="启用神秘顾客自动抽检"
                />
                <span style={{ fontSize: 13 }}>神秘顾客自动抽检</span>
              </label>
              )}
            </div>
          </div>
        </div>

        {platformBillingError && (
          <div className="field-error" style={{ marginTop: 8 }}>
            {platformBillingError}
          </div>
        )}

        <div
          className="flex-inline-wrap"
          style={{ justifyContent: 'flex-end', marginTop: 12 }}
        >
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleSavePlatformBilling()}
            disabled={savingPlatformBilling}
          >
            {savingPlatformBilling && <span className="spinner" />}
            保存抽成与积分
          </button>
        </div>
      </div>

      {/* Independent password section */}
      <div className="section-divider">
        <div className="form-label" style={{ marginBottom: 10 }}>
          {isSecondaryOperator
            ? `当前账号密码（@${props.auth.user?.username}）`
            : '管理台访问密码'}
        </div>
        {!isSecondaryOperator && props.auth.passwordSource === 'env' ? (
          <div className="stat-meta" style={{ margin: 0 }}>
            当前由环境变量{' '}
            <code className="mono">FLASH_STUDIO_ADMIN_PASSWORD</code>{' '}
            锁定，需修改环境变量后重启服务。
          </div>
        ) : (
          <form onSubmit={handleSavePassword}>
            <div className="input-row stack-mobile">
              {(isSecondaryOperator || props.auth.passwordConfigured) && (
                <input
                  className="input"
                  type="password"
                  aria-label="当前密码"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="当前密码"
                  maxLength={128}
                />
              )}
              <input
                className="input"
                type="password"
                aria-label="新密码"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="新密码（至少 6 位）"
                maxLength={128}
              />
              <button
                type="submit"
                className="btn btn-secondary"
                style={{ height: 40, flexShrink: 0 }}
                disabled={savingPwd || !newPassword}
              >
                {savingPwd && <span className="spinner" />}
                {isSecondaryOperator || props.auth.passwordConfigured
                  ? '更新密码'
                  : '开启密码'}
              </button>
            </div>
            {pwdError && (
              <div className="field-error" style={{ marginTop: 6 }}>
                {pwdError}
              </div>
            )}
          </form>
        )}
      </div>
    </>
  );
}
