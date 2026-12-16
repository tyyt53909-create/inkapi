export type OAuthProviderId = 'github' | 'google' | 'linuxdo';

export const VALID_OAUTH_PROVIDERS = new Set<OAuthProviderId>([
  'github',
  'google',
  'linuxdo',
]);

export const OAUTH_MAX_GRANTS_PER_IP_24H = 3;
export const MICRO_CNY_PER_CREDIT = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface OAuthGrantProfileInput {
  provider: OAuthProviderId;
  trustLevel?: number | null;
  accountCreatedAt?: number | null;
}

export interface OAuthWelcomeGrantEvaluation {
  provider: OAuthProviderId;
  eligible: boolean;
  grantMicroCny: number;
  grantCredits: number;
  tierLabel: string;
  reason: string;
  accountAgeDays: number | null;
  trustLevel: number | null;
}

export interface LinuxDoGrantTier {
  level: number;
  label: string;
  grantCredits: number;
  grantMicroCny: number;
  minAccountAgeDays?: number;
  reason: string;
}

export interface GitHubGrantTier {
  minDays: number;
  maxDays: number | null;
  label: string;
  grantCredits: number;
  grantMicroCny: number;
  reason: string;
}

export const LINUXDO_GRANT_TIERS: readonly LinuxDoGrantTier[] = [
  {
    level: 0,
    label: 'TL0 新手',
    grantCredits: 0,
    grantMicroCny: 0,
    reason: '防新注册脚本号批量薅取；可正常绑定登录及充值 ¥9.9 体验包。',
  },
  {
    level: 1,
    label: 'TL1 基础成员',
    grantCredits: 50,
    grantMicroCny: 500_000,
    minAccountAgeDays: 7,
    reason: '发放 ¥0.50 体验金，足够完成首条编码或对话链路验活。',
  },
  {
    level: 2,
    label: 'TL2 活跃成员',
    grantCredits: 200,
    grantMicroCny: 2_000_000,
    reason: '发放 ¥2.00 标准体验金，支持测试完整多轮 Coding Agent 会话。',
  },
  {
    level: 3,
    label: 'TL3 核心成员',
    grantCredits: 500,
    grantMicroCny: 5_000_000,
    reason: '发放 ¥5.00 核心开发者体验金，可直接深测旗舰模型与缓存效果。',
  },
  {
    level: 4,
    label: 'TL4 资深领袖',
    grantCredits: 500,
    grantMicroCny: 5_000_000,
    reason: '发放 ¥5.00 核心开发者体验金。',
  },
] as const;

export const GITHUB_GRANT_TIERS: readonly GitHubGrantTier[] = [
  {
    minDays: 0,
    maxDays: 29,
    label: '注册不满 30 天',
    grantCredits: 0,
    grantMicroCny: 0,
    reason: '高危批号风控拦截，不发放免费体验金，支持正常登录与付费充值。',
  },
  {
    minDays: 30,
    maxDays: 179,
    label: '注册 30–179 天',
    grantCredits: 50,
    grantMicroCny: 500_000,
    reason: '发放 ¥0.50 体验金用于快速跑通接入命令。',
  },
  {
    minDays: 180,
    maxDays: 364,
    label: '注册 180–364 天',
    grantCredits: 150,
    grantMicroCny: 1_500_000,
    reason: '发放 ¥1.50 开发者体验金。',
  },
  {
    minDays: 365,
    maxDays: null,
    label: '注册满 1 年以上老号',
    grantCredits: 300,
    grantMicroCny: 3_000_000,
    reason: '发放 ¥3.00 资深开发者体验金。',
  },
] as const;

export const GOOGLE_GRANT_POLICY = {
  defaultGrantCredits: 0,
  defaultGrantMicroCny: 0,
  tierLabel: 'Google 便捷登录（不含免费体验金）',
  reason:
    'Google 邮箱号批量注册成本极低，默认不直接发放体验金；可便捷登录并随时充值 ¥9.9 体验包，或在安全中心额外绑定符合条件的 GitHub / LinuxDO 账号补领一次体验资格。',
} as const;

