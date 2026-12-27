import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { dispatchAutomation } from '@/storage/database/dispatchAutomation';
import { POST } from './route';

const localOrigin = 'http://localhost:5001';
const remoteOrigin = 'http://192.168.31.220:5002';
const jobId = randomUUID();
const lease = 'l'.repeat(32);

function jsonRequest(body: object, origin = localOrigin) {
  return POST(new NextRequest(origin + '/api/dispatch/automation/worker', {
    method: 'POST',
    headers: {authorization:'Bearer '+process.env.DISPATCH_WORKER_TOKEN,'content-type':'application/json'},
    body: JSON.stringify(body),
  }));
}

test('development pilot routes require the local dev host and a matching scoped lease', async t => {
  const originalEnv = {...process.env};
  t.after(() => { process.env = originalEnv; });
  Object.assign(process.env, {
    NODE_ENV:'development', DISPATCH_WORKER_TOKEN:randomUUID(), DISPATCH_SINGLE_REVIEW:'1',
    DISPATCH_TRIAL_BUYER_ID:randomUUID(),
  });
  t.mock.method(process, 'cwd', () => '/Users/andy/.codex/worktrees/dispatch-six-20261213/projects');
  const claimed = t.mock.method(dispatchAutomation, 'claimDevelopmentPilot', async () => ({pilot:false,job:null}));
  const exact = t.mock.method(dispatchAutomation, 'claimDevelopmentPilotOrder', async () => ({pilot:true,job:null}));
  const pilotLease = t.mock.method(dispatchAutomation, 'workerOrderIsDevelopmentPilot', async () => true);

  assert.equal((await jsonRequest({action:'claimDevelopmentPilot'}, remoteOrigin)).status, 403);
  assert.equal(claimed.mock.callCount(), 0);
  assert.equal((await jsonRequest({action:'claimDevelopmentPilot'})).status, 200);
  assert.deepEqual(await (await jsonRequest({action:'claimDevelopmentPilot'})).json(), {pilot:false,job:null});

  const target = {action:'claimDevelopmentPilotOrder',orderNumber:'DPWIN4d886b592bdca7a4e325e864',jobId};
  assert.equal((await jsonRequest(target, remoteOrigin)).status, 403);
  assert.equal(exact.mock.callCount(), 0);
  const exactReply = await jsonRequest(target);
  assert.equal(exactReply.status, 200);
  assert.deepEqual(await exactReply.json(), {pilot:true,job:null});
  assert.deepEqual(exact.mock.calls[0]?.arguments, [target.orderNumber,jobId]);

  const report = {action:'station',scope:'development_pilot',platform:'windows',state:'ready',active:0,capacity:1};
  assert.equal((await jsonRequest(report, remoteOrigin)).status, 403);
  process.env.DISPATCH_SINGLE_REVIEW = '0';
  assert.equal((await jsonRequest(report)).status, 403);
  process.env.DISPATCH_SINGLE_REVIEW = '1';

  const identity = {jobId,lease};
  assert.equal((await jsonRequest({action:'brief',...identity,version:0})).status, 403);
  assert.equal((await jsonRequest({action:'brief',...identity,version:0,scope:'development_pilot'}, remoteOrigin)).status, 403);
  assert.equal(pilotLease.mock.callCount(), 2);

  const form = new FormData();
  form.set('jobId',jobId);
  form.set('lease',lease);
  form.set('kind','effect');
  form.set('file',new File([new Uint8Array([1])],'effect.png',{type:'image/png'}));
  const upload = await POST(new NextRequest(localOrigin+'/api/dispatch/automation/worker', {
    method:'POST',headers:{authorization:'Bearer '+process.env.DISPATCH_WORKER_TOKEN},body:form,
  }));
  assert.equal(upload.status,403);
  assert.equal(pilotLease.mock.callCount(), 3);
});
