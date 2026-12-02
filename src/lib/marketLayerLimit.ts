export const marketLayerPreviewLimit = 96;

export function hasCompleteLayerList(item: { psdLayers?: unknown; psdLayerCount?: number | null }) {
  const saved = Array.isArray(item.psdLayers) ? item.psdLayers.length : 0;
  return saved > 0 && saved >= Math.min(item.psdLayerCount ?? 0, marketLayerPreviewLimit);
}
