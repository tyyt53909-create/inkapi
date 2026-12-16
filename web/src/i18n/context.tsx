import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { en } from './en';
import type {
  I18nContextValue,
  Locale,
  TranslateFn,
  TranslationDictionary,
  TranslationKey,
  TranslationParams,
} from './types';
import { zhCN } from './zh-CN';

export const LOCALE_STORAGE_KEY = 'flash-studio-lang';
export const LOCALE_CHANGE_EVENT = 'flash-studio:lang-change';

const DICTIONARIES: Record<Locale, TranslationDictionary> = {
  'zh-CN': zhCN,
  en,
};

function getSafeStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    const storage = window.localStorage;
    if (
      storage &&
      typeof storage.getItem === 'function' &&
      typeof storage.setItem === 'function'
    ) {
      return storage;
    }
  } catch {
    return null;
  }
  return null;
}

export function normalizeLocale(raw: unknown): Locale {
  if (typeof raw !== 'string') return 'zh-CN';
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'en' || lowered.startsWith('en-')) {
    return 'en';
  }
  return 'zh-CN';
}

export function getStoredLocale(): Locale {
  const storage = getSafeStorage();
  if (storage) {
    try {
      const saved = storage.getItem(LOCALE_STORAGE_KEY);
      if (saved) return normalizeLocale(saved);
    } catch {
      // Ignore storage access restrictions
    }
  }

  if (typeof document !== 'undefined' && document.documentElement) {
    const attrLang =
      document.documentElement.getAttribute('data-lang') ||
      document.documentElement.getAttribute('lang');
    if (attrLang) return normalizeLocale(attrLang);
  }

  return 'zh-CN';
}

export function applyLocale(
  locale: Locale,
  options?: { persist?: boolean; notify?: boolean },
): Locale {
  const normalized = normalizeLocale(locale);
  const persist = options?.persist !== false;
  const notify = options?.notify !== false;

  if (persist) {
    const storage = getSafeStorage();
    if (storage) {
      try {
        storage.setItem(LOCALE_STORAGE_KEY, normalized);
      } catch {
        // Ignore quota or private mode restrictions
      }
    }
  }

  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('lang', normalized);
    document.documentElement.setAttribute(
      'data-lang',
      normalized === 'en' ? 'en' : 'zh',
    );
  }

  if (notify && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(LOCALE_CHANGE_EVENT, {
        detail: { locale: normalized },
      }),
    );
  }

  return normalized;
}

export function initLocale(): Locale {
  const stored = getStoredLocale();
  return applyLocale(stored, { persist: false, notify: false });
}

function lookupMessage(
  dict: TranslationDictionary,
  key: string,
): string | undefined {
  const segments = key.split('.');
  let current: unknown = dict;
  for (const segment of segments) {
    if (
      !current ||
      typeof current !== 'object' ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === 'string' ? current : undefined;
}

export function interpolate(
  template: string,
  params?: TranslationParams,
): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const val = params[name];
    if (val === undefined || val === null) return match;
    return String(val);
  });
}

export function translate(
  locale: Locale,
  key: TranslationKey,
  params?: TranslationParams,
): string {
  const primary = lookupMessage(DICTIONARIES[locale] ?? zhCN, key);
  const resolved = primary ?? lookupMessage(zhCN, key) ?? key;
  return interpolate(resolved, params);
}

export function createTranslator(locale: Locale): TranslateFn {
  return (key, params) => translate(locale, key, params);
}

const DEFAULT_CONTEXT: I18nContextValue = {
  locale: 'zh-CN',
  isEn: false,
  isZh: true,
  setLocale: (next) => {
    applyLocale(next);
  },
  toggleLocale: () => {
    const current = getStoredLocale();
    return applyLocale(current === 'en' ? 'zh-CN' : 'en');
  },
  t: createTranslator('zh-CN'),
};

const I18nContext = createContext<I18nContextValue>(DEFAULT_CONTEXT);

export interface I18nProviderProps {
  initialLocale?: Locale;
  children: ReactNode;
}

export function I18nProvider({ initialLocale, children }: I18nProviderProps) {
  const [locale, setLocaleState] = useState<Locale>(() =>
    initialLocale ? normalizeLocale(initialLocale) : getStoredLocale(),
  );

  useEffect(() => {
    if (initialLocale) {
      const normalized = normalizeLocale(initialLocale);
      setLocaleState(normalized);
      applyLocale(normalized, { persist: false, notify: false });
      return;
    }
    const initial = initLocale();
    setLocaleState(initial);
  }, [initialLocale]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<{ locale?: Locale }>).detail;
      const next = detail?.locale
        ? normalizeLocale(detail.locale)
        : getStoredLocale();
      setLocaleState(next);
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== LOCALE_STORAGE_KEY) return;
      const next = event.newValue
        ? normalizeLocale(event.newValue)
        : getStoredLocale();
      applyLocale(next, { persist: false, notify: false });
      setLocaleState(next);
    };

    window.addEventListener(LOCALE_CHANGE_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(LOCALE_CHANGE_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setLocale = useCallback((next: Locale) => {
    const applied = applyLocale(next);
    setLocaleState(applied);
  }, []);

  const toggleLocale = useCallback((): Locale => {
    const next: Locale = locale === 'en' ? 'zh-CN' : 'en';
    const applied = applyLocale(next);
    setLocaleState(applied);
    return applied;
  }, [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      isEn: locale === 'en',
      isZh: locale === 'zh-CN',
      setLocale,
      toggleLocale,
      t: createTranslator(locale),
    }),
    [locale, setLocale, toggleLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export function useT(): TranslateFn {
  return useContext(I18nContext).t;
}
