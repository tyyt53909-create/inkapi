import { X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  ChannelHealthStatus,
  ChannelRuntimeSnapshot,
  CreditsSettings,
} from '../api';
import { computeLiveCooldownSec, formatCreditsParts } from '../utils/format';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

export function SegmentedControl<T extends string>(props: {
  options: Array<SegmentedOption<T>>;
  value: T;
  onChange: (val: T) => void;
  ariaLabel?: string;
  fullWidth?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [slider, setSlider] = useState({ left: 0, width: 0, ready: false });

  const optionsKey = props.options.map((o) => `${o.value}:${o.label}`).join('|');

  const measure = useCallback(() => {
    const el = btnRefs.current.get(props.value);
    if (el) {
      setSlider((prev) => {
        if (
          prev.ready &&
          prev.left === el.offsetLeft &&
          prev.width === el.offsetWidth
        ) {
          return prev;
        }
        return {
          left: el.offsetLeft,
          width: el.offsetWidth,
          ready: true,
        };
      });
    }
  }, [props.value]);

  useLayoutEffect(() => {
    measure();
  }, [measure, optionsKey]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(container);
    return () => ro.disconnect();
  }, [measure]);

  return (
    <div
      className={`segmented ${props.fullWidth ? 'full' : ''}`.trim()}
      ref={containerRef}
      role="tablist"
      aria-label={props.ariaLabel}
    >
      {slider.ready && (
        <div
          className="segmented-slider"
          style={{
            transform: `translateX(${slider.left}px)`,
            width: `${slider.width}px`,
          }}
        />
      )}
      {props.options.map((opt) => (
        <button
          key={opt.value}
          ref={(node) => {
            if (node) btnRefs.current.set(opt.value, node);
            else btnRefs.current.delete(opt.value);
          }}
          type="button"
          role="tab"
          aria-selected={props.value === opt.value}
          className={`segmented-btn ${props.value === opt.value ? 'active' : ''}`}
          onClick={() => props.onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function ToggleSwitch(props: {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.ariaLabel}
      disabled={props.disabled}
      className={`toggle ${props.checked ? 'on' : ''}`}
      onClick={() => {
        if (!props.disabled) props.onChange(!props.checked);
      }}
    >
      <span className="toggle-knob" />
    </button>
  );
}

function useCooldownRemainingSec(
  active: boolean,
  cooldownUntil: number | null | undefined,
  fallbackSec: number,
): number {
  const [sec, setSec] = useState(() =>
    active ? computeLiveCooldownSec(cooldownUntil, fallbackSec, Date.now()) : 0,
  );

  useEffect(() => {
    if (!active) {
      setSec((prev) => (prev === 0 ? prev : 0));
      return;
    }

    const compute = () =>
      computeLiveCooldownSec(cooldownUntil, fallbackSec, Date.now());
    const initial = compute();
    setSec(initial);

    if (!cooldownUntil || cooldownUntil <= Date.now()) {
      return;
    }

    let timerId: number | null = null;

    const stop = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const tick = () => {
      const next = compute();
      setSec(next);
      if (next <= 0) {
        stop();
      }
    };

    const start = () => {
      if (timerId !== null) return;
      if (
        typeof document !== 'undefined' &&
        document.visibilityState !== 'visible'
      ) {
        return;
      }
      if (compute() <= 0) {
        setSec(0);
        return;
      }
      timerId = window.setInterval(tick, 1000);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        tick();
        start();
      } else {
        stop();
      }
    };

    start();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [active, cooldownUntil, fallbackSec]);

  return sec;
}

export function CooldownCountdown(props: {
  cooldownUntil?: number | null;
  fallbackSec: number;
}) {
  const sec = useCooldownRemainingSec(
    true,
    props.cooldownUntil,
    props.fallbackSec,
  );
  return <>{sec}s</>;
}

export function ChannelStatusPill(props: {
  enabled: boolean;
  healthStatus?: ChannelHealthStatus;
  quarantineReason?: string;
  runtime?: ChannelRuntimeSnapshot;
}) {
  const { enabled, healthStatus, quarantineReason, runtime } = props;
  const isQuarantined = healthStatus === 'quarantined';
  const inCooldown = Boolean(!isQuarantined && enabled && runtime?.inCooldown);
  const cooldownSec = useCooldownRemainingSec(
    inCooldown,
    runtime?.cooldownUntil,
    runtime?.cooldownRemainingSec ?? 0,
  );

  if (isQuarantined) {
    return (
      <span
        className="pill pill-danger"
        title={quarantineReason || '疑似封号或凭证失效，已停止自动探活'}
      >
        <span className="pill-dot" />
        已隔离
      </span>
    );
  }
  if (!enabled) {
    return <span className="pill pill-neutral">已停用</span>;
  }
  if (inCooldown && cooldownSec > 0) {
    return (
      <span
        className="pill pill-warn tabular"
        title={runtime?.lastError || '冷却中'}
      >
        <span className="pill-dot" />
        冷却 {cooldownSec}s
      </span>
    );
  }
  if (runtime?.quotaGuarded) {
    return (
      <span
        className="pill pill-warn tabular"
        title={runtime.quotaGuardReason || '官方水位保护中'}
      >
        <span className="pill-dot" />
        水位保护
      </span>
    );
  }
  if (runtime?.subscriptionProtection?.guardedForNewSession) {
    return (
      <span
        className="pill pill-warn tabular"
        title={runtime.subscriptionProtection.guardReason || '养号护盾避峰中'}
      >
        <span className="pill-dot" />
        养号避峰
      </span>
    );
  }
  if (runtime?.probe?.autoRecoveredAt) {
    return (
      <span
        className="pill pill-success"
        title={runtime.probe.lastProbeMessage || '后台探活已恢复'}
      >
        <span className="pill-dot" />
        已恢复
      </span>
    );
  }
  return (
    <span className="pill pill-success">
      <span className="pill-dot" />
      健康
    </span>
  );
}

export function Modal(props: {
  open: boolean;
  title: string;
  onClose: () => void;
  size?: 'md' | 'sm' | 'lg';
  children: ReactNode;
}) {
  useEffect(() => {
    if (!props.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.open, props.onClose]);

  if (!props.open) return null;

  const sizeClass =
    props.size === 'sm' ? 'sm' : props.size === 'lg' ? 'lg' : '';

  const content = (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div
        className={`modal-panel ${sizeClass}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
      >
        <div className="modal-header">
          <h3 className="modal-title">{props.title}</h3>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={props.onClose}
            aria-label="关闭"
          >
            <X size={17} strokeWidth={1.7} />
          </button>
        </div>
        {props.children}
      </div>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) {
    return content;
  }

  return createPortal(content, document.body);
}

export function ConfirmDialog(props: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal open={props.open} title={props.title} onClose={props.onClose} size="sm">
      <p style={{ margin: 0, color: 'var(--fg-2)', lineHeight: 1.6 }}>
        {props.message}
      </p>
      <div className="modal-footer">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={props.onClose}
          disabled={props.busy}
        >
          取消
        </button>
        <button
          type="button"
          className={`btn ${props.danger ? 'btn-danger' : 'btn-primary'}`}
          onClick={props.onConfirm}
          disabled={props.busy}
        >
          {props.busy && <span className="spinner" />}
          {props.confirmLabel ?? '确认'}
        </button>
      </div>
    </Modal>
  );
}

export function CreditsAmount(props: {
  cny: number;
  credits?: Partial<CreditsSettings> | null;
  layout?: 'inline' | 'stacked';
  primaryClassName?: string;
}) {
  const { primary, secondary } = formatCreditsParts(props.cny, props.credits);
  if (props.layout === 'stacked') {
    return (
      <span className="credits-stack tabular">
        <span className={props.primaryClassName}>{primary}</span>
        <span className="credits-sub">{secondary}</span>
      </span>
    );
  }
  return (
    <span className="credits-inline tabular">
      <span className={props.primaryClassName}>{primary}</span>
      <span className="credits-sub">({secondary})</span>
    </span>
  );
}

export interface ToastMessage {
  id: number;
  text: string;
  tone: 'success' | 'error' | 'info';
}

export function ToastBanner(props: { toast: ToastMessage | null }) {
  if (!props.toast) return null;
  const dotColor =
    props.toast.tone === 'success'
      ? 'var(--success)'
      : props.toast.tone === 'error'
        ? 'var(--danger)'
        : 'var(--accent)';

  return (
    <div key={props.toast.id} className="toast" role="status" aria-live="polite">
      <span
        style={{
          width: 7,
          height: 7,
          borderRadius: '50%',
          background: dotColor,
          flexShrink: 0,
        }}
      />
      <span>{props.toast.text}</span>
    </div>
  );
}
