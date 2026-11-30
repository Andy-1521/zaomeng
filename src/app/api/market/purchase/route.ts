import { NextRequest, NextResponse } from 'next/server';
import { marketManager } from '@/storage/database';
import { getCookieUserId } from '@/lib/serverAuth';

export async function POST(request: NextRequest) {
  const userId = getCookieUserId(request);
  if (!userId) return NextResponse.json({ message: '请先登录' }, { status: 401 });
  const { itemId, expectedCents } = await request.json().catch(() => ({}));
  if (typeof itemId !== 'string' || !Number.isSafeInteger(expectedCents) || expectedCents < 1) {
    return NextResponse.json({ message: '请刷新并确认商品实付金额' }, { status: 400 });
  }
  try {
    const data = await marketManager.purchaseItem(itemId, userId, expectedCents);
    return NextResponse.json({ success: true, data });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '';
    const known = /^(实付金额|钻石余额|该素材|不能购买|你已购买|买家或卖家)/.test(msg);
    return NextResponse.json({ message: known ? msg : '购买服务暂不可用，请稍后重试' }, { status: known ? 400 : 503 });
  }
}
