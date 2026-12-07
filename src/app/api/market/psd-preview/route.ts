import type { NextRequest } from 'next/server';
import { getAliyunOSSKeyFromUrl } from '@/lib/aliyunOSS';
import { dispatchMarketFileKey } from '@/lib/dispatchMarketFiles';
import { respondWithPsdPreview } from '@/lib/dispatchReviewPsd';
import { reviewError, reviewJson } from '@/lib/dispatchReviewApi';
import { isLocalPreviewRequestHost } from '@/lib/localPreviewMarket';
import { findMarketPreviewItem, isMarketPreviewAdmin } from '@/lib/marketPreviewAccess';
import { getCookieUserId } from '@/lib/serverAuth';

export async function GET(request: NextRequest) {
  const viewer = getCookieUserId(request);
  if (!viewer) return reviewJson({ message: '请先登录' }, 401);
  const params = request.nextUrl.searchParams;
  const id = params.get('id') ?? '';
  if (!/^[\w-]{1,128}$/.test(id)) return reviewJson({ message: '素材 ID 无效' }, 400);
  try {
    const { item, local } = await findMarketPreviewItem(id, viewer, isLocalPreviewRequestHost(request.nextUrl.hostname));
    if (!item || typeof item.psdUrl !== 'string' || !item.psdUrl) return reviewJson({ message: '暂无 PSD 文件' }, 404);
    const entitled = item.sellerId === viewer || Boolean(item.purchased);
    if (item.status !== 'approved' && !entitled && !(await isMarketPreviewAdmin(viewer, local)))
      return reviewJson({ message: '素材暂不可查看' }, 404);
    const key = dispatchMarketFileKey(item.psdUrl) || getAliyunOSSKeyFromUrl(item.psdUrl);
    return await respondWithPsdPreview(key ?? { url: item.psdUrl }, params, entitled ? false : 'market');
  } catch (error) { return reviewError(error); }
}
