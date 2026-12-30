import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import dns from 'node:dns/promises';
import sharp from 'sharp';
import {decideTurn, servicePilot} from '@/lib/servicePilot';

test('pilot is opt-in; billing, privacy and handoff decisions take priority',t=>{
  const env={...process.env};t.after(()=>{process.env=env;});
  Object.assign(process.env,{SUPPORT_V2_ENABLED:'1',SUPPORT_V2_BUYERS:'abc, xy'});
  assert.equal(servicePilot('xy'),true);assert.equal(servicePilot('ab'),false);
  process.env.SUPPORT_V2_BUYERS='*';assert.equal(servicePilot('abc'),false);
  for (const text of ['可以便宜一点吗','退款','请转人工','再加一套配色','投诉'])
    assert.equal(decideTurn([{text,attachments:[]}],true).kind,'handoff');
});

test('442: only authorized downsampled images, bounded edits, no URL, cross-account file, raw answer or retry',async t=>{
  const env={...process.env};t.after(()=>{process.env=env;});
  Object.assign(process.env,{RUNNINGHUB_API_KEY:'fixture',ALIYUN_OSS_REGION:'oss-cn-hangzhou',ALIYUN_OSS_BUCKET:'fixture',ALIYUN_OSS_ACCESS_KEY_ID:'test',ALIYUN_OSS_ACCESS_KEY_SECRET:'test'});
  t.mock.method(dns,'lookup',async()=>[{address:'1.1.1.1',family:4}]);
  const {understand}=await import('./serviceDecision');
  const src='https://fixture.oss-cn-hangzhou.aliyuncs.com/uploads/';
  const context={buyer:'buyer',history:['客户：手机 12345678901'],order:{sourceImageUrl:src+'dispatch-reference/buyer/1_1.png',note:'保留绿色背景',hollow:true,comparisonImageUrl:null}};
  const turn=['不要镂空','绿色保留','右上角那个也补一下'].map(text=>({text,attachments:[]}));
  const buf=await sharp({create:{width:1300,height:320,channels:3,background:'#00ff00'}}).png().toBuffer();
  let calls=0,mode='edit';
  const sent:string[]=[];
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if (String(url).startsWith(src)) return new Response(new Uint8Array(buf),{headers:{'Content-Type':'image/png'}});
    calls++;sent.push(String(init.body));
    if (mode==='fail') throw Error('offline');
    const result={intent:'change',action:mode,target:'右上角',object:'图案',edit:'补全',uncertainty:mode==='clarify'?'位置':'无'};
    return Response.json({choices:[{message:{content:JSON.stringify(result)}}],usage:{total_tokens:200}});
  });
  const result=await understand(turn,context);
  assert.equal(result.kind,'change',JSON.stringify(result));
  assert.deepEqual(result.changes.map(c=>c.field),['finish','保留色','右上角图案']);
  assert.equal(result.changes[0].hollow,false);assert.equal(calls,1);
  assert.doesNotMatch(sent[0],/aliyuncs|12345678901|Signature/);
  const picture=JSON.parse(sent[0]).messages[1].content[1].image_url.url;
  assert.equal((await sharp(Buffer.from(picture.split(',')[1],'base64')).metadata()).width,1024);
  mode='clarify';assert.deepEqual(await understand(turn,context),{kind:'clarify',text:'您说的右上角具体是哪个图案？可以圈出来发给我。'});
  mode='fail';assert.equal((await understand(turn,context)).kind,'handoff');assert.equal(calls,3);
  const foreign={text:'这块画错了',attachments:[{name:'1.jpg',url:src+'support-feedback/other/1_1.jpg',size:20}]};
  assert.equal((await understand([foreign],context)).kind,'handoff');assert.equal(calls,3);
  await t.test('442 original messages and annotation reach the leased artist after one clarification',{skip:!process.env.DISPATCH_TEST_MYSQL_SOCKET},async()=>{
    const socketPath=process.env.DISPATCH_TEST_MYSQL_SOCKET!;
    const database='service_vision_'+randomUUID().replaceAll('-','');
    const root=await mysql.createConnection({socketPath,user:'root'});
    await root.query('CREATE DATABASE '+database+' CHARACTER SET utf8mb4');
    Object.assign(process.env,{MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath)}`,
      SUPPORT_V2_ENABLED:'1',SUPPORT_V2_BUYERS:'buyer',DISPATCH_AUTOMATION_DESIGNER_IDS:'artist',DISPATCH_SINGLE_REVIEW:'1'});
    const {initializeDatabase}=await import('./init-db');const {getMysqlPool}=await import('./client');
    const {databaseRevisionConversation:chat}=await import('./dispatchRevisionManager');
    const {dispatchAutomation:jobs}=await import('./dispatchAutomation');
    const {processReception}=await import('./dispatchReception');
    const {standardMaterialTemplate}=await import('@/lib/dispatchTemplates');
    const pool=await getMysqlPool();
    try {
      await initializeDatabase();
      await pool.query("INSERT INTO users(id,username,password,is_designer) VALUES ('artist','画师','x',1),('buyer','买家','x',0)");
      await pool.query('UPDATE dispatch_automation_settings SET enabled=1');
      await pool.execute(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours,hollow,created_at)
        VALUES ('vision','DPvision','buyer','实拍',?,'通用',?,24,1,NOW()-INTERVAL 4 MINUTE)`,[context.order.sourceImageUrl,JSON.stringify({id:standardMaterialTemplate('通用')!.id})]);
      const initial=(await jobs.claimOrder('DPvision',undefined,undefined,undefined,true))!;
      const buyer={id:'buyer',username:'买家',isAdmin:false,isDesigner:false};
      const tick=async()=>{await pool.query('UPDATE dispatch_orders SET service_due=UTC_TIMESTAMP(3) WHERE service_due IS NOT NULL');await processReception();};
      const annotation={name:'圈选.png',url:src+'support-feedback/buyer/1_2.png',size:buf.length};
      mode='clarify';
      for (const {text} of turn) await chat('vision',buyer,{description:text,attachments:text.startsWith('右上角')?[annotation]:[],clientId:randomUUID()});
      await tick();assert.match((await chat('vision',buyer)).messages.at(-1)!.text,/右上角具体/);
      await chat('vision',buyer,{description:'是星星',attachments:[],clientId:randomUUID()});
      mode='edit';await tick();
      const assigned=await jobs.claimOrder('DPvision',undefined,undefined,undefined,true,true,true);
      assert.ok(assigned,JSON.stringify((await chat('vision',buyer)).reception));
      assert.equal(assigned.jobId,initial.jobId);assert.equal(assigned.order.hollow,false);
      assert.match(assigned.revisionNote,/实底.*\n保留绿色.*\n补全右上角的星星/);
      assert.deepEqual(assigned.revisionAttachments,[annotation]);assert.equal(assigned.noPaidGeneration,true);
      await assert.rejects(jobs.workerBrief(initial.jobId,initial.lease),{status:409});
    } finally {await pool.end();await root.query('DROP DATABASE '+database);await root.end();}
  });
});
