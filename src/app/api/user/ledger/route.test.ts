import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { getMysqlPool } from '@/storage/database/client';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { GET } from './route';

// Exercise the read-only SQL against a deterministic fixture with tied timestamps.
test('redemption history pages include only the user\'s vouchers, exchanges and online recharges, once per order', async (t) => {
  const { DatabaseSync } = await import('node:' + 'sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE transactions (id TEXT, order_number TEXT, user_id TEXT, tool_page TEXT, status TEXT, created_at TEXT, actual_points INTEGER, points INTEGER, description TEXT);
    CREATE TABLE recharge_codes (id TEXT, redeemed_by TEXT, transaction_id TEXT);
    CREATE TABLE diamond_entries (user_id TEXT, kind TEXT, reference_id TEXT, ordinary_delta INTEGER, vip_delta INTEGER);
  `);
  const transaction = db.prepare("INSERT INTO transactions VALUES (?, ?, ?, '积分充值', '成功', '2026-12-01T09:00:00Z', ?, 400, '微信支付充值 10 元')");
  for (let i = 0; i < 52; i++) {
    const id = 'p' + String(i).padStart(3, '0');
    transaction.run(id, 'REDEEM' + i, 'buyer', 40);
    db.prepare('INSERT INTO recharge_codes VALUES (?, ?, ?)').run('c' + i, 'buyer', id);
  }
  transaction.run('d1', 'REDEEMdiamond', 'buyer', 0);
  transaction.run('e1', 'EXone', 'buyer', 80);
  transaction.run('pay', 'RConline', 'buyer', 400);
  transaction.run('pending', 'RCwaiting', 'buyer', 0);
  transaction.run('failed', 'RCfailed', 'buyer', 0);
  db.exec("UPDATE transactions SET status='待支付' WHERE id='pending'");
  db.exec("UPDATE transactions SET status='失败' WHERE id='failed'");
  transaction.run('foreign', 'REDEEMforeign', 'other', 1000);
  db.exec(`INSERT INTO recharge_codes VALUES ('vip-code-id', 'buyer', 'd1');
    INSERT INTO diamond_entries VALUES ('buyer', 'redeem', 'vip-code-id', 0, 50000), ('buyer', 'exchange', 'one', -160, -40),
    ('buyer', 'market-buy', 'one', 0, -180), ('other', 'exchange', 'one', -2500, 0)`);
  process.env.MYSQL_URL ||= 'mysql://localhost/ledger_test';
  const pool = await getMysqlPool();
  t.mock.method(pool, 'query', (sql: string, values: string[]) =>
    [db.prepare(String(sql).replaceAll('COLLATE utf8mb4_unicode_ci', 'COLLATE NOCASE')).all(...values)]);
  const cookie = 'user=' + createAuthCookieValue({ id: 'buyer' });
  async function load(cursor?: string) {
    const url = new URL('http://localhost/api/user/ledger?wallet=redemptions');
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await GET(new NextRequest(url, { headers: { cookie } }));
    assert.equal(response.status, 200);
    return response.json();
  }
  const first = await load();
  const last = await load(first.nextCursor);
  const records = [...first.data, ...last.data];
  assert.equal(first.data.length, 50);
  assert.equal(last.nextCursor, null);
  assert.equal(new Set(records.map(row => row.id)).size, 57);
  assert.equal(records.filter(row => row.description === '积分码兑换').length, 52);
  assert.equal(records.find(row => row.id === 'pay').status, '已到账');
  for (const id of ['pending', 'failed']) {
    const record = records.find(row => row.id === id);
    assert.equal(record.delta, 0);
    assert.equal(record.orderPoints, 400);
    assert.equal(record.status, id === 'pending' ? '待支付' : '失败');
  }
  assert.equal(records.filter(row => row.description === '钻石换积分').length, 1);
  assert.equal(records.find(row => row.id === 'e1').delta, 80);
  assert.deepEqual(records.find(row => row.id === 'e1').pockets, { ordinary: -160, vip: -40 });
  assert.deepEqual(records.find(row => row.id === 'd1').pockets, { ordinary: 0, vip: 50000 });
});

test('diamond SQL resolves owned business orders and keeps admin and unmatched references private across pages', async t => {
  const { DatabaseSync } = await import('node:' + 'sqlite');
  const { createHash } = await import('node:crypto');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('SHA2', (value: string, _bits: number) => createHash('sha256').update(value).digest('hex'));
  db.exec(`
    CREATE TABLE transactions (id TEXT, order_number TEXT, user_id TEXT, tool_page TEXT);
    CREATE TABLE dispatch_orders (id TEXT, order_number TEXT, user_id TEXT);
    CREATE TABLE market_purchases (order_number TEXT, buyer_id TEXT, seller_id TEXT);
    CREATE TABLE recharge_codes (id TEXT, redeemed_by TEXT, transaction_id TEXT);
    CREATE TABLE diamond_entries (user_id TEXT, kind TEXT, reference_id TEXT, ordinary_delta INTEGER, vip_delta INTEGER, list_cents INTEGER, created_at TEXT);
    INSERT INTO dispatch_orders VALUES ('detail1', 'DPfirst', 'u'), ('detail2', 'DPsecond', 'u'), ('foreign', 'DPforeign', 'v');
    INSERT INTO market_purchases VALUES ('MKTbuyer', 'u', 'v'), ('MKTseller', 'v', 'u');
    INSERT INTO recharge_codes VALUES ('voucher-id', 'u', 'receipt1');
    INSERT INTO transactions VALUES ('receipt1', 'REDEEMnumber', 'u', '积分充值'), ('receipt2', 'EXconversion', 'u', '积分充值');
  `);
  const post = db.prepare("INSERT INTO diamond_entries VALUES ('u', ?, ?, ?, 0, 100, '2026-12-01T00:00:00Z')");
  for (const [kind, reference] of [
    ['dispatch','DPfirst'], ['dispatch','second'], ['dispatch','foreign'], ['market-buy','MKTbuyer'], ['market-sale','MKTseller'],
    ['market-sale','MKTbuyer'], ['redeem','voucher-id'], ['exchange','conversion'],
  ]) post.run(kind,reference,100);
  for (let i=0; i<50; i++) post.run('admin-adjust', 'private-admin-key-' + i,100);
  process.env.MYSQL_URL ||= 'mysql://localhost/ledger_test';
  t.mock.method(await getMysqlPool(), 'query', (sql: string, values: string[]) =>
    [db.prepare(sql.replaceAll('COLLATE utf8mb4_unicode_ci','COLLATE NOCASE')).all(...values)]);
  async function read(cursor = '') {
    const response = await GET(new NextRequest('http://localhost/api/user/ledger?wallet=diamonds&cursor=' + cursor, {
      headers: { cookie: 'user=' + createAuthCookieValue({ id: 'u' }) },
    }));
    assert.equal(response.status, 200);
    return response.json();
  }
  const first = await read();
  const second = await read(first.nextCursor);
  const all = [...first.data, ...second.data];
  assert.equal(all.length,58);
  assert.equal(new Set(all.map(entry => entry.id)).size,58);
  assert.equal(all.find(row => row.reference === 'DPfirst').orderHref, '/dispatch?view=mine&order=detail1');
  assert.equal(all.find(row => row.reference === 'DPsecond').orderHref, '/dispatch?view=mine&order=detail2');
  assert.deepEqual(all.map(row => row.reference).filter(Boolean).sort(), ['DPfirst','DPsecond','EXconversion','MKTbuyer','MKTseller','REDEEMnumber']);
  assert.equal(JSON.stringify(all).includes('private-admin-key'), false);
  assert.equal(JSON.stringify(all).includes('foreign'), false);
});
