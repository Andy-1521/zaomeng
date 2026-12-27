import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { readDevelopmentPilot, readDispatchTrial, residentBuyer } from './dispatchTrial';

const buyerId = randomUUID();
const config = {
  DISPATCH_SINGLE_REVIEW: '1', DISPATCH_TRIAL_BUYER_ID: buyerId, DISPATCH_TRIAL_LIMIT: '5',
  DISPATCH_TRIAL_FROM: '2026-12-25T00:00:00Z', DISPATCH_TRIAL_UNTIL: '2026-12-25T04:00:00.000Z',
};
const from = Date.parse(config.DISPATCH_TRIAL_FROM);
const until = Date.parse(config.DISPATCH_TRIAL_UNTIL);

test('resident mode only accepts a dedicated local socket, buyer and single-review database', () => {
  const socket = encodeURIComponent(`/tmp/nonexistent-${randomUUID()}/ZaomengDev5001/WindowsResident/db.sock`);
  const url = `mysql://win_resident@localhost/zaomeng_win_resident_01?socketPath=${socket}`;
  const env = { DISPATCH_SINGLE_REVIEW:'1', DISPATCH_RESIDENT_TEST:'1', DISPATCH_RESIDENT_BUYER:buyerId,
    DISPATCH_RESIDENT_FROM:config.DISPATCH_TRIAL_FROM, MYSQL_URL:url };
  assert.equal(residentBuyer({}), null);
  assert.equal(residentBuyer({DISPATCH_SINGLE_REVIEW:'1',MYSQL_URL:url}), null);
  assert.equal(residentBuyer(env), buyerId);
  assert.equal(residentBuyer({...env, DISPATCH_RESIDENT_FROM:'2026-12-26T20:30:00.000Z'}), buyerId);
  assert.throws(() => residentBuyer({DISPATCH_RESIDENT_FROM:env.DISPATCH_RESIDENT_FROM}), /常驻验收站配置不符/);
  for (const [field, values] of Object.entries({
    DISPATCH_SINGLE_REVIEW:[undefined,'0'], DISPATCH_RESIDENT_TEST:[undefined,'0','true'],
    DISPATCH_RESIDENT_BUYER:[undefined,'','buyer','local-user-'+buyerId,buyerId+' '],
    DISPATCH_RESIDENT_FROM:[undefined,'','invalid','2026-02-29T00:00:00Z','2026-12-25T00:00:00+08:00'],
    MYSQL_URL:[undefined,'invalid',url.replace('mysql:', 'http:'),url.replace('@localhost','@example.invalid'),
      url.replace('@localhost','@localhost:3306'),url.replace('win_resident@','root@'),
      url.replace('_01?', '_02?'),url.replace('db.sock','other.sock'),url.split('?')[0],
      `${url}&socketPath=${socket}`, `${url}&database=other`],
  })) {
    for (const value of values) assert.throws(() => residentBuyer({...env,[field]:value}), /常驻验收站配置不符/, field);
  }
});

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

