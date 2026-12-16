import { useCallback, useEffect, useState } from 'react';

export type CustomizableUiStyle = 'neumorphic' | 'cyber';

export interface ThreeColorPalette {
  /** 画布基底色 (Base / Canvas surface) */
  base: string;
  /** 主强调色 (Primary accent / buttons / active states / HUD lines) */
  accent: string;
  /** 聚焦卡片色 (Featured plan / anchor KPI surface) */
  anchor: string;
}

export interface PalettePreset {
  id: string;
  labelZh: string;
  labelEn: string;
  palette: ThreeColorPalette;
}

export const CUSTOM_PALETTE_STORAGE_KEY = 'flash-studio-ui-palettes-v1';
export const CUSTOM_PALETTE_CSS_KEY = 'flash-studio-ui-palettes-css-v1';
const STYLE_ELEMENT_ID = 'flash-studio-custom-palette';
const PALETTE_CHANGE_EVENT = 'flash-studio:ui-palette-change';

export const DEFAULT_UI_PALETTES: Record<CustomizableUiStyle, ThreeColorPalette> = {
  neumorphic: {
    base: '#e8ecf2',
    accent: '#4f6ef7',
    anchor: '#3b55d9',
  },
  cyber: {
    base: '#edf3f9',
    accent: '#0284c7',
    anchor: '#0a1628',
  },
};

export const UI_PALETTE_PRESETS: Record<CustomizableUiStyle, readonly PalettePreset[]> = {
  neumorphic: [
    {
      id: 'ceramic-cobalt',
      labelZh: '柔瓷雾蓝',
      labelEn: 'Ceramic Mist',
      palette: { base: '#e8ecf2', accent: '#4f6ef7', anchor: '#3b55d9' },
    },
    {
      id: 'warm-clay',
      labelZh: '暖陶奶杏',
      labelEn: 'Warm Clay',
      palette: { base: '#eee8df', accent: '#c96a42', anchor: '#3c2f2a' },
    },
    {
      id: 'celadon-mist',
      labelZh: '青瓷玉雾',
      labelEn: 'Celadon',
      palette: { base: '#e4ede8', accent: '#238669', anchor: '#1b433a' },
    },
    {
      id: 'lilac-porcelain',
      labelZh: '樱雾紫陶',
      labelEn: 'Lilac Clay',
      palette: { base: '#ece8f3', accent: '#7559eb', anchor: '#352869' },
    },
    {
      id: 'minimal-stone',
      labelZh: '极简冷石',
      labelEn: 'Minimal Stone',
      palette: { base: '#eaedf0', accent: '#2563eb', anchor: '#1e293b' },
    },
  ],
  cyber: [
    {
      id: 'ice-cyan',
      labelZh: '冰蓝电光青',
      labelEn: 'Ice Cyan',
      palette: { base: '#edf3f9', accent: '#0284c7', anchor: '#0a1628' },
    },
    {
      id: 'titanium-violet',
      labelZh: '银灰霓虹紫',
      labelEn: 'Titanium Violet',
      palette: { base: '#eff0f7', accent: '#6d28d9', anchor: '#15122b' },
    },
    {
      id: 'matrix-mint',
      labelZh: '矩阵薄荷绿',
      labelEn: 'Matrix Mint',
      palette: { base: '#ebf4f1', accent: '#059669', anchor: '#081f1a' },
    },
    {
      id: 'pulse-amber',
      labelZh: '脉冲琥珀橙',
      labelEn: 'Pulse Amber',
      palette: { base: '#f4f1ec', accent: '#d95d16', anchor: '#1c1714' },
    },
    {
      id: 'mono-hud',
      labelZh: '极客钛黑',
      labelEn: 'Mono HUD',
      palette: { base: '#eef1f5', accent: '#1e293b', anchor: '#0b1120' },
    },
  ],
};

type StoredPalettes = Partial<Record<CustomizableUiStyle, Partial<ThreeColorPalette>>>;

export function isCustomizableUiStyle(style: string): style is CustomizableUiStyle {
  return style === 'neumorphic' || style === 'cyber';
}

