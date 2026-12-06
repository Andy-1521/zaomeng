export type MarketPreviewKind = 'image' | 'thumb' | 'layer';

export const marketWatermarkVersion = '2';

export function marketPreviewImageUrl(itemId: string | number, kind: MarketPreviewKind, layerIndex?: number) {
  const params = new URLSearchParams({ id: String(itemId), kind });
  if (kind !== 'layer') params.set('v', marketWatermarkVersion);
  if (kind === 'layer' && layerIndex !== undefined) params.set('index', String(layerIndex));
  return `/api/market/preview?${params}`;
}
