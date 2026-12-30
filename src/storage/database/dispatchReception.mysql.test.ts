import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import {getMysqlPool} from './client';
import {initializeDatabase} from './init-db';
import {databaseRevisionConversation as chat} from './dispatchRevisionManager';
import {processReception,setReception,classifyQuestion} from './dispatchReception';
import {dispatchAutomation as jobs} from './dispatchAutomation';
import {receptionIntent, repairFollowUp} from '@/lib/dispatchReception';
import {decideTurn} from '@/lib/servicePilot';
import {standardMaterialTemplate} from '@/lib/dispatchTemplates';
import {listDispatchPushEvents} from './dispatchPushEvents';
import {requestAfterSaleWork} from './dispatchAfterSaleWork';
import {dispatchOrderManager} from './dispatchOrderManager';

const socketPath=process.env.DISPATCH_TEST_MYSQL_SOCKET;
const buyer={id:'buyer',username:'买家',isAdmin:false,isDesigner:false};
const admin={...buyer,id:'admin',username:'管理员',isAdmin:true};
const msg=(description:string,newTicket=false)=>({description,attachments:[],clientId:randomUUID(),newTicket});
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');

test('a mixed turn is not a repair instruction; model may only classify sanitized questions',async t=>{
  const intent=(...texts:string[])=>receptionIntent(texts.map(text=>({text,attachments:[]}))).kind;
  assert.equal(intent('好的','谢谢'),'ignore');
  assert.equal(intent('底色改成红色','背景改成蓝色'),'human');
  assert.equal(intent('只改PSD分层','还是重画吧'),'human');
  assert.equal(intent('去掉右上角文字','底色改成蓝色'),'change');
  assert.equal(intent('申请退款'),'human');
  const env={...process.env};t.after(()=>{process.env=env;});
  process.env.RUNNINGHUB_API_KEY='fixture';
  const mock=t.mock.method(globalThis,'fetch',async (_url:string,init:RequestInit)=>{
    assert.doesNotMatch(String(init.body),/小明|12345/);
    return Response.json({choices:[{message:{content:'{"topic":"progress"}'}}]});
  });
  assert.equal((await classifyQuestion('小明的东西弄好了吗')).kind,'questions');
  mock.mock.mockImplementation(async()=>{throw Error('offline');});
  assert.equal((await classifyQuestion('进度怎么样呢')).kind,'human');
  assert.equal(mock.mock.callCount(),2);
});

test('a color follow-up must have a single known target and cannot drop extra instructions',()=>{
  const blue={scope:'artwork' as const,field:'底色',note:'底色改为蓝色，其他不变。'};
  assert.equal(repairFollowUp('还是改成绿色吧',[blue]),'底色改为绿色');
  assert.equal(repairFollowUp('还是改成绿色吧',[blue,blue]),'还是改成绿色吧');
  assert.equal(repairFollowUp('换成绿色，费用多少？',[blue]),'换成绿色，费用多少？');
  assert.equal(repairFollowUp('还有，右上角的星星也补一下'),'补全右上角的星星');
});

test('service triage distinguishes feedback from a request for staff or a dispute',()=>{
  const decide=(...lines:string[])=>decideTurn(lines.map(text=>({text,attachments:[]})),false);
  assert.equal(decide('这张图我不满意，底色改成绿色').kind,'choose');
  assert.equal(decide('怎么又没改好？').kind,'choose');
  for (const text of ['请问售后工单改稿收费吗？','修改是免费的吗','返修还需要另外付费吗','改稿多少钱？']) {
    const reply=decide(text);assert.equal(reply.kind,'reply',text);assert.match(reply.text,/免费/);
  }
  assert.equal(decide('底色改成蓝色，费用多少？').kind,'choose');
  for (const text of ['新订单多少钱','改稿为什么扣费了','再加一套配色，收费吗？','改稿收费吗？我要退款']) assert.equal(decide(text).kind,'handoff',text);
  const repair=(...lines:string[])=>decideTurn(lines.map(text=>({text,attachments:[]})),true,{returned:2,asked:false});
  assert.equal(repair('还是没修好').kind,'handoff');
  assert.equal(repair('底色改成绿色').kind,'change');
  assert.equal(decideTurn(['底色改成绿色','我不满意'].map(text=>({text,attachments:[]})),true).kind,'change');
  for (const text of ['我要投诉','给我转人工','我要退款','改了好几次都不行','太差了，别再改了','底色改成绿色，另外加一套配色'])
    assert.equal(decide('怎么又没改好？',text).kind,'handoff',text);
  assert.equal(repair('底色改成绿色','我要退款').kind,'handoff');
});

