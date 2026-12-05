import { NextRequest, NextResponse } from 'next/server';
import { marketManager, userManager } from '@/storage/database';
import { marketRangeError, marketTrendToday } from '@/lib/marketTrendRange';
import { getCookieUserId } from '@/lib/serverAuth';
import { readDevPreviewUserById } from '@/lib/devPreviewUser';
import { countLocalPreviewMarketItemsByStatus, readLocalPreviewMarketItems } from '@/lib/localPreviewMarket';


function isLocalPreviewRequest(request: NextRequest) {
  const hostname = request.nextUrl.hostname;
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const isLocalWorkspace = process.cwd().startsWith('/Users/andy/Documents/zaomeng/');
  return isLocalHost && isLocalWorkspace;
}
export async function GET(request: NextRequest) {
  try {
    const userId = getCookieUserId(request);
    if (!userId) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }

    const user = await userManager.getUserById(userId);
    if (!user?.isAdmin) {
      return NextResponse.json({ success: false, message: '无管理员权限' }, { status: 403 });
    }

    const params = request.nextUrl.searchParams;
    if (params.get('view') === 'trend') {
      const range = { startDate: params.get('startDate') ?? '', endDate: params.get('endDate') ?? '' };
      const error = marketRangeError(range, marketTrendToday());
      if (error) return NextResponse.json({ success: false, message: error }, { status: 400 });
      const data = await marketManager.getAdminPurchaseTrend(range);
      return NextResponse.json({ success: true, data }, { headers: { 'Cache-Control': 'private, no-store' } });
    }
    if (params.get('view') === 'overview') {
      return NextResponse.json({ success: true, data: await marketManager.getAdminStats() }, { headers: { 'Cache-Control': 'private, no-store' } });
    }
    const pendingCount = await marketManager.countByStatus('pending');
    return NextResponse.json({ success: true, data: { pendingCount } });
  } catch (error) {
    console.error('[图市] 获取统计失败:', error);
    const userId = getCookieUserId(request);
    const previewUser = userId ? await readDevPreviewUserById(userId, isLocalPreviewRequest(request)) : null;

    if (previewUser?.isAdmin) {
      if (request.nextUrl.searchParams.get('view') === 'trend') {
        return NextResponse.json({ success: false, message: '成交趋势暂时无法读取' }, { status: 503 });
      }
      if (request.nextUrl.searchParams.get('view') === 'overview') {
        const items = (await readLocalPreviewMarketItems(true))?.filter(item => item.status !== 'archived');
        if (!items) return NextResponse.json({ success: false, message: '图市统计暂时无法读取' }, { status: 503 });
        const count = (status: string) => items.filter(i => (i.status || 'approved') === status).length;
        return NextResponse.json({ success: true, preview: true, data: { totalItems: items.length, pendingItems: count('pending'), approvedItems: count('approved'), rejectedItems: count('rejected'), delistedItems: count('delisted'), psdItems: items.filter(i => i.psdUrl).length } });
      }
      const pendingCount = await countLocalPreviewMarketItemsByStatus('pending', true);
      return NextResponse.json({ success: true, data: { pendingCount: pendingCount ?? 0 }, preview: true });
    }

    return NextResponse.json({ success: false, message: '获取图市统计失败' }, { status: 500 });
  }
}
