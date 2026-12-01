import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2/promise';
import { getCookieUserId } from '@/lib/serverAuth';
import { diamondEntry, pointsEntry, previewDiamondEntries, previewRedemptions, redemptionEntry, type RedemptionRow, type DiamondRow, type PointsRow, type LedgerFilter } from '@/lib/accountLedger';
import { isLocalDevPreviewHost, readDevPreviewUserById } from '@/lib/devPreviewUser';
import { listPreviewDispatchOrders, previewWallet } from '@/lib/localPreviewDispatchOrders';
import { getMysqlPool } from '@/storage/database/client';
import { RECHARGE_TOOL_PAGE } from '@/lib/recharge';

const pageSize = 50;
const filters: LedgerFilter[] = ['all', 'income', 'expense', 'pending', 'success'];

async function readDiamonds(userId: string, filter: LedgerFilter, cursor: string | null) {
  const conditions = ['d.user_id=?'];
  const values = [userId];
  if (filter === 'income') conditions.push('ordinary_delta + vip_delta > 0');
  if (filter === 'expense') conditions.push('ordinary_delta + vip_delta < 0');
  if (filter === 'pending') return [];
  if (cursor) {
    conditions.push(`(d.created_at, d.reference_id, d.kind) < (SELECT created_at, reference_id, kind FROM diamond_entries
      WHERE user_id=? AND SHA2(CONCAT(kind, ':', reference_id),256)=?)`);
    values.push(userId, cursor);
  }
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & DiamondRow)[]>(
    `SELECT d.reference_id, d.kind, d.ordinary_delta, d.vip_delta, d.list_cents, d.created_at,
       COALESCE(o.order_number, p.order_number, t.order_number) AS order_number, o.id AS dispatch_id
     FROM diamond_entries d
     LEFT JOIN dispatch_orders o ON d.kind='dispatch' AND o.user_id=d.user_id COLLATE utf8mb4_unicode_ci
       AND o.order_number=CASE WHEN d.reference_id LIKE 'DP%' THEN d.reference_id ELSE CONCAT('DP', d.reference_id) END COLLATE utf8mb4_unicode_ci
     LEFT JOIN market_purchases p ON p.order_number=d.reference_id COLLATE utf8mb4_unicode_ci
       AND ((d.kind='market-buy' AND p.buyer_id=d.user_id COLLATE utf8mb4_unicode_ci)
         OR (d.kind='market-sale' AND p.seller_id=d.user_id COLLATE utf8mb4_unicode_ci))
     LEFT JOIN recharge_codes c ON d.kind='redeem' AND c.id=d.reference_id COLLATE utf8mb4_unicode_ci
       AND c.redeemed_by=d.user_id COLLATE utf8mb4_unicode_ci
     LEFT JOIN transactions t ON t.user_id=d.user_id COLLATE utf8mb4_unicode_ci AND t.tool_page=?
       AND ((d.kind='redeem' AND t.id=c.transaction_id)
         OR (d.kind='exchange' AND t.order_number=CONCAT('EX', d.reference_id) COLLATE utf8mb4_unicode_ci))
     WHERE ${conditions.join(' AND ')} ORDER BY d.created_at DESC, d.reference_id DESC, d.kind DESC LIMIT ?`,
    [RECHARGE_TOOL_PAGE, ...values, pageSize + 1]);
  return rows.map(diamondEntry);
}

async function readPoints(userId: string, filter: LedgerFilter, cursor: string | null) {
  // Diamond voucher redemptions also write a recharge order with zero points.
  const conditions = ['user_id=?', '(tool_page <> ? OR actual_points <> 0 OR points <> 0)'];
  const values = [userId, RECHARGE_TOOL_PAGE];
  if (filter === 'income' || filter === 'expense') {
    conditions.push('actual_points > 0', filter === 'income' ? 'tool_page IN (?, ?)' : 'tool_page NOT IN (?, ?)');
    values.push(RECHARGE_TOOL_PAGE, '图市收益');
  }
  if (filter === 'pending') conditions.push("status IN ('待支付','处理中')");
  if (filter === 'success') conditions.push("status='成功'");
  if (cursor) {
    conditions.push('(created_at, id) < (SELECT created_at, id FROM transactions WHERE user_id=? AND id=?)');
    values.push(userId, cursor);
  }
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & PointsRow)[]>(
    `SELECT id, order_number, tool_page, description, actual_points, status, created_at FROM transactions
     WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`, [...values, pageSize + 1]);
  return rows.map(pointsEntry);
}

