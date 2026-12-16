import type { ChannelSourceType } from '../api/channel-types';

export interface KeyGuardrailPresetLimits {
  dailyCostCredits: number | null;
  dailyCostSoftLimitCny: number | null;
  totalCostCredits: number | null;
  totalCostLimitCny: number | null;
  rpmLimit: number | null;
  tpmLimit: number | null;
  maxConcurrency: number | null;
  allowedSourceTypes: ChannelSourceType[];
  expiryDays: number | null;
}

export interface KeyGuardrailPreset {
  id: string;
  name: string;
  badge: string;
  scenario: string;
  suggestedKeyNamePrefix: string;
  recommendedLimits: KeyGuardrailPresetLimits;
  microcopy: string;
}

export interface ChecklistStepCopy {
  id: 'step_credits_ready' | 'step_mint_key' | 'step_first_call';
  order: number;
  title: string;
  description: string;
  doneDescription: string;
  ctaLabel: string;
  secondaryCtaLabel?: string;
  doneLabel: string;
  actionType: 'open_redeem_modal' | 'open_create_key_modal' | 'navigate_keys';
}

export interface StatusHealthTierMeta {
  id: 'fast' | 'normal' | 'crowded' | 'maintenance';
  label: string;
  tone: 'success' | 'accent' | 'warn' | 'danger';
  criteriaNote: string;
  tooltip: string;
}

export interface ErrorNextAction {
  label: string;
  actionType: 'navigate_tab' | 'open_path' | 'tip';
  targetTab?: 'overview' | 'models' | 'keys' | 'logs' | 'billing' | 'settings';
  targetPath?: string;
  detail?: string;
}

export interface ErrorMappingEntry {
  id: string;
  category: string;
  httpStatus: number;
  errorType: string;
  matchPatterns: string[];
  scenario: string;
  plainExplanation: string;
  nextActions: ErrorNextAction[];
}

export interface FaqEntry {
  id: string;
  category: string;
  question: string;
  summary: string;
  answerMarkdown: string;
  relatedTab?: 'overview' | 'models' | 'keys' | 'logs' | 'billing' | 'settings';
  tags: string[];
}

export interface LogErrorGuide {
  code?: string;
  title: string;
  explanation: string;
  actions: string[];
  matchedMapping?: ErrorMappingEntry;
}

export const KEY_GUARDRAIL_PRESETS: KeyGuardrailPreset[] = [
  {
    id: 'preset_claude_code_daily',
    name: 'Claude Code 日常编码防跑飞',
    badge: '编码推荐',
    scenario:
      '日常终端写代码、改仓库、连续多轮 Agent 调试，防工具调用死循环烧光钱包',
    suggestedKeyNamePrefix: 'ClaudeCode-日常',
    recommendedLimits: {
      dailyCostCredits: 500,
      dailyCostSoftLimitCny: 5,
      totalCostCredits: 5000,
      totalCostLimitCny: 50,
      rpmLimit: 30,
      tpmLimit: 120000,
      maxConcurrency: 4,
      allowedSourceTypes: [
        'official_payg',
        'self_hosted',
        'subscription_relay',
      ],
      expiryDays: 90,
    },
    microcopy:
      '已预设每日 500 积分熔断线与 30 RPM 限流。哪怕 Agent 卡死循环重试，最多止损当日预算，绝不刷空主钱包。',
  },
  {
    id: 'preset_lightweight_chat',
    name: '轻量日常对话',
    badge: '新手稳妥',
    scenario: 'Cherry Studio、日常翻译、写作问答与偶尔试跑模型',
    suggestedKeyNamePrefix: 'CherryStudio-日常',
    recommendedLimits: {
      dailyCostCredits: 100,
      dailyCostSoftLimitCny: 1,
      totalCostCredits: 1000,
      totalCostLimitCny: 10,
      rpmLimit: 15,
      tpmLimit: 60000,
      maxConcurrency: 2,
      allowedSourceTypes: [
        'official_payg',
        'self_hosted',
        'subscription_relay',
      ],
      expiryDays: 90,
    },
    microcopy:
      '每日 100 积分软熔断 + 低并发护栏，足够日常几十轮问答，适合发给朋友体验或绑在桌面聊天端。',
  },
  {
    id: 'preset_automation_team',
    name: '自动化脚本 / 团队并发',
    badge: '高稳态',
    scenario:
      '批处理脚本、CI 评测、Cursor/Codex 多任务并发（自动排除订阅转发错峰延迟）',
    suggestedKeyNamePrefix: 'Script-高并发',
    recommendedLimits: {
      dailyCostCredits: 2000,
      dailyCostSoftLimitCny: 20,
      totalCostCredits: null,
      totalCostLimitCny: null,
      rpmLimit: 60,
      tpmLimit: 300000,
      maxConcurrency: 8,
      allowedSourceTypes: ['official_payg', 'self_hosted'],
      expiryDays: 30,
    },
    microcopy:
      '自动锁定「拒用订阅转发」，消除拟人错峰等待，提供 60 RPM 与 8 并发通道并设 2,000 积分日封顶兜底。',
  },
];