test('guided trial is a single two-stage order on the fixed development workspace for at most two hours', t => {
  const original = {...process.env};
  t.after(() => { process.env = original; });
  Object.assign(process.env, {NODE_ENV:'development'});
  let cwd = '/Users/andy/.codex/worktrees/dispatch-six-20261213/projects';
  t.mock.method(process, 'cwd', () => cwd);
  const guided = {...config, DISPATCH_TRIAL_GUIDED:'1', DISPATCH_SINGLE_REVIEW:'0', DISPATCH_TRIAL_LIMIT:'1',
    DISPATCH_TRIAL_UNTIL:'2026-12-25T02:00:00.000Z'};
  const end = Date.parse(guided.DISPATCH_TRIAL_UNTIL);
  for (const now of [from, end-1]) {
    assert.deepEqual(readDispatchTrial(guided, now), {buyerId,from,until:end,limit:1,guided:true});
  }
  const backlogId = randomUUID();
  const previewBuyer = `local-user-${buyerId}`;
  const backlog = {...guided, DISPATCH_TRIAL_BUYER_ID:previewBuyer, DISPATCH_TRIAL_GUIDED_BACKLOG_ID:backlogId};
  assert.deepEqual(readDispatchTrial(backlog,from), {buyerId:previewBuyer,from,until:end,limit:1,guided:true,backlogId});
  assert.deepEqual(readDispatchTrial({...guided, DISPATCH_TRIAL_BUYER_ID:previewBuyer},from),
    {buyerId:previewBuyer,from,until:end,limit:1,guided:true});
  assert.equal(readDispatchTrial({...config, DISPATCH_TRIAL_BUYER_ID:previewBuyer},from),null);
  assert.equal(readDispatchTrial({...config, DISPATCH_TRIAL_GUIDED_BACKLOG_ID:backlogId},from),null);
  for (const bad of ['', 'not-uuid', `local-user-${backlogId}`, `${backlogId} `]) {
    assert.equal(readDispatchTrial({...guided, DISPATCH_TRIAL_GUIDED_BACKLOG_ID:bad},from),null);
    assert.equal(readDispatchTrial({...backlog, DISPATCH_TRIAL_BUYER_ID:'local-user-'+bad},from),null);
  }
  assert.equal(readDispatchTrial(backlog,end),null);
  for (const now of [from-1,end,NaN]) assert.equal(readDispatchTrial(guided,now), null);
  for (const overrides of [
    {DISPATCH_TRIAL_GUIDED:undefined}, {DISPATCH_TRIAL_GUIDED:'0'}, {DISPATCH_TRIAL_GUIDED:'true'},
    {DISPATCH_SINGLE_REVIEW:'1'}, {DISPATCH_SINGLE_REVIEW:undefined}, {DISPATCH_TRIAL_LIMIT:'2'},
    {DISPATCH_TRIAL_UNTIL:'2026-12-25T02:00:00.001Z'}, {DISPATCH_TRIAL_FROM:'2026-12-25T00:00:00+00:00'},
    {DISPATCH_TRIAL_BUYER_ID:'bad'},
  ]) assert.equal(readDispatchTrial({...guided,...overrides}, from), null);
  for (const NODE_ENV of ['test','production','']) {
    Object.assign(process.env,{NODE_ENV});
    assert.equal(readDispatchTrial(guided,from),null);
  }
  Object.assign(process.env,{NODE_ENV:'development'});
  for (cwd of ['/tmp/zm-orders.test/preview5001.test', '/home/ubuntu/zaomeng', '/Users/andy/.codex/worktrees/other/projects']) {
    assert.equal(readDispatchTrial(guided,from),null);
  }
});

test('development pilot config is limited to a local non-production single-review workspace', t => {
  const originalNodeEnv = process.env.NODE_ENV;
  const mutableEnv = process.env as Record<string,string | undefined>;
  t.after(() => { mutableEnv.NODE_ENV = originalNodeEnv; });
  mutableEnv.NODE_ENV = 'development';
  let cwd = '/Users/andy/.codex/worktrees/dispatch-six-20261213/projects';
  t.mock.method(process, 'cwd', () => cwd);
  assert.deepEqual(readDevelopmentPilot({DISPATCH_SINGLE_REVIEW:'1',DISPATCH_TRIAL_BUYER_ID:buyerId}), {buyerId});
  cwd = '/tmp/zm-orders.acceptance/preview5001.123';
  assert.deepEqual(readDevelopmentPilot({DISPATCH_SINGLE_REVIEW:'1',DISPATCH_TRIAL_BUYER_ID:buyerId}), {buyerId});
  assert.equal(readDevelopmentPilot({DISPATCH_SINGLE_REVIEW:'0',DISPATCH_TRIAL_BUYER_ID:buyerId}), null);
  assert.equal(readDevelopmentPilot({DISPATCH_SINGLE_REVIEW:'1',DISPATCH_TRIAL_BUYER_ID:'invalid'}), null);
  mutableEnv.NODE_ENV = 'production';
  assert.equal(readDevelopmentPilot({DISPATCH_SINGLE_REVIEW:'1',DISPATCH_TRIAL_BUYER_ID:buyerId}), null);
  mutableEnv.NODE_ENV = 'development';
  cwd = '/home/ubuntu/zaomeng';
  assert.equal(readDevelopmentPilot({DISPATCH_SINGLE_REVIEW:'1',DISPATCH_TRIAL_BUYER_ID:buyerId}), null);
});
