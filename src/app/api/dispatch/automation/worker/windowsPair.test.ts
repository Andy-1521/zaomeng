import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { dispatchAutomation } from '@/storage/database/dispatchAutomation';
import { POST } from './route';

test('production pairing separates Windows automatic polling from Mac, development and targeted claims', async t => {
  const before = {...process.env};
  t.after(() => {process.env = before;});
  const windows = randomBytes(32).toString('hex');
  const mac = randomBytes(32).toString('hex');
  const send = (key:string, data:object) => POST(new NextRequest('https://zaomengai.icu/api/dispatch/automation/worker', {
    method:'POST', headers:{authorization:'Bearer '+key,'content-type':'application/json'}, body:JSON.stringify(data),
  }));
  const claim = t.mock.method(dispatchAutomation,'claim',async () => null);
  const archive = t.mock.method(dispatchAutomation,'archivedDeliveries',async () => []);
  const history = t.mock.method(dispatchAutomation,'artworkReferences',async () => []);
  const ordinary = {action:'claim',twoStage:true};
  const station = {...ordinary,station:'windows',singleReview:true,slots:20};
  process.env.DISPATCH_WORKER_TOKEN = mac;
  delete process.env.DISPATCH_WINDOWS_TOKEN_SHA256;
  assert.equal((await send(windows,station)).status,401);
  assert.equal((await send(mac,station)).status,200);
  const verifier = createHash('sha256').update(windows).digest('hex');
  process.env.DISPATCH_WINDOWS_TOKEN_SHA256 = verifier;
  assert.equal((await send(verifier,station)).status,401);
  assert.equal((await send(mac,station)).status,403);
  assert.equal((await send(mac,{action:'station',platform:'windows',state:'ready',capacity:1,active:0})).status,403);
  assert.equal((await send(windows,ordinary)).status,403);
  assert.equal((await send(windows,{action:'claimOrder',orderNumber:'DPdemo'})).status,403);
  assert.equal((await send(windows,{action:'claimTrial'})).status,403);
  assert.equal((await send(windows,{action:'station',scope:'trial',platform:'windows',state:'ready',capacity:1,active:0})).status,403);
  assert.equal((await send(mac,ordinary)).status,200);
  assert.equal((await send(windows,station)).status,200);
  assert.equal((await send(windows,{action:'archivedDeliveries',jobIds:['1ac12050-c853-48f6-a8b1-715663e0352d']})).status,200);
  assert.equal(archive.mock.callCount(),1);
  const lookup = {action:'artworkReferences',jobId:crypto.randomUUID(),lease:crypto.randomUUID(),jobIds:[crypto.randomUUID()]};
  assert.equal((await send(mac,lookup)).status,403);
  assert.equal((await send(windows,{...lookup,jobIds:Array(4).fill(lookup.jobIds[0])})).status,400);
  assert.equal((await send(windows,{...lookup,userId:'other'})).status,400);
  assert.deepEqual(await (await send(windows,lookup)).json(),{references:[]});
  assert.equal(history.mock.callCount(),1);
  assert.equal(claim.mock.callCount(),3);
  delete process.env.DISPATCH_WINDOWS_TOKEN_SHA256;
  assert.equal((await send(windows,station)).status,401);
});
