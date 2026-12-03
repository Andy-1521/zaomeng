import { dispatchMarketFileKey } from '@/lib/dispatchMarketFiles';
import { getAliyunOSSUrl } from '@/lib/aliyunOSS';
import { hasCompleteLayerList } from '@/lib/marketLayerLimit';
import { NextRequest, NextResponse } from 'next/server';
import { marketManager, userManager } from '@/storage/database';
import { isLocalPreviewRequestHost, readLocalPreviewMarketItems } from '@/lib/localPreviewMarket';
import { readDevPreviewUserById } from '@/lib/devPreviewUser';
import { localPsdLayers } from '@/lib/localMarketPsdPreview';
import { marketListingView } from '@/lib/marketListingView';
import { getCookieUserId } from '@/lib/serverAuth';
import { inspectMarketPsdFromUrl } from '@/lib/marketPsd';

export async function POST(request: NextRequest) {
  try {
    const userId = getCookieUserId(request);
    if (!userId) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }

    const body = await request.json() as { itemId?: string };
    if (!body.itemId) {
      return NextResponse.json({ success: false, message: '缺少素材 ID' }, { status: 400 });
    }

    let item;
    try {
      item = await marketManager.getItemById(body.itemId, userId);
    } catch (error) {
      if (!isLocalPreviewRequestHost(request.nextUrl.hostname)) throw error;
      const items = await readLocalPreviewMarketItems(true);
      if (!items) throw error;
      const entry = items.find((row) => row.id === body.itemId);
      const bought = entry?.buyerId === userId || entry?.purchasedBy?.includes(userId);
      if (!entry || (entry.status !== 'approved' && entry.sellerId !== userId && !bought &&
        !(await readDevPreviewUserById(userId, true))?.isAdmin)) {
        return NextResponse.json({ success: false, message: '素材不存在' }, { status: 404 });
      }
      if (!entry.psdUrl) return NextResponse.json({ success: false, message: '该素材不包含 PSD' }, { status: 404 });
      const view = { ...entry, purchased: Boolean(bought) };
      if (hasCompleteLayerList(entry)) {
        return NextResponse.json({ success: true, data: marketListingView(view, userId) });
      }
      const { layers, layerCount } = await localPsdLayers(entry);
      return NextResponse.json({ success: true, data: marketListingView({ ...view, psdLayers: layers, psdLayerCount: layerCount }, userId) });
    }
    if (!item) {
      return NextResponse.json({ success: false, message: '素材不存在' }, { status: 404 });
    }
    if (!item.psdUrl) {
      return NextResponse.json({ success: false, message: '该素材不包含 PSD' }, { status: 404 });
    }

    const user = await userManager.getUserById(userId);
    const canInspect = user?.isAdmin || item.sellerId === userId || item.purchased || item.status === 'approved';
    if (!canInspect) {
      return NextResponse.json({ success: false, message: '无权查看该 PSD 预览' }, { status: 403 });
    }

    if (hasCompleteLayerList(item)) {
      return NextResponse.json({ success: true, data: marketListingView(item, userId) });
    }

    const key = dispatchMarketFileKey(item.psdUrl);
    const inspected = await inspectMarketPsdFromUrl(key ? await getAliyunOSSUrl(key, 120) : item.psdUrl, {
      keyPrefix: `market/psd-preview/${item.id}/${Date.now()}/layers`,
    });
    const updatedItem = await marketManager.updatePsdPreview(item.id, {
      psdLayerCount: inspected.layerCount,
      psdLayers: inspected.layers,
    }, userId);

    return NextResponse.json({ success: true, data: updatedItem && marketListingView(updatedItem, userId) });
  } catch (error) {
    console.error('[图市] PSD预览生成失败:', error);
    return NextResponse.json({ success: false, message: 'PSD 图层预览生成失败' }, { status: 500 });
  }
}