export const ONBOARDING_CHECKLIST_COPY = {
  headerTitle: '3 分钟起飞清单',
  headerSubtitle: '完成以下 3 步即可接通主力客户端，完成后将自动收起。',
  dismissLabel: '暂不需要，收起清单',
  completionBanner: {
    title: '起飞完成，一切已就绪',
    subtitle:
      '你的钱包、子 Key 与首条调用均已跑通。顺着同一会话继续聊可享最高 50× 前缀缓存优惠。',
    dismissButton: '收起清单',
  },
  steps: [
    {
      id: 'step_credits_ready',
      order: 1,
      title: '确认体验积分到账',
      description:
        '默认 100 积分 = ¥1。注册邀请码自带的体验金会自动入账；如需续充，粘贴卡密秒到账。',
      doneDescription: '钱包已有可用积分，随时可以开始调用。',
      ctaLabel: '去兑换积分',
      doneLabel: '已完成',
      actionType: 'open_redeem_modal',
    },
    {
      id: 'step_mint_key',
      order: 2,
      title: '签发首把带防跑飞保护的子 Key',
      description:
        '建议套用「日常编码防跑飞」预设，10 秒拿到 fs-sk-... 密钥并自动填入接入命令。',
      doneDescription: '已签发个人子 Key，建议按设备或工具分开管理。',
      ctaLabel: '一键签发子 Key',
      doneLabel: '已签发',
      actionType: 'open_create_key_modal',
    },
    {
      id: 'step_first_call',
      order: 3,
      title: '复制接入命令或在线试聊第一句',
      description:
        '在终端粘贴一行配置命令（macOS / Linux / Windows 均支持），或直接在试玩台发出首条消息验活。',
      doneDescription: '已记录到首次成功调用，主链路畅通无阻。',
      ctaLabel: '去一键接入',
      secondaryCtaLabel: '在线试玩一句',
      doneLabel: '已跑通',
      actionType: 'navigate_keys',
    },
  ] as ChecklistStepCopy[],
};

export const STATUS_PAGE_COPY = {
  pageTitle: '实时服务状态',
  pageSubtitle:
    '全站脱敏路由遥测、模型首字延迟与指纹验真晴雨表（无需登录即可查看）',
  overallSummary: {
    allHealthy: '全站线路平稳运行',
    partialDegraded: '部分模型存在上游波动，已自动切源保通',
    maintenance: '站点正在执行计划维护，请关注下方公告',
  },
  healthTiers: [
    {
      id: 'fast',
      label: '极速',
      tone: 'success',
      criteriaNote: '近 24h 可用率 ≥ 98% 且中位首字延迟 ≤ 1200ms',
      tooltip: '通道充裕、首字响应极快，推荐用于交互式编码与对话。',
    },
    {
      id: 'normal',
      label: '正常',
      tone: 'accent',
      criteriaNote: '近 24h 可用率 ≥ 95% 且中位首字延迟 ≤ 3000ms',
      tooltip: '服务运行平稳，可正常承载日常对话与脚本请求。',
    },
    {
      id: 'crowded',
      label: '拥挤',
      tone: 'warn',
      criteriaNote: '上游触发高并发排队或偶发 429 切源重试',
      tooltip:
        '当前时段上游负载偏高，网关正在自动避让慢节点，也可尝试切换同系列备选模型。',
    },
    {
      id: 'maintenance',
      label: '维护',
      tone: 'danger',
      criteriaNote: '所有候选上游处于隔离、冷却或手动下线状态',
      tooltip:
        '该模型暂时不可用，若你配置了 auto/* 虚拟路由组将自动降级至备选模型。',
    },
  ] as StatusHealthTierMeta[],
  modelDialBadge: {
    verifiedLabel: '指纹验真通过',
    closeLabel: '版本相近待复核',
    untestedLabel: '暂未抽检',
    hoverTitle: 'ModelDial 同源防掺水检测',
    hoverExplanation:
      '基于 17 系列 82 型号开源指纹基准库对上游响应特征与吐字速率做独立比对，确认未被偷换为低配小模型或长对话降智。',
  },
  emptyStates: {
    noPublicModels:
      '当前暂无公开展示的模型状态，持有子 Key 的用户可前往 /quota 查询专属线路状态。',
    loadingText: '正在汇总结算近 24 小时遥测与健康探针数据…',
    errorText: '状态数据暂时拉取失败，请稍后刷新重试。',
  },
  disclaimer:
    '状态数据基于过去 24 小时全站脱敏请求与定时健康探针自动统计，已自动剔除客户端参数错误（4xx）。实际首字延迟受本地网络与上下文长度影响，仅供参考。',
  footerCta: {
    quotaLookupLabel: '已有子 Key？去 /quota 查专属池余量',
    loginLabel: '登录工作台',
  },
};

