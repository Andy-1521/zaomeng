import assert from 'node:assert/strict';
import test from 'node:test';
import { describeAutoClaimActivity, isWindowsReady, type StationActivity, stationIssues } from './dispatchAutoClaimStatus';

test('missing or expired evidence is unknown, not a claim worker or an empty history', () => {
  assert.equal(describeAutoClaimActivity(undefined, 0), null);
  assert.equal(describeAutoClaimActivity({}, 0), null);
  assert.equal(describeAutoClaimActivity({ ordinaryPollAgeMs: 0 }, 90_000), null);
  assert.equal(describeAutoClaimActivity({ ordinaryPollAgeMs: 0 }, -1), null);
  assert.deepEqual(describeAutoClaimActivity({ ordinaryPollAgeMs: null }, 0), {
    ordinary: '未见轮询', trial: '未知', leased: false,
  });
  assert.deepEqual(describeAutoClaimActivity({ ordinaryPollAgeMs: -1, trialPollAgeMs: NaN }, 0), {
    ordinary: '未知', trial: '未知', leased: false,
  });
});

test('a trial poll and a valid lease never imply an ordinary poll', () => {
  const activity = { ordinaryPollAgeMs: 7_200_000, trialPollAgeMs: 89_000, leaseRemainingMs: 1_000 };
  assert.deepEqual(describeAutoClaimActivity(activity, 500), {
    ordinary: '2小时未轮询', trial: '近90秒有轮询', leased: true,
  });
  assert.deepEqual(describeAutoClaimActivity(activity, 1_000), {
    ordinary: '2小时未轮询', trial: '近90秒有轮询', leased: false,
  });
  assert.deepEqual(describeAutoClaimActivity(activity, 2_000), {
    ordinary: '2小时未轮询', trial: '91秒未轮询', leased: false,
  });
});

test('ordinary and trial polls can both be recent or independently stale', () => {
  assert.deepEqual(describeAutoClaimActivity({ ordinaryPollAgeMs: 0, trialPollAgeMs: 0 }, 0), {
    ordinary: '近90秒有轮询', trial: '近90秒有轮询', leased: false,
  });
  assert.deepEqual(describeAutoClaimActivity({ ordinaryPollAgeMs: 180_000, trialPollAgeMs: 86_400_000 }, 0), {
    ordinary: '3分钟未轮询', trial: '1天未轮询', leased: false,
  });
});

const busy: StationActivity = { platform: 'windows', state: 'busy', active: 3, capacity: 10, ageMs: 85_000 };

test('trial load is visible but no trial heartbeat can make ordinary Windows takeover ready', () => {
  const trial: StationActivity = { ...busy, scope: 'trial', active: 1, capacity: 1 };
  const sample = describeAutoClaimActivity({ owner: 'legacy', station: trial }, 0);
  assert.equal(sample?.station?.label, 'Windows 试单画师在线');
  assert.equal(sample?.station?.load, '在制 1/1');
  assert.equal(sample?.control, undefined);
  assert.equal(describeAutoClaimActivity({ station: trial }, 5_000)?.station?.label, 'Windows 试单画师离线 · 90秒前上报');
  for (const state of ['ready','stopped'] as const) {
    const station = { ...trial, state, active: 0 };
    assert.equal(isWindowsReady(station), false);
    assert.equal(describeAutoClaimActivity({ owner: 'legacy', station }, 0)?.control, undefined);
    const paused = describeAutoClaimActivity({ owner: 'paused', station }, 0);
    assert.equal(paused?.station?.label, state === 'ready' ? 'Windows 试单画师在线' : 'Windows 试单画师已停止');
    assert.equal(paused?.control?.windowsReady, false);
  }
});

test('development pilot status stays distinct from ordinary Windows readiness', () => {
  const pilot: StationActivity = { ...busy, scope: 'development_pilot', state: 'ready', active: 0, capacity: 1 };
  assert.equal(describeAutoClaimActivity({ owner: 'legacy', station: pilot }, 0)?.station?.label, 'Windows 开发试点在线');
  assert.equal(isWindowsReady(pilot), false);
  assert.equal(describeAutoClaimActivity({ owner: 'legacy', station: pilot }, 0)?.control, undefined);
  const ready = { owner: 'paused' as const, station: pilot, pilotReady: true };
  assert.equal(describeAutoClaimActivity(ready, 0)?.control?.windowsReady, true);
  assert.equal(describeAutoClaimActivity(ready, 5_000)?.control?.windowsReady, false);
  assert.equal(describeAutoClaimActivity({...ready,pilotReady:false},0)?.control?.windowsReady, false);
  assert.equal(describeAutoClaimActivity({...ready,station:{...pilot,state:'busy'}},0)?.control?.windowsReady, false);
});

