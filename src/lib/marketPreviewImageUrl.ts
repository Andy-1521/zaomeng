export type MarketPreviewKind = 'image' | 'thumb' | 'layer';

export const marketWatermarkVersion = '2';

export function marketPreviewImageUrl(itemId: string | number, kind: 'image' | 'thumb') {
  const params = new URLSearchParams({ id: String(itemId), kind, v: marketWatermarkVersion });
  return `/api/market/preview?${params}`;
}
