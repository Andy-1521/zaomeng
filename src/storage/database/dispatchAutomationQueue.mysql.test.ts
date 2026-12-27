import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { getMysqlPool } from './client';
import { initializeDatabase } from './init-db';
import { dispatchAutomation as jobs } from './dispatchAutomation';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;

test('the general queue schedules eligible work by current delivery risk', {skip: !socketPath}, async t => {
  const database = 'dispatch_scheduling_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({socketPath, user:'root'});
  const original = {...process.env};
  try {
    await root.query('CREATE DATABASE ' + database);
    process.env.MYSQL_URL = 'mysql://root@localhost/' + database + '?socketPath=' + encodeURIComponent(socketPath!);
    process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = 'artist';
    await initializeDatabase();
    const db = await getMysqlPool();
    await db.query("INSERT INTO users(id,username,password,is_designer) VALUES ('artist','画师','x',1),('buyer','买家','x',0)");
    await db.query('UPDATE dispatch_automation_settings SET enabled=1');
    async function order(id:string, hours:number, minutes:number, kind:'new'|'image'|'plate'|'service'|'waiting'='new') {
      const status = kind === 'service' ? 'completed' : kind === 'plate' || kind === 'waiting' ? 'in_progress' : 'pending_assignment';
      await db.query(`INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,material_template,
        delivery_hours,status,designer_user_id,created_at) VALUES (?,?, 'buyer',?,'src','通用',?,?,?, ?,NOW() - INTERVAL ? MINUTE)`,
        [id,'DP'+id,id,kind === 'image' ? JSON.stringify({imageOnly:true}) : null,hours,status,status === 'pending_assignment' ? null : 'artist',minutes]);
      if (status === 'pending_assignment') return;
      const approved = kind === 'plate';
      const effect = approved ? `dispatch-review/${id}/effect-${randomUUID()}.png` : null;
      const comparison = approved ? `dispatch-review/${id}/comparison-${randomUUID()}.png` : null;
      const checks = approved ? {flatStage:'approved',flatReviewer:'reviewer',flatVersion:2,flatEffect:effect,flatComparison:comparison} : {flatStage:'preview'};
      await db.query(`INSERT INTO dispatch_automation_jobs (id,order_id,status,version,attempt,lease_round,revision_note,checks_json,
        effect_key,comparison_key,reply_until,updated_at) VALUES (?,?,'queued',3,1,1,'',?,?,?,IF(?,UTC_TIMESTAMP() + INTERVAL 1 HOUR,NULL),UTC_TIMESTAMP())`,
        [id,id,JSON.stringify(checks),effect,comparison,kind === 'waiting']);
    }
    async function ticket(id:string, age:number) {
      await db.query(`INSERT INTO dispatch_revision_messages
        (id,order_id,sender_id,sender_role,message_text,attachments,before_delivery,ticket_no,ticket_state,created_at) VALUES
        (?,?,'buyer','buyer','上轮',JSON_ARRAY(),0,1,'resolved',UTC_TIMESTAMP() - INTERVAL 5 DAY),
        (?,?,'buyer','buyer','本轮',JSON_ARRAY(),0,2,'working',UTC_TIMESTAMP() - INTERVAL ? MINUTE)`,
        [randomUUID(),id,randomUUID(),id,age]);
      await db.query(`INSERT INTO dispatch_after_sale_work
        (order_id,job_id,client_id,actor_id,ticket_no,delivery_version,job_version,buyer_messages,note,attachments,fingerprint,created_at)
        VALUES (?,?,?,'reviewer',2,1,3,2,'修稿',JSON_ARRAY(),?,UTC_TIMESTAMP() - INTERVAL 2 MINUTE)`,[id,id,randomUUID(),randomUUID()]);
    }
    async function next(...ids:string[]) {
      const picked = [];
      while (picked.length < ids.length) {
        const job = await jobs.claim(1,true);
        assert.ok(job);
        picked.push(job.order.id);
        await jobs.fail(job.jobId,job.lease,'fixture');
      }
      assert.deepEqual(picked,ids);
    }
    await t.test('an imminent ordinary order precedes fresh express work, without claiming a paused or expired order', async () => {
      await order('paused',3,179,'waiting');
      await order('expired',3,190);
      await order('urgent',3,5);
      await order('standard',24,24*60-12);
      await next('standard','urgent');
      assert.equal(await jobs.claim(1,true),null);
    });
    await t.test('long waits receive a bounded lead and do not outrank a much sooner deadline', async () => {
      await order('aging',24,20*60+30);
      await order('recent',3,5);
      await order('sooner',9,7*60);
      await next('sooner','aging','recent');
    });
    await t.test('when deadlines are close, budget both drawing and PSD only when both stages remain', async () => {
      await order('plate',9,62,'plate');
      await order('image',9,65,'image');
      await order('both',9,60);
      await next('both','image','plate');
    });
    await t.test('use the current ticket, not the original order, previous ticket or latest handoff', async () => {
      await order('recentTicket',3,30*24*60,'service');
      await ticket('recentTicket',5);
      await order('oldTicket',24,10*24*60,'service');
      await ticket('oldTicket',110);
      await order('rush',3,50);
      await order('ordinary',24,15);
      await next('oldTicket','rush','recentTicket','ordinary');
    });
    await t.test('a scoped claim stays pinned and an active lease cannot be displaced by urgent work', async () => {
      await order('overdueTicket',24,10*24*60,'service');
      await ticket('overdueTicket',360);
      await order('atRisk',9,9*60-9);
      await order('pinned',24,5);
      const scoped = await jobs.claimOrder('DPpinned');
      assert.equal(scoped?.order.id,'pinned');
      assert.equal(await jobs.claim(1,true),null);
      await jobs.fail(scoped.jobId,scoped.lease,'fixture');
      await next('atRisk','overdueTicket');
    });
  } finally {
    await (await getMysqlPool()).end();
    process.env = original;
    await root.query('DROP DATABASE IF EXISTS ' + database);
    await root.end();
  }
});
