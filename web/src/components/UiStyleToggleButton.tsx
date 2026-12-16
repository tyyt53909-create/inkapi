import {
  BookOpen,
  Check,
  Cpu,
  Layers,
  Palette,
  RotateCcw,
  Terminal,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n, useT } from '../i18n';
import { useUiStyle, type UiStyle } from '../utils/theme';
import {
  isCustomizableUiStyle,
  isDefaultPalette,
  normalizeHex,
  UI_PALETTE_PRESETS,
  useUiPalettes,
  type CustomizableUiStyle,
  type ThreeColorPalette,
} from '../utils/theme-palette';

export interface UiStyleToggleButtonProps {
  variant?: 'icon' | 'pill' | 'cards';
  className?: string;
}

interface StyleMeta {
  id: UiStyle;
  labelKey:
    | 'nav.actions.uiStyleEditorialShort'
    | 'nav.actions.uiStyleNeumorphicShort'
    | 'nav.actions.uiStyleCyberShort'
    | 'nav.actions.uiStyleSwissShort';
  descKey:
    | 'nav.actions.uiStyleEditorialDesc'
    | 'nav.actions.uiStyleNeumorphicDesc'
    | 'nav.actions.uiStyleCyberDesc'
    | 'nav.actions.uiStyleSwissDesc';
  defaultSwatches: [string, string, string];
}

const STYLE_METAS: readonly StyleMeta[] = [
  {
    id: 'editorial',
    labelKey: 'nav.actions.uiStyleEditorialShort',
    descKey: 'nav.actions.uiStyleEditorialDesc',
    defaultSwatches: ['#faf8f4', '#8a682d', '#4f7a58'],
  },
  {
    id: 'neumorphic',
    labelKey: 'nav.actions.uiStyleNeumorphicShort',
    descKey: 'nav.actions.uiStyleNeumorphicDesc',
    defaultSwatches: ['#e8ecf2', '#4f6ef7', '#3b55d9'],
  },
  {
    id: 'cyber',
    labelKey: 'nav.actions.uiStyleCyberShort',
    descKey: 'nav.actions.uiStyleCyberDesc',
    defaultSwatches: ['#edf3f9', '#0284c7', '#0a1628'],
  },
  {
    id: 'swiss',
    labelKey: 'nav.actions.uiStyleSwissShort',
    descKey: 'nav.actions.uiStyleSwissDesc',
    defaultSwatches: ['#f2f2ee', '#141413', '#ea580c'],
  },
];

function renderStyleIcon(style: UiStyle, size: number) {
  if (style === 'neumorphic') return <Layers size={size} strokeWidth={1.85} />;
  if (style === 'cyber') return <Terminal size={size} strokeWidth={1.85} />;
  if (style === 'swiss') return <Cpu size={size} strokeWidth={1.85} />;
  return <BookOpen size={size} strokeWidth={1.85} />;
}

function ColorSlotInput(props: {
  label: string;
  hint?: string;
  value: string;
  compact?: boolean;
  onChange: (hex: string) => void;
}) {
  const [draft, setDraft] = useState(props.value);

  useEffect(() => {
    setDraft(props.value);
  }, [props.value]);

  const handleTextChange = (raw: string) => {
    const cleaned = raw.startsWith('#') ? raw : `#${raw}`;
    setDraft(cleaned);
    if (/^#[0-9a-fA-F]{6}$/.test(cleaned.trim())) {
      props.onChange(cleaned.trim().toLowerCase());
    }
  };

  const handleTextBlur = () => {
    const normalized = normalizeHex(draft, props.value);
    setDraft(normalized);
    if (normalized !== props.value) {
      props.onChange(normalized);
    }
  };

  if (props.compact) {
    return (
      <label className="ui-palette-mini-slot">
        <span className="ui-palette-mini-label">{props.label}</span>
        <span className="ui-palette-mini-control">
          <input
            type="color"
            className="ui-palette-color-native"
            value={props.value}
            aria-label={props.label}
            onChange={(e) => props.onChange(e.target.value)}
          />
          <span className="ui-palette-mini-hex tabular">
            {props.value.toUpperCase()}
          </span>
        </span>
      </label>
    );
  }

  return (
    <div className="ui-palette-slot">
      <div className="ui-palette-slot-head">
        <span className="ui-palette-slot-label">{props.label}</span>
        {props.hint && (
          <span className="ui-palette-slot-hint">{props.hint}</span>
        )}
      </div>
      <div className="ui-palette-slot-input-row">
        <label className="ui-palette-swatch-trigger" title={props.label}>
          <input
            type="color"
            className="ui-palette-color-native"
            value={props.value}
            aria-label={props.label}
            onChange={(e) => props.onChange(e.target.value)}
          />
        </label>
        <input
          type="text"
          className="ui-palette-hex-input tabular"
          value={draft.toUpperCase()}
          maxLength={7}
          spellCheck={false}
          aria-label={`${props.label} HEX`}
          onChange={(e) => handleTextChange(e.target.value)}
          onBlur={handleTextBlur}
        />
      </div>
    </div>
  );
}

