import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { POST as worker } from '@/app/api/dispatch/automation/worker/route';
import { type ArtistUsage, artistUsageSchema, summarizeUsage } from '@/lib/dispatchArtistUsage';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { getMysqlPool } from '@/storage/database/client';
import { dispatchAutomation as jobs } from '@/storage/database/dispatchAutomation';
import { initializeDatabase, initializeArtistUsage } from '@/storage/database/init-db';
import { GET } from './route';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
const usage: ArtistUsage = {
  turns: 2, inputTokens: 2000, cachedInputTokens: 1200, outputTokens: 230, reasoningOutputTokens: 109,
  missingTurns: 0, artistCostMicros: 3000, unpricedTurns: 1,
  googleImages: 1, gptImages: 0, reusedImages: 1, unknownImages: 0, imageCostMicros: 0, unpricedImages: 1,
  imageInputTokens: 214, imageOutputTokens: 512, imageTokens: 726,
};

test('only bounded counters; never prompts, request URLs, tokens as strings or undocumented fields', () => {
  assert.deepEqual(artistUsageSchema.parse(usage), usage);
  for (const invalid of [{extra: 'secret'}, {turns: -1}, {inputTokens: '123'}, {cachedInputTokens: 2001},
    {reasoningOutputTokens: 231}, {missingTurns: 3}, {unpricedImages: 2}, {unpricedTurns: 3},
    {imageCostMicros: 1.5}, {artistCostMicros: Number.MAX_SAFE_INTEGER + 1}]) {
    assert.equal(artistUsageSchema.safeParse({...usage, ...invalid}).success, false);
  }
  assert.equal(summarizeUsage(1, []), null);
  assert.deepEqual(summarizeUsage(3, [{usage, complete: false}, {usage, complete: true}]), {
    ...Object.fromEntries(Object.entries(usage).map(([field, count]) => [field, count * 2])), incompleteAttempts: 2,
  });
});

test('FLUX costs and counts stay separate when merging older leases in either order', () => {
  const flux = artistUsageSchema.parse({...usage, googleImages: 0, fluxImages: 1, otherRhImages: 2, unpricedImages: 3});
  for (const leases of [[usage, flux], [flux, usage]]) {
    const totals = summarizeUsage(2, leases.map(usage => ({usage, complete:true})));
    assert.equal(totals?.fluxImages, 1);
    assert.equal(totals?.googleImages, 1);
    assert.equal(totals?.otherRhImages, 2);
    assert.equal(totals?.unpricedImages, 4);
  }
  assert.equal(artistUsageSchema.safeParse({...flux, fluxImages: -1}).success, false);
});