export function normalizeHex(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
  }
  return fallback;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, tInput: number) => {
    let t = tInput;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
}

function mixHex(hexA: string, hexB: string, weightB: number): string {
  const w = clamp(weightB, 0, 1);
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  return rgbToHex(r1 + (r2 - r1) * w, g1 + (g2 - g1) * w, b1 + (b2 - b1) * w);
}

function adjustHsl(hex: string, delta: { dS?: number; dL?: number }): string {
  const [r, g, b] = hexToRgb(hex);
  const [h, s, l] = rgbToHsl(r, g, b);
  const ns = clamp(s + (delta.dS ?? 0), 0, 1);
  const nl = clamp(l + (delta.dL ?? 0), 0.03, 0.98);
  const [nr, ng, nb] = hslToRgb(h, ns, nl);
  return rgbToHex(nr, ng, nb);
}

function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(3))})`;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastText(bgHex: string, lightInk = '#ffffff', darkInk = '#0f172a'): string {
  const lumBg = relativeLuminance(bgHex);
  // Saturated mid-tone accents (terracotta, emerald, cyan, indigo) look crisper with white ink;
  // only switch to dark ink when the surface is genuinely bright (yellows, pastels, light canvases).
  return lumBg > 0.38 ? darkInk : lightInk;
}

function getSafeStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    const storage = window.localStorage;
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      return storage;
    }
  } catch {
    return null;
  }
  return null;
}

export function getStoredUiPalettes(): Record<CustomizableUiStyle, ThreeColorPalette> {
  const defaults = {
    neumorphic: { ...DEFAULT_UI_PALETTES.neumorphic },
    cyber: { ...DEFAULT_UI_PALETTES.cyber },
  };
  const storage = getSafeStorage();
  if (!storage) return defaults;
  try {
    const raw = storage.getItem(CUSTOM_PALETTE_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as StoredPalettes;
    return {
      neumorphic: {
        base: normalizeHex(parsed.neumorphic?.base, defaults.neumorphic.base),
        accent: normalizeHex(parsed.neumorphic?.accent, defaults.neumorphic.accent),
        anchor: normalizeHex(parsed.neumorphic?.anchor, defaults.neumorphic.anchor),
      },
      cyber: {
        base: normalizeHex(parsed.cyber?.base, defaults.cyber.base),
        accent: normalizeHex(parsed.cyber?.accent, defaults.cyber.accent),
        anchor: normalizeHex(parsed.cyber?.anchor, defaults.cyber.anchor),
      },
    };
  } catch {
    return defaults;
  }
}

export function isDefaultPalette(
  style: CustomizableUiStyle,
  palette: ThreeColorPalette,
): boolean {
  const def = DEFAULT_UI_PALETTES[style];
  return (
    palette.base.toLowerCase() === def.base.toLowerCase() &&
    palette.accent.toLowerCase() === def.accent.toLowerCase() &&
    palette.anchor.toLowerCase() === def.anchor.toLowerCase()
  );
}

function buildNeumorphicVars(p: ThreeColorPalette): string {
  const base = normalizeHex(p.base, DEFAULT_UI_PALETTES.neumorphic.base);
  const accent = normalizeHex(p.accent, DEFAULT_UI_PALETTES.neumorphic.accent);
  const anchor = normalizeHex(p.anchor, DEFAULT_UI_PALETTES.neumorphic.anchor);

  const baseLum = relativeLuminance(base);
  const baseIsLight = baseLum >= 0.28;

  const paper2 = baseIsLight ? mixHex(base, '#000000', 0.04) : mixHex(base, '#ffffff', 0.05);
  const surfaceSubtle = baseIsLight ? mixHex(base, '#000000', 0.028) : mixHex(base, '#ffffff', 0.035);
  const hover = baseIsLight ? mixHex(base, '#000000', 0.05) : mixHex(base, '#ffffff', 0.07);

  const neuLightHex = baseIsLight ? mixHex(base, '#ffffff', 0.88) : mixHex(base, '#ffffff', 0.16);
  const neuDarkHex = baseIsLight
    ? adjustHsl(base, { dS: 0.07, dL: -0.22 })
    : adjustHsl(base, { dL: -0.14 });
  const rimHex = baseIsLight ? mixHex(base, '#ffffff', 0.92) : mixHex(base, '#ffffff', 0.14);

  const fg = contrastText(base, '#f8fafc', '#1e293b');
  const fg2 = baseIsLight ? mixHex(fg, base, 0.24) : mixHex(fg, base, 0.22);
  const muted = baseIsLight ? mixHex(fg, base, 0.42) : mixHex(fg, base, 0.4);
  const meta = baseIsLight ? mixHex(fg, base, 0.5) : mixHex(fg, base, 0.48);

  const accentOn = contrastText(accent, '#ffffff', '#0f172a');
  const accentLight = adjustHsl(accent, { dL: 0.06 });
  const accentHover = adjustHsl(accent, { dL: -0.07 });
  const accentActive = adjustHsl(accent, { dL: -0.13 });
  const darkAccent = adjustHsl(accent, { dL: 0.1 });

  const anchorLight = adjustHsl(anchor, { dL: 0.05 });
  const anchorDark = adjustHsl(anchor, { dL: -0.07 });
  const inkFg = contrastText(anchor, '#ffffff', '#111827');
  const inkIsDark = inkFg === '#ffffff';
  const inkMuted = inkIsDark ? 'rgba(248, 250, 252, 0.9)' : 'rgba(15, 23, 42, 0.74)';
  const inkBorder = inkIsDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(15, 23, 42, 0.14)';
  const inkChipBg = inkIsDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.08)';
  const inkChipBgStrong = inkIsDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(15, 23, 42, 0.14)';
  const gold = inkIsDark ? '#ffffff' : anchor;
  const goldOn = inkIsDark ? anchorDark : '#ffffff';

  const lightRules = `
