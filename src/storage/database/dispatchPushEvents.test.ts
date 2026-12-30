import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { GET as inbox, PATCH as updateInbox } from '@/app/api/notifications/route';
import type { InboxItem } from '@/lib/notificationFeed';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { getMysqlPool } from './client';
import { listDispatchPushEvents } from './dispatchPushEvents';
import { initializeDatabase } from './init-db';

const staff = {id: 'staff', isAdmin: true, isReviewer: false};
const admin = {id: 'admin', isAdmin: true, isReviewer: false};
const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;

test('ordinary accounts never poll the staff inbox', async () => {
  assert.deepEqual(await listDispatchPushEvents({...staff, isAdmin: false}), []);
  assert.deepEqual(await listDispatchPushEvents({...staff, isAdmin: false, isReviewer:true}), []);
});

test('dispatch push matches current tasks and read receipts without mutating the inbox', {skip: !socketPath}, async t => {
  assert.ok(socketPath && socketPath.startsWith('/'));
  const root = await mysql.createConnection({socketPath, user: 'root'});
  const database = 'dispatch_push_events_' + randomUUID().replaceAll('-', '');
  const original = process.env.MYSQL_URL;
  try {
    await root.query('CREATE DATABASE ' + database);
    process.env.MYSQL_URL = `mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath)}`;
    await initializeDatabase();
    const pool = await getMysqlPool();
    const request = (body?: object) => {
      const req = new NextRequest('http://localhost/api/notifications?scope=active', body ? {method:'PATCH', body:JSON.stringify(body)} : {});
      req.cookies.set('user', createAuthCookieValue({id: staff.id}));
      return req;
    };
    async function activeInbox(): Promise<InboxItem[]> {
      const {data} = await (await inbox(request())).json();
      assert.equal(data.partial, false);
      return data.items;
    }
    const events = () => listDispatchPushEvents(staff);
    const byOrder = async (id: string) => (await events()).find(e => e.orderId === id);
    const at = '2026-01-10 08:12:30.123';
    await pool.query(`INSERT INTO users(id,username,password,is_admin,is_reviewer) VALUES
      ('buyer','private-buyer','x',0,0),('staff','审核甲','x',1,0),('other','审核乙','x',0,1),('admin','管理员','x',1,0)`);
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,reviewer_id) VALUES ?`,
      [[['claim','pending_assignment',null],['art','in_progress',null],['talk','in_progress','staff'],['hold','in_progress','staff'],
        ['sale','delivered','staff'],['stale','completed','staff'],['foreign','in_progress','other'],['cancelled','cancelled',null],
        ['own','in_progress',null],['auto','in_progress','staff'],['progress','in_progress','staff']]
        .map(([id,status,reviewer]) => [id,'DP'+id,id==='own'?'staff':'buyer','private-title','/test','通用',24,status,reviewer])]);
    await pool.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,lease,version,attempt,revision_note,updated_at) VALUES ?`,
      [['art','own','hold','foreign','progress'].map(id => [id+'-job',id,id==='progress'?'processing':'review','lease',3,1,'',at])]);
    await pool.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,created_at) VALUES ?`,
      [[['m1','talk'],['m2','talk'],['m3','hold'],['m4','sale'],['m5','foreign'],['m6','cancelled'],['m7','auto'],['m8','auto']]
        .map(([id,order]) => [id,order,id==='m8'?'staff':'buyer',id==='m8'?'admin':'buyer','private-message','[]',order!=='sale',
          id==='m1' || id==='m7' ? '2026-01-10 08:12:30.122' : at])]);
    await pool.query(`UPDATE dispatch_orders SET intervention_message_id='m3' WHERE id='hold'`);
    await pool.query(`UPDATE dispatch_revision_messages SET ticket_no=1,ticket_state='open' WHERE id='m4'`);

    await t.test('independent review and chat events keep private lock screens and their own inbox deep links', async () => {
      const before = await activeInbox();
      const rows = await events();
      assert.deepEqual(rows.map(e => e.orderId).sort(), ['art','claim','foreign','foreign','hold','sale','talk']);
      assert.deepEqual(rows.filter(e=>e.orderId==='foreign').map(e=>e.title).sort(), ['买家有新消息','首稿已完成，请及时审核'].sort());
      assert.deepEqual(await events(), rows);
      assert.deepEqual(await activeInbox(), before);
      assert.doesNotMatch(JSON.stringify(rows), /private-|lease|DPclaim/);
      for (const row of rows) {
        if (!row.secondPrecision) assert.equal(row.at, Date.parse('2026-01-10T08:12:30.123Z'));
        assert.equal(row.href, before.find(n => n.key === row.id)?.href);
      }
      assert.equal((await byOrder('art'))?.href, '/dispatch?view=hall&panel=reviews&job=art-job');
      assert.equal((await byOrder('talk'))?.href, '/dispatch?view=hall&order=talk&chat=1&message=m2');
      assert.equal((await byOrder('hold'))?.title, '买家请求人工介入');
      assert.deepEqual((await listDispatchPushEvents(admin)).map(e => e.orderId).sort(), ['art','claim','foreign','foreign','hold','own','sale','talk']);
      assert.deepEqual(await listDispatchPushEvents({id:'other',isAdmin:false,isReviewer:true}), []);
      await pool.query("UPDATE dispatch_orders SET status='cancelled' WHERE id IN ('claim','foreign')");
    });

    await t.test('acknowledged and ignored items are quiet; a new revision is distinct', async () => {
      const first = await byOrder('art');
      assert.ok(first);
      const sale = (await activeInbox()).find(n => n.chat?.messageId === 'm4');
      assert.ok(sale);
      assert.equal((await updateInbox(request({keys: [first.id,sale.key]}))).status, 200);
      assert.equal((await updateInbox(request({keys: [(await byOrder('talk'))!.id],action:'ignore'}))).status, 200);
      assert.deepEqual((await events()).map(e => e.orderId), ['hold']);
      await pool.query(`UPDATE dispatch_automation_jobs SET version=6,lease=NULL WHERE order_id='art'`);
      const next = await byOrder('art');
      assert.equal(next?.title, '修改稿已完成，请复审');
      assert.notEqual(next?.id, first.id);
      await pool.query(`UPDATE dispatch_orders SET reviewer_id='other' WHERE id='art'`);
      assert.equal((await byOrder('art'))?.id,next?.id);
      assert.ok((await listDispatchPushEvents(admin)).some(e => e.orderId === 'art'));
      assert.deepEqual(await listDispatchPushEvents({...staff,id:'other'}), []);
      await pool.query("UPDATE dispatch_automation_jobs SET status='approved' WHERE order_id='art'");
    });

    await t.test('ordinary buyer messages wait for the service reply, and an automatic handoff retires intake', async () => {
      await pool.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,created_at)
        VALUES ('m10','auto','buyer','buyer','追问','[]',TRUE,UTC_TIMESTAMP(3))`);
      assert.equal(await byOrder('auto'), undefined);
      await pool.query(`UPDATE dispatch_revision_messages SET created_at=UTC_TIMESTAMP(3)-INTERVAL 10 SECOND WHERE id='m10'`);
      assert.equal((await byOrder('auto'))?.title, '买家有新消息');
      await pool.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,created_at)
        VALUES ('m11','auto','staff','admin','已回复','[]',TRUE,UTC_TIMESTAMP(3))`);
      assert.equal(await byOrder('auto'), undefined);
      await pool.query(`DELETE FROM notification_reads WHERE user_id='staff'`);
      assert.equal((await byOrder('sale'))?.title, '有新的售后工单待处理');
      await pool.query(`UPDATE dispatch_revision_messages SET ticket_state='working' WHERE id='m4'`);
      await pool.query(`INSERT INTO dispatch_after_sale_work(order_id,job_id,client_id,actor_id,delivery_version,job_version,buyer_messages,note,attachments,fingerprint,created_at,ticket_no)
        VALUES ('sale','job','auto1','staff',0,1,1,'派修','[]','x','2026-01-10 08:12:35',1)`);
      assert.equal(await byOrder('sale'), undefined);
    });

    await t.test('cancel requests supersede holds; answered work and revoked staff do not alert', async () => {
      await pool.query(`UPDATE dispatch_orders SET cancellation_history='[{"action":"request","at":"2026-01-10T08:14:31Z"}]' WHERE id='hold'`);
      assert.equal((await byOrder('hold'))?.title, '买家申请取消订单');
      await pool.query(`UPDATE dispatch_orders SET status='cancelled' WHERE id='hold'`);
      await pool.query(`UPDATE dispatch_revision_messages SET ticket_state='resolved' WHERE id='m4'`);
      await pool.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,created_at)
        VALUES ('m9','sale','staff','admin','答复','[]',FALSE,'2026-01-10 08:13:00')`);
      assert.deepEqual((await events()).map(e => e.orderId), ['talk']);
      await pool.query(`UPDATE users SET is_active=FALSE WHERE id='staff'`);
      assert.deepEqual(await events(), []);
    });
  } finally {
    if (process.env.MYSQL_URL !== original) await (await getMysqlPool()).end();
    if (original === undefined) delete process.env.MYSQL_URL;
    else process.env.MYSQL_URL = original;
    await root.query('DROP DATABASE IF EXISTS ' + database);
    await root.end();
  }
});
