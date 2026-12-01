import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import { getMysqlPool } from '@/storage/database/client';
import { getCookieUserId } from '@/lib/serverAuth';
import { POINTS_CREDIT, POINTS_DEBIT, validPoints } from '@/lib/adminPointAdjustment';

function fail(message: string, status: number) {
  return NextResponse.json({success:false,message},{status});
}

export async function POST(request: NextRequest) {
  const actorId = getCookieUserId(request);
  if (!actorId) return fail('请先登录',401);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('参数错误',400);
  const {userId,points,avatar,expected,requestId} = body;
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (typeof userId !== 'string' || !userId || userId.length > 36 || (points === undefined) === (avatar === undefined)) return fail('修改对象或字段无效',400);
  if (points !== undefined && (!validPoints(points) || !validPoints(expected) || points === expected || !reason || reason.length > 240 ||
      typeof requestId !== 'string' || !/^[\da-f]{8}-([\da-f]{4}-){3}[\da-f]{12}$/i.test(requestId))) return fail('请核对当前余额、目标积分和调整原因',400);
  if (avatar !== undefined && (typeof avatar !== 'string' || avatar.length > 4096 ||
      (avatar !== '' && !/^https?:\/\//i.test(avatar) && !/^\/(?![\/\\])/.test(avatar)))) return fail('请填写有效的头像地址',400);
  try {
    const connection = await (await getMysqlPool()).getConnection();
    let committed = false;
    try {
      await connection.beginTransaction();
      // Consistent order also handles two administrators editing each other's accounts.
      const [users] = await connection.query<RowDataPacket[]>('SELECT id,is_admin,points FROM users WHERE id IN (?,?) ORDER BY id FOR UPDATE',[actorId,userId]);
      if (!users.find(row => row.id === actorId)?.is_admin) return fail('无权限访问',403);
      const user = users.find(row => row.id === userId);
      if (!user) return fail('目标用户不存在',404);
      if (points === undefined) {
        await connection.execute('UPDATE users SET avatar=?, updated_at=UTC_TIMESTAMP() WHERE id=?',[avatar || null,userId]);
      } else {
        const [prior] = await connection.query<RowDataPacket[]>('SELECT user_id,actor_id,reason,before_points,after_points FROM admin_point_adjustments WHERE request_id=?',[requestId]);
        if (prior.length) {
          const row = prior[0];
          if (row.user_id !== userId || row.actor_id !== actorId || row.reason !== reason || row.before_points !== expected || row.after_points !== points)
            return fail('该调整请求已被使用',409);
        } else {
          if (user.points !== expected) return NextResponse.json({success:false,message:'余额已发生变化，请核对后重新提交',currentPoints:user.points},{status:409});
          await connection.execute('UPDATE users SET points=?,updated_at=UTC_TIMESTAMP() WHERE id=?',[points,userId]);
          await connection.execute('INSERT INTO admin_point_adjustments(request_id,user_id,actor_id,reason,before_points,after_points) VALUES (?,?,?,?,?,?)',[requestId,userId,actorId,reason,expected,points]);
          const amount = Math.abs(points - expected);
          const kind = points > expected ? POINTS_CREDIT : POINTS_DEBIT;
          await connection.execute("INSERT INTO transactions(id,user_id,order_number,tool_page,description,points,actual_points,remaining_points,status) VALUES(?,?,?,?,?,?,?,?,'成功')",
            [randomUUID(),userId,'ADJ'+requestId,kind,kind,amount,amount,points]);
          user.points = points;
        }
      }
      await connection.commit();
      committed = true;
      return NextResponse.json({success:true,data: points === undefined ? {id:userId,avatar:avatar || null} : {id:userId,points:user.points}});
    } finally {
      try { if (!committed) await connection.rollback(); } finally { connection.release(); }
    }
  } catch {
    return fail('更新失败，请稍后重试',503);
  }
}
