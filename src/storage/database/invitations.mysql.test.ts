import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { initializeDatabase } from './init-db';
import { getMysqlPool } from './client';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { verifyCodeStore } from '@/utils/verifyCodeStore';
import { POST as toggle } from '@/app/api/admin/invite-code/route';
import { POST as register } from '@/app/api/auth/register/route';
import { GET as profile } from '@/app/api/user/profile/route';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test('personal invitations are admin-only, optional, atomic and single-use per new account', {skip:!socketPath}, async () => {
  const root = await mysql.createConnection({socketPath,user:'root'});
  const dbName = 'invitation_test_' + randomUUID().replaceAll('-','');
  const originalUrl = process.env.MYSQL_URL;
  const email = (label:string) => `${label}-${dbName}@example.test`;
  function request(path:string, body?:object, actor?:string) {
    const req = new NextRequest('http://localhost'+path, body ? {method:'POST',body:JSON.stringify(body)} : {});
    if (actor) req.cookies.set('user',createAuthCookieValue({id:actor}));
    return req;
  }
  const change = (enabled:boolean, actor = 'admin') => toggle(request('/api/admin/invite-code',{userId:'inviter',enabled},actor));
  const signup = (label:string, inviteCode?:string) => register(request('/api/auth/register',{
    email:email(label),username:label,password:'test-password',verifyCode:'789123',inviteCode}));
  try {
    await root.query('CREATE DATABASE '+dbName+' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    process.env.MYSQL_URL = 'mysql://root@localhost/'+dbName+'?socketPath='+encodeURIComponent(socketPath!);
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_admin) VALUES ('admin','管理员','fixture',TRUE),('inviter','邀请人','fixture',FALSE)");
    assert.equal((await change(true,'inviter')).status,403);
    const code = (await (await change(true)).json()).data.inviteCode;
    assert.match(code,/^[A-F0-9]{12}$/);
    assert.equal((await (await profile(request('/api/user/profile',undefined,'inviter'))).json()).data.inviteCode,code);
    for(const label of ['disabled','normal','concurrent','rollback']) await verifyCodeStore.set(email(label),'789123');
    await change(false);
    assert.equal((await signup('disabled',code)).status,400);
    assert.equal((await (await change(true)).json()).data.inviteCode,code);
    assert.equal((await signup('normal')).status,200);
    const responses = await Promise.all([signup('concurrent',code.toLowerCase()),signup('concurrent',code)]);
    assert.equal(responses.filter(r=>r.status===200).length,1);
    await pool.query("CREATE TRIGGER invitation_fault BEFORE INSERT ON diamond_entries FOR EACH ROW BEGIN IF NEW.user_id=NEW.reference_id THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test rollback'; END IF; END");
    assert.equal((await signup('rollback',code)).status,500);
    const [wallets] = await pool.query<RowDataPacket[]>('SELECT username, ordinary_cents, vip_cents FROM users ORDER BY username');
    assert.deepEqual(wallets.map(r=>[r.username,Number(r.ordinary_cents),Number(r.vip_cents)]).sort(),[['管理员',0,0],['邀请人',500,0],['normal',0,0],['concurrent',500,0]].sort());
    const [entries] = await pool.query<RowDataPacket[]>('SELECT ordinary_delta,vip_delta,reference_id FROM diamond_entries');
    assert.equal(entries.length,2);
    assert.equal(entries[0].reference_id,entries[1].reference_id);
    assert.ok(entries.every(r=>Number(r.ordinary_delta)===500 && Number(r.vip_delta)===0));
    const [[referrals]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM user_referrals');
    assert.equal(referrals.total,1);
  } finally {
    for(const label of ['disabled','normal','concurrent','rollback']) await verifyCodeStore.remove(email(label));
    await (await getMysqlPool()).end();
    await root.query('DROP DATABASE '+dbName);
    await root.end();
    if(originalUrl) process.env.MYSQL_URL=originalUrl; else delete process.env.MYSQL_URL;
  }
});
