import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/dispatch/automation/worker/route';
import { readResidentRecovery } from '@/lib/dispatchResidentRecovery';
import { getDb, getMysqlPool } from './client';
import { dispatchAutomation as jobs } from './dispatchAutomation';
import { dispatchOrderManager as orders, normalizeDispatchOrderInput } from './dispatchOrderManager';
import { initializeDatabase } from './init-db';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
const digest = (value:string) => createHash('sha256').update(value).digest('hex');
const files = (id:string) => ({
  effectKey:`dispatch-review/${id}/effect-${randomUUID()}.png`,
  psdKey:`dispatch-review/${id}/psd-${randomUUID()}.psd`,
  comparisonKey:`dispatch-review/${id}/comparison-${randomUUID()}.jpg`,
  checks:{flatSha256:digest(randomUUID()), visualPassed:true, photoshopReopened:true, hollow:false},
});

const authorization = (jobId:string, orderId:string, orderNumber:string, adminId:string) => ({
  jobId,orderId,orderNumber,adminId,providerRequestId:randomUUID(),failedRequestSha256:digest(randomUUID()),
  paidUsd:0.125,failedVersion:2,mode:'paid_no_image',until:Date.now()+3_600_000,
});

test('resident recovery requires an exact, short-lived, positive paid-no-image attestation', () => {
  const proof = authorization(randomUUID(),randomUUID(),'DP'+randomUUID(),randomUUID());
  const now = proof.until-86_400_000;
  const valid = readResidentRecovery(JSON.stringify(proof),now);
  assert.ok(valid);
  assert.deepEqual(readResidentRecovery(JSON.stringify(Object.fromEntries(Object.entries(proof).reverse())),now),valid);
  assert.equal(readResidentRecovery(JSON.stringify(proof),now-1),null);
  assert.equal(readResidentRecovery(JSON.stringify(proof),proof.until),null);
  for (const raw of ['', '[]', 'invalid', 'null', '/tmp/file.json']) assert.equal(readResidentRecovery(raw),null);
  for (const invalid of [{jobId:'bad'}, {orderId:'bad'}, {orderNumber:proof.orderId}, {adminId:'admin'},
    {providerRequestId:undefined},{providerRequestId:'bad'}, {failedRequestSha256:'bad'}, {paidUsd:0}, {paidUsd:-1},
    {paidUsd:'1'}, {failedVersion:3}, {mode:'refund'}, {until:proof.until-0.5}, {extra:true}]) {
    assert.equal(readResidentRecovery(JSON.stringify({...proof,...invalid}),now),null);
  }
});

