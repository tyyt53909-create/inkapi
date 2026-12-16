import type {
  ChannelPreset,
  ChannelSourceType,
  ChannelView,
  ConcurrencyMode,
  MerchantView,
  ProtectionPreset,
  ProviderPresetId,
  QuotaProbeType,
} from '../../api';
import { formatBriefMs } from '../../utils/format';
import type { SheetDrawerNavItem } from '../SheetDrawer';
import {
  FALLBACK_STAGE3_PRESETS,
  PRESET_DISPLAY_ORDER,
  PROTECTION_PRESET_OPTIONS,
} from './channel-modal-constants';

export function buildAllChannelPresets(
  presets: readonly ChannelPreset[],
): ChannelPreset[] {
  const map = new Map<ProviderPresetId, ChannelPreset>();
  for (const p of presets) {
    map.set(p.id, p);
  }
  for (const fallback of FALLBACK_STAGE3_PRESETS) {
    if (!map.has(fallback.id)) {
      map.set(fallback.id, fallback);
    }
  }
  return Array.from(map.values()).sort(
    (a, b) =>
      (PRESET_DISPLAY_ORDER[a.id] ?? 500) - (PRESET_DISPLAY_ORDER[b.id] ?? 500),
  );
}

export function buildQuickSummaryItems(params: {
  tier: number;
  sourceType: ChannelSourceType;
  concurrencyMode: ConcurrencyMode;
  maxConcStr: string;
  quotaProbeType: QuotaProbeType;
  protectionPreset: ProtectionPreset;
}): string[] {
  const {
    tier,
    sourceType,
    concurrencyMode,
    maxConcStr,
    quotaProbeType,
    protectionPreset,
  } = params;
  const tierLabel =
    tier === 1 ? '优先主池' : tier === 3 ? '备用兜底' : '按量兜底';
  const items = [tierLabel];
  if (sourceType === 'self_hosted') {
    items.push(
      concurrencyMode === 'auto' ? '并发自动调优' : `并发 ${maxConcStr || 8}`,
    );
  } else {
    items.push(`并发 ${maxConcStr || 10}`);
  }
  items.push(
    sourceType === 'self_hosted' || quotaProbeType === 'none'
      ? '余额不检查'
      : '余额自动检查',
  );
  if (sourceType === 'subscription_relay') {
    const protectionLabel = PROTECTION_PRESET_OPTIONS.find(
      (option) => option.value === protectionPreset,
    )?.label;
    items.push(`养号护盾 ${protectionLabel ?? '均衡'}`);
  }
  return items;
}

export function buildMerchantSelectOptions(params: {
  propMerchants?: MerchantView[];
  fetchedMerchants: MerchantView[];
  ownerMerchantId: string;
}): Array<{ id: string; label: string }> {
  const { propMerchants, fetchedMerchants, ownerMerchantId } = params;
  const raw =
    propMerchants && propMerchants.length > 0
      ? propMerchants
      : fetchedMerchants;
  const list: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();
  const platformMch = raw.find((m) => m.id === 'mch_platform');
  if (platformMch) {
    list.push({
      id: 'mch_platform',
      label:
        platformMch.name === '平台自营'
          ? '平台自营'
          : `${platformMch.name}（平台自营）`,
    });
  } else {
    list.push({ id: 'mch_platform', label: '平台自营' });
  }
  seen.add('mch_platform');

  for (const m of raw) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const suffix = m.status === 'suspended' ? '（已停用）' : '';
    list.push({
      id: m.id,
      label: `${m.name}${suffix}`,
    });
  }
  if (ownerMerchantId && !seen.has(ownerMerchantId)) {
    list.push({ id: ownerMerchantId, label: ownerMerchantId });
  }
  return list;
}

export function buildProtectionSummaryLine(params: {
  maxActiveSessionsStr: string;
  minIntervalMsStr: string;
  jitterMsStr: string;
  subGuardPercentStr: string;
  quietHoursText: string;
}): string {
  const sessions = Number(params.maxActiveSessionsStr) || 3;
  const interval = Number(params.minIntervalMsStr) || 0;
  const jitter = Number(params.jitterMsStr) || 0;
  const guard = Number(params.subGuardPercentStr) || 85;
  const parts = [
    `最多 ${sessions} 个活跃会话`,
    `间隔 ${formatBriefMs(interval)} + ${formatBriefMs(jitter)} 随机停顿`,
    `${guard}% 水位避让`,
  ];
  if (params.quietHoursText.trim()) {
    parts.push(`静默 ${params.quietHoursText.trim()}`);
  }
  return parts.join(' · ');
}

export function resolveChannelSheetTitle(params: {
  isEditingResale: boolean;
  editing: ChannelView | null;
  isMerchantPortal: boolean;
}): string {
  if (params.isEditingResale) return '编辑转卖渠道';
  if (params.editing) {
    return params.isMerchantPortal ? '编辑自有渠道' : '编辑上游渠道';
  }
  return params.isMerchantPortal ? '新增自有渠道' : '新增上游渠道';
}

export function buildChannelSheetNavItems(params: {
  isEditingResale: boolean;
  showQuickForm: boolean;
  sourceType: ChannelSourceType;
  isEditing?: boolean;
  isMerchantPortal?: boolean;
}): SheetDrawerNavItem[] {
  if (params.isEditingResale || params.showQuickForm) return [];
  const items: SheetDrawerNavItem[] = [
    { id: 'basic', label: '基础连接' },
    { id: 'models', label: '模型与映射' },
  ];
  if (params.sourceType === 'self_hosted') {
    items.push({ id: 'special', label: '自建引擎' });
  } else if (params.sourceType === 'subscription_relay') {
    items.push({ id: 'special', label: '养号护盾' });
  }
  items.push(
    { id: 'routing', label: '路由与限流' },
    { id: 'advanced', label: '高级选项' },
  );
  if (params.isEditing && !params.isMerchantPortal) {
    items.push({ id: 'media', label: '媒体能力' });
  }
  return items;
}
