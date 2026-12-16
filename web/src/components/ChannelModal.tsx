import { useSingleMerchant } from '../single-merchant';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight, SlidersHorizontal } from 'lucide-react';
import {
  api,
  type AuthType,
  type ChannelPreset,
  type ChannelProtocol,
  type ChannelSourceType,
  type ChannelView,
  type ChannelVisibility,
  type ConcurrencyMode,
  type FeatureFlagsSettings,
  type MerchantView,
  type ProtectionPreset,
  type ProviderPresetId,
  type QuotaProbeType,
  type SelfHostedEngineType,
} from '../api';
import { inferChannelSourceType, isOpenCodeChannel } from '../utils/format';
import { SheetDrawer } from './SheetDrawer';
import {
  ChannelAdvancedSection,
  ChannelRoutingAndMarketSection,
} from './channel-modal/ChannelAdvancedSection';
import {
  ChannelBasicFields,
  ChannelIdentityAndEndpointFields,
  ChannelResaleFields,
} from './channel-modal/ChannelBasicFields';
import {
  ChannelModelRoutingFields,
  ChannelModelsPrimaryField,
  ChannelQuickModelField,
} from './channel-modal/ChannelModelsSection';
import {
  ChannelProtectionSection,
  ChannelSubRiskConfirm,
} from './channel-modal/ChannelProtectionSection';
import { ChannelSelfHostedSection } from './channel-modal/ChannelSelfHostedSection';
import { ChannelMagpiePluginPanel } from './channel-modal/ChannelMagpiePluginPanel';
import { ChannelMediaSection } from './channel-modal/ChannelMediaSection';
import {
  LEGACY_HIDDEN_CREATION_PRESETS,
  PROTECTION_TEMPLATES,
  RELAY_POOL_PRESET_IDS,
  resolvePresetSourceType,
  type HeaderRow,
  type ModelMapRow,
} from './channel-modal/channel-modal-constants';
import {
  buildAllChannelPresets,
  buildChannelSheetNavItems,
  buildMerchantSelectOptions,
  buildProtectionSummaryLine,
  buildQuickSummaryItems,
  resolveChannelSheetTitle,
} from './channel-modal/channel-modal-helpers';
import { buildAndValidateChannelSubmission } from './channel-modal/channel-modal-submit';
import { useChannelProbes } from './channel-modal/useChannelProbes';
import { ToggleSwitch } from './UiPrimitives';

