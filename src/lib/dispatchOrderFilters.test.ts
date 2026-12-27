import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchDay, matchesDispatchFilters, readDispatchFilters, writeDispatchFilters } from './dispatchOrderFilters';
import { getDispatchHallFilter } from './dispatchPermissions';
import { getDispatchCounts } from './dispatchOrderGroup';

test('dispatch calendar includes the whole last day and distinguishes submission from delivery', () => {
  const filter = readDispatchFilters(new URLSearchParams('from=2026-12-19&to=2026-12-20'));
  const row = { orderNumber:'DP-123', title:'星光小径', createdAt:'2026-12-18T16:00:00Z', deliveredAt:'2026-12-20 16:00:00' };
  assert.equal(matchesDispatchFilters(row, filter), true);
  assert.equal(matchesDispatchFilters({...row, createdAt:'2026-12-18T15:59:59.999Z'}, filter), false);
  assert.equal(matchesDispatchFilters(row, {...filter, by:'delivery'}), false);
  assert.equal(matchesDispatchFilters({...row, deliveredAt:'2026-12-20 15:59:59.999'}, {...filter, by:'delivery'}), true);
  assert.equal(matchesDispatchFilters({...row, deliveredAt:null}, {...filter, by:'delivery'}), false);
  assert.equal(dispatchDay(Date.parse(row.createdAt)), filter.from);
  assert.equal(dispatchDay(Date.parse(row.createdAt), -1), '2026-12-18');
});

test('filters survive URL changes, ignore invalid dates and preserve the order deep link', () => {
  const params = new URLSearchParams('q=dp&view=hall&order=123&from=2026-02-29&to=2026-03-02');
  const filter = readDispatchFilters(params);
  assert.equal(filter.from, '');
  const row = {orderNumber:'DP1', title:'星光', createdAt:'', deliveredAt:null};
  assert.equal(matchesDispatchFilters(row, filter), true);
  assert.equal(matchesDispatchFilters(row, {...filter, q:'晴晴'}), false);
  assert.equal(matchesDispatchFilters(row, {...filter, q:'晴晴'}, ['晴晴']), true);
  writeDispatchFilters(params, {...filter, q:'', from:'2026-12-19', to:'2026-12-20', by:'delivery'});
  assert.deepEqual(readDispatchFilters(params), {q:'', from:'2026-12-19', to:'2026-12-20', by:'delivery'});
  writeDispatchFilters(params, {...filter, q:''});
  assert.equal(params.toString(), 'view=hall&order=123');
});

test('overlapping desk tasks do not inflate the size of the queue or change buyer confirmation counts', () => {
  const counts = getDispatchCounts([{category:'aftersale', total:2, artwork:1, reply:2, intervention:1}, {category:'delivered', total:3, resolved:1}]);
  assert.deepEqual([counts.all, counts.review, counts.artwork, counts.reply, counts.intervention, counts.resolved], [5,3,1,2,1,1]);
  for (const status of ['producing','artwork','reply','intervention','resolved']) {
    assert.equal(getDispatchHallFilter(true, status), status);
    assert.equal(getDispatchHallFilter(false, status), 'all');
  }
});

test('hall separates artwork ready for initial review from production without subtracting repairs', () => {
  const counts = getDispatchCounts([{category:'in_progress', total:5, artwork:2}, {category:'aftersale', total:2, artwork:1}]);
  assert.deepEqual([counts.all, counts.in_progress, counts.producing, counts.artwork], [7,5,3,3]);
  assert.equal(getDispatchHallFilter(true,'in_progress'), 'in_progress');
});