html:root[data-ui-style='neumorphic'],
html:root[data-ui-style='neumorphic'][data-theme='light'] {
  --paper: ${base};
  --paper-2: ${paper2};
  --page-sheet: ${base};
  --bg: ${base};
  --surface: ${base};
  --surface-subtle: ${surfaceSubtle};
  --hover: ${hover};
  --topbar-bg: ${rgba(base, 0.88)};
  --topbar-ws-bg: ${rgba(base, 0.9)};
  --fg: ${fg};
  --fg-2: ${fg2};
  --muted: ${muted};
  --meta: ${meta};
  --border-soft: ${rgba(rimHex, baseIsLight ? 0.62 : 0.18)};
  --border: ${rgba(neuDarkHex, baseIsLight ? 0.42 : 0.6)};
  --border-strong: ${rgba(neuDarkHex, baseIsLight ? 0.58 : 0.75)};
  --divider-fade: ${rgba(neuDarkHex, 0.28)};
  --hairline-fill: ${rgba(neuDarkHex, 0.18)};
  --neu-light: ${rgba(neuLightHex, baseIsLight ? 0.94 : 0.65)};
  --neu-dark: ${rgba(neuDarkHex, baseIsLight ? 0.58 : 0.72)};
  --neu-dark-soft: ${rgba(neuDarkHex, baseIsLight ? 0.44 : 0.58)};
  --neu-shadow-edge: ${rgba(neuDarkHex, baseIsLight ? 0.24 : 0.36)};
  --neu-rim: ${rgba(rimHex, baseIsLight ? 0.7 : 0.14)};
  --accent: ${accent};
  --accent-on: ${accentOn};
  --accent-hover: ${accentHover};
  --accent-active: ${accentActive};
  --accent-soft: ${rgba(accent, 0.13)};
  --accent-bg: ${rgba(accent, 0.085)};
  --accent-border: ${rgba(accent, 0.36)};
  --btn-primary-bg: ${accent};
  --btn-primary-fg: ${accentOn};
  --btn-primary-hover: ${accentHover};
  --btn-ghost-hover: ${rgba(accent, 0.075)};
  --neu-accent-grad: linear-gradient(145deg, ${accentLight} 0%, ${accentHover} 100%);
  --neu-accent-grad-hover: linear-gradient(145deg, ${accent} 0%, ${accentActive} 100%);
  --neu-accent-shadow: 4px 4px 12px ${rgba(accent, 0.34)}, -3px -3px 8px var(--neu-light);
  --neu-accent-shadow-hover: 6px 6px 16px ${rgba(accent, 0.4)}, -4px -4px 10px var(--neu-light);
  --ink-bg: linear-gradient(145deg, ${anchorLight} 0%, ${anchorDark} 100%);
  --ink-fg: ${inkFg};
  --ink-muted: ${inkMuted};
  --ink-border: ${inkBorder};
  --ink-chip-bg: ${inkChipBg};
  --ink-chip-bg-strong: ${inkChipBgStrong};
  --gold: ${gold};
  --gold-on: ${goldOn};
  --gold-soft: ${inkIsDark ? 'rgba(255, 255, 255, 0.92)' : rgba(anchor, 0.86)};
  --gold-glow: ${rgba(accent, 0.34)};
  --elev-ink: 10px 14px 28px ${rgba(anchor, 0.3)}, -6px -6px 16px var(--neu-light);
  --focus-ring: 0 0 0 3px ${rgba(accent, 0.28)};
  --chart-1: ${accent};
  --chart-accent: ${accent};
  --chart-track: ${mixHex(base, '#000000', baseIsLight ? 0.065 : 0.16)};
}`;

  const darkCompanionRules = `
