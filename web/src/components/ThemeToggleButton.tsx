import { Moon, Sun } from 'lucide-react';
import { useT } from '../i18n';
import { useTheme } from '../utils/theme';

export interface ThemeToggleButtonProps {
  variant?: 'icon' | 'pill' | 'nav';
  className?: string;
}

export function ThemeToggleButton(props: ThemeToggleButtonProps) {
  const { variant = 'icon', className = '' } = props;
  const { isDark, toggle } = useTheme();
  const t = useT();
  const label = isDark
    ? t('nav.actions.themeToLight')
    : t('nav.actions.themeToDark');
  const shortLabel = isDark
    ? t('nav.actions.themeLightShort')
    : t('nav.actions.themeDarkShort');

  if (variant === 'nav') {
    return (
      <button
        type="button"
        className={`nav-item ${className}`.trim()}
        onClick={toggle}
        aria-label={label}
        title={label}
      >
        <span className="nav-item-left">
          {isDark ? (
            <Sun size={16} strokeWidth={1.75} />
          ) : (
            <Moon size={16} strokeWidth={1.75} />
          )}
          <span>{shortLabel}</span>
        </span>
      </button>
    );
  }

  if (variant === 'pill') {
    return (
      <button
        type="button"
        className={`theme-toggle-btn theme-toggle-pill ${className}`.trim()}
        onClick={toggle}
        aria-label={label}
        title={label}
      >
        {isDark ? (
          <Sun size={14} strokeWidth={1.8} />
        ) : (
          <Moon size={14} strokeWidth={1.8} />
        )}
        <span>{shortLabel}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      className={`theme-toggle-btn ${className}`.trim()}
      onClick={toggle}
      aria-label={label}
      title={label}
    >
      {isDark ? (
        <Sun size={15} strokeWidth={1.8} />
      ) : (
        <Moon size={15} strokeWidth={1.8} />
      )}
    </button>
  );
}
