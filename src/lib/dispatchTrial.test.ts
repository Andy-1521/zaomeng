import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { readDispatchTrial } from './dispatchTrial';

const buyerId = randomUUID();
const config = {
  DISPATCH_SINGLE_REVIEW: '1', DISPATCH_TRIAL_BUYER_ID: buyerId, DISPATCH_TRIAL_LIMIT: '5',
  DISPATCH_TRIAL_FROM: '2026-12-25T00:00:00Z', DISPATCH_TRIAL_UNTIL: '2026-12-25T04:00:00.000Z',
};
const from = Date.parse(config.DISPATCH_TRIAL_FROM);
const until = Date.parse(config.DISPATCH_TRIAL_UNTIL);

test('trial accepts only explicit single review and a live UTC window of at most four hours', () => {
  assert.deepEqual(readDispatchTrial(config, from), { buyerId, from, until, limit:5 });
  assert.deepEqual(readDispatchTrial({...config, DISPATCH_TRIAL_LIMIT:'1'}, until-1), { buyerId, from, until, limit:1 });
  for (const now of [from-1, until, NaN]) assert.equal(readDispatchTrial(config,now),null);
  for (const [field, values] of Object.entries({
    DISPATCH_SINGLE_REVIEW: ['0','true'], DISPATCH_TRIAL_BUYER_ID: ['', 'buyer', buyerId+' '],
    DISPATCH_TRIAL_LIMIT: ['0','6','1.5','2e0','01','1 ','-1'],
    DISPATCH_TRIAL_FROM: ['2026-12-25T00:00Z','2026-12-25T00:00:00.0Z','2026-12-25T00:00:00+00:00', 'invalid'],
    DISPATCH_TRIAL_UNTIL: ['2026-12-25T04:00:00.001Z',config.DISPATCH_TRIAL_FROM],
  })) {
    for (const value of values) assert.equal(readDispatchTrial({...config,[field]:value},from),null,field+'='+value);
  }
  assert.equal(readDispatchTrial({...config, DISPATCH_TRIAL_FROM:'2026-02-29T00:00:00Z',
    DISPATCH_TRIAL_UNTIL:'2026-03-01T03:00:00Z'}, Date.parse('2026-03-01T01:00:00Z')),null);
});