html:root[data-ui-style='neumorphic'][data-theme='dark'] {
  --accent: ${darkAccent};
  --accent-on: ${contrastText(darkAccent, '#ffffff', '#0b1120')};
  --accent-hover: ${adjustHsl(darkAccent, { dL: 0.06 })};
  --accent-soft: ${rgba(darkAccent, 0.18)};
  --accent-bg: ${rgba(darkAccent, 0.12)};
  --accent-border: ${rgba(darkAccent, 0.38)};
  --btn-primary-bg: ${darkAccent};
  --btn-primary-fg: ${contrastText(darkAccent, '#ffffff', '#0b1120')};
  --btn-primary-hover: ${adjustHsl(darkAccent, { dL: 0.06 })};
  --neu-accent-grad: linear-gradient(145deg, ${adjustHsl(darkAccent, { dL: 0.05 })} 0%, ${accent} 100%);
  --neu-accent-grad-hover: linear-gradient(145deg, ${adjustHsl(darkAccent, { dL: 0.1 })} 0%, ${darkAccent} 100%);
  --ink-bg: linear-gradient(145deg, ${anchorLight} 0%, ${anchorDark} 100%);
  --ink-fg: ${inkFg};
  --ink-muted: ${inkMuted};
  --chart-1: ${darkAccent};
  --chart-accent: ${darkAccent};
}`;

  return `${lightRules}\n${darkCompanionRules}`;
}

function buildCyberVars(p: ThreeColorPalette): string {
  const base = normalizeHex(p.base, DEFAULT_UI_PALETTES.cyber.base);
  const accent = normalizeHex(p.accent, DEFAULT_UI_PALETTES.cyber.accent);
  const anchor = normalizeHex(p.anchor, DEFAULT_UI_PALETTES.cyber.anchor);

  const baseLum = relativeLuminance(base);
  const baseIsLight = baseLum >= 0.28;

  const pageSheet = baseIsLight ? mixHex(base, '#ffffff', 0.78) : mixHex(base, '#ffffff', 0.08);
  const paper2 = baseIsLight ? mixHex(base, '#000000', 0.04) : mixHex(base, '#ffffff', 0.05);
  const surfaceSubtle = baseIsLight ? mixHex(base, '#ffffff', 0.22) : mixHex(base, '#ffffff', 0.12);
  const hover = baseIsLight ? mixHex(base, '#000000', 0.055) : mixHex(base, '#ffffff', 0.16);
  const borderBase = baseIsLight
    ? adjustHsl(base, { dS: 0.04, dL: -0.2 })
    : adjustHsl(base, { dL: 0.22 });

  const fg = contrastText(pageSheet, '#f0f9ff', '#0b1626');
  const fg2 = baseIsLight ? mixHex(fg, pageSheet, 0.2) : mixHex(fg, pageSheet, 0.2);
  const muted = baseIsLight ? mixHex(fg, pageSheet, 0.38) : mixHex(fg, pageSheet, 0.36);
  const meta = baseIsLight ? mixHex(fg, pageSheet, 0.48) : mixHex(fg, pageSheet, 0.46);

  const accentBright = adjustHsl(accent, { dL: 0.12 });
  const accentHover = adjustHsl(accent, { dL: -0.07 });
  const accentActive = adjustHsl(accent, { dL: -0.13 });
  const accentOn = contrastText(accent, '#ffffff', '#061321');
  const darkAccent = adjustHsl(accent, { dL: 0.14 });

  const anchorTop = adjustHsl(anchor, { dL: 0.05 });
  const anchorBottom = adjustHsl(anchor, { dL: -0.04 });
  const inkFg = contrastText(anchor, '#f0f9ff', '#0b1626');
  const inkIsDark = inkFg === '#f0f9ff';
  const inkMuted = inkIsDark ? mixHex(accentBright, '#ffffff', 0.56) : 'rgba(11, 22, 38, 0.72)';
  const gold = inkIsDark ? accentBright : accent;
  const goldOn = contrastText(gold, '#ffffff', '#061321');

  const lightRules = `
