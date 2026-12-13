import { randomBytes, randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { getMysqlPool } from './client';
import { postDiamonds } from './diamondWallet';
import { insertUserSchema, type InsertUser } from './shared/schema';

export class InvitationError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function setPersonalInvite(actorId: string, userId: string, enabled: boolean) {
  const connection = await (await getMysqlPool()).getConnection();
  try {
    await connection.beginTransaction();
    const [users] = await connection.query<RowDataPacket[]>(
      'SELECT id,is_admin,is_active FROM users WHERE id IN (?,?) ORDER BY id FOR UPDATE', [actorId,userId]);
    if (!users.some(u => u.id === actorId && u.is_admin && u.is_active)) throw new InvitationError('无权限访问',403);
    if (!users.some(u => u.id === userId && u.is_active)) throw new InvitationError('目标账号不可用',404);
    const [codes] = await connection.query<RowDataPacket[]>('SELECT code FROM user_invite_codes WHERE user_id=? FOR UPDATE',[userId]);
    let code: string | null = codes[0]?.code ?? null;
    if (code) {
      await connection.execute('UPDATE user_invite_codes SET enabled=? WHERE user_id=?',[enabled,userId]);
    } else if (enabled) {
      code = randomBytes(6).toString('hex').toUpperCase();
      await connection.execute('INSERT INTO user_invite_codes (user_id,code) VALUES (?,?)',[userId,code]);
    }
    await connection.commit();
    return enabled ? code : null;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

export async function activeInviteCode(userId: string): Promise<string | null> {
  const [rows] = await (await getMysqlPool()).execute<RowDataPacket[]>(
    'SELECT code FROM user_invite_codes WHERE user_id=? AND enabled=TRUE',[userId]);
  return rows[0]?.code ?? null;
}

export async function registerWithInvitation(input: InsertUser, code: string) {
  const {username,email,password,points = 100} = insertUserSchema.parse(input);
  if (!email) throw new InvitationError('请输入有效的邮箱地址',400);
  const id = randomUUID();
  const connection = await (await getMysqlPool()).getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT c.user_id FROM user_invite_codes c JOIN users u ON u.id=c.user_id
       WHERE c.code=? AND c.enabled=TRUE AND u.is_active=TRUE FOR UPDATE`, [code]);
    if (!rows.length) throw new InvitationError('邀请码无效或已停用',400);
    const inviterId: string = rows[0].user_id;
    await connection.execute('INSERT INTO users(id,username,email,password,points) VALUES (?,?,?,?,?)',[id,username,email,password,points]);
    await connection.execute('INSERT INTO user_referrals(invitee_id,inviter_id) VALUES (?,?)',[id,inviterId]);
    await postDiamonds(connection, inviterId, id, 'invite-reward', 500, 0, 0);
    await postDiamonds(connection, id, id, 'invite-reward', 500, 0, 0);
    await connection.commit();
    return {id, username, email, points};
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}
