import { useEffect, useState } from 'react';
import type { ChannelView } from '../api';
import { requestJson } from '../api/http';
import type { ChannelQuotaEstimateView } from '../components/ChannelQuotaEstimateDrawer';

export type ChannelQuotaSortMode = 'default' | 'remaining_asc' | 'soonest_exhaust';

export function useChannelQuotaEstimates(channels: ChannelView[]) {
  const [quotaSortMode, setQuotaSortMode] =
    useState<ChannelQuotaSortMode>('default');
  const [quotaEstimatesById, setQuotaEstimatesById] = useState<
    Record<string, ChannelQuotaEstimateView>
  >({});
  const [quotaOrderIds, setQuotaOrderIds] = useState<string[]>([]);
  const [quotaDrawerTarget, setQuotaDrawerTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void requestJson<{ items: ChannelQuotaEstimateView[] }>(
      `/api/channels/quota-estimates?sort=${encodeURIComponent(quotaSortMode)}`,
    )
      .then((res) => {
        if (cancelled) return;
        const map: Record<string, ChannelQuotaEstimateView> = {};
        const order: string[] = [];
        for (const item of res.items ?? []) {
          map[item.channelId] = item;
          order.push(item.channelId);
        }
        setQuotaEstimatesById(map);
        setQuotaOrderIds(order);
      })
      .catch(() => {
        // Non-blocking operator estimate badge load
      });
    return () => {
      cancelled = true;
    };
  }, [channels, quotaSortMode]);

  return {
    quotaSortMode,
    setQuotaSortMode,
    quotaEstimatesById,
    quotaOrderIds,
    quotaDrawerTarget,
    setQuotaDrawerTarget,
  };
}
