import { NextRequest, NextResponse } from 'next/server';
import { validDiamondAdjustment } from '@/lib/diamondWallet';
import { getCookieUserId } from '@/lib/serverAuth';
import { readDevPreviewUserById } from '@/lib/devPreviewUser';
import { isLocalDispatchPreviewRequest, previewWallet, setPreviewBalance } from '@/lib/localPreviewDispatchOrders';
import { userManager } from '@/storage/database/userManager';
import { walletBalance, setDiamondBalance } from '@/storage/database/diamondWallet';

async function handle(request: NextRequest) {
  const adminId = getCookieUserId(request);
  if (!adminId) return NextResponse.json({ message: '请先登录' }, { status: 401 });
  const userId = request.nextUrl.searchParams.get('userId');
  if (!userId) return NextResponse.json({ message: '请选择用户' }, { status: 400 });
  const editing = request.method === 'POST';
  const change = editing ? await request.json().catch(() => null) : null;
  if (editing && !validDiamondAdjustment(change)) return NextResponse.json({ message: '请输入有效的钻石余额' }, { status: 400 });
  try {
    let preview = false;
    let admin;
    try {
      admin = await userManager.getUserById(adminId);
    } catch (error) {
      const message = error instanceof Error ? error.message + ' ' + error.cause : '';
      if (!isLocalDispatchPreviewRequest(request.nextUrl) || !/ECONNREFUSED|ETIMEDOUT|缺少 MYSQL_URL/.test(message)) throw error;
      preview = true;
      admin = await readDevPreviewUserById(adminId, true);
    }
    if (!admin?.isAdmin) return NextResponse.json({ message: '仅管理员可调整钻石' }, { status: 403 });
    if (preview && !await readDevPreviewUserById(userId, true)) return NextResponse.json({ message: '用户不存在' }, { status: 404 });
    let balance;
    if (editing) {
      const reference = adminId + ':' + change.requestId.replaceAll('-', '').slice(0, 24);
      balance = preview ? await setPreviewBalance(userId, reference, change) : await setDiamondBalance(userId, reference, change);
    } else {
      balance = preview ? (await previewWallet(userId)).balance : await walletBalance(userId);
    }
    return NextResponse.json({ balance });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.startsWith('余额已变动')) return NextResponse.json({ message }, { status: 409 });
    if (message.startsWith('用户不存在')) return NextResponse.json({ message }, { status: 404 });
    console.error('[管理员钻石调整]', error);
    return NextResponse.json({ message: '钻石钱包暂时无法访问，请重试' }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
