import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { writePsdBuffer } from 'ag-psd';
import OSS from 'ali-oss';
import mysql from 'mysql2/promise';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import type { TicketReview } from '@/lib/dispatchTicketProgress';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;

test('one manual order goes from buyer upload through two rounds of after-sale review to receipt', {skip: !socketPath}, async t => {
  const database = 'dispatch_manual_flow_' + randomUUID().replaceAll('-', '');
  const root = await mysql.createConnection({socketPath, user:'root'});
  t.after(async () => {
    try { await root.query(`DROP DATABASE IF EXISTS ${database}`); } finally { await root.end(); }
  });
  await root.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const env = {
    MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
    AUTH_COOKIE_SECRET:randomUUID(), ALIYUN_OSS_ACCESS_KEY_ID:'fixture', ALIYUN_OSS_ACCESS_KEY_SECRET:'fixture',
    ALIYUN_OSS_REGION:'oss-cn-hangzhou', ALIYUN_OSS_BUCKET:'dispatch-fixture',
  };
  const previous = {...process.env};
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  // Exercise the normal upload, validation and signing paths without contacting OSS.
  const files = new Map<string,Buffer>();
  const storage = OSS.prototype as unknown as {put:(key:string,bytes:Buffer)=>Promise<unknown>; head:(key:string)=>Promise<unknown>};
  t.mock.method(storage, 'put', async (key:string,bytes:Buffer) => {files.set(key,bytes); return {};});
  t.mock.method(storage, 'head', async (key:string) => {assert.ok(files.has(key)); return {};});
  t.mock.method(globalThis, 'fetch', async (input:string) => {
    const bytes = files.get(new URL(input).pathname.slice(1));
    assert.ok(bytes);
    return new Response(new Uint8Array(bytes));
  });
  const {getMysqlPool} = await import('@/storage/database/client');
  const pool = await getMysqlPool();
  t.after(async () => {await pool.end();});
  await (await import('@/storage/database/init-db')).initializeDatabase();
  const buyer = randomUUID(), artist = randomUUID(), staff = randomUUID();
  await pool.execute(`INSERT INTO users(id,username,password,is_designer,is_reviewer,ordinary_cents) VALUES
    (?,'买家','fixture',0,0,1000),(?,'手动画师','fixture',1,0,0),(?,'接待','fixture',0,1,0)`, [buyer,artist,staff]);

  const {createAuthCookieValue} = await import('@/lib/serverAuth');
  const upload = await import('@/app/api/upload/file/route');
  const orders = await import('@/app/api/dispatch/orders/route');
  const assignment = await import('@/app/api/admin/dispatch-orders/route');
  const work = await import('@/app/api/dispatch/orders/[id]/after-sale-work/route');
  const start = await import('@/app/api/dispatch/orders/[id]/after-sale-work/start/route');
  const drafts = await import('@/app/api/dispatch/orders/[id]/after-sale-work/manual-draft/route');
  const revision = await import('@/app/api/dispatch/orders/[id]/revision/route');
  const reviews = await import('./route');
  const receipt = await import('@/app/api/dispatch/orders/[id]/confirm/route');
  const effect = await import('@/app/api/dispatch/orders/[id]/approved-effect/route');
  const source = await import('@/app/api/dispatch/orders/[id]/source/route');
  function request(user:string, body?:object, query = '', method = body ? 'POST' : 'GET') {
    const req = new NextRequest('http://localhost/test'+query, {method,
      headers:body && !(body instanceof FormData) ? {'content-type':'application/json'} : {},
      body:body instanceof FormData ? body : JSON.stringify(body)});
    req.cookies.set('user',createAuthCookieValue({id:user}));
    return req;
  }
  async function ok(response: Response) {
    const body = await response.json();
    assert.equal(response.status,200,body.message);
    return body;
  }

  const photo = await readFile('public/assets/phone-case-demo.jpg');
  const input = new FormData();
  input.set('file',new File([new Uint8Array(photo)],'手机壳主图.jpg',{type:'image/jpeg'}));
  const {data:uploaded} = await ok(await upload.POST(request(buyer,input)));
  assert.deepEqual(files.get(uploaded.key),photo);
  const note = '保留文字，实底不要镂空';
  const {data:order} = await ok(await orders.POST(request(buyer,{
    requestId:randomUUID(),title:'手机壳实底',material:'透明 PC 硬壳',sourceImageUrl:uploaded.url,
    deliveryHours:24,hollow:false,note,allowMarketListing:false,expectedCents:540,
  })));
  const ctx = {params:Promise.resolve({id:order.id})};
  assert.equal(order.status,'pending_assignment');
  await ok(await assignment.PATCH(request(staff,{orderId:order.id,designerId:artist,claimReview:true,
    expectedDesignerId:null,expectedVersion:null,expectedStatus:order.status},'','PATCH')));
  const [accepted] = (await ok(await orders.GET(request(artist,undefined,'?view=accepted')))).data;
  assert.deepEqual([accepted.id,accepted.note,accepted.hollow,accepted.manualRevision],[order.id,note,false,'queued']);

  const task = async () => (await ok(await work.GET(request(artist),ctx))).data.manualTask;
  const thread = async (user:string = buyer) => (await ok(await revision.GET(request(user,undefined,'?progress=1'),ctx))).data;
  const confirm = (deliveryVersion:number) => receipt.POST(request(buyer,{deliveryVersion}),ctx);
  const download = (version:number) => effect.GET(request(buyer,undefined,`?version=${version}&download=1`),ctx);
  async function submit(version:number, label:string, color:string) {
    const image = sharp({create:{width:32,height:64,channels:4,background:color}});
    const png = await image.png().toBuffer();
    const imageData = {width:32,height:64,data:new Uint8ClampedArray(await image.raw().toBuffer())};
    const psd = writePsdBuffer({width:32,height:64,imageData,children:[{name:label,imageData}]});
    const form = new FormData();
    form.set('clientId',randomUUID());
    form.set('version',String(version));
    form.set('effect',new File([new Uint8Array(png)],label+'.png'));
    form.set('psd',new File([new Uint8Array(psd)],label+'.psd'));
    const result = await ok(await drafts.POST(request(artist,form),ctx));
    assert.equal(result.status,'review');
    const [review] = (await ok(await reviews.GET(request(staff,undefined,'?job='+result.jobId)))).items;
    assert.equal(review.version,result.version);
    return {png,psd,pin:{jobId:result.jobId,version:result.version}};
  }
  const original = await submit((await task()).version,'原稿','orange');
  await ok(await reviews.POST(request(staff,{action:'revise',...original.pin,note:'恢复红底'})));
  const redraw = await task();
  assert.deepEqual(redraw.feedback,{version:original.pin.version,note:'恢复红底'});
  const first = await submit(redraw.version,'首稿','red');
  assert.equal((await task()).feedback,undefined,'新稿待审不沿用上一稿的意见');
  const release = {action:'approve',...first.pin};
  assert.equal((await reviews.POST(request(artist,release))).status,403);
  assert.equal((await download(0)).status,404);
  assert.equal((await ok(await reviews.POST(request(staff,release)))).deliveryVersion,0);
  const application = await ok(await revision.POST(request(buyer,{
    description:'换成绿色底',newTicket:true,clientId:randomUUID(),
  }),ctx));
  const ticket = application.data.messages.at(-1);
  assert.equal(ticket.ticketNo,1);
  const brief = new FormData();
  for (const [key,value] of Object.entries({ticketNo:'1',buyerMessageId:String(ticket.id),deliveryVersion:'0',note:'改绿底，保留文字',clientId:randomUUID()})) {
    brief.set(key,value);
  }
  await ok(await work.POST(request(staff,brief),ctx));
  assert.equal((await task()).feedback,undefined,'首次派修只参考原交付，不显示上轮退回意见');
  assert.equal((await confirm(0)).status,409);
  async function resume(expectedNote:RegExp) {
    assert.equal((await thread()).ticketProgress.stage,'assigned');
    const assigned = await task();
    assert.match(assigned.note,expectedNote);
    const started = await ok(await start.POST(request(artist,{ticketNo:assigned.ticketNo,version:assigned.version}),ctx));
    assert.equal((await thread()).ticketProgress.stage,'working');
    return started.version;
  }
  const returned = await submit(await resume(/改绿底/),'第一次返稿','lime');
  assert.deepEqual((await thread()).ticketProgress,{ticketNo:1,stage:'review',reviewCount:1});
  await ok(await reviews.POST(request(staff,{action:'revise',...returned.pin,note:'绿色调深一点'})));
  const revisionTask = await task();
  const feedback = {version:returned.pin.version,note:'绿色调深一点'};
  assert.deepEqual(revisionTask.feedback,feedback);
  assert.notEqual(revisionTask.version,feedback.version);
  assert.equal((await work.GET(request(buyer),ctx)).status,403);
  assert.equal((await ok(await work.GET(request(staff),ctx))).data.manualTask,null);
  const extra = new FormData();
  extra.set('action','supplement');
  extra.set('version',String(revisionTask.version));
  extra.set('jobId',returned.pin.jobId);
  extra.set('note','不要改文字');
  await ok(await reviews.POST(request(staff,extra)));
  const resumed = await resume(/绿色调深一点\n不要改文字/);
  assert.deepEqual((await task()).feedback,feedback,'补充和接手只递增任务版本，不更换退回稿件');
  const final = await submit(resumed,'第二次返稿','green');
  assert.equal((await task()).feedback,undefined);
  assert.deepEqual((await thread()).ticketProgress,{ticketNo:1,stage:'review',reviewCount:2});
  assert.equal((await download(1)).status,404);
  const approve = {action:'approve',...final.pin,buyerMessageId:ticket.id,selectedVersion:final.pin.version};
  assert.equal((await reviews.POST(request(staff,{...approve,selectedVersion:first.pin.version}))).status,409);
  assert.equal((await ok(await reviews.POST(request(staff,approve)))).deliveryVersion,1);
  const resolved = await thread();
  assert.equal(resolved.ticketProgress,null);
  assert.equal(resolved.ticketReviews,undefined);
  const solved = resolved.messages.find((m:{id:string})=>m.id===ticket.id);
  assert.deepEqual([solved.ticketState,solved.ticketDelivery],['resolved',1]);
  const events:TicketReview[] = (await thread(staff)).ticketReviews;
  assert.deepEqual(events.map(event=>event.kind),['assigned','started','submitted','returned','started','submitted']);
  assert.deepEqual(events.filter(event=>event.kind==='submitted').map(event=>[event.number,event.deliveryVersion]),[[1,undefined],[2,1]]);
  assert.equal((await confirm(0)).status,409);
  assert.equal((await source.GET(request(buyer),ctx)).status,403);
  await ok(await confirm(1));
  assert.equal((await thread()).timeline.at(-1).kind,'receipt');
  const [finished] = (await ok(await orders.GET(request(buyer,undefined,'?view=mine&group=completed')))).data;
  assert.deepEqual([finished.id,finished.status,finished.deliveryVersions.length],[order.id,'completed',2]);
  assert.equal(finished.comparisonImageUrl,`/api/dispatch/orders/${order.id}/approved-effect?version=1`);
  function checkFile(response:Response, expected:Buffer) {
    assert.equal(response.status,307);
    assert.deepEqual(files.get(new URL(response.headers.get('location')!).pathname.slice(1)),expected);
  }
  for (const [version,draft] of [first,final].entries()) {
    checkFile(await download(version),draft.png);
    checkFile(await source.GET(request(buyer,undefined,'?version='+version),ctx),draft.psd);
  }
  checkFile(await source.GET(request(buyer),ctx),final.psd);
  const [debits] = await pool.execute<mysql.RowDataPacket[]>('SELECT ordinary_delta FROM diamond_entries WHERE user_id=?',[buyer]);
  assert.deepEqual(debits,[{ordinary_delta:-540}]);
});
