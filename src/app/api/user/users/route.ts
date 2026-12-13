import { previewAccountBalances } from "@/lib/localPreviewDispatchOrders";
import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2/promise';
import { getMysqlPool } from '@/storage/database/client';
import { userManager } from '@/storage/database';
import { getCookieUserId } from '@/lib/serverAuth';
import { isLocalDevPreviewHost, readDevPreviewUserById, readDevPreviewUsers } from '@/lib/devPreviewUser';

const pageSize = 25;
const denied = () => NextResponse.json({success: false, message: '无权限访问'}, {status: 403});

export async function GET(request: NextRequest) {
  const actor = getCookieUserId(request);
  if (!actor) return NextResponse.json({success: false, message: '请先登录'}, {status: 401});
  const keyword = (request.nextUrl.searchParams.get('keyword') || '').trim();
  const page = Number(request.nextUrl.searchParams.get('page') ?? 1);
  if (keyword.length > 255 || !Number.isSafeInteger(page) || page < 1 || page > 100000000)
    return NextResponse.json({success: false, message: '查询条件无效'}, {status: 400});
  const start = (page - 1) * pageSize;
  const headers = {'Cache-Control': 'private, no-store'};
  try {
    if (!(await userManager.getUserById(actor))?.isAdmin) return denied();
    const db = await getMysqlPool();
    const where = keyword ? 'WHERE LOCATE(?,id)>0 OR LOCATE(?,email)>0 OR LOCATE(?,username)>0' : '';
    const args = keyword ? [keyword, keyword, keyword] : [];
    const [counts] = await db.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM users ' + where, args);
    const [rows] = await db.query<RowDataPacket[]>(`SELECT id,username,email,avatar,points,ordinary_cents AS ordinaryCents,vip_cents AS vipCents,is_active AS isActive,is_admin AS isAdmin,is_designer AS isDesigner,is_reviewer AS isReviewer,created_at AS createdAt,
      (SELECT code FROM user_invite_codes WHERE user_id=users.id AND enabled=TRUE) AS inviteCode
      FROM users ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [...args,pageSize,start]);
    return NextResponse.json({success: true, data: rows.map(u => ({...u, ordinaryCents: Number(u.ordinaryCents), vipCents: Number(u.vipCents), isVip: Number(u.vipCents) > 0, isActive: Boolean(u.isActive), isAdmin: Boolean(u.isAdmin), isDesigner: Boolean(u.isDesigner), isReviewer: Boolean(u.isReviewer)})), total: Number(counts[0].total), page, pageSize}, {headers});
  } catch (error) {
    const message = [error instanceof Error ? error.message : '', error instanceof Error && error.cause instanceof Error ? error.cause.message : ''].join(' ');
    if (/ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message) && isLocalDevPreviewHost(request.nextUrl.hostname)) {
      if (!(await readDevPreviewUserById(actor, true))?.isAdmin) return denied();
      const term = keyword.toLowerCase();
      const matches = (await readDevPreviewUsers(true)).filter(u => [u.id,u.email,u.username].some(value => value?.toLowerCase().includes(term)))
        .sort((a,b) => (b.createdAt || '').localeCompare(a.createdAt || '') || b.id.localeCompare(a.id));
      const batch = matches.slice(start,start+pageSize);
      const balances = await previewAccountBalances(batch.map(user => user.id));
      const data = batch.map(({id,username,email,avatar,points,isAdmin,isDesigner,isReviewer,createdAt}) => {
        const balance = balances.get(id)!;
        return {id,username,email,avatar,points,isAdmin,isDesigner,isReviewer,...balance,isVip:balance.vipCents > 0,createdAt};
      });
      return NextResponse.json({success:true,data,total:matches.length,page,pageSize,preview:true},{headers});
    }
    return NextResponse.json({success:false,message:'用户列表暂时无法读取，请重试'},{status:503});
  }
}
