import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import {getMysqlPool} from './client';
import {initializeDatabase} from './init-db';
import {databaseRevisionConversation as chat} from './dispatchRevisionManager';
import {processReception,setReception,classifyQuestion} from './dispatchReception';
import {dispatchAutomation as jobs} from './dispatchAutomation';
import {receptionIntent} from '@/lib/dispatchReception';
import {standardMaterialTemplate} from '@/lib/dispatchTemplates';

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
  await t.test('a screenshot ticket gets one receipt and remains actionable',async()=>{
    const {jobId,version}=await create('shot');
    await jobs.decide(jobId,version,'approve',undefined,undefined,'admin');
    await chat('shot',buyer,{...msg('这块文案看不清 不够清晰',true),attachments:[{name:'shot.jpg',url:'/fixture/shot.jpg',size:123}]});
    await tick();await tick();
    const thread=await chat('shot',admin);
    assert.equal(thread.messages.length,2);
    assert.equal(thread.messages[0].ticketState,'open');
    assert.equal(thread.messages[1].quotedTicket,1);
    assert.match(thread.messages[1].text,/附件.*文字清晰度/);
    assert.ok(thread.reception?.human);
    const {replyTimes}=await import('./dispatchTicketReplies');
    const {asked,handled}=replyTimes('d');
    const [rows]=await pool.query<mysql.RowDataPacket[]>(`SELECT ${asked}>${handled} pending FROM dispatch_orders d WHERE id='shot'`);
    assert.equal(rows[0].pending,1);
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
