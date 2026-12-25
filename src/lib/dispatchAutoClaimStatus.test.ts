import assert from 'node:assert/strict';
import test from 'node:test';
import { describeAutoClaimActivity } from './dispatchAutoClaimStatus';

test('missing or expired evidence is unknown, not a claim worker or an empty history', () => {
  assert.equal(describeAutoClaimActivity(undefined, 0), null);
  assert.equal(describeAutoClaimActivity({}, 0), null);
  assert.equal(describeAutoClaimActivity({ ordinaryPollAgeMs: 0 }, 90_000), null);
  assert.equal(describeAutoClaimActivity({ ordinaryPollAgeMs: 0 }, -1), null);
  assert.deepEqual(describeAutoClaimActivity({ ordinaryPollAgeMs: null }, 0), {
    ordinary: '未见取单', trial: '未知', leased: false,
  });
  assert.deepEqual(describeAutoClaimActivity({ ordinaryPollAgeMs: -1, trialPollAgeMs: NaN }, 0), {
    ordinary: '未知', trial: '未知', leased: false,
  });
});

test('a trial poll and a valid lease never imply an ordinary poll', () => {
  const activity = { ordinaryPollAgeMs: 7_200_000, trialPollAgeMs: 89_000, leaseRemainingMs: 1_000 };
  assert.deepEqual(describeAutoClaimActivity(activity, 500), {
    ordinary: '2小时未取单', trial: '近90秒有轮询', leased: true,
  });
  assert.deepEqual(describeAutoClaimActivity(activity, 1_000), {
    ordinary: '2小时未取单', trial: '近90秒有轮询', leased: false,
  });
  assert.deepEqual(describeAutoClaimActivity(activity, 2_000), {
    ordinary: '2小时未取单', trial: '91秒未取单', leased: false,
  });
});

test('ordinary and trial polls can both be recent or independently stale', () => {
  assert.deepEqual(describeAutoClaimActivity({ ordinaryPollAgeMs: 0, trialPollAgeMs: 0 }, 0), {
    ordinary: '近90秒有轮询', trial: '近90秒有轮询', leased: false,
  });
  assert.deepEqual(describeAutoClaimActivity({ ordinaryPollAgeMs: 180_000, trialPollAgeMs: 86_400_000 }, 0), {
    ordinary: '3分钟未取单', trial: '1天未取单', leased: false,
  });
});
