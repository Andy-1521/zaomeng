import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { getMysqlPool } from '@/storage/database/client';
import { initializeDatabase, initializeWorkerProgress } from '@/storage/database/init-db';
import { POST as worker } from '@/app/api/dispatch/automation/worker/route';
import { GET, PATCH } from './route';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;

function request(id: string, patch?: boolean | object) {
  const req = new NextRequest('http://localhost/api/admin/dispatch-orders/auto-claim',
    patch === undefined ? {} : { method: 'PATCH', body: JSON.stringify(typeof patch === 'boolean' ? { enabled: patch } : patch) });
  req.cookies.set('user', createAuthCookieValue({ id }));
  return req;
}

function post(body: object, token = process.env.DISPATCH_WORKER_TOKEN, search = '', origin = 'https://example.invalid') {
  return worker(new NextRequest(origin + '/api/dispatch/automation/worker' + search, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

function station(body: object, token?: string, search?: string) {
  return post({ action: 'station', platform: 'windows', state: 'ready', active: 0, capacity: 10, ...body }, token, search);
}

test('station accepts only authenticated, bounded Windows status, never raw diagnostics or worker clocks', async t => {
  const oldToken = process.env.DISPATCH_WORKER_TOKEN;
  t.after(() => {
    if (oldToken === undefined) delete process.env.DISPATCH_WORKER_TOKEN;
    else process.env.DISPATCH_WORKER_TOKEN = oldToken;
  });
  process.env.DISPATCH_WORKER_TOKEN = randomUUID();
  assert.equal((await station({}, 'wrong')).status, 401);
  assert.equal((await station({}, undefined, '?state=ready')).status, 400);
  for (const extra of [{ platform: 'mac' }, { state: 'unrecognized' }, { reason: 'unsafe' }, { ageMs: 0 }, { lastIssue: {} },
    { capacity: 0 }, { capacity: 21 }, { capacity: 1.1 }, { active: '0' }, { active: -1 }, { active: 1 },
    { state: 'starting', active: 1 }, { state: 'stopped', active: 1 }, { state: 'busy' }, { state: 'busy', active: 11 }]) {
    assert.equal((await station(extra)).status, 400, JSON.stringify(extra));
  }
});

test('admin observes and transfers the automation queue independently of the new order switch', { skip: !socketPath }, async t => {
  const name = 'claim_status_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({ socketPath, user: 'root' });
  const oldUrl = process.env.MYSQL_URL;
  const oldToken = process.env.DISPATCH_WORKER_TOKEN;
  const oldArtists = process.env.DISPATCH_AUTOMATION_DESIGNER_IDS;
  try {
    process.env.DISPATCH_WORKER_TOKEN = randomUUID();
    process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = 'artist';
    await root.query('CREATE DATABASE ' + name + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    process.env.MYSQL_URL = `mysql://root@localhost/${name}?socketPath=${encodeURIComponent(socketPath!)}`;
    const db = await getMysqlPool();
    try {
      await initializeDatabase();
      await db.query(`INSERT INTO users(id,username,password,is_admin,is_reviewer,is_active) VALUES
        ('admin','管理员','t',1,0,1),('reviewer','审核','t',0,1,1),('inactive','停用','t',1,0,0)`);
      const read = async () => {
        const result = await GET(request('admin'));
        assert.equal(result.status, 200);
        assert.match(result.headers.get('cache-control') ?? '', /no-store/);
        return result.json();
      };
      assert.equal((await GET(request('reviewer'))).status, 403);
      assert.equal((await GET(request('inactive'))).status, 403);
      const crossSite = request('admin', false);
      crossSite.headers.set('sec-fetch-site', 'cross-site');
      assert.equal((await PATCH(crossSite)).status, 403);
      assert.deepEqual(await read(), { enabled: true, activity: {
        ordinaryPollAgeMs: null, trialPollAgeMs: null, leaseRemainingMs: null, station: null, owner: 'legacy',
      } });
      await db.query(`UPDATE dispatch_automation_settings SET enabled=0,
        worker_poll_at=UTC_TIMESTAMP(3)-INTERVAL 2 HOUR, trial_poll_at=UTC_TIMESTAMP(3)-INTERVAL 5 SECOND`);
      await db.query(`INSERT INTO dispatch_automation_jobs
        (id,order_id,status,production_mode,version,attempt,lease,lease_expires_at,revision_note,updated_at) VALUES
        ('expired','1','processing','automation',1,1,'old',UTC_TIMESTAMP(3)-INTERVAL 1 SECOND,'',UTC_TIMESTAMP(3)),
        ('manual','2','processing','manual',1,1,'manual',UTC_TIMESTAMP(3)+INTERVAL 1 HOUR,'',UTC_TIMESTAMP(3)),
        ('waiting','3','queued','automation',1,1,'queued',UTC_TIMESTAMP(3)+INTERVAL 1 HOUR,'',UTC_TIMESTAMP(3)),
        ('empty','4','processing','automation',1,1,NULL,UTC_TIMESTAMP(3)+INTERVAL 1 HOUR,'',UTC_TIMESTAMP(3))`);
      const { enabled, activity } = await read();
      assert.equal(enabled, false);
      assert.ok(activity.ordinaryPollAgeMs >= 7_200_000 && activity.ordinaryPollAgeMs < 7_260_000);
      assert.ok(activity.trialPollAgeMs >= 5_000 && activity.trialPollAgeMs < 65_000);
      assert.equal(activity.leaseRemainingMs, null);
      await db.query(`UPDATE dispatch_automation_jobs SET lease='valid',lease_expires_at=UTC_TIMESTAMP(3)+INTERVAL 2 MINUTE WHERE id='empty'`);
      const busy = await read();
      assert.ok(busy.activity.leaseRemainingMs > 60_000 && busy.activity.leaseRemainingMs <= 120_000);
      assert.deepEqual(Object.keys(busy.activity).sort(), ['leaseRemainingMs','ordinaryPollAgeMs','owner','station','trialPollAgeMs']);

      await db.query(`ALTER TABLE dispatch_automation_settings DROP COLUMN trial_poll_at, DROP COLUMN station_json,
        DROP COLUMN station_at, DROP COLUMN station_issue, DROP COLUMN station_issue_at,
        DROP COLUMN station_owner, DROP COLUMN station_paused_from`);
      assert.equal((await PATCH(request('admin', true))).status, 200);
      const legacy = await read();
      assert.equal(legacy.enabled, true);
      assert.equal(legacy.activity.trialPollAgeMs, undefined);
      assert.equal(legacy.activity.station, undefined);
      assert.equal(legacy.activity.owner, undefined);
      assert.equal((await station({})).status, 503);
      assert.ok(legacy.activity.ordinaryPollAgeMs >= 7_200_000);
      await initializeWorkerProgress();
      await initializeWorkerProgress();
      const migrated = await read();
      assert.equal(migrated.activity.trialPollAgeMs, null);
      assert.equal(migrated.activity.station, null);
      assert.equal(migrated.activity.owner, 'legacy');
      assert.ok(migrated.activity.ordinaryPollAgeMs >= 7_200_000);
      assert.ok(migrated.activity.leaseRemainingMs > 0);

      await t.test('resident acknowledgement is limited to the dedicated single-review loopback station', async () => {
        const previous = { DISPATCH_SINGLE_REVIEW: process.env.DISPATCH_SINGLE_REVIEW, DISPATCH_RESIDENT_TEST: process.env.DISPATCH_RESIDENT_TEST,
          DISPATCH_RESIDENT_BUYER:process.env.DISPATCH_RESIDENT_BUYER };
        try {
          const heartbeat = async (origin = 'http://127.0.0.1:5016', capacity = 1, status=200) => {
            const result = await post({ action: 'station', platform:'windows', state:'ready', active:0, capacity }, undefined, '', origin);
            assert.equal(result.status, status);
            return result.json();
          };
          process.env.DISPATCH_RESIDENT_TEST = '1';
          process.env.DISPATCH_SINGLE_REVIEW = '1';
          delete process.env.DISPATCH_RESIDENT_BUYER;
          assert.equal((await heartbeat(undefined,1,403)).residentTest,undefined);
          process.env.DISPATCH_RESIDENT_BUYER = randomUUID();
          assert.equal((await heartbeat(undefined,1,403)).residentTest,undefined);
          assert.deepEqual(await heartbeat('http://127.0.0.1:5001'), { success: true });
          assert.deepEqual(await heartbeat('https://example.invalid:5016'), { success: true });
          assert.deepEqual(await heartbeat(undefined, 2), { success: true });
          process.env.DISPATCH_SINGLE_REVIEW = '0';
          assert.equal((await heartbeat(undefined,1,403)).residentTest,undefined);
          process.env.DISPATCH_SINGLE_REVIEW = '1';
          delete process.env.DISPATCH_RESIDENT_TEST;
          delete process.env.DISPATCH_RESIDENT_BUYER;
          assert.deepEqual(await heartbeat(), { success: true });
        } finally {
          for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        }
      });

      assert.equal((await PATCH(request('admin', false))).status, 200);
      const queue = async () => (await db.query(`SELECT s.enabled,s.capacity,s.updated_by,s.updated_at,s.worker_poll_at,s.trial_poll_at,
        j.* FROM dispatch_automation_settings s JOIN dispatch_automation_jobs j ON s.id=1 ORDER BY j.id`))[0];
      const before = await queue();
      for (const state of ['starting','ready','busy','photoshop','disk','check','network','review','draining','stopped']) {
        const active = state === 'busy' || state === 'draining' ? 2 : 0;
        const result = await station({ state, active });
        assert.equal(result.status, 200, state);
        assert.deepEqual(await result.json(), { success: true });
        const { ageMs, lastIssue, ...status } = (await read()).activity.station;
        assert.deepEqual(status, { platform: 'windows', state, active, capacity: 10 });
        assert.ok(ageMs >= 0 && ageMs < 60_000);
        if (['starting','ready','busy'].includes(state)) assert.equal(lastIssue, undefined);
        else assert.equal(lastIssue.state, ['draining','stopped'].includes(state) ? 'review' : state);
      }
      await db.query(`UPDATE dispatch_automation_settings SET station_at=UTC_TIMESTAMP(3)-INTERVAL 2 MINUTE,
        station_issue_at=UTC_TIMESTAMP(3)-INTERVAL 5 MINUTE`);
      assert.equal((await station({ state: 'busy' })).status, 400);
      assert.ok((await read()).activity.station.ageMs >= 120_000);
      assert.equal((await station({})).status, 200);
      const restored = (await read()).activity.station;
      assert.equal(restored.state, 'ready');
      assert.equal(restored.lastIssue.state, 'review');
      assert.ok(restored.lastIssue.ageMs >= 300_000);
      assert.deepEqual(await queue(), before);
      await db.query(`UPDATE dispatch_automation_settings SET station_json=JSON_SET(station_json, '$.debug', 'unsafe')`);
      assert.equal((await read()).activity.station, undefined);
      const change = async (previous:string, owner:string) => (await PATCH(request('admin', {previous,owner}))).status;
      const trialStation = async (state:string) => {
        const result = await post({ action:'station', platform:'windows', scope:'trial', active:0, capacity:1, state },
          undefined, '', 'http://localhost:5001');
        assert.equal(result.status,200);
        const status = (await read()).activity.station;
        assert.equal(status.scope,'trial');
        assert.equal(status.state,state);
        return status;
      };
      const claim = async (windows:boolean) => {
        const result = await post({ action:'claim', slots:1, twoStage:true, singleReview:true, ...(windows && {station:'windows'}) });
        assert.equal(result.status, 200);
        return (await result.json()).job;
      };
      await t.test('pause is atomic; a running, expired or queued job prevents a host change, not same-host resumption', async () => {
        const pause = {previous:'legacy',owner:'paused'};
        assert.equal((await PATCH(request('reviewer',pause))).status,403);
        assert.equal((await PATCH(request('admin',{...pause,enabled:true}))).status,400);
        assert.equal(await change('legacy','windows'),400);
        assert.deepEqual((await Promise.all([change('legacy','paused'),change('legacy','paused')])).sort(),[200,409]);
        const paused = await read();
        assert.equal(paused.enabled,false);
        assert.equal(paused.activity.owner,'paused');
        assert.equal(paused.activity.ordinaryPollAgeMs,null);
        assert.equal((await station({})).status,200);
        assert.equal(await change('paused','windows'),409);
        assert.equal(await change('paused','legacy'),200);
        assert.equal(await change('paused','legacy'),409);
        assert.equal(await change('legacy','paused'),200);
        await db.query("DELETE FROM dispatch_automation_jobs WHERE id='empty'");
        await db.query("UPDATE dispatch_automation_jobs SET status='review' WHERE id='expired'");
        assert.equal(await change('paused','windows'),409); // Queued, without any processing jobs.
        await db.query("DELETE FROM dispatch_automation_jobs WHERE id='waiting'");
        await db.query("UPDATE dispatch_automation_jobs SET status='processing' WHERE id='expired'");
        assert.equal(await change('paused','windows'),409); // Expired is still unresolved.
        await db.query("DELETE FROM dispatch_automation_jobs WHERE id='expired'");
      });
      await t.test('a trial heartbeat cannot transfer the queue or inherit ordinary station diagnostics', async t => {
        t.mock.method(process,'cwd',() => '/tmp/zm-orders.test/preview5001.test');
        assert.equal((await station({state:'disk'})).status,200);
        assert.equal((await trialStation('ready')).lastIssue,undefined);
        assert.equal(await change('paused','windows'),409);
        await trialStation('photoshop');
        assert.equal((await trialStation('ready')).lastIssue.state,'photoshop');
        assert.equal((await station({})).status,200);
        assert.equal((await read()).activity.station.lastIssue,undefined);
      });
      await t.test('only a fresh ready station can take the queue; switching does not change new-order policy', async () => {
        await db.query('UPDATE dispatch_automation_settings SET station_json=NULL,station_at=NULL');
        assert.equal(await change('paused','windows'),409);
        for (const state of ['starting','busy','draining','stopped','review','photoshop','check','network','disk']) {
          assert.equal((await station({ state, active:state === 'busy' ? 1 : 0 })).status,200);
          assert.equal(await change('paused','windows'),409,state);
        }
        assert.equal((await station({})).status,200);
        await db.query('UPDATE dispatch_automation_settings SET station_at=UTC_TIMESTAMP(3)-INTERVAL 90 SECOND');
        assert.equal(await change('paused','windows'),409);
        assert.equal((await station({})).status,200);
        assert.deepEqual((await Promise.all([change('paused','windows'),change('paused','windows')])).sort(),[200,409]);
        assert.equal(await change('legacy','paused'),409);
        assert.equal((await read()).enabled,false);
      });
      await t.test('one owner can claim at a time; pause allows live renewal and preserves unresolved Windows work', async t => {
        t.mock.method(process,'cwd',() => '/tmp/zm-orders.test/preview5001.test');
        await db.query("INSERT INTO users(id,username,password,is_designer) VALUES ('artist','画师','t',1),('buyer','买家','t',0)");
        await db.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours,status,created_at)
          VALUES ('order1','DP1','buyer','订单1','src','通用',JSON_OBJECT('imageOnly',TRUE),3,'pending_assignment',NOW()-INTERVAL 7 MINUTE),
          ('order2','DP2','buyer','订单2','src','通用',JSON_OBJECT('imageOnly',TRUE),3,'pending_assignment',NOW()-INTERVAL 6 MINUTE)`);
        assert.equal((await PATCH(request('admin',true))).status,200);
        assert.equal(await claim(false),null);
        assert.equal((await read()).activity.ordinaryPollAgeMs,null);
        const job = await claim(true);
        assert.equal(job.order.id,'order1');
        assert.equal(await change('windows','paused'),200);
        assert.equal(await claim(true),null);
        assert.equal(await claim(false),null);
        assert.equal((await post({action:'renew',jobId:job.jobId,lease:job.lease,stage:'model'})).status,200);
        assert.equal(await change('paused','legacy'),409);
        await db.query("UPDATE dispatch_automation_jobs SET status='review',lease=NULL,lease_expires_at=NULL WHERE id=?", [job.jobId]);
        for (const state of ['ready','stopped']) {
          await trialStation(state);
          assert.equal(await change('paused','legacy'),409);
        }
        for (const state of ['starting','busy','draining','review','photoshop','check','network','disk']) {
          assert.equal((await station({state,active:state === 'busy' ? 1 : 0})).status,200);
          assert.equal(await change('paused','legacy'),409,state);
        }
        assert.equal((await station({})).status,200);
        await db.query('UPDATE dispatch_automation_settings SET station_at=UTC_TIMESTAMP(3)-INTERVAL 90 SECOND');
        assert.equal(await change('paused','legacy'),409);
        assert.equal((await station({})).status,200);
        assert.equal(await change('paused','legacy'),200);
        assert.equal(await change('legacy','paused'),200);
        assert.equal(await change('paused','windows'),200);
        assert.equal(await change('windows','paused'),200);
        assert.equal((await station({state:'stopped'})).status,200);
        await db.query('UPDATE dispatch_automation_settings SET station_at=UTC_TIMESTAMP(3)-INTERVAL 5 MINUTE');
        assert.equal(await change('paused','legacy'),200);
        assert.equal(await claim(true),null);
        assert.equal((await read()).activity.ordinaryPollAgeMs,null);
        assert.equal((await claim(false)).order.id,'order2');
      });
      await db.query('DELETE FROM dispatch_automation_settings');
      assert.equal((await station({})).status, 503);
    } finally {
      await db.end();
    }
  } finally {
    if (oldUrl === undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL = oldUrl;
    if (oldToken === undefined) delete process.env.DISPATCH_WORKER_TOKEN; else process.env.DISPATCH_WORKER_TOKEN = oldToken;
    if (oldArtists === undefined) delete process.env.DISPATCH_AUTOMATION_DESIGNER_IDS; else process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = oldArtists;
    await root.query('DROP DATABASE IF EXISTS ' + name);
    await root.end();
  }
});
