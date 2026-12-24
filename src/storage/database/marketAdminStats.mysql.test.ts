import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { getMysqlPool } from './client';
import { marketManager } from './marketManager';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;

test('market stats count purchases by Beijing day, including empty days and historical purchases', { skip: !socketPath }, async () => {
  const database = `market_stats_${randomUUID().replaceAll('-', '')}`;
  const admin = await mysql.createConnection({ socketPath, user: 'root' });
  const previousUrl = process.env.MYSQL_URL;
  await admin.query('CREATE DATABASE ' + database);
  process.env.MYSQL_URL = `mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`;
  const pool = await getMysqlPool();
  try {
    await pool.query('CREATE TABLE market_items (status VARCHAR(20), psd_url TEXT)');
    await pool.query('CREATE TABLE diamond_entries (kind VARCHAR(20), ordinary_delta INT, vip_delta INT, list_cents INT)');
    await pool.query('CREATE TABLE market_purchases (created_at TIMESTAMP, price_points INT, seller_points INT, platform_fee_points INT)');
    // Exercise a database session in a different time zone from both UTC and Beijing.
    await pool.query("SET SESSION time_zone = '-05:00'");
    const now = new Date('2026-12-31T16:01:00Z');
    const empty = await marketManager.getAdminStats(now);
    assert.deepEqual(empty.dailyPurchases.map(day => day.purchases), [0, 0, 0, 0, 0, 0, 0]);
    for (const [stamp, price] of [
      ['2026-12-25T15:59:59Z', 40], ['2026-12-25T16:00:00Z', 0],
      ['2026-12-31T15:59:59Z', 5], ['2026-12-31T16:00:00Z', 11], ['2026-12-31T16:00:01Z', 0],
    ] as const) {
      await pool.query('INSERT INTO market_purchases VALUES (FROM_UNIXTIME(?), ?, ?, 0)', [Date.parse(stamp) / 1000, price, price]);
    }
    const stats = await marketManager.getAdminStats(now);
    assert.deepEqual(stats.dailyPurchases, ['2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01']
      .map((date, i) => ({ date, purchases: [1, 0, 0, 0, 0, 1, 2][i] })));
    assert.equal(stats.totalPurchases, 5);
    assert.equal(stats.totalSalesPoints, 56);
    assert.equal(stats.todayPurchases, 2);
    assert.equal(stats.todaySalesPoints, 11);
    const midnight = await marketManager.getAdminPurchaseTrend({ startDate: '2026-12-31', endDate: '2027-01-01' });
    assert.deepEqual(midnight.periods, stats.dailyPurchases.slice(-2));
    const single = await marketManager.getAdminPurchaseTrend({ startDate: '2026-12-25', endDate: '2026-12-25' });
    assert.deepEqual(single.periods, [{ date: '2026-12-25', purchases: 1 }]);
    const long = await marketManager.getAdminPurchaseTrend({ startDate: '2026-09-30', endDate: '2026-12-31' });
    assert.equal(long.interval, 'month');
    assert.deepEqual(long.periods.map(p => p.date), ['2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01']);
    assert.deepEqual(long.periods.map(p => p.purchases), [0, 0, 0, 3]);
  } finally {
    await pool.end();
    if (previousUrl === undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL = previousUrl;
    await admin.query('DROP DATABASE ' + database);
    await admin.end();
  }
});
