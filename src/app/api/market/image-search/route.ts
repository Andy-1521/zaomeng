import { NextRequest, NextResponse } from 'next/server';
import { isLocalPreviewRequestHost } from '@/lib/localPreviewMarket';
import { beginMarketSearch, marketSearchPage } from '@/lib/marketImageSearch';
import { getCookieUserId } from '@/lib/serverAuth';
import { downloadSafeRemoteImage } from '@/lib/safeRemoteImage';

const MAX_SEARCH_IMAGE_BYTES = 12 * 1024 * 1024;
const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const page = Number(params.get('page') || 1);
  if (!Number.isSafeInteger(page) || page < 1) return NextResponse.json({ message: '页码无效' }, { status: 400 });
  try {
    const result = await marketSearchPage(params.get('searchId') || '', getCookieUserId(request), page, params.get('purchase'));
    if (!result) return NextResponse.json({ message: '搜索已过期，请重新搜索' }, { status: 410, headers });
    return NextResponse.json(result, { status: result.processing ? 202 : 200, headers });
  } catch (error) {
    console.error('[图市] 以图搜图失败:', error);
    return NextResponse.json({ message: '以图搜图失败，请稍后重试' }, { status: 500, headers });
  }
}

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();
    const image = formData.get('image');
    const imageUrl = typeof formData.get('imageUrl') === 'string' ? String(formData.get('imageUrl')).trim() : '';
    const keyword = typeof formData.get('keyword') === 'string' ? String(formData.get('keyword')).trim() : '';

    if (!(image instanceof File) && !imageUrl) {
      return NextResponse.json({ success: false, message: '请先选择参考图片' }, { status: 400 });
    }
    let queryBuffer: Buffer;
    if (image instanceof File) {
      if (!image.type.startsWith('image/')) {
        return NextResponse.json({ success: false, message: '只支持图片文件' }, { status: 400 });
      }
      if (image.size <= 0 || image.size > MAX_SEARCH_IMAGE_BYTES) {
        return NextResponse.json({ success: false, message: '参考图片需小于 12MB' }, { status: 400 });
      }
      queryBuffer = Buffer.from(await image.arrayBuffer());
    } else {
      if (imageUrl.length > 2048) {
        return NextResponse.json({ success: false, message: '图片地址无效' }, { status: 400 });
      }
      try {
        const downloaded = await downloadSafeRemoteImage(imageUrl, {
          maxBytes: MAX_SEARCH_IMAGE_BYTES,
          timeoutMs: 10000,
          allowLocalMaterialFile: true,
          localMaterialOrigin: request.nextUrl.origin,
        });
        queryBuffer = downloaded.buffer;
      } catch {
        return NextResponse.json({ success: false, message: '参考图片无法读取或图片地址不安全' }, { status: 400 });
      }
    }

    const userId = getCookieUserId(request);
    const id = await beginMarketSearch(queryBuffer, userId, isLocalPreviewRequestHost(request.nextUrl.hostname), keyword);
    if (!id) return NextResponse.json({ message: '搜索繁忙，请稍后重试' }, { status: 503, headers });
    const result = await marketSearchPage(id, userId, 1, String(formData.get('purchase') || 'all'));
    return NextResponse.json(result, { status: result?.processing ? 202 : 200, headers });
  } catch (error) {
    console.error('[图市] 以图搜图失败:', error);
    return NextResponse.json({ success: false, message: '以图搜图失败，请稍后重试' }, { status: 500 });
  }
}
