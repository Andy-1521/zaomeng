import assert from 'node:assert/strict';
import test from 'node:test';
import { automationSettings } from './shared/dispatchAutomationSchema';

test('ordinary and trial polls have separate nullable millisecond timestamps', () => {
  assert.equal(automationSettings.lastPollAt.name, 'worker_poll_at');
  assert.equal(automationSettings.trialPollAt?.name, 'trial_poll_at');
  assert.equal(automationSettings.trialPollAt.notNull, false);
  assert.equal(automationSettings.trialPollAt.getSQLType(), 'datetime(3)');
});