test('station evidence is independent of ordinary polls, trial polls and valid site leases', () => {
  assert.equal(describeAutoClaimActivity({ station: null }, 0)?.station?.label, 'Windows 画师未上报');
  const sample = { station: busy, ordinaryPollAgeMs: 0, trialPollAgeMs: 0, leaseRemainingMs: 100_000 };
  const fresh = describeAutoClaimActivity(sample, 4_999);
  assert.equal(fresh?.station?.label, 'Windows 画师在线');
  assert.equal(fresh?.station?.load, '在制 3/10');
  const stale = describeAutoClaimActivity(sample, 5_000);
  assert.equal(stale?.station?.label, 'Windows 画师离线 · 90秒前上报');
  assert.equal(stale?.station?.load, undefined);
  assert.equal(stale?.leased, true);
  assert.equal(describeAutoClaimActivity(sample, 90_000), null);
});

test('paused and draining workers can still be online with outstanding work', () => {
  for (const state of stationIssues) {
    const station = { ...busy, state, lastIssue: { state, ageMs: busy.ageMs } };
    const current = describeAutoClaimActivity({ station }, 0)?.station;
    assert.equal(current?.label, 'Windows 画师在线');
    assert.equal(current?.load, '在制 3/10');
    assert.match(current?.detail ?? '', /^暂停取单：/);
    assert.equal(current?.history, undefined);
    const recovered = describeAutoClaimActivity({ station: { ...station, state: 'busy', ageMs: 1_000 } }, 35_000)?.station;
    assert.match(recovered?.history ?? '', /^最近异常：.+（2分钟前）$/);
    assert.equal(recovered?.detail, undefined);
    assert.equal(recovered?.warning, false);
  }
  assert.equal(describeAutoClaimActivity({ station: { ...busy, state: 'draining' } }, 0)?.station?.detail, '停领收尾中');
  const stopped = describeAutoClaimActivity({ station: { ...busy, state: 'stopped', active: 0 } }, 0)?.station;
  assert.equal(stopped?.label, 'Windows 画师已停止');
  assert.equal(stopped?.load, undefined);
});

test('malformed or future station samples never show online or echo raw errors', () => {
  for (const invalid of [{ ageMs: -1 }, { ageMs: NaN }, { active: 11 }, { active: -1 }, { active: 1.5 },
    { active: 0 }, { state: 'ready' }, { state: 'starting' }, { state: 'stopped' },
    { capacity: 0 }, { capacity: 21 }, { platform: 'other' }, { scope: 'other' }, { state: 'unknown-error-text' }]) {
    const station = { ...busy, ...invalid } as StationActivity;
    assert.deepEqual(describeAutoClaimActivity({ station }, 0)?.station, { label: 'Windows 画师状态未知' });
  }
  for (const lastIssue of [{ state: 'disk', ageMs: 1 }, { state: 'unexpected-text', ageMs: 100_000 }]) {
    const station = { ...busy, lastIssue } as StationActivity;
    assert.equal(describeAutoClaimActivity({ station }, 0)?.station?.history, undefined);
  }
});

test('handoff is hidden for an unmigrated site or a legacy queue with no paired station report', () => {
  assert.equal(describeAutoClaimActivity({ station: busy }, 0)?.control, undefined);
  assert.equal(describeAutoClaimActivity({ owner: 'legacy', station: null }, 0)?.control, undefined);
  assert.deepEqual(describeAutoClaimActivity({ owner: 'legacy', station: busy }, 0)?.control,
    { owner: 'legacy', windowsReady: false });
  for (const owner of ['windows', 'paused'] as const) {
    assert.deepEqual(describeAutoClaimActivity({ owner }, 0)?.control, { owner, windowsReady: false });
  }
});

test('handoff requires a fresh ready Windows station even after waiting in a confirmation dialog', () => {
  const ready = { ...busy, state: 'ready' as const, active: 0 };
  const activity = { owner: 'paused' as const, station: ready, leaseRemainingMs: 60_000 };
  assert.deepEqual(describeAutoClaimActivity(activity, 4_999)?.control, { owner: 'paused', windowsReady: true });
  assert.equal(describeAutoClaimActivity(activity, 5_000)?.control?.windowsReady, false);
  assert.equal(describeAutoClaimActivity(activity, 90_000)?.control, undefined);
  for (const station of [null, undefined, busy, { ...ready, ageMs: -1 }, { ...ready, active: 1 }]) {
    assert.equal(describeAutoClaimActivity({ ...activity, station }, 0)?.control?.windowsReady, false);
  }
  for (const state of [...stationIssues, 'starting', 'draining', 'stopped'] as const) {
    assert.equal(describeAutoClaimActivity({ ...activity, station: { ...ready, state } }, 0)?.control?.windowsReady, false);
  }
});
