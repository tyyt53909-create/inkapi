import type {
  BalanceMeter,
  ChannelRuntimeSnapshot,
  ChannelSourceType,
  ChannelView,
  CreditsSettings,
  ProviderPresetId,
  SelfHostedEngineType,
} from '../api';

export const DEFAULT_CREDITS_SETTINGS: CreditsSettings = {
  unitName: '积分',
  perCny: 100,
};

export const PROTOCOL_LABEL: Record<string, string> = {
  'openai-chat': 'OpenAI',
  'openai-responses': 'Responses',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  'openai-embeddings': 'Embeddings',
  'openai-rerank': 'Rerank',
  'openai-images': 'Images',
  'openai-audio-speech': 'TTS',
  'openai-audio-transcriptions': 'ASR',
};

export function isOpenCodeChannel(
  ch: Pick<ChannelView, 'providerPreset' | 'baseUrl'>,
): boolean {
  return (
    ch.providerPreset === 'opencode-go' || /opencode\.ai\/.*go/i.test(ch.baseUrl)
  );
}

export function canProbeChannelQuota(
  ch: Pick<ChannelView, 'quotaProbeType' | 'sourceType'> & {
    providerPreset?: ProviderPresetId;
  },
): boolean {
  if (ch.quotaProbeType === 'none') return false;
  if (
    ch.providerPreset === 'magpie-plugin' ||
    ch.providerPreset === 'magpie-local'
  ) {
    return true;
  }
  if (
    ch.sourceType === 'self_hosted' &&
    (!ch.quotaProbeType || ch.quotaProbeType === 'auto')
  ) {
    return false;
  }
  return true;
}

const SELF_HOSTED_PRESET_IDS: ReadonlySet<ProviderPresetId> = new Set([
  'vllm',
  'sglang',
  'ollama',
  'llamacpp',
  'magpie-local',
]);

const SUBSCRIPTION_PRESET_IDS: ReadonlySet<ProviderPresetId> = new Set([
  'magpie-plugin',
  'opencode-go',
  'opendesign-go',
  'sub2api-relay',
  'new-api-relay',
  'claude-sub-relay',
  'codex-sub-relay',
]);

export function inferChannelSourceType(ch: {
  sourceType?: ChannelSourceType;
  providerPreset?: ProviderPresetId;
  tier?: number;
}): ChannelSourceType {
  if (ch.sourceType) return ch.sourceType;
  if (ch.providerPreset && SELF_HOSTED_PRESET_IDS.has(ch.providerPreset)) {
    return 'self_hosted';
  }
  if (ch.providerPreset && SUBSCRIPTION_PRESET_IDS.has(ch.providerPreset)) {
    return 'subscription_relay';
  }
  if (
    ch.providerPreset === 'deepseek-official' ||
    ch.providerPreset === 'openai-relay'
  ) {
    return 'official_payg';
  }
  return 'official_payg';
}

export function formatEngineLabel(
  engineType: SelfHostedEngineType | undefined | null,
): string {
  switch (engineType) {
    case 'vllm':
      return 'vLLM';
    case 'sglang':
      return 'SGLang';
    case 'ollama':
      return 'Ollama';
    case 'llamacpp':
      return 'llama.cpp';
    case 'openai-compatible':
      return 'OpenAI 兼容';
    case 'cloud':
      return '云端';
    case 'auto':
    default:
      return '自动识别';
  }
}

