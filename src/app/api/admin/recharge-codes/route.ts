import { NextRequest, NextResponse } from 'next/server';
import { RECHARGE_PRESET_AMOUNTS } from '@/lib/recharge';
import { diamondPackages } from '@/lib/diamondWallet';
import { rechargeCodeManager, userManager } from '@/storage/database';
import { getCookieUser } from '@/lib/serverAuth';

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : '未知错误';
}

async function getAdminUser(request: NextRequest) {
  const currentUser = getCookieUser(request);
  if (!currentUser?.id) return null;

  const adminUser = await userManager.getUserById(currentUser.id);
  return adminUser?.isAdmin ? adminUser : null;
}

export async function GET(request: NextRequest) {
  try {
    const adminUser = await getAdminUser(request);
    if (!adminUser) {
      return NextResponse.json({ success: false, message: '无权限访问' }, { status: 403 });
    }

    const records = await rechargeCodeManager.listCodes(200);
    return NextResponse.json({ success: true, data: records });
  } catch (error: unknown) {
    console.error('[Admin] 加载兑换码失败:', error);
    return NextResponse.json(
      { success: false, message: `加载兑换码失败: ${getErrorMessage(error)}` },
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
    return NextResponse.json({ success: true, data: records[0], records });
  } catch (error: unknown) {
    console.error('[Admin] 创建兑换码失败:', error);
    return NextResponse.json(
      { success: false, message: `创建兑换码失败: ${getErrorMessage(error)}` },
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
  } catch (error: unknown) {
    console.error('[Admin] 作废兑换码失败:', error);
    return NextResponse.json(
      { success: false, message: `作废兑换码失败: ${getErrorMessage(error)}` },
      { status: 500 }
    );
  }
}
