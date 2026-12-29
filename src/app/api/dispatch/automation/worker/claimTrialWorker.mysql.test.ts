import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import OSS from 'ali-oss';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
const workspace = process.cwd();

// DISPATCH_TEST_WORKER_PYTHON must point to an interpreter with the worker dependencies when python3 lacks them.
test('buyer orders travel through one-shot, resident, trial and Windows pilot workers exactly once and stop at review', {skip:!socketPath}, async t => {
  const database = 'dispatch_trial_worker_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({socketPath, user:'root'});
  const original = {...process.env};
  const token = randomUUID();
  let pool:mysql.Pool | undefined;
  try {
    await root.query('CREATE DATABASE ' + database);
    Object.assign(process.env, {
      MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
      DISPATCH_WORKER_TOKEN:token, DISPATCH_AUTOMATION_DESIGNER_IDS:'artist', DISPATCH_SINGLE_REVIEW:'1',
      ALIYUN_OSS_ACCESS_KEY_ID:'fixture', ALIYUN_OSS_ACCESS_KEY_SECRET:'fixture',
      ALIYUN_OSS_REGION:'oss-cn-hangzhou', ALIYUN_OSS_BUCKET:'dispatch-fixture',
    });
    const objects = new Set<string>();
    t.mock.method(OSS.prototype, 'put', async (key:string, bytes:Buffer, options:{headers:Record<string,string>}) => {
      assert.equal(options.headers['x-oss-object-acl'],'private');
      assert.ok(bytes.length > 0 && !objects.has(key));
      objects.add(key);
      return {};
    });
    t.mock.method(OSS.prototype as unknown as {head:(name:string)=>Promise<unknown>}, 'head', async (key:string) => {
      assert.ok(objects.has(key));
      return {};
    });
    pool = await (await import('@/storage/database/client')).getMysqlPool();
    await (await import('@/storage/database/init-db')).initializeDatabase();
    await pool.query(`INSERT INTO users(id,username,password,is_designer,ordinary_cents) VALUES ('artist','画师','fixture',1,0)`);
    // The database client caches its pool. Use separate buyers in one disposable database,
    // and finish the unrestricted queue before adding the trial's older queued job.
    await runQueue(t, pool, token, objects, 'claim');
    await runQueue(t, pool, token, objects, 'claimManaged');
    await runQueue(t, pool, token, objects, 'claimTrial');
    await runQueue(t, pool, token, objects, 'claimPilot');
  } finally {
    await pool?.end();
    process.env = original;
    await root.query('DROP DATABASE IF EXISTS ' + database);
    await root.end();
  }
});