export function formatChannelSourceBadge(ch: {
  sourceType?: ChannelSourceType;
  providerPreset?: ProviderPresetId;
  engineType?: SelfHostedEngineType;
  tier?: number;
  runtime?: ChannelRuntimeSnapshot;
}): { sourceType: ChannelSourceType; label: string } {
  const sourceType = inferChannelSourceType(ch);
  if (sourceType === 'self_hosted') {
    const rawEngine =
      ch.runtime?.selfHosted?.engineType ??
      (ch.engineType && ch.engineType !== 'auto' && ch.engineType !== 'cloud'
        ? ch.engineType
        : undefined) ??
      (ch.providerPreset === 'vllm' ||
      ch.providerPreset === 'sglang' ||
      ch.providerPreset === 'ollama' ||
      ch.providerPreset === 'llamacpp'
        ? ch.providerPreset
        : undefined);
    if (
      rawEngine === 'vllm' ||
      rawEngine === 'sglang' ||
      rawEngine === 'ollama' ||
      rawEngine === 'llamacpp'
    ) {
      return {
        sourceType,
        label: `自部署 · ${formatEngineLabel(rawEngine)}`,
      };
    }
    return { sourceType, label: '自部署' };
  }
  if (sourceType === 'subscription_relay') {
    return { sourceType, label: '订阅转发' };
  }
  return { sourceType, label: '官方按量' };
}

export function formatBriefMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  if (ms >= 1000 && ms % 100 === 0) {
    const sec = ms / 1000;
    return `${Number(sec.toFixed(1))}s`;
  }
  return `${Math.round(ms)}ms`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function formatCny(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '¥0.00';
  if (amount < 0.01) return `¥${amount.toFixed(4)}`;
  return `¥${amount.toFixed(2)}`;
}

export function formatCnySigned(amount: number): string {
  if (!Number.isFinite(amount) || Math.abs(amount) < 0.0000005) return '¥0.00';
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  if (abs < 0.0001) {
    const trimmed = abs.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    return `${sign}¥${trimmed}`;
  }
  if (abs < 0.01) return `${sign}¥${abs.toFixed(4)}`;
  return `${sign}¥${abs.toFixed(2)}`;
}

function resolveCreditsSettings(
  credits?: Partial<CreditsSettings> | null,
): CreditsSettings {
  const unitName = credits?.unitName?.trim() || DEFAULT_CREDITS_SETTINGS.unitName;
  const perCny =
    typeof credits?.perCny === 'number' &&
    Number.isFinite(credits.perCny) &&
    credits.perCny > 0
      ? credits.perCny
      : DEFAULT_CREDITS_SETTINGS.perCny;
  return { unitName, perCny };
}

function formatCreditNumber(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) < 0.00005) return '0';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs < 0.01) {
    const fixed = Number(abs.toFixed(4));
    if (fixed === 0) return '0';
    return `${sign}${fixed.toString()}`;
  }
  if (abs < 100) {
    const rounded = Math.round(abs * 100) / 100;
    return `${sign}${rounded.toLocaleString('zh-CN', {
      maximumFractionDigits: 2,
    })}`;
  }
  const rounded = Math.round(abs * 10) / 10;
  return `${sign}${rounded.toLocaleString('zh-CN', {
    maximumFractionDigits: 1,
  })}`;
}

export function formatCredits(
  cny: number,
  credits?: Partial<CreditsSettings> | null,
): string {
  const { unitName, perCny } = resolveCreditsSettings(credits);
  const safeCny = Number.isFinite(cny) ? cny : 0;
  return `${formatCreditNumber(safeCny * perCny)} ${unitName}`;
}

export function formatCreditsParts(
  cny: number,
  credits?: Partial<CreditsSettings> | null,
): { primary: string; secondary: string } {
  const safeCny = Number.isFinite(cny) ? cny : 0;
  return {
    primary: formatCredits(safeCny, credits),
    secondary: formatCnySigned(safeCny),
  };
}

export function reconcileTodayAndTotalCostCny(
  todayCostCny: number,
  totalUsedCostCny?: number | null,
): number {
  const safeToday = Number.isFinite(todayCostCny)
    ? Math.max(0, todayCostCny)
    : 0;
  if (
    typeof totalUsedCostCny === 'number' &&
    Number.isFinite(totalUsedCostCny) &&
    totalUsedCostCny >= 0
  ) {
    return Math.min(safeToday, totalUsedCostCny);
  }
  return safeToday;
}

export function formatCommissionPercent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) {
    return '0%';
  }
  const pct = Math.round(rate * 10000) / 100;
  return `${pct}%`;
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

