import assert from 'node:assert/strict';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { queryRechargeCodeReport } from './rechargeCodeManager';

const socketPath = process.env.RECHARGE_TEST_MYSQL_SOCKET;
test('MySQL counts all 205 vouchers, searches older masked rows, and pages tied timestamps', { skip: !socketPath }, async () => {
  const db = await mysql.createConnection({ socketPath, user: 'root', database: process.env.RECHARGE_TEST_MYSQL_DATABASE || 'wallet_validation' });
  try {
    await db.query('CREATE TEMPORARY TABLE users (id VARCHAR(36) PRIMARY KEY, username VARCHAR(120), email VARCHAR(200), phone VARCHAR(20))');
    await db.query(`CREATE TEMPORARY TABLE recharge_codes (id VARCHAR(36) PRIMARY KEY, code VARCHAR(32), currency VARCHAR(16), amount_yuan INT, points INT, status VARCHAR(16), created_by VARCHAR(36), redeemed_by VARCHAR(36), transaction_id VARCHAR(36), created_at DATETIME, redeemed_at DATETIME)`);
    await db.query("INSERT INTO users VALUES ('test-user','13800138000','private@sample.test','13800138000')");
    const rows = Array.from({length:205}, (_,i) => [String(i).padStart(4,'0'), 'secret-voucher-' + String(i).padStart(4,'0'),
      i < 200 ? 'ordinary' : i < 204 ? 'vip' : 'points', i < 200 ? 6 : i < 204 ? 500 : 30,
      i === 204 ? 1200 : 0, i === 0 ? 'redeemed' : i === 204 ? 'voided' : 'unused', 'test-user', i === 0 ? 'test-user' : null, null, '2026-01-01', null]);
    await db.query('INSERT INTO recharge_codes VALUES ?', [rows]);
    const base = { status:'all' as const, keyword:'', group:'', page:1, pageSize:25 };
    await db.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    const first = await queryRechargeCodeReport(db,base);
    assert.deepEqual(first.counts,{ all:205, unused:203, redeemed:1, voided:1 });
    assert.equal(first.groups.length,3);
    assert.equal(first.data.length,25);
    assert.equal(first.total,205);
    const last = await queryRechargeCodeReport(db,{ ...base,page:99 });
    assert.equal(last.page,9);
    assert.equal(last.data.length,5);
    assert.equal(last.data.at(-1)?.code,'•••• 0000');
    for (const sensitive of ['13800138000','private@sample.test','secret-voucher-']) assert.ok(!JSON.stringify(last).includes(sensitive));
    const match = await queryRechargeCodeReport(db,{ ...base, keyword:'0000', status:'redeemed' });
    assert.equal(match.total,1);
    assert.equal(match.data[0].id,'0000');
    const filtered = await queryRechargeCodeReport(db,{ ...base, group:'vip:500', status:'unused' });
    assert.equal(filtered.total,4);
    assert.equal(filtered.counts.all,205);
    for (const query of ['13800138000', 'private@sample.test']) {
      const result = await queryRechargeCodeReport(db, { ...base, keyword:query });
      assert.equal(result.total,1);
      assert.equal(result.data[0].redeemedByEmail,'p***@sample.test');
      assert.equal(result.data[0].redeemedByName,'138****00');
    }
    await db.commit();
  } finally { await db.end(); }
});
