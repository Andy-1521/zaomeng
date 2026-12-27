import assert from 'node:assert/strict';
import test from 'node:test';
import { compareReviewEvents, reviewRounds, withdrawnRepair } from './dispatchReviewRounds';

test('withdrawals follow the original automatic dispatch across notes but never cross a later phase', () => {
  const work = [
    {version:6,ticketNo:1,clientId:'auto-first'},
    {version:10,ticketNo:1,clientId:'manual'},
    {version:13,ticketNo:2,clientId:'auto-second'},
    {version:17,ticketNo:null,clientId:'old-brief'},
  ];
  const withdrawal = (version:number,kind='buyer') => withdrawnRepair(work,{version,kind})?.version;
  assert.equal(withdrawal(4),undefined);
  assert.equal(withdrawal(6,'supplement'),undefined);
  assert.equal(withdrawal(8),6);
  assert.equal(withdrawal(10),undefined);
  assert.equal(withdrawal(14),13);
  assert.equal(withdrawal(18),undefined);
});

test('review count follows real submissions within each ticket, not versions or public deliveries', () => {
  const drafts = [{version:3}, {version:5}, {version:7}, {version:10}, {version:11},
    {version:14, checks:{supersededBeforeReview:true}}, {version:16}, {version:17}];
  const rounds = reviewRounds(drafts, [{ticketNo:5, version:13}, {ticketNo:2, version:7}]);
  assert.deepEqual([...rounds.submissions], [[3,1],[5,2],[7,1],[10,2],[11,3],[16,1],[17,2]]);
  assert.deepEqual([...rounds.counts], [[0,2],[7,3],[13,2]]);
  assert.equal(rounds.phaseAt(5), undefined);
  assert.equal(rounds.phaseAt(7)?.ticketNo, 2);
  assert.equal(rounds.phaseAt(12)?.ticketNo, 2);
  assert.equal(rounds.phaseAt(17)?.ticketNo, 5);
});

test('request precedes same-version draft and decision, reassignment follows delivery', () => {
  const events = (['draft','approval','reassign','request'] as const).map(kind => ({kind,version:4}));
  assert.deepEqual(events.sort(compareReviewEvents).map(event => event.kind), ['request','draft','approval','reassign']);
});

test('post-delivery handoffs belong to the next brief, not to the already approved draft', () => {
  const work = [{version:4,ticketNo:1}, {version:10,ticketNo:3}];
  const {phaseId} = reviewRounds([{version:6},{version:12}],work,[{version:2},{version:6},{version:12}]);
  assert.equal(phaseId({kind:'reassign',version:1}), '0');
  assert.equal(phaseId({kind:'reassign',version:2}), '4');
  assert.equal(phaseId({kind:'reassign',version:4}), '4');
  assert.equal(phaseId({kind:'draft',version:6}), '4');
  assert.equal(phaseId({kind:'approval',version:6}), '4');
  assert.equal(phaseId({kind:'reassign',version:6}), '10');
  assert.equal(phaseId({kind:'reassign',version:7}), '10');
  assert.equal(phaseId({kind:'reassign',version:11}), '10');
  assert.equal(phaseId({kind:'reassign',version:12}), 'unassigned');
  assert.equal(reviewRounds([],work).phaseId({kind:'reassign',version:9}), '10');
});