export function formatBalanceSummary(
  balance: BalanceMeter | null | undefined,
): string {
  if (!balance) return '';
  if (balance.unlimited) return '无限额';
  const fmt = balance.currency === 'USD' ? formatUsd : formatCny;
  if (balance.remaining !== null && Number.isFinite(balance.remaining)) {
    return `剩余 ${fmt(balance.remaining)}`;
  }
  if (balance.total !== null && Number.isFinite(balance.total)) {
    return `总额 ${fmt(balance.total)}`;
  }
  return '';
}

export function formatBalancePair(
  balance: BalanceMeter | null | undefined,
): {
  primary: string;
  secondary: string;
  usedPercent: number | null;
  remainingPercent: number | null;
} | null {
  if (!balance) return null;
  if (balance.unlimited) {
    const fmt = balance.currency === 'USD' ? formatUsd : formatCny;
    return {
      primary: '无限额',
      secondary:
        balance.used !== null && Number.isFinite(balance.used) && balance.used > 0
          ? `已用 ${fmt(balance.used)}`
          : '',
      usedPercent: null,
      remainingPercent: null,
    };
  }
  const fmt = balance.currency === 'USD' ? formatUsd : formatCny;
  const rem =
    balance.remaining !== null && Number.isFinite(balance.remaining)
      ? Math.max(0, balance.remaining)
      : null;
  const tot =
    balance.total !== null && Number.isFinite(balance.total) && balance.total > 0
      ? balance.total
      : null;
  const used =
    balance.used !== null && Number.isFinite(balance.used)
      ? Math.max(0, balance.used)
      : tot !== null && rem !== null
        ? Math.max(0, tot - rem)
        : null;

  if (rem === null && tot === null) return null;
  const remainingPercent =
    rem !== null && tot !== null
      ? Math.max(0, Math.min(100, Math.round((rem / tot) * 100)))
      : null;
  const usedPercent =
    remainingPercent !== null ? Math.max(0, 100 - remainingPercent) : null;

  return {
    primary: rem !== null ? `剩余 ${fmt(rem)}` : `总额 ${fmt(tot!)}`,
    secondary:
      tot !== null
        ? `总额 ${fmt(tot)}`
        : used !== null && used > 0
          ? `已用 ${fmt(used)}`
          : '',
    usedPercent,
    remainingPercent,
  };
}

export function formatExpiryLabel(
  expiresAt: number | null | undefined,
  nowMs = Date.now(),
): string {
  if (!expiresAt || !Number.isFinite(expiresAt)) return '';
  const diffMs = expiresAt - nowMs;
  if (diffMs <= 0) return '已过期';
  const diffHours = Math.ceil(diffMs / 3_600_000);
  if (diffHours < 24) {
    if (diffMs < 3_600_000) {
      const mins = Math.max(1, Math.ceil(diffMs / 60_000));
      return `剩 ${mins} 分钟`;
    }
    return `剩 ${diffHours} 小时`;
  }
  const days = Math.ceil(diffMs / 86_400_000);
  return `剩 ${days} 天`;
}

export function formatTimeShort(ms: number): string {
  const d = new Date(ms);
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatRelativeMinutes(mins: number): string {
  const safe = Math.max(0, Math.round(mins));
  if (safe < 60) return `${safe} 分钟`;
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

export function formatResetTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return '即将重置';
  const diffMin = Math.ceil(diffMs / 60_000);
  if (diffMin < 60) return `${diffMin}m 后重置`;
  const hours = Math.floor(diffMin / 60);
  const remMin = diffMin % 60;
  if (hours < 24) return remMin > 0 ? `${hours}h${remMin}m 后重置` : `${hours}h 后重置`;
  const days = Math.floor(hours / 24);
  return `${days}d 后重置`;
}

export function computeLiveCooldownSec(
  cooldownUntil: number | null | undefined,
  fallbackSec: number,
  nowMs: number,
): number {
  if (cooldownUntil && cooldownUntil > 0) {
    return Math.max(0, Math.ceil((cooldownUntil - nowMs) / 1000));
  }
  return Math.max(0, fallbackSec);
}
