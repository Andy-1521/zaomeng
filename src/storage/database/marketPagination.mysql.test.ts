import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { POST as search, GET as continueSearch } from '@/app/api/market/image-search/route';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/market/listings/route';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { initializeDatabase } from './init-db';
import { getMysqlPool } from './client';
import { marketManager } from './marketManager';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test('market pages include older listings, purchases, pending items, and full seller filter counts', { skip: !socketPath }, async t => {
  const root = await mysql.createConnection({ socketPath, user: 'root' });
  const db = 'market_pages_' + randomUUID().replaceAll('-', '');
  const original = process.env.MYSQL_URL;
  const originalDir = process.env.MARKET_FEATURE_DIR;
  const cache = await mkdtemp(join(tmpdir(), 'market-pages-'));
  process.env.MARKET_FEATURE_DIR = cache;
  const list = async (query: string, user?: string) => {
    const req = new NextRequest('https://example.test/api/market/listings?' + query);
    if (user) req.cookies.set('user', createAuthCookieValue({ id: user }));
    const res = await GET(req);
    return { status: res.status, ...await res.json() };
  };
  try {
    await root.query('CREATE DATABASE ' + db);
    process.env.MYSQL_URL = 'mysql://root@localhost/' + db + '?socketPath=' + encodeURIComponent(socketPath!);
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_admin) VALUES ('owner','owner','x',0),('buyer','buyer','x',0),('admin','admin','x',1)");
    const records = Array.from({ length: 170 }, (_, index) => [
      String(index).padStart(3, '0'), 'owner', 'private-original', 'private-preview',
      index < 130 ? 'approved' : 'pending', '标题', JSON.stringify(['标签']), 10, '2026-01-01',
    ]);
    await pool.query('INSERT INTO market_items(id,seller_id,source_image_url,preview_image_url,status,title,tags,price_points,created_at) VALUES ?', [records]);
    await pool.query("INSERT INTO market_purchases(id,item_id,buyer_id,seller_id,order_number,price_points,seller_points,platform_fee_points,buyer_remaining_points,seller_remaining_points) SELECT id,id,'buyer','owner',id,10,8,2,0,0 FROM market_items WHERE status='approved'");
    const approved = await list('page=1&pageSize=32');
    assert.equal(approved.data.length, 32);
    assert.equal(approved.total, 130);
    assert.deepEqual((await list('page=5&pageSize=32')).data.map((row: {id:string}) => row.id), ['001', '000']);
    const mine = await list('mode=mine&keyword=标签&status=approved&page=5&pageSize=32', 'owner');
    assert.equal(mine.total, 130);
    assert.equal(mine.statusCounts.pending, 40);
    assert.equal(mine.data[1].purchaseCount, 1);
    assert.equal((await list('mode=purchased&page=5&pageSize=32', 'buyer')).data.length, 2);
    assert.equal((await list('mode=pending&page=2&pageSize=32', 'admin')).data.length, 8);
    assert.equal((await list('mode=pending', 'owner')).status, 403);
    assert.equal((await list('mode=mine&id=169', 'owner')).data[0].id, '169');
    assert.equal((await list('mode=approved&id=169', 'buyer')).data.length, 0);
    assert.equal((await list('mode=approved&purchase=unbought', 'buyer')).total, 0);

    const older = '/assets/market-hero/thumbs/dev-market-01.webp';
    const common = '/assets/market-hero/thumbs/dev-market-02.webp';
    // The same print can have distinct sellers, URLs, and purchase records.
    await pool.query(`UPDATE market_items SET source_image_url=CONCAT(IF(id='000',?,?), '?test=', ?,
      IF(id IN ('000','001'),id,'shared')), preview_image_url=source_image_url`, [older, common, db]);
    await pool.query("UPDATE market_items SET seller_id='admin', title='独有标题' WHERE id='001'");
    const reference = new Uint8Array(await readFile('public' + older));
    const start = async (keyword = '') => {
      const form = new FormData();
      form.set('image', new File([reference], 'reference.webp', { type:'image/webp' }));
      form.set('keyword', keyword);
      const initial = new NextRequest('https://example.test/search', { method:'POST', body: form });
      initial.cookies.set('user', createAuthCookieValue({ id: 'admin' }));
      return (await search(initial)).json();
    };
    // Advance the scan clock once to force a continuation without depending on machine speed.
    const current = performance.now.bind(performance);
    const clock = t.mock.method(performance, 'now', current);
    const candidates = marketManager.imageSearchCandidates.bind(marketManager);
    const queries = t.mock.method(marketManager, 'imageSearchCandidates', async (...args: Parameters<typeof candidates>) => {
      clock.mock.mockImplementation(() => current() + 10_000);
      return candidates(...args);
    });
    let step = await start();
    clock.mock.restore();
    queries.mock.mockImplementation(candidates);
    const token = step.searchId;
    assert.ok(token);
    assert.equal(step.processing, true);
    assert.equal(step.scanned, 2);
    const next = async (page: number, purchase = 'all') => {
      const req = new NextRequest('https://example.test/search?searchId=' + token + '&page=' + page + '&purchase=' + purchase);
      req.cookies.set('user', createAuthCookieValue({ id: 'admin' }));
      return (await continueSearch(req)).json();
    };
    const foreign = new NextRequest('https://example.test/search?searchId=' + token);
    foreign.cookies.set('user', createAuthCookieValue({ id: 'buyer' }));
    assert.equal((await continueSearch(foreign)).status, 410);
    const [a,b] = await Promise.all([next(1), next(1)]);
    assert.deepEqual(a,b);
    assert.equal(queries.mock.callCount(), 2);
    assert.deepEqual(queries.mock.calls.map(call => call.arguments.slice(1, 3)), [['', 512], ['001', 510]]);
    queries.mock.restore();
    step = a;
    for (let i=0; step.processing && i<5; i++) step = await next(1);
    assert.equal(step.total, 130);
    assert.equal(step.data[0].id, '000');
    assert.equal(step.data[0].patternMatch, true);
    const hot = await start();
    assert.equal(hot.processing, false);
    assert.deepEqual(hot.data,step.data);
    assert.deepEqual((await start('独有标题')).data.map((row:{id:string})=>row.id),['001']);
    assert.equal((await start('不存在的关键词')).total,0);
    assert.equal((await next(1,'unbought')).total,129);
    const ids = [...step.data];
    for (let page=2; page <= Math.ceil(step.total / step.pageSize); page++) ids.push(...(await next(page)).data);
    assert.equal(new Set(ids.map(row => row.id)).size, 130);
    assert.deepEqual((await next(1)).data.map((row:{id:string})=>row.id),step.data.map((row:{id:string})=>row.id));
    await pool.query("INSERT INTO market_purchases(id,item_id,buyer_id,seller_id,order_number,price_points,seller_points,platform_fee_points,buyer_remaining_points,seller_remaining_points) VALUES ('fresh','000','admin','owner','new-purchase',10,8,2,0,0)");
    assert.equal((await next(1,'bought')).data[0]?.id,'000');
    assert.equal((await next(1,'unbought')).total,128);
    await pool.query("UPDATE market_items SET status='delisted' WHERE id='000'");
    assert.ok(!(await next(1)).data.some((row:{id:string})=>row.id === '000'));
  } finally {
    if (process.env.MYSQL_URL !== original) await (await getMysqlPool()).end();
    await root.query('DROP DATABASE IF EXISTS ' + db);
    await root.end();
    await rm(cache, { recursive: true, force: true });
    if (originalDir === undefined) delete process.env.MARKET_FEATURE_DIR;
    else process.env.MARKET_FEATURE_DIR = originalDir;
    if (original === undefined) delete process.env.MYSQL_URL;
    else process.env.MYSQL_URL = original;
  }
});
