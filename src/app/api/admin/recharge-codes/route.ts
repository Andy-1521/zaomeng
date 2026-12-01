import { NextRequest, NextResponse } from 'next/server';
import { RECHARGE_PRESET_AMOUNTS } from '@/lib/recharge';
import { diamondPackages } from '@/lib/diamondWallet';
import { rechargeCodeManager, userManager } from '@/storage/database';
import { getCookieUser } from '@/lib/serverAuth';

async function getAdminUser(request: NextRequest) {
  const currentUser = getCookieUser(request);
  if (!currentUser?.id) return null;

  const adminUser = await userManager.getUserById(currentUser.id);
  return adminUser?.isAdmin && adminUser.isActive ? adminUser : null;
}

export async function GET(request: NextRequest) {
  try {
    const adminUser = await getAdminUser(request);
    if (!adminUser) {
      return NextResponse.json({ success: false, message: '无权限访问' }, { status: 403 });
    }

    const params = request.nextUrl.searchParams;
    const status = params.get('status') || 'all';
    const group = params.get('group') || '';
    let keyword: string;
    try {
      keyword = decodeURIComponent(request.headers.get('X-Recharge-Search') || '').trim();
    } catch {
      return NextResponse.json({ success: false, message: '查询条件无效' }, { status: 400 });
    }
    const page = Number(params.get('page') || 1);
    if ((status !== 'all' && status !== 'unused' && status !== 'redeemed' && status !== 'voided') ||
        (group && !/^(ordinary|vip|points):[0-9]{1,6}$/.test(group)) || keyword.length > 128 || !Number.isSafeInteger(page) || page < 1) {
      return NextResponse.json({ success: false, message: '查询条件无效' }, { status: 400 });
    }
    const report = await rechargeCodeManager.listCodes({ status, group, keyword, page, pageSize:25 });
    return NextResponse.json({ success: true, ...report }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    console.error('[Admin] 加载兑换码失败');
    return NextResponse.json(
      { success: false, message: '加载兑换码失败，请刷新后重试' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const adminUser = await getAdminUser(request);
    if (!adminUser) {
      return NextResponse.json({ success: false, message: '无权限操作' }, { status: 403 });
    }

    const body = await request.json();
    const amountYuan = Number(body.amountYuan);

    const count = Number(body.count ?? 1);
    const wallet = body.wallet === undefined ? 'diamonds' : body.wallet;
    const validPack = wallet === 'points' ? RECHARGE_PRESET_AMOUNTS.some(yuan => yuan === amountYuan)
      : wallet === 'diamonds' && diamondPackages.some(item => item.amount === amountYuan);
    if (!validPack || !Number.isInteger(count) || count < 1 || count > 200) {
      return NextResponse.json({ success: false, message: '请选择充值面额，数量为 1 至 200 张' }, { status: 400 });
    }
    const records = wallet === 'points'
      ? await rechargeCodeManager.createPointCodes(amountYuan, count, adminUser.id)
      : await rechargeCodeManager.createDiamondCodes(amountYuan, count, adminUser.id);
    return NextResponse.json({ success: true, data: records[0], records }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    console.error('[Admin] 创建兑换码失败');
    return NextResponse.json(
      { success: false, message: '创建兑换码失败，请刷新后重试' },
      { status: 500 }
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const adminUser = await getAdminUser(request);
    if (!adminUser) {
      return NextResponse.json({ success: false, message: '无权限操作' }, { status: 403 });
    }

    const body = await request.json();
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const action = typeof body.action === 'string' ? body.action : '';

    if (!id || action !== 'void') {
      return NextResponse.json({ success: false, message: '缺少有效的兑换码操作' }, { status: 400 });
    }

    const record = await rechargeCodeManager.voidCode({
      id,
      adminUserId: adminUser.id,
    });

    return NextResponse.json({
      success: true,
      message: '兑换码已作废',
      data: record,
    });
  } catch {
    console.error('[Admin] 作废兑换码失败');
    return NextResponse.json(
      { success: false, message: '作废兑换码失败，请刷新后重试' },
      { status: 500 }
    );
  }
}
