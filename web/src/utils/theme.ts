import { useCallback, useEffect, useState } from 'react';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';
export type UiStyle = 'editorial' | 'neumorphic' | 'cyber' | 'swiss';

export const UI_STYLES: readonly UiStyle[] = [
  'editorial',
  'neumorphic',
  'cyber',
  'swiss',
];

export const THEME_STORAGE_KEY = 'flash-studio-theme';
export const UI_STYLE_STORAGE_KEY = 'flash-studio-ui-style';
const THEME_CHANGE_EVENT = 'flash-studio:theme-change';
const UI_STYLE_CHANGE_EVENT = 'flash-studio:ui-style-change';

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

function isUiStyle(value: unknown): value is UiStyle {
  return (
    value === 'editorial' ||
    value === 'neumorphic' ||
    value === 'cyber' ||
    value === 'swiss'
  );
}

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

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'light';
  }
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  } catch {
    return 'light';
  }
}

export function getStoredThemePreference(): ThemePreference {
  const storage = getSafeStorage();
  if (!storage) return 'light';
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(raw) ? raw : 'light';
  } catch {
    return 'light';
  }
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference === 'system') return getSystemTheme();
  return preference;
}

export function applyTheme(
  preference: ThemePreference,
  options?: { persist?: boolean; notify?: boolean },
): ResolvedTheme {
  const persist = options?.persist !== false;
  const notify = options?.notify !== false;
  const resolved = resolveTheme(preference);

  if (persist) {
    const storage = getSafeStorage();
    if (storage) {
      try {
        storage.setItem(THEME_STORAGE_KEY, preference);
      } catch {
        // Ignore storage quota or private-mode restrictions.
      }
    }
  }

  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themePreference = preference;
    document.documentElement.style.colorScheme = resolved;
  }

  if (notify && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(THEME_CHANGE_EVENT, {
        detail: { preference, resolved },
      }),
    );
  }

  return resolved;
}

export function initTheme(): {
  preference: ThemePreference;
  resolved: ResolvedTheme;
} {
  const preference = getStoredThemePreference();
  const resolved = applyTheme(preference, { persist: false, notify: false });
  return { preference, resolved };
}

export function toggleTheme(): ResolvedTheme {
  const currentResolved = resolveTheme(getStoredThemePreference());
  const next: ThemePreference = currentResolved === 'dark' ? 'light' : 'dark';
  return applyTheme(next);
}

export function subscribeTheme(
  listener: (state: {
    preference: ThemePreference;
    resolved: ResolvedTheme;
  }) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};

  const emitCurrent = () => {
    const preference = getStoredThemePreference();
    const resolved = applyTheme(preference, { persist: false, notify: false });
    listener({ preference, resolved });
  };

  const onCustom = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        preference?: ThemePreference;
        resolved?: ResolvedTheme;
      }>
    ).detail;
    if (detail?.preference && detail?.resolved) {
      listener({ preference: detail.preference, resolved: detail.resolved });
      return;
    }
    emitCurrent();
  };

  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
    emitCurrent();
  };

  const mediaQuery =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;

  const onSystemChange = () => {
    if (getStoredThemePreference() === 'system') {
      emitCurrent();
    }
  };

  window.addEventListener(THEME_CHANGE_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  if (mediaQuery) {
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', onSystemChange);
    } else if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(onSystemChange);
    }
  }

  return () => {
    window.removeEventListener(THEME_CHANGE_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
    if (mediaQuery) {
      if (typeof mediaQuery.removeEventListener === 'function') {
        mediaQuery.removeEventListener('change', onSystemChange);
      } else if (typeof mediaQuery.removeListener === 'function') {
        mediaQuery.removeListener(onSystemChange);
      }
    }
  };
}

export function useTheme() {
  const [state, setState] = useState<{
    preference: ThemePreference;
    resolved: ResolvedTheme;
  }>(() => {
    const preference = getStoredThemePreference();
    return { preference, resolved: resolveTheme(preference) };
  });

  useEffect(() => {
    const initial = initTheme();
    setState(initial);
    return subscribeTheme(setState);
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    const resolved = applyTheme(next);
    setState({ preference: next, resolved });
  }, []);

  const toggle = useCallback((): ResolvedTheme => {
    const nextResolved = toggleTheme();
    setState({ preference: nextResolved, resolved: nextResolved });
    return nextResolved;
  }, []);

  return {
    preference: state.preference,
    resolved: state.resolved,
    isDark: state.resolved === 'dark',
    setPreference,
    toggle,
  };
}

export function getStoredUiStyle(): UiStyle {
  const storage = getSafeStorage();
  if (!storage) return 'editorial';
  try {
    const raw = storage.getItem(UI_STYLE_STORAGE_KEY);
    return isUiStyle(raw) ? raw : 'editorial';
  } catch {
    return 'editorial';
  }
}

export function applyUiStyle(
  style: UiStyle,
  options?: { persist?: boolean; notify?: boolean },
): UiStyle {
  const persist = options?.persist !== false;
  const notify = options?.notify !== false;
  const resolved: UiStyle = isUiStyle(style) ? style : 'editorial';

  if (persist) {
    const storage = getSafeStorage();
    if (storage) {
      try {
        storage.setItem(UI_STYLE_STORAGE_KEY, resolved);
      } catch {
        // Ignore storage quota or private-mode restrictions.
      }
    }
  }

  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.uiStyle = resolved;
  }

  if (notify && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(UI_STYLE_CHANGE_EVENT, {
        detail: { style: resolved },
      }),
    );
  }

  return resolved;
}

export function initUiStyle(): UiStyle {
  return applyUiStyle(getStoredUiStyle(), { persist: false, notify: false });
}

export function toggleUiStyle(): UiStyle {
  const current = getStoredUiStyle();
  const idx = UI_STYLES.indexOf(current);
  const next: UiStyle = UI_STYLES[(idx + 1) % UI_STYLES.length] ?? 'editorial';
  return applyUiStyle(next);
}

export function subscribeUiStyle(listener: (style: UiStyle) => void): () => void {
  if (typeof window === 'undefined') return () => {};

  const emitCurrent = () => {
    const style = applyUiStyle(getStoredUiStyle(), {
      persist: false,
      notify: false,
    });
    listener(style);
  };

  const onCustom = (event: Event) => {
    const detail = (event as CustomEvent<{ style?: UiStyle }>).detail;
    if (detail?.style && isUiStyle(detail.style)) {
      listener(detail.style);
      return;
    }
    emitCurrent();
  };

  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== UI_STYLE_STORAGE_KEY) return;
    emitCurrent();
  };

  window.addEventListener(UI_STYLE_CHANGE_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(UI_STYLE_CHANGE_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

export function useUiStyle() {
  const [style, setStyleState] = useState<UiStyle>(() => getStoredUiStyle());

  useEffect(() => {
    const initial = initUiStyle();
    setStyleState(initial);
    return subscribeUiStyle(setStyleState);
  }, []);

  const setStyle = useCallback((next: UiStyle) => {
    const resolved = applyUiStyle(next);
    setStyleState(resolved);
  }, []);

  const toggle = useCallback((): UiStyle => {
    const next = toggleUiStyle();
    setStyleState(next);
    return next;
  }, []);

  return {
    style,
    isSwiss: style === 'swiss',
    isEditorial: style === 'editorial',
    isNeumorphic: style === 'neumorphic',
    isCyber: style === 'cyber',
    setStyle,
    toggle,
  };
}
