import { createHash } from 'node:crypto';
import { hasCompleteLayerList } from '@/lib/marketLayerLimit';
import { NextRequest, NextResponse } from 'next/server';
import { localPsdLayerImage } from '@/lib/localMarketPsdPreview';
import { readDevPreviewUserById } from '@/lib/devPreviewUser';
import { isLocalPreviewRequestHost, readLocalPreviewMarketItems, type LocalPreviewMarketItem } from '@/lib/localPreviewMarket';
import { getMarketPreviewImage, getMarketFileInfo, MarketPreviewBusyError } from '@/lib/marketPreviewImage';
import type { MarketPreviewKind } from '@/lib/marketPreviewImageUrl';
import { getCookieUserId } from '@/lib/serverAuth';
import { marketManager, userManager } from '@/storage/database';

const thumbnailEtags = new WeakMap<Buffer, string>();

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

function failure(status: number) {
  return NextResponse.json({ success: false, message: '暂时无法查看该预览' }, { status, headers });
}

async function findItem(id: string, viewerId: string | null, localPreview: boolean) {
  try {
    const item = await marketManager.getItemById(id, viewerId);
    return { item, local: false };
  } catch (error) {
    if (!localPreview) throw error;
    const items = await readLocalPreviewMarketItems(true);
    if (!items) throw error;
    const entry = items.find((i) => i.id === id);
    const purchased = !!viewerId && (entry?.buyerId === viewerId || entry?.purchasedBy?.includes(viewerId));
    const item: LocalPreviewMarketItem | null = entry ? { ...entry, purchased } : null;
    return { item, local: true };
  }
}

function selectSource(item: Record<string, unknown>, kind: MarketPreviewKind, index: number) {
  if (kind === 'layer') {
    if (!item.psdUrl || !Array.isArray(item.psdLayers)) return null;
    return item.psdLayers[index]?.previewUrl;
  }
  if (kind === 'thumb' && item.thumbnailUrl) return item.thumbnailUrl;
  return item.previewImageUrl || item.sourceImageUrl;
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const id = params.get('id') || '';
  const kind = params.get('kind');
  const index = params.get('index');
  if (!/^[\w-]{1,128}$/.test(id) || (kind !== 'image' && kind !== 'thumb' && kind !== 'layer' && kind !== 'info')) return failure(400);
  if (kind === 'layer' && (!index || !/^\d{1,4}$/.test(index))) return failure(400);
  const viewerId = getCookieUserId(request);
  if (kind === 'layer' && !viewerId) return failure(401);

  try {
    const localPreview = isLocalPreviewRequestHost(request.nextUrl.hostname);
    const { item, local } = await findItem(id, viewerId, localPreview);
    if (!item) return failure(404);
    if (item.status !== 'approved' && !(viewerId && (item.sellerId === viewerId || item.purchased))) {
      if (!viewerId) return failure(404);
      const viewer = local ? await readDevPreviewUserById(viewerId, true) : await userManager.getUserById(viewerId);
      if (!viewer?.isAdmin) return failure(404);
    }
    if (kind === 'info') {
      if (typeof item.sourceImageUrl !== 'string' || !item.sourceImageUrl) return failure(404);
      const info = await getMarketFileInfo(item.sourceImageUrl, String(item.updatedAt || ''), localPreview);
      return NextResponse.json(info, { headers });
    }
    if (kind === 'layer' && local && 'psdUrl' in item && item.psdUrl &&
      !hasCompleteLayerList(item)) {
      const bytes = await localPsdLayerImage(item, Number(index));
      if (!bytes) return failure(404);
      return new NextResponse(new Uint8Array(bytes), { headers: { ...headers, 'Content-Type': 'image/webp' } });
    }
    const source = selectSource(item, kind, Number(index));
    if (typeof source !== 'string' || !source) return failure(404);
    const original = kind !== 'layer' && 'sourceImageUrl' in item && typeof item.sourceImageUrl === 'string'
      ? item.sourceImageUrl : undefined;
    const entitled = Boolean(viewerId && (item.purchased || item.sellerId === viewerId));
    const mark = kind === 'image' && !entitled ? 'market' : false;
    const bytes = await getMarketPreviewImage(source, kind, String(item.updatedAt || ''), localPreview, original, mark);
    if (kind === 'thumb') {
      let etag = thumbnailEtags.get(bytes);
      if (!etag) {
        etag = '"' + createHash('sha256').update(bytes).digest('base64url') + '"';
        thumbnailEtags.set(bytes, etag);
      }
      const cacheHeaders = { ...headers, 'Cache-Control': 'private, no-cache', ETag: etag };
      const matches = request.headers.get('if-none-match')?.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === etag);
      if (matches) return new NextResponse(null, { status: 304, headers: cacheHeaders });
      return new NextResponse(new Uint8Array(bytes), { headers: { ...cacheHeaders, 'Content-Type': 'image/webp' } });
    }
    return new NextResponse(new Uint8Array(bytes), { headers: { ...headers, 'Content-Type': 'image/webp' } });
  } catch (error) {
    return failure(error instanceof MarketPreviewBusyError ? 503 : 502);
  }
}
