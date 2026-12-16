import {
  Edit3,
  Package,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Wallet,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api';
import {
  deleteOperatorSubscriptionPlan,
  deleteOperatorTopupPack,
  fetchOperatorSubscriptionPlans,
  upsertOperatorSubscriptionPlan,
  upsertOperatorTopupPack,
  type PaygTopupTierView,
  type PlanBillingUnit,
  type PlanFallbackPolicy,
  type SubscriptionPlanView,
  type TopupProviderId,
} from '../../api/subscriptions-api';
import { Modal, SegmentedControl, ToggleSwitch } from '../UiPrimitives';

const PROVIDER_OPTIONS: Array<{ id: TopupProviderId; label: string }> = [
  { id: 'epay', label: '易支付' },
  { id: 'stripe', label: 'Stripe' },
  { id: 'alipay_official', label: '支付宝官方' },
  { id: 'wechat_official', label: '微信官方' },
];

interface PlanFormState {
  isNew: boolean;
  code: string;
  name: string;
  badge: string;
  priceCny: string;
  durationDays: string;
  billingUnit: PlanBillingUnit;
  window5hEnabled: boolean;
  window5hValue: string;
  dailyLimitEnabled: boolean;
  dailyLimitValue: string;
  monthlyLimitEnabled: boolean;
  monthlyLimitValue: string;
  maxConcurrency: string;
  rpmLimit: string;
  defaultFallbackPolicy: PlanFallbackPolicy;
  preferChannelGroup: string;
  fallbackChannelGroup: string;
  allowedModelsText: string;
  valueLeverage: string;
  targetUsers: string;
  sortOrder: string;
  enabled: boolean;
}

interface PackFormState {
  isNew: boolean;
  id: string;
  name: string;
  badge: string;
  amountCny: string;
  bonusPct: string;
  limitPerUser: string;
  firstOnlineOnly: boolean;
  eligibleForReferral: boolean;
  supportedProviders: TopupProviderId[];
  displayUnit: PlanBillingUnit;
  highlightNote: string;
  sortOrder: string;
  enabled: boolean;
}

function planToForm(
  plan: SubscriptionPlanView | null,
  creditsPerCny: number,
): PlanFormState {
  if (!plan) {
    return {
      isNew: true,
      code: '',
      name: '',
      badge: '',
      priceCny: '99',
      durationDays: '30',
      billingUnit: 'credits',
      window5hEnabled: true,
      window5hValue: String(Math.round(5 * creditsPerCny)),
      dailyLimitEnabled: true,
      dailyLimitValue: String(Math.round(10 * creditsPerCny)),
      monthlyLimitEnabled: true,
      monthlyLimitValue: String(Math.round(150 * creditsPerCny)),
      maxConcurrency: '5',
      rpmLimit: '60',
      defaultFallbackPolicy: 'fallback_to_wallet',
      preferChannelGroup: 'economy_pool',
      fallbackChannelGroup: 'official_pool',
      allowedModelsText: '',
      valueLeverage: '',
      targetUsers: '',
      sortOrder: '40',
      enabled: true,
    };
  }
  const unit: PlanBillingUnit = plan.billingUnit === 'cny' ? 'cny' : 'credits';
  const toDisplayVal = (microCny: number, credits: number) =>
    unit === 'cny'
      ? String(Math.round((microCny / 1_000_000) * 100) / 100)
      : String(Math.round(credits * 100) / 100);
  return {
    isNew: false,
    code: plan.code,
    name: plan.name,
    badge: plan.badge ?? '',
    priceCny: String(plan.priceCny),
    durationDays: String(plan.durationDays),
    billingUnit: unit,
    window5hEnabled: plan.window5hEnabled !== false,
    window5hValue: toDisplayVal(plan.window5hMicroCny, plan.window5hCredits),
    dailyLimitEnabled: plan.dailyLimitEnabled !== false,
    dailyLimitValue: toDisplayVal(plan.dailyLimitMicroCny, plan.dailyLimitCredits),
    monthlyLimitEnabled: plan.monthlyLimitEnabled !== false,
    monthlyLimitValue: toDisplayVal(
      plan.monthlyLimitMicroCny,
      plan.monthlyLimitCredits,
    ),
    maxConcurrency: String(plan.maxConcurrency ?? 3),
    rpmLimit: String(plan.rpmLimit ?? 30),
    defaultFallbackPolicy: plan.defaultFallbackPolicy ?? 'fallback_to_wallet',
    preferChannelGroup: plan.preferChannelGroup || 'economy_pool',
    fallbackChannelGroup: plan.fallbackChannelGroup || 'official_pool',
    allowedModelsText: (plan.allowedModels ?? []).join(', '),
    valueLeverage: plan.valueLeverage ?? '',
    targetUsers: plan.targetUsers ?? '',
    sortOrder: String(plan.sortOrder ?? 50),
    enabled: plan.enabled,
  };
}

function packToForm(pack: PaygTopupTierView | null): PackFormState {
  if (!pack) {
    return {
      isNew: true,
      id: '',
      name: '',
      badge: '',
      amountCny: '200',
      bonusPct: '0',
      limitPerUser: '',
      firstOnlineOnly: false,
      eligibleForReferral: true,
      supportedProviders: ['epay', 'stripe', 'alipay_official', 'wechat_official'],
      displayUnit: 'credits',
      highlightNote: '',
      sortOrder: '60',
      enabled: true,
    };
  }
  return {
    isNew: false,
    id: pack.id,
    name: pack.name,
    badge: pack.badge ?? '',
    amountCny: String(pack.amountCny),
    bonusPct: String(Math.round((pack.bonusRate ?? 0) * 10000) / 100),
    limitPerUser: pack.limitPerUser ? String(pack.limitPerUser) : '',
    firstOnlineOnly: Boolean(pack.firstOnlineOnly),
    eligibleForReferral: pack.eligibleForReferral !== false,
    supportedProviders:
      pack.supportedProviders && pack.supportedProviders.length > 0
        ? [...pack.supportedProviders]
        : ['epay', 'stripe', 'alipay_official', 'wechat_official'],
    displayUnit: pack.displayUnit === 'cny' ? 'cny' : 'credits',
    highlightNote: pack.highlightNote ?? '',
    sortOrder: String(pack.sortOrder ?? 50),
    enabled: pack.enabled !== false,
  };
}

function fmtNum(val: number): string {
  return val.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function PlansAndPacksSettingsSection(props: {
  onToast?: (text: string, tone?: 'success' | 'error' | 'info') => void;
  onUpdated?: () => void;
}) {
  const [tab, setTab] = useState<'plans' | 'packs'>('plans');
  const [plans, setPlans] = useState<SubscriptionPlanView[]>([]);
  const [packs, setPacks] = useState<PaygTopupTierView[]>([]);
  const [unitName, setUnitName] = useState('积分');
  const [creditsPerCny, setCreditsPerCny] = useState(100);
  const [unitNameDraft, setUnitNameDraft] = useState('积分');
  const [perCnyDraft, setPerCnyDraft] = useState('100');
  const [savingUnit, setSavingUnit] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [planModal, setPlanModal] = useState<PlanFormState | null>(null);
  const [savingPlan, setSavingPlan] = useState(false);
  const [planError, setPlanError] = useState('');

  const [packModal, setPackModal] = useState<PackFormState | null>(null);
  const [savingPack, setSavingPack] = useState(false);
  const [packError, setPackError] = useState('');

  const notify = useCallback(
    (msg: string, tone: 'success' | 'error' | 'info' = 'success') => {
      if (props.onToast) {
        props.onToast(msg, tone);
      } else if (tone === 'error') {
        setError(msg);
      } else {
        setNotice(msg);
      }
    },
    [props],
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchOperatorSubscriptionPlans();
      setPlans(res.plans ?? []);
      setPacks(res.topupTiers ?? []);
      if (res.credits) {
        const nextUnit = res.credits.unitName || '积分';
        const nextRate =
          res.credits.rechargeCreditsPerCny ?? res.credits.perCny ?? 100;
        setUnitName(nextUnit);
        setCreditsPerCny(nextRate);
        setUnitNameDraft(nextUnit);
        setPerCnyDraft(String(nextRate));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载套餐与充值包失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleSaveCreditsUnit = async () => {
    const cleanUnit = unitNameDraft.trim();
    const rate = Number(perCnyDraft.trim());
    if (!cleanUnit || cleanUnit.length > 16) {
      notify('显示单位需为 1–16 个字符', 'error');
      return;
    }
    if (!Number.isFinite(rate) || rate <= 0 || rate > 1_000_000) {
      notify('每 ¥1 折算数量需为大于 0 的合法数字', 'error');
      return;
    }
    setSavingUnit(true);
    try {
      await api.updateSettings({
        credits: {
          unitName: cleanUnit,
          perCny: Math.round(rate * 10000) / 10000,
        },
      });
      notify(`已更新计价单位为「${cleanUnit}」（¥1 = ${rate} ${cleanUnit}）`);
      await loadData();
      props.onUpdated?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : '更新单位失败', 'error');
    } finally {
      setSavingUnit(false);
    }
  };

  const handleTogglePlanEnabled = async (plan: SubscriptionPlanView, next: boolean) => {
    try {
      await upsertOperatorSubscriptionPlan(plan.code, {
        name: plan.name,
        priceMicroCny: plan.priceMicroCny,
        durationDays: plan.durationDays,
        window5hEnabled: plan.window5hEnabled !== false,
        dailyLimitEnabled: plan.dailyLimitEnabled !== false,
        monthlyLimitEnabled: plan.monthlyLimitEnabled !== false,
        window5hMicroCny: plan.window5hMicroCny,
        dailyLimitMicroCny: plan.dailyLimitMicroCny,
        monthlyLimitMicroCny: plan.monthlyLimitMicroCny,
        preferChannelGroup: plan.preferChannelGroup,
        fallbackChannelGroup: plan.fallbackChannelGroup,
        allowedModels: plan.allowedModels,
        enabled: next,
        sortOrder: plan.sortOrder,
        badge: plan.badge,
        valueLeverage: plan.valueLeverage,
        maxConcurrency: plan.maxConcurrency,
        rpmLimit: plan.rpmLimit,
        targetUsers: plan.targetUsers,
        billingUnit: plan.billingUnit ?? 'credits',
      });
      notify(next ? `已上架「${plan.name}」` : `已停售「${plan.name}」`);
      await loadData();
    } catch (err) {
      notify(err instanceof Error ? err.message : '切换状态失败', 'error');
    }
  };

  const handleDeletePlan = async (plan: SubscriptionPlanView) => {
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`确定删除月卡套餐「${plan.name}」吗？（若有在用订阅用户将禁止删除，可先停售）`)
    ) {
      return;
    }
    try {
      await deleteOperatorSubscriptionPlan(plan.code);
      notify(`已删除套餐「${plan.name}」`);
      await loadData();
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除套餐失败', 'error');
    }
  };

  const handleSavePlan = async (e: FormEvent) => {
    e.preventDefault();
    if (!planModal) return;
    setPlanError('');
    const code = planModal.code.trim();
    const name = planModal.name.trim();
    const priceCny = Number(planModal.priceCny.trim());
    const durationDays = Math.round(Number(planModal.durationDays.trim()));
    const maxConcurrency = Math.round(Number(planModal.maxConcurrency.trim()));
    const rpmLimit = Math.round(Number(planModal.rpmLimit.trim()));
    const sortOrder = Math.round(Number(planModal.sortOrder.trim() || '50'));

    if (!code || !/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(code)) {
      setPlanError('套餐标识需为 2–64 位字母、数字、下划线或连字符');
      return;
    }
    if (!name) {
      setPlanError('请输入套餐名称');
      return;
    }
    if (!Number.isFinite(priceCny) || priceCny < 0) {
      setPlanError('价格需为非负数字');
      return;
    }
    if (!Number.isFinite(durationDays) || durationDays < 1 || durationDays > 365) {
      setPlanError('有效天数需在 1–365 之间');
      return;
    }

    const parseQuotaMicro = (
      enabled: boolean,
      rawVal: string,
      label: string,
    ): { ok: true; microCny: number; credits: number } | { ok: false; err: string } => {
      if (!enabled) return { ok: true, microCny: 0, credits: 0 };
      const num = Number(rawVal.trim());
      if (!Number.isFinite(num) || num <= 0) {
        return { ok: false, err: `已开启「${label}」，请输入大于 0 的数值` };
      }
      if (planModal.billingUnit === 'cny') {
        const micro = Math.round(num * 1_000_000);
        return { ok: true, microCny: micro, credits: Math.round(num * creditsPerCny * 100) / 100 };
      }
      // Value entered in credits -> convert to microCny using 1 credit = 10,000 micro-units
      // (and preserve exact credits field for credits-native plans)
      const micro = Math.round((num / Math.max(1, creditsPerCny)) * 1_000_000);
      return { ok: true, microCny: micro, credits: num };
    };

    const w5h = parseQuotaMicro(
      planModal.window5hEnabled,
      planModal.window5hValue,
      '5 小时滑动窗额度',
    );
    if (!w5h.ok) {
      setPlanError(w5h.err);
      return;
    }
    const daily = parseQuotaMicro(
      planModal.dailyLimitEnabled,
      planModal.dailyLimitValue,
      '单日上限额度',
    );
    if (!daily.ok) {
      setPlanError(daily.err);
      return;
    }
    const monthly = parseQuotaMicro(
      planModal.monthlyLimitEnabled,
      planModal.monthlyLimitValue,
      '周期总额度上限',
    );
    if (!monthly.ok) {
      setPlanError(monthly.err);
      return;
    }

    const allowedModels = planModal.allowedModelsText
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

    setSavingPlan(true);
    try {
      await upsertOperatorSubscriptionPlan(code, {
        name,
        badge: planModal.badge.trim(),
        priceMicroCny: Math.round(priceCny * 1_000_000),
        durationDays,
        window5hEnabled: planModal.window5hEnabled,
        dailyLimitEnabled: planModal.dailyLimitEnabled,
        monthlyLimitEnabled: planModal.monthlyLimitEnabled,
        window5hMicroCny: w5h.microCny,
        dailyLimitMicroCny: daily.microCny,
        monthlyLimitMicroCny: monthly.microCny,
        window5hCredits: w5h.credits,
        dailyLimitCredits: daily.credits,
        monthlyLimitCredits: monthly.credits,
        maxConcurrency: Number.isFinite(maxConcurrency) && maxConcurrency >= 1 ? maxConcurrency : 3,
        rpmLimit: Number.isFinite(rpmLimit) && rpmLimit >= 1 ? rpmLimit : 30,
        defaultFallbackPolicy: planModal.defaultFallbackPolicy,
        preferChannelGroup: planModal.preferChannelGroup.trim() || 'economy_pool',
        fallbackChannelGroup: planModal.fallbackChannelGroup.trim() || 'official_pool',
        allowedModels,
        valueLeverage: planModal.valueLeverage.trim(),
        targetUsers: planModal.targetUsers.trim(),
        billingUnit: planModal.billingUnit,
        sortOrder: Number.isFinite(sortOrder) ? sortOrder : 50,
        enabled: planModal.enabled,
      });
      notify(`已保存月卡套餐「${name}」`);
      setPlanModal(null);
      await loadData();
      props.onUpdated?.();
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : '保存套餐失败');
    } finally {
      setSavingPlan(false);
    }
  };

  const handleTogglePackEnabled = async (pack: PaygTopupTierView, next: boolean) => {
    try {
      await upsertOperatorTopupPack(pack.id, {
        name: pack.name,
        badge: pack.badge,
        amountMicroCny: pack.amountMicroCny,
        bonusRate: pack.bonusRate,
        limitPerUser: pack.limitPerUser,
        firstOnlineOnly: Boolean(pack.firstOnlineOnly),
        supportedProviders: pack.supportedProviders,
        eligibleForReferral: pack.eligibleForReferral,
        highlightNote: pack.highlightNote,
        displayUnit: pack.displayUnit ?? 'credits',
        enabled: next,
        sortOrder: pack.sortOrder ?? 50,
      });
      notify(next ? `已上架充值包「${pack.name}」` : `已下架充值包「${pack.name}」`);
      await loadData();
    } catch (err) {
      notify(err instanceof Error ? err.message : '切换充值包状态失败', 'error');
    }
  };

  const handleDeletePack = async (pack: PaygTopupTierView) => {
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`确定删除充值包「${pack.name}」吗？`)
    ) {
      return;
    }
    try {
      await deleteOperatorTopupPack(pack.id);
      notify(`已删除充值包「${pack.name}」`);
      await loadData();
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除充值包失败', 'error');
    }
  };

  const handleSavePack = async (e: FormEvent) => {
    e.preventDefault();
    if (!packModal) return;
    setPackError('');
    const id = packModal.id.trim();
    const name = packModal.name.trim();
    const amountCny = Number(packModal.amountCny.trim());
    const bonusPct = Number(packModal.bonusPct.trim() || '0');
    const limitRaw = packModal.limitPerUser.trim();
    const limitPerUser = limitRaw ? Math.round(Number(limitRaw)) : null;
    const sortOrder = Math.round(Number(packModal.sortOrder.trim() || '50'));

    if (!id || !/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(id)) {
      setPackError('充值包 ID 需为 2–64 位字母、数字、下划线或连字符');
      return;
    }
    if (!name) {
      setPackError('请输入充值包名称');
      return;
    }
    if (!Number.isFinite(amountCny) || amountCny <= 0) {
      setPackError('充值金额必须大于 0');
      return;
    }
    if (!Number.isFinite(bonusPct) || bonusPct < 0 || bonusPct > 500) {
      setPackError('赠送比例需在 0%–500% 之间');
      return;
    }
    if (limitPerUser !== null && (!Number.isFinite(limitPerUser) || limitPerUser < 1)) {
      setPackError('每人限购次数需为正整数或留空');
      return;
    }
    if (packModal.supportedProviders.length === 0) {
      setPackError('请至少选择一个支持的支付渠道');
      return;
    }

    setSavingPack(true);
    try {
      await upsertOperatorTopupPack(id, {
        name,
        badge: packModal.badge.trim() || null,
        amountMicroCny: Math.round(amountCny * 1_000_000),
        bonusRate: Math.round(bonusPct * 100) / 10000,
        limitPerUser,
        firstOnlineOnly: packModal.firstOnlineOnly,
        supportedProviders: packModal.supportedProviders,
        eligibleForReferral: packModal.eligibleForReferral,
        highlightNote: packModal.highlightNote.trim(),
        displayUnit: packModal.displayUnit,
        enabled: packModal.enabled,
        sortOrder: Number.isFinite(sortOrder) ? sortOrder : 50,
      });
      notify(`已保存充值包「${name}」`);
      setPackModal(null);
      await loadData();
      props.onUpdated?.();
    } catch (err) {
      setPackError(err instanceof Error ? err.message : '保存充值包失败');
    } finally {
      setSavingPack(false);
    }
  };

  const togglePackProvider = (prov: TopupProviderId) => {
    setPackModal((prev) => {
      if (!prev) return prev;
      const exists = prev.supportedProviders.includes(prov);
      const next = exists
        ? prev.supportedProviders.filter((p) => p !== prov)
        : [...prev.supportedProviders, prov];
      return { ...prev, supportedProviders: next };
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h3
            style={{
              margin: 0,
              fontSize: 15.5,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <Package size={16} color="var(--accent)" />
            套餐计划与按量充值包配置
          </h3>
          <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--muted)' }}>
            自定义月卡名称、价格、展示单位与 5h / 单日 / 月度限额开关，以及永久按量充值包的档位与赠送比例；保存后立即同步至用户账单页与公开定价页。
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void loadData()}
          disabled={loading}
        >
          <RefreshCw size={13} />
          刷新
        </button>
      </div>

      {/* Quick Global Unit & Rate Bar */}
      <div
        className="card"
        style={{
          padding: '12px 14px',
          background: 'var(--surface-subtle)',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'flex-end',
          gap: 12,
        }}
      >
        <div className="form-field" style={{ margin: 0, minWidth: 140 }}>
          <label className="form-label" style={{ fontSize: 12 }}>
            全站积分单位名称
          </label>
          <input
            className="input"
            value={unitNameDraft}
            onChange={(e) => setUnitNameDraft(e.target.value)}
            maxLength={16}
            placeholder="积分 / 额度 / 点数"
          />
        </div>
        <div className="form-field" style={{ margin: 0, minWidth: 150 }}>
          <label className="form-label" style={{ fontSize: 12 }}>
            每 ¥1 折算数量
          </label>
          <input
            className="input tabular"
            type="number"
            min={0.01}
            step="any"
            value={perCnyDraft}
            onChange={(e) => setPerCnyDraft(e.target.value)}
          />
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={savingUnit}
          onClick={() => void handleSaveCreditsUnit()}
        >
          {savingUnit ? '保存中…' : '保存单位与汇率'}
        </button>
        <span style={{ fontSize: 12, color: 'var(--muted)', flex: 1, minWidth: 180 }}>
          也可在单个套餐/充值包中切换展示单位为「{unitName}」或直接显示「人民币 ¥」。
        </span>
      </div>

      {error && (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--danger-tint)',
            border: '1px solid var(--danger-border)',
            color: 'var(--danger-text)',
            fontSize: 13,
          }}
        >
          {error}
        </div>
      )}
      {notice && (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--success-tint)',
            border: '1px solid var(--success-border)',
            color: 'var(--success)',
            fontSize: 13,
          }}
        >
          {notice}
        </div>
      )}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <SegmentedControl<'plans' | 'packs'>
          value={tab}
          onChange={setTab}
          options={[
            { value: 'plans', label: `周期月卡套餐 (${plans.length})` },
            { value: 'packs', label: `按量充值包 (${packs.length})` },
          ]}
          ariaLabel="套餐与充值包切换"
        />
        {tab === 'plans' ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setPlanError('');
              setPlanModal(planToForm(null, creditsPerCny));
            }}
          >
            <Plus size={14} />
            新增月卡套餐
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setPackError('');
              setPackModal(packToForm(null));
            }}
          >
            <Plus size={14} />
            新增充值包
          </button>
        )}
      </div>

      {loading ? (
        <div className="skeleton" style={{ height: 140 }} />
      ) : tab === 'plans' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {plans.length === 0 ? (
            <div className="empty-state">暂无月卡套餐，点击右上角新增</div>
          ) : (
            plans.map((plan) => {
              const isCny = plan.billingUnit === 'cny';
              const fmtQuota = (enabled: boolean | undefined, micro: number, credits: number) => {
                if (enabled === false) return '已关闭（不限）';
                return isCny
                  ? `¥${fmtNum(micro / 1_000_000)}`
                  : `${fmtNum(credits)} ${unitName}`;
              };
              return (
                <div
                  key={plan.code}
                  className="card"
                  style={{
                    padding: '14px 16px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                    opacity: plan.enabled ? 1 : 0.72,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Sparkles size={15} color="var(--accent)" />
                      <strong style={{ fontSize: 14.5 }}>{plan.name}</strong>
                      <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {plan.code}
                      </span>
                      {plan.badge && (
                        <span className="pill" style={{ fontSize: 11 }}>
                          {plan.badge}
                        </span>
                      )}
                      <span
                        className={`pill ${isCny ? 'pill-neutral' : ''}`}
                        style={{ fontSize: 11 }}
                      >
                        单位：{isCny ? '人民币 ¥' : unitName}
                      </span>
                      <span className="tabular" style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--accent)' }}>
                        ¥{plan.priceCny} / {plan.durationDays} 天
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <ToggleSwitch
                        checked={plan.enabled}
                        onChange={(next) => void handleTogglePlanEnabled(plan, next)}
                        ariaLabel={`上架 ${plan.name}`}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setPlanError('');
                          setPlanModal(planToForm(plan, creditsPerCny));
                        }}
                      >
                        <Edit3 size={13} />
                        编辑
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => void handleDeletePlan(plan)}
                        title="删除套餐"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '6px 16px',
                      fontSize: 12.5,
                      color: 'var(--fg-2)',
                    }}
                  >
                    <span>
                      5h 滑动窗：<strong>{fmtQuota(plan.window5hEnabled, plan.window5hMicroCny, plan.window5hCredits)}</strong>
                    </span>
                    <span>
                      单日上限：<strong>{fmtQuota(plan.dailyLimitEnabled, plan.dailyLimitMicroCny, plan.dailyLimitCredits)}</strong>
                    </span>
                    <span>
                      周期总上限：<strong>{fmtQuota(plan.monthlyLimitEnabled, plan.monthlyLimitMicroCny, plan.monthlyLimitCredits)}</strong>
                    </span>
                    <span>
                      并发 / RPM：<strong>{plan.maxConcurrency} / {plan.rpmLimit}</strong>
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {packs.length === 0 ? (
            <div className="empty-state">暂无充值包，点击右上角新增</div>
          ) : (
            packs.map((pack) => {
              const isCny = pack.displayUnit === 'cny';
              const totalLabel = isCny
                ? `¥${fmtNum(pack.totalMicroCny / 1_000_000)}`
                : `${fmtNum(pack.totalCredits)} ${unitName}`;
              return (
                <div
                  key={pack.id}
                  className="card"
                  style={{
                    padding: '14px 16px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    opacity: pack.enabled !== false ? 1 : 0.72,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Wallet size={15} color="var(--accent)" />
                      <strong style={{ fontSize: 14.5 }}>{pack.name}</strong>
                      <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {pack.id}
                      </span>
                      {pack.badge && (
                        <span className="pill" style={{ fontSize: 11 }}>
                          {pack.badge}
                        </span>
                      )}
                      <span className="tabular" style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--accent)' }}>
                        ¥{pack.amountCny} → 实得 {totalLabel}
                        {pack.bonusRate > 0 ? `（含赠 ${Math.round(pack.bonusRate * 1000) / 10}%）` : ''}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <ToggleSwitch
                        checked={pack.enabled !== false}
                        onChange={(next) => void handleTogglePackEnabled(pack, next)}
                        ariaLabel={`上架 ${pack.name}`}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setPackError('');
                          setPackModal(packToForm(pack));
                        }}
                      >
                        <Edit3 size={13} />
                        编辑
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => void handleDeletePack(pack)}
                        title="删除充值包"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '4px 14px',
                      fontSize: 12,
                      color: 'var(--muted)',
                    }}
                  >
                    <span>限购：{pack.limitPerUser ? `每人 ${pack.limitPerUser} 次` : '不限'}</span>
                    {pack.firstOnlineOnly && <span>仅限首次在线充值</span>}
                    <span>渠道：{pack.supportedProviders.join(', ')}</span>
                    <span>展示单位：{isCny ? '人民币 ¥' : unitName}</span>
                  </div>
                  {pack.highlightNote && (
                    <div style={{ fontSize: 12, color: 'var(--fg-2)' }}>
                      {pack.highlightNote}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Edit / Create Plan Modal */}
      {planModal && (
        <Modal
          open
          title={planModal.isNew ? '新增周期月卡套餐' : `编辑套餐 · ${planModal.name}`}
          onClose={() => setPlanModal(null)}
          size="lg"
        >
          <form onSubmit={handleSavePlan} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
              <label className="form-field">
                <span>套餐标识（code）</span>
                <input
                  className="input mono"
                  required
                  disabled={!planModal.isNew}
                  value={planModal.code}
                  onChange={(e) => setPlanModal({ ...planModal, code: e.target.value })}
                  placeholder="plan_coding_ultra"
                />
              </label>
              <label className="form-field">
                <span>套餐名称</span>
                <input
                  className="input"
                  required
                  maxLength={80}
                  value={planModal.name}
                  onChange={(e) => setPlanModal({ ...planModal, name: e.target.value })}
                  placeholder="Coding Ultra 月卡"
                />
              </label>
              <label className="form-field">
                <span>角标标签（可选）</span>
                <input
                  className="input"
                  maxLength={40}
                  value={planModal.badge}
                  onChange={(e) => setPlanModal({ ...planModal, badge: e.target.value })}
                  placeholder="入门轻量 / 主力推荐"
                />
              </label>
              <label className="form-field">
                <span>额度展示与计价单位</span>
                <select
                  className="input"
                  value={planModal.billingUnit}
                  onChange={(e) =>
                    setPlanModal({
                      ...planModal,
                      billingUnit: e.target.value as PlanBillingUnit,
                    })
                  }
                >
                  <option value="credits">按系统{unitName}显示（{creditsPerCny} {unitName}/¥1）</option>
                  <option value="cny">直接按人民币（¥）显示</option>
                </select>
              </label>
              <label className="form-field">
                <span>售价（¥ 人民币）</span>
                <input
                  className="input tabular"
                  type="number"
                  min={0}
                  step="any"
                  required
                  value={planModal.priceCny}
                  onChange={(e) => setPlanModal({ ...planModal, priceCny: e.target.value })}
                />
              </label>
              <label className="form-field">
                <span>有效周期（天）</span>
                <input
                  className="input tabular"
                  type="number"
                  min={1}
                  max={365}
                  required
                  value={planModal.durationDays}
                  onChange={(e) => setPlanModal({ ...planModal, durationDays: e.target.value })}
                />
              </label>
            </div>

            {/* Quota Window Toggles */}
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--surface-subtle)',
                border: '1px solid var(--border-soft)',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ fontWeight: 600, fontSize: 13 }}>
                额度窗口开关与上限（单位：{planModal.billingUnit === 'cny' ? '人民币 ¥' : unitName}）
              </div>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                可自由开关任意时间窗。关闭后该维度不再限制用量；三项均关闭则有效期内不限总额，仅受并发与 RPM 约束。
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 10, alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <ToggleSwitch
                    checked={planModal.window5hEnabled}
                    onChange={(v) => setPlanModal({ ...planModal, window5hEnabled: v })}
                    ariaLabel="开启 5 小时滑动窗额度"
                  />
                  <span style={{ fontSize: 13 }}>5 小时滑动窗额度</span>
                </div>
                <input
                  className="input tabular"
                  style={{ width: 160 }}
                  type="number"
                  min={0}
                  step="any"
                  disabled={!planModal.window5hEnabled}
                  value={planModal.window5hEnabled ? planModal.window5hValue : ''}
                  onChange={(e) => setPlanModal({ ...planModal, window5hValue: e.target.value })}
                  placeholder={planModal.window5hEnabled ? '例如 300' : '不限制'}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 10, alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <ToggleSwitch
                    checked={planModal.dailyLimitEnabled}
                    onChange={(v) => setPlanModal({ ...planModal, dailyLimitEnabled: v })}
                    ariaLabel="开启单日上限额度"
                  />
                  <span style={{ fontSize: 13 }}>单日上限额度</span>
                </div>
                <input
                  className="input tabular"
                  style={{ width: 160 }}
                  type="number"
                  min={0}
                  step="any"
                  disabled={!planModal.dailyLimitEnabled}
                  value={planModal.dailyLimitEnabled ? planModal.dailyLimitValue : ''}
                  onChange={(e) => setPlanModal({ ...planModal, dailyLimitValue: e.target.value })}
                  placeholder={planModal.dailyLimitEnabled ? '例如 600' : '不限制'}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 10, alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <ToggleSwitch
                    checked={planModal.monthlyLimitEnabled}
                    onChange={(v) => setPlanModal({ ...planModal, monthlyLimitEnabled: v })}
                    ariaLabel="开启周期总上限额度"
                  />
                  <span style={{ fontSize: 13 }}>周期（月度）总上限</span>
                </div>
                <input
                  className="input tabular"
                  style={{ width: 160 }}
                  type="number"
                  min={0}
                  step="any"
                  disabled={!planModal.monthlyLimitEnabled}
                  value={planModal.monthlyLimitEnabled ? planModal.monthlyLimitValue : ''}
                  onChange={(e) => setPlanModal({ ...planModal, monthlyLimitValue: e.target.value })}
                  placeholder={planModal.monthlyLimitEnabled ? '例如 9000' : '不限制'}
                />
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 }}>
              <label className="form-field">
                <span>最大并发</span>
                <input
                  className="input tabular"
                  type="number"
                  min={1}
                  max={500}
                  value={planModal.maxConcurrency}
                  onChange={(e) => setPlanModal({ ...planModal, maxConcurrency: e.target.value })}
                />
              </label>
              <label className="form-field">
                <span>RPM 速率上限</span>
                <input
                  className="input tabular"
                  type="number"
                  min={1}
                  max={100000}
                  value={planModal.rpmLimit}
                  onChange={(e) => setPlanModal({ ...planModal, rpmLimit: e.target.value })}
                />
              </label>
              <label className="form-field">
                <span>排序权重（小靠前）</span>
                <input
                  className="input tabular"
                  type="number"
                  value={planModal.sortOrder}
                  onChange={(e) => setPlanModal({ ...planModal, sortOrder: e.target.value })}
                />
              </label>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
              <label className="form-field">
                <span>优先渠道组</span>
                <input
                  className="input mono"
                  value={planModal.preferChannelGroup}
                  onChange={(e) => setPlanModal({ ...planModal, preferChannelGroup: e.target.value })}
                />
              </label>
              <label className="form-field">
                <span>回退渠道组</span>
                <input
                  className="input mono"
                  value={planModal.fallbackChannelGroup}
                  onChange={(e) => setPlanModal({ ...planModal, fallbackChannelGroup: e.target.value })}
                />
              </label>
            </div>

            <label className="form-field">
              <span>面值杠杆 / 卖点说明（可选）</span>
              <input
                className="input"
                maxLength={200}
                value={planModal.valueLeverage}
                onChange={(e) => setPlanModal({ ...planModal, valueLeverage: e.target.value })}
                placeholder="例如：约 1.53× 面值杠杆，适合轻量开发"
              />
            </label>

            <label className="form-field">
              <span>适用人群说明（可选）</span>
              <input
                className="input"
                maxLength={240}
                value={planModal.targetUsers}
                onChange={(e) => setPlanModal({ ...planModal, targetUsers: e.target.value })}
                placeholder="例如：日常 Cursor / Claude Code 轻中度开发"
              />
            </label>

            <label className="form-field">
              <span>允许模型白名单（逗号分隔，留空不限）</span>
              <input
                className="input mono"
                value={planModal.allowedModelsText}
                onChange={(e) => setPlanModal({ ...planModal, allowedModelsText: e.target.value })}
                placeholder="claude-*, deepseek-*, gpt-*"
              />
            </label>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <ToggleSwitch
                  checked={planModal.enabled}
                  onChange={(v) => setPlanModal({ ...planModal, enabled: v })}
                  ariaLabel="上架此套餐"
                />
                <span style={{ fontSize: 13 }}>立即上架对外展示与销售</span>
              </div>
              <select
                className="input"
                style={{ width: 220 }}
                value={planModal.defaultFallbackPolicy}
                onChange={(e) =>
                  setPlanModal({
                    ...planModal,
                    defaultFallbackPolicy: e.target.value as PlanFallbackPolicy,
                  })
                }
              >
                <option value="fallback_to_wallet">默认超额回退按量钱包</option>
                <option value="hard_stop">默认超额硬停止</option>
              </select>
            </div>

            {planError && (
              <div style={{ color: 'var(--danger-text)', fontSize: 12.5 }}>{planError}</div>
            )}

            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setPlanModal(null)}
              >
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={savingPlan}>
                {savingPlan ? '保存中…' : '保存月卡套餐'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Edit / Create Topup Pack Modal */}
      {packModal && (
        <Modal
          open
          title={packModal.isNew ? '新增永久按量充值包' : `编辑充值包 · ${packModal.name}`}
          onClose={() => setPackModal(null)}
          size="lg"
        >
          <form onSubmit={handleSavePack} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
              <label className="form-field">
                <span>充值包 ID</span>
                <input
                  className="input mono"
                  required
                  disabled={!packModal.isNew}
                  value={packModal.id}
                  onChange={(e) => setPackModal({ ...packModal, id: e.target.value })}
                  placeholder="topup_200"
                />
              </label>
              <label className="form-field">
                <span>充值包名称</span>
                <input
                  className="input"
                  required
                  maxLength={80}
                  value={packModal.name}
                  onChange={(e) => setPackModal({ ...packModal, name: e.target.value })}
                  placeholder="大额畅享包"
                />
              </label>
              <label className="form-field">
                <span>角标标签（可选）</span>
                <input
                  className="input"
                  maxLength={40}
                  value={packModal.badge}
                  onChange={(e) => setPackModal({ ...packModal, badge: e.target.value })}
                  placeholder="赠 5% / 热销"
                />
              </label>
              <label className="form-field">
                <span>展示单位</span>
                <select
                  className="input"
                  value={packModal.displayUnit}
                  onChange={(e) =>
                    setPackModal({
                      ...packModal,
                      displayUnit: e.target.value as PlanBillingUnit,
                    })
                  }
                >
                  <option value="credits">按系统{unitName}展示</option>
                  <option value="cny">直接按人民币（¥）展示</option>
                </select>
              </label>
              <label className="form-field">
                <span>实付金额（¥ 人民币）</span>
                <input
                  className="input tabular"
                  type="number"
                  min={0.01}
                  step="any"
                  required
                  value={packModal.amountCny}
                  onChange={(e) => setPackModal({ ...packModal, amountCny: e.target.value })}
                />
              </label>
              <label className="form-field">
                <span>加赠比例（%，0 表示不赠）</span>
                <input
                  className="input tabular"
                  type="number"
                  min={0}
                  max={500}
                  step="any"
                  value={packModal.bonusPct}
                  onChange={(e) => setPackModal({ ...packModal, bonusPct: e.target.value })}
                />
              </label>
              <label className="form-field">
                <span>每人限购次数（留空不限）</span>
                <input
                  className="input tabular"
                  type="number"
                  min={1}
                  max={1000}
                  value={packModal.limitPerUser}
                  onChange={(e) => setPackModal({ ...packModal, limitPerUser: e.target.value })}
                  placeholder="不限"
                />
              </label>
              <label className="form-field">
                <span>排序权重（小靠前）</span>
                <input
                  className="input tabular"
                  type="number"
                  value={packModal.sortOrder}
                  onChange={(e) => setPackModal({ ...packModal, sortOrder: e.target.value })}
                />
              </label>
            </div>

            {(() => {
              const amt = Number(packModal.amountCny) || 0;
              const bonusPct = Number(packModal.bonusPct) || 0;
              const baseCr = Math.round(amt * creditsPerCny * 100) / 100;
              const bonusCr = Math.round(baseCr * (bonusPct / 100) * 100) / 100;
              const totalCr = Math.round((baseCr + bonusCr) * 100) / 100;
              return (
                <div
                  style={{
                    padding: '9px 12px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--accent-bg)',
                    fontSize: 12.5,
                    color: 'var(--fg)',
                  }}
                >
                  预览到账：实付 <strong>¥{fmtNum(amt)}</strong> → 到账{' '}
                  <strong>
                    {packModal.displayUnit === 'cny'
                      ? `¥${fmtNum(amt * (1 + bonusPct / 100))}`
                      : `${fmtNum(totalCr)} ${unitName}`}
                  </strong>
                  {bonusPct > 0
                    ? `（含加赠 ${
                        packModal.displayUnit === 'cny'
                          ? `¥${fmtNum((amt * bonusPct) / 100)}`
                          : `${fmtNum(bonusCr)} ${unitName}`
                      }）`
                    : ''}
                </div>
              );
            })()}

            <div className="form-field">
              <span>支持支付渠道</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                {PROVIDER_OPTIONS.map((opt) => {
                  const checked = packModal.supportedProviders.includes(opt.id);
                  return (
                    <label
                      key={opt.id}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        padding: '5px 10px',
                        borderRadius: 'var(--radius-sm)',
                        border: `1px solid ${checked ? 'var(--accent-border)' : 'var(--border)'}`,
                        background: checked ? 'var(--accent-soft)' : 'transparent',
                        fontSize: 12.5,
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => togglePackProvider(opt.id)}
                      />
                      {opt.label}
                    </label>
                  );
                })}
              </div>
            </div>

            <label className="form-field">
              <span>说明文案（展示在充值卡片底部）</span>
              <input
                className="input"
                maxLength={300}
                value={packModal.highlightNote}
                onChange={(e) => setPackModal({ ...packModal, highlightNote: e.target.value })}
                placeholder="例如：适合个人日常对话及月卡回退备金"
              />
            </label>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18 }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <ToggleSwitch
                  checked={packModal.enabled}
                  onChange={(v) => setPackModal({ ...packModal, enabled: v })}
                  ariaLabel="上架充值包"
                />
                上架销售
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <ToggleSwitch
                  checked={packModal.firstOnlineOnly}
                  onChange={(v) => setPackModal({ ...packModal, firstOnlineOnly: v })}
                  ariaLabel="仅限首次在线充值"
                />
                仅限首次在线充值购买
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <ToggleSwitch
                  checked={packModal.eligibleForReferral}
                  onChange={(v) => setPackModal({ ...packModal, eligibleForReferral: v })}
                  ariaLabel="参与邀请返佣"
                />
                参与邀请返佣
              </label>
            </div>

            {packError && (
              <div style={{ color: 'var(--danger-text)', fontSize: 12.5 }}>{packError}</div>
            )}

            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setPackModal(null)}
              >
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={savingPack}>
                {savingPack ? '保存中…' : '保存充值包'}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