test('only explicit layer operations become exact repair notes',()=>{
  for (const [text,field,note] of [
    ['请把所有元素上移 36px，其他不变。','元素','全部元素向上移动36像素，其他不变。'],
    ['图案整体缩小20%','元素','全部元素以中心为准缩放到80%，其他不变。'],
    ['元素缩小到20%','元素','全部元素以中心为准缩放到20%，其他不变。'],
    ['请把标题放大到125%','标题','图层「标题」以中心为准缩放到125%，其他不变。'],
    ['隐藏图层「装饰」','装饰','隐藏图层「装饰」，其他不变。'],
    ['隐藏所有元素，只保留底色','元素','隐藏全部元素，只保留底色。'],
  ]) assert.deepEqual(receptionIntent([{text,attachments:[]}]),{kind:'change',changes:[{field,note,scope:'artwork'}]});
  for (const text of ['图案上移一点','标题放大到50%','隐藏所有元素','隐藏底色','标题上移2 0px','元素上移30px，文字改色', '隐藏图层「A B」'])
    assert.notEqual(receptionIntent([{text,attachments:[]}]).kind,'change',text);
});

test('durable reception, takeover, changed brief and first free repair', {skip:!socketPath},async t=>{
  const database='dispatch_reception_'+randomUUID().replaceAll('-','');
  const root=await mysql.createConnection({socketPath,user:'root'});
  const env={...process.env};
  await root.query('CREATE DATABASE '+database+' CHARACTER SET utf8mb4');
  Object.assign(process.env,{MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
    DISPATCH_AUTOMATION_DESIGNER_IDS:'artist',DISPATCH_SINGLE_REVIEW:'1',DISPATCH_RECEPTION_FROM:'2020-01-01T00:00:00Z',DISPATCH_FIRST_REPAIR_FROM:'2020-01-01T00:00:00Z'});
  delete process.env.RUNNINGHUB_API_KEY;
  const pool=await getMysqlPool();
  t.after(async()=>{await pool.end();await root.query('DROP DATABASE '+database);await root.end();process.env=env;});
  await initializeDatabase();
  await pool.query("INSERT INTO users(id,username,password,is_designer,is_admin) VALUES ('artist','画师','x',1,0),('buyer','买家','x',0,0),('admin','审稿','x',0,1)");
  await pool.query('UPDATE dispatch_automation_settings SET enabled=1');
  async function create(id:string) {
    await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours,status,created_at)
      VALUES (?,?,'buyer','实拍','src','通用',?,24,'pending_assignment',NOW()-INTERVAL 4 MINUTE)`,[id,'DP'+id,JSON.stringify({id:standardMaterialTemplate('通用')!.id})]);
    const first=(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true))!;
    const key='dispatch-review/'+first.jobId+'/';
    const pair={effectKey:key+'effect-'+randomUUID()+'.png',comparisonKey:key+'comparison-'+randomUUID()+'.jpg',psdKey:key+'psd-'+randomUUID()+'.psd',
      checks:{visualPassed:true,photoshopReopened:true,flatSha256:hash(id),hollow:false,templateApplied:true}};
    await jobs.submit(first.jobId,first.lease,pair,first.version,hash(''));
    return {jobId:first.jobId,version:first.version+1,pair};
  }
  const tick=async()=>{
    await pool.query('UPDATE dispatch_orders SET service_due=UTC_TIMESTAMP(3) WHERE service_due IS NOT NULL');
    await Promise.all([processReception(),processReception()]);
  };
  await t.test('new order only, one merged answer, no reply on thanks, stop and takeover',async()=>{
    await create('chat');
    const first=msg('进度怎么样了？');
    await chat('chat',buyer,first);await chat('chat',buyer,first);
    await chat('chat',buyer,msg('这单包含 PSD 吗？'));
    assert.equal(await processReception(),false);
    await tick();
    const thread=await chat('chat',buyer);
    assert.equal(thread.messages.length,3,JSON.stringify(thread.reception));
    assert.match(thread.messages[2].text,/还在处理中.*PSD/);
    assert.doesNotMatch(thread.messages[2].text,/审|队列|接手/);
    await chat('chat',buyer,msg('谢谢'));await tick();
    assert.equal((await chat('chat',buyer)).messages.length,4);
    await chat('chat',buyer,msg('进度怎么样了？'));await chat('chat',admin,msg('我来处理'));await tick();
    const manual=(await chat('chat',admin)).reception!;
    assert.ok(manual.human);
    await assert.rejects(setReception('chat','buyer',false,manual.revision),{status:403});
    await setReception('chat','admin',false,manual.revision);
    await assert.rejects(setReception('chat','admin',true,manual.revision),{status:409});
    const stopped=await chat('chat',buyer,msg('请先停工'));
    assert.ok(stopped.intervention);assert.ok(stopped.reception?.human);
    await create('historic');
    await pool.query("UPDATE dispatch_orders SET created_at='2019-01-01' WHERE id='historic'");
    assert.equal((await chat('historic',buyer,msg('进度怎么样了？'))).reception,undefined);
  });
  await t.test('changes invalidate old approval but not the existing files',async()=>{
    const {jobId,version,pair}=await create('edit');
    await chat('edit',buyer,msg('底色改成蓝色'));
    await assert.rejects(jobs.decide(jobId,version,'approve',undefined,undefined,'admin'),{status:409});
    await tick();
    const task=(await jobs.claimOrder('DPedit',undefined,undefined,undefined,true))!;
    assert.ok(task,JSON.stringify((await chat('edit',admin)).reception));
    assert.match(task.revisionNote,/底色改为蓝色/);
    assert.equal(task.previousEffectKey,pair.effectKey);
    assert.deepEqual((await jobs.workerBrief(jobId,task.lease)).requirements,task.requirements);
    await jobs.fail(jobId,task.lease,'fixture');
  });
  await t.test('a layer-only edit during review pins the accepted flat and skips drawing',async()=>{
    const {jobId,pair}=await create('prelayers');
    await chat('prelayers',buyer,msg('只改PSD分层'));await tick();
    const task=(await jobs.claimOrder('DPprelayers',undefined,undefined,undefined,true,true))!;
    assert.equal(task.revisionMode,'layers');
    assert.equal(task.flatSha256,pair.checks.flatSha256);
    await jobs.fail(jobId,task.lease,'fixture');
  });
  await t.test('a screenshot ticket stays silent on takeover and remains actionable',async()=>{
    const {jobId,version}=await create('shot');
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat('shot',buyer,{...msg('这块文案看不清 不够清晰',true),attachments:[{name:'shot.jpg',url:'/fixture/shot.jpg',size:123}]});
    await tick();await tick();
    const thread=await chat('shot',admin);
    assert.equal(thread.messages.length,1);
    assert.equal(thread.messages[0].ticketState,'open');
    assert.equal(thread.messages[0].role,'buyer');
    assert.ok(thread.reception?.human);
    const {replyTimes}=await import('./dispatchTicketReplies');
    const {asked,handled}=replyTimes('d');
    const [rows]=await pool.query<mysql.RowDataPacket[]>(`SELECT ${asked}>${handled} pending FROM dispatch_orders d WHERE id='shot'`);
    assert.equal(rows[0].pending,1);
  });
  await t.test('pilot merges reversals, invalidates review, and sends latest brief to artist',async()=>{
    Object.assign(process.env,{SUPPORT_V2_ENABLED:'1',SUPPORT_V2_BUYERS:'buyer'});
    const {jobId,version}=await create('merged');
    for (const text of ['要镂空','不要镂空了','绿色保留','补全右上角图案']) await chat('merged',buyer,msg(text));
    await assert.rejects(jobs.decide(jobId,version,'approve',undefined,undefined,'admin'),{status:409});
    await tick();
    const thread=await chat('merged',admin);
    assert.equal(thread.reception?.phase,'artist',JSON.stringify(thread.reception));
    assert.equal(thread.messages.length,5);
    assert.equal(await jobs.claimOrder('DPmerged',undefined,undefined,undefined,true),null);
    const task=await jobs.claimOrder('DPmerged',undefined,undefined,undefined,true,true,true);
    assert.ok(task);
    assert.equal(task.order.hollow,false);
    assert.match(task.revisionNote,/实底.*\n保留绿色.*\n补全右上角的图案/);
    assert.doesNotMatch(task.revisionNote,/改为镂空/);
    await jobs.fail(jobId,task.lease,'fixture');
  });
  await t.test('pilot quiet clarification, escalation, one event, staff takeover and resume',async()=>{
    const {jobId,version}=await create('hand');
    const alerts=async()=> (await listDispatchPushEvents(admin)).filter(e=>e.orderId==='hand' && !e.href.includes('reviews'));
    await chat('hand',buyer,msg('刚才那张帮我改一下'));await tick();
    assert.equal((await chat('hand',admin)).reception?.phase,'buyer');
    assert.equal((await alerts()).length,0);
    await assert.rejects(jobs.decide(jobId,version,'approve',undefined,undefined,'admin'),{status:409});
    await chat('hand',buyer,msg('还是没搞清楚'));await tick();
    assert.deepEqual((await chat('hand',buyer)).messages.map(m=>m.role),['buyer','admin','buyer']);
    const notice=await alerts();assert.equal(notice.length,1,JSON.stringify(notice));
    assert.match(notice[0].href,/chat=1&message=/);
    assert.doesNotMatch(JSON.stringify(notice),/搞清楚|刚才/);
    assert.ok((await chat('hand',admin)).reception?.handoff);
    assert.equal((await chat('hand',buyer)).reception?.handoff,undefined);
    await chat('hand',buyer,msg('我再补充一下'));await tick();
    assert.deepEqual(await alerts(),notice);
    await chat('hand',admin,msg('我来核实'));await chat('hand',buyer,msg('怎么下单'));await tick();
    assert.equal((await alerts()).length,0);
    const manual=await chat('hand',admin);assert.equal(manual.messages.at(-1)?.role,'buyer');
    await setReception('hand','admin',false,manual.reception!.revision);
    await chat('hand',buyer,msg('怎么下单'));await tick();
    assert.match((await chat('hand',buyer)).messages.at(-1)!.text,/发布需求/);
  });
  await t.test('442 clarification preserves all requirements and rejects a stale model result',async t=>{
    await create('clarify');
    process.env.RUNNINGHUB_API_KEY='fixture';t.after(()=>{delete process.env.RUNNINGHUB_API_KEY;});
    const classify=t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{message:{content:JSON.stringify({intent:'change',action:'clarify',target:'未确定',object:'未确定',edit:'无',uncertainty:'位置'})}}]}));
    await chat('clarify',buyer,msg('刚才那张帮我改一下'));await tick();
    await chat('clarify',buyer,msg('底色改成蓝色'));await tick();
    assert.equal((await chat('clarify',admin)).reception?.phase,'artist');
    assert.equal(classify.mock.callCount(),0);
    await create('stale');
    classify.mock.mockImplementation(async()=>{
      await chat('stale',admin,msg('我核对过了'));
      return Response.json({choices:[{message:{content:'{}'}}]});
    });
    await chat('stale',buyer,msg('这事儿怎么弄呢'));await tick();await tick();
    assert.equal(classify.mock.callCount(),1);
    const thread=await chat('stale',admin);
    assert.equal(thread.reception?.phase,'human');assert.equal(thread.messages.at(-1)?.text,'我核对过了');
  });
  for (const [hours,minutes] of [[3,5],[9,10],[24,15]]) await t.test(`active artist asks without a second lease: ${hours} hours`,async()=>{
    const id='ask'+hours;
    await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours,status,created_at)
      VALUES (?,?,'buyer','实拍','src','通用',?,?,'pending_assignment',NOW()-INTERVAL 4 MINUTE)`,[id,'DP'+id,JSON.stringify({id:standardMaterialTemplate('通用')!.id}),hours]);
    const task=(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true))!;
    const ask=()=>jobs.askBuyer(task.jobId,task.lease,task.version,hash(''),['finish']);
    assert.equal((await ask()).waitMinutes,minutes);
    await assert.rejects(ask(),{status:409});
    assert.match((await jobs.workerBrief(task.jobId,task.lease)).note,/待确认/);
    assert.equal((await chat(id,buyer)).messages.length,1);
    await pool.execute('UPDATE dispatch_automation_jobs SET reply_until=UTC_TIMESTAMP()-INTERVAL 1 MINUTE WHERE id=?',[task.jobId]);
    await chat(id,buyer,msg('要镂空'));await tick();
    const next=await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true);
    assert.ok(next,JSON.stringify((await chat(id,admin)).reception));assert.equal(next.order.hollow,true);
    await jobs.fail(task.jobId,next.lease,'fixture');
  });
  await t.test('pilot merges unclaimed additions into one free task without granting a second repair',async()=>{
    const id='supplement';const {jobId,version}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await pool.execute("UPDATE dispatch_orders SET status='completed',confirmed_at=UTC_TIMESTAMP() WHERE id=?",[id]);
    await chat(id,buyer,msg('底色改成蓝色',true));await tick();
    await chat(id,buyer,msg('底色改成绿色'));await tick();
    const [rows]=await pool.execute<mysql.RowDataPacket[]>('SELECT note FROM dispatch_after_sale_work WHERE order_id=?',[id]);
    assert.equal(rows.length,1);assert.match(rows[0].note,/绿色/);assert.doesNotMatch(rows[0].note,/蓝色/);
    const next=(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true))!;
    assert.equal(next.noPaidGeneration,true);assert.match(next.revisionNote,/绿色/);
    await jobs.fail(jobId,next.lease,'fixture');
  });
  await t.test('a fee question alone asks for details and leaves the same ticket available for free repair',async()=>{
    const id='feeOnly';const {jobId,version}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat(id,buyer,msg('售后改稿还要另外收费吗？',true));await tick();
    const asked=await chat(id,admin);assert.equal(asked.reception?.phase,'buyer');assert.match(asked.messages.at(-1)!.text,/免费/);
    const claim=()=>jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true);
    assert.equal(await claim(),null);
    await chat(id,buyer,{...msg('底色改成蓝色'),quotedTicket:1});await tick();
    const task=await claim();assert.ok(task?.noPaidGeneration);assert.match(task.revisionNote,/蓝色/);assert.doesNotMatch(task.revisionNote,/费用|收费/);
    assert.equal((await listDispatchPushEvents(admin)).filter(e=>e.orderId===id).length,0);
    await jobs.fail(jobId,task.lease,'fixture');
  });
  await t.test('pilot: first local correction before receipt uses the same allowance and requires review and a fresh receipt',async()=>{
    const id='beforeReceipt';const {jobId,version,pair}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    const request=msg('底色改成蓝色，费用多少？',true);
    await chat(id,buyer,request);await chat(id,buyer,request);await tick();
    const first=await chat(id,admin);
    assert.equal(first.reception?.phase,'artist');assert.equal(first.messages[0].ticketState,'working');
    assert.match(first.messages.at(-1)!.text,/蓝色.*免费/);
    assert.equal(await dispatchOrderManager.confirm(id,buyer.id,0),null);
    await chat(id,buyer,{...msg('底色改成#15963A'),quotedTicket:1});await tick();
    const latest=(await chat(id,admin)).messages.filter(m=>m.role==='buyer').at(-1)!;
    assert.equal((await listDispatchPushEvents(admin)).filter(e=>e.orderId===id).length,0);
    const [rows]=await pool.execute<mysql.RowDataPacket[]>('SELECT note FROM dispatch_after_sale_work WHERE order_id=?',[id]);
    assert.equal(rows.length,1);assert.match(rows[0].note,/#15963A/);assert.doesNotMatch(rows[0].note,/蓝色/);
    assert.equal(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true),null);
    const task=(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true))!;
    assert.equal(task.noPaidGeneration,true);assert.equal(task.previousPsdKey,pair.psdKey);assert.equal(task.revisionNote,rows[0].note);
    assert.equal(task.roundRevisionNote,task.revisionNote);
    assert.deepEqual(task.requirements?.changes.map(c=>c.note),[task.revisionNote]);
    assert.equal((await jobs.workerBrief(jobId,task.lease)).note,task.revisionNote);
    const revised={...pair,effectKey:`dispatch-review/${jobId}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${jobId}/psd-${randomUUID()}.psd`,
      checks:{...pair.checks,flatSha256:hash('green'),generation:[]}};
    await jobs.submit(jobId,task.lease,revised,task.version,hash(task.revisionNote));
    const approve=(messageId:string)=>jobs.decide(jobId,task.version+1,'approve',undefined,undefined,'admin',[],task.version+1,undefined,messageId);
    await assert.rejects(approve(first.messages[0].id),{status:409});
    assert.equal(await dispatchOrderManager.confirm(id,buyer.id,0),null);
    assert.equal((await approve(latest.id)).deliveryVersion,1);
    assert.equal((await chat(id,buyer)).messages[0].ticketState,'resolved');
    assert.equal(await dispatchOrderManager.confirm(id,buyer.id,0),null);
    assert.equal((await dispatchOrderManager.confirm(id,buyer.id,1))?.status,'completed');
    await chat(id,buyer,msg('补全右上角星星',true));await tick();
    assert.equal((await chat(id,admin)).reception?.phase,'pending');
    assert.equal(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true),null);
  });
  await t.test('a mismatched return instruction blocks the merge and leaves the original task on hold',async()=>{
    const id='changedEvent';const {jobId,version}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat(id,buyer,msg('底色改成蓝色',true));await tick();
    await pool.execute("UPDATE dispatch_automation_review_messages SET note='另行核对' WHERE job_id=? AND review_version=?",[jobId,version]);
    await chat(id,buyer,{...msg('底色改成绿色'),quotedTicket:1});await tick();
    assert.equal((await chat(id,admin)).reception?.phase,'pending');
    assert.equal(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true),null);
    const [rows]=await pool.execute<mysql.RowDataPacket[]>('SELECT note FROM dispatch_after_sale_work WHERE order_id=?',[id]);
    assert.equal(rows.length,1);assert.match(rows[0].note,/蓝色/);
  });
  const repairFiles=(jobId:string,seed:string)=>({effectKey:`dispatch-review/${jobId}/effect-${randomUUID()}.png`,
    comparisonKey:`dispatch-review/${jobId}/comparison-${randomUUID()}.jpg`,psdKey:`dispatch-review/${jobId}/psd-${randomUUID()}.psd`,
    checks:{visualPassed:true,photoshopReopened:true,flatSha256:hash(seed),hollow:false,templateApplied:true,generation:[]}});
  await t.test('late additions after claim and during review replace the same task and invalidate old work',async()=>{
    const id='claimedRepair';const {jobId,version,pair}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat(id,buyer,msg('底色改成蓝色',true));await tick();
    const task=(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true))!;
    assert.match(task.revisionNote,/蓝色/);
    await chat(id,buyer,{...msg('还是改成绿色吧'),quotedTicket:1});await tick();
    assert.equal((await chat(id,admin)).reception?.phase,'artist');
    await assert.rejects(jobs.submit(jobId,task.lease,repairFiles(jobId,'blue'),task.version,hash(task.revisionNote)),{status:409});
    const claim=()=>jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true);
    const green=(await claim())!;
    assert.equal(green.roundRevisionNote,green.revisionNote);assert.match(green.revisionNote,/绿色/);assert.doesNotMatch(green.revisionNote,/蓝色/);
    await jobs.submit(jobId,green.lease,repairFiles(jobId,'green'),green.version,hash(green.revisionNote));
    await chat(id,buyer,{...msg('再补充一句，右上角的星星也补一下'),quotedTicket:1});await tick();
    await chat(id,buyer,msg('底色改成#15963A'));await tick();
    const latest=(await chat(id,admin)).messages.filter(m=>m.role==='buyer').at(-1)!;
    const approve=(version:number,selected=version)=>jobs.decide(jobId,version,'approve',undefined,undefined,'admin',[],selected,undefined,latest.id);
    await assert.rejects(approve(green.version+1),{status:409});
    const final=(await claim())!;assert.equal(final.previousPsdKey,pair.psdKey);assert.equal(final.noPaidGeneration,true);
    assert.match(final.revisionNote,/#15963A/);assert.match(final.revisionNote,/右上角的星星/);assert.doesNotMatch(final.revisionNote,/蓝色|绿色/);
    assert.equal(final.roundRevisionNote,final.revisionNote);assert.equal(await claim(),null);
    assert.equal((await pool.query<mysql.RowDataPacket[]>('SELECT COUNT(*) n FROM dispatch_after_sale_work WHERE order_id=?',[id]))[0][0].n,1);
    await jobs.submit(jobId,final.lease,repairFiles(jobId,'final'),final.version,hash(final.revisionNote));
    await assert.rejects(approve(final.version+1,green.version+1),{status:409});
    assert.equal((await approve(final.version+1)).deliveryVersion,1);
  });
  await t.test('a worker submission during debounce is held, replaced and not pushed for review',async()=>{
    const id='racingRepair';const {jobId,version,pair}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat(id,buyer,msg('底色改成蓝色',true));await tick();
    const claim=()=>jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true);
    const old=(await claim())!;
    await chat(id,buyer,{...msg('补充一下：底色改成绿色'),quotedTicket:1});
    await jobs.submit(jobId,old.lease,repairFiles(jobId,'blue'),old.version,hash(old.revisionNote));
    assert.equal((await listDispatchPushEvents(admin)).filter(e=>e.orderId===id).length,0);
    await assert.rejects(jobs.decide(jobId,old.version+1,'approve',undefined,undefined,'admin'),/刚补充/);
    await tick();const next=(await claim())!;
    assert.equal(next.previousPsdKey,pair.psdKey);assert.match(next.roundRevisionNote!,/绿色/);
    await chat(id,buyer,{...msg('底色改成绿色'),quotedTicket:1});await tick();
    assert.equal((await jobs.workerBrief(jobId,next.lease)).version,next.version);
    await jobs.fail(jobId,next.lease,'fixture');
  });
  await t.test('multiple prior edits need clarification, and another ticket cannot overwrite the active one',async()=>{
    const id='clarifyAgain';const {jobId,version}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat(id,buyer,msg('底色改成绿色；补全右上角星星',true));await tick();
    const claim=()=>jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true);
    const old=(await claim())!;
    await jobs.submit(jobId,old.lease,repairFiles(jobId,'both'),old.version,hash(old.revisionNote));
    await jobs.decide(jobId,old.version+1,'approve',undefined,undefined,'admin',[],old.version+1,undefined,(await chat(id,admin)).messages[0].id);
    await chat(id,buyer,msg('还是没修好',true));await tick();
    assert.equal((await chat(id,admin)).reception?.phase,'buyer');assert.equal(await claim(),null);
    await chat(id,buyer,{...msg('补全右上角星星'),quotedTicket:2});await tick();
    assert.equal((await chat(id,admin)).reception?.phase,'artist');
    await chat(id,buyer,{...msg('去掉右上角星星'),quotedTicket:1});await tick();
    assert.equal((await chat(id,admin)).reception?.phase,'pending');assert.equal(await claim(),null);
    const [rows]=await pool.execute<mysql.RowDataPacket[]>('SELECT note FROM dispatch_after_sale_work WHERE order_id=? AND ticket_no=2',[id]);
    assert.equal(rows.length,1);assert.match(rows[0].note,/补全/);assert.doesNotMatch(rows[0].note,/绿色|去掉/);
  });
  await t.test('first unclear dissatisfaction asks once; a clear answer goes to the artist, not staff',async()=>{
    const id='quality';const {jobId,version}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat(id,buyer,msg('怎么又没改好？',true));await tick();
    const asked=await chat(id,admin);
    assert.equal(asked.reception?.phase,'buyer');assert.match(asked.messages.at(-1)!.text,/哪/);
    assert.equal((await listDispatchPushEvents(admin)).filter(e=>e.orderId===id).length,0);
    const claim=()=>jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true);
    assert.equal(await claim(),null);
    await chat(id,buyer,{...msg('底色改成绿色'),quotedTicket:1});await tick();
    const task=(await claim())!;assert.match(task.revisionNote,/绿色/);assert.equal(task.noPaidGeneration,true);
    await jobs.fail(jobId,task.lease,'fixture');
  });
  await t.test('unclear again after clarification goes to staff once and leaves the ticket open',async()=>{
    const id='unclear';const {jobId,version}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat(id,buyer,msg('这张图我不满意',true));await tick();
    assert.equal((await chat(id,admin)).reception?.phase,'buyer');
    await chat(id,buyer,msg('还是不满意'));await tick();
    const pending=await chat(id,admin);assert.equal(pending.reception?.phase,'pending');
    assert.equal(pending.messages.at(-1)?.role,'buyer');
    assert.equal(pending.messages[0].ticketState,'open');assert.match(pending.reception!.handoff!.decision,/追问/);
    const events=async()=>(await listDispatchPushEvents(admin)).filter(e=>e.orderId===id);
    const first=await events();assert.equal(first.length,1);
    await chat(id,buyer,msg('再帮我看看'));await tick();assert.deepEqual(await events(),first);
    assert.equal((await chat(id,buyer)).messages.at(-1)!.role,'buyer');
  });
  await t.test('buyer can reopen the same defect after each delivery, before and after receipt',async()=>{
    const id='again';const {jobId,version,pair}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    const claim=()=>jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true);
    let previous=pair.psdKey;
    for (const [index,request] of ['这张图我不满意，底色改成蓝色','还是没修好，底色改成绿色','没修好，请继续修改'].entries()) {
      const no=index+1;
      const application=msg(request,true);
      await chat(id,buyer,application);await chat(id,buyer,application);await tick();
      const thread=await chat(id,admin);
      assert.equal(thread.reception?.phase,'artist',JSON.stringify(thread.reception));
      assert.equal(thread.messages.filter(m=>m.ticketState==='working').length,1);
      assert.equal(thread.messages.find(m=>m.ticketNo===no)?.ticketState,'working');
      if(no===2) {await chat(id,buyer,{...msg('底色改成#15963A'),quotedTicket:no});await tick();}
      const latest=(await chat(id,admin)).messages.filter(m=>m.role==='buyer').at(-1)!;
      const task=(await claim())!;
      assert.equal(task.previousPsdKey,previous);assert.equal(task.noPaidGeneration,true);assert.equal(task.roundRevisionNote,task.revisionNote);
      assert.match(task.revisionNote,no===1?/蓝色/:/#15963A/);
      assert.equal(await claim(),null);
      const files=repairFiles(jobId,String(no));previous=files.psdKey;
      await jobs.submit(jobId,task.lease,files,task.version,hash(task.revisionNote));
      assert.equal((await jobs.decide(jobId,task.version+1,'approve',undefined,undefined,'admin',[],task.version+1,undefined,latest.id)).deliveryVersion,no);
      const tickets=(await chat(id,buyer)).messages.filter(m=>m.ticketNo);
      assert.deepEqual(tickets.map(m=>m.ticketDelivery),Array.from({length:no},(_,i)=>i+1));
      if(no===2) assert.equal((await dispatchOrderManager.confirm(id,buyer.id,no))?.status,'completed');
    }
    await chat(id,buyer,msg('怎么又没改好？',true));await tick();
    const handoff=(await chat(id,admin)).reception;
    assert.equal(handoff?.phase,'pending');assert.match(handoff!.handoff!.decision,/3 次返稿/);assert.equal(await claim(),null);
  });
  for (const [id,text] of [['corner','补全右上角星星'],['edge','去掉图案边缘白边'],['copy','小字改成「hello」']]) {
    await t.test('unconfirmed local correction '+id,async()=>{
      const {jobId,version}=await create(id);await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
      await chat(id,buyer,msg(text,true));await tick();
      const task=await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true);
      assert.ok(task?.noPaidGeneration);assert.equal(task.revisionMode,'artwork');
      await jobs.fail(jobId,task.lease,'fixture');
    });
  }
  for (const [id,text] of [['finish','不要镂空了'],['whole','隐藏全部元素，只保留底色'],['layer','只改PSD分层'],['extra','再加一套配色'],['keep','绿色保留']]) {
    await t.test('no unconfirmed automatic work for '+id,async()=>{
      const {jobId,version}=await create(id);await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
      await chat(id,buyer,msg(text,true));await tick();
      const data=await chat(id,admin);assert.equal(data.reception?.phase,'pending');assert.equal(data.messages[0].ticketState,'open');
      assert.equal(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true),null);
    });
  }
  await t.test('dispatch on another ticket or a failed submission cannot acknowledge a handoff',async()=>{
    const id='otherrepair';const {jobId,version}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat(id,buyer,msg('底色改成蓝色，为什么重复扣费？',true));await tick();
    await chat(id,buyer,msg('补全右上角星星',true));
    const before=await chat(id,admin);
    const assign=(ticketNo:number)=>requestAfterSaleWork(id,admin,0,'调整画面',
      {clientId:randomUUID(),fingerprint:hash(id)},async()=>{throw Error('upload failed');},
      {ticketNo,buyerMessageId:before.messages.find(m=>m.ticketNo===ticketNo)!.id});
    await assert.rejects(assign(2),{status:409});
    await assert.rejects(assign(1),/upload failed/);
    const after=await chat(id,admin);
    assert.equal(after.reception?.phase,'pending');assert.equal(after.reception?.revision,before.reception?.revision);
    assert.deepEqual(after.messages.filter(m=>m.ticketNo).map(m=>m.ticketState),['open','open']);
  });
  await t.test('staff dispatch takes over only the checked ticket, releasing the artist without resuming the bot',async()=>{
    const id='staffrepair';const {jobId,version}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat(id,buyer,msg('底色改成蓝色，为什么重复扣费？',true));await tick();
    const first=(await chat(id,admin)).messages[0];
    assert.equal((await chat(id,admin)).reception?.phase,'pending');
    await chat(id,buyer,{...msg('底色改成绿色'),quotedTicket:1});
    const latest=(await chat(id,admin)).messages.at(-1)!;
    const assign=(buyerMessageId:string)=>requestAfterSaleWork(id,admin,0,'底色改成绿色',
      {clientId:randomUUID(),fingerprint:hash(id)},async()=>[],{ticketNo:1,buyerMessageId});
    await assert.rejects(assign(first.id),{status:409});
    assert.ok((await chat(id,admin)).reception?.handoff);
    await assign(latest.id);
    const task=await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true);
    assert.ok(task);assert.match(task.revisionNote,/绿色/);
    const state=(await chat(id,admin)).reception;
    assert.equal(state?.phase,'human');assert.equal(state?.handoff,undefined);
    await chat(id,buyer,msg('怎么下单'));await tick();
    assert.equal((await chat(id,buyer)).messages.at(-1)?.role,'buyer');
    await jobs.fail(jobId,task.lease,'fixture');
  });
  delete process.env.SUPPORT_V2_ENABLED;
  await t.test('asking about cost never withdraws a queued legacy repair',async()=>{
    const id='legacyfee';const {jobId,version}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await pool.execute("UPDATE dispatch_orders SET status='completed',confirmed_at=UTC_TIMESTAMP() WHERE id=?",[id]);
    await chat(id,buyer,msg('底色改成绿色',true));await tick();
    await chat(id,buyer,{...msg('还需要另外收费吗？'),quotedTicket:1});await tick();
    const thread=await chat(id,buyer);assert.equal(thread.messages[0].ticketState,'working');assert.match(thread.messages.at(-1)!.text,/免费/);
    const task=await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true);
    assert.ok(task?.noPaidGeneration);assert.match(task.revisionNote,/绿色/);
    await jobs.fail(jobId,task.lease,'fixture');
  });
  await t.test('legacy reception still needs receipt for a first repair',async()=>{
    const id='legacyreceipt';const {jobId,version}=await create(id);
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat(id,buyer,msg('底色改成蓝色',true));await tick();
    assert.equal((await chat(id,admin)).messages[0].ticketState,'open');
    assert.equal(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true),null);
  });
  for (const [id,request] of [['art','去掉图案边缘白边'],['layers','只改PSD分层'],['conflict','底色改成蓝色']]) {
    await t.test('first repair '+id,async()=>{
      const {jobId,version,pair}=await create(id);
      await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
      await pool.execute("UPDATE dispatch_orders SET status='completed',confirmed_at=UTC_TIMESTAMP() WHERE id=?",[id]);
      await chat(id,buyer,msg(request,true));
      if (id==='conflict') await chat(id,buyer,msg('底色改成红色'));
      await tick();
      const thread=await chat(id,admin);
      if (id==='conflict') {assert.equal(thread.messages[0].ticketState,'open');assert.ok(thread.reception?.human);return;}
      assert.equal(thread.messages[0].ticketState,'working',JSON.stringify(thread.reception));
      assert.doesNotMatch(thread.messages.at(-1)!.text,/审核|提审|安排画师|派修/);
      assert.equal(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true),null);
      const task=(await jobs.claimOrder('DP'+id,undefined,undefined,undefined,true,true,true))!;
      assert.equal(task.noPaidGeneration,true);
      assert.equal(task.previousPsdKey,pair.psdKey);
      assert.equal(task.revisionMode,id==='art'?'artwork':'layers');
      assert.equal((await jobs.workerBrief(jobId,task.lease)).noPaidGeneration,true);
      if (id==='layers') assert.equal(task.flatSha256,pair.checks.flatSha256);
      if (id==='art') {
        const revised={...pair,effectKey:`dispatch-review/${jobId}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${jobId}/psd-${randomUUID()}.psd`,
          checks:{...pair.checks,flatSha256:hash('revised'),generation:[]}};
        await assert.rejects(jobs.submit(jobId,task.lease,pair,task.version,hash(task.revisionNote)),{status:409});
        await jobs.submit(jobId,task.lease,revised,task.version,hash(task.revisionNote));
        const learned=async()=> (await pool.query<mysql.RowDataPacket[]>('SELECT artist_check FROM dispatch_after_sale_work WHERE job_id=?',[jobId]))[0][0].artist_check;
        assert.equal(await learned(),null);
        await jobs.decide(jobId,task.version+1,'approve',undefined,undefined,'admin',[],task.version+1,undefined,thread.messages[0].id);
        assert.equal(await learned(),'edges');
      }
      await chat(id,buyer,msg(request,true));await tick();
      assert.ok((await chat(id,admin)).reception?.human);
      if (id==='layers') await jobs.fail(jobId,task.lease,'fixture');
    });
  }
});
