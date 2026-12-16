import { X } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export type SheetDrawerSize = 'sm' | 'md' | 'lg' | 'xl';

export interface SheetDrawerNavItem {
  id: string;
  label: string;
  badge?: string | number;
}

export interface SheetDrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  size?: SheetDrawerSize;
  onClose: () => void;
  navItems?: SheetDrawerNavItem[];
  activeNavId?: string;
  onSelectNav?: (id: string) => void;
  headerExtra?: ReactNode;
  footer?: ReactNode;
  bodyClassName?: string;
  children: ReactNode;
}

let activeScrollLockCount = 0;
let previousBodyOverflow = '';

function lockBodyScroll() {
  if (typeof document === 'undefined' || !document.body) return;
  if (activeScrollLockCount === 0) {
    previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  activeScrollLockCount += 1;
}

function unlockBodyScroll() {
  if (typeof document === 'undefined' || !document.body) return;
  activeScrollLockCount = Math.max(0, activeScrollLockCount - 1);
  if (activeScrollLockCount === 0) {
    document.body.style.overflow = previousBodyOverflow;
  }
}

export function SheetDrawer(props: SheetDrawerProps) {
  const {
    open,
    title,
    subtitle,
    size = 'lg',
    onClose,
    navItems,
    activeNavId,
    onSelectNav,
    headerExtra,
    footer,
    bodyClassName = '',
    children,
  } = props;

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    lockBodyScroll();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      unlockBodyScroll();
    };
  }, [open, onClose]);

  if (!open) return null;

  const content = (
    <div
      className="sheet-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className={`sheet-panel sheet-${size}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="sheet-header">
          <div className="sheet-heading">
            <h3 className="sheet-title">{title}</h3>
            {subtitle && <p className="sheet-subtitle">{subtitle}</p>}
          </div>
          <div className="sheet-header-actions">
            {headerExtra}
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={onClose}
              aria-label="关闭抽屉"
            >
              <X size={18} strokeWidth={1.75} />
            </button>
          </div>
        </div>

        {navItems && navItems.length > 0 && (
          <nav className="sheet-nav" aria-label={`${title}分区导航`}>
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`sheet-nav-btn ${activeNavId === item.id ? 'active' : ''}`}
                onClick={() => onSelectNav?.(item.id)}
              >
                <span>{item.label}</span>
                {item.badge !== undefined && item.badge !== '' && (
                  <span className="sheet-nav-badge">{item.badge}</span>
                )}
              </button>
            ))}
          </nav>
        )}

        <div className={`sheet-body ${bodyClassName}`.trim()}>{children}</div>

        {footer && <div className="sheet-footer">{footer}</div>}
      </div>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) {
    return content;
  }

  return createPortal(content, document.body);
}
