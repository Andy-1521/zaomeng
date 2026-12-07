import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { isLocalPreviewRequestHost } from '@/lib/localPreviewMarket';
import { getMarketPreviewImage, getMarketFileInfo, MarketPreviewBusyError } from '@/lib/marketPreviewImage';
import { findMarketPreviewItem, isMarketPreviewAdmin } from '@/lib/marketPreviewAccess';
import type { MarketPreviewKind } from '@/lib/marketPreviewImageUrl';
import { getCookieUserId } from '@/lib/serverAuth';

const thumbnailEtags = new WeakMap<Buffer, string>();

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

function failure(status: number) {
  return NextResponse.json({ success: false, message: '暂时无法查看该预览' }, { status, headers });
}

function selectSource(item: Record<string, unknown>, kind: MarketPreviewKind) {
  if (kind === 'thumb' && item.thumbnailUrl) return item.thumbnailUrl;
  return item.previewImageUrl || item.sourceImageUrl;
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const id = params.get('id') || '';
  const kind = params.get('kind');
  if (!/^[\w-]{1,128}$/.test(id) || (kind !== 'image' && kind !== 'thumb' && kind !== 'info')) return failure(400);
  const viewerId = getCookieUserId(request);

  try {
    const localPreview = isLocalPreviewRequestHost(request.nextUrl.hostname);
    const { item, local } = await findMarketPreviewItem(id, viewerId, localPreview);
    if (!item) return failure(404);
    if (item.status !== 'approved' && !(viewerId && (item.sellerId === viewerId || item.purchased))) {
      if (!viewerId) return failure(404);
      if (!(await isMarketPreviewAdmin(viewerId, local))) return failure(404);
    }
    if (kind === 'info') {
      if (typeof item.sourceImageUrl !== 'string' || !item.sourceImageUrl) return failure(404);
      const info = await getMarketFileInfo(item.sourceImageUrl, String(item.updatedAt || ''), localPreview);
      return NextResponse.json(info, { headers });
    }
    const source = selectSource(item, kind);
    if (typeof source !== 'string' || !source) return failure(404);
    const original = 'sourceImageUrl' in item && typeof item.sourceImageUrl === 'string'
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