async function readRedemptions(userId: string, cursor: string | null) {
  // Every code redemption and diamond exchange creates exactly one recharge transaction.
  // Older points vouchers use the same REDEEM order prefix and transaction_id.
  const conditions = ["t.user_id=?", "t.tool_page=?", "(t.order_number LIKE 'REDEEM%' OR t.order_number LIKE 'EX%' OR t.order_number LIKE 'RC%')"];
  const values = [userId, RECHARGE_TOOL_PAGE];
  if (cursor) {
    conditions.push('(t.created_at, t.id) < (SELECT created_at, id FROM transactions WHERE user_id=? AND id=?)');
    values.push(userId, cursor);
  }
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & RedemptionRow)[]>(
    `SELECT t.id,t.order_number,t.status,t.actual_points,t.points,t.description,t.created_at,d.ordinary_delta,d.vip_delta
     FROM transactions t
     LEFT JOIN recharge_codes c ON c.transaction_id=t.id AND c.redeemed_by=t.user_id
     LEFT JOIN diamond_entries d ON d.user_id=t.user_id COLLATE utf8mb4_unicode_ci
       AND d.kind=CASE WHEN t.order_number LIKE 'EX%' THEN 'exchange' ELSE 'redeem' END
       AND d.reference_id=CASE WHEN t.order_number LIKE 'EX%' THEN SUBSTRING(t.order_number,3) ELSE c.id END COLLATE utf8mb4_unicode_ci
     WHERE ${conditions.join(' AND ')} ORDER BY t.created_at DESC,t.id DESC LIMIT ?`,
    [...values, pageSize + 1]);
  return rows.map(redemptionEntry);
}

export async function GET(request: NextRequest) {
  const userId = getCookieUserId(request);
  if (!userId) return NextResponse.json({ message: '请先登录' }, { status: 401 });
  const params = request.nextUrl.searchParams;
  const wallet = params.get('wallet');
  const filter = (params.get('filter') || 'all') as LedgerFilter;
  const cursor = params.get('cursor');
  if ((wallet !== 'points' && wallet !== 'diamonds' && wallet !== 'redemptions') || !filters.includes(filter) || (wallet === 'redemptions' && filter !== 'all') || (cursor && cursor.length > 100)) {
    return NextResponse.json({ message: '查询条件无效' }, { status: 400 });
  }
  try {
    let rows;
    try {
      if (wallet === 'redemptions') rows = await readRedemptions(userId, cursor);
      else if (wallet === 'points') rows = await readPoints(userId, filter, cursor);
      else rows = await readDiamonds(userId, filter, cursor);
    } catch (error) {
      const unavailable = ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND'].includes((error as NodeJS.ErrnoException).code || '');
      if (!unavailable || !isLocalDevPreviewHost(request.nextUrl.hostname) || !await readDevPreviewUserById(userId, true)) throw error;
      const entries = wallet === 'points' ? [] : (await previewWallet(userId, Infinity)).entries;
      const walletRows = wallet === 'redemptions' ? previewRedemptions(entries)
        : previewDiamondEntries(entries, entries.length ? await listPreviewDispatchOrders(userId) ?? [] : [], userId);
      const filtered = walletRows.filter(row => filter === 'all' || filter === 'success'
        || (filter === 'income' && row.delta > 0) || (filter === 'expense' && row.delta < 0));
      const index = cursor ? filtered.findIndex(row => row.id === cursor) : -1;
      rows = cursor && index === -1 ? [] : filtered.slice(index + 1, index + pageSize + 2);
    }
    const data = rows.slice(0, pageSize);
    return NextResponse.json({ data, nextCursor: rows.length > pageSize ? data[pageSize - 1].id : null },
      { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return NextResponse.json({ message: '账户明细暂时无法加载，请重试' }, { status: 503 });
  }
}
