import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { getMysqlPool } from '@/storage/database/client';
import { initializeDatabase } from '@/storage/database/init-db';
import { dispatchAutomation as jobs } from '@/storage/database/dispatchAutomation';
import { POST } from './route';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
const origin = 'http://127.0.0.1:5001';
const target = { action: 'claimOrder', orderNumber: 'DP' + randomUUID() };

function request(body: object, url = origin, token = process.env.DISPATCH_WORKER_TOKEN, query = '') {
  return POST(new NextRequest(url + '/api/dispatch/automation/worker' + query, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

test('worker rejects ambiguous claims and refuses scoped work outside the local preview', async t => {
  const original = process.env.DISPATCH_WORKER_TOKEN;
  process.env.DISPATCH_WORKER_TOKEN = randomUUID();
  t.after(() => {
    if (original === undefined) delete process.env.DISPATCH_WORKER_TOKEN;
    else process.env.DISPATCH_WORKER_TOKEN = original;
  });
  const globalClaim = t.mock.method(jobs, 'claim', async () => null);
  const jobId = randomUUID();
  assert.equal((await request(target, origin, 'invalid')).status, 401);
  assert.equal((await request({ ...target, action: 'claim' })).status, 400);
  assert.equal((await request({ action: 'claim', jobId })).status, 400);
  assert.equal((await request({ action: 'claim', singleReview:true })).status, 400);
  assert.equal((await request({ action: 'claim', twoStage:true, singleReview:'yes' })).status, 400);
  assert.equal((await request({ action: 'claim', station:'windows', twoStage:true })).status, 400);
  assert.equal((await request({ action: 'claim', layerRevision:true, twoStage:true })).status, 400);
  assert.equal((await request({ action: 'claim', localRepair:true, twoStage:true })).status, 400);
  assert.equal((await request({ ...target, layerRevision:true })).status, 400);
  assert.equal((await request({ action: 'claim', station:'legacy', twoStage:true, singleReview:true })).status, 400);
  assert.equal((await request({ ...target, station:'windows' })).status, 400);
  assert.equal((await request({ action:'claimTrial', station:'windows' })).status, 400);
  assert.equal((await request({ action: 'claim' }, origin, undefined, '?orderNumber=DPtest')).status, 400);
  assert.equal(globalClaim.mock.callCount(), 0);
  const scopedClaim = t.mock.method(jobs, 'claimOrder', async () => null);
  for (const body of [{ action: 'claimOrder' }, { ...target, slots: 2 }, { ...target, twoStage: false }, { ...target, approvedOnly: false },
    { ...target, singleReview:true, approvedOnly:true }, { ...target, singleReview:true, approvedOnly:true, jobId, expectedFlatVersion:2 },
    { ...target, jobId, expectedFlatVersion: 2 }, { ...target, approvedOnly: true, expectedFlatVersion: 2 },
    ...[0, -1, 1.5, '2', null].map(expectedFlatVersion => ({ ...target, jobId, approvedOnly:true, expectedFlatVersion })),
    { action: 'claimOrder', jobId }, ...['', 'invalid', null, [jobId]].map(jobId => ({ ...target, jobId })),
    ...['', 'DP', 'DP*', 'DP123 ', 'DP' + 'x'.repeat(49), 'dp123', ['DP123']].map(orderNumber => ({ ...target, orderNumber }))]) {
    assert.equal((await request(body)).status, 400);
  }
  for (const url of ['https://example.invalid:5001', 'http://localhost:5002']) {
    assert.equal((await request(target, url)).status, 403);
    assert.equal((await request({ ...target, jobId }, url)).status, 403);
  }
  t.mock.method(process, 'cwd', () => '/home/ubuntu/zaomeng');
  assert.equal((await request(target)).status, 403);
  assert.equal(scopedClaim.mock.callCount(), 0);
  assert.equal((await request({action: 'claim', slots: 2, twoStage: true})).status, 200);
  assert.equal((await request({action: 'claim', slots: 2, twoStage: true, singleReview: true})).status, 200);
  assert.equal((await request({action: 'claim', slots: 2, twoStage: true, singleReview: true, station:'windows'})).status, 200);
  assert.equal((await request({action: 'claim', slots: 1, twoStage:true, singleReview:true, station:'windows', layerRevision:true})).status,200);
  assert.equal((await request({action: 'claim', slots: 1, twoStage:true, singleReview:true, station:'windows', layerRevision:true, localRepair:true})).status,200);
  assert.deepEqual(globalClaim.mock.calls.map(call => call.arguments), [
    [2, true, false, undefined, false,false], [2, true, true, undefined, false,false], [2, true, true, 'windows', false,false], [1,true,true,'windows',true,false], [1,true,true,'windows',true,true],
  ]);
  t.mock.method(process, 'cwd', () => '/tmp/zm-orders.test/preview5001.test');
  for (const scope of [{}, {jobId}, {jobId, approvedOnly: true}, {jobId, approvedOnly:true, expectedFlatVersion:2}, {jobId, singleReview:true}, {jobId,singleReview:true,layerRevision:true}]) {
    assert.equal((await request({...target, ...scope})).status, 200);
  }
  assert.deepEqual(scopedClaim.mock.calls.map(call => call.arguments), [
    [target.orderNumber, undefined, undefined, undefined, false, false,false], [target.orderNumber, undefined, jobId, undefined, false, false,false],
    [target.orderNumber, true, jobId, undefined, false, false,false], [target.orderNumber, true, jobId, 2, false, false,false],
    [target.orderNumber, undefined, jobId, undefined, true, false,false], [target.orderNumber,undefined,jobId,undefined,true,true,false],
  ]);
  assert.equal(globalClaim.mock.callCount(), 5);
});

test('a claim that did not return a lease must not fail or repeat a possibly running job', async t => {
  const original = process.env.DISPATCH_WORKER_TOKEN;
  process.env.DISPATCH_WORKER_TOKEN = randomUUID();
  t.after(() => {
    if (original === undefined) delete process.env.DISPATCH_WORKER_TOKEN;
    else process.env.DISPATCH_WORKER_TOKEN = original;
  });
  t.mock.method(process, 'cwd', () => '/tmp/zm-orders.test/preview5001.test');
  const claim = t.mock.method(jobs, 'claimOrder', async () => { throw new Error('uncertain claim'); });
  const fail = t.mock.method(jobs, 'failUnsentClaim', async () => { assert.fail('No lease to release'); });
  assert.equal((await request({...target, jobId: randomUUID()})).status, 503);
  assert.equal(claim.mock.callCount(), 1);
  assert.equal(fail.mock.callCount(), 0);
});

test('scoped claims lease only the exact eligible development order without polling the queue', {skip: !socketPath}, async t => {
  const database = 'dispatch_scoped_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({ socketPath, user: 'root' });
  const original = { ...process.env };
  try {
    await root.query('CREATE DATABASE ' + database);
    process.env.MYSQL_URL = 'mysql://root@localhost/' + database + '?socketPath=' + encodeURIComponent(socketPath!);
    process.env.DISPATCH_WORKER_TOKEN = randomUUID();
    process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = 'artist';
    await initializeDatabase();
    const db = await getMysqlPool();
    t.mock.method(process, 'cwd', () => '/tmp/zm-orders.test/preview5001.test');
    await db.query("INSERT INTO users(id,username,password,is_designer) VALUES ('artist','画师','x',1),('buyer','买家','x',0)");
    await db.query(`INSERT INTO dispatch_orders (id, order_number, user_id, title, source_image_url, material, material_template,
      delivery_hours, status, designer_user_id, created_at) VALUES
      ('other','DPother','buyer','加急','src','通用',JSON_OBJECT('imageOnly', TRUE),3,'pending_assignment',NULL,NOW() - INTERVAL 5 MINUTE),
      ('target',?,'buyer','指定','src','通用',JSON_OBJECT('imageOnly', TRUE),24,'pending_assignment',NULL,NOW()),
      ('stale','DPstale','buyer','失联','src','通用',NULL,24,'in_progress','artist',NOW())`, [target.orderNumber]);
    await db.query(`INSERT INTO dispatch_automation_jobs (id, order_id, status, version, attempt, lease_round, lease_expires_at, revision_note, updated_at)
      VALUES ('stale-job','stale','processing',3,3,3,UTC_TIMESTAMP() - INTERVAL 1 MINUTE,'',UTC_TIMESTAMP())`);
    await db.query('UPDATE dispatch_automation_settings SET enabled=1,worker_poll_at=NULL');
    const claim = async (orderNumber = target.orderNumber, approvedOnly?: true, jobId?: string) => {
      const response = await request({ ...target, orderNumber, approvedOnly, jobId });
      assert.equal(response.status, 200);
      return (await response.json()).job;
    };
    assert.equal(await claim(), null); // Buyer edit window.
    await db.query("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 4 MINUTE WHERE id='target'");
    await t.test('standby and paused workers neither claim nor expire jobs nor refresh the ordinary poll', async () => {
      const legacy = { action: 'claim', slots: 1, twoStage: true, singleReview: true };
      const windows = { ...legacy, station: 'windows' };
      for (const [owner, blocked] of [['legacy', [windows]], ['paused', [legacy, windows, target]], ['windows', [legacy, target]]] as const) {
        await db.query('UPDATE dispatch_automation_settings SET station_owner=?', [owner]);
        for (const body of blocked) {
          const response = await request(body);
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { job: null });
        }
        const [[snapshot]] = await db.query<mysql.RowDataPacket[]>(`SELECT worker_poll_at,trial_poll_at,
          (SELECT COUNT(*) FROM dispatch_automation_jobs) AS jobs,
          (SELECT status FROM dispatch_automation_jobs WHERE id='stale-job') AS stale FROM dispatch_automation_settings WHERE id=1`);
        assert.deepEqual(snapshot, { worker_poll_at: null, trial_poll_at: null, jobs: 1, stale: 'processing' });
      }
      await db.query("UPDATE dispatch_automation_settings SET station_owner='legacy'");
    });
    await db.query('UPDATE dispatch_automation_settings SET enabled=0');
    assert.equal(await claim(), null);
    await db.query('UPDATE dispatch_automation_settings SET enabled=1');
    for (const number of ['DPmissing', 'DPOTHER', target.orderNumber.slice(0, -1)]) assert.equal(await claim(number), null);
    assert.equal(await claim(target.orderNumber, true), null);
    assert.equal(await claim(target.orderNumber, undefined, randomUUID()), null); // Never assign a fresh order for a pinned job.
    const leases = (await Promise.all([claim(), claim(), claim()])).filter(Boolean);
    assert.equal(leases.length, 1);
    const [job] = leases;
    assert.equal(job.order.orderNumber, target.orderNumber);
    assert.equal(job.flatStage, 'preview');
    assert.equal(job.order.imageOnly, true);
    assert.equal(await claim('DPother'), null); // One production slot.
    await db.query("UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE order_id='target'");
    assert.equal(await claim(), null); // Do not reclaim expired processing jobs.
    for (const status of ['review', 'failed', 'approved']) {
      await db.query("UPDATE dispatch_automation_jobs SET status=? WHERE order_id='target'", [status]);
      assert.equal(await claim(), null);
    }
    await db.query(`UPDATE dispatch_automation_jobs SET status='queued',reply_until=UTC_TIMESTAMP() + INTERVAL 5 MINUTE WHERE order_id='target'`);
    assert.equal(await claim(), null);
    await db.query("UPDATE dispatch_automation_jobs SET reply_until=NULL,production_mode='manual' WHERE order_id='target'");
    assert.equal(await claim(), null);
    assert.equal(await claim(target.orderNumber, undefined, job.jobId), null);
    await db.query("UPDATE dispatch_automation_jobs SET production_mode='automation',revision_note='保留实底' WHERE order_id='target'");
    assert.equal(await claim(target.orderNumber, true), null);
    assert.equal(await claim('DPother', undefined, job.jobId), null);
    assert.equal(await claim(target.orderNumber, undefined, randomUUID()), null);
    if (job.jobId.toUpperCase() !== job.jobId) assert.equal(await claim(target.orderNumber, undefined, job.jobId.toUpperCase()), null);
    await db.query("INSERT INTO users(id,username,password,is_admin) VALUES ('reviewer','审核','x',1)");
    await t.test('scoped file signing failure releases only the unreturned lease and requires explicit retry', async () => {
      // Invalid ownership stops the signing step locally, regardless of OSS configuration.
      const badKey = `dispatch-review/${randomUUID()}/annotation-${randomUUID()}.png`;
      await db.query("UPDATE dispatch_automation_jobs SET revision_attachments=? WHERE id=?",
        [JSON.stringify([{name:'test.png', size:1, key:badKey}]),job.jobId]);
      const response = await request({...target,jobId:job.jobId});
      assert.equal(response.status,503);
      const failure = '订单素材链接准备失败，任务未发给制作端';
      assert.deepEqual(await response.json(), {message:failure});
      const [rows] = await db.query<mysql.RowDataPacket[]>(
        'SELECT status,lease,lease_expires_at,version,attempt,error FROM dispatch_automation_jobs WHERE id=?',[job.jobId]);
      assert.deepEqual(rows,[{status:'failed',lease:null,lease_expires_at:null,version:job.version+2,attempt:job.attempt+1,error:failure}]);
      assert.equal(await claim(target.orderNumber,undefined,job.jobId),null);
      await db.query('UPDATE dispatch_automation_jobs SET revision_attachments=NULL WHERE id=?',[job.jobId]);
      await jobs.decide(job.jobId,rows[0].version,'retry',undefined,undefined,'reviewer');
    });
    const revision = await claim(target.orderNumber, undefined, job.jobId);
    assert.equal(revision.jobId, job.jobId);
    assert.equal(revision.flatStage, 'preview');
    assert.equal(revision.revisionNote, '保留实底');
    assert.notEqual(revision.lease, job.lease);
    const question = { action:'fail', jobId:job.jobId, lease:revision.lease, reason:'小字保留吗？',
      issue:{nextStep:'请确认小字',images:[]} };
    assert.equal((await request({...question,briefVersion:revision.version-1})).status,409);
    assert.equal((await jobs.workerBrief(job.jobId,revision.lease)).version,revision.version);
    assert.equal((await request({...question,briefVersion:-1})).status,400);
    await t.test('a same-finish answer updates the brief and supersedes a question without invalidating a matching upload',async()=>{
      const digest=(note:string)=>createHash('sha256').update(note).digest('hex');
      const before=digest(revision.revisionNote);
      const brief={action:'brief',jobId:job.jobId,lease:revision.lease,version:revision.version};
      const unchanged={version:revision.version,flatStage:'preview'};
      assert.deepEqual(await (await request({...brief,briefNoteHash:before})).json(),unchanged);
      const note='买家已确认工艺：实底，谢谢！';
      await db.query('UPDATE dispatch_automation_jobs SET revision_note=? WHERE id=?',[note,job.jobId]);
      assert.deepEqual(await (await request({...brief,briefNoteHash:before})).json(),{...unchanged,note});
      assert.deepEqual(await (await request({...brief,briefNoteHash:digest(note)})).json(),unchanged);
      assert.deepEqual(await (await request(brief)).json(),unchanged);
      assert.equal((await request({...question,briefVersion:revision.version,briefNoteHash:'invalid'})).status,400);
      assert.equal((await request({...question,briefVersion:revision.version,briefNoteHash:before})).status,409);
      assert.equal((await jobs.workerBrief(job.jobId,revision.lease)).note,note);
    });
    await db.query("UPDATE dispatch_orders SET material_template=NULL WHERE id='target'");
    const watch = (expectedFlatVersion:number) => request({ ...target, jobId:job.jobId, approvedOnly:true, expectedFlatVersion });
    async function submitFlat(lease: string, version: number) {
      const effect = `dispatch-review/${job.jobId}/effect-${randomUUID()}.png`;
      const comparison = `dispatch-review/${job.jobId}/comparison-${randomUUID()}.png`;
      const flat = await jobs.submitFlat(job.jobId, lease, version, effect, comparison);
      const pending = await watch(flat.version);
      assert.equal(pending.status, 200);
      assert.deepEqual(await pending.json(), {job:null});
      assert.equal(await claim(target.orderNumber, true), null);
      return {effect, comparison, version:flat.version};
    }
    const returned = await submitFlat(revision.lease, revision.version);
    await jobs.decide(job.jobId, returned.version, 'revise', '修改画面', undefined, 'reviewer');
    assert.equal((await watch(returned.version)).status,409);
    // Subsequent claims reference mock file keys: verify the lease without signing real OSS URLs.
    const redraw = (await jobs.claimOrder(target.orderNumber, undefined, job.jobId))!;
    assert.equal(redraw.attempt, revision.attempt + 1);
    const first = await submitFlat(redraw.lease, redraw.version);
    assert.equal((await watch(returned.version)).status,409);
    const approved = await jobs.decide(job.jobId, first.version, 'plate', undefined, undefined, 'reviewer');
    assert.equal((await watch(returned.version)).status,409); // Never lease another round's approved PSD.
    await jobs.decide(job.jobId, approved.version, 'supplement', '修改画面', undefined, 'reviewer');
    assert.equal((await watch(first.version)).status,409);
    assert.equal(await claim(target.orderNumber, true), null); // New brief invalidated the flat approval.
    assert.equal(await claim(target.orderNumber, true, job.jobId), null);
    const changed = (await jobs.claimOrder(target.orderNumber))!;
    const latest = await submitFlat(changed.lease, changed.version);
    await jobs.decide(job.jobId, latest.version, 'plate', undefined, undefined, 'reviewer');
    assert.equal(await jobs.claimOrder(target.orderNumber, true, randomUUID()), null);
    // A new watcher may first find a job queued for PSD, before it knows to ask for approvedOnly.
    await db.query("UPDATE dispatch_automation_jobs SET checks_json=JSON_REMOVE(checks_json, '$.flatReviewer') WHERE order_id='target'");
    assert.equal(await jobs.claimOrder(target.orderNumber, undefined, job.jobId), null);
    await db.query(`UPDATE dispatch_automation_jobs SET checks_json=JSON_SET(checks_json,
      '$.flatReviewer', 'reviewer', '$.flatEffect', ?) WHERE order_id='target'`, [first.effect]);
    assert.equal(await jobs.claimOrder(target.orderNumber, undefined, job.jobId), null);
    await db.query("UPDATE dispatch_automation_jobs SET checks_json=JSON_SET(checks_json, '$.flatEffect', ?) WHERE order_id='target'", [latest.effect]);
    const plate = (await jobs.claimOrder(target.orderNumber, true, job.jobId, latest.version))!;
    assert.equal(plate.flatVersion, latest.version);
    assert.equal(plate.jobId, job.jobId);
    assert.equal(plate.flatStage, 'approved');
    assert.equal(plate.flatReferenceKey, latest.effect);
    assert.equal(plate.flatComparisonKey, latest.comparison);
    assert.notEqual(plate.flatReferenceKey, first.effect);
    const currentNote = (await jobs.workerBrief(job.jobId,plate.lease)).note;
    assert.equal((await request({action:'fail',jobId:job.jobId,lease:plate.lease,reason:'制版中断',
      briefVersion:plate.version,briefNoteHash:createHash('sha256').update(currentNote).digest('hex')})).status,200);
    await jobs.decide(job.jobId, plate.version + 1, 'retry', undefined, undefined, 'reviewer');
    assert.equal((await jobs.claimOrder(target.orderNumber, true, job.jobId))?.flatReferenceKey, latest.effect);
    const [rows] = await db.query(`SELECT (SELECT worker_poll_at FROM dispatch_automation_settings WHERE id=1) AS heartbeat,
      (SELECT status FROM dispatch_orders WHERE id='other') AS otherOrder,
      (SELECT status FROM dispatch_automation_jobs WHERE order_id='stale') AS staleJob,
      (SELECT COUNT(*) FROM dispatch_automation_jobs) AS jobCount`);
    assert.deepEqual(rows, [{heartbeat:null, otherOrder:'pending_assignment', staleJob:'processing', jobCount:2}]);
    await t.test('only successful handoffs count as after-sale starts, even across repeated failures', async () => {
      await db.query('UPDATE dispatch_automation_settings SET enabled=0');
      await db.query("UPDATE dispatch_orders SET status='completed',material_template=JSON_OBJECT('imageOnly',TRUE) WHERE id='target'");
      await db.query(`UPDATE dispatch_automation_jobs SET status='queued',lease=NULL,lease_expires_at=NULL,
        checks_json=NULL,effect_key=NULL,comparison_key=NULL,production_artist_id='ARTIST' WHERE id=?`,[job.jobId]);
      const poll = async () => request({action:'claim',twoStage:true});
      // The queue query can match an account differing only in case under MySQL's collation.
      assert.equal(await claim(),null);
      assert.deepEqual(await (await poll()).json(),{job:null});
      await db.query("UPDATE dispatch_automation_jobs SET production_artist_id='artist' WHERE id=?",[job.jobId]);
      const starts = async () => (await db.query<mysql.RowDataPacket[]>(
        'SELECT job_version FROM dispatch_after_sale_starts WHERE job_id=? ORDER BY job_version',[job.jobId]))[0];
      const delivered = await claim();
      assert.deepEqual(await starts(),[{job_version:delivered.version}]);
      const failure = '订单素材链接准备失败，任务未发给制作端';
      // A worker's own failure message must never retract a real handoff.
      assert.equal((await request({action:'fail',jobId:job.jobId,lease:delivered.lease,reason:failure})).status,200);
      assert.deepEqual(await starts(),[{job_version:delivered.version}]);
      await jobs.decide(job.jobId,delivered.version+1,'retry',undefined,undefined,'reviewer');
      const key = `dispatch-review/${randomUUID()}/annotation-${randomUUID()}.png`;
      await db.query('UPDATE dispatch_automation_jobs SET revision_attachments=? WHERE id=?',
        [JSON.stringify([{name:'test.png',size:1,key}]),job.jobId]);
      const result = await poll();
      assert.equal(result.status,503);
      assert.deepEqual(await result.json(),{message:failure});
      assert.deepEqual(await starts(),[{job_version:delivered.version}]);
      assert.deepEqual(await (await poll()).json(),{job:null});
      const [[failed]] = await db.query<mysql.RowDataPacket[]>('SELECT version FROM dispatch_automation_jobs WHERE id=?',[job.jobId]);
      await jobs.decide(job.jobId,failed.version,'retry',undefined,undefined,'reviewer');
      const preparing = (await jobs.claimOrder(target.orderNumber))!;
      // A handoff invalidates the old lease and a new artist starts while the first request is still signing.
      await db.query(`UPDATE dispatch_automation_jobs SET status='queued',version=version+1,lease=NULL,
        lease_expires_at=NULL,revision_attachments=NULL WHERE id=?`,[job.jobId]);
      const newer = await claim();
      await assert.rejects(jobs.failUnsentClaim(preparing,failure),/任务状态或版本已更新/);
      assert.equal((await jobs.workerBrief(job.jobId,newer.lease)).version,newer.version);
      assert.deepEqual(await starts(),[{job_version:delivered.version},{job_version:newer.version}]);
      assert.equal((await request({action:'fail',jobId:job.jobId,lease:newer.lease,reason:'结束测试租约'})).status,200);
    });
    await t.test('a single-review worker receives the order protocol with every refresh of its brief', async () => {
      const orderNumber='DP'+randomUUID();
      process.env.DISPATCH_SINGLE_REVIEW='1';
      await db.query(`INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at)
        VALUES ('single',?,'buyer','合并送审','src','通用',24,'pending_assignment',NOW() - INTERVAL 5 MINUTE)`,[orderNumber]);
      await db.query('UPDATE dispatch_automation_settings SET enabled=1');
      const {job}=await (await request({...target,orderNumber,singleReview:true})).json();
      assert.equal(job.singleReview,true);
      assert.equal(job.flatStage,'preview');
      const identity={jobId:job.jobId,lease:job.lease};
      const brief={action:'brief',...identity,version:job.version};
      assert.deepEqual(await (await request(brief)).json(),{version:job.version,flatStage:'preview',singleReview:true});
      assert.deepEqual(await (await request({...brief,version:job.version-1})).json(),{
        version:job.version,flatStage:'preview',singleReview:true,note:'',attachments:[]});
      assert.equal((await request({action:'submit',...identity,briefNoteHash:'bad',effectKey:'x',psdKey:'x'})).status,400);
      await jobs.fail(job.jobId,job.lease,'结束测试租约');
      delete process.env.DISPATCH_SINGLE_REVIEW;
    });
    await t.test('a successful flat review releases the slot for the next explicitly scoped order', async () => {
      const number = 'DP' + randomUUID();
      await db.query(`INSERT INTO dispatch_orders (id, order_number, user_id, title, source_image_url, material, material_template,
        delivery_hours, status, created_at) VALUES
        ('serial',?,'buyer','顺序交接','src','通用',JSON_OBJECT('imageOnly',TRUE),24,'pending_assignment',NOW() - INTERVAL 5 MINUTE)`, [number]);
      await db.query('UPDATE dispatch_automation_settings SET enabled=1');
      const firstOrder = await claim(number);
      assert.equal(firstOrder.order.orderNumber, number);
      assert.equal(await claim('DPother'), null);

      // Use the real submit transaction with fixture object keys; no OSS request.
      const effect = `dispatch-review/${firstOrder.jobId}/effect-${randomUUID()}.png`;
      const comparison = `dispatch-review/${firstOrder.jobId}/comparison-${randomUUID()}.png`;
      const submit = () => jobs.submitFlat(firstOrder.jobId,firstOrder.lease,firstOrder.version,effect,comparison);
      const review = {status:'review',version:firstOrder.version+1};
      assert.deepEqual(await submit(),review);
      assert.equal(await claim('DPother',undefined,firstOrder.jobId),null);
      const secondOrder = await claim('DPother');
      assert.deepEqual([secondOrder.order.orderNumber,secondOrder.attempt],['DPother',1]);
      assert.notEqual(secondOrder.lease,firstOrder.lease);
      assert.notEqual(secondOrder.jobId,firstOrder.jobId);
      assert.equal(await claim(number,undefined,firstOrder.jobId),null);
      assert.equal((await request({action:'renew',jobId:firstOrder.jobId,lease:firstOrder.lease})).status,409);
      assert.equal((await request({action:'renew',jobId:secondOrder.jobId,lease:firstOrder.lease})).status,409);
      assert.deepEqual(await submit(),review); // Exact retry is idempotent even after the next claim.
      assert.equal((await request({action:'renew',jobId:secondOrder.jobId,lease:secondOrder.lease})).status,200);
      const [states] = await db.query<mysql.RowDataPacket[]>(`SELECT order_id,status,version,attempt,effect_key
        FROM dispatch_automation_jobs WHERE order_id IN ('serial','other') ORDER BY order_id`);
      assert.deepEqual(states,[
        {order_id:'other',status:'processing',version:secondOrder.version,attempt:1,effect_key:null},
        {order_id:'serial',status:'review',version:review.version,attempt:1,effect_key:effect},
      ]);
    });
  } finally {
    await (await getMysqlPool()).end();
    process.env = original;
    await root.query('DROP DATABASE IF EXISTS ' + database);
    await root.end();
  }
});
