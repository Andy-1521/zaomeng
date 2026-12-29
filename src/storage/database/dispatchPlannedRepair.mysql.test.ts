import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mysql from 'mysql2/promise';
import nextServer, { NextRequest } from 'next/server';

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;

test('only a one-use, staff-approved repair may start without a second staff click', {skip:!socketPath}, async t => {
  assert.ok(socketPath?.startsWith('/'));
  const database = 'repair_test_' + randomUUID().replaceAll('-','');
  const root = await mysql.createConnection({socketPath,user:'root'});
  const previous = {...process.env};
  const tasks: Array<() => Promise<void>> = [];
  t.mock.method(nextServer,'after',(task:() => Promise<void>) => { tasks.push(task); });
  t.after(async () => {
    process.env = previous;
    try { await root.query(`DROP DATABASE IF EXISTS ${database}`); } finally { await root.end(); }
  });
  await root.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  Object.assign(process.env,{
    MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
    AUTH_COOKIE_SECRET:randomUUID(), DISPATCH_AUTOMATION_DESIGNER_IDS:'studio',
    ALIYUN_OSS_REGION:'oss-cn-hangzhou', ALIYUN_OSS_BUCKET:'dispatch-fixture',
    ALIYUN_OSS_ACCESS_KEY_ID:'fixture', ALIYUN_OSS_ACCESS_KEY_SECRET:'fixture',
  });
  delete process.env.DISPATCH_OPT_IN_REPAIRS;
  delete process.env.DISPATCH_SERVICE_REVIEWER_ID;
  const {getMysqlPool} = await import('./client');
  const pool = await getMysqlPool();
  t.after(async () => {await pool.end();});
  await (await import('./init-db')).initializeDatabase();
  const {createAuthCookieValue} = await import('@/lib/serverAuth');
  const {GET,POST} = await import('@/app/api/dispatch/orders/[id]/revision/route');
  const {PATCH} = await import('@/app/api/admin/dispatch-orders/route');
  const {assignmentStates} = await import('./dispatchAssignment');
  const {dispatchAutomation:jobs} = await import('./dispatchAutomation');
  const {requestAfterSaleWork} = await import('./dispatchAfterSaleWork');
  const {changeDispatchReviewer} = await import('./dispatchReviewer');
  const staff = {id:'staff',username:'审核',isAdmin:true,isReviewer:false,isDesigner:false};
  await pool.query(`INSERT INTO users(id,username,password,is_designer,is_reviewer,is_admin) VALUES
    ('buyer','买家','x',0,0,0),('staff','审核','x',0,0,1),('other','其他审核','x',0,1,0),
    ('admin','管理','x',0,0,1),('studio','自动画师','x',1,0,0),('manual','手工','x',1,0,0)`);
  function request(actor:string, method:string, body?:object) {
    const req = new NextRequest('http://localhost:5001/api/dispatch/orders',{method,body:body instanceof FormData ? body : body && JSON.stringify(body)});
    req.cookies.set('user',createAuthCookieValue({id:actor}));
    return req;
  }
  const state = async (id:string) => (await assignmentStates([id])).get(id)!;
  const ticket = (description='整单不要镂空') => ({clientId:randomUUID(),description,newTicket:true});
  async function setup(id:string, imageOnly=true) {
    const jobId=randomUUID();
    const effect=`dispatch-review/${jobId}/effect-${randomUUID()}.png`;
    const psd=imageOnly ? null : `dispatch-review/${jobId}/psd-${randomUUID()}.psd`;
    await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,
      hollow,delivery_hours,status,reviewer_id,designer_user_id,designer_name,comparison_image_url,source_file_key,delivered_at,confirmed_at)
      VALUES (?,?,'buyer','实拍手机壳','/case','通用',?,1,24,'completed','staff','studio','自动画师','/base',?,UTC_TIMESTAMP(),UTC_TIMESTAMP())`,
      [id,'DP'+id,imageOnly ? JSON.stringify({imageOnly:true}) : null,psd]);
    await pool.execute(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,revision_note,effect_key,psd_key,updated_at)
      VALUES (?,?,'approved',5,1,'',?,?,UTC_TIMESTAMP(3))`,[jobId,id,effect,psd]);
    const plan = async (autoRepair:boolean|undefined=true, revision:string|null=null, actor='staff',designerId='studio') =>
      PATCH(request(actor,'PATCH',{orderId:id,expectedVersion:5,expectedStatus:'completed',expectedDesignerId:'studio',
        designerId,afterSaleRevision:revision,autoRepair}));
    const chat = async (body?:object,actor='buyer') => {
      const response=await (body ? POST : GET)(request(actor,body ? 'POST' : 'GET',body),{params:Promise.resolve({id})});
      const result=await response.json();
      assert.equal(response.status,200,`${id}: ${result.message}`);
      assert.ok(!('plannedRepair' in result.data));
      return result.data;
    };
    return {plan,chat,jobId,effect,psd};
  }
  const off=await setup('off');
  assert.equal((await off.plan()).status,409);
  process.env.DISPATCH_OPT_IN_REPAIRS='1';
  assert.equal((await off.plan(true,null,'buyer')).status,403);
  assert.equal((await off.plan(true,null,'other')).status,403);
  assert.equal((await off.plan(true,null,'staff','manual')).status,409);
  assert.equal((await off.plan(false)).status,200);
  await off.chat(ticket());
  assert.equal(tasks.length,0,'选人不等于同意开工');

  const clear=await setup('clear');
  assert.equal((await clear.plan()).status,200);
  const preference=(await state('clear')).afterSaleAssignment!;
  assert.equal(preference.autoRepair,true);
  assert.ok(!JSON.stringify(preference).includes('staff'));
  assert.equal((await clear.plan(false,preference.revision)).status,200);
  await clear.chat(ticket());
  assert.equal(tasks.length,0);

  const revoked=await setup('revoked');
  assert.equal((await revoked.plan()).status,200);
  const revision=(await state('revoked')).afterSaleAssignment!.revision;
  await pool.query("UPDATE users SET is_active=0 WHERE id='studio'");
  process.env.DISPATCH_AUTOMATION_DESIGNER_IDS='';
  delete process.env.DISPATCH_OPT_IN_REPAIRS;
  assert.equal((await state('revoked')).afterSaleAssignment?.autoRepair,true);
  assert.equal((await revoked.plan(false,null)).status,409);
  assert.equal((await revoked.plan(false,revision,'staff','manual')).status,409);
  assert.equal((await revoked.plan(false,revision)).status,200);
  await pool.query("UPDATE users SET is_active=1 WHERE id='studio'");
  process.env.DISPATCH_AUTOMATION_DESIGNER_IDS='studio';
  process.env.DISPATCH_OPT_IN_REPAIRS='1';
  await revoked.chat(ticket());
  assert.equal(tasks.length,0);

  for (const [id,text] of [['part','背景不要镂空'],['question','整单不要镂空吗？'],['mixed','整单不要镂空，保留文字'],['ambiguous','改一下']]) {
    const {plan,chat}=await setup(id);
    assert.equal((await plan()).status,200);
    await chat(ticket(text));
    assert.equal(tasks.length,0,id);
    assert.ok(!(await state(id)).afterSaleAssignment?.autoRepair);
  }

  const say=(description:string)=>({description,clientId:randomUUID(),quotedTicket:1});
  const annotation={name:'备注.png',size:40,
    url:'https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/uploads/support-feedback/buyer/123_4.png?Expires=4102444800'};
  const quickReplies:Record<string,object[]>= {
    ack:[{description:'好的',clientId:randomUUID()}],
    progress:[say('进度怎么样了？'),say('还要多久？'),say('收到了')],
    changed:[say('好的'),say('右下角保留镂空，其他实底'),say('收到了')],
    annotated:[{...say('好的'),attachments:[annotation]},say('好的')],
    refund:[say('还要多久？能申请退款吗？')],
    stopInquiry:[say('可以暂停制作吗？')],
    unclear:[say('是镂空吗？')],
  };
  const cases=['second','supplement','pause','answered','owner','same','success','psd',...Object.keys(quickReplies)];
  for (const id of cases) {
    const {plan,chat}=await setup(id,id!=='psd');
    assert.equal((await plan(true,null,id==='owner'?'admin':'staff')).status,200);
    const payload = ticket(id==='same' ? '整单恢复镂空' : '整单不要镂空');
    const original=(await chat(payload)).messages[0];
    await chat(payload);
    for (const reply of quickReplies[id] ?? []) await chat(reply);
    if (id==='ack') await assert.rejects(requestAfterSaleWork(id,staff,0,'人工派修',
      {clientId:randomUUID(),fingerprint:randomUUID()},async()=>[],{ticketNo:1,buyerMessageId:original.id}),/新留言/);
    if (id==='second') await chat(ticket('左下角线条不对'));
    if (id==='supplement') await chat({clientId:randomUUID(),description:'不要改了，改为局部调整'});
    if (id==='pause') await chat({clientId:randomUUID(),description:'请先停工'});
    if (id==='answered') {
      await chat({clientId:randomUUID(),description:'我来处理'},'staff');
      await chat(say('好的'));
    }
    if (id==='owner') {
      await assert.rejects(changeDispatchReviewer(id,'admin',{action:'assign',expectedReviewerId:'staff',reviewerId:'other'}),{status:403});
      await pool.query("UPDATE users SET is_admin=0, is_reviewer=1 WHERE id='admin'");
    }
  }
  assert.equal(tasks.length,cases.length,'重复请求不能安排第二次派修');
  await Promise.all(tasks.flatMap(task=>[task(),task()]));
  await pool.query("UPDATE users SET is_admin=1, is_reviewer=0 WHERE id='admin'");
  const [rows]=await pool.query<mysql.RowDataPacket[]>('SELECT order_id,actor_id,ticket_no,note FROM dispatch_after_sale_work ORDER BY order_id');
  assert.deepEqual(rows.map(r=>[r.order_id,r.actor_id,r.ticket_no]),['ack','progress','psd','success'].map(id=>[id,'staff',1]));
  assert.equal(new Set(rows.map(r=>r.note)).size,1,'普通咨询和确认语不能进入制作要求');
  const read=async (id:string)=> (await (await GET(request('buyer','GET'),{params:Promise.resolve({id})})).json()).data;
  for (const id of Object.keys(quickReplies)) {
    const thread=await read(id);
    if (id==='ack' || id==='progress') assert.equal(thread.ticketProgress.stage,'assigned',id);
    else assert.equal(thread.messages[0].ticketState,'open',id);
  }
  assert.equal((await read('success')).ticketProgress.stage,'assigned');
  assert.equal((await read('supplement')).messages[0].ticketState,'open');
  assert.equal((await read('owner')).messages[0].ticketState,'open');
  const receipt=await POST(request('buyer','POST',{description:'收到了',clientId:randomUUID()}),{params:Promise.resolve({id:'success'})});
  assert.equal(receipt.status,200);
  assert.equal((await read('success')).ticketProgress?.stage,'assigned');
  const work=await jobs.claimOrder('DPsuccess');
  assert.ok(work);
  assert.equal(work.order.revisionHollow,false);
  assert.equal(work.flatStage,'preview');
  assert.equal(work.previousPsdKey,null);
  assert.equal((await read('success')).ticketProgress.stage,'working');
  const file=(kind:string)=>`dispatch-review/${work.jobId}/${kind}-${randomUUID()}.png`;
  await jobs.submitFlat(work.jobId,work.lease,work.version,file('effect'),file('comparison'),{hollow:false});
  assert.equal((await read('success')).ticketProgress.stage,'working');
  assert.equal((await jobs.get(work.jobId))?.status,'review');
  assert.equal(await jobs.claimOrder('DPsuccess'),null);
  const plate=await jobs.claimOrder('DPpsd');
  assert.ok(plate?.previousPsdKey && plate.previousEffectKey);
  assert.equal(plate.flatStage,'preview');
  const psdTicket=(await read('psd')).messages[0];
  assert.equal(psdTicket.ticketState,'working');
  const plateFile=(kind:string)=>`dispatch-review/${plate.jobId}/${kind}-${randomUUID()}.png`;
  const flat=await jobs.submitFlat(plate.jobId,plate.lease,plate.version,plateFile('effect'),plateFile('comparison'),{hollow:false});
  await jobs.decide(plate.jobId,flat.version,'plate',undefined,undefined,staff.id,[],flat.version,undefined,psdTicket.id);
  const followup=await POST(request('buyer','POST',say('保留全部细线')),{params:Promise.resolve({id:'psd'})});
  assert.equal(followup.status,200);
  assert.equal((await read('psd')).messages[0].ticketState,'working','已接手且平面已确认的制版队列不是未开工派修');
  const plateQueue=await jobs.get(plate.jobId);
  assert.equal(plateQueue?.status,'queued');
  assert.equal(plateQueue?.checks?.flatStage,'approved');
  tasks.length=0;
  const waiting=await setup('waiting',false);
  const second=await setup('newIssue');
  const stop=await setup('stop');
  const attachment=await setup('attachment');
  await pool.query("UPDATE dispatch_automation_jobs SET revision_round=0 WHERE order_id='waiting'");
  for (const order of [waiting,second,stop,attachment]) {
    assert.equal((await order.plan()).status,200);
    await order.chat(ticket());
  }
  await Promise.all(tasks.map(task=>task()));
  const reviews=await import('@/app/api/admin/dispatch-reviews/route');
  assert.equal((await waiting.chat(say('进度怎么样了？'))).ticketProgress.stage,'assigned');
  assert.equal((await jobs.get(waiting.jobId))?.round,1);
  // Staff annotations advance the job version, but do not start a new assignment or grant a lease.
  const queued=await jobs.get(waiting.jobId);
  assert.ok(queued && queued.status==='queued');
  for (const text of ['好的！','收到','明白了','知道了。']) {
    const acknowledged=await waiting.chat(say(text));
    assert.equal(acknowledged.ticketProgress?.stage,'assigned',text);
    assert.equal((await waiting.chat()).messages[0].ticketState,'working',text);
    assert.equal((await jobs.get(waiting.jobId))?.version,queued.version,text);
  }
  const notes=['保留原图线条','确认右上角文字'];
  let version=queued.version;
  for (const note of notes) {
    const form=new FormData();
    form.set('action','supplement');
    form.set('jobId',waiting.jobId);
    form.set('version',String(version));
    form.set('note',note);
    const response=await reviews.POST(request('staff','POST',form));
    assert.equal(response.status,200);
    const saved=await response.json();
    assert.equal(saved.status,'queued');
    assert.equal(saved.version,version+1);
    version=saved.version;
  }
  const extra=say('好的，右下角保留镂空，其他实底');
  const changed=await waiting.chat(extra);
  assert.equal(changed.ticketProgress,null);
  assert.equal(changed.messages[0].ticketState,'open');
  assert.equal((await waiting.chat(extra)).messages[0].ticketState,'open');
  await tasks[0]();
  assert.equal((await jobs.get(waiting.jobId))?.status,'closed','迟到的同次派修回调不能重开旧任务');
  await second.chat(ticket('再帮忙检查背面的文字'));
  assert.deepEqual((await second.chat()).messages.map((m:{ticketState:string})=>m.ticketState),['open','open']);
  const held=await stop.chat(say('请先停工'));
  assert.equal(held.intervention.willQueue,false);
  assert.equal(held.messages[0].ticketState,'open');
  const annotated=await attachment.chat({...say('收到'),attachments:[annotation]});
  assert.equal(annotated.messages[0].ticketState,'open');
  assert.equal((await jobs.get(attachment.jobId))?.status,'closed');
  assert.equal((await jobs.get(waiting.jobId))?.round,0,'未接手的派修撤回不计改稿轮次');
  assert.equal((await jobs.get(second.jobId))?.round,null,'旧单未编号时仍不编号');
  for (const id of ['waiting','newIssue','stop','attachment']) assert.equal(await jobs.claimOrder('DP'+id),null);
  const {databaseRevisionConversation}=await import('./dispatchRevisionManager');
  const recheck=()=>databaseRevisionConversation('waiting',staff,undefined,false,true);
  assert.deepEqual((await recheck()).ticketReviews?.map(e=>[e.ticketNo,e.kind]),[[1,'assigned'],[1,'withdrawn']]);
  const reviewDetail=async (actor:string,revision?:string,jobId=waiting.jobId)=>{
    const req=request(actor,'GET');
    req.nextUrl.searchParams.set('job',jobId);
    if (revision) req.headers.set('x-review-revision',revision);
    return reviews.GET(req);
  };
  assert.equal((await reviewDetail('buyer')).status,403);
  const {items:[withdrawn],revision:closedRevision}=await (await reviewDetail('staff')).json();
  assert.equal(withdrawn.status,'closed');
  assert.equal(withdrawn.activeTicketNo,null);
  assert.equal(withdrawn.latestBuyerMessageId,changed.messages.at(-1).id);
  assert.equal(withdrawn.workHistory.length,1);
  assert.equal(withdrawn.workHistory[0].kind,'automatic');
  assert.equal(withdrawn.workHistory[0].version,queued.version);
  assert.equal(withdrawn.workHistory[0].withdrawn,true);
  assert.deepEqual(withdrawn.reviewHistory.map((event:{kind:string})=>event.kind),['supplement','supplement','buyer']);
  assert.deepEqual(withdrawn.reviewHistory.slice(0,2).map((event:{note:string})=>event.note),notes);
  assert.equal(withdrawn.reviewHistory.at(-1).version,version);
  assert.equal(withdrawn.starts.length,0);
  assert.equal(withdrawn.version,version+1);
  assert.ok(!('clientId' in withdrawn.workHistory[0]));
  assert.ok(closedRevision);
  const unchanged=await (await reviewDetail('staff',closedRevision)).json();
  assert.equal(unchanged.progress.jobId,waiting.jobId);
  assert.equal(unchanged.items,undefined,'未重派时不重复获取全部稿件');
  assert.equal((await reviewDetail('buyer',closedRevision)).status,403);
  // A second ticket triggered withdrawal of #1. Resolving #2 does not close #1.
  const [one,two]=(await second.chat()).messages;
  const resolve=(ticketNo:number,buyerMessageId:string)=>second.chat({clientId:randomUUID(),description:'已核对，无需重画',
    resolvesTicket:ticketNo,buyerMessageId},'staff');
  await resolve(2,two.id);
  const otherClosed=await (await reviewDetail('staff',undefined,second.jobId)).json();
  assert.equal(otherClosed.items[0].resolvedTicketNo,null);
  assert.equal(otherClosed.items[0].latestBuyerMessageId,one.id);
  await resolve(1,one.id);
  const solved=await (await reviewDetail('staff',otherClosed.revision,second.jobId)).json();
  assert.equal(solved.items[0].resolvedTicketNo,1);
  assert.equal(solved.items[0].workHistory[0].withdrawn,true);
  assert.equal(solved.items[0].version,otherClosed.items[0].version,'文字解决不产生新稿');
  const latest=changed.messages.at(-1).id;
  const resubmit=(buyerMessageId:string)=>requestAfterSaleWork('waiting',staff,0,'只调整右下角',
    {clientId:randomUUID(),fingerprint:randomUUID()},async()=>[],{ticketNo:1,buyerMessageId});
  await assert.rejects(resubmit(changed.messages[0].id),/新留言/);
  await resubmit(latest);
  assert.equal((await jobs.get(waiting.jobId))?.round,1,'重新派修仍是首次修改');
  const [reissued]=(await (await reviewDetail('staff',closedRevision)).json()).items;
  assert.equal(reissued.activeTicketNo,1);
  assert.equal(reissued.status,'queued');
  assert.equal(reissued.workHistory.length,2);
  assert.equal(reissued.workHistory[0].withdrawn,true);
  assert.ok(!reissued.workHistory[1].withdrawn);
  assert.equal(reissued.workHistory[1].note,'只调整右下角');
  const buyerView=await read('waiting');
  assert.equal(buyerView.ticketProgress.stage,'assigned');
  assert.ok(!('ticketReviews' in buyerView) && !('workingTask' in buyerView));
  assert.doesNotMatch(JSON.stringify(buyerView),/只调整右下角|已撤回未接手的自动派修|保留原图线条|确认右上角文字/);
  const fresh=await jobs.claimOrder('DPwaiting');
  assert.equal(fresh?.previousEffectKey,waiting.effect);
  assert.equal(fresh?.previousPsdKey,waiting.psd);
  assert.notEqual(fresh?.order.revisionHollow,false);
  assert.equal(fresh?.revisionNote,'只调整右下角');
  assert.equal(fresh?.flatStage,'preview');
  await waiting.chat(say('还有一处文字'));
  assert.equal((await waiting.chat()).ticketProgress.stage,'working');
  assert.deepEqual((await recheck()).ticketReviews?.map(e=>e.kind),['assigned','withdrawn','assigned','started']);
  const [billed]=await pool.query<mysql.RowDataPacket[]>('SELECT COUNT(*) n FROM diamond_entries');
  assert.equal(billed[0].n,0);

  const old=await setup('missing',false);
  const brief=(await old.chat(ticket())).messages[0];
  const manual=()=>requestAfterSaleWork('missing',staff,0,'整单改实底',{clientId:randomUUID(),fingerprint:randomUUID()},
    async()=>[],{ticketNo:1,buyerMessageId:brief.id});
  await pool.query("UPDATE users SET is_active=0 WHERE id='studio'");
  await assert.rejects(manual(),/画师/);
  await pool.query("UPDATE users SET is_active=1 WHERE id='studio'");
  await pool.query("UPDATE dispatch_automation_jobs SET psd_key=NULL WHERE order_id='missing'");
  await assert.rejects(manual(),/PSD/);
  assert.equal((await old.chat()).messages[0].ticketState,'open');
});
