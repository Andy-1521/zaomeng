import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { standardMaterialTemplate } from '@/lib/dispatchTemplates';
import { getMysqlPool } from './client';
import { initializeDatabase } from './init-db';
import { dispatchAutomation as jobs } from './dispatchAutomation';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;

test('guided trial never skips the first buyer order and requires a decision before PSD', {skip:!socketPath}, async t => {
  const database = 'dispatch_guided_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({socketPath, user:'root'});
  const original = {...process.env};
  const buyer = randomUUID();
  let pool:mysql.Pool | undefined;
  try {
    await root.query('CREATE DATABASE ' + database);
    Object.assign(process.env, {
      MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
      NODE_ENV:'development', DISPATCH_SINGLE_REVIEW:'0', DISPATCH_TRIAL_GUIDED:'1',
      DISPATCH_TRIAL_BUYER_ID:buyer, DISPATCH_TRIAL_LIMIT:'1', DISPATCH_AUTOMATION_DESIGNER_IDS:'artist',
      DISPATCH_TRIAL_FROM:new Date(Date.now()-10*60_000).toISOString(),
      DISPATCH_TRIAL_UNTIL:new Date(Date.now()+30*60_000).toISOString(),
    });
    t.mock.method(process, 'cwd', () => '/Users/andy/.codex/worktrees/dispatch-six-20261213/projects');
    const db = pool = await getMysqlPool();
    await initializeDatabase();
    await db.query(`INSERT INTO users(id,username,password,is_designer) VALUES
      ('artist','画师','fixture',1),(?, '买家','fixture',0)`, [buyer]);
    await db.query("INSERT INTO users(id,username,password,is_admin) VALUES ('reviewer','审核','fixture',1)");
    await db.query("UPDATE dispatch_automation_settings SET enabled=1,station_owner='legacy',worker_poll_at=NULL");
    const psd = JSON.stringify({id:standardMaterialTemplate('通用')!.id});
    const add = (id:string,age:number,hours:number,owner:string=buyer) => db.query(`INSERT INTO dispatch_orders
      (id,order_number,user_id,title,source_image_url,material,material_template,allow_market_listing,delivery_hours,status,created_at)
      VALUES (?,?,?,?,'source','通用',?,0,?,'pending_assignment',NOW()-INTERVAL ? MINUTE)`,
      [id,'DP'+id,owner,id,psd,hours,age]);
    await add('old',20,3);
    await add('other',9,3,randomUUID());
    await add('first',2,24);
    assert.deepEqual(await jobs.claimTrial(), {job:null});
    await add('urgent',5,3);
    await db.query(`UPDATE dispatch_orders SET created_at=NOW()-INTERVAL 5 MINUTE WHERE id IN ('first','urgent')`);
    assert.deepEqual(await jobs.claimTrial(), {job:null});
    await db.query("UPDATE dispatch_orders SET created_at=NOW()-INTERVAL 6 MINUTE WHERE id='first'");
    for (const blocked of ["allow_market_listing=1", "material_template=JSON_OBJECT('imageOnly',TRUE)",
      "intervention_message_id='hold'", "worker_scope='development_pilot'"]) {
      await db.query(`UPDATE dispatch_orders SET ${blocked} WHERE id='first'`);
      assert.deepEqual(await jobs.claimTrial(), {job:null}, blocked);
      await db.query(`UPDATE dispatch_orders SET allow_market_listing=0,material_template=?,intervention_message_id=NULL,
        worker_scope='normal' WHERE id='first'`, [psd]);
    }
    await root.beginTransaction();
    try {
      await root.query(`SELECT id FROM ${database}.dispatch_orders WHERE id='first' FOR UPDATE`);
      assert.deepEqual(await jobs.claimTrial(), {job:null});
    } finally {
      await root.rollback();
    }
    const claims = await Promise.all([jobs.claimTrial(),jobs.claimTrial(),jobs.claimTrial()]);
    const leased = claims.filter(result => result.job);
    assert.equal(leased.length,1);
    const job = leased[0].job!;
    assert.equal(job.order.id,'first');
    assert.equal(job.flatStage,'preview');
    assert.equal(job.singleReview,undefined);
    const [[row]] = await db.query<mysql.RowDataPacket[]>('SELECT single_review,attempt FROM dispatch_automation_jobs');
    assert.deepEqual(row, {single_review:0,attempt:1});
    const effect = `dispatch-review/${job.jobId}/effect-${randomUUID()}.png`;
    const comparison = `dispatch-review/${job.jobId}/comparison-${randomUUID()}.png`;
    const flat = await jobs.submitFlat(job.jobId,job.lease,job.version,effect,comparison);
    const resume = () => jobs.claimOrder(job.order.orderNumber,true,job.jobId,flat.version);
    assert.equal(await resume(), null);
    await jobs.decide(job.jobId,flat.version,'plate',undefined,undefined,'reviewer');
    const plate = await resume();
    assert.equal(plate?.flatStage,'approved');
    assert.equal(plate?.flatReferenceKey,effect);
    await jobs.fail(job.jobId,plate!.lease,'测试停止');
    assert.deepEqual(await jobs.claimTrial(), {job:null,exhausted:true});
    const [[settings]] = await db.query<mysql.RowDataPacket[]>(`SELECT worker_poll_at,
      (SELECT COUNT(*) FROM dispatch_automation_jobs) AS total FROM dispatch_automation_settings WHERE id=1`);
    assert.deepEqual(settings,{worker_poll_at:null,total:1});

    await t.test('backlog requires exactly one debit, no refund and the exact unworked order, preserving listing', async () => {
      // Local preview identities are longer than production UUIDs, with different ledger collations.
      await db.query('ALTER TABLE dispatch_orders MODIFY user_id VARCHAR(64) COLLATE utf8mb4_unicode_ci NOT NULL');
      await db.query('ALTER TABLE diamond_entries MODIFY user_id VARCHAR(64) COLLATE utf8mb4_0900_ai_ci NOT NULL');
      const owner = 'local-user-'+randomUUID();
      const id = randomUUID();
      const number = 'DP'+id;
      const next = randomUUID();
      await add(id,60,24,owner);
      await add(next,5,3,owner);
      await db.query('UPDATE dispatch_orders SET allow_market_listing=1 WHERE id=?',[id]);
      const entry = (ref:string,kind:string,delta:number) => db.query(`INSERT INTO diamond_entries
        (user_id,reference_id,kind,ordinary_delta,vip_delta,list_cents) VALUES (?,?,?,0,?,490)`,[owner,ref,kind,delta]);
      await entry('DP'+next,'dispatch',-490);
      Object.assign(process.env,{DISPATCH_TRIAL_BUYER_ID:owner, DISPATCH_TRIAL_GUIDED_BACKLOG_ID:id});
      const blocked = async () => assert.deepEqual(await jobs.claimTrial(),{job:null});
      await blocked();
      await entry(number,'dispatch',0);
      await blocked();
      await db.query('UPDATE diamond_entries SET vip_delta=-441 WHERE reference_id=?',[number]);
      await entry(id,'dispatch',-490);
      await blocked();
      await db.query("UPDATE diamond_entries SET kind='dispatch-refund',vip_delta=441 WHERE reference_id=?",[id]);
      await blocked();
      await db.query('DELETE FROM diamond_entries WHERE reference_id=?',[id]);
      for (const change of ['allow_market_listing=NULL','created_at=NOW()-INTERVAL 25 HOUR',
        "material_template=JSON_OBJECT('imageOnly',TRUE)","intervention_message_id='held'"]) {
        await db.query(`UPDATE dispatch_orders SET ${change} WHERE id=?`,[id]);
        await blocked();
        await db.query(`UPDATE dispatch_orders SET allow_market_listing=1,material_template=?,intervention_message_id=NULL,
          created_at=NOW()-INTERVAL 60 MINUTE WHERE id=?`,[psd,id]);
      }
      process.env.DISPATCH_TRIAL_GUIDED_BACKLOG_ID = randomUUID();
      await blocked();
      process.env.DISPATCH_TRIAL_GUIDED_BACKLOG_ID = id;
      process.env.DISPATCH_TRIAL_BUYER_ID = buyer;
      await blocked();
      process.env.DISPATCH_TRIAL_BUYER_ID = owner;
      const backlog = (await jobs.claimTrial()).job!;
      assert.equal(backlog.order.id,id);
      assert.equal(backlog.flatStage,'preview');
      assert.equal(backlog.singleReview,undefined);
      assert.equal(backlog.order.allowMarketListing,true);
      await jobs.fail(backlog.jobId,backlog.lease,'测试停止');
      assert.deepEqual(await jobs.claimTrial(), {job:null,exhausted:true});
      const [[record]] = await db.query<mysql.RowDataPacket[]>(`SELECT allow_market_listing,delivered_at,
        (SELECT COUNT(*) FROM diamond_entries WHERE reference_id=?) AS entries,
        (SELECT status FROM dispatch_orders WHERE id=?) AS other FROM dispatch_orders WHERE id=?`,[number,next,id]);
      assert.deepEqual(record,{allow_market_listing:1,delivered_at:null,entries:1,other:'pending_assignment'});
    });
  } finally {
    await pool?.end();
    process.env = original;
    await root.query('DROP DATABASE IF EXISTS ' + database);
    await root.end();
  }
});
