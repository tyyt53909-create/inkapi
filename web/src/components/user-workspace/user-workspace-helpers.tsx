import type { ChannelProtocol, ChannelSourceType } from '../../api';

export const KEY_SCOPE_OPTIONS: Array<{
  value: ChannelProtocol;
  label: string;
}> = [
  { value: 'openai-chat', label: '对话' },
  { value: 'openai-responses', label: 'Responses' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Gemini' },
  { value: 'openai-embeddings', label: 'Embeddings' },
  { value: 'openai-rerank', label: 'Rerank' },
  { value: 'openai-images', label: '生图' },
  { value: 'openai-audio-speech', label: 'TTS' },
  { value: 'openai-audio-transcriptions', label: 'ASR' },
];

export function toggleScopeValue(list: string[], value: string): string[] {
  return list.includes(value)
    ? list.filter((s) => s !== value)
    : [...list, value];
}

export type WorkspaceTab =
  | 'overview'
  | 'models'
  | 'keys'
  | 'logs'
  | 'billing'
  | 'orgs'
  | 'settings';
export type SourcePreset = 'all' | 'no_sub' | 'official_only';
export type AccountSourceState = SourcePreset | 'custom';
export type KeySourcePreset = 'inherit' | 'no_sub' | 'official_only' | 'custom';
export type KeyExpiryChoice = 'keep' | 'never' | 7 | 30 | 90;
export type LedgerFilterKind =
  | 'all'
  | 'adjust'
  | 'payment_topup'
  | 'payment_bonus'
  | 'payment_refund'
  | 'payment_dispute'
  | 'usage_charge'
  | 'merchant_earning'
  | 'complaint_refund'
  | 'fraud_compensation'
  | 'deposit_lock'
  | 'deposit_unlock'
  | 'deposit_slash'
  | 'org_fund';

export const WORKSPACE_TABS: Array<{ value: WorkspaceTab; label: string }> = [
  { value: 'overview', label: '概览' },
  { value: 'models', label: '模型与试玩' },
  { value: 'keys', label: 'Key 与接入' },
  { value: 'logs', label: '调用日志' },
  { value: 'billing', label: '账单流水' },
  { value: 'orgs', label: '团队空间' },
  { value: 'settings', label: '偏好与安全' },
];

export const SOURCE_PRESET_CARDS: Array<{
  value: SourcePreset;
  title: string;
  sub: string;
}> = [
  {
    value: 'all',
    title: '全部算力（默认）',
    sub: '官方按量 · 自部署 · 订阅转发自动优选',
  },
  {
    value: 'no_sub',
    title: '拒用订阅转发',
    sub: '仅调度官方按量与自部署模型',
  },
  {
    value: 'official_only',
    title: '仅官方按量',
    sub: '只走官方直连或按量 API 渠道',
  },
];

export const EXPIRY_PRESETS: Array<{
  label: string;
  choice: Exclude<KeyExpiryChoice, 'keep'>;
}> = [
  { label: '永不过期', choice: 'never' },
  { label: '7 天', choice: 7 },
  { label: '30 天', choice: 30 },
  { label: '90 天', choice: 90 },
];

export const CREDIT_LIMIT_PRESETS = [1000, 5000, 20000];

export const LOG_SOURCE_FILTER_OPTIONS: Array<{
  value: string;
  label: string;
}> = [
  { value: '', label: '全部来源' },
  { value: 'official_payg', label: '官方按量' },
  { value: 'self_hosted', label: '自部署' },
  { value: 'subscription_relay', label: '订阅转发' },
];

export const LEDGER_KIND_OPTIONS: Array<{
  value: LedgerFilterKind;
  label: string;
}> = [
  { value: 'all', label: '全部' },
  { value: 'payment_topup', label: '在线支付充值' },
  { value: 'payment_bonus', label: '充值阶梯赠金' },
  { value: 'payment_refund', label: '支付退款冲正' },
  { value: 'payment_dispute', label: '拒付争议冲正' },
  { value: 'adjust', label: '充值调额' },
  { value: 'org_fund', label: '团队资金划转' },
  { value: 'usage_charge', label: '消费扣费' },
  { value: 'merchant_earning', label: '商家收益' },
  { value: 'complaint_refund', label: '客诉退款' },
  { value: 'fraud_compensation', label: '假一赔三获赔' },
  { value: 'deposit_lock', label: '质押保证金' },
  { value: 'deposit_unlock', label: '退回保证金' },
  { value: 'deposit_slash', label: '保证金罚没' },
];

export function getLedgerKindMeta(kind: string): {
  label: string;
  cls: string;
} {
  switch (kind) {
    case 'payment_topup':
      return { label: '在线支付充值', cls: 'pill-success' };
    case 'payment_bonus':
      return { label: '充值阶梯赠金', cls: 'pill-accent' };
    case 'payment_refund':
      return { label: '支付退款冲正', cls: 'pill-warn' };
    case 'payment_dispute':
      return { label: '拒付争议冲正', cls: 'pill-danger' };
    case 'adjust':
      return { label: '充值 / 调额', cls: 'pill-success' };
    case 'merchant_earning':
      return { label: '商家分成收益', cls: 'pill-accent' };
    case 'pending_settle':
      return { label: '待结算入账', cls: 'pill-accent' };
    case 'complaint_refund':
      return { label: '客诉退款', cls: 'pill-success' };
    case 'fraud_compensation':
      return { label: '假一赔三获赔', cls: 'pill-success' };
    case 'deposit_lock':
      return { label: '质押保证金', cls: 'pill-warn' };
    case 'deposit_unlock':
      return { label: '退回保证金', cls: 'pill-success' };
    case 'deposit_slash':
      return { label: '保证金罚没', cls: 'pill-danger' };
    case 'complaint_reversal':
      return { label: '客诉冲正扣回', cls: 'pill-danger' };
    case 'org_fund':
      return { label: '团队资金划转', cls: 'pill-warn' };
    default:
      return { label: 'API 消费扣费', cls: 'pill-neutral' };
  }
}

export function toSourcePreset(
  types?: ChannelSourceType[] | null,
): AccountSourceState {
  if (!types || types.length === 0 || types.length >= 3) return 'all';
  if (types.length === 1 && types[0] === 'official_payg') {
    return 'official_only';
  }
  if (
    types.length === 2 &&
    types.includes('official_payg') &&
    types.includes('self_hosted')
  ) {
    return 'no_sub';
  }
  return 'custom';
}

export function fromSourcePreset(preset: SourcePreset): ChannelSourceType[] {
  if (preset === 'official_only') return ['official_payg'];
  if (preset === 'no_sub') return ['official_payg', 'self_hosted'];
  return [];
}

export function toKeySourcePreset(
  types?: ChannelSourceType[] | null,
): KeySourcePreset {
  if (!types || types.length === 0 || types.length >= 3) return 'inherit';
  if (types.length === 1 && types[0] === 'official_payg') {
    return 'official_only';
  }
  if (
    types.length === 2 &&
    types.includes('official_payg') &&
    types.includes('self_hosted')
  ) {
    return 'no_sub';
  }
  return 'custom';
}

export function fromKeySourcePreset(
  preset: KeySourcePreset,
  fallbackCustom?: ChannelSourceType[],
): ChannelSourceType[] {
  if (preset === 'official_only') return ['official_payg'];
  if (preset === 'no_sub') return ['official_payg', 'self_hosted'];
  if (preset === 'custom') return fallbackCustom ? [...fallbackCustom] : [];
  return [];
}

export function formatCreditInputValue(
  cny: number | null | undefined,
  perCny: number,
): string {
  if (cny === null || cny === undefined || !Number.isFinite(cny)) return '';
  return String(Number((cny * perCny).toFixed(6)));
}

export function renderSourceBadge(
  sourceType: ChannelSourceType | null | undefined,
) {
  if (sourceType === 'official_payg') {
    return <span className="pill pill-accent pill-xs">官方按量</span>;
  }
  if (sourceType === 'self_hosted') {
    return <span className="pill pill-success pill-xs">自部署</span>;
  }
  if (sourceType === 'subscription_relay') {
    return <span className="pill pill-warn pill-xs">订阅转发</span>;
  }
  return <span className="pill pill-neutral pill-xs">—</span>;
}

export function renderKeyScopeBadges(scopes?: string[]) {
  if (!scopes || scopes.length === 0) {
    return <span className="pill pill-neutral pill-xs">全协议</span>;
  }
  const labelOf = (s: string) =>
    KEY_SCOPE_OPTIONS.find((o) => o.value === s)?.label ?? s;
  return (
    <>
      {scopes.map((s) => (
        <span key={s} className="pill pill-accent pill-xs tabular">
          {labelOf(s)}
        </span>
      ))}
    </>
  );
}

export function renderKeySourceBadge(types?: ChannelSourceType[]) {
  const preset = toKeySourcePreset(types);
  if (preset === 'official_only') {
    return <span className="pill pill-accent pill-xs">仅官方按量</span>;
  }
  if (preset === 'no_sub') {
    return <span className="pill pill-success pill-xs">拒订阅转发</span>;
  }
  if (preset === 'custom') {
    return <span className="pill pill-neutral pill-xs">自定义来源</span>;
  }
  return <span className="pill pill-neutral pill-xs">跟随账号</span>;
}

export function parseCommaModels(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}