html:root[data-ui-style='cyber'],
html:root[data-ui-style='cyber'][data-theme='light'] {
  --paper: ${base};
  --paper-2: ${paper2};
  --page-sheet: ${pageSheet};
  --bg: ${pageSheet};
  --surface: ${base};
  --surface-subtle: ${surfaceSubtle};
  --hover: ${hover};
  --topbar-bg: ${rgba(pageSheet, 0.9)};
  --topbar-ws-bg: ${rgba(pageSheet, 0.92)};
  --fg: ${fg};
  --fg-2: ${fg2};
  --muted: ${muted};
  --meta: ${meta};
  --border-soft: ${mixHex(base, borderBase, 0.52)};
  --border: ${mixHex(base, borderBase, 0.92)};
  --border-strong: ${accent};
  --divider-fade: ${rgba(accent, 0.24)};
  --hairline-fill: ${rgba(accent, 0.08)};
  --cyber-cyan: ${accent};
  --cyber-cyan-bright: ${accentBright};
  --cyber-dot: ${rgba(accent, 0.2)};
  --cyber-wash: ${rgba(accent, 0.06)};
  --cyber-glow: 0 0 0 1px ${rgba(accent, 0.42)}, 0 8px 22px ${rgba(accent, 0.14)};
  --cyber-accent-grad: linear-gradient(135deg, ${accent} 0%, ${accentBright} 100%);
  --cyber-accent-grad-hover: linear-gradient(135deg, ${accentHover} 0%, ${accent} 100%);
  --cyber-accent-glow: 0 0 12px ${rgba(accent, 0.32)};
  --cyber-ink-grad: linear-gradient(160deg, ${anchorTop} 0%, ${anchorBottom} 100%);
  --cyber-scanline: ${inkIsDark ? rgba(accentBright, 0.045) : rgba(accent, 0.035)};
  --accent: ${accent};
  --accent-on: ${accentOn};
  --accent-hover: ${accentHover};
  --accent-active: ${accentActive};
  --accent-soft: ${rgba(accent, 0.13)};
  --accent-bg: ${rgba(accent, 0.085)};
  --accent-border: ${rgba(accent, 0.44)};
  --btn-primary-bg: ${accent};
  --btn-primary-fg: ${accentOn};
  --btn-primary-hover: ${accentHover};
  --btn-ghost-hover: ${rgba(accent, 0.08)};
  --ink-bg: ${anchor};
  --ink-fg: ${inkFg};
  --ink-muted: ${inkMuted};
  --ink-border: ${rgba(accent, 0.48)};
  --ink-chip-bg: ${inkIsDark ? rgba(accentBright, 0.14) : rgba(accent, 0.1)};
  --ink-chip-bg-strong: ${inkIsDark ? rgba(accentBright, 0.22) : rgba(accent, 0.18)};
  --gold: ${gold};
  --gold-on: ${goldOn};
  --gold-soft: ${accentBright};
  --gold-glow: ${rgba(accentBright, 0.46)};
  --elev-ink: 0 12px 32px ${rgba(anchor, 0.28)}, 0 0 0 1px ${rgba(accent, 0.42)};
  --focus-ring: 0 0 0 3px ${rgba(accent, 0.26)};
  --chart-1: ${accent};
  --chart-accent: ${accent};
  --chart-track: ${mixHex(base, '#000000', baseIsLight ? 0.07 : 0.15)};
}`;

  const darkCompanionRules = `
