import type { ChannelRuntimeSnapshot, ChannelWindowUsage } from '../api';

type HealthTone = 'success' | 'warn' | 'danger' | 'neutral';

interface HealthSegment {
  tone: HealthTone;
  pct: number;
}

function segmentClass(tone: HealthTone): string {
  return `channel-health-seg channel-health-seg-${tone}`;
}

export function ChannelHealthBar(props: {
  window5h?: ChannelWindowUsage | null;
  keyPool?: ChannelRuntimeSnapshot['keyPool'];
  enabled?: boolean;
  quarantined?: boolean;
  cooling?: boolean;
  quotaGuarded?: boolean;
  compact?: boolean;
}) {
  const totalKeys = Math.max(0, props.keyPool?.totalKeys ?? 0);
  const healthyKeys = Math.max(0, props.keyPool?.healthyKeys ?? 0);
  const cooledKeys = Math.max(0, props.keyPool?.cooledKeys ?? 0);
  const depletedKeys = Math.max(0, props.keyPool?.depletedKeys ?? 0);

  let segments: HealthSegment[] = [];
  let label = '5h 暂无请求';
  let tone: HealthTone = 'neutral';
  let title = '近 5 小时暂无请求';

  if (props.enabled === false) {
    segments = [{ tone: 'neutral', pct: 100 }];
    label = '已停用';
    title = '渠道已停用';
  } else if (props.quarantined) {
    segments = [{ tone: 'danger', pct: 100 }];
    label = '渠道隔离';
    tone = 'danger';
    title = '渠道已被隔离，停止自动探活与调度';
  } else if (props.cooling) {
    segments = [{ tone: 'warn', pct: 100 }];
    label = '冷却中';
    tone = 'warn';
    title = '渠道处于冷却状态';
  } else if (props.quotaGuarded) {
    segments = [{ tone: 'warn', pct: 100 }];
    label = '额度保护';
    tone = 'warn';
    title = '渠道触发额度 / 水位保护';
  } else if (totalKeys > 0) {
    const other = Math.max(0, totalKeys - healthyKeys - cooledKeys - depletedKeys);
    segments = (
      [
        { tone: 'success', pct: (healthyKeys / totalKeys) * 100 },
        { tone: 'warn', pct: (cooledKeys / totalKeys) * 100 },
        { tone: 'danger', pct: (depletedKeys / totalKeys) * 100 },
        { tone: 'neutral', pct: (other / totalKeys) * 100 },
      ] as HealthSegment[]
    ).filter((segment) => segment.pct > 0);
    tone =
      depletedKeys > 0
        ? 'danger'
        : cooledKeys > 0
          ? 'warn'
          : 'success';
    label = `Key 池 ${healthyKeys}/${totalKeys} 健康`;
    title = [
      `${healthyKeys} 个健康`,
      cooledKeys > 0 ? `${cooledKeys} 个冷却` : '',
      depletedKeys > 0 ? `${depletedKeys} 个耗尽 / 失效` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  } else {
    const requests = Math.max(0, props.window5h?.requests5h ?? 0);
    const errors = Math.max(
      0,
      Math.min(requests, props.window5h?.errors5h ?? 0),
    );
    if (requests > 0) {
      const success = requests - errors;
      segments = (
        [
          { tone: 'success', pct: (success / requests) * 100 },
          { tone: 'danger', pct: (errors / requests) * 100 },
        ] as HealthSegment[]
      ).filter((segment) => segment.pct > 0);
      tone = errors > 0 ? (errors / requests >= 0.2 ? 'danger' : 'warn') : 'success';
      label = `5h 稳定 ${((success / requests) * 100).toFixed(1)}%`;
      title = `近 5 小时 ${requests} 次请求 · 异常 ${errors} 次`;
    } else {
      segments = [{ tone: 'neutral', pct: 100 }];
    }
  }

  return (
    <div
      className={`channel-health${props.compact ? ' compact' : ''}`}
      title={title}
      role="img"
      aria-label={label}
    >
      <div className="channel-health-track" aria-hidden="true">
        {segments.map((segment, index) => (
          <span
            key={`${segment.tone}-${index}`}
            className={segmentClass(segment.tone)}
            style={{ width: `${Math.max(0, Math.min(100, segment.pct))}%` }}
          />
        ))}
      </div>
      <div className="channel-health-label">
        <span
          className={`channel-health-dot channel-health-dot-${tone}`}
          aria-hidden="true"
        />
        {label}
      </div>
    </div>
  );
}