export function computeAccountAgeDays(
  accountCreatedAt: number | null | undefined,
  now = Date.now(),
): number | null {
  if (
    typeof accountCreatedAt !== 'number' ||
    !Number.isFinite(accountCreatedAt) ||
    accountCreatedAt <= 0
  ) {
    return null;
  }
  const diffMs = now - accountCreatedAt;
  if (diffMs < 0) return 0;
  return Math.floor(diffMs / DAY_MS);
}

/**
 * Evaluates OAuth onboarding anti-abuse welcome grant tier based on
 * `phase2a-pricing-and-plans.json`:
 * - LinuxDO: trust_level (TL0=0, TL1=50 credits if age>=7d or unknown, TL2=200, TL3/TL4=500)
 * - GitHub: account age days (<30d=0, 30-179d=50, 180-364d=150, >=365d=300)
 * - Google: always 0 credits
 */
export function evaluateOAuthWelcomeGrant(
  input: OAuthGrantProfileInput,
  now = Date.now(),
): OAuthWelcomeGrantEvaluation {
  const accountAgeDays = computeAccountAgeDays(input.accountCreatedAt, now);

  if (input.provider === 'google') {
    return {
      provider: 'google',
      eligible: false,
      grantMicroCny: 0,
      grantCredits: 0,
      tierLabel: GOOGLE_GRANT_POLICY.tierLabel,
      reason: GOOGLE_GRANT_POLICY.reason,
      accountAgeDays,
      trustLevel: null,
    };
  }

  if (input.provider === 'linuxdo') {
    const rawLevel =
      typeof input.trustLevel === 'number' && Number.isFinite(input.trustLevel)
        ? Math.max(0, Math.floor(input.trustLevel))
        : 0;
    const clampedLevel = Math.min(rawLevel, 4);
    const tier =
      LINUXDO_GRANT_TIERS.find((item) => item.level === clampedLevel) ??
      LINUXDO_GRANT_TIERS[0]!;

    if (
      tier.minAccountAgeDays !== undefined &&
      accountAgeDays !== null &&
      accountAgeDays < tier.minAccountAgeDays
    ) {
      return {
        provider: 'linuxdo',
        eligible: false,
        grantMicroCny: 0,
        grantCredits: 0,
        tierLabel: `${tier.label}（账号注册不满 ${tier.minAccountAgeDays} 天）`,
        reason: `TL1 需满足账号注册满 ${tier.minAccountAgeDays} 天方可领取体验金，防批量新号脚本。`,
        accountAgeDays,
        trustLevel: rawLevel,
      };
    }

    return {
      provider: 'linuxdo',
      eligible: tier.grantMicroCny > 0,
      grantMicroCny: tier.grantMicroCny,
      grantCredits: tier.grantCredits,
      tierLabel: tier.label,
      reason: tier.reason,
      accountAgeDays,
      trustLevel: rawLevel,
    };
  }

  // GitHub: account age days
  if (accountAgeDays === null) {
    return {
      provider: 'github',
      eligible: false,
      grantMicroCny: 0,
      grantCredits: 0,
      tierLabel: '未获取到注册时间',
      reason: '无法核验 GitHub 账号注册时长，默认不发放免费体验金。',
      accountAgeDays: null,
      trustLevel: null,
    };
  }

  const matched =
    GITHUB_GRANT_TIERS.find(
      (tier) =>
        accountAgeDays >= tier.minDays &&
        (tier.maxDays === null || accountAgeDays <= tier.maxDays),
    ) ?? GITHUB_GRANT_TIERS[0]!;

  return {
    provider: 'github',
    eligible: matched.grantMicroCny > 0,
    grantMicroCny: matched.grantMicroCny,
    grantCredits: matched.grantCredits,
    tierLabel: matched.label,
    reason: matched.reason,
    accountAgeDays,
    trustLevel: null,
  };
}
