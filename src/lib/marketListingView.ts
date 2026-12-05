import { marketPreviewImageUrl } from '@/lib/marketPreviewImageUrl';

// Storage URLs stay server-side. Downloads have a separate entitlement check.
export function marketListingView(item: Record<string, unknown>, viewerId: string | null) {
  const id = String(item.id);
  const hasImage = Boolean(item.previewImageUrl || item.sourceImageUrl);
  const hasPsd = Boolean(item.psdUrl);
  const layers = Array.isArray(item.psdLayers) ? item.psdLayers : [];
  return {
    id, title: item.title, description: item.description, category: item.category,
    sellerAccount: typeof item.sellerName === 'string' ? {
      name: item.sellerName, avatar: typeof item.sellerAvatar === 'string' ? item.sellerAvatar : null,
      isAdmin: !!item.sellerAdmin, isDesigner: !!item.sellerDesigner, isReviewer: !!item.sellerReviewer, isVip: !!item.sellerVip,
    } : undefined,
    sellerId: item.sellerId, sellerName: item.sellerName, status: item.status === 'archived' ? 'delisted' : item.status,
    tags: Array.isArray(item.tags) ? item.tags.filter((tag) => typeof tag === 'string') : [],
    priceCents: item.priceCents, pricePoints: item.pricePoints,
    purchaseCount: viewerId && item.sellerId === viewerId && typeof item.purchaseCount === 'number'
      ? item.purchaseCount : undefined,
    orderNumber: item.orderNumber, purchasedAt: item.purchasedAt,
    purchased: Boolean(viewerId && item.purchased === true),
    rejectionReason: item.rejectionReason, createdAt: item.createdAt, approvedAt: item.approvedAt,
    licenseType: item.licenseType, allowCommercialUse: item.allowCommercialUse,
    similarityScore: item.similarityScore, patternMatch: item.patternMatch,
    previewImageUrl: hasImage ? marketPreviewImageUrl(id, 'image') : null,
    thumbnailUrl: hasImage || item.thumbnailUrl ? marketPreviewImageUrl(id, 'thumb') : null,
    hasPsd, psdLayerCount: item.psdLayerCount,
    psdLayers: layers.flatMap((layer, index) => {
      if (!layer || typeof layer !== 'object') return [];
      return [{
        id: layer.id, name: layer.name, visible: layer.visible,
        width: layer.width, height: layer.height,
        previewUrl: viewerId && hasPsd && layer.previewUrl ? marketPreviewImageUrl(id, 'layer', index) : undefined,
      }];
    }),
  };
}