export const BILLING_SAVINGS_COPY = {
  cacheSavingsCard: {
    title: '缓存省钱实绩',
    heroTemplate: '近 {days} 天 50× 缓存为您省下 {savedCredits}（约 {savedCny}）',
    sublineTemplate:
      '累计命中缓存读取 {cacheReadTokens} Tokens，相当于多聊约 {equivalentTurns} 轮常规长对话',
    zeroStateText:
      '连续对话暂未积累缓存命中。提示：同一编码任务顺着往下聊、少用 /clear，可稳吃最高 50 倍缓存读折扣。',
    tipText: '会话粘性路由正持续为您锁住热缓存节点。',
  },
  bpeShieldCard: {
    title: 'BPE 实测防虚报盾牌',
    heroTemplate:
      '累计实测校准拦截虚报水分 {savedTokens} Tokens（已保住 {savedCredits}）',
    activeBadge: '本地纯 JS BPE 逐笔核验开启中 · 原文零落盘',
    zeroStateText:
      '当前所有上游 Token 账单均与平台本地实测吻合，暂未发现虚报。',
  },
  offPeakCard: {
    title: '谷时 5 折实绩',
    heroTemplate: '北京时间 00:30–08:30 谷时调用已为您额外减免 {offPeakSavedCredits}',
    zeroStateText:
      '北京时间 00:30–08:30 使用带「谷时 5 折」标记的模型自动半价。',
  },
  logDetailDrawer: {
    drawerTitle: '单笔计费透视',
    inputCostLabel: '常规输入计费',
    cacheReadCostLabel: '缓存命中读取（省钱大头）',
    cacheWriteCostLabel: '缓存写入计费',
    outputCostLabel: '模型生成输出',
    resolvedModelLabel: '实际路由模型（别名解析）',
    multiplierLabel: '生效倍率',
    offPeakTag: '已享谷时 5 折',
    bpeClampedTag: '已按平台实测结算（拦截上游虚报）',
    zeroRawContentNote:
      '隐私承诺：网关仅保存脱敏后的 Token 计数与计费分录，绝不落盘你的对话原文。',
  },
};

export const CHERRY_STUDIO_SETUP_GUIDE = {
  providerType: 'OpenAI（兼容协议）',
  urlTip:
    '注意：Cherry Studio 会自动补全 /v1，API 地址请直接填网关根域名（不带 /v1），确认输入框下方预览地址只有一层 /v1/chat/completions 即可避免 404。',
  steps: [
    '打开 Cherry Studio → 设置 → 模型服务 → 添加自定义服务商（提供商类型选 OpenAI）。',
    '将下方「API 地址（不含 /v1）」与「API 密钥」一键复制填入对应输入框。',
    '点击「管理」添加下方推荐模型 ID，点击「检查」按钮验证连通性即可开始对话。',
  ],
};

