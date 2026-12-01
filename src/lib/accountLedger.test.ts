import assert from 'node:assert/strict';
import test from 'node:test';
import { diamondEntry, pointsEntry, previewDiamondEntries, redemptionEntry, type RedemptionRow } from './accountLedger';

test('mixed diamond spending preserves the signed ordinary and VIP cents', () => {
  const entry = diamondEntry({ reference_id: 'DP1', kind: 'dispatch', ordinary_delta: -100, vip_delta: -390, list_cents: 490 });
  assert.equal(entry.delta, -490);
  assert.deepEqual(entry.pockets, { ordinary: -100, vip: -390 });
  assert.equal(entry.time, null);
});

test('VIP redemptions and downward balance adjustments retain the credited pocket and sign', () => {
  assert.equal(diamondEntry({ reference_id: '1', kind: 'redeem', ordinary_delta: 0, vip_delta: 50000, list_cents: 50000 }).delta, 50000);
  assert.equal(diamondEntry({ reference_id: '2', kind: 'admin-adjust', ordinary_delta: -200, vip_delta: 0, list_cents: 0 }).delta, -200);
});

test('points use actual net charges, historical sale income and exchange credit', () => {
  const row = { id: '1', order_number: 'M1', description: '订单', created_at: '2026-06-01', status: '成功', tool_page: '彩绘提取', actual_points: 15 };
  assert.equal(pointsEntry(row).delta, -15);
  assert.equal(pointsEntry({ ...row, status: '失败', actual_points: 0 }).delta, 0);
  assert.equal(pointsEntry({ ...row, tool_page: '图市收益' }).delta, 15);
  assert.equal(pointsEntry({ ...row, tool_page: '积分充值', actual_points: 40 }).delta, 40);
});

test('only discounted dispatch payments and market purchases report the actual VIP savings in cents', () => {
  const dispatch = { reference_id: 'DP1', kind: 'dispatch', ordinary_delta: 0, vip_delta: -441, list_cents: 490 };
  assert.equal(diamondEntry(dispatch).vipSavingsCents, 49);
  assert.equal(diamondEntry({ ...dispatch, kind: 'market-buy', list_cents: 125, vip_delta: -113 }).vipSavingsCents, 12);
  for (const row of [
    { ...dispatch, vip_delta: -490 },
    { ...dispatch, ordinary_delta: -100, vip_delta: -390 },
    { ...dispatch, ordinary_delta: -441, vip_delta: 0 },
    { ...dispatch, kind: 'market-sale', vip_delta: 0, ordinary_delta: 390 },
    { ...dispatch, kind: 'exchange' },
  ]) assert.equal(diamondEntry(row).vipSavingsCents, undefined);
});

test('voucher history preserves legacy points, VIP and ordinary credits and excludes raw voucher data', () => {
  const base = { id: 'tx1', order_number: 'REDEEM1', created_at: '2026-12-01T02:00:00Z', status: '成功', actual_points: 0, ordinary_delta: null, vip_delta: null };
  const points = redemptionEntry({ ...base, actual_points: 1200, code: 'SECRET-LEGACY-VOUCHER' } as RedemptionRow);
  assert.equal(points.description, '积分码兑换');
  assert.equal(points.delta, 1200);
  assert.equal(points.reference, base.order_number);
  assert.equal(JSON.stringify(points).includes('SECRET'), false);
  const vip = redemptionEntry({ ...base, vip_delta: 50000, ordinary_delta: 0 });
  assert.equal(vip.description, '钻石码兑换');
  assert.deepEqual(vip.pockets, { ordinary: 0, vip: 50000 });
  assert.equal(redemptionEntry({ ...base, ordinary_delta: 600, vip_delta: 0 }).delta, 600);
});

test('a single conversion receipt reports the points credited and both charged pockets', () => {
  const entry = redemptionEntry({ id: 'tx2', order_number: 'EXabc', created_at: '2026-12-01T03:00:00Z', status: '成功',
    actual_points: 80, ordinary_delta: -140, vip_delta: -60 });
  assert.equal(entry.description, '钻石换积分');
  assert.equal(entry.delta, 80);
  assert.deepEqual(entry.pockets, { ordinary: -140, vip: -60 });
});

test('dispatch references resolve only to an existing order owned by the user; administrative keys stay private', () => {
  const row = { kind: 'dispatch', reference_id: 'request-only', ordinary_delta: -590, vip_delta: 0, list_cents: 590 };
  const orders = [{ id: 'actual-detail-id', orderNumber: 'DPrequest-only', createdAt: '2026-10-01T01:02:03Z', userId: 'buyer' }];
  const [match] = previewDiamondEntries([row], orders, 'buyer');
  assert.equal(match.reference, 'DPrequest-only');
  assert.equal(match.orderHref, '/dispatch?view=mine&order=actual-detail-id');
  assert.equal(match.time, '2026-10-01T01:02:03.000Z');
  assert.equal(previewDiamondEntries([row], orders, 'other')[0].reference, null);
  assert.equal(diamondEntry(row).reference, null);
  const admin = diamondEntry({ ...row, kind: 'admin-adjust', reference_id: 'ordinaryCents:internal-uuid' });
  assert.equal(JSON.stringify(admin).includes('internal-uuid'), false);
  assert.equal(admin.reference, null);
});

test('points record distinguishes a pending payment, a prepaid task and a settled balance', () => {
  const base = { id: 'tx', order_number: 'RC123', description: '充值', created_at: '2026-12-01', status: '待支付', tool_page: '积分充值', actual_points: 0, points: 400, remaining_points: 80 };
  const pending = pointsEntry(base);
  assert.equal(pending.delta, 0);
  assert.equal(pending.status, '待支付');
  assert.equal(pending.remainingPoints, undefined);
  const paid = pointsEntry({ ...base, actual_points: 400, status: '成功', remaining_points: 480 });
  assert.deepEqual([paid.status, paid.delta, paid.remainingPoints], ['已到账', 400, 480]);
  const prepaid = pointsEntry({ ...base, tool_page: '彩绘提取', actual_points: 15, status: '处理中', remaining_points: 65 });
  assert.deepEqual([prepaid.status, prepaid.delta, prepaid.remainingPoints], ['任务处理中', -15, 65]);
});
