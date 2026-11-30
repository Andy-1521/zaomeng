import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { quoteDiamonds } from '@/lib/diamondWallet';
import { getMysqlPool } from './client';

export async function walletBalance(userId: string, connection?: PoolConnection) {
  const db = connection || await getMysqlPool();
  const [rows] = await db.query<RowDataPacket[]>(
    'SELECT ordinary_cents, vip_cents FROM users WHERE id = ? AND is_active = TRUE' + (connection ? ' FOR UPDATE' : ''), [userId]
  );
  if (!rows[0]) throw new Error('用户不存在或已停用');
  return { ordinaryCents: Number(rows[0].ordinary_cents), vipCents: Number(rows[0].vip_cents) };
}

export async function postDiamonds(connection: PoolConnection, userId: string, reference: string, kind: string, ordinary: number, vip: number, list: number) {
  await connection.execute(
    'INSERT INTO diamond_entries (user_id, reference_id, kind, ordinary_delta, vip_delta, list_cents) VALUES (?, ?, ?, ?, ?, ?)',
    [userId, reference, kind, ordinary, vip, list]
  );
  await connection.execute('UPDATE users SET ordinary_cents = ordinary_cents + ?, vip_cents = vip_cents + ? WHERE id = ?', [ordinary, vip, userId]);
}

export async function payDiamonds(connection: PoolConnection, userId: string, reference: string, kind: string, list: number, expected: number) {
  const balance = await walletBalance(userId, connection);
  const quote = quoteDiamonds(list, balance.ordinaryCents, balance.vipCents, kind !== 'exchange');
  if (quote.payable !== expected) throw new Error('实付金额已变化，请刷新后确认');
  if (!quote.affordable) throw new Error('钻石余额不足，请前往充值中心');
  await postDiamonds(connection, userId, reference, kind, -quote.ordinary, -quote.vip, list);
  return quote;
}
