import { CornerDownLeft, Search } from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';

export interface CommandPaletteItem {
  id: string;
  label: string;
  description?: string;
  group: string;
  keywords?: string[];
  shortcut?: string;
  icon?: ReactNode;
  onSelect: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  items: CommandPaletteItem[];
  placeholder?: string;
}

export function useCommandPaletteShortcut(onToggle: () => void): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        onToggle();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onToggle]);
}

function matchesQuery(item: CommandPaletteItem, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  const haystack = [
    item.label,
    item.description ?? '',
    item.group,
    ...(item.keywords ?? []),
  ]
    .join(' ')
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function CommandPalette(props: CommandPaletteProps) {
  const { isEn, t } = useI18n();
  const {
    open,
    onClose,
    items,
    placeholder = t('admin.commandPalette.placeholder'),
  } = props;

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());

  const filteredItems = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return items.filter((item) => matchesQuery(item, normalized));
  }, [items, query]);

  const grouped = useMemo(() => {
    const groups: Array<{
      title: string;
      entries: Array<{ item: CommandPaletteItem; flatIndex: number }>;
    }> = [];
    const groupMap = new Map<
      string,
      Array<{ item: CommandPaletteItem; flatIndex: number }>
    >();

    filteredItems.forEach((item, flatIndex) => {
      let bucket = groupMap.get(item.group);
      if (!bucket) {
        bucket = [];
        groupMap.set(item.group, bucket);
        groups.push({ title: item.group, entries: bucket });
      }
      bucket.push({ item, flatIndex });
    });

    return groups;
  }, [filteredItems]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    if (typeof window !== 'undefined') {
      const raf = window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [open]);

  useEffect(() => {
    setActiveIndex((prev) => {
      if (filteredItems.length === 0) return 0;
      return Math.min(prev, filteredItems.length - 1);
    });
  }, [filteredItems.length]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onGlobalKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const el = itemRefs.current.get(activeIndex);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, open]);

  if (!open) return null;

  const executeItem = (item: CommandPaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.onSelect();
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (filteredItems.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filteredItems.length);
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (filteredItems.length > 0) {
        setActiveIndex(
          (prev) => (prev - 1 + filteredItems.length) % filteredItems.length,
        );
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      executeItem(filteredItems[activeIndex]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };

  const content = (
    <div
      className="cmdk-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="cmdk-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('nav.actions.commandPalette')}
      >
        <div className="cmdk-input-wrap">
          <Search size={17} strokeWidth={1.8} className="cmdk-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="cmdk-input"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder={placeholder}
            aria-label={t('common.search')}
          />
          <kbd className="cmdk-kbd">Esc</kbd>
        </div>

        <div className="cmdk-list" role="listbox" aria-label={t('nav.actions.commandPalette')}>
          {grouped.length === 0 ? (
            <div className="cmdk-empty">{t('admin.commandPalette.noMatch')}</div>
          ) : (
            grouped.map((group) => (
              <div key={group.title} className="cmdk-group">
                <div className="cmdk-group-title">{group.title}</div>
                {group.entries.map(({ item, flatIndex }) => {
                  const isActive = flatIndex === activeIndex;
                  return (
                    <button
                      key={item.id}
                      ref={(node) => {
                        if (node) itemRefs.current.set(flatIndex, node);
                        else itemRefs.current.delete(flatIndex);
                      }}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`cmdk-item ${isActive ? 'is-active' : ''}`}
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onClick={() => executeItem(item)}
                    >
                      <span className="cmdk-item-main">
                        {item.icon && (
                          <span className="cmdk-item-icon">{item.icon}</span>
                        )}
                        <span className="cmdk-item-text">
                          <span className="cmdk-item-label">{item.label}</span>
                          {item.description && (
                            <span className="cmdk-item-desc">
                              {item.description}
                            </span>
                          )}
                        </span>
                      </span>
                      {item.shortcut ? (
                        <kbd className="cmdk-kbd">{item.shortcut}</kbd>
                      ) : isActive ? (
                        <kbd className="cmdk-kbd" aria-hidden="true">
                          <CornerDownLeft size={11} strokeWidth={1.8} />
                        </kbd>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="cmdk-footer">
          <div className="cmdk-footer-hints">
            <span className="cmdk-footer-hint">
              <kbd className="cmdk-kbd">↑</kbd>
              <kbd className="cmdk-kbd">↓</kbd>
              <span>{isEn ? 'Select' : '选择'}</span>
            </span>
            <span className="cmdk-footer-hint">
              <kbd className="cmdk-kbd">↵</kbd>
              <span>{isEn ? 'Run' : '执行'}</span>
            </span>
          </div>
          <span>Flash Studio · {t('nav.actions.commandPalette')}</span>
        </div>
      </div>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) {
    return content;
  }

  return createPortal(content, document.body);
}
