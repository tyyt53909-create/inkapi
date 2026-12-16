import { PackagePlus, RefreshCw, Search, Store } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { ResaleCatalogItemView } from '../../api';
import { formatChannelSourceBadge, PROTOCOL_LABEL } from '../../utils/format';
import { SegmentedControl } from '../UiPrimitives';

export function MerchantResaleTab(props: {
  catalog: ResaleCatalogItemView[];
  catalogLoading: boolean;
  catalogError: string;
  isMobile: boolean;
  onReloadCatalog: (silent?: boolean) => Promise<void>;
  onOpenPackaging: (item: ResaleCatalogItemView) => void;
}) {
  const { catalog, catalogLoading, catalogError, isMobile } = props;
  const [catalogSourceFilter, setCatalogSourceFilter] = useState<string>('all');
  const [catalogQuery, setCatalogQuery] = useState('');

  const filteredCatalog = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    return catalog.filter((item) => {
      if (
        catalogSourceFilter !== 'all' &&
        item.sourceType !== catalogSourceFilter
      ) {
        return false;
      }
      if (!q) return true;
      const cName = (item.channelName || '').toLowerCase();
      const mName = (item.merchantName || '').toLowerCase();
      const upModel = (item.upstreamModel || '').toLowerCase();
      const modelHit = (item.modelPatterns ?? []).some((m) =>
        m.toLowerCase().includes(q),
      );
      return (
        cName.includes(q) ||
        mName.includes(q) ||
        upModel.includes(q) ||
        modelHit
      );
    });
  }, [catalog, catalogSourceFilter, catalogQuery]);

  return (
    <div className="card">
      <div className="ws-filter-bar">
        <div className="flex-inline-wrap" style={{ gap: 8 }}>
          <SegmentedControl<string>
            value={catalogSourceFilter}
            onChange={setCatalogSourceFilter}
            options={[
              { value: 'all', label: '全部来源' },
              { value: 'official_payg', label: '官方按量' },
              { value: 'self_hosted', label: '自部署' },
              { value: 'subscription_relay', label: '订阅转发' },
            ]}
          />

          <div className="search-pill">
            <Search size={13} strokeWidth={1.8} color="var(--meta)" />
            <input
              className="search-pill-input"
              value={catalogQuery}
              onChange={(e) => setCatalogQuery(e.target.value)}
              placeholder="搜索渠道、商家或模型…"
              aria-label="搜索可转卖渠道"
            />
          </div>
        </div>

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void props.onReloadCatalog(false)}
          disabled={catalogLoading}
        >
          <RefreshCw
            size={13}
            strokeWidth={1.7}
            className={catalogLoading ? 'icon-spin' : ''}
          />
          刷新
        </button>
      </div>

      {catalogError && (
        <div className="inline-error-bar" style={{ marginBottom: 12 }}>
          <span>{catalogError}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void props.onReloadCatalog(false)}
          >
            重试
          </button>
        </div>
      )}

      {catalogLoading && catalog.length === 0 ? (
        <div className="skeleton" style={{ height: 150 }} />
      ) : catalogError && catalog.length === 0 ? null : filteredCatalog.length ===
        0 ? (
        <div className="empty-state" style={{ padding: '36px 16px' }}>
          <Store size={28} strokeWidth={1.5} color="var(--meta)" />
          <span>
            {catalog.length === 0
              ? '当前暂无可包装转卖的上游渠道'
              : '未找到匹配的可转卖渠道'}
          </span>
        </div>
      ) : (
        <div className="channel-list">
          {filteredCatalog.map((item) => {
            const id = item.channelId;
            const cName = item.channelName || '上游渠道';
            const srcBadge = formatChannelSourceBadge({
              sourceType: item.sourceType,
            });
            const hop = item.currentHopDepth ?? 1;
            const mult = item.compoundUpstreamMultiplier ?? 1;
            const patterns = item.modelPatterns ?? [];

            return (
              <div key={id} className="channel-card">
                <div className="channel-main">
                  <div className="channel-top">
                    <span className="channel-name">{cName}</span>
                    <span className="pill pill-neutral pill-xs">
                      {item.merchantName}
                    </span>
                    <span
                      className={`pill pill-xs ${
                        item.sourceType === 'self_hosted'
                          ? 'pill-accent'
                          : 'pill-neutral'
                      }`}
                    >
                      {srcBadge.label}
                    </span>
                    <span className="pill pill-success pill-xs tabular">
                      信誉 {(item.reputationScore ?? 80).toFixed(1)}
                    </span>
                    <span className="pill pill-neutral pill-xs tabular">
                      当前 {hop} 跳
                    </span>
                  </div>

                  <div className="channel-meta tabular">
                    <span>
                      {(item.protocols ?? [])
                        .map((p) => PROTOCOL_LABEL[p] ?? p)
                        .join(' / ') || 'OpenAI'}
                    </span>
                    {patterns.length > 0 ? (
                      <span className="mono">
                        模型：
                        {patterns.slice(0, 5).join(', ')}
                        {patterns.length > 5 ? ` 等 ${patterns.length} 个` : ''}
                      </span>
                    ) : (
                      <span className="mono">
                        {item.upstreamModel || '透传 *'}
                      </span>
                    )}
                  </div>
                </div>

                <div className="channel-actions">
                  <div
                    className="tabular"
                    style={{
                      textAlign: isMobile ? 'left' : 'right',
                      marginRight: 6,
                    }}
                  >
                    <div style={{ fontSize: 11, color: 'var(--meta)' }}>
                      上游基准倍率
                    </div>
                    <div style={{ fontSize: 15, fontWeight: 600 }}>
                      {mult.toFixed(2)}×
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => props.onOpenPackaging(item)}
                  >
                    <PackagePlus size={13} strokeWidth={1.8} />
                    包装转卖
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
