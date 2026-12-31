import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/dispatch/orders/route';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { getMysqlPool } from './client';
import { initializeDatabase } from './init-db';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test('dispatch filters precede pagination, count only matching tasks, and preserve viewer scope', {skip:!socketPath}, async t => {
  const root = await mysql.createConnection({socketPath, user:'root'});
  const name = 'dispatch_filters_' + randomUUID().replaceAll('-', '');
  const previous = process.env.MYSQL_URL;
  const list = async (id:string, query:string, status = 200) => {
    const request = new NextRequest('http://localhost/api/dispatch/orders?' + query);
    request.cookies.set('user', createAuthCookieValue({id}));
    const response = await GET(request);
    assert.equal(response.status, status);
    return response.json();
  };
  try {
    await root.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    process.env.MYSQL_URL = `mysql://root@localhost/${name}?socketPath=${encodeURIComponent(socketPath!)}`;
    await initializeDatabase();
    const db = await getMysqlPool();
    await db.query(`INSERT INTO users(id, username, password, is_admin, is_reviewer, is_designer) VALUES
      ('admin','管理员','x',1,0,0),('review','审稿','x',0,1,0),('buyer','小满','x',0,0,0),('artist','小白','x',0,0,1)`);
    await db.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at,delivered_at,reviewer_id,designer_user_id) VALUES
      ('a','DP001','buyer','山水一','/a','通用',24,'in_progress',FROM_UNIXTIME(?),NULL,NULL,'artist'),
      ('b','DP002','buyer','山水二','/b','通用',3,'in_progress',FROM_UNIXTIME(?),NULL,'admin','artist'),
      ('c','DP003','buyer','第三张','/c','通用',9,'completed',FROM_UNIXTIME(?),'2026-12-20 15:59:59','review','artist'),
      ('d','DP004','admin','50%','/d','通用',9,'pending_assignment',FROM_UNIXTIME(?),NULL,NULL,NULL)`,
      ['2026-12-19T16:00:00Z','2026-12-19T17:00:00Z','2026-12-20T16:00:00Z','2026-12-20T17:00:00Z'].map(time=>Date.parse(time)/1000));
    await db.query(`INSERT INTO dispatch_automation_jobs (id,order_id,status,version,attempt,revision_note,updated_at) VALUES
      ('ja','a','review',1,1,'',UTC_TIMESTAMP()),('jb','b','review',1,1,'',UTC_TIMESTAMP()),('jc','c','failed',1,1,'',UTC_TIMESTAMP())`);
    await db.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,created_at) VALUES
      ('m0','b','admin','admin','确认颜色','[]',1,'2026-12-19 17:10:01.001'),('m1','b','buyer','buyer','粉色','[]',1,'2026-12-19 17:10:01.002'),
      ('m2','b','buyer','buyer','浅一些','[]',1,'2026-12-19 17:10:01.003')`);
    const first = await list('buyer', 'view=mine&pageSize=1&q=山水');
    assert.deepEqual([first.counts.all,first.hasMore,first.data[0].id,first.counts.artwork], [2,true,'b',0]);
    const second = await list('buyer', 'view=mine&pageSize=1&page=2&q=山水');
    assert.deepEqual([second.counts.all,second.hasMore,second.data[0].id],[2,false,'a']);
    assert.equal((await list('buyer','view=mine&q=dp001')).data[0].id,'a');
    assert.equal((await list('buyer','view=mine&q=小白')).counts.all,0);
    assert.equal((await list('buyer','view=mine&q=DP004&order=d')).data.length,0);
    assert.equal((await list('buyer','view=mine&from=2026-12-20&to=2026-12-20')).counts.all,2);
    assert.equal((await list('buyer','view=mine&from=2026-12-20&to=2026-12-20&by=delivery')).data[0].id,'c');
    await list('buyer','view=mine&from=2026-12-20&to=2026-12-19',400);
    await list('buyer','view=hall&status=reply',403);
    const desk = await list('admin','view=hall&q=小满&status=artwork');
    assert.deepEqual([desk.counts.artwork,desk.counts.all,desk.counts.reply,desk.counts.intervention,desk.data[0].id],[2,3,1,1,'b']);
    assert.equal((await list('admin','view=hall&q=%25')).counts.all,1);
    assert.equal((await list('admin','view=hall&q=小白')).counts.all,3);
    assert.equal((await list('admin','view=hall&status=reply')).data[0].id,'b');
    await db.query(`UPDATE dispatch_revision_messages SET wait_minutes=5 WHERE id='m0'`);
    await db.query(`UPDATE dispatch_orders SET requirements_revision=SHA2('m2',256) WHERE id='b'`);
    await db.query(`UPDATE dispatch_automation_jobs SET question_id='m0' WHERE id='jb'`);
    assert.equal((await list('admin','view=hall&status=reply')).counts.reply,1);
    await db.query(`INSERT INTO dispatch_automation_drafts(job_id,review_version,source,effect_key,created_at)
      VALUES ('jb',1,'worker','proof','2026-12-19 17:11:00')`);
    assert.equal((await list('admin','view=hall&status=reply')).counts.reply,0);
    await t.test('artist questions and buyer messages share one reply queue without masking interruptions',async()=>{
      const replies = () => list('admin','view=hall&status=reply');
      const question = `UPDATE dispatch_automation_jobs SET status='failed',issue_json=JSON_OBJECT('nextStep','请确认颜色'),error=NULL WHERE id='ja'`;
      await db.query(question);
      const artist = await replies();
      assert.deepEqual([artist.counts.reply,artist.counts.intervention,artist.data.map((r:{id:string})=>r.id)],[1,1,['a']]);
      assert.equal(artist.data[0].artworkReview.awaitingReply,true);
      assert.equal(artist.data[0].needsBuyerReply,false);
      const producing=await list('admin','view=hall&status=producing&q=DP001');
      assert.deepEqual([producing.counts.reply,producing.counts.intervention,producing.data[0].id],[1,0,'a']);
      await db.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,created_at)
        VALUES ('qa','a','buyer','buyer','改成红色','[]',1,UTC_TIMESTAMP(3))`);
      const both=await replies();
      assert.deepEqual([both.counts.reply,both.data.length,both.data[0].needsBuyerReply],[1,1,true]);
      await db.query(`DELETE FROM dispatch_revision_messages WHERE id='qa'`);
      await db.query(`UPDATE dispatch_orders SET user_id='admin' WHERE id='a'`);
      assert.equal((await replies()).counts.reply,1);
      await db.query(`UPDATE dispatch_orders SET user_id='buyer',intervention_message_id='hold' WHERE id='a'`);
      assert.equal((await replies()).counts.reply,0);
      await db.query(`UPDATE dispatch_orders SET intervention_message_id=NULL WHERE id='a'`);
      for(const error of ['制作端失联','Windows 系统盘 C: 仅余 1.2 GiB','Photoshop 暂存盘已满']) {
        await db.query(`UPDATE dispatch_automation_jobs SET error=? WHERE id='ja'`,[error]);
        const interrupted=await list('admin','view=hall&status=intervention&q=DP001');
        assert.deepEqual([interrupted.counts.reply,interrupted.counts.intervention,interrupted.data[0].artworkReview.awaitingReply],[0,1,false]);
      }
      await db.query(`UPDATE dispatch_automation_jobs SET status='queued',issue_json=NULL,error=NULL WHERE id='ja'`);
      assert.equal((await replies()).counts.reply,0);
      await db.query(`UPDATE dispatch_automation_jobs SET status='review' WHERE id='ja'`);
    });
    await db.query(`UPDATE dispatch_orders SET requirements_revision=SHA2('m1',256) WHERE id='b'`);
    assert.equal((await list('admin','view=hall&status=reply')).counts.reply,1);
    await list('review','view=hall&status=artwork',403);
    await list('review','view=hall&status=intervention&order=c',403);
    assert.equal((await list('admin','view=hall&status=intervention')).data[0].id,'c');
    const designer = await list('artist','view=hall&status=reply');
    assert.deepEqual([designer.counts.all,designer.counts.reply,designer.counts.artwork],[4,0,0]);
    assert.deepEqual(designer.data.map((row:{id:string})=>row.id),['d','c','b','a']);
    assert.ok(designer.data.every((row:object)=>!('artworkReview' in row || 'buyerAccount' in row)));
    const pending = await list('artist','view=hall&status=pending_assignment');
    assert.deepEqual(pending.data.map((row:{id:string})=>row.id),['d']);
    assert.equal(pending.counts.all,4);
    await db.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,created_at)
      VALUES ('m3','b','admin','admin','收到','[]',1,'2026-12-19 17:10:01.004')`);
    assert.equal((await list('admin','view=hall&status=reply')).counts.reply,0);
    await t.test('resolved tickets remain visible when a later ticket is open or working, with one result per order', async () => {
      const resolved = 'view=hall&status=resolved';
      await db.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at,reviewer_id) VALUES
        ('e','DP005','buyer','售前咨询','/e','通用',24,'completed','2026-12-15',NULL),
        ('f','DP006','buyer','普通沟通','/f','通用',24,'completed','2026-12-15',NULL),
        ('g','DP007','buyer','多次售后','/g','通用',24,'delivered','2026-12-15','admin')`);
      await db.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,ticket_no,ticket_state,created_at) VALUES
        ('n0','e','buyer','buyer','请保留原色','[]',1,3,'resolved',UTC_TIMESTAMP()),
        ('n1','f','buyer','buyer','谢谢','[]',0,NULL,NULL,UTC_TIMESTAMP()),
        ('n2','c','buyer','buyer','补底色','[]',0,1,'resolved',UTC_TIMESTAMP()),
        ('n3','g','buyer','buyer','调整线条','[]',0,1,'resolved',UTC_TIMESTAMP()),
        ('n4','g','buyer','buyer','调整颜色','[]',0,3,'open',UTC_TIMESTAMP())`);
      const summary = (row:{id:string;resolvedTicketNo?:number;resolvedTicketCount?:number}) => [row.id,row.resolvedTicketNo,row.resolvedTicketCount];
      const privateFieldsAbsent = (row:object) => !('resolvedTicketNo' in row || 'resolvedTicketCount' in row);
      const partial = await list('admin',resolved);
      assert.deepEqual([partial.counts.all,partial.counts.completed,partial.counts.aftersale,partial.counts.resolved], [7,3,1,2]);
      assert.deepEqual(partial.data.map(summary),[['c',1,1],['g',1,1]]);
      const active = await list('admin','view=hall&status=aftersale');
      assert.deepEqual(active.data.map((row:{id:string}) => row.id),['g']);
      assert.ok(active.data.every(privateFieldsAbsent));
      await db.query(`UPDATE dispatch_revision_messages SET ticket_state='working' WHERE id='n4'`);
      assert.deepEqual((await list('admin',resolved+'&q=多次')).data.map(summary),[['g',1,1]]);
      assert.equal((await list('admin','view=hall&status=aftersale&q=多次')).data[0].id,'g');
      await db.query(`UPDATE dispatch_revision_messages SET ticket_state='resolved',ticket_delivery=1 WHERE id='n4'`);
      const first = await list('admin',resolved+'&pageSize=1');
      assert.deepEqual([first.counts.all,first.counts.aftersale,first.counts.delivered,first.counts.resolved,first.hasMore,first.data[0].id],[7,0,1,2,true,'c']);
      const next = await list('admin',resolved+'&pageSize=1&page=2');
      assert.deepEqual([next.hasMore,next.data.map(summary)],[false,[['g',3,2]]]);
      await list('review',resolved,403);
      await list('review',resolved+'&order=c',403);
      const linked = await list('admin',resolved+'&pageSize=1&order=g');
      assert.equal(linked.detailOnlyId,'g');
      assert.ok(privateFieldsAbsent(linked.data.find((row:{id:string}) => row.id==='g')));
      assert.equal((await list('admin',resolved+'&q=多次')).counts.resolved,1);
      for (const [id,query] of [['buyer','view=mine&status=resolved'],['artist',resolved],['artist','view=accepted&status=resolved']]) {
        const restricted = await list(id,query);
        assert.equal(restricted.counts.resolved,0);
        assert.ok(restricted.data.every(privateFieldsAbsent));
      }
      await list('buyer',resolved,403);
      // The earlier application was delivered last. A newer message or order is not a newer resolution.
      await db.query(`UPDATE dispatch_revision_messages SET created_at='2026-12-21 03:00:00',
        ticket_delivery=IF(id='n3',1,NULL) WHERE id IN ('n2','n3','n4')`);
      await db.query(`INSERT INTO dispatch_delivery_versions(order_id,version,delivered_at,buyer_messages)
        VALUES ('g',1,'2026-12-21 03:04:00.002',2)`);
      await db.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,resolves_ticket,created_at) VALUES
        ('close-c','c','review','admin','回复并解决','[]',1,'2026-12-21 03:04:00.001'),
        ('close-g','g','admin','admin','文字解决','[]',3,'2026-12-21 03:04:00.000'),
        ('later','c','buyer','buyer','谢谢','[]',NULL,'2026-12-21 03:05:00')`);
      assert.deepEqual((await list('admin',resolved+'&pageSize=1')).data.map(summary),[['g',1,2]]);
      assert.deepEqual((await list('admin',resolved+'&pageSize=1&page=2')).data.map(summary),[['c',1,1]]);
      await db.query(`UPDATE dispatch_revision_messages SET created_at='2026-12-21 03:04:00.003' WHERE id='close-g'`);
      assert.deepEqual((await list('admin',resolved)).data.map(summary),[['g',3,2],['c',1,1]]);
      await db.query(`UPDATE dispatch_revision_messages SET created_at='2026-12-21 03:04:00.004' WHERE id='close-c'`);
      assert.deepEqual((await list('admin',resolved)).data.map(summary),[['c',1,1],['g',3,2]]);
      assert.ok((await list('buyer','view=mine')).data.every(privateFieldsAbsent));
    });
    await t.test('review deadlines reorder first deliveries without moving after-sale slots across pages', async () => {
      await db.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at,reviewer_id) VALUES
        ('standard','DPS1','buyer','排序标准','/a','通用',24,'in_progress','2026-12-21 07:00:00',NULL),
        ('service1','DPS2','buyer','排序返稿一','/b','通用',24,'delivered','2026-12-04 00:00:00',NULL),
        ('rush','DPS3','buyer','排序特急','/c','通用',3,'in_progress','2026-12-21 08:00:00',NULL),
        ('service2','DPS4','buyer','排序返稿二','/d','通用',3,'completed','2026-12-01 00:00:00','review'),
        ('due','DPS5','buyer','排序加急','/e','通用',9,'in_progress','2026-12-21 01:00:00',NULL),
        ('other','DPS6','buyer','排序其他审核员','/f','通用',3,'in_progress','2026-12-21 00:00:00','admin'),
        ('held','DPS7','buyer','排序等待回复','/g','通用',3,'in_progress','2026-12-20 00:00:00',NULL)`);
      await db.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,revision_note,updated_at,reply_until) VALUES
        ('q1','standard','review',1,1,'','2026-12-21 09:00:00',NULL),
        ('q2','service1','review',3,1,'','2026-12-21 09:01:00',NULL),
        ('q3','rush','review',1,1,'','2026-12-21 09:02:00',NULL),
        ('q4','service2','review',7,1,'','2026-12-21 09:03:00',NULL),
        ('q5','due','review',1,1,'','2026-12-21 09:04:00',NULL),
        ('q6','other','review',1,1,'','2026-12-21 08:59:00',NULL),
        ('q7','held','review',1,1,'','2026-12-21 08:59:00',UTC_TIMESTAMP()+INTERVAL 1 HOUR)`);
      const query = 'view=hall&status=artwork&q=排序';
      const ids = (result:{data:{id:string}[]}) => result.data.map(row=>row.id);
      const expected = ['other','due','service1','rush','service2','standard'];
      const all = await list('admin','view=hall&q=排序');
      assert.deepEqual(ids(all),['rush','standard','due','other','held','service1','service2']);
      assert.deepEqual([all.counts.all,all.counts.in_progress,all.counts.producing,all.counts.artwork],[7,5,1,6]);
      assert.deepEqual(ids(await list('admin','view=hall&status=producing&q=排序')),['held']);
      assert.deepEqual(ids(await list('admin','view=hall&status=in_progress&q=排序')),['rush','standard','due','other','held']);
      await list('review',query,403);
      const pages = await Promise.all([1,2,3].map(page=>list('admin',`${query}&pageSize=2&page=${page}`)));
      assert.deepEqual(pages.flatMap(ids),expected);
      assert.deepEqual(pages.map(p=>[p.counts.artwork,p.hasMore]),[[6,true],[6,true],[6,false]]);
      assert.deepEqual(ids(await list('admin',query)),expected);
      assert.deepEqual(ids(await list('admin','view=hall&status=artwork&q=排序返稿')),['service1','service2']);
      assert.deepEqual(ids(await list('buyer','view=mine&q=排序')),['rush','standard','due','other','held','service1','service2']);
    });
  } finally {
    await (await getMysqlPool()).end();
    if (previous === undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL = previous;
    await root.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await root.end();
  }
});
