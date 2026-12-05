import assert from 'node:assert/strict';
import test from 'node:test';
import { marketPresetRange, marketRangeError, marketTrendToday } from './marketTrendRange';

test('presets include today in Beijing even on month, leap day, and year boundaries', () => {
  assert.equal(marketTrendToday(new Date('2024-02-29T15:59:59Z')), '2024-02-29');
  const today = marketTrendToday(new Date('2024-02-29T16:00:00Z'));
  assert.equal(today, '2024-03-01');
  assert.deepEqual(marketPresetRange('month', today), { startDate: '2024-02-01', endDate: today });
  assert.deepEqual(marketPresetRange('week', '2027-01-01'), { startDate: '2026-12-26', endDate: '2027-01-01' });
  assert.deepEqual(marketPresetRange('today', today), marketPresetRange('thisMonth', today));
});

test('range validation accepts one-day and historical ranges and rejects normalized invalid dates', () => {
  const today = '2026-12-05';
  for (const [startDate, endDate] of [['', today], ['2025-02-29', today], ['2026-2-01', today], [today, '2026-12-04'], [today, '2026-12-06']]) {
    assert.ok(marketRangeError({ startDate, endDate }, today));
  }
  assert.equal(marketRangeError({ startDate: today, endDate: today }, today), '');
  assert.equal(marketRangeError({ startDate: '2024-02-29', endDate: today }, today), '');
});