test('artist usage is admin-only and counts each lease once, including retries, missing reports and flat submissions',
  {skip: !socketPath}, async t => {
    const database = 'artist_usage_' + randomUUID().replaceAll('-', '');
    const root = await mysql.createConnection({socketPath, user: 'root'});
    const prior = {...process.env};
    try {
      await root.query('CREATE DATABASE ' + database + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
      process.env.MYSQL_URL = 'mysql://root@localhost/' + database + '?socketPath=' + encodeURIComponent(socketPath!);
      process.env.DISPATCH_WORKER_TOKEN = randomUUID();
      await initializeDatabase();
      const pool = await getMysqlPool();
      const jobId = randomUUID(), lease = randomUUID(), orderId = randomUUID();
      await pool.query(`INSERT INTO users(id,username,password,is_admin,is_designer,is_reviewer,is_active) VALUES
        ('admin','管理','x',1,0,0,1),('buyer','下单','x',0,0,0,1),('artist','制作','x',0,1,0,1),
        ('reviewer','审核','x',0,0,1,1),('disabled','停用','x',1,0,0,0)`);
      await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at)
        VALUES (?,?,'buyer','test','src','通用',24,'in_progress',UTC_TIMESTAMP(3))`, [orderId,'DP'+orderId]);
      await pool.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,lease,lease_expires_at,revision_note,updated_at)
        VALUES (?,?,'processing',1,1,?,UTC_TIMESTAMP(3)+INTERVAL 5 MINUTE,'',UTC_TIMESTAMP(3))`, [jobId,orderId,lease]);
      function read(account: string, id: string = orderId) {
        const request = new NextRequest('https://example.invalid/api/admin/dispatch-orders/artist-usage?orderId=' + id);
        if (account) request.cookies.set('user', createAuthCookieValue({id: account}));
        return GET(request);
      }
      async function report() {
        const response = await read('admin');
        assert.equal(response.status, 200);
        assert.match(response.headers.get('cache-control') ?? '', /no-store/);
        const result = await response.json();
        assert.deepEqual(Object.keys(result), ['usage']);
        return result.usage;
      }
      function post(data: object, token = process.env.DISPATCH_WORKER_TOKEN) {
        return worker(new NextRequest('https://example.invalid/api/dispatch/automation/worker', {
          method: 'POST', headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
          body: JSON.stringify({action: 'renew', jobId, lease, ...data}),
        }));
      }
      const latest = {...usage, outputTokens: 389, googleImages: 2, fluxImages: 1, otherRhImages: 2, imageCostMicros: 93750};
      await t.test('legacy heartbeats and untrusted input cannot create a usage record', async () => {
        assert.equal((await post({usage}, 'bad')).status, 401);
        assert.equal((await post({usage, lease:randomUUID()})).status, 409);
        assert.equal((await post({usage:{...usage, url:'secret'}})).status, 400);
        assert.equal((await post({})).status, 200);
        assert.equal(await report(), null);
      });
      await t.test('concurrent, stale and duplicate renewals do not add counts or lose newer reports', async () => {
        const results = await Promise.all([usage,latest,latest,usage].map(value => post({usage:value})));
        assert.deepEqual(results.map(r => r.status), [200,200,200,200]);
        assert.equal((await post({usage})).status,200);
        await initializeArtistUsage();
        assert.deepEqual(await report(), {...latest, incompleteAttempts:1});
        for (const actor of ['', 'buyer', 'artist', 'reviewer', 'disabled']) assert.equal((await read(actor)).status,403);
        assert.equal((await read('admin','')).status,400);
        assert.deepEqual(await (await read('admin',randomUUID())).json(),{usage:null});
      });
      await t.test('failed work retains cost; wrong version or replaced lease cannot change it', async () => {
        const fail = {action:'fail',reason:'failed',usage:latest};
        assert.equal((await post({...fail,briefVersion:3,usage:{...latest,turns:99}})).status,409);
        assert.deepEqual(await report(), {...latest, incompleteAttempts:1});
        assert.equal((await post(fail)).status,200);
        assert.equal((await post(fail)).status,409);
        assert.deepEqual(await report(), {...latest, incompleteAttempts:0});
      });
      await t.test('new attempt starts at zero; repeated flat and PSD receipts do not double count', async () => {
        const nextLease = async (attempt:number) => {
          const next = randomUUID();
          await pool.query(`UPDATE dispatch_automation_jobs SET status='processing',attempt=?,version=version+1,
            lease=?,lease_expires_at=UTC_TIMESTAMP(3)+INTERVAL 5 MINUTE WHERE id=?`, [attempt,next,jobId]);
          return next;
        };
        const flat = await nextLease(2);
        const key = (kind:string, ext:string) => `dispatch-review/${jobId}/${kind}-${randomUUID()}.${ext}`;
        const effect = key('effect','png'), comparison = key('comparison','jpg');
        for (let i=0;i<2;i++) await jobs.submitFlat(jobId,flat,3,effect,comparison,{},usage);
        const both = summarizeUsage(2,[{usage:latest,complete:true},{usage,complete:true}]);
        assert.deepEqual(await report(),both);
        await jobs.decide(jobId,4,'plate',undefined,undefined,'admin');
        const psd = await nextLease(4); // One expired lease did not report anything.
        const final = {effectKey:effect,comparisonKey:comparison,psdKey:key('psd','psd')};
        for (let i=0;i<2;i++) await jobs.submit(jobId,psd,final,6,undefined,usage);
        assert.deepEqual(await report(),summarizeUsage(4,[latest,usage,usage].map(usage=>({usage,complete:true}))));
        assert.equal((await post({usage,lease:psd})).status,409);
        assert.ok(!(await jobs.get(jobId))?.checks?.usage);
      });
    } finally {
      await (await getMysqlPool()).end();
      await root.query('DROP DATABASE IF EXISTS ' + database);
      await root.end();
      process.env = prior;
    }
  });