export const DEFAULT_ERROR_MAPPINGS: ErrorMappingEntry[] = [
  {
    id: 'err_invalid_api_key',
    category: '鉴权与密钥',
    httpStatus: 401,
    errorType: 'authentication_error',
    matchPatterns: [
      'Invalid API key',
      'API key is disabled',
      'Missing API key',
    ],
    scenario: '子 Key 无效、被停用或已重置吊销',
    plainExplanation:
      '你当前客户端里填的 fs-sk-... 子 Key 不存在、已被手动停用，或者刚刚做过「重置密钥」导致旧密钥失效了。',
    nextActions: [
      {
        label: '前往「Key 与接入」核对或重新签发子 Key',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
      {
        label: '打开免登录 /quota 页自查密钥状态',
        actionType: 'open_path',
        targetPath: '/quota',
      },
    ],
  },
  {
    id: 'err_api_key_expired',
    category: '鉴权与密钥',
    httpStatus: 401,
    errorType: 'authentication_error',
    matchPatterns: ['API key has expired', 'expired'],
    scenario: '子 Key 已过有效期',
    plainExplanation:
      '这把子 Key 在创建时设置了有效期（如 7 天或 30 天），目前已到期自动失效，不会再扣费。',
    nextActions: [
      {
        label: '在「Key 与接入」编辑该 Key 延长有效期，或签发新 Key',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
    ],
  },
  {
    id: 'err_ip_not_allowed',
    category: '安全风控',
    httpStatus: 403,
    errorType: 'ip_not_allowed',
    matchPatterns: [
      'ip_not_allowed',
      'IP address is not allowed',
      'not in allowed IP',
    ],
    scenario: '当前网络出口 IP 不在子 Key 白名单内',
    plainExplanation:
      '这把子 Key 配置了 IP/CIDR 来源白名单，而你现在切换了 Wi-Fi、手机热点或代理节点，当前出口 IP 不在允许列表内。',
    nextActions: [
      {
        label: '前往「Key 与接入 → 编辑子 Key」补充当前 IP 或清空 IP 白名单',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
    ],
  },
  {
    id: 'err_key_model_not_permitted',
    category: '权限与白名单',
    httpStatus: 403,
    errorType: 'permission_error',
    matchPatterns: ['is not permitted to use model'],
    scenario: '请求模型不在该子 Key（或成员钱包）允许的模型白名单内',
    plainExplanation:
      '你请求的模型本身没问题，但当前这把子 Key（或所在团队钱包）限制了只能调用指定的几个模型，把当前模型拦在了门外。',
    nextActions: [
      {
        label: '编辑该子 Key 的「允许模型」列表放行该模型',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
      {
        label: '在「模型与试玩」确认当前账号实际可见的模型 ID',
        actionType: 'navigate_tab',
        targetTab: 'models',
      },
    ],
  },
  {
    id: 'err_source_pref_filtered_all',
    category: '来源偏好冲突',
    httpStatus: 403,
    errorType: 'permission_error',
    matchPatterns: [
      'No enabled channels match your allowed resource source preference',
    ],
    scenario: '「资源来源偏好」过严，把所有可用渠道都排除了',
    plainExplanation:
      '你（或这把子 Key）开启了「仅官方按量」或「拒用订阅转发」，但当前你要调的模型恰好只有被排除的那类算力渠道在线，导致没有路可以走。',
    nextActions: [
      {
        label:
          '前往「偏好与安全 → 算力偏好与预警」放宽为「全部算力」或「拒用订阅转发」',
        actionType: 'navigate_tab',
        targetTab: 'settings',
      },
      {
        label: '检查该子 Key 自身的来源偏好设置是否比账号更严格',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
    ],
  },
  {
    id: 'err_group_filtered_all',
    category: '权限与白名单',
    httpStatus: 403,
    errorType: 'permission_error',
    matchPatterns: ['No enabled channels available in allowed channel groups'],
    scenario: '当前授权分组下暂无可用渠道',
    plainExplanation:
      '你的账号或钱包被限定在特定渠道分组里，但目前该分组内没有启用且健康的渠道。',
    nextActions: [
      {
        label: '查看「概览 → 已解锁专属渠道」确认权限，或联系站长核对分组授权',
        actionType: 'navigate_tab',
        targetTab: 'overview',
      },
    ],
  },
  {
    id: 'err_no_accessible_channel_for_model',
    category: '模型与路由',
    httpStatus: 400,
    errorType: 'invalid_request_error',
    matchPatterns: [
      'No accessible upstream channels available for model',
      'is not enabled on this gateway',
    ],
    scenario: '模型名称拼写错误、暂未上架，或未兑换对应专属渠道邀请码',
    plainExplanation:
      '网关里找不到你请求的这个模型，或者它属于「仅团队/凭邀请码」可见的专属模型，你当前账号还没有解锁权限。',
    nextActions: [
      {
        label: '去「模型与试玩」搜索并一键复制准确的模型 ID',
        actionType: 'navigate_tab',
        targetTab: 'models',
      },
      {
        label: '如为私密专线模型，在「概览」点击解锁入口核销渠道邀请码',
        actionType: 'navigate_tab',
        targetTab: 'overview',
      },
      {
        label: '在「Key 与接入」配置模型别名映射（把旧模型名自动转成站内可用模型）',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
    ],
  },
  {
    id: 'err_member_total_budget_reached',
    category: '额度与防跑飞',
    httpStatus: 429,
    errorType: 'rate_limit_error',
    matchPatterns: ['Total cost budget limit reached for member'],
    scenario: '个人/团队钱包可用积分余额不足（含在途预留）',
    plainExplanation:
      '你的钱包可用积分已耗尽，或者剩余积分不足以覆盖本次请求设定的 max_tokens 最坏预估消耗（防透支保护已拦截）。',
    nextActions: [
      {
        label: '前往「概览」点击「兑换积分」核销充值卡密',
        actionType: 'navigate_tab',
        targetTab: 'overview',
      },
      {
        label: '在客户端适当调小 max_tokens 或开启精简上下文后重试',
        actionType: 'tip',
        detail:
          '当剩余积分仅剩零点几元时，携带很大的 max_tokens 会因首单预留校验而被拒。',
      },
    ],
  },
  {
    id: 'err_member_daily_budget_reached',
    category: '额度与防跑飞',
    httpStatus: 429,
    errorType: 'rate_limit_error',
    matchPatterns: ['Daily cost budget limit reached for member'],
    scenario: '个人/团队钱包触达今日消费上限',
    plainExplanation:
      '你的钱包今天已经达到管理员设定的每日消费上限（北京时间每日 00:00 自动重置）。',
    nextActions: [
      {
        label: '查看「账单流水」今日消耗与明细，如需临时扩容请联系站长调整日限额',
        actionType: 'navigate_tab',
        targetTab: 'billing',
      },
    ],
  },
  {
    id: 'err_key_daily_limit_reached',
    category: '额度与防跑飞',
    httpStatus: 429,
    errorType: 'rate_limit_error',
    matchPatterns: [
      'Daily cost budget limit reached for this API key',
      'Daily token limit reached for this API key',
    ],
    scenario: '子 Key 触发每日预算/Token 硬熔断（防跑飞保护生效）',
    plainExplanation:
      '好消息：你为这把子 Key 设置的「每日预算上限」生效了！它拦截了超额消耗（常见于 Agent 死循环重试），保住了你钱包里的其他积分。',
    nextActions: [
      {
        label: '若确认是正常高强度工作需要，前往「Key 与接入 → 编辑子 Key」调高每日预算上限',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
    ],
  },
  {
    id: 'err_key_total_limit_reached',
    category: '额度与防跑飞',
    httpStatus: 429,
    errorType: 'rate_limit_error',
    matchPatterns: ['Total cost budget limit reached for this API key'],
    scenario: '子 Key 累计总额度已用满',
    plainExplanation:
      '你的账号钱包可能还有积分，但当前这把子 Key 自身设置的「总额度上限」已经用完了。',
    nextActions: [
      {
        label: '前往「Key 与接入 → 编辑子 Key」提高或清空该 Key 的总额度上限',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
    ],
  },
  {
    id: 'err_key_rpm_or_concurrency_limit',
    category: '额度与防跑飞',
    httpStatus: 429,
    errorType: 'rate_limit_error',
    matchPatterns: [
      'Rate limit exceeded for this API key',
      'Concurrency limit exceeded for this API key',
      'TPM limit exceeded',
    ],
    scenario: '子 Key 请求频率（RPM/TPM）或同时并发数超限',
    plainExplanation:
      '你在极短时间内用同一把子 Key 发起了过多请求（或同时开着太多并行子 Agent），超过了这把 Key 允许的每分钟频率或最大并发数。',
    nextActions: [
      {
        label: '等待数秒（按响应头 Retry-After 提示）再重试，或调低客户端并发线程数',
        actionType: 'tip',
      },
      {
        label: '前往「Key 与接入」查看或调整该 Key 的 RPM / TPM / 并发限制',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
    ],
  },
  {
    id: 'err_payload_too_large_or_context_overflow',
    category: '请求体与上下文',
    httpStatus: 413,
    errorType: 'invalid_request_error',
    matchPatterns: [
      'Request body exceeds',
      'context_length_exceeded',
      'maximum context length',
      'prompt is too long',
      '上下文过长',
    ],
    scenario: '单次请求体积或上下文长度超出模型/网关限制',
    plainExplanation:
      '你这一轮附带的代码文件、图片或历史对话太长了，已经超过了当前模型能承受的最大上下文窗口（或单次请求体积上限）。',
    nextActions: [
      {
        label: '新开一个干净会话，或删减无关附件/压缩历史上下文后重试',
        actionType: 'tip',
      },
      {
        label: '切换到更大上下文窗口的模型（如 Gemini / 长上下文版本）',
        actionType: 'navigate_tab',
        targetTab: 'models',
      },
    ],
  },
  {
    id: 'err_double_v1_path_404',
    category: '客户端路径踩坑',
    httpStatus: 404,
    errorType: 'not_found',
    matchPatterns: ['/v1/v1/', '404 Not Found'],
    scenario: 'Cherry Studio / 客户端 URL 拼出了双层 /v1/v1 导致 404',
    plainExplanation:
      '最经典的客户端地址拼接乌龙：客户端自己会自动在 Base URL 后面补 /v1，如果你填写的地址末尾也带了 /v1，最终就会请求到 /v1/v1/chat/completions 并报 404。',
    nextActions: [
      {
        label: '在 Cherry Studio 把 API 地址改回 https://<网关域名>（不带 /v1），确认预览框只有一层 /v1',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
    ],
  },
  {
    id: 'err_anthropic_trailing_v1',
    category: '客户端路径踩坑',
    httpStatus: 404,
    errorType: 'not_found',
    matchPatterns: ['/v1/v1/messages', 'ANTHROPIC_BASE_URL'],
    scenario: 'Claude Code 等 Anthropic 协议工具误带了 /v1 后缀',
    plainExplanation:
      'Claude Code 和 Anthropic SDK 会自己拼接 /v1/messages。如果你把 ANTHROPIC_BASE_URL 写成了 https://<网关域名>/v1，就会拼错路径报错。',
    nextActions: [
      {
        label: '前往「Key 与接入 → 一条命令接入 → Claude Code」一键覆盖修复配置',
        actionType: 'navigate_tab',
        targetTab: 'keys',
      },
    ],
  },
  {
    id: 'err_all_upstream_failed',
    category: '上游瞬时波动',
    httpStatus: 502,
    errorType: 'upstream_error',
    matchPatterns: [
      'All upstream channels failed',
      'Upstream closed SSE stream',
      'Upstream stream body is empty',
    ],
    scenario: '全部候选上游渠道连续重试后均暂时失败（502/429/超时）',
    plainExplanation:
      '网关已经帮你在首字前自动切了多条备用线路，但当前时刻这几条上游供应商恰好同时出现限流拥堵或网络抖动（本次失败请求不会扣你的积分）。',
    nextActions: [
      {
        label: '先去「调用日志」确认该笔状态与未扣费，等待 10–30 秒重试',
        actionType: 'navigate_tab',
        targetTab: 'logs',
      },
      {
        label: '尝试切换到同系列备选模型或使用站长配置的 auto/* 虚拟路由组',
        actionType: 'navigate_tab',
        targetTab: 'models',
      },
    ],
  },
  {
    id: 'err_upstream_quota_depleted',
    category: '上游瞬时波动',
    httpStatus: 502,
    errorType: 'upstream_error',
    matchPatterns: [
      'insufficient_quota',
      'exceeded your current quota',
      '余额不足',
      'credit balance is too low',
    ],
    scenario: '某个上游渠道额度暂时耗尽且暂无其他健康兜底渠道',
    plainExplanation:
      '注意：这不是你个人钱包没钱了，而是站点后端对应的那条上游渠道密钥额度刚耗尽，网关已自动把该上游冷却避让，目前暂无备用渠道可接管。',
    nextActions: [
      {
        label: '在「模型与试玩」查看当前还在线的其他健康模型，并截图通知站长补货该渠道',
        actionType: 'navigate_tab',
        targetTab: 'models',
      },
    ],
  },
  {
    id: 'err_audio_asr_too_large_or_invalid',
    category: '多模态与语音',
    httpStatus: 413,
    errorType: 'invalid_request_error',
    matchPatterns: ['25MB', 'audio file', 'unsupported audio'],
    scenario: '语音转写（ASR）文件超过 25MB 上限或格式不支持',
    plainExplanation:
      '上传给 /v1/audio/transcriptions 的音频文件体积超过了 25MB 限制，或者音频格式不受上游转写模型支持。',
    nextActions: [
      {
        label:
          '将音频压缩为 16kHz mp3/wav/m4a 或分段切片后重试，也可在「模型与试玩 → 语音试玩」用内置样本测试',
        actionType: 'navigate_tab',
        targetTab: 'models',
      },
    ],
  },
];

export const DEFAULT_FAQ_ITEMS: FaqEntry[] = [
  {
    id: 'faq_url_v1_rule',
    category: '客户端接入',
    question: 'Base URL 到底要不要加 /v1？为什么老是出现 /v1/v1 报 404？',
    summary:
      'Anthropic 不加 /v1，OpenAI/Codex/OpenCode 加 /v1，Cherry Studio 不加斜杠并看预览框。',
    answerMarkdown:
      '记住三条口诀即可避开 99% 的 404：\n1. **Claude Code / Anthropic SDK**：填 `https://<网关域名>`（**不加 `/v1`**），客户端会自动拼 `/v1/messages`。\n2. **Codex CLI / OpenCode / Aider / Cursor / Cline**：填 `https://<网关域名>/v1`（**加 `/v1`**）。\n3. **Cherry Studio**：填 `https://<网关域名>`，看输入框下方的灰色「预览地址」，只要显示只有**一层 `/v1`**（如 `.../v1/chat/completions`）就一定正确。',
    relatedTab: 'keys',
    tags: ['接入', 'Cherry Studio', 'Claude Code', '404'],
  },
  {
    id: 'faq_windows_setup',
    category: '客户端接入',
    question: '我是 Windows 电脑，怎么运行工作台的「一条命令接入」？',
    summary:
      '在「一条命令接入」切换到 Windows (PowerShell) 分段直接运行 irm | iex，或在 Git Bash / WSL 中执行。',
    answerMarkdown:
      '工作台「一条命令接入」已原生支持 **Windows (PowerShell)** 与 **macOS / Linux** 一键切换：\n- **方式一（推荐）**：切换到 **Windows (PowerShell)** 标签页，复制 `irm <网关域名>/setup/claude-code?os=win | iex` 命令，在 PowerShell 粘贴回车即可自动备份、写入并测活。\n- **方式二（Git Bash / WSL）**：保留 `macOS / Linux` 分段，在 Git Bash 或 WSL 中直接运行 `curl ... | sh`。\n- **方式三（手动配置）**：点击卡片右下角 **「查看手动配置」**，复制 JSON / TOML 或 `$env:` 片段即可。',
    relatedTab: 'keys',
    tags: ['Windows', 'PowerShell', '一条命令'],
  },
  {
    id: 'faq_model_aliases',
    category: '省心技巧',
    question: '怎么在不修改 IDE / CLI 配置文件的情况下随时切换模型？',
    summary: '使用子 Key 的「模型别名映射」，如 claude-*=deepseek-v4.1-flash。',
    answerMarkdown:
      '在 **「Key 与接入 → 编辑子 Key → 模型别名映射」** 中按行填写映射规则（最多 20 条，支持 `*` 通配符），例如：\n```\nclaude-*=deepseek-v4.1-flash\ngpt-4o=Qwen4-35B-A3B\n```\n保存后，即使客户端写死了请求 `claude-sonnet-4-6`，网关也会在本地自动帮你无感重定向到 `deepseek-v4.1-flash` 并按目标模型计费，完全不用改本地 IDE 配置。',
    relatedTab: 'keys',
    tags: ['模型别名', 'Claude Code', 'Cursor'],
  },
  {
    id: 'faq_virtual_routing_groups',
    category: '省心技巧',
    question: '什么是 auto/* 虚拟路由组和 @渠道名/模型名 直连？',
    summary: '填 auto/coding 等虚拟模型名可自动降级兜底或按低价/长短分流。',
    answerMarkdown:
      '- **`auto/*` 虚拟路由组**：若站长在后台配置了如 `auto/coding` 的虚拟组，你在客户端直接把模型填成 `auto/coding`，网关会根据策略自动执行「主力限流无缝降级」「低价优先」或「短提示走快模型、长代码走主力模型」。\n- **`@渠道名/模型名`**：当你想临时固定走某条具体线路测试对比时，可直接把模型名写成 `@渠道名/模型名`（仅限当前账号有权限访问的渠道）。',
    relatedTab: 'models',
    tags: ['auto/*', '路由组', '降级'],
  },
  {
    id: 'faq_50x_cache_no_clear',
    category: '省钱与计费',
    question: '为什么说「顺着同一个会话聊，别频繁 /clear」能省最多 50 倍费用？',
    summary:
      'Flash Studio 会话粘性路由锁住上游前缀缓存，命中缓存读取单价最高便宜 50 倍。',
    answerMarkdown:
      '编码与长文档任务最烧钱的是每次重复发送的巨量上下文。以内置 DeepSeek Flash 参考价为例：未命中缓存输入 `¥1 / 1M Tokens`，而**缓存命中读取仅 `¥0.02 / 1M Tokens`（便宜 50 倍）**！\n\nFlash Studio 会根据会话前缀指纹自动把连续追问粘在同一台已缓存你上下文的健康节点上。因此同一任务尽量连续追问，不要每问两句就 `/clear` 或重开新窗口。',
    relatedTab: 'overview',
    tags: ['缓存', '省钱', '粘性路由'],
  },
  {
    id: 'faq_offpeak_discount',
    category: '省钱与计费',
    question: '什么时候触发「谷时 5 折」优惠？哪些模型支持？',
    summary: '每天北京时间 00:30–08:30，带「谷时 5 折」标记的模型自动半价结算。',
    answerMarkdown:
      '进入 **「模型与试玩」** 查看模型卡片，右上角带有 **「谷时 5 折」** 徽章的模型，只要请求发起时间在北京时间 **`00:30–08:30`** 之间，系统结算时会自动按参考单价的 50% 扣减积分，适合夜间跑批量脚本或长文档处理。',
    relatedTab: 'models',
    tags: ['谷时', '半价', '计费'],
  },
  {
    id: 'faq_bpe_anti_inflation',
    category: '透明与信任',
    question: '调用日志里的绿色盾牌「已按平台实测结算」是什么意思？',
    summary: '平台独立 BPE 分词核验器拦截了上游虚报的 Token 数，替你按实测值挤掉水分。',
    answerMarkdown:
      '网关内置纯本地 BPE 分词器，在不落盘保存你聊天原文的前提下，对每笔请求的输入和输出 Token 做独立核验。一旦发现第三方上游返回的账单 Token 比平台实测高出合理阈值，系统会自动钳位并给你按平台实测值结算，日志行会亮起绿色 **`已按平台实测结算`** 盾牌。',
    relatedTab: 'logs',
    tags: ['BPE', '防虚报', '账单透明'],
  },
  {
    id: 'faq_source_preference',
    category: '算力与稳定',
    question: '「全部算力 / 拒用订阅转发 / 仅官方按量」三种来源偏好怎么选？',
    summary:
      '日常用「全部算力」，跑高频脚本推荐「拒用订阅转发」，严肃生产选「仅官方按量」。',
    answerMarkdown:
      '- **全部算力（默认）**：包月订阅池 + 自部署 + 官方按量全用，模型最全、性价比最高。\n- **拒用订阅转发**：自动排除需拟人错峰等待的订阅转发号，消除偶发 ~1–2 秒防封错峰停顿，适合批处理和高并发脚本。\n- **仅官方按量**：100% 走官方或标准按量 API，追求绝对稳定的原厂一致体验。\n注意：系统实际生效的是 **钱包 ∩ 账号 ∩ 子 Key** 三层偏好的交集。',
    relatedTab: 'settings',
    tags: ['来源偏好', '订阅转发', '延迟'],
  },
  {
    id: 'faq_quota_vs_login',
    category: '安全与管理',
    question: '只有一把 fs-sk-... 子 Key，不想登录网站怎么查剩余额度？',
    summary: '直接访问 /quota 页面粘贴子 Key，支持「仅在当前标签页记住」。',
    answerMarkdown:
      '在浏览器访问 **`https://<网关域名>/quota`**，粘贴你的 `fs-sk-...` 子 Key 点击「查询额度」，即可免登录查看该 Key 的剩余可用额度、今日与累计消耗、可用模型及授权分组内中转池健康状态；勾选「仅在当前标签页记住」后，关掉标签页即自动销毁本地缓存。',
    relatedTab: 'keys',
    tags: ['/quota', '查额', '免登录'],
  },
  {
    id: 'faq_complaint_refund',
    category: '透明与信任',
    question: '遇到模型明显降智、乱码截断或计费异常怎么办？',
    summary: '7 天内可在「调用日志」点击「举报」，系统冻结上游结算并仲裁退赔。',
    answerMarkdown:
      '在 **「调用日志」** 找到 7 天内已扣费的异常请求，点击右侧 **「举报」**，选择异常原因（如疑似偷换/降智、乱码截断、工具调用异常、计费异常）并可自愿补充简短说明。提交后系统会立即冻结该笔上游结算并触发自动复测，运营核实后可执行仅退款或实锤作假退一赔三。',
    relatedTab: 'logs',
    tags: ['举报', '退赔', '防掺水'],
  },
  {
    id: 'faq_privacy_redaction',
    category: '安全与管理',
    question: '网关的「隐私脱敏防火墙」会怎么处理我发出的代码和密钥？',
    summary: '外发外部中转前自动遮蔽密钥/私钥/邮箱/内网 IP，收到回复后再无感还原。',
    answerMarkdown:
      '当站长开启全局隐私脱敏时（可在 **「偏好与安全」** 看到绿色防护状态条），你发往外部中转渠道的提示词中若不慎包含 API Key、PEM 私钥、数据库连接串、手机号、邮箱或内网 IP，网关会在出网前替换成占位符，并在流式 SSE 与非流式回复返回给你时无感还原为原文；本地自部署渠道则自动跳过。',
    relatedTab: 'settings',
    tags: ['隐私脱敏', '密钥安全', '防火墙'],
  },
];

export function matchErrorGuideFromSummary(
  errorSummary?: string | null,
  statusCode?: number | null,
): LogErrorGuide | null {
  const raw = (errorSummary || '').trim();
  const lower = raw.toLowerCase();

  if (lower) {
    for (const mapping of DEFAULT_ERROR_MAPPINGS) {
      const hit = mapping.matchPatterns.some((pat) =>
        lower.includes(pat.toLowerCase()),
      );
      if (hit) {
        return {
          code: mapping.id,
          title: mapping.scenario,
          explanation: mapping.plainExplanation,
          actions: mapping.nextActions.map((a) => a.label),
          matchedMapping: mapping,
        };
      }
    }
  }

  if (typeof statusCode === 'number' && statusCode >= 400) {
    const byStatus = DEFAULT_ERROR_MAPPINGS.find(
      (m) => m.httpStatus === statusCode,
    );
    if (byStatus) {
      return {
        code: byStatus.id,
        title: byStatus.scenario,
        explanation: byStatus.plainExplanation,
        actions: byStatus.nextActions.map((a) => a.label),
        matchedMapping: byStatus,
      };
    }
    return {
      code: `http_${statusCode}`,
      title: `请求返回 HTTP ${statusCode}`,
      explanation:
        raw ||
        '本次请求未能成功完成，失败请求不会扣除您的积分，请结合状态码与下方建议排查。',
      actions: [
        '前往「Key 与接入」核对密钥与客户端地址配置',
        '打开免登录 /status 页查看当前模型线路实时状态',
      ],
    };
  }

  return null;
}
