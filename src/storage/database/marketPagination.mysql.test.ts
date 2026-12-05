import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { readFile } from 'node:fs/promises';
import { POST as search, GET as continueSearch } from '@/app/api/market/image-search/route';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/market/listings/route';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { initializeDatabase } from './init-db';
import { getMysqlPool } from './client';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test('market pages include older listings, purchases, pending items, and full seller filter counts', { skip: !socketPath }, async () => {
  const root = await mysql.createConnection({ socketPath, user: 'root' });
  const db = 'market_pages_' + randomUUID().replaceAll('-', '');
  const original = process.env.MYSQL_URL;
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
    // Three distinct source versions force a cold fetch on the first request.
    await pool.query(`UPDATE market_items SET source_image_url=CONCAT(IF(id='000',?,?), '?test=', ?,
      IF(id IN ('000','001'),id,'shared')), preview_image_url=source_image_url`, [older, common, db]);
    const form = new FormData();
    form.set('image', new File([new Uint8Array(await readFile('public' + older))], 'reference.webp', {type:'image/webp'}));
    const initial = new NextRequest('https://example.test/search', { method:'POST', body: form });
    initial.cookies.set('user', createAuthCookieValue({ id: 'admin' }));
    let step = await (await search(initial)).json();
    const token = step.searchId;
    assert.ok(token);
    assert.equal(step.processing, true);
    assert.equal(step.scanned, 2);
    const next = async (page: number, purchase = 'all') => {
      const req = new NextRequest('https://example.test/search?searchId=' + token + '&page=' + page + '&purchase=' + purchase);
      req.cookies.set('user', createAuthCookieValue({ id: 'admin' }));
      return (await continueSearch(req)).json();
    };
    for (let i=0; step.processing && i<140; i++) step = await next(1);
    assert.equal(step.total, 130);
    assert.equal(step.data[0].id, '000');
    const ids = [...step.data];
    for (let page=2; page <= Math.ceil(step.total / step.pageSize); page++) ids.push(...(await next(page)).data);
    assert.equal(new Set(ids.map(row => row.id)).size, 130);
    assert.deepEqual((await next(1)).data.map((row:{id:string})=>row.id),step.data.map((row:{id:string})=>row.id));
    await pool.query("INSERT INTO market_purchases(id,item_id,buyer_id,seller_id,order_number,price_points,seller_points,platform_fee_points,buyer_remaining_points,seller_remaining_points) VALUES ('fresh','000','admin','owner','new-purchase',10,8,2,0,0)");
    assert.equal((await next(1,'bought')).data[0]?.id,'000');
    await pool.query("UPDATE market_items SET status='delisted' WHERE id='000'");
    assert.ok(!(await next(1)).data.some((row:{id:string})=>row.id === '000'));
  } finally {
    await (await getMysqlPool()).end();
    await root.query('DROP DATABASE IF EXISTS ' + db);
    await root.end();
    if (original === undefined) delete process.env.MYSQL_URL;
    else process.env.MYSQL_URL = original;
  }
});
