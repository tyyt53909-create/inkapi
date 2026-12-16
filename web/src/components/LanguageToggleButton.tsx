import { Globe } from 'lucide-react';
import { useI18n } from '../i18n';

export interface LanguageToggleButtonProps {
  size?: 'compact' | 'full';
  className?: string;
}

export function LanguageToggleButton(props: LanguageToggleButtonProps) {
  const { size = 'compact', className = '' } = props;
  const { locale, setLocale, t } = useI18n();
  const isEn = locale === 'en';

  return (
    <div
      className={`lang-toggle-pill ${size === 'full' ? 'lang-toggle-full' : 'lang-toggle-compact'} ${className}`.trim()}
      role="group"
      aria-label={t('common.languageLabel')}
    >
      {size === 'full' && (
        <span className="lang-toggle-icon" aria-hidden="true">
          <Globe size={13} strokeWidth={1.8} />
        </span>
      )}
      <button
        type="button"
        className={`lang-toggle-opt ${!isEn ? 'is-active' : ''}`}
        aria-pressed={!isEn}
        aria-label={t('common.switchToZh')}
        onClick={() => setLocale('zh-CN')}
      >
        中
      </button>
      <span className="lang-toggle-sep" aria-hidden="true">
        /
      </span>
      <button
        type="button"
        className={`lang-toggle-opt ${isEn ? 'is-active' : ''}`}
        aria-pressed={isEn}
        aria-label={t('common.switchToEn')}
        onClick={() => setLocale('en')}
      >
        EN
      </button>
    </div>
  );
}