async function runQueue(parent:TestContext, db:mysql.Pool, token:string, objects:Set<string>, mode:'claim'|'claimTrial'|'claimManaged'|'claimPilot') {
  await parent.test(mode, async t => {
    const pilot = mode === 'claimPilot';
    const trial = mode === 'claimTrial';
    const managed = mode === 'claimManaged';
    const claim = pilot ? 'claimDevelopmentPilot' : trial ? 'claimTrial' : 'claim';
    const buyer = randomUUID();
    const initialObjects = objects.size;
    const origin = trial || pilot ? 'http://localhost:5001' : 'http://127.0.0.1:5001';
    for (const name of ['DISPATCH_TRIAL_BUYER_ID','DISPATCH_TRIAL_LIMIT','DISPATCH_TRIAL_FROM','DISPATCH_TRIAL_UNTIL']) {
      delete process.env[name];
    }
    // The pilot scope is assigned at order creation, before the worker starts.
    if (trial || pilot) t.mock.method(process,'cwd',() => '/tmp/zm-orders.test/preview5001.test');
    if (pilot) Object.assign(process.env, {NODE_ENV:'development',DISPATCH_TRIAL_BUYER_ID:buyer});
    else delete process.env.DISPATCH_TRIAL_BUYER_ID;
    const {dispatchOrderManager,normalizeDispatchOrderInput} = await import('@/storage/database/dispatchOrderManager');
    const {POST} = await import('./route');
    await db.query(`INSERT INTO users(id,username,password,is_designer,ordinary_cents) VALUES
      (?,?,'fixture',0,880)`,[buyer,pilot?'独立试单买家':trial?'试单买家':managed?'常驻买家':'普通买家']);
    await db.query(`UPDATE dispatch_automation_settings SET enabled=1,worker_poll_at=NULL,trial_poll_at=NULL,
      station_owner=?,station_at=NULL,station_json=NULL`, [managed ? 'windows' : 'legacy']);
    if (trial) {
      const older = 'older-' + mode;
      await db.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,allow_market_listing,
        delivery_hours,status,designer_user_id,created_at) VALUES
        (?, ?, ?,'旧单','src','通用',0,3,'in_progress','artist',NOW() - INTERVAL 20 MINUTE)`, [older,'DP'+older,buyer]);
      await db.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,lease_round,revision_note,updated_at)
        VALUES (?,?,'queued',3,1,0,'',UTC_TIMESTAMP())`, [older+'-job',older]);
    }
    const place = async (imageOnly:boolean) => {
      const id = randomUUID();
      const input = normalizeDispatchOrderInput({title:imageOnly?'仅图试单':'制版试单',material:'通用',deliveryHours:24,
        allowMarketListing:false,sourceImageUrl:'https://fixture.invalid/artwork.png',materialTemplate:imageOnly?{imageOnly}:undefined},buyer);
      const publish = () => dispatchOrderManager.create(buyer,input,440,id);
      const order = await publish();
      assert.ok(order && order.status === 'pending_assignment');
      assert.equal((await publish())?.id,order.id);
      return order;
    };
    const psd = await place(false);
    const image = await place(true);
    if (pilot) await db.query('UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 6 MINUTE WHERE id IN (?,?)',[psd.id,image.id]);
    if (trial) Object.assign(process.env, {
      DISPATCH_TRIAL_BUYER_ID:buyer, DISPATCH_TRIAL_LIMIT:'2',
      DISPATCH_TRIAL_FROM:new Date(Date.now()-10*60_000).toISOString(),
      DISPATCH_TRIAL_UNTIL:new Date(Date.now()+30*60_000).toISOString(),
    });
    const oldState = async () => ({
      orders:(await db.query('SELECT * FROM dispatch_orders WHERE id NOT IN (?,?) ORDER BY id',[psd.id,image.id]))[0],
      jobs:(await db.query('SELECT * FROM dispatch_automation_jobs WHERE order_id NOT IN (?,?) ORDER BY id',[psd.id,image.id]))[0],
    });
    const before = await oldState();
    const wallet = async () => (await db.query<mysql.RowDataPacket[]>(`SELECT ordinary_cents,vip_cents,
      (SELECT COUNT(*) FROM diamond_entries WHERE user_id=? AND kind='dispatch' AND ordinary_delta=-440) AS charges
      FROM users WHERE id=?`, [buyer,buyer]))[0][0];
    const charged = {ordinary_cents:0,vip_cents:0,charges:2};
    assert.deepEqual(await wallet(),charged);

    const child = spawn(process.env.DISPATCH_TEST_WORKER_PYTHON || 'python3',
      ['-I','-B','-X','utf8','scripts/verification/dispatch-trial-queue.py',mode], {
        cwd:workspace, timeout:30_000, env:{NODE_ENV:'test', PATH:process.env.PATH, DISPATCH_WORKER_TOKEN:token},
      });
    const closed = once(child,'close');
    let logs = '';
    child.stderr.setEncoding('utf8').on('data', text => { logs += text; });
    const claims = [];
    const actions:string[] = [];
    const states:string[] = [];
    try {
      for await (const line of createInterface({input:child.stdout})) {
        const {url,authorization,contentType,body} = JSON.parse(line);
        assert.equal(url,origin+'/api/dispatch/automation/worker');
        const payload = Buffer.from(body,'base64');
        const input = contentType.startsWith('multipart/form-data') ? {action:'upload'} : JSON.parse(payload.toString());
        const action = input.action;
        assert.ok(['archivedDeliveries',claim,'renew','brief','upload','submit','flat','station'].includes(action),action);
        if (action === claim) assert.deepEqual(input,trial || pilot ? {action} : {action,slots:1,twoStage:true,singleReview:true,layerRevision:true,localRepair:true,
          ...(managed && {station:'windows'})});
        if (action === 'station') {
          assert.ok(managed || pilot);
          assert.deepEqual(input,{action,platform:'windows',state:input.state,active:input.state === 'busy' ? 1 : 0,capacity:1,
            ...(pilot && {scope:'development_pilot'})});
          states.push(input.state);
        }
        actions.push(action);
        const reply = await POST(new NextRequest(url, {
          method:'POST',headers:{authorization,'content-type':contentType},body:new Uint8Array(payload),
        }));
        const result = await reply.json();
        assert.equal(reply.status,200,`${action}: ${result.message}`);
        if (action === 'station') {
          assert.deepEqual(result,pilot ? {success:true,pilot:true} : {success:true});
        }
        if (action === claim) {
          assert.equal(result.trial,trial ? true : undefined);
          assert.equal(result.pilot,pilot ? true : undefined);
          const receipt = result.job?.order.orderNumber ?? (result.exhausted ? 'end' : 'idle');
          claims.push(receipt);
          if (claims.length === 1 && !pilot) {
            assert.equal(result.job,null);
            // Only the random test database advances past the buyer edit window.
            await db.query('UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 6 MINUTE WHERE id=?',[psd.id]);
            await db.query('UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 5 MINUTE WHERE id=?',[image.id]);
          }
        }
        if (action === 'submit' || action === 'flat') assert.equal(result.status,'review');
        child.stdin.write(JSON.stringify(result)+'\n');
      }
      assert.equal((await closed)[0],0,logs);
    } finally {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
    assert.deepEqual(claims,pilot ? [psd.orderNumber,image.orderNumber,'idle'] : ['idle',psd.orderNumber,image.orderNumber,trial ? 'end' : 'idle']);
    if (managed || pilot) {
      assert.equal(actions[0],'station');
      assert.equal(states[0],'starting');
      assert.ok(states.indexOf('ready') > 0 && states.indexOf('ready') < states.indexOf('busy'));
      assert.ok(states.filter(state => state === 'busy').length >= 2);
      assert.equal(states.at(-1),'stopped');
    }
    assert.deepEqual(actions.filter(action => ['brief','submit','flat'].includes(action)),['brief','submit','brief','flat']);
    assert.equal(objects.size-initialObjects,5);
    assert.deepEqual(await wallet(),charged);
    assert.deepEqual(await oldState(),before);
    const [rows] = await db.query<mysql.RowDataPacket[]>(`SELECT o.id,o.status,o.source_file_key,o.delivered_at,j.status AS job_state,
      j.attempt,j.single_review,d.source,d.psd_key IS NOT NULL AS has_psd FROM dispatch_orders o
      JOIN dispatch_automation_jobs j ON j.order_id=o.id JOIN dispatch_automation_drafts d ON d.job_id=j.id
      WHERE o.id IN (?,?) ORDER BY j.single_review DESC`,[psd.id,image.id]);
    const common = {status:'in_progress',source_file_key:null,delivered_at:null,job_state:'review',attempt:1,source:'worker'};
    assert.deepEqual(rows,[{...common,id:psd.id,single_review:1,has_psd:1},{...common,id:image.id,single_review:0,has_psd:0}]);
    const [[end]] = await db.query<mysql.RowDataPacket[]>(`SELECT worker_poll_at IS NOT NULL AS general,trial_poll_at IS NOT NULL AS trial,
      station_json AS station, station_issue AS issue, station_owner AS owner,
      (SELECT COUNT(*) FROM dispatch_delivery_versions) AS deliveries,
      (SELECT COUNT(*) FROM dispatch_automation_approvals) AS approvals FROM dispatch_automation_settings WHERE id=1`);
    const station = managed || pilot ? {platform:'windows',state:'stopped',active:0,capacity:1,...(pilot && {scope:'development_pilot'})} : null;
    assert.deepEqual(end,{general:trial || pilot?0:1,trial:trial?1:0,station,owner:managed?'windows':'legacy',issue:null,deliveries:0,approvals:0});
  });
}
