import { useEffect, useRef, useState } from 'react';

/**
 * 活字滚动数字：把字符串里的第一个数字从旧值滚动到新值，前后缀（¥、%、ms、M、积分）原样保留。
 * - 首帧即渲染最终值（SSR / 测试环境 / 减少动效偏好下不做任何动画）；
 * - 仅在浏览器支持 matchMedia + requestAnimationFrame 且未开启 reduced-motion 时滚动。
 */
const NUMBER_RE = /^([^\d-]*)(-?\d[\d,]*(?:\.\d+)?)([\s\S]*)$/;

function canAnimate(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    typeof window.requestAnimationFrame === 'function' &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function RollingNumber(props: {
  value: string | number;
  durationMs?: number;
}) {
  const { value, durationMs = 900 } = props;
  const text = String(value);
  const [display, setDisplay] = useState(text);
  const prevRef = useRef<number | null>(null);

  useEffect(() => {
    const match = text.match(NUMBER_RE);
    if (!match || !canAnimate()) {
      setDisplay(text);
      prevRef.current = match ? Number(match[2].replace(/,/g, '')) : null;
      return undefined;
    }
    const [, prefix, numStr, suffix] = match;
    const target = Number(numStr.replace(/,/g, ''));
    const decimals = (numStr.split('.')[1] ?? '').length;
    const grouped = numStr.includes(',');
    const from = prevRef.current ?? 0;
    prevRef.current = target;
    if (!Number.isFinite(target) || from === target) {
      setDisplay(text);
      return undefined;
    }
    const format = (v: number) => {
      const fixed = v.toFixed(decimals);
      if (!grouped) return fixed;
      const [int, dec] = fixed.split('.');
      return int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (dec ? `.${dec}` : '');
    };
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - p, 4);
      if (p < 1) {
        setDisplay(prefix + format(from + (target - from) * eased) + suffix);
        raf = window.requestAnimationFrame(tick);
      } else {
        setDisplay(text);
      }
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [text, durationMs]);

  return <span className="rolling-number">{display}</span>;
}
