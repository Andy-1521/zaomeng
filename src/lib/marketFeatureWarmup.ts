import { after } from 'next/server';
import type { MarketSearchSource } from '@/storage/database/marketManager';
import type { LocalPreviewMarketItem } from './localPreviewMarket';

export function scheduleMarketFeatureWarmup(
  item: (MarketSearchSource & { status: string }) | LocalPreviewMarketItem,
  local: boolean,
) {
  if (item.status !== 'approved' || !item.id) return;
  // Capture the persisted URLs and timestamp before the public view rewrites them.
  const source: MarketSearchSource = {
    id: item.id, updatedAt: item.updatedAt,
    thumbnailUrl: typeof item.thumbnailUrl === 'string' ? item.thumbnailUrl : null,
    previewImageUrl: typeof item.previewImageUrl === 'string' ? item.previewImageUrl : null,
    sourceImageUrl: typeof item.sourceImageUrl === 'string' ? item.sourceImageUrl : null,
  };
  try {
    after(async () => {
      try {
        const { readMarketFeature } = await import('./marketSearchFeatures');
        if ((await readMarketFeature(source, local)).feature) return;
      } catch { /* Search can retry without changing the review outcome. */ }
      console.warn('[图市] 搜图特征预计算失败，将在检索时重试', source.id);
    });
  } catch {
    console.warn('[图市] 未能安排搜图特征预计算，将在检索时重试', source.id);
  }
}
