import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { getMysqlPool } from '@/storage/database/client';
import { initializeDatabase } from '@/storage/database/init-db';
import { dispatchAutomation } from '@/storage/database/dispatchAutomation';
import { POST } from './route';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
const origin = 'http://localhost:5001';
const buyerId = randomUUID();
const trial = { action: 'claimTrial' };
const report = { action: 'station', scope: 'trial', platform: 'windows', state: 'ready', active: 0, capacity: 1 };

function configure() {
  Object.assign(process.env, {
    DISPATCH_WORKER_TOKEN: randomUUID(), DISPATCH_AUTOMATION_DESIGNER_IDS: 'artist',
    DISPATCH_SINGLE_REVIEW: '1', DISPATCH_TRIAL_BUYER_ID: buyerId,
    DISPATCH_TRIAL_FROM: new Date(Date.now() - 10 * 60_000).toISOString(),
    DISPATCH_TRIAL_UNTIL: new Date(Date.now() + 30 * 60_000).toISOString(), DISPATCH_TRIAL_LIMIT: '3',
  });
}

function request(body: object = trial, url = origin, token = process.env.DISPATCH_WORKER_TOKEN, query = '') {
  return POST(new NextRequest(url + '/api/dispatch/automation/worker' + query, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

test('trial scope is local, server-owned, authenticated and never falls through to either claim', async t => {
  const original = { ...process.env };
  t.after(() => { process.env = original; });
  configure();
  const queue = t.mock.method(dispatchAutomation, 'claim', async () => null);
  const pinned = t.mock.method(dispatchAutomation, 'claimOrder', async () => null);
  t.mock.method(process, 'cwd', () => '/tmp/zm-orders.test/preview5001.test');
  assert.equal((await request(report,origin,'invalid')).status,401);
  assert.equal((await request(report,origin,undefined,'?scope=trial')).status,400);
  for (const extra of [{scope:'ordinary'}, {scope:null}, {trial:true}, {buyerId}, {until:Date.now()}]) {
    assert.equal((await request({...report,...extra})).status,400);
  }
  assert.equal((await request({...trial,scope:'trial'})).status,400);
  assert.equal((await request({action:'claim',scope:'trial'})).status,400);
  assert.equal((await request(trial, origin, 'invalid')).status, 401);
  for (const extra of [{ slots: 1 }, { buyerId }, { limit: 5 }, { twoStage: true }, { singleReview: true }, { orderNumber: 'DPtest' }]) {
    assert.equal((await request({ ...trial, ...extra })).status, 400);
  }
  assert.equal((await request(trial, origin, undefined, '?limit=5')).status, 400);
  for (const host of ['http://localhost:5002', 'https://example.invalid:5001']) {
    assert.equal((await request(trial, host)).status, 403);
    assert.equal((await request(report, host)).status, 403);
  }
  for (const key of ['DISPATCH_SINGLE_REVIEW', 'DISPATCH_TRIAL_FROM', 'DISPATCH_TRIAL_UNTIL', 'DISPATCH_TRIAL_BUYER_ID', 'DISPATCH_TRIAL_LIMIT']) {
    delete process.env[key];
    assert.equal((await request()).status, 403);
    configure();
  }
  process.env.DISPATCH_TRIAL_UNTIL = new Date(Date.now() - 1).toISOString();
  assert.equal((await request()).status, 403);
  configure();
  t.mock.method(process, 'cwd', () => '/home/ubuntu/zaomeng');
  assert.equal((await request()).status, 403);
  assert.equal((await request(report)).status, 403);
  assert.equal(queue.mock.callCount(), 0);
  assert.equal(pinned.mock.callCount(), 0);
});

test('trial leases only private new buyer orders, serially and within a durable total', {skip: !socketPath}, async t => {
  const database = 'dispatch_trial_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({ socketPath, user: 'root' });
  const original = { ...process.env };
  try {
    await root.query('CREATE DATABASE ' + database);
    process.env.MYSQL_URL = 'mysql://root@localhost/' + database + '?socketPath=' + encodeURIComponent(socketPath!);
    configure();
    await initializeDatabase();
    const db = await getMysqlPool();
    t.mock.method(process, 'cwd', () => '/tmp/zm-orders.test/preview5001.test');
    await db.query("INSERT INTO users(id,username,password,is_designer) VALUES ('artist','画师','x',1),(?,'买家','x',0),('other','其他','x',0)", [buyerId]);
    const claim = async () => {
      const response = await request();
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.equal(data.trial, true);
      return data;
    };
    const add = (id:string, age = 5, listing:number|null = 0, buyer:string = buyerId) => db.query(`INSERT INTO dispatch_orders
      (id,order_number,user_id,title,source_image_url,material,allow_market_listing,delivery_hours,status,created_at)
      VALUES (?,?,?,'试单','src','通用',?,24,'pending_assignment',NOW() - INTERVAL ? MINUTE)`, [id,'DP'+id,buyer,listing,age]);
    await add('old', 15);
    await add('other', 6, 0, 'other');
    await add('listing', 6, 1);
    await add('unknown', 6, null);
    await add('editable', 1);
    await add('blocked');
    await db.query("UPDATE dispatch_orders SET intervention_message_id='hold' WHERE id='blocked'");
    await add('closed');
    await add('queued', 15);
    await add('stale', 15);
    await db.query("UPDATE dispatch_orders SET status='in_progress', designer_user_id='artist' WHERE id IN ('queued','stale')");
    await db.query(`INSERT INTO dispatch_automation_jobs (id,order_id,status,version,attempt,lease_round,lease_expires_at,revision_note,updated_at) VALUES
      ('old-job','closed','closed',2,0,0,NULL,'',UTC_TIMESTAMP()),
      ('queued-job','queued','queued',2,1,1,NULL,'',UTC_TIMESTAMP()),
      ('stale-job','stale','processing',3,3,3,UTC_TIMESTAMP() - INTERVAL 1 MINUTE,'',UTC_TIMESTAMP())`);
    await db.query('UPDATE dispatch_automation_settings SET enabled=1,worker_poll_at=NULL,trial_poll_at=NULL');
    const poll = async () => (await db.query<mysql.RowDataPacket[]>(`SELECT worker_poll_at,trial_poll_at IS NOT NULL AS trial
      FROM dispatch_automation_settings WHERE id=1`))[0][0];
    await t.test('trial heartbeat reports the window, never the buyer or a lease, and cannot extend it', async () => {
      const send = async (expected:boolean) => {
        const response = await request(report);
        assert.equal(response.status,200);
        assert.deepEqual(await response.json(), { success:true, trial:expected });
        assert.deepEqual(await poll(), {worker_poll_at:null,trial:0});
      };
      await send(true);
      const [[saved]] = await db.query<mysql.RowDataPacket[]>(`SELECT station_json,station_owner,station_at IS NOT NULL AS stamped
        FROM dispatch_automation_settings WHERE id=1`);
      assert.deepEqual(saved, { station_json: { scope:'trial',platform:'windows',state:'ready',active:0,capacity:1 },
        station_owner:'legacy',stamped:1 });
      process.env.DISPATCH_TRIAL_UNTIL = new Date(Date.now()-1).toISOString();
      await send(false);
      delete process.env.DISPATCH_TRIAL_FROM;
      await send(false);
      configure();
      const ordinary = await request({...report,scope:undefined});
      assert.deepEqual(await ordinary.json(), {success:true});
    });
    process.env.DISPATCH_TRIAL_UNTIL = new Date(Date.now() - 1).toISOString();
    assert.equal((await request()).status,403);
    assert.deepEqual(await poll(), {worker_poll_at:null,trial:0});
    configure();
    assert.deepEqual(await claim(), {trial:true,job:null});
    await add('first', 6);
    await add('second', 5);
    await add('third', 4);
    await db.query('UPDATE dispatch_automation_settings SET enabled=0,trial_poll_at=NULL');
    assert.deepEqual(await claim(), {trial:true,job:null});
    assert.deepEqual(await poll(), {worker_poll_at:null,trial:1});
    await db.query('UPDATE dispatch_automation_settings SET enabled=1');
    const serial = async (last = false) => {
      const replies = await Promise.all([claim(),claim(),claim()]);
      const leases = replies.map(reply => reply.job).filter(Boolean);
      assert.equal(leases.length,1);
      for (const reply of replies) assert.equal(reply.exhausted, last && !reply.job ? true : undefined);
      const [job] = leases;
      assert.equal(job.singleReview,true);
      assert.equal(job.flatStage,'preview');
      assert.equal(job.attempt,1);
      return job;
    };
    const first = await serial();
    assert.equal(first.order.orderNumber,'DPfirst');
    await dispatchAutomation.fail(first.jobId, first.lease, '测试停止');
    await db.query("UPDATE dispatch_orders SET status='pending_assignment',designer_user_id=NULL,designer_name=NULL WHERE id='first'");
    await db.query("UPDATE dispatch_automation_jobs SET status='closed' WHERE id=?", [first.jobId]);
    const second = await serial(true);
    assert.equal(second.order.orderNumber,'DPsecond');
    await dispatchAutomation.fail(second.jobId, second.lease, '测试停止');
    await db.query("UPDATE dispatch_orders SET allow_market_listing=1 WHERE id='second'");
    await db.query('UPDATE dispatch_automation_settings SET trial_poll_at=NULL');
    assert.deepEqual(await claim(),{trial:true,job:null,exhausted:true});
    assert.deepEqual(await poll(), {worker_poll_at:null,trial:0});
    const [jobs] = await db.query<mysql.RowDataPacket[]>(`SELECT order_id,status,attempt FROM dispatch_automation_jobs ORDER BY order_id`);
    assert.deepEqual(jobs, [
      {order_id:'closed',status:'closed',attempt:0}, {order_id:'first',status:'closed',attempt:1},
      {order_id:'queued',status:'queued',attempt:1}, {order_id:'second',status:'failed',attempt:1},
      {order_id:'stale',status:'processing',attempt:3},
    ]);
    await db.query('ALTER TABLE dispatch_automation_settings DROP COLUMN trial_poll_at');
    assert.equal((await request({action:'claimOrder', orderNumber:'DPmissing'})).status, 200);
    assert.equal((await request({action:'claim', twoStage:true, singleReview:true})).status, 200);
  } finally {
    await (await getMysqlPool()).end();
    process.env = original;
    await root.query('DROP DATABASE IF EXISTS ' + database);
    await root.end();
  }
});