export function ChannelModal(props: {
  open: boolean;
  presets: ChannelPreset[];
  merchants?: MerchantView[];
  featureFlags?: FeatureFlagsSettings;
  editing: ChannelView | null;
  portalMode?: 'operator' | 'merchant';
  merchantId?: string;
  onClose: () => void;
  onSaved: (msg: string, tone?: 'success' | 'error' | 'info') => void;
  onToast: (text: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const single = useSingleMerchant();
  const isMerchantPortal = props.portalMode === 'merchant';
  const isEditingResale = Boolean(
    props.editing &&
      (props.editing.isResale || Boolean(props.editing.upstreamChannelId)),
  );
  const resaleMaxHopReached = Boolean(
    isEditingResale && (props.editing?.hopDepth ?? 2) >= 3,
  );

  const [presetId, setPresetId] =
    useState<ProviderPresetId>('deepseek-official');
  const [providerLabel, setProviderLabel] = useState('DeepSeek 官方');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [keyPoolMode, setKeyPoolMode] = useState<'single' | 'pool'>('single');
  const [apiKeysText, setApiKeysText] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [authType, setAuthType] = useState<AuthType>('bearer');
  const [authHeaderName, setAuthHeaderName] = useState('');
  const [upstreamModel, setUpstreamModel] = useState('deepseek-v4.1-flash');
  const [modelPatternsText, setModelPatternsText] = useState('');
  const [modelMapRows, setModelMapRows] = useState<ModelMapRow[]>([]);
  const [channelGroup, setChannelGroup] = useState('default');
  const [quotaProbeType, setQuotaProbeType] = useState<QuotaProbeType>('auto');
  const [lowBalanceGuardCny, setLowBalanceGuardCny] = useState('');
  const [protocols, setProtocols] = useState<ChannelProtocol[]>([
    'openai-chat',
    'anthropic',
  ]);
  const [tier, setTier] = useState(2);
  const [weightStr, setWeightStr] = useState('100');
  const [maxConcStr, setMaxConcStr] = useState('10');
  const [rpmLimit, setRpmLimit] = useState('');
  const [quotaGuardPercent, setQuotaGuardPercent] = useState('');
  const [sourceType, setSourceType] =
    useState<ChannelSourceType>('official_payg');
  const [ownerMerchantId, setOwnerMerchantId] = useState('mch_platform');
  const [visibility, setVisibility] = useState<ChannelVisibility>('public');
  const [merchantMultiplierStr, setMerchantMultiplierStr] = useState('1');
  const [allowResale, setAllowResale] = useState(true);
  const [fetchedMerchants, setFetchedMerchants] = useState<MerchantView[]>([]);
  const [notes, setNotes] = useState('');

  // Stage 3: Self-hosted engine & AIMD concurrency state
  const [engineType, setEngineType] =
    useState<Exclude<SelfHostedEngineType, 'cloud'>>('auto');
  const [maxContextTokensStr, setMaxContextTokensStr] = useState('');
  const [concurrencyMode, setConcurrencyMode] =
    useState<ConcurrencyMode>('auto');
  const [minConcStr, setMinConcStr] = useState('1');
  const [keepWarm, setKeepWarm] = useState(false);
  const [allowPrivateTarget, setAllowPrivateTarget] = useState(false);
  // Stage 3: Subscription protection shield state
  const [subRiskAccepted, setSubRiskAccepted] = useState(false);
  const [protectionPreset, setProtectionPreset] =
    useState<ProtectionPreset>('conservative');
  const [protectionDetailsOpen, setProtectionDetailsOpen] = useState(false);
  const [maxActiveSessionsStr, setMaxActiveSessionsStr] = useState('3');
  const [minIntervalMsStr, setMinIntervalMsStr] = useState('1500');
  const [jitterMsStr, setJitterMsStr] = useState('1200');
  const [win5hMaxReqStr, setWin5hMaxReqStr] = useState('');
  const [winDailyMaxReqStr, setWinDailyMaxReqStr] = useState('');
  const [winWeeklyMaxCostStr, setWinWeeklyMaxCostStr] = useState('');
  const [subGuardPercentStr, setSubGuardPercentStr] = useState('85');
  const [quietHoursText, setQuietHoursText] = useState('');
  const [stripGatewayUserAgent, setStripGatewayUserAgent] = useState(true);

  // Advanced fields
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fullConfigOpen, setFullConfigOpen] = useState(false);
  const submitTestRef = useRef(false);
  const [overridesMap, setOverridesMap] = useState<
    Partial<Record<ChannelProtocol | 'models', string>>
  >({});
  const [healthProbePath, setHealthProbePath] = useState('');
  const [healthProbeExpectedStatus, setHealthProbeExpectedStatus] =
    useState('');
  const [extraHeaders, setExtraHeaders] = useState<HeaderRow[]>([]);

  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [activeSection, setActiveSection] = useState('basic');
  const [magpiePluginAccountId, setMagpiePluginAccountId] = useState<
    string | null
  >(null);
  const [magpiePluginMode, setMagpiePluginMode] = useState<
    'native' | 'bridge' | null
  >(null);

  const {
    detectingEngine,
    detectedBannerText,
    probing,
    probingQuota,
    probedQuota,
    probedModels,
    probedModelDetails,
    filteredModels,
    modelFilter,
    setModelFilter,
    handleDetectEngine,
    handleProbeModels,
    handleProbeQuota,
    clearProbeResults,
    clearEngineInfo,
  } = useChannelProbes({
    editing: props.editing,
    merchantId: props.merchantId,
    onToast: props.onToast,
    isMerchantPortal,
    ownerMerchantId,
    baseUrl,
    apiKey,
    keyPoolMode,
    apiKeysText,
    authType,
    authHeaderName,
    allowPrivateTarget,
    extraHeaders,
    protocols,
    overridesMap,
    presetId,
    sourceType,
    quotaProbeType,
    engineType,
    upstreamModel,
    magpiePluginAccountId,
    setErrorMsg,
    setEngineType,
    setKeepWarm,
    setProtocols,
    setMaxContextTokensStr,
    setConcurrencyMode,
    setMinConcStr,
    setMaxConcStr,
    setUpstreamModel,
  });

  const allPresets = useMemo(
    () => buildAllChannelPresets(props.presets),
    [props.presets],
  );

  const categoryPresets = useMemo(() => {
    return allPresets.filter(
      (p) =>
        p.id !== 'custom' &&
        !LEGACY_HIDDEN_CREATION_PRESETS.has(p.id) &&
        resolvePresetSourceType(p) === sourceType,
    );
  }, [allPresets, sourceType]);

  const isQuickCreate = !props.editing && !isEditingResale;
  const showQuickForm = isQuickCreate && !fullConfigOpen;
  const activePreset = allPresets.find((p) => p.id === presetId);
  const quickDefaultModel = activePreset?.defaultModel?.trim() || '*';
  const quickCanProbe =
    Boolean(baseUrl.trim()) &&
    (authType === 'none' ||
      Boolean(apiKey.trim()) ||
      (keyPoolMode === 'pool' && Boolean(apiKeysText.trim())));
  const quickProbeHint = !baseUrl.trim()
    ? '先填写 Base URL 和 API Key'
    : '先填写 API Key';
  const quickSummaryItems = useMemo(
    () =>
      buildQuickSummaryItems({
        tier,
        sourceType,
        concurrencyMode,
        maxConcStr,
        quotaProbeType,
        protectionPreset,
      }),
    [
      tier,
      sourceType,
      concurrencyMode,
      maxConcStr,
      quotaProbeType,
      protectionPreset,
    ],
  );

  const applyProtectionPresetTemplate = (nextPreset: ProtectionPreset) => {
    setProtectionPreset(nextPreset);
    if (nextPreset === 'custom') {
      setProtectionDetailsOpen(true);
      return;
    }
    const tpl = PROTECTION_TEMPLATES[nextPreset];
    setMaxActiveSessionsStr(String(tpl.maxActiveSessions));
    setMinIntervalMsStr(String(tpl.minIntervalMs));
    setJitterMsStr(String(tpl.jitterMs));
    setWin5hMaxReqStr(String(tpl.rolling5hMaxRequests));
    setWinDailyMaxReqStr(String(tpl.dailyMaxRequests));
    setSubGuardPercentStr(String(tpl.guardPercent));
    setQuietHoursText(tpl.quietHoursBeijing);
  };

  const resetProtectionDefaults = (
    preset: ProtectionPreset = 'conservative',
  ) => {
    const safePreset = preset === 'custom' ? 'conservative' : preset;
    const tpl = PROTECTION_TEMPLATES[safePreset];
    setProtectionPreset(safePreset);
    setProtectionDetailsOpen(false);
    setMaxActiveSessionsStr(String(tpl.maxActiveSessions));
    setMinIntervalMsStr(String(tpl.minIntervalMs));
    setJitterMsStr(String(tpl.jitterMs));
    setWin5hMaxReqStr(String(tpl.rolling5hMaxRequests));
    setWinDailyMaxReqStr(String(tpl.dailyMaxRequests));
    setWinWeeklyMaxCostStr('');
    setSubGuardPercentStr(String(tpl.guardPercent));
    setQuietHoursText(tpl.quietHoursBeijing);
    setStripGatewayUserAgent(true);
  };

  const applyPreset = (
    id: ProviderPresetId,
    forcedSourceType?: ChannelSourceType,
  ) => {
    clearProbeResults();

    if (id === 'custom') {
      const targetSource = forcedSourceType ?? sourceType;
      setPresetId('custom');
      setSourceType(targetSource);
      setProviderLabel('');
      setName('');
      setBaseUrl('');
      setUpstreamModel('*');
      setProtocols(['openai-chat']);
      setTier(targetSource === 'official_payg' ? 2 : 1);
      setWeightStr('100');
      setRpmLimit('');
      setQuotaGuardPercent('');
      setChannelGroup('default');
      setLowBalanceGuardCny('');
      setOwnerMerchantId('mch_platform');
      setVisibility('public');
      setMerchantMultiplierStr('1');
      setAllowResale(true);
      setModelPatternsText('');
      setModelMapRows([]);
      setOverridesMap({});
      setHealthProbePath('');
      setHealthProbeExpectedStatus('');
      setExtraHeaders([]);
      setMaxContextTokensStr('');

      if (targetSource === 'self_hosted') {
        setAuthType('none');
        setAuthHeaderName('');
        setQuotaProbeType('none');
        setEngineType('auto');
        setConcurrencyMode('auto');
        setMinConcStr('1');
        setMaxConcStr('8');
        setKeepWarm(false);
        setSubRiskAccepted(false);
      } else if (targetSource === 'subscription_relay') {
        setAuthType('bearer');
        setAuthHeaderName('');
        setQuotaProbeType('auto');
        setEngineType('auto');
        setConcurrencyMode('manual');
        setMinConcStr('1');
        setMaxConcStr('6');
        setKeepWarm(false);
        setSubRiskAccepted(false);
        resetProtectionDefaults('balanced');
      } else {
        setAuthType('bearer');
        setAuthHeaderName('');
        setQuotaProbeType('auto');
        setEngineType('auto');
        setConcurrencyMode('manual');
        setMinConcStr('1');
        setMaxConcStr('10');
        setKeepWarm(false);
        setSubRiskAccepted(false);
      }
      return;
    }

    const found = allPresets.find((p) => p.id === id);
    if (!found) return;
    const resolvedSource = forcedSourceType ?? resolvePresetSourceType(found);
    setPresetId(found.id);
    setSourceType(resolvedSource);
    setProviderLabel(found.providerLabel);
    setName(found.name);
    const rawDefaultUrl = found.defaultBaseUrl;
    const isLoopbackDefault =
      isMerchantPortal &&
      /^https?:\/\/(127\.|localhost\b)/i.test(rawDefaultUrl.trim());
    setBaseUrl(isLoopbackDefault ? '' : rawDefaultUrl);
    setUpstreamModel(found.defaultModel);
    setProtocols([...found.defaultProtocols]);
    setTier(found.defaultTier);
    setWeightStr(String(found.defaultWeight));
    setMaxConcStr(String(found.defaultMaxConcurrency));
    setRpmLimit(found.defaultRpmLimit ? String(found.defaultRpmLimit) : '');
    setQuotaGuardPercent(
      found.defaultQuotaGuardPercent
        ? String(found.defaultQuotaGuardPercent)
        : '',
    );
    setAuthType(found.defaultAuthType);
    setAuthHeaderName('');
    setChannelGroup(found.defaultChannelGroup || 'default');
    setQuotaProbeType(
      found.defaultQuotaProbeType ??
        (resolvedSource === 'self_hosted' ? 'none' : 'auto'),
    );
    setLowBalanceGuardCny('');
    setOwnerMerchantId('mch_platform');
    setVisibility('public');
    setMerchantMultiplierStr('1');
    setAllowResale(true);
    setModelPatternsText('');
    setModelMapRows([]);
    setOverridesMap({ ...found.defaultEndpointOverrides });
    setHealthProbePath('');
    setHealthProbeExpectedStatus('');
    setExtraHeaders(
      Object.entries(found.defaultExtraHeaders).map(([key, value]) => ({
        key,
        value,
      })),
    );
    setMaxContextTokensStr('');

    if (resolvedSource === 'self_hosted') {
      const nextEngine =
        found.defaultEngineType && found.defaultEngineType !== 'cloud'
          ? found.defaultEngineType
          : found.id === 'vllm' ||
              found.id === 'sglang' ||
              found.id === 'ollama' ||
              found.id === 'llamacpp'
            ? found.id
            : 'auto';
      setEngineType(nextEngine);
      setConcurrencyMode(found.defaultConcurrencyMode ?? 'auto');
      setMinConcStr(String(found.defaultMinConcurrency ?? 1));
      setKeepWarm(found.defaultKeepWarm ?? nextEngine === 'ollama');
      setSubRiskAccepted(false);
    } else if (resolvedSource === 'subscription_relay') {
      setEngineType('auto');
      setConcurrencyMode('manual');
      setMinConcStr('1');
      setKeepWarm(false);
      setSubRiskAccepted(false);
      if (found.id !== 'magpie-plugin') {
        setMagpiePluginAccountId(null);
        setMagpiePluginMode(null);
      }
      if (!props.editing) {
        setKeyPoolMode(RELAY_POOL_PRESET_IDS.has(found.id) ? 'pool' : 'single');
      }
      resetProtectionDefaults(found.defaultProtectionPreset ?? 'balanced');
    } else {
      setEngineType('auto');
      setConcurrencyMode('manual');
      setMinConcStr('1');
      setKeepWarm(false);
      setSubRiskAccepted(false);
      if (!props.editing && found.id !== 'openai-relay') {
        setKeyPoolMode('single');
      }
    }
  };

  const handleCategoryChange = (nextSource: ChannelSourceType) => {
    if (nextSource === sourceType) return;
    setErrorMsg('');
    clearEngineInfo();

    if (props.editing) {
      setSourceType(nextSource);
      if (nextSource === 'self_hosted' && !engineType) {
        setEngineType('auto');
      }
      return;
    }

    if (presetId === 'custom') {
      setSourceType(nextSource);
      if (nextSource === 'self_hosted') {
        setAuthType('none');
        setQuotaProbeType('none');
        setEngineType('auto');
        setConcurrencyMode('auto');
        setMinConcStr('1');
        setKeepWarm(false);
        setSubRiskAccepted(false);
      } else if (nextSource === 'subscription_relay') {
        if (authType === 'none') setAuthType('bearer');
        setEngineType('auto');
        setConcurrencyMode('manual');
        setMinConcStr('1');
        setKeepWarm(false);
        setMaxContextTokensStr('');
        setSubRiskAccepted(false);
      } else {
        if (authType === 'none') setAuthType('bearer');
        setQuotaProbeType('auto');
        setEngineType('auto');
        setConcurrencyMode('manual');
        setMinConcStr('1');
        setKeepWarm(false);
        setMaxContextTokensStr('');
        setSubRiskAccepted(false);
      }
      return;
    }

    const matching = allPresets.filter(
      (p) =>
        p.id !== 'custom' &&
        !LEGACY_HIDDEN_CREATION_PRESETS.has(p.id) &&
        resolvePresetSourceType(p) === nextSource,
    );
    if (matching.length > 0) {
      applyPreset(matching[0]!.id, nextSource);
    } else {
      applyPreset('custom', nextSource);
    }
  };

  useEffect(() => {
    if (!props.open) {
      setAllowResale(true);
      setSubRiskAccepted(false);
      setKeepWarm(false);
      setMaxContextTokensStr('');
      setMagpiePluginAccountId(null);
      setMagpiePluginMode(null);
      return;
    }
    setErrorMsg('');
    clearProbeResults();
    setShowKey(false);
    setFullConfigOpen(Boolean(props.editing));

    if (props.editing) {
      const ch = props.editing;
      setMagpiePluginAccountId(ch.magpiePluginAccount?.id ?? null);
      setMagpiePluginMode(ch.magpiePluginAccount?.mode ?? null);
      const resolvedSource = inferChannelSourceType(ch);
      setPresetId(ch.providerPreset);
      setProviderLabel(ch.providerLabel);
      setName(ch.name);
      setBaseUrl(ch.baseUrl);
      setApiKey('');
      setApiKeysText('');
      setKeyPoolMode(
        (ch.apiKeyCount ?? ch.maskedApiKeys?.length ?? 0) > 1
          ? 'pool'
          : 'single',
      );
      setAuthType(ch.authType);
      setAuthHeaderName(ch.authHeaderName);
      setUpstreamModel(ch.upstreamModel || '*');
      setModelPatternsText((ch.modelPatterns ?? []).join(', '));
      setModelMapRows(
        Object.entries(ch.modelMap ?? {}).map(([source, target]) => ({
          source,
          target,
        })),
      );
      setChannelGroup(ch.channelGroup || 'default');
      setQuotaProbeType(
        ch.quotaProbeType ??
          (resolvedSource === 'self_hosted' ? 'none' : 'auto'),
      );
      setLowBalanceGuardCny(
        ch.lowBalanceGuardCny !== null && ch.lowBalanceGuardCny !== undefined
          ? String(ch.lowBalanceGuardCny)
          : '',
      );
      setProtocols([...ch.protocols]);
      setTier(ch.tier);
      setWeightStr(String(ch.weight));
      setMaxConcStr(String(ch.maxConcurrency));
      setRpmLimit(
        ch.rpmLimit !== null && ch.rpmLimit !== undefined
          ? String(ch.rpmLimit)
          : '',
      );
      setQuotaGuardPercent(
        ch.quotaGuardPercent !== null && ch.quotaGuardPercent !== undefined
          ? String(ch.quotaGuardPercent)
          : '',
      );
      setSourceType(resolvedSource);
      setOwnerMerchantId(ch.ownerMerchantId || 'mch_platform');
      setVisibility(ch.visibility ?? 'public');
      setMerchantMultiplierStr(
        ch.merchantMultiplier !== undefined && ch.merchantMultiplier !== null
          ? String(ch.merchantMultiplier)
          : '1',
      );
      setAllowResale(
        (ch.hopDepth ?? 1) >= 3 ? false : ch.allowResale !== false,
      );
      setAllowPrivateTarget(Boolean(ch.allowPrivateTarget));
      setNotes(ch.notes);
      setOverridesMap({ ...ch.endpointOverrides });
      setHealthProbePath(ch.healthProbePath ?? '');
      setHealthProbeExpectedStatus(ch.healthProbeExpectedStatus ?? '');
      setExtraHeaders(
        Object.entries(ch.extraHeaders).map(([key, value]) => ({
          key,
          value,
        })),
      );

      const chEngine =
        ch.engineType && ch.engineType !== 'cloud'
          ? ch.engineType
          : ch.providerPreset === 'vllm' ||
              ch.providerPreset === 'sglang' ||
              ch.providerPreset === 'ollama' ||
              ch.providerPreset === 'llamacpp'
            ? ch.providerPreset
            : 'auto';
      setEngineType(chEngine);
      setMaxContextTokensStr(
        ch.maxContextTokens && ch.maxContextTokens > 0
          ? String(ch.maxContextTokens)
          : '',
      );
      setConcurrencyMode(
        ch.concurrencyMode ??
          (resolvedSource === 'self_hosted' ? 'auto' : 'manual'),
      );
      setMinConcStr(String(ch.minConcurrency ?? 1));
      setKeepWarm(Boolean(ch.keepWarm));

      const pol = ch.protectionPolicy;
      const presetVal: ProtectionPreset = pol?.preset ?? 'conservative';
      const tpl =
        presetVal === 'custom'
          ? PROTECTION_TEMPLATES.conservative
          : PROTECTION_TEMPLATES[presetVal];
      setProtectionPreset(presetVal);
      setMaxActiveSessionsStr(
        String(pol?.maxActiveSessions ?? tpl.maxActiveSessions),
      );
      setMinIntervalMsStr(String(pol?.minIntervalMs ?? tpl.minIntervalMs));
      setJitterMsStr(String(pol?.jitterMs ?? tpl.jitterMs));
      setWin5hMaxReqStr(
        pol?.windows?.rolling5hMaxRequests !== null &&
          pol?.windows?.rolling5hMaxRequests !== undefined
          ? String(pol.windows.rolling5hMaxRequests)
          : '',
      );
      setWinDailyMaxReqStr(
        pol?.windows?.dailyMaxRequests !== null &&
          pol?.windows?.dailyMaxRequests !== undefined
          ? String(pol.windows.dailyMaxRequests)
          : '',
      );
      setWinWeeklyMaxCostStr(
        pol?.windows?.weeklyMaxCostCny !== null &&
          pol?.windows?.weeklyMaxCostCny !== undefined
          ? String(pol.windows.weeklyMaxCostCny)
          : '',
      );
      setSubGuardPercentStr(String(pol?.guardPercent ?? tpl.guardPercent));
      setQuietHoursText(pol?.quietHoursBeijing ?? '');
      setStripGatewayUserAgent(pol?.stripGatewayUserAgent !== false);
      const hasCustomWindowsOrQuiet = Boolean(
        presetVal === 'custom' ||
          pol?.windows?.rolling5hMaxRequests ||
          pol?.windows?.dailyMaxRequests ||
          pol?.windows?.weeklyMaxCostCny ||
          pol?.quietHoursBeijing ||
          pol?.stripGatewayUserAgent === false,
      );
      setProtectionDetailsOpen(hasCustomWindowsOrQuiet);
      setSubRiskAccepted(
        resolvedSource === 'subscription_relay' ||
          Boolean(ch.riskAcknowledged) ||
          Boolean(ch.riskAcknowledgedAt),
      );

      const hasAdv =
        (ch.authType !== 'bearer' && ch.authType !== 'none') ||
        Object.keys(ch.endpointOverrides).length > 0 ||
        Object.keys(ch.extraHeaders).length > 0 ||
        Boolean(ch.healthProbePath) ||
        Boolean(ch.healthProbeExpectedStatus) ||
        Boolean(ch.notes);
      setAdvancedOpen(hasAdv);
    } else {
      setApiKey('');
      setApiKeysText('');
      setKeyPoolMode('single');
      setModelPatternsText('');
      setNotes('');
      setAdvancedOpen(false);
      setAllowResale(true);
      setSubRiskAccepted(false);
      setKeepWarm(false);
      setMaxContextTokensStr('');
      setEngineType('auto');
      setMinConcStr('1');
      resetProtectionDefaults('conservative');
      const initialOfficial =
        allPresets.find(
          (p) =>
            p.id !== 'custom' &&
            resolvePresetSourceType(p) === 'official_payg',
        )?.id ?? 'deepseek-official';
      applyPreset(initialOfficial, 'official_payg');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, props.editing, props.portalMode, props.merchantId]);

  useEffect(() => {
    if (single || !props.open || isMerchantPortal) return;
    if (props.merchants && props.merchants.length > 0) return;
    let active = true;
    void api
      .listMerchants()
      .then((res) => {
        if (active && Array.isArray(res.merchants)) {
          setFetchedMerchants(res.merchants);
        }
      })
      .catch(() => {
        // Fallback to mch_platform if merchants endpoint is unavailable
      });
    return () => {
      active = false;
    };
  }, [single, props.open, props.merchants, isMerchantPortal]);

  const merchantOptions = useMemo(
    () =>
      buildMerchantSelectOptions({
        propMerchants: props.merchants,
        fetchedMerchants,
        ownerMerchantId,
      }),
    [props.merchants, fetchedMerchants, ownerMerchantId],
  );

  const toggleProtocol = (proto: ChannelProtocol) => {
    setProtocols((prev) =>
      prev.includes(proto)
        ? prev.length > 1
          ? prev.filter((p) => p !== proto)
          : prev
        : [...prev, proto],
    );
  };

  const needsSubRiskCheck =
    !isEditingResale &&
    sourceType === 'subscription_relay' &&
    (!props.editing ||
      (!props.editing.riskAcknowledged &&
        !props.editing.riskAcknowledgedAt &&
        inferChannelSourceType(props.editing) !== 'subscription_relay'));

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    const shouldTestAfterSave = submitTestRef.current && !props.editing;
    submitTestRef.current = false;

    const built = buildAndValidateChannelSubmission({
      editing: props.editing,
      isMerchantPortal,
      isEditingResale,
      resaleMaxHopReached,
      allPresets,
      presetId,
      providerLabel,
      name,
      baseUrl,
      apiKey,
      keyPoolMode,
      apiKeysText,
      authType,
      authHeaderName,
      upstreamModel,
      modelPatternsText,
      modelMapRows,
      channelGroup,
      quotaProbeType,
      lowBalanceGuardCny,
      protocols,
      tier,
      weightStr,
      maxConcStr,
      rpmLimit,
      quotaGuardPercent,
      sourceType,
      ownerMerchantId,
      visibility,
      merchantMultiplierStr,
      allowResale: !single && allowResale,
      notes,
      engineType,
      maxContextTokensStr,
      concurrencyMode,
      minConcStr,
      keepWarm,
      allowPrivateTarget,
      subRiskAccepted,
      protectionPreset,
      maxActiveSessionsStr,
      minIntervalMsStr,
      jitterMsStr,
      win5hMaxReqStr,
      winDailyMaxReqStr,
      winWeeklyMaxCostStr,
      subGuardPercentStr,
      quietHoursText,
      stripGatewayUserAgent,
      overridesMap,
      healthProbePath,
      healthProbeExpectedStatus,
      extraHeaders,
      magpiePluginAccountId,
      magpiePluginMode,
    });

    if (!built.ok) {
      setErrorMsg(built.error);
      if (built.toastInfo) {
        props.onToast(built.toastInfo, 'info');
      }
      return;
    }

    setSaving(true);
    try {
      if (built.mode === 'resale' && props.editing) {
        if (isMerchantPortal) {
          await api.updateMyMerchantChannel(
            props.editing.id,
            built.resalePayload,
            props.merchantId,
          );
        } else {
          await api.updateChannel(props.editing.id, built.resalePayload);
        }
        props.onSaved('转卖渠道配置已更新');
        props.onClose();
        return;
      }

      if (built.mode === 'standard') {
        const { payload } = built;
        let createdId: string | null = null;
        let savedMsg = '';
        if (isMerchantPortal) {
          const merchantPayload = { ...payload };
          delete merchantPayload.ownerMerchantId;
          if (props.editing) {
            await api.updateMyMerchantChannel(
              props.editing.id,
              merchantPayload,
              props.merchantId,
            );
            savedMsg = '渠道配置已更新';
          } else {
            const created = await api.createMyMerchantChannel(
              merchantPayload,
              props.merchantId,
            );
            createdId = created.channel.id;
            savedMsg = '已上架新渠道';
          }
        } else if (props.editing) {
          await api.updateChannel(props.editing.id, payload);
          savedMsg = '渠道配置已更新';
        } else {
          const created = await api.createChannel(payload);
          createdId = created.channel.id;
          savedMsg = '已添加新渠道';
        }

        if (shouldTestAfterSave && createdId) {
          try {
            const test = isMerchantPortal
              ? await api.testMyMerchantChannel(createdId, props.merchantId)
              : await api.testChannel(createdId);
            savedMsg = test.ok
              ? `已添加 ${name.trim()}，测活通过 (${test.latencyMs}ms)`
              : `已添加 ${name.trim()}，但测活未通过：${
                  test.error || `HTTP ${test.statusCode}`
                }`;
            props.onSaved(savedMsg, test.ok ? 'success' : 'error');
          } catch (err) {
            props.onSaved(
              `已添加 ${name.trim()}，但测活请求失败：${
                err instanceof Error ? err.message : '未知错误'
              }`,
              'error',
            );
          }
        } else {
          props.onSaved(savedMsg);
        }
        props.onClose();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const showCloudQuotaControls =
    sourceType === 'official_payg' || sourceType === 'subscription_relay';

  const showOfficialWaterlineGuard =
    showCloudQuotaControls &&
    (quotaProbeType === 'opencode-go' ||
      (quotaProbeType === 'auto' &&
        isOpenCodeChannel({
          providerPreset: presetId,
          baseUrl,
        })));

  const isPassthrough =
    upstreamModel.trim() === '' || upstreamModel.trim() === '*';

  const protectionSummaryLine = useMemo(
    () =>
      buildProtectionSummaryLine({
        maxActiveSessionsStr,
        minIntervalMsStr,
        jitterMsStr,
        subGuardPercentStr,
        quietHoursText,
      }),
    [
      maxActiveSessionsStr,
      minIntervalMsStr,
      jitterMsStr,
      subGuardPercentStr,
      quietHoursText,
    ],
  );

  const submitBlockedByRisk = needsSubRiskCheck && !subRiskAccepted;

  const sheetTitle = resolveChannelSheetTitle({
    isEditingResale,
    editing: props.editing,
    isMerchantPortal,
  });

  const sheetNavItems = useMemo(
    () =>
      buildChannelSheetNavItems({
        isEditingResale,
        showQuickForm,
        sourceType,
        isEditing: Boolean(props.editing),
        isMerchantPortal,
      }),
    [
      isEditingResale,
      showQuickForm,
      sourceType,
      props.editing,
      isMerchantPortal,
    ],
  );

  const scrollToSection = (sectionId: string) => {
    setActiveSection(sectionId);
    if (sectionId === 'advanced' && !advancedOpen) {
      setAdvancedOpen(true);
    }
    if (typeof document !== 'undefined') {
      const target = document.getElementById(`ch-sec-${sectionId}`);
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <SheetDrawer
      open={props.open}
      title={sheetTitle}
      subtitle={
        props.editing
          ? `渠道 ID · ${props.editing.id}`
          : showQuickForm
            ? '选好服务商并填入 Key 即可；模型与路由已按预设配好'
            : '配置上游接入地址、鉴权密钥、模型映射与路由权重'
      }
      size="xl"
      onClose={props.onClose}
      navItems={sheetNavItems}
      activeNavId={activeSection}
      onSelectNav={scrollToSection}
      footer={
        <>
          <span className="sheet-footer-meta">
            {errorMsg ? (
              <span style={{ color: 'var(--danger-text)' }}>{errorMsg}</span>
            ) : showQuickForm ? (
              '保存后自动跑一次测活'
            ) : (
              '修改后即时生效于路由调度'
            )}
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={props.onClose}
            disabled={saving}
          >
            取消
          </button>
          {!props.editing && (
            <button
              type="submit"
              form="channel-sheet-form"
              className="btn btn-secondary"
              onClick={() => {
                submitTestRef.current = false;
              }}
              disabled={saving || submitBlockedByRisk}
              title={
                submitBlockedByRisk
                  ? '请先勾选上方订阅转发风控风险确认'
                  : undefined
              }
            >
              仅保存
            </button>
          )}
          <button
            type="submit"
            form="channel-sheet-form"
            className="btn btn-primary"
            onClick={() => {
              submitTestRef.current = Boolean(!props.editing);
            }}
            disabled={saving || submitBlockedByRisk}
            title={
              submitBlockedByRisk
                ? '请先勾选上方订阅转发风控风险确认'
                : undefined
            }
          >
            {saving && <span className="spinner" />}
            {props.editing
              ? '保存修改'
              : saving
                ? '保存中…'
                : '保存并测试'}
          </button>
        </>
      }
    >
      <form id="channel-sheet-form" onSubmit={handleSubmit}>
        {isEditingResale && props.editing ? (
          <ChannelResaleFields
            editing={props.editing}
            isMerchantPortal={isMerchantPortal}
            resaleMaxHopReached={resaleMaxHopReached}
            featureFlags={props.featureFlags}
            merchantOptions={merchantOptions}
            name={name}
            onNameChange={setName}
            merchantMultiplierStr={merchantMultiplierStr}
            onMerchantMultiplierChange={setMerchantMultiplierStr}
            visibility={visibility}
            onVisibilityChange={setVisibility}
            ownerMerchantId={ownerMerchantId}
            onOwnerMerchantIdChange={setOwnerMerchantId}
            modelPatternsText={modelPatternsText}
            onModelPatternsTextChange={setModelPatternsText}
            tier={tier}
            onTierChange={setTier}
            weightStr={weightStr}
            onWeightStrChange={setWeightStr}
            channelGroup={channelGroup}
            onChannelGroupChange={setChannelGroup}
            allowResale={allowResale}
            onAllowResaleChange={setAllowResale}
            notes={notes}
            onNotesChange={setNotes}
          />
        ) : (
          <>
            <div id="ch-sec-basic" className="sheet-section">
              <ChannelBasicFields
                editing={props.editing}
                isMerchantPortal={isMerchantPortal}
                sourceType={sourceType}
                onCategoryChange={handleCategoryChange}
                presetId={presetId}
                categoryPresets={categoryPresets}
                onApplyPreset={applyPreset}
                providerLabel={providerLabel}
                onProviderLabelChange={setProviderLabel}
                name={name}
                onNameChange={setName}
                baseUrl={baseUrl}
                onBaseUrlChange={setBaseUrl}
                detectingEngine={detectingEngine}
                detectedBannerText={detectedBannerText}
                onDetectEngine={() => void handleDetectEngine()}
                authType={authType}
                onToggleAuthNone={() =>
                  setAuthType((prev) => (prev === 'none' ? 'bearer' : 'none'))
                }
                apiKey={apiKey}
                onApiKeyChange={setApiKey}
                showKey={showKey}
                onToggleShowKey={() => setShowKey((v) => !v)}
              />

              {!isMerchantPortal &&
                ((sourceType === 'subscription_relay' &&
                  presetId === 'magpie-plugin') ||
                  Boolean(magpiePluginAccountId)) && (
                  <ChannelMagpiePluginPanel
                    selectedAccountId={magpiePluginAccountId}
                    initialMode={magpiePluginMode ?? 'native'}
                    onSelectSubscription={(picked) => {
                      setMagpiePluginAccountId(picked.account.id);
                      setMagpiePluginMode(picked.account.mode);
                      if (
                        !picked.isLocalBridge &&
                        sourceType === 'self_hosted'
                      ) {
                        setSourceType('subscription_relay');
                        setPresetId('magpie-plugin');
                      }
                      setName(picked.suggestedName);
                      setProviderLabel(picked.suggestedProviderLabel);
                      setBaseUrl(picked.suggestedBaseUrl);
                      setAuthType('none');
                      setAllowPrivateTarget(picked.isLocalBridge);
                      setUpstreamModel('*');
                      if (picked.isLocalBridge && picked.account.providerId) {
                        setModelPatternsText(`${picked.account.providerId}/*`);
                      } else if (picked.suggestedModels.length > 0) {
                        setModelPatternsText(
                          picked.suggestedModels.slice(0, 20).join(', '),
                        );
                      } else {
                        setModelPatternsText('');
                      }
                      if (errorMsg) setErrorMsg('');
                    }}
                    onClearSelection={() => {
                      setMagpiePluginAccountId(null);
                      setMagpiePluginMode(null);
                    }}
                    onToast={props.onToast}
                  />
                )}

              <div className="form-grid">
                <ChannelIdentityAndEndpointFields
                  editing={props.editing}
                  isMerchantPortal={isMerchantPortal}
                  sourceType={sourceType}
                  presetId={presetId}
                  providerLabel={providerLabel}
                  onProviderLabelChange={setProviderLabel}
                  name={name}
                  onNameChange={setName}
                  baseUrl={baseUrl}
                  onBaseUrlChange={setBaseUrl}
                  detectingEngine={detectingEngine}
                  detectedBannerText={detectedBannerText}
                  onDetectEngine={() => void handleDetectEngine()}
                  authType={authType}
                  onToggleAuthNone={() =>
                    setAuthType((prev) => (prev === 'none' ? 'bearer' : 'none'))
                  }
                  apiKey={apiKey}
                  onApiKeyChange={setApiKey}
                  showKey={showKey}
                  onToggleShowKey={() => setShowKey((v) => !v)}
                  keyPoolMode={keyPoolMode}
                  onKeyPoolModeChange={setKeyPoolMode}
                  apiKeysText={apiKeysText}
                  onApiKeysTextChange={setApiKeysText}
                  quotaProbeType={quotaProbeType}
                  probingQuota={probingQuota}
                  probedQuota={probedQuota}
                  onProbeQuota={() => void handleProbeQuota()}
                />
              </div>
            </div>

            {showQuickForm && (
              <div id="ch-sec-quick-model" className="sheet-section">
                {sourceType === 'self_hosted' && !isMerchantPortal && (
                  <div
                    className="form-toggle-row"
                    style={{ marginBottom: 16 }}
                  >
                    <div>
                      <span className="form-label" style={{ margin: 0 }}>
                        允许访问本机 / 内网地址
                      </span>
                      <div className="quick-channel-meta">
                        平台自营自建引擎常用；公网地址保持关闭。
                      </div>
                    </div>
                    <ToggleSwitch
                      checked={allowPrivateTarget}
                      onChange={setAllowPrivateTarget}
                      ariaLabel="允许访问本机或内网地址"
                    />
                  </div>
                )}

                <ChannelQuickModelField
                  defaultModel={quickDefaultModel}
                  upstreamModel={upstreamModel}
                  modelPatternsText={modelPatternsText}
                  probedModels={probedModels}
                  probing={probing}
                  canProbe={quickCanProbe}
                  probeHint={quickProbeHint}
                  onProbeModels={() => void handleProbeModels()}
                  onSelectModel={(model) => {
                    setUpstreamModel(model);
                    setModelPatternsText('');
                  }}
                />

                <div className="quick-channel-advanced">
                  <div>
                    <div className="quick-channel-advanced-title">
                      其余参数已按预设配好
                    </div>
                    <div className="quick-channel-advanced-meta">
                      {quickSummaryItems.join(' · ')}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setFullConfigOpen(true)}
                  >
                    <SlidersHorizontal size={14} strokeWidth={1.7} />
                    高级设置
                    <ChevronRight size={14} strokeWidth={1.7} />
                  </button>
                </div>
              </div>
            )}

            {!showQuickForm && (
              <>
                {isQuickCreate && (
                  <div
                    className="quick-channel-advanced"
                    style={{ marginTop: 18 }}
                  >
                    <div>
                      <div className="quick-channel-advanced-title">
                        完整配置
                      </div>
                      <div className="quick-channel-advanced-meta">
                        优先级、路由匹配、模型映射、并发与协议路径
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        setFullConfigOpen(false);
                        setActiveSection('basic');
                        if (typeof document !== 'undefined') {
                          document
                            .getElementById('ch-sec-basic')
                            ?.scrollIntoView({
                              behavior: 'smooth',
                              block: 'start',
                            });
                        }
                      }}
                    >
                      <ChevronDown size={14} strokeWidth={1.7} />
                      收起
                    </button>
                  </div>
                )}

                <div id="ch-sec-models" className="sheet-section form-grid">
                  <ChannelModelsPrimaryField
                    sourceType={sourceType}
                    upstreamModel={upstreamModel}
                    onUpstreamModelChange={setUpstreamModel}
                    isPassthrough={isPassthrough}
                    probing={probing}
                    onProbeModels={() => void handleProbeModels()}
                    probedModels={probedModels}
                    filteredModels={filteredModels}
                    probedModelDetails={probedModelDetails}
                    modelFilter={modelFilter}
                    onModelFilterChange={setModelFilter}
                    onAutoFillMaxContextTokens={setMaxContextTokensStr}
                  />

                  <ChannelModelRoutingFields
                    modelPatternsText={modelPatternsText}
                    onModelPatternsTextChange={setModelPatternsText}
                    modelMapRows={modelMapRows}
                    setModelMapRows={setModelMapRows}
                  />
                </div>

                {(sourceType === 'self_hosted' ||
                  sourceType === 'subscription_relay') && (
                  <div id="ch-sec-special" className="sheet-section form-grid">
                    {sourceType === 'self_hosted' && (
                      <ChannelSelfHostedSection
                        isMerchantPortal={isMerchantPortal}
                        ownerMerchantId={ownerMerchantId}
                        engineType={engineType}
                        onEngineTypeChange={setEngineType}
                        concurrencyMode={concurrencyMode}
                        onConcurrencyModeChange={setConcurrencyMode}
                        minConcStr={minConcStr}
                        onMinConcStrChange={setMinConcStr}
                        maxConcStr={maxConcStr}
                        onMaxConcStrChange={setMaxConcStr}
                        maxContextTokensStr={maxContextTokensStr}
                        onMaxContextTokensStrChange={setMaxContextTokensStr}
                        keepWarm={keepWarm}
                        onKeepWarmChange={setKeepWarm}
                        allowPrivateTarget={allowPrivateTarget}
                        onAllowPrivateTargetChange={setAllowPrivateTarget}
                      />
                    )}

                    {sourceType === 'subscription_relay' && (
                      <ChannelProtectionSection
                        protectionPreset={protectionPreset}
                        onApplyPresetTemplate={applyProtectionPresetTemplate}
                        protectionSummaryLine={protectionSummaryLine}
                        protectionDetailsOpen={protectionDetailsOpen}
                        onToggleDetailsOpen={() =>
                          setProtectionDetailsOpen((v) => !v)
                        }
                        maxActiveSessionsStr={maxActiveSessionsStr}
                        onMaxActiveSessionsChange={(val) => {
                          setMaxActiveSessionsStr(val);
                          setProtectionPreset('custom');
                        }}
                        subGuardPercentStr={subGuardPercentStr}
                        onSubGuardPercentChange={(val) => {
                          setSubGuardPercentStr(val);
                          setProtectionPreset('custom');
                        }}
                        minIntervalMsStr={minIntervalMsStr}
                        onMinIntervalMsChange={(val) => {
                          setMinIntervalMsStr(val);
                          setProtectionPreset('custom');
                        }}
                        jitterMsStr={jitterMsStr}
                        onJitterMsChange={(val) => {
                          setJitterMsStr(val);
                          setProtectionPreset('custom');
                        }}
                        win5hMaxReqStr={win5hMaxReqStr}
                        onWin5hMaxReqChange={setWin5hMaxReqStr}
                        winDailyMaxReqStr={winDailyMaxReqStr}
                        onWinDailyMaxReqChange={setWinDailyMaxReqStr}
                        winWeeklyMaxCostStr={winWeeklyMaxCostStr}
                        onWinWeeklyMaxCostChange={setWinWeeklyMaxCostStr}
                        quietHoursText={quietHoursText}
                        onQuietHoursChange={setQuietHoursText}
                        stripGatewayUserAgent={stripGatewayUserAgent}
                        onStripGatewayUserAgentChange={setStripGatewayUserAgent}
                      />
                    )}
                  </div>
                )}

                <div id="ch-sec-routing" className="sheet-section form-grid">
                  <ChannelRoutingAndMarketSection
                    sourceType={sourceType}
                    isMerchantPortal={isMerchantPortal}
                    featureFlags={props.featureFlags}
                    merchantOptions={merchantOptions}
                    channelGroup={channelGroup}
                    onChannelGroupChange={setChannelGroup}
                    protocols={protocols}
                    onToggleProtocol={toggleProtocol}
                    tier={tier}
                    onTierChange={setTier}
                    rpmLimit={rpmLimit}
                    onRpmLimitChange={setRpmLimit}
                    maxConcStr={maxConcStr}
                    onMaxConcStrChange={setMaxConcStr}
                    weightStr={weightStr}
                    onWeightStrChange={setWeightStr}
                    showCloudQuotaControls={showCloudQuotaControls}
                    showOfficialWaterlineGuard={showOfficialWaterlineGuard}
                    quotaProbeType={quotaProbeType}
                    onQuotaProbeTypeChange={setQuotaProbeType}
                    lowBalanceGuardCny={lowBalanceGuardCny}
                    onLowBalanceGuardCnyChange={setLowBalanceGuardCny}
                    quotaGuardPercent={quotaGuardPercent}
                    onQuotaGuardPercentChange={setQuotaGuardPercent}
                    ownerMerchantId={ownerMerchantId}
                    onOwnerMerchantIdChange={setOwnerMerchantId}
                    visibility={visibility}
                    onVisibilityChange={setVisibility}
                    merchantMultiplierStr={merchantMultiplierStr}
                    onMerchantMultiplierChange={setMerchantMultiplierStr}
                    allowResale={allowResale}
                    onAllowResaleChange={setAllowResale}
                  />
                </div>

                <div id="ch-sec-advanced" className="sheet-section">
                  <ChannelAdvancedSection
                    advancedOpen={advancedOpen}
                    onToggleAdvancedOpen={() => setAdvancedOpen((v) => !v)}
                    authType={authType}
                    onAuthTypeChange={setAuthType}
                    authHeaderName={authHeaderName}
                    onAuthHeaderNameChange={setAuthHeaderName}
                    showCloudQuotaControls={showCloudQuotaControls}
                    sourceType={sourceType}
                    quotaProbeType={quotaProbeType}
                    onQuotaProbeTypeChange={setQuotaProbeType}
                    protocols={protocols}
                    overridesMap={overridesMap}
                    onOverrideChange={(key, val) =>
                      setOverridesMap((prev) => ({ ...prev, [key]: val }))
                    }
                    healthProbePath={healthProbePath}
                    onHealthProbePathChange={setHealthProbePath}
                    healthProbeExpectedStatus={healthProbeExpectedStatus}
                    onHealthProbeExpectedStatusChange={setHealthProbeExpectedStatus}
                    extraHeaders={extraHeaders}
                    setExtraHeaders={setExtraHeaders}
                    notes={notes}
                    onNotesChange={setNotes}
                    channelId={props.editing?.id ?? null}
                    baseUrl={baseUrl}
                    apiKey={apiKey}
                    providerPreset={presetId}
                  />
                </div>

                {props.editing && !isMerchantPortal && (
                  <div id="ch-sec-media" className="sheet-section">
                    <ChannelMediaSection
                      channelId={props.editing.id}
                      providerPreset={presetId}
                      defaultModel={upstreamModel}
                      onToast={props.onToast}
                    />
                  </div>
                )}
              </>
            )}

            {needsSubRiskCheck && (
              <ChannelSubRiskConfirm
                checked={subRiskAccepted}
                onChange={(checked) => {
                  setSubRiskAccepted(checked);
                  if (checked && errorMsg) setErrorMsg('');
                }}
              />
            )}
          </>
        )}

        {errorMsg && (
          <div className="field-error" style={{ marginTop: 12 }}>
            {errorMsg}
          </div>
        )}
      </form>
    </SheetDrawer>
  );
}
