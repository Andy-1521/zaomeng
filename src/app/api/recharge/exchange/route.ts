import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2/promise';
import { getCookieUserId } from '@/lib/serverAuth';
import { getMysqlPool } from '@/storage/database/client';
import { payDiamonds, walletBalance } from '@/storage/database/diamondWallet';
import { RECHARGE_TOOL_PAGE } from '@/lib/recharge';

export async function POST(request: NextRequest) {
  const userId = getCookieUserId(request);
  if (!userId) return NextResponse.json({ message: '请先登录' }, { status: 401 });
  const { amount, requestId } = await request.json().catch(() => ({}));
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 100000 || typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId)) {
    return NextResponse.json({ message: '请输入有效的整钻数量' }, { status: 400 });
  }
  const connection = await (await getMysqlPool()).getConnection().catch(() => null);
  if (!connection) return NextResponse.json({ message: '兑换服务暂不可用，请稍后重试' }, { status: 503 });
  try {
    await connection.beginTransaction();
    await walletBalance(userId, connection);
    const [previous] = await connection.execute<RowDataPacket[]>('SELECT list_cents FROM diamond_entries WHERE user_id=? AND reference_id=? AND kind=?', [userId, requestId, 'exchange']);
    if (previous.length && Number(previous[0].list_cents) !== amount * 100) throw new Error('兑换请求金额已变化');
    if (!previous.length) {
      await payDiamonds(connection, userId, requestId, 'exchange', amount * 100, amount * 100);
      await connection.execute('UPDATE users SET points = points + ? WHERE id = ?', [amount * 40, userId]);
      await connection.execute(
        "INSERT INTO transactions (id,user_id,order_number,tool_page,description,points,actual_points,remaining_points,status,request_params) SELECT UUID(),id,?,?,?, ?,?,points,'成功',? FROM users WHERE id=?",
        ['EX' + requestId, RECHARGE_TOOL_PAGE, amount + ' 钻换积分', amount * 40, amount * 40, JSON.stringify({ amountYuan: 0, kind: 'exchange' }), userId]
      );
    }
    await connection.commit();
    return NextResponse.json({ success: true, points: amount * 40 });
  } catch (error) {
    await connection.rollback();
    const msg = error instanceof Error ? error.message : '';
    return NextResponse.json({ message: msg.startsWith('钻石余额') ? msg : '兑换失败，请稍后重试' }, { status: 400 });
  } finally {
    connection.release();
  }
}