html:root[data-ui-style='cyber'][data-theme='dark'] {
  --cyber-cyan: ${darkAccent};
  --cyber-cyan-bright: ${adjustHsl(darkAccent, { dL: 0.1 })};
  --cyber-dot: ${rgba(darkAccent, 0.18)};
  --cyber-wash: ${rgba(darkAccent, 0.08)};
  --cyber-accent-grad: linear-gradient(135deg, ${accent} 0%, ${darkAccent} 100%);
  --cyber-accent-grad-hover: linear-gradient(135deg, ${darkAccent} 0%, ${adjustHsl(darkAccent, { dL: 0.08 })} 100%);
  --cyber-ink-grad: linear-gradient(160deg, ${anchorTop} 0%, ${anchorBottom} 100%);
  --accent: ${darkAccent};
  --accent-on: ${contrastText(darkAccent, '#ffffff', '#04111d')};
  --accent-hover: ${adjustHsl(darkAccent, { dL: 0.08 })};
  --accent-soft: ${rgba(darkAccent, 0.16)};
  --accent-bg: ${rgba(darkAccent, 0.1)};
  --accent-border: ${rgba(darkAccent, 0.42)};
  --btn-primary-bg: ${darkAccent};
  --btn-primary-fg: ${contrastText(darkAccent, '#ffffff', '#04111d')};
  --btn-primary-hover: ${adjustHsl(darkAccent, { dL: 0.08 })};
  --gold: ${darkAccent};
  --gold-on: ${contrastText(darkAccent, '#ffffff', '#04111d')};
  --chart-1: ${darkAccent};
  --chart-accent: ${darkAccent};
}`;

  return `${lightRules}\n${darkCompanionRules}`;
}

export function buildAllCustomPalettesCss(
  palettes: Record<CustomizableUiStyle, ThreeColorPalette>,
): string {
  const blocks: string[] = [];
  if (!isDefaultPalette('neumorphic', palettes.neumorphic)) {
    blocks.push(buildNeumorphicVars(palettes.neumorphic));
  }
  if (!isDefaultPalette('cyber', palettes.cyber)) {
    blocks.push(buildCyberVars(palettes.cyber));
  }
  return blocks.join('\n').trim();
}

function injectPaletteCss(cssText: string): void {
  if (typeof document === 'undefined' || !document.head) return;
  let el = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (!cssText) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ELEMENT_ID;
  }
  el.textContent = cssText;
  document.head.appendChild(el);
}

export function applyUiPalettes(
  palettes: Record<CustomizableUiStyle, ThreeColorPalette>,
  options?: { persist?: boolean; notify?: boolean },
): Record<CustomizableUiStyle, ThreeColorPalette> {
  const persist = options?.persist !== false;
  const notify = options?.notify !== false;
  const normalized: Record<CustomizableUiStyle, ThreeColorPalette> = {
    neumorphic: {
      base: normalizeHex(palettes.neumorphic.base, DEFAULT_UI_PALETTES.neumorphic.base),
      accent: normalizeHex(palettes.neumorphic.accent, DEFAULT_UI_PALETTES.neumorphic.accent),
      anchor: normalizeHex(palettes.neumorphic.anchor, DEFAULT_UI_PALETTES.neumorphic.anchor),
    },
    cyber: {
      base: normalizeHex(palettes.cyber.base, DEFAULT_UI_PALETTES.cyber.base),
      accent: normalizeHex(palettes.cyber.accent, DEFAULT_UI_PALETTES.cyber.accent),
      anchor: normalizeHex(palettes.cyber.anchor, DEFAULT_UI_PALETTES.cyber.anchor),
    },
  };

  const cssText = buildAllCustomPalettesCss(normalized);
  injectPaletteCss(cssText);

  if (persist) {
    const storage = getSafeStorage();
    if (storage) {
      try {
        storage.setItem(CUSTOM_PALETTE_STORAGE_KEY, JSON.stringify(normalized));
        if (cssText) storage.setItem(CUSTOM_PALETTE_CSS_KEY, cssText);
        else storage.removeItem(CUSTOM_PALETTE_CSS_KEY);
      } catch {
        // Ignore storage errors in restricted environments.
      }
    }
  }

  if (notify && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(PALETTE_CHANGE_EVENT, { detail: { palettes: normalized } }),
    );
  }

  return normalized;
}

export function initUiPalettes(): Record<CustomizableUiStyle, ThreeColorPalette> {
  return applyUiPalettes(getStoredUiPalettes(), { persist: false, notify: false });
}

export function updateStylePalette(
  style: CustomizableUiStyle,
  patch: Partial<ThreeColorPalette>,
): Record<CustomizableUiStyle, ThreeColorPalette> {
  const current = getStoredUiPalettes();
  const next: Record<CustomizableUiStyle, ThreeColorPalette> = {
    ...current,
    [style]: {
      ...current[style],
      ...(patch.base ? { base: normalizeHex(patch.base, current[style].base) } : {}),
      ...(patch.accent ? { accent: normalizeHex(patch.accent, current[style].accent) } : {}),
      ...(patch.anchor ? { anchor: normalizeHex(patch.anchor, current[style].anchor) } : {}),
    },
  };
  return applyUiPalettes(next);
}

export function resetStylePalette(
  style: CustomizableUiStyle,
): Record<CustomizableUiStyle, ThreeColorPalette> {
  const current = getStoredUiPalettes();
  const next: Record<CustomizableUiStyle, ThreeColorPalette> = {
    ...current,
    [style]: { ...DEFAULT_UI_PALETTES[style] },
  };
  return applyUiPalettes(next);
}

export function useUiPalettes() {
  const [palettes, setPalettes] = useState<Record<CustomizableUiStyle, ThreeColorPalette>>(() =>
    getStoredUiPalettes(),
  );

  useEffect(() => {
    setPalettes(initUiPalettes());
    if (typeof window === 'undefined') return;

    const onCustom = (event: Event) => {
      const detail = (
        event as CustomEvent<{ palettes?: Record<CustomizableUiStyle, ThreeColorPalette> }>
      ).detail;
      if (detail?.palettes) {
        setPalettes(detail.palettes);
        return;
      }
      setPalettes(initUiPalettes());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== CUSTOM_PALETTE_STORAGE_KEY) return;
      setPalettes(initUiPalettes());
    };
    window.addEventListener(PALETTE_CHANGE_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(PALETTE_CHANGE_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setColor = useCallback(
    (style: CustomizableUiStyle, slot: keyof ThreeColorPalette, hex: string) => {
      setPalettes(updateStylePalette(style, { [slot]: hex }));
    },
    [],
  );

  const setPalette = useCallback((style: CustomizableUiStyle, palette: ThreeColorPalette) => {
    setPalettes(updateStylePalette(style, palette));
  }, []);

  const resetPalette = useCallback((style: CustomizableUiStyle) => {
    setPalettes(resetStylePalette(style));
  }, []);

  return { palettes, setColor, setPalette, resetPalette };
}