test('resident Windows queue leases one PSD and then one image without touching earlier work', {skip:!socketPath}, async t => {
  const database = 'dispatch_resident_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({socketPath, user:'root'});
  const original = {...process.env};
  const buyer = randomUUID();
  const token = randomUUID() + randomUUID();
  let pool:mysql.Pool | undefined;
  let created = false;
  try {
    await root.query('CREATE DATABASE ' + database);
    created = true;
    process.env.MYSQL_URL = `mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`;
    const db = pool = await getMysqlPool();
    db.on('connection', connection => connection.query("SET time_zone = '+08:00'"));
    await getDb();
    await initializeDatabase();
    const [[connected]] = await db.query<mysql.RowDataPacket[]>('SELECT DATABASE() AS db, @@session.time_zone AS zone');
    assert.deepEqual(connected, {db:database,zone:'+08:00'});
    // The pool is pinned to the disposable schema. Only the config guard sees this nonexistent socket.
    const socket = encodeURIComponent(`/tmp/nonexistent-${randomUUID()}/ZaomengDev5001/WindowsResident/db.sock`);
    Object.assign(process.env, {
      MYSQL_URL:`mysql://win_resident@localhost/zaomeng_win_resident_01?socketPath=${socket}`,
      DISPATCH_AUTOMATION_DESIGNER_IDS:'artist', DISPATCH_WORKER_TOKEN:token, DISPATCH_SINGLE_REVIEW:'1',
      DISPATCH_RESIDENT_TEST:'1', DISPATCH_RESIDENT_BUYER:buyer,
      DISPATCH_RESIDENT_FROM:new Date(Date.now()-10*60_000).toISOString(),
    });
    delete process.env.DISPATCH_TRIAL_BUYER_ID;
    delete process.env.DISPATCH_RESIDENT_RECOVERY;
    await db.query(`INSERT INTO users(id,username,password,is_designer,ordinary_cents) VALUES
      ('artist','画师','fixture',1,0), (?, '买家','fixture',0,5400)`, [buyer]);
    await db.query("UPDATE dispatch_automation_settings SET enabled=1, station_owner='windows', capacity=1");
    const post = async (body:object, status=200) => {
      const response = await POST(new NextRequest('http://127.0.0.1:5016/api/dispatch/automation/worker', {
        method:'POST', headers:{authorization:`Bearer ${token}`,'content-type':'application/json'}, body:JSON.stringify(body),
      }));
      const result = await response.json();
      assert.equal(response.status, status, result.message);
      return result;
    };
    const heartbeat = async () => {
      const state = {platform:'windows',state:'ready',active:0,capacity:1};
      assert.deepEqual(await post({action:'station',...state}), {success:true,residentTest:true});
      const [[saved]] = await db.query<mysql.RowDataPacket[]>('SELECT station_json, station_at FROM dispatch_automation_settings');
      assert.deepEqual(saved.station_json, state);
      assert.ok(saved.station_at instanceof Date);
    };
    const request = {action:'claim',station:'windows',slots:1,twoStage:true,singleReview:true,layerRevision:true};
    const claim = async () => (await post(request)).job;
    const concurrentPickup = async (orderId:string, attempt=1) => {
      const leases = (await Promise.all([claim(),claim(),claim()])).filter(Boolean);
      assert.equal(leases.length, 1);
      const [job] = leases;
      assert.equal(job.order.id, orderId);
      assert.equal(job.attempt, attempt);
      return job;
    };
    const place = async (imageOnly:boolean) => {
      const requestId = randomUUID();
      const input = normalizeDispatchOrderInput({title:imageOnly ? '验收仅图' : '验收分层', material:'通用',
        materialTemplate:imageOnly ? {imageOnly:true} : {none:true}, allowMarketListing:false, deliveryHours:24,
        sourceImageUrl:`https://example.invalid/${requestId}.png`},buyer);
      const publish = () => orders.create(buyer,input,440,requestId);
      const [first,retry] = await Promise.all([publish(),publish()]);
      assert.ok(first);
      assert.equal(first.id, retry?.id);
      assert.equal(first.orderNumber, 'DP'+requestId);
      await db.query('UPDATE dispatch_orders SET created_at=NOW()-INTERVAL 4 MINUTE WHERE id=?',[first.id]);
      return first;
    };
    const addFixture = async (id:string, owner:string, minutes:number, image=false) => {
      await db.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,
        delivery_hours,allow_market_listing,status,created_at) VALUES (?,?,?,?,'src','通用',?,24,0,'pending_assignment',NOW()-INTERVAL ? MINUTE)`,
      [id,'DP'+id,owner,id,JSON.stringify(image ? {imageOnly:true} : {none:true}),minutes]);
      await db.query(`INSERT INTO diamond_entries(user_id,reference_id,kind,ordinary_delta,vip_delta,list_cents)
        VALUES (?,?,'dispatch',-540,0,540)`,[owner,'DP'+id]);
    };

    await heartbeat();
    await post({...request,station:undefined},403);
    await post({...request,slots:2},403);
    await post({action:'claimOrder',orderNumber:'DPold',singleReview:true},403);
    for (const failsAgain of [false,true]) await t.test(failsAgain ? 'a second model failure stops permanently' :
      'only an explicit reconciled retry can resume the same first job once', async ctx => {
      const admin = randomUUID(), otherAdmin = randomUUID();
      await db.query(`INSERT INTO users(id,username,password,is_admin) VALUES (?, '管理员甲','fixture',1),(?, '管理员乙','fixture',1)`,[admin,otherAdmin]);
      // This subtest runs before any legacy fixtures or the ordinary two-order scenario.
      ctx.after(async () => {
        delete process.env.DISPATCH_RESIDENT_RECOVERY;
        for (const table of ['dispatch_automation_drafts','dispatch_artwork_failures','dispatch_automation_jobs','dispatch_orders','diamond_entries'])
          await db.query(`DELETE FROM ${table}`);
        await db.query('UPDATE users SET ordinary_cents=5400 WHERE id=?',[buyer]);
        await db.query('DELETE FROM users WHERE id IN (?,?)',[admin,otherAdmin]);
      });
      const first = await place(false);
      const initial = await concurrentPickup(first.id);
      const {jobId,lease} = initial;
      const state = async () => (await db.query<mysql.RowDataPacket[]>(`SELECT status,version,attempt,lease_round,revision_round,
        (SELECT COUNT(*) FROM dispatch_artwork_failures) AS failures FROM dispatch_automation_jobs WHERE id=?`,[jobId]))[0][0];
      const reason = '未获得可验证的生图回执，请核对上游账单';
      await jobs.renew(jobId,lease,'model');
      await jobs.fail(jobId,lease,reason);
      const retry = (actor=admin) => jobs.decide(jobId,2,'retry',undefined,undefined,actor);
      const proof = authorization(jobId,first.id,first.orderNumber,admin);
      const authorize = (change:object={}) => { process.env.DISPATCH_RESIDENT_RECOVERY = JSON.stringify({...proof,...change}); };
      await assert.rejects(retry(),{status:409});
      await assert.rejects(jobs.decide(jobId,2,'revise','重做',undefined,admin),{status:409});
      for (const mismatch of [{jobId:randomUUID()},{orderId:randomUUID()},{orderNumber:'DP'+randomUUID()},
        {adminId:otherAdmin},{until:Date.now()-1},{failedVersion:1}]) {
        authorize(mismatch);
        await assert.rejects(retry(),{status:409});
      }
      authorize();
      await assert.rejects(retry(buyer),{status:403});
      await assert.rejects(retry(otherAdmin),{status:409});
      await assert.rejects(jobs.decide(jobId,2,'retry','重画',undefined,admin),{status:409});
      await assert.rejects(jobs.decide(jobId,2,'retry',undefined,undefined,admin,[{name:'图',key:'x',size:1}]),{status:409});
      for (const change of ["worker_stage='upload'", "error='其他失败'", 'attempt=2', 'lease_round=2', "effect_key='old'"]) {
        await db.query(`UPDATE dispatch_automation_jobs SET ${change} WHERE id=?`,[jobId]);
        await assert.rejects(retry(),{status:409});
        await db.query("UPDATE dispatch_automation_jobs SET worker_stage='model',error=?,attempt=1,lease_round=1,effect_key=NULL WHERE id=?",[reason,jobId]);
      }
      assert.equal(await claim(),null);
      assert.deepEqual(await state(),{status:'failed',version:2,attempt:1,lease_round:1,revision_round:0,failures:0});
      const results = await Promise.allSettled([retry(),retry()]);
      assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
      assert.deepEqual(await state(),{status:'queued',version:3,attempt:1,lease_round:1,revision_round:0,failures:1});
      const [[audit]] = await db.query<mysql.RowDataPacket[]>('SELECT * FROM dispatch_artwork_failures');
      assert.equal(audit.reason,reason+`\n[resident:paid_no_image admin=${admin} sha256=${digest(JSON.stringify(proof))}]`);
      assert.deepEqual([audit.job_id,audit.review_version,audit.revision_round,audit.action,audit.issue_json],[jobId,2,0,'retry',null]);
      delete process.env.DISPATCH_RESIDENT_RECOVERY;
      assert.equal(await claim(),null);
      for (const mismatch of [{paidUsd:0.1},{providerRequestId:randomUUID()},{failedRequestSha256:digest('other')},{until:Date.now()-1}]) {
        authorize(mismatch);
        assert.equal(await claim(),null);
      }
      authorize();
      await post({action:'claimOrder',orderNumber:first.orderNumber,singleReview:true},403);
      await db.query('UPDATE diamond_entries SET ordinary_delta=-439');
      assert.equal(await claim(),null);
      await db.query('UPDATE diamond_entries SET ordinary_delta=-540');
      assert.equal(await claim(),null);
      await db.query('UPDATE diamond_entries SET ordinary_delta=-439, list_cents=439');
      assert.equal(await claim(),null);
      // Exercise the pre-reduction receipt on one path and the new price on the other.
      const receipt = failsAgain ? 540 : 440;
      await db.query('UPDATE diamond_entries SET ordinary_delta=?, list_cents=?',[-receipt,receipt]);
      await db.query("UPDATE dispatch_artwork_failures SET action='revise'");
      assert.equal(await claim(),null);
      await db.query("UPDATE dispatch_artwork_failures SET action='retry'");
      const resumed = await concurrentPickup(first.id,2);
      assert.equal(resumed.jobId,jobId);
      assert.notEqual(resumed.lease,lease);
      assert.equal(resumed.version,4);
      for (const secret of [admin,proof.providerRequestId,proof.failedRequestSha256,digest(JSON.stringify(proof))])
        assert.ok(!JSON.stringify(resumed).includes(secret));
      assert.deepEqual(await state(),{status:'processing',version:4,attempt:2,lease_round:1,revision_round:0,failures:1});
      await assert.rejects(jobs.renew(jobId,lease),{status:409});
      await assert.rejects(jobs.fail(jobId,lease,reason),{status:409});
      if (failsAgain) {
        await jobs.renew(jobId,resumed.lease,'model');
        await jobs.fail(jobId,resumed.lease,reason);
        await assert.rejects(jobs.decide(jobId,5,'retry',undefined,undefined,admin),{status:409});
        assert.equal(await claim(),null);
        assert.deepEqual(await state(),{status:'failed',version:5,attempt:2,lease_round:1,revision_round:0,failures:1});
        return;
      }
      const pair = files(jobId);
      await assert.rejects(jobs.submit(jobId,lease,pair,1,digest('')),{status:409});
      await db.query('UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP()-INTERVAL 1 MINUTE');
      assert.equal(await claim(),null);
      await db.query('UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP()+INTERVAL 10 MINUTE');
      const submit = () => jobs.submit(jobId,resumed.lease,pair,resumed.version,digest(resumed.revisionNote));
      assert.deepEqual(await Promise.all([submit(),submit()]),[{status:'review'},{status:'review'}]);
      assert.deepEqual(await state(),{status:'review',version:5,attempt:2,lease_round:1,revision_round:0,failures:1});
      const next = await place(true);
      delete process.env.DISPATCH_RESIDENT_RECOVERY;
      assert.equal(await claim(),null);
      authorize();
      await db.query('UPDATE dispatch_artwork_failures SET reason=?',[reason]);
      assert.equal(await claim(),null);
      await db.query('UPDATE dispatch_artwork_failures SET reason=?',[audit.reason]);
      const image = await concurrentPickup(next.id);
      assert.equal(image.order.imageOnly,true);
      assert.equal(await claim(),null);
      const [[counts]] = await db.query<mysql.RowDataPacket[]>(`SELECT COUNT(*) AS charges,
        (SELECT ordinary_cents FROM users WHERE id=?) AS balance, (SELECT COUNT(*) FROM dispatch_automation_approvals) AS approvals,
        (SELECT COUNT(*) FROM dispatch_delivery_versions) AS deliveries FROM diamond_entries`,[buyer]);
      assert.deepEqual(counts,{charges:2,balance:4520,approvals:0,deliveries:0});
    });
    await addFixture('old',buyer,20);
    await addFixture('other',randomUUID(),6);
    const historical = async () => (await db.query("SELECT * FROM dispatch_orders WHERE id IN ('old','other') ORDER BY id"))[0];
    const before = await historical();
    await t.test('polling and reading never expire a historical lease', async ctx => {
      await db.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,lease_round,lease_expires_at,revision_note,updated_at)
        VALUES ('earlier','old','processing',3,3,3,UTC_TIMESTAMP()-INTERVAL 2 HOUR,'',UTC_TIMESTAMP()-INTERVAL 3 HOUR)`);
      ctx.after(async () => { await db.query("DELETE FROM dispatch_automation_jobs WHERE id='earlier'"); });
      const snapshot = async () => (await db.query("SELECT * FROM dispatch_automation_jobs WHERE id='earlier'"))[0];
      const previous = await snapshot();
      assert.equal(await claim(), null);
      await jobs.get('earlier');
      assert.deepEqual(await snapshot(), previous);
    });
    await t.test('a historical review cannot unlock the image-only slot', async ctx => {
      await addFixture('preview',buyer,4,true);
      ctx.after(async () => {
        await db.query("DELETE FROM dispatch_automation_jobs WHERE order_id IN ('old','preview')");
        await db.query("DELETE FROM dispatch_orders WHERE id='preview'");
        await db.query("DELETE FROM diamond_entries WHERE reference_id='DPpreview'");
      });
      await db.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,single_review,version,attempt,effect_key,psd_key,
        comparison_key,revision_note,updated_at) VALUES ('earlier','old','review',1,2,1,'effect','psd','comparison','',UTC_TIMESTAMP())`);
      assert.equal(await claim(), null);
    });
    assert.equal(await claim(), null);
    const first = await place(false);
    const second = await place(true);
    await db.query('UPDATE diamond_entries SET ordinary_delta=0 WHERE reference_id=?',[first.orderNumber]);
    assert.equal(await claim(), null);
    await db.query('UPDATE diamond_entries SET ordinary_delta=-440 WHERE reference_id=?',[first.orderNumber]);
    await db.query(`INSERT INTO diamond_entries(user_id,reference_id,kind,ordinary_delta,vip_delta,list_cents)
      VALUES (?,?,'dispatch',-440,0,440)`,[buyer,first.id]);
    assert.equal(await claim(), null);
    await db.query("UPDATE diamond_entries SET kind='dispatch-refund',ordinary_delta=440 WHERE reference_id=?",[first.id]);
    assert.equal(await claim(), null);
    await db.query('DELETE FROM diamond_entries WHERE reference_id=?',[first.id]);

    const psd = await concurrentPickup(first.id);
    assert.equal(psd.singleReview,true);
    assert.equal(psd.order.imageOnly,false);
    assert.equal(await claim(),null);
    const pair = files(psd.jobId);
    await assert.rejects(jobs.submitFlat(psd.jobId,psd.lease,psd.version,pair.effectKey,pair.comparisonKey),{status:409});
    const submit = () => jobs.submit(psd.jobId,psd.lease,pair,psd.version,digest(psd.revisionNote));
    assert.deepEqual(await Promise.all([submit(),submit()]),[{status:'review'},{status:'review'}]);

    await t.test('the next poll requires a matching first draft from this buyer and time window', async () => {
      await db.query('UPDATE dispatch_orders SET created_at=NOW()-INTERVAL 11 MINUTE WHERE id=?',[first.id]);
      assert.equal(await claim(),null);
      await db.query('UPDATE dispatch_orders SET created_at=NOW()-INTERVAL 4 MINUTE, user_id=? WHERE id=?',[randomUUID(),first.id]);
      assert.equal(await claim(),null);
      await db.query('UPDATE dispatch_orders SET user_id=? WHERE id=?',[buyer,first.id]);
      await db.query('UPDATE dispatch_automation_drafts SET psd_key=NULL WHERE job_id=?',[psd.jobId]);
      assert.equal(await claim(),null);
      await db.query('UPDATE dispatch_automation_drafts SET psd_key=? WHERE job_id=?',[pair.psdKey,psd.jobId]);
    });
    await heartbeat();
    const image = await concurrentPickup(second.id);
    assert.equal(image.order.imageOnly,true);
    const png = files(image.jobId);
    const sendImage = () => jobs.submitFlat(image.jobId,image.lease,image.version,png.effectKey,png.comparisonKey);
    assert.equal((await sendImage()).status,'review');
    assert.equal((await sendImage()).status,'review');
    await addFixture('extra',buyer,4,true);
    assert.equal(await claim(),null);
    assert.deepEqual(await historical(),before);
    const [leases] = await db.query<mysql.RowDataPacket[]>(`SELECT order_id,status,attempt,effect_key,psd_key,comparison_key
      FROM dispatch_automation_jobs ORDER BY single_review DESC`);
    assert.deepEqual(leases,[
      {order_id:first.id,status:'review',attempt:1,effect_key:pair.effectKey,psd_key:pair.psdKey,comparison_key:pair.comparisonKey},
      {order_id:second.id,status:'review',attempt:1,effect_key:png.effectKey,psd_key:null,comparison_key:png.comparisonKey},
    ]);
    const [[counts]] = await db.query<mysql.RowDataPacket[]>(`SELECT
      (SELECT COUNT(*) FROM dispatch_automation_drafts) AS drafts,
      (SELECT COUNT(*) FROM dispatch_automation_approvals) AS approvals,
      (SELECT COUNT(*) FROM dispatch_delivery_versions) AS deliveries,
      (SELECT COUNT(*) FROM diamond_entries WHERE user_id=? AND kind='dispatch' AND ordinary_delta=-440 AND vip_delta=0
        AND list_cents=440 AND reference_id IN (?,?)) AS charges,
      (SELECT ordinary_cents FROM users WHERE id=?) AS balance,
      worker_poll_at IS NOT NULL AS polled FROM dispatch_automation_settings`,[buyer,first.orderNumber,second.orderNumber,buyer]);
    assert.deepEqual(counts,{drafts:2,approvals:0,deliveries:0,charges:2,balance:4520,polled:1});
  } finally {
    process.env = original;
    await pool?.end();
    if (created) await root.query('DROP DATABASE ' + database);
    await root.end();
  }
});