function ThemePaletteEditor(props: {
  styleId: CustomizableUiStyle;
  palette: ThreeColorPalette;
  compact?: boolean;
  onSetColor: (slot: keyof ThreeColorPalette, hex: string) => void;
  onSelectPreset: (palette: ThreeColorPalette) => void;
  onReset: () => void;
}) {
  const t = useT();
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const presets = UI_PALETTE_PRESETS[props.styleId];
  const isDefault = isDefaultPalette(props.styleId, props.palette);
  const styleLabel =
    props.styleId === 'neumorphic'
      ? t('nav.actions.uiStyleNeumorphicShort')
      : t('nav.actions.uiStyleCyberShort');

  const isPresetActive = (p: ThreeColorPalette) =>
    p.base.toLowerCase() === props.palette.base.toLowerCase() &&
    p.accent.toLowerCase() === props.palette.accent.toLowerCase() &&
    p.anchor.toLowerCase() === props.palette.anchor.toLowerCase();

  if (props.compact) {
    return (
      <div className="ui-palette-popover-section">
        <div className="ui-palette-popover-head">
          <span className="ui-palette-popover-title">
            <Palette size={12} strokeWidth={1.9} />
            <span>{t('nav.actions.uiPaletteTitle')}</span>
          </span>
          <button
            type="button"
            className="ui-palette-reset-link"
            disabled={isDefault}
            onClick={props.onReset}
            title={t('nav.actions.uiPaletteReset')}
          >
            <RotateCcw size={11} strokeWidth={2} />
            <span>{t('nav.actions.uiPaletteReset')}</span>
          </button>
        </div>

        <div className="ui-palette-mini-grid">
          <ColorSlotInput
            compact
            label={t('nav.actions.uiPaletteBaseLabel')}
            value={props.palette.base}
            onChange={(hex) => props.onSetColor('base', hex)}
          />
          <ColorSlotInput
            compact
            label={t('nav.actions.uiPaletteAccentLabel')}
            value={props.palette.accent}
            onChange={(hex) => props.onSetColor('accent', hex)}
          />
          <ColorSlotInput
            compact
            label={t('nav.actions.uiPaletteAnchorLabel')}
            value={props.palette.anchor}
            onChange={(hex) => props.onSetColor('anchor', hex)}
          />
        </div>

        <div className="ui-palette-preset-dots" role="group" aria-label={t('nav.actions.uiPalettePresetsLabel')}>
          {presets.map((preset) => {
            const active = isPresetActive(preset.palette);
            const label = isEn ? preset.labelEn : preset.labelZh;
            return (
              <button
                key={preset.id}
                type="button"
                className={`ui-palette-preset-pill is-mini${active ? ' is-active' : ''}`}
                onClick={() => props.onSelectPreset(preset.palette)}
                title={label}
              >
                <span className="ui-style-swatches" aria-hidden="true">
                  <i style={{ background: preset.palette.base }} />
                  <i style={{ background: preset.palette.accent }} />
                  <i style={{ background: preset.palette.anchor }} />
                </span>
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="ui-palette-panel">
      <div className="ui-palette-panel-head">
        <div className="ui-palette-panel-title-wrap">
          <Palette size={14} strokeWidth={1.9} />
          <span className="ui-palette-panel-title">
            {t('nav.actions.uiPaletteTitle')} · {styleLabel}
          </span>
        </div>
        <button
          type="button"
          className="ui-palette-reset-btn"
          disabled={isDefault}
          onClick={props.onReset}
        >
          <RotateCcw size={12} strokeWidth={2} />
          <span>{t('nav.actions.uiPaletteReset')}</span>
        </button>
      </div>

      <div className="ui-palette-presets-row" role="group" aria-label={t('nav.actions.uiPalettePresetsLabel')}>
        {presets.map((preset) => {
          const active = isPresetActive(preset.palette);
          const label = isEn ? preset.labelEn : preset.labelZh;
          return (
            <button
              key={preset.id}
              type="button"
              className={`ui-palette-preset-pill${active ? ' is-active' : ''}`}
              onClick={() => props.onSelectPreset(preset.palette)}
            >
              <span className="ui-style-swatches" aria-hidden="true">
                <i style={{ background: preset.palette.base }} />
                <i style={{ background: preset.palette.accent }} />
                <i style={{ background: preset.palette.anchor }} />
              </span>
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      <div className="ui-palette-slots-grid">
        <ColorSlotInput
          label={t('nav.actions.uiPaletteBaseLabel')}
          hint={
            props.styleId === 'neumorphic'
              ? t('nav.actions.uiPaletteBaseHintNeu')
              : t('nav.actions.uiPaletteBaseHintCyber')
          }
          value={props.palette.base}
          onChange={(hex) => props.onSetColor('base', hex)}
        />
        <ColorSlotInput
          label={t('nav.actions.uiPaletteAccentLabel')}
          hint={
            props.styleId === 'neumorphic'
              ? t('nav.actions.uiPaletteAccentHintNeu')
              : t('nav.actions.uiPaletteAccentHintCyber')
          }
          value={props.palette.accent}
          onChange={(hex) => props.onSetColor('accent', hex)}
        />
        <ColorSlotInput
          label={t('nav.actions.uiPaletteAnchorLabel')}
          hint={
            props.styleId === 'neumorphic'
              ? t('nav.actions.uiPaletteAnchorHintNeu')
              : t('nav.actions.uiPaletteAnchorHintCyber')
          }
          value={props.palette.anchor}
          onChange={(hex) => props.onSetColor('anchor', hex)}
        />
      </div>

      <div className="ui-palette-foot-hint">
        {t('nav.actions.uiPaletteAutoContrastHint')}
      </div>
    </div>
  );
}

export function UiStyleToggleButton(props: UiStyleToggleButtonProps) {
  const { variant = 'icon', className = '' } = props;
  const { style, setStyle } = useUiStyle();
  const { palettes, setColor, setPalette, resetPalette } = useUiPalettes();
  const t = useT();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number }>({
    top: 0,
    left: 0,
  });

  const customizableStyle: CustomizableUiStyle | null = isCustomizableUiStyle(
    style,
  )
    ? style
    : null;

  const getSwatchesForMeta = (meta: StyleMeta): [string, string, string] => {
    if (isCustomizableUiStyle(meta.id)) {
      const p = palettes[meta.id];
      return [p.base, p.accent, p.anchor];
    }
    return meta.defaultSwatches;
  };

  const currentMeta =
    STYLE_METAS.find((m) => m.id === style) ?? STYLE_METAS[0]!;
  const currentLabel = t(currentMeta.labelKey);
  const switchLabel = `${t('nav.actions.uiStyleSwitchLabel')}（${currentLabel}）`;

  useEffect(() => {
    if (!open) return;

    const updatePos = () => {
      const btn = triggerRef.current;
      if (!btn || typeof window === 'undefined') return;
      const rect = btn.getBoundingClientRect();
      const menuWidth = 310;
      const estimatedHeight = customizableStyle ? 468 : 304;
      const actualHeight = menuRef.current?.offsetHeight || estimatedHeight;
      const menuHeight = Math.min(actualHeight, window.innerHeight - 20);
      const margin = 10;

      // Prefer opening above if trigger sits near bottom (e.g. sidebar footer)
      const spaceBelow = window.innerHeight - rect.bottom;
      const top =
        spaceBelow < menuHeight + margin && rect.top > menuHeight + margin
          ? Math.max(margin, rect.top - menuHeight - 8)
          : Math.max(
              margin,
              Math.min(
                window.innerHeight - menuHeight - margin,
                rect.bottom + 8,
              ),
            );
      const left = Math.min(
        window.innerWidth - menuWidth - margin,
        Math.max(margin, rect.left),
      );
      setMenuPos({ top, left });
    };

    updatePos();
    const raf = window.requestAnimationFrame(updatePos);

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };

    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', updatePos);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', updatePos);
    };
  }, [open, customizableStyle]);

  if (variant === 'cards') {
    return (
      <div className={`ui-style-picker-wrap ${className}`.trim()}>
        <div
          className="ui-style-picker"
          role="radiogroup"
          aria-label={t('nav.actions.uiStyleSectionLabel')}
        >
          {STYLE_METAS.map((meta) => {
            const selected = style === meta.id;
            const swatches = getSwatchesForMeta(meta);
            return (
              <button
                key={meta.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`ui-style-card${selected ? ' is-selected' : ''}`}
                onClick={() => setStyle(meta.id)}
              >
                <div className="ui-style-card-head">
                  <span className="ui-style-card-title">
                    {renderStyleIcon(meta.id, 14)}
                    <span>{t(meta.labelKey)}</span>
                  </span>
                  <span className="ui-style-swatches" aria-hidden="true">
                    {swatches.map((hex, i) => (
                      <i key={i} style={{ background: hex }} />
                    ))}
                  </span>
                </div>
                <div className="ui-style-card-desc">{t(meta.descKey)}</div>
              </button>
            );
          })}
        </div>

        {customizableStyle && (
          <ThemePaletteEditor
            styleId={customizableStyle}
            palette={palettes[customizableStyle]}
            onSetColor={(slot, hex) => setColor(customizableStyle, slot, hex)}
            onSelectPreset={(p) => setPalette(customizableStyle, p)}
            onReset={() => resetPalette(customizableStyle)}
          />
        )}
      </div>
    );
  }

  const popover =
    open && typeof document !== 'undefined' && document.body
      ? createPortal(
          <div
            ref={menuRef}
            className="ui-style-popover"
            role="menu"
            aria-label={t('nav.actions.uiStyleSectionLabel')}
            style={{ top: menuPos.top, left: menuPos.left }}
          >
            <div className="ui-style-popover-head">
              <Palette size={13} strokeWidth={1.85} />
              <span>{t('nav.actions.uiStyleSectionLabel')}</span>
            </div>
            <div className="ui-style-popover-list">
              {STYLE_METAS.map((meta) => {
                const selected = style === meta.id;
                const swatches = getSwatchesForMeta(meta);
                return (
                  <button
                    key={meta.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={`ui-style-popover-item${selected ? ' is-selected' : ''}`}
                    onClick={() => {
                      setStyle(meta.id);
                      if (!isCustomizableUiStyle(meta.id)) {
                        setOpen(false);
                      }
                    }}
                  >
                    <div className="ui-style-popover-item-top">
                      <span className="ui-style-popover-item-title">
                        {renderStyleIcon(meta.id, 14)}
                        <span>{t(meta.labelKey)}</span>
                      </span>
                      <span className="ui-style-popover-right">
                        <span className="ui-style-swatches" aria-hidden="true">
                          {swatches.map((hex, i) => (
                            <i key={i} style={{ background: hex }} />
                          ))}
                        </span>
                        {selected && <Check size={13} strokeWidth={2.4} />}
                      </span>
                    </div>
                    <div className="ui-style-popover-item-desc">
                      {t(meta.descKey)}
                    </div>
                  </button>
                );
              })}
            </div>

            {customizableStyle && (
              <ThemePaletteEditor
                compact
                styleId={customizableStyle}
                palette={palettes[customizableStyle]}
                onSetColor={(slot, hex) =>
                  setColor(customizableStyle, slot, hex)
                }
                onSelectPreset={(p) => setPalette(customizableStyle, p)}
                onReset={() => resetPalette(customizableStyle)}
              />
            )}
          </div>,
          document.body,
        )
      : null;

  if (variant === 'pill') {
    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          className={`theme-toggle-btn theme-toggle-pill ui-style-toggle-btn ${className}`.trim()}
          onClick={() => setOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={switchLabel}
          title={switchLabel}
        >
          {renderStyleIcon(style, 14)}
          <span>{currentLabel}</span>
        </button>
        {popover}
      </>
    );
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`theme-toggle-btn ui-style-toggle-btn ${className}`.trim()}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={switchLabel}
        title={switchLabel}
      >
        {renderStyleIcon(style, 15)}
      </button>
      {popover}
    </>
  );
}
