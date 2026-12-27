import assert from 'node:assert/strict';
import test from 'node:test';
import { ticketProgressFor, ticketProgressLabel } from './dispatchTicketProgress';

const job = {ticketNo: 3, mode:'automation' as const, status:'processing', liveLease:true,
  manualStarted:false, workerStage:'verify', reviewCount:2};

test('ticket progress requires a current claim and never exposes job internals', () => {
  assert.deepEqual(ticketProgressFor(job), {ticketNo:3, stage:'working', reviewCount:2});
  assert.equal(ticketProgressFor({...job,ticketNo:null}), null);
  for (const status of ['closed','approved','unknown']) assert.equal(ticketProgressFor({...job,status}), null);
  assert.equal(ticketProgressFor({...job,status:'queued'})?.stage, 'assigned');
  assert.equal(ticketProgressFor({...job,status:'review',liveLease:false})?.stage, 'review');
  for (const changes of [{liveLease:false},{status:'failed'},{workerStage:'reconnecting'},{workerStage:'capacity_wait'}]) {
    assert.equal(ticketProgressFor({...job,...changes})?.stage,'paused');
  }
});

test('manual artist acknowledgement survives no heartbeat, but a return resets the visible claim', () => {
  const manual = {...job,mode:'manual' as const,liveLease:false,manualStarted:true};
  assert.equal(ticketProgressLabel(ticketProgressFor(manual)!), '画师已接手');
  assert.equal(ticketProgressFor({...manual,manualStarted:false})?.stage,'paused');
  assert.equal(ticketProgressLabel(ticketProgressFor({...manual,status:'queued'})!), '待画师接手');
});
