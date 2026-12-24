import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import mysql from 'mysql2/promise';
import nextServer, { NextRequest } from 'next/server';
import { PATCH } from '@/app/api/market/listings/route';
import { marketFeatureKey, readMarketFeature } from '@/lib/marketSearchFeatures';
import { marketGlobalIndexName } from '@/lib/marketFeatureDirectory';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { warmMarketFeatures } from '../../../scripts/verification/warm-market-features';
import { getMysqlPool } from './client';
import { initializeDatabase } from './init-db';
import { marketManager } from './marketManager';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test('approved listings warm the exact post-review search source after responding', { skip: !socketPath }, async t => {
  const tasks: Array<() => Promise<void>> = [];
  const after = t.mock.method(nextServer, 'after', (task: () => Promise<void>) => tasks.push(task));
  const root = await mysql.createConnection({ socketPath, user: 'root' });
  const db = 'market_warmup_' + randomUUID().replaceAll('-', '');
  const cache = await mkdtemp(join(tmpdir(), 'market-review-'));
  const previous = { MYSQL_URL: process.env.MYSQL_URL, MARKET_FEATURE_DIR: process.env.MARKET_FEATURE_DIR };
  const review = async (id: string, status: string, user = 'admin') => {
    const request = new NextRequest('https://example.test/api/market/listings', {
      method: 'PATCH', body: JSON.stringify({ id, status }),
    });
    request.cookies.set('user', createAuthCookieValue({ id: user }));
    return PATCH(request);
  };
  try {
    await root.query('CREATE DATABASE ' + db);
    process.env.MYSQL_URL = 'mysql://root@localhost/' + db + '?socketPath=' + encodeURIComponent(socketPath!);
    process.env.MARKET_FEATURE_DIR = cache;
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_admin) VALUES ('owner','owner','x',0),('admin','admin','x',1)");
    const preview = '/assets/market-hero/thumbs/dev-market-01.webp';
    await pool.query(`INSERT INTO market_items(id,seller_id,status,title,price_points,thumbnail_url,preview_image_url,
      source_image_url,updated_at,dispatch_order_id) VALUES ?`, [['ok', 'blocked', 'unavailable'].map(id => [
      id, 'owner', 'pending', 'sample', 10, '/assets/missing-thumb', id === 'unavailable' ? '/assets/missing' : preview,
      '/assets/missing-original', '2020-01-01', id === 'blocked' ? 'incomplete-order' : null,
    ])]);
    const original = await marketManager.getItemById('ok');
    assert.ok(original);
    assert.equal((await review('ok', 'approved', 'owner')).status, 403);
    assert.equal((await review('blocked', 'approved')).status, 409);
    assert.equal((await review('ok', 'rejected')).status, 200);
    assert.equal((await review('ok', 'delisted')).status, 200);
    assert.equal(tasks.length, 0);

    const response = await review('ok', 'approved');
    assert.equal(response.status, 200);
    assert.ok(!(await response.text()).includes(preview));
    assert.equal(tasks.length, 1);
    assert.deepEqual(await readdir(cache), []);
    const [candidate] = await marketManager.imageSearchCandidates('', '', 2, null);
    assert.notEqual(marketFeatureKey(original), marketFeatureKey(candidate));
    await tasks.shift()!();
    assert.deepEqual(await readdir(cache), [marketFeatureKey(candidate)]);
    assert.equal((await readMarketFeature(candidate, false)).cold, false);

    const warnings = t.mock.method(console, 'warn', () => {});
    assert.equal((await review('unavailable', 'approved')).status, 200);
    await tasks.shift()!();
    assert.deepEqual(await readdir(cache), [marketFeatureKey(candidate)]);
    after.mock.mockImplementation(() => { throw new Error('No request context'); });
    assert.equal((await review('unavailable', 'approved')).status, 200);
    assert.equal(warnings.mock.callCount(), 2);

    // Cross a candidate page boundary with shared artwork, plus one new source at the end.
    const records = Array.from({ length: 65 }, (_, i) => [
      `z${String(i).padStart(2, '0')}`, 'owner', 'approved', 'sample', 10, `${preview}?batch=${i === 64 ? 2 : 1}`, preview,
    ]);
    await pool.query(`INSERT INTO market_items(id,seller_id,status,title,price_points,preview_image_url,source_image_url)
      VALUES ?`, [records]);
    assert.deepEqual(await warmMarketFeatures(), { scanned: 67, reused: 64, generated: 2, failed: 1 });
    assert.deepEqual(await warmMarketFeatures(), { scanned: 67, reused: 66, generated: 0, failed: 1 });
    const entries = await readdir(cache);
    assert.equal(entries.length, 3);
    assert.ok(!entries.includes(marketGlobalIndexName));

    await pool.query("UPDATE market_items SET status='delisted' WHERE id='unavailable'");
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', 'tsx', 'scripts/verification/warm-market-features.ts'], { timeout: 30_000 });
    assert.deepEqual(JSON.parse(stdout.trim().split('\n').at(-1)!), { scanned: 66, reused: 66, generated: 0, failed: 0 });
    assert.ok((await readdir(cache)).includes(marketGlobalIndexName));
  } finally {
    if (process.env.MYSQL_URL !== previous.MYSQL_URL) await (await getMysqlPool()).end();
    await root.query('DROP DATABASE IF EXISTS ' + db);
    await root.end();
    await rm(cache, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
