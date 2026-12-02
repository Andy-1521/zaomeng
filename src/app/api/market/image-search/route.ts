import { NextRequest, NextResponse } from 'next/server';
import { isLocalPreviewRequestHost, readLocalPreviewMarketItems } from '@/lib/localPreviewMarket';
import { readMarketPreviewSource } from '@/lib/marketPreviewImage';
import { describeMarketArtwork, describeProductPhoto, scoreMarketArtwork } from '@/lib/marketImageSimilarity';
import { describePrint, describePrintRegions, printMatchSupport, MIN_PRINT_SUPPORT } from '@/lib/marketPatternMatch';
import { marketManager } from '@/storage/database';
import { marketListingView } from '@/lib/marketListingView';
import { getCookieUserId } from '@/lib/serverAuth';
import { downloadSafeRemoteImage } from '@/lib/safeRemoteImage';

const MAX_SEARCH_IMAGE_BYTES = 12 * 1024 * 1024;
const FEATURE_CACHE_TTL_MS = 30 * 60 * 1000;

type CachedFeature = {
  feature: { appearance: Awaited<ReturnType<typeof describeMarketArtwork>>; print: Awaited<ReturnType<typeof describePrint>> };
  expiresAt: number;
};

type MarketSearchCandidate = Awaited<ReturnType<typeof marketManager.listApproved>>[number];

const marketImageFeatureCache = new Map<string, CachedFeature>();


async function getFeatureForMarketImage(cacheKey: string, url: string, localPreview: boolean) {
  const cached = marketImageFeatureCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.feature;
  }

  const buffer = await readMarketPreviewSource(url, 360, localPreview);
  const [appearance, print] = await Promise.all([describeMarketArtwork(buffer), describePrint(buffer, 'artwork')]);
  const feature = { appearance, print };
  if (marketImageFeatureCache.size >= 256) {
    const oldest = marketImageFeatureCache.keys().next().value;
    if (oldest !== undefined) marketImageFeatureCache.delete(oldest);
  }
  marketImageFeatureCache.set(cacheKey, {
    feature,
    expiresAt: Date.now() + FEATURE_CACHE_TTL_MS,
  });
  return feature;
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, mapper: (item: T, index: number) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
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
    const [queryFeature, queryPrint] = await Promise.all([describeProductPhoto(queryBuffer), describePrint(queryBuffer, 'photo')]);
    const localPreview = isLocalPreviewRequestHost(request.nextUrl.hostname);
    let candidates: MarketSearchCandidate[];
    try {
      candidates = await marketManager.listApproved(userId, { keyword, limit: 120 });
    } catch (databaseError) {
      const previewItems = await readLocalPreviewMarketItems(localPreview);
      if (!previewItems) throw databaseError;
      console.warn('[图市] 本地数据库不可用，以图搜图使用 .cache/market-preview.json 预览数据:', databaseError);
      const term = keyword.trim().toLowerCase();
      candidates = previewItems.filter((item) => item.status === 'approved' &&
        [item.title, item.category, item.description, ...(Array.isArray(item.tags) ? item.tags : [])]
          .some((field) => typeof field === 'string' && field.toLowerCase().includes(term)))
        .slice(0, 120)
        .map((item) => ({
          ...item, purchased: Boolean(userId && (item.buyerId === userId || item.purchasedBy?.includes(userId))),
        })) as MarketSearchCandidate[];
    }
    const ranked = await mapWithConcurrency(candidates, 6, async (item) => {
      const sources = new Set([item.thumbnailUrl, item.previewImageUrl, item.sourceImageUrl]);
      for (const source of sources) {
        if (!source) continue;
        try {
          const feature = await getFeatureForMarketImage(`${item.id}:${source}`, source, localPreview);
          return { item, feature, similarityScore: scoreMarketArtwork(queryFeature, feature.appearance) };
        } catch {
          // Older listings may have a missing derivative but a readable original.
        }
      }
      return null;
    });

    const byAppearance = ranked.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
      .sort((a, b) => b.similarityScore - a.similarityScore);
    const results = await mapWithConcurrency(byAppearance, 1, async ({ item, feature, similarityScore }, index) => {
      const support = index < 32 ? await printMatchSupport(queryPrint, feature.print) : 0;
      return { ...item, similarityScore, patternMatch: support >= MIN_PRINT_SUPPORT, support };
    });
    if (results.length && !results.some(item => item.patternMatch)) {
      const regions = await describePrintRegions(queryBuffer);
      for (const [index, item] of results.slice(0, 16).entries()) {
        for (const region of regions) {
          const support = await printMatchSupport(region, byAppearance[index].feature.print);
          if (support >= MIN_PRINT_SUPPORT) {
            item.support = support;
            item.patternMatch = true;
            break;
          }
        }
      }
    }
    results.sort((a, b) => Number(b.patternMatch) - Number(a.patternMatch) ||
      (a.patternMatch ? b.support - a.support : 0) || b.similarityScore - a.similarityScore);

    return NextResponse.json({ success: true, data: results.slice(0, 60).map((item) => marketListingView(item, userId)) });
  } catch (error) {
    console.error('[图市] 以图搜图失败:', error);
    return NextResponse.json({ success: false, message: '以图搜图失败，请稍后重试' }, { status: 500 });
  }
}
