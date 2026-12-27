import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { getMysqlPool } from './client';
import { initializeDatabase } from './init-db';
import { dispatchAutomation } from './dispatchAutomation';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;

test('development pilot orders remain isolated from ordinary and targeted worker claims', {skip:!socketPath}, async t => {
  const database = 'dispatch_pilot_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({socketPath, user:'root'});
  const original = {...process.env};
  let pool:mysql.Pool | undefined;
  try {
    await root.query('CREATE DATABASE ' + database);
    Object.assign(process.env, {
      MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
      NODE_ENV:'development', DISPATCH_SINGLE_REVIEW:'1', DISPATCH_TRIAL_BUYER_ID:randomUUID(),
      DISPATCH_AUTOMATION_DESIGNER_IDS:'artist',
    });
    t.mock.method(process, 'cwd', () => '/Users/andy/.codex/worktrees/dispatch-six-20261213/projects');
    pool = await getMysqlPool();
    await initializeDatabase();
    const buyer = process.env.DISPATCH_TRIAL_BUYER_ID!;
    await pool.query(`INSERT INTO users(id,username,password,is_designer) VALUES
      ('artist','测试画师','fixture',1),(?, '试点买家','fixture',0)`, [buyer]);
    await pool.query("UPDATE dispatch_automation_settings SET enabled=1,station_owner='legacy'");
    const add = (id:string, scope:'normal'|'development_pilot', owner=buyer) => pool!.query(`INSERT INTO dispatch_orders
      (id,order_number,user_id,worker_scope,title,source_image_url,material,allow_market_listing,delivery_hours,status,created_at)
      VALUES (?, ?, ?, ?, ?, 'source', '通用', 0, 24, 'pending_assignment', NOW()-INTERVAL 5 MINUTE)`,
      [id,'DP'+id,owner,scope,id]);

    await t.test('ordinary and pinned claims cannot take a development pilot order', async () => {
      await add('pilot-only','development_pilot');
      assert.equal(await dispatchAutomation.claim(1,true,true), null);
      assert.equal(await dispatchAutomation.claimOrder('DPpilot-only'), null);
      const [[row]] = await pool!.query<mysql.RowDataPacket[]>('SELECT status,worker_scope FROM dispatch_orders WHERE id=?',['pilot-only']);
      assert.deepEqual(row,{status:'pending_assignment',worker_scope:'development_pilot'});
    });

    await t.test('development claim works alongside legacy ownership and only claims the configured buyer', async () => {
      await add('normal','normal',randomUUID());
      const [[before]] = await pool!.query<mysql.RowDataPacket[]>('SELECT station_owner,worker_poll_at,trial_poll_at FROM dispatch_automation_settings WHERE id=1');
      const pilot = await dispatchAutomation.claimDevelopmentPilot();
      assert.equal(pilot.pilot,true);
      assert.equal(pilot.job?.order.id,'pilot-only');
      assert.equal(await dispatchAutomation.workerOrderIsDevelopmentPilot(pilot.job!.jobId,pilot.job!.lease),true);
      await pool!.query("UPDATE dispatch_automation_jobs SET status='queued',lease=NULL,lease_expires_at=NULL WHERE id=?",[pilot.job!.jobId]);
      assert.equal((await dispatchAutomation.claimDevelopmentPilotOrder('DPwrong-order',pilot.job!.jobId)).job,null);
      const exact = await dispatchAutomation.claimDevelopmentPilotOrder(pilot.job!.order.orderNumber,pilot.job!.jobId);
      assert.equal(exact?.job?.jobId,pilot.job!.jobId);
      assert.equal(await dispatchAutomation.workerOrderIsDevelopmentPilot(exact!.job!.jobId,exact!.job!.lease),true);
      const [[settings]] = await pool!.query<mysql.RowDataPacket[]>('SELECT station_owner,worker_poll_at,trial_poll_at FROM dispatch_automation_settings WHERE id=1');
      assert.deepEqual(settings,before);
      await pool!.query('UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?',[exact!.job!.jobId]);
      const ordinary = await dispatchAutomation.claim(1,true,true);
      assert.equal(ordinary?.order.id,'normal');
      assert.equal(await dispatchAutomation.workerOrderIsDevelopmentPilot(ordinary!.jobId,ordinary!.lease),false);
      const [[normal]] = await pool!.query<mysql.RowDataPacket[]>('SELECT status FROM dispatch_orders WHERE id=?',['normal']);
      assert.equal(normal.status,'in_progress');
      for (const orderId of ['pilot-only','normal']) {
        await pool!.query(`INSERT INTO dispatch_delivery_versions(order_id,version,designer_id,designer_name,source_file_key,buyer_messages)
          VALUES (?,1,'artist','测试画师','private.psd',0)`,[orderId]);
        await pool!.query(`INSERT INTO dispatch_automation_approvals(order_id,review_version,delivery_version,reviewer_id,approved_at,effect_key)
          VALUES (?,1,1,'reviewer',UTC_TIMESTAMP(3),'private.png')`,[orderId]);
      }
      assert.deepEqual(await dispatchAutomation.archivedDeliveries([exact!.job!.jobId,ordinary!.jobId]),[
        {jobId:ordinary!.jobId,deliveryVersion:1,psdKey:'private.psd',effectKey:'private.png'},
      ]);
    });
  } finally {
    await pool?.end();
    process.env = original;
    await root.query('DROP DATABASE IF EXISTS ' + database);
    await root.end();
  }
});
