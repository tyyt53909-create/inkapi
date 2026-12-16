export interface UserPreferences {
  defaultModel: string;
  defaultTemperature: string;
  defaultMaxTokens: string;
  showUsageFooter: boolean;
  defaultStatsRange: '7' | '30';
}

const STORAGE_KEY = 'flash-studio:user-preferences';

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  defaultModel: '',
  defaultTemperature: '0.7',
  defaultMaxTokens: '2048',
  showUsageFooter: true,
  defaultStatsRange: '7',
};

export function loadUserPreferences(): UserPreferences {
  if (typeof window === 'undefined') return { ...DEFAULT_USER_PREFERENCES };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_USER_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    const temperature = String(parsed.defaultTemperature ?? '0.7');
    const maxTokens = String(parsed.defaultMaxTokens ?? '2048');
    return {
      defaultModel:
        typeof parsed.defaultModel === 'string' ? parsed.defaultModel : '',
      defaultTemperature:
        Number.isFinite(Number(temperature)) && Number(temperature) >= 0
          ? temperature
          : '0.7',
      defaultMaxTokens:
        Number.isFinite(Number(maxTokens)) && Number(maxTokens) >= 1
          ? maxTokens
          : '2048',
      showUsageFooter: parsed.showUsageFooter !== false,
      defaultStatsRange: parsed.defaultStatsRange === '30' ? '30' : '7',
    };
  } catch {
    return { ...DEFAULT_USER_PREFERENCES };
  }
}

export function saveUserPreferences(patch: Partial<UserPreferences>): void {
  if (typeof window === 'undefined') return;
  const current = loadUserPreferences();
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...current, ...patch }),
    );
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

export function clearUserPreferences(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}
