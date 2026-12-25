import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { getMysqlPool } from '@/storage/database/client';
import { initializeDatabase, initializeWorkerProgress } from '@/storage/database/init-db';
import { GET, PATCH } from './route';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;

function request(id: string, enabled?: boolean) {
  const req = new NextRequest('http://localhost/api/admin/dispatch-orders/auto-claim',
    enabled === undefined ? {} : { method: 'PATCH', body: JSON.stringify({ enabled }) });
  req.cookies.set('user', createAuthCookieValue({ id }));
  return req;
}

test('admin reads queue poll evidence without changing the switch or claiming a job', { skip: !socketPath }, async () => {
  const name = 'claim_status_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({ socketPath, user: 'root' });
  const oldUrl = process.env.MYSQL_URL;
  try {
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
        ordinaryPollAgeMs: null, trialPollAgeMs: null, leaseRemainingMs: null,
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
      assert.deepEqual(Object.keys(busy.activity).sort(), ['leaseRemainingMs','ordinaryPollAgeMs','trialPollAgeMs']);

      await db.query('ALTER TABLE dispatch_automation_settings DROP COLUMN trial_poll_at');
      assert.equal((await PATCH(request('admin', true))).status, 200);
      const legacy = await read();
      assert.equal(legacy.enabled, true);
      assert.equal(legacy.activity.trialPollAgeMs, undefined);
      assert.ok(legacy.activity.ordinaryPollAgeMs >= 7_200_000);
      await initializeWorkerProgress();
      await initializeWorkerProgress();
      const migrated = await read();
      assert.equal(migrated.activity.trialPollAgeMs, null);
      assert.ok(migrated.activity.ordinaryPollAgeMs >= 7_200_000);
      assert.ok(migrated.activity.leaseRemainingMs > 0);
    } finally {
      await db.end();
    }
  } finally {
    if (oldUrl === undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL = oldUrl;
    await root.query('DROP DATABASE IF EXISTS ' + name);
    await root.end();
  }
});
