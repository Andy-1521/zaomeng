import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("staff can route a new ticket or its existing queued manual job to automation on the delivered files", {skip:!socketPath}, async t=>{
  const dbName = "dispatch_handoff_" + randomUUID().replaceAll("-","");
  Object.assign(process.env,{ALIYUN_OSS_REGION:"oss-cn-hangzhou",ALIYUN_OSS_BUCKET:"fixture",ALIYUN_OSS_ACCESS_KEY_ID:"fixture",ALIYUN_OSS_ACCESS_KEY_SECRET:"fixture"});
  // Database modules can initialize storage as a transitive import.
  const [{dispatchAutomation},{getMysqlPool},{initializeDatabase}] = await Promise.all([
    import('./dispatchAutomation'),import('./client'),import('./init-db')]);
  const [work,worker,revision,{requestAfterSaleWork,startManualAfterSaleWork,submitManualAfterSaleDraft},orders]=await Promise.all([
    import("@/app/api/dispatch/orders/[id]/after-sale-work/route"),import("@/app/api/dispatch/automation/worker/route"),
    import("@/app/api/dispatch/orders/[id]/revision/route"),import("./dispatchAfterSaleWork"),import('@/app/api/dispatch/orders/route')]);
  const root = await mysql.createConnection({socketPath,user:"root"});
  process.env.MYSQL_URL = "mysql://root@localhost/"+dbName+"?socketPath="+encodeURIComponent(socketPath!);
  process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = "disabled,buyer,robot";
  process.env.DISPATCH_WORKER_TOKEN = randomUUID();
  const base = "http://localhost/api/dispatch/orders/";
  function request(order:string,user:string, method="GET", body?:FormData|object) {
    const req = new NextRequest(base+order+"/after-sale-work",{method,
      body:body instanceof FormData ? body : body && JSON.stringify(body)});
    req.cookies.set("user",createAuthCookieValue({id:user}));
    return req;
  }
  const ctx = (id:string) => ({params:Promise.resolve({id})});
  try {
    await root.query("CREATE DATABASE "+dbName+" CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_admin,is_designer,is_active) VALUES ('staff','审核员','x',1,0,1),('buyer','买家','x',0,1,1),('artist','手工画师','x',0,1,1),('robot','自动画师','x',0,1,1),('disabled','停用','x',0,1,0)");
    const effectKey = "dispatch-comparisons/artist/manual.png";
    const psdKey = "dispatch-source/artist/manual.psd";
    const effect = "https://fixture.oss-cn-hangzhou.aliyuncs.com/"+effectKey;
    const seed = async (order:string) => {
      await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,designer_user_id,designer_name,status,comparison_image_url,source_file_key) VALUES (?,?, 'buyer','测试','/photo','菲林壳',24,'artist','手工画师','delivered',?,?)",[order,"DP"+order,effect,psdKey]);
      await pool.query("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,ticket_no,ticket_state,attachments,created_at) VALUES (?,?,'buyer','buyer','请调整底色',1,'open','[]',UTC_TIMESTAMP())",['m-'+order,order]);
    }
    await seed("queued"); await seed("new");
    await pool.query("INSERT INTO dispatch_delivery_versions(order_id,version,designer_id,designer_name,comparison_image_url,source_file_key,buyer_messages) VALUES ('queued',0,'artist','手工画师',?,?,0)",[effect,psdKey]);
    const read = async(order:string, user="staff") => (await (await work.GET(request(order,user),ctx(order))).json()).data;
    const thread=async(order:string,id:string)=> (await (await revision.GET(request(order,id),ctx(order))).json()).data;
    const historyFor = async (order:string, user='staff') => {
      const req = request(order,user);
      req.nextUrl.searchParams.set('progress','1');
      const response = await revision.GET(req,ctx(order));
      assert.equal(response.status,200);
      return (await response.json()).data.ticketReviews as Array<{
        ticketNo:number; kind:string; version:number; number?:number; at:string|null;
        by?:{name:string}; handEdited?:boolean; deliveryVersion?:number; plate?:boolean;
      }>;
    };
    const list = async(order:string,user='staff') => {
      const req = new NextRequest(`${base}?view=${user==='staff' ? 'hall' : 'mine'}&order=${order}`);
      req.cookies.set('user',createAuthCookieValue({id:user}));
      const response = await orders.GET(req);
      assert.equal(response.status,200);
      return (await response.json()).data.find((row:{id:string})=>row.id===order);
    };
    const progress = async(order:string,stage:string|null,reviewCount=0,ticketNo=1) => {
      const expected = stage && {ticketNo,stage,reviewCount};
      const buyer = await thread(order,'buyer');
      const visible=stage && {ticketNo,stage:stage==='review'?'working':stage,reviewCount:0};
      assert.deepEqual(buyer.ticketProgress,visible);
      assert.ok(!('workingTask' in buyer));
      assert.deepEqual((await thread(order,'staff')).ticketProgress,expected);
      assert.deepEqual((await list(order)).ticketProgress,expected);
    };
    const approve = async(order:string,jobId:string,version:number,ticketNo=1,selectedVersion=version) => {
      const ticket = (await thread(order,'staff')).messages.find((m:{ticketNo?:number})=>m.ticketNo===ticketNo);
      return dispatchAutomation.decide(jobId,version,'approve',undefined,undefined,'staff',[],selectedVersion,undefined,ticket.id);
    };
    const send = (order:string,target?:string,note="保留原分层") => {
      const form = new FormData();
      form.set("deliveryVersion","0"); form.set("ticketNo","1"); form.set("note",note);
      form.set('buyerMessageId','m-'+order);
      form.set("clientId",randomUUID()); form.set("jobVersion","");
      if (target) form.set("target",target);
      return work.POST(request(order,"staff","POST",form),ctx(order));
    };
    assert.deepEqual((await read("new")).automationHandoff,{jobVersion:null,ticketNo:null,queued:false});
    assert.equal((await send("queued")).status,200);
    await progress('queued','assigned');
    await pool.query("UPDATE dispatch_automation_jobs SET version=2 WHERE order_id='queued'");
    assert.deepEqual((await read("queued")).automationHandoff,{jobVersion:2,ticketNo:1,queued:true,note:'保留原分层',attachmentCount:0,plate:false});
    assert.equal((await read("queued","artist")).automationHandoff,null);
    const move = (user:string, jobVersion=2, ticketNo=1) => work.PATCH(request("queued",user,"PATCH",{jobVersion,ticketNo,deliveryVersion:0,buyerMessageId:'m-queued'}),ctx("queued"));
    assert.equal((await move("buyer")).status,403);
    assert.equal((await move("artist")).status,403);
    assert.equal((await move("staff",1)).status,409);
    assert.equal((await move("staff",2,2)).status,409);
    const moves = await Promise.all([move("staff"),move("staff")]);
    assert.deepEqual(moves.map(r=>r.status).sort(),[200,409]);
    assert.equal((await read("queued","artist")).manualTask,null);
    assert.equal((await thread('queued','staff')).workingTask.artistName,'自动画师');
    await progress('queued','assigned');
    assert.equal((await send("new","automation")).status,200);
    await pool.query("UPDATE dispatch_automation_settings SET enabled=0");
    for (let i=0;i<2;i++) {
      const req:NextRequest = new NextRequest(base,{method:"POST",headers:{authorization:"Bearer "+process.env.DISPATCH_WORKER_TOKEN},body:JSON.stringify({action:"claim",slots:1,twoStage:true})});
      const result:{message?:string;job?:{jobId:string;lease:string;version:number;order:{id:string};previousEffectUrl:string;previousPsdUrl:string;revisionNote:string}}=await (await worker.POST(req)).json();
      assert.ok(result.job,result.message);
      const job = result.job;
      assert.equal(new URL(job.previousEffectUrl).pathname,"/"+effectKey);
      assert.equal(new URL(job.previousPsdUrl).pathname,"/"+psdKey);
      assert.equal(job.revisionNote,"保留原分层");
      await progress(job.order.id,'working');
      const firstClaim = (await historyFor(job.order.id)).at(-1);
      assert.deepEqual([firstClaim?.kind,firstClaim?.version,firstClaim?.by?.name],['started',job.version,'自动画师']);
      assert.ok(firstClaim?.at);
      await pool.query('UPDATE dispatch_automation_jobs SET updated_at = UTC_TIMESTAMP(3) - INTERVAL 2 MINUTE WHERE id=?',[job.jobId]);
      await progress(job.order.id,'paused');
      await dispatchAutomation.renew(job.jobId,job.lease,'verify');
      await progress(job.order.id,'working');
      assert.deepEqual((await historyFor(job.order.id)).at(-1),firstClaim,'heartbeats must not move the acceptance time');
      assert.equal(await dispatchAutomation.claim(1),null);
      const assets={effectKey:"dispatch-review/"+job.jobId+"/effect-"+randomUUID()+".png",psdKey:"dispatch-review/"+job.jobId+"/psd-"+randomUUID()+".psd",
        comparisonKey:"dispatch-review/"+job.jobId+"/comparison-"+randomUUID()+".png"};
      const flat=await dispatchAutomation.submitFlat(job.jobId,job.lease,job.version,assets.effectKey,assets.comparisonKey);
      await progress(job.order.id,'review',1);
      const ticket = (await thread(job.order.id,'staff')).messages.find((m:{ticketNo?:number})=>m.ticketNo===1);
      const plate = (messageId?:string) => dispatchAutomation.decide(job.jobId,flat.version,'plate',undefined,undefined,'staff',[],flat.version,undefined,messageId);
      await assert.rejects(plate(),{status:409,message:/工单 #1/});
      await assert.rejects(plate(randomUUID()),{status:409,message:/工单 #1/});
      await progress(job.order.id,'review',1);
      const confirmed = await plate(ticket.id);
      assert.deepEqual(await plate(ticket.id),confirmed);
      await progress(job.order.id,'assigned',1);
      const resume=(await dispatchAutomation.claim(1,true))!;
      await dispatchAutomation.submit(job.jobId,resume.lease,assets,resume.version);
      await progress(job.order.id,'review',2);
      await approve(job.order.id,job.jobId,resume.version+1);
      await progress(job.order.id,null);
      const events = await historyFor(job.order.id);
      const start = job.order.id==='queued' ? ['assigned','reassigned'] : ['assigned'];
      assert.deepEqual(events.map(e=>e.kind),[...start,'started','submitted','plate','started','submitted']);
      assert.equal(events.at(-3)?.version,flat.version);
      assert.deepEqual(events.filter(e=>e.kind==='started').map(e=>[e.version,!!e.plate]),[[job.version,false],[resume.version,true]]);
      assert.equal(events.at(-1)?.deliveryVersion,1);
      assert.equal(events.at(-1)?.by?.name,'自动画师');
      assert.deepEqual(events.at(-5),firstClaim);
      assert.equal(await historyFor(job.order.id,'buyer'),undefined);
      assert.ok(!('ticketReviews' in await thread(job.order.id,'staff')));
      assert.equal((await list(job.order.id)).deliveryVersions[1].ticketNo,1);
      assert.equal((await list(job.order.id)).deliveryVersions[1].submittedBy?.name,'自动画师');
      assert.equal((await thread(job.order.id,'staff')).timeline.at(-1).submittedBy?.name,'自动画师');
      assert.ok(!JSON.stringify((await thread(job.order.id,'buyer')).timeline).includes('自动画师'));
      const [history]=await pool.query<mysql.RowDataPacket[]>("SELECT version,source_file_key,designer_id FROM dispatch_delivery_versions WHERE order_id=? ORDER BY version",[job.order.id]);
      assert.deepEqual(history.map(x=>x.source_file_key),[psdKey,assets.psdKey]);
      assert.equal(history[0].designer_id,"artist");
      assert.equal(history[1].designer_id,"artist");
      const [order]=await pool.query<mysql.RowDataPacket[]>("SELECT designer_user_id,status FROM dispatch_orders WHERE id=?",[job.order.id]);
      assert.deepEqual([order[0].designer_user_id,order[0].status],["artist","delivered"]);
    }
    const [tickets]=await pool.query<mysql.RowDataPacket[]>("SELECT ticket_state,ticket_delivery FROM dispatch_revision_messages");
    assert.deepEqual(tickets.map(t=>[t.ticket_state,t.ticket_delivery]),[["resolved",1],["resolved",1]]);
    const [audits]=await pool.query<mysql.RowDataPacket[]>("SELECT reviewer_id,note FROM dispatch_automation_review_messages WHERE message_kind='reassign'");
    assert.equal(audits.length,2);
    assert.ok(audits.every(row=>row.reviewer_id==="staff" && row.note.includes("自动画师")));
    await seed("no-psd");
    await pool.query("UPDATE dispatch_orders SET source_file_key=NULL WHERE id='no-psd'");
    const noPsd=await send("no-psd","automation");
    assert.equal(noPsd.status,409); assert.match((await noPsd.json()).message,/缺少.*PSD/);
    assert.equal((await read("no-psd")).eligible,true);
    assert.equal((await read("no-psd")).jobId,null);
    await seed("image-only");
    await pool.query("UPDATE dispatch_orders SET source_file_key=NULL,material='通用',material_template=JSON_OBJECT('imageOnly', TRUE) WHERE id='image-only'");
    assert.equal((await read("image-only")).imageOnly,true);
    assert.equal((await send("image-only","automation","加粗线条")).status,200);
    assert.equal(await dispatchAutomation.claim(1),null);
    const again=(await dispatchAutomation.claim(1,true))!;
    assert.equal(again.order.id,"image-only");
    assert.equal(again.previousPsdKey,null);
    assert.equal(again.previousDeliveryEffect,effect);
    const newEffect=`dispatch-review/${again.jobId}/effect-${randomUUID()}.png`;
    const newComparison=`dispatch-review/${again.jobId}/comparison-${randomUUID()}.png`;
    await dispatchAutomation.decide(again.jobId,again.version,'supplement','边缘保持原色',undefined,'staff');
    const stale = await dispatchAutomation.submitFlat(again.jobId,again.lease,again.version,newEffect,newComparison);
    assert.equal(stale.status,'queued');
    await progress('image-only','assigned',0);
    for (const [reason,label] of [
      ['Photoshop 暂存盘已满','Photoshop 暂存盘已满'],
      ['制作端无法创建工作目录，本轮未开始制作','画师工作目录不可写'],
      ['制作端无法写入跟单状态，本轮未开始制作','画师工作目录不可写'],
      ['画师制作进程未完成，Windows 报告系统提交额度不足','制作电脑内存分配失败'],
    ]) {
      const interrupted = (await dispatchAutomation.claim(1,true))!;
      await dispatchAutomation.fail(interrupted.jobId,interrupted.lease,reason,{nextStep:'请检查制作电脑',images:[]});
      await progress('image-only','paused',0);
      assert.equal((await historyFor('image-only')).at(-1)?.kind,'interrupted');
      const failure=(await list('image-only')).artworkReview;
      assert.equal(failure.awaitingReply,false);
      assert.equal(failure.failureLabel,label);
      await dispatchAutomation.decide(interrupted.jobId,interrupted.version+1,'retry',undefined,undefined,'staff');
      await progress('image-only','assigned',0);
    }
    const question = (await dispatchAutomation.claim(1,true))!;
    await dispatchAutomation.fail(question.jobId,question.lease,'请核对文字',{nextStep:'请确认文字方向',images:[]});
    assert.equal((await historyFor('image-only')).at(-1)?.kind,'question');
    await dispatchAutomation.decide(question.jobId,question.version+1,'revise','按原方向',undefined,'staff');
    const retried = (await dispatchAutomation.claim(1,true))!;
    const latest=await dispatchAutomation.submitFlat(again.jobId,retried.lease,retried.version,newEffect,newComparison,{supersededBeforeReview:true});
    await progress('image-only','review',1);
    const replacedImage=await dispatchAutomation.decide(again.jobId,latest.version,'replace',undefined,
      {effectKey:`dispatch-review/${again.jobId}/effect-${randomUUID()}.png`},'staff');
    await approve('image-only',again.jobId,replacedImage.version,1,latest.version);
    const imageReviews = await historyFor('image-only');
    assert.equal(imageReviews.filter(e=>e.kind==='interrupted').length,4);
    assert.equal(imageReviews.filter(e=>e.kind==='question').length,1);
    assert.doesNotMatch(JSON.stringify(imageReviews),/Photoshop|Windows|检查制作电脑|请确认文字方向/);
    assert.deepEqual(imageReviews.filter(e=>e.kind==='submitted').map(e=>[e.number,e.version,e.deliveryVersion]),
      [[1,latest.version,1],[2,replacedImage.version,undefined]],'only reviewed submissions count; delivery can select an earlier draft');
    const selected=(await list('image-only')).deliveryVersions[1];
    assert.equal(selected.submittedBy?.name,'自动画师');
    assert.ok(!selected.handEdited);
    const [imageHistory]=await pool.query<mysql.RowDataPacket[]>("SELECT version,source_file_key FROM dispatch_delivery_versions WHERE order_id='image-only' ORDER BY version");
    assert.deepEqual(imageHistory.map(row=>[row.version,row.source_file_key]),[[0,null],[1,null]]);
    await seed("no-effect");
    await pool.query("INSERT INTO dispatch_delivery_versions(order_id,version,designer_id,designer_name,source_file_key,buyer_messages) VALUES ('no-effect',0,'artist','手工画师',?,0)",[psdKey]);
    assert.equal((await send("no-effect")).status,200);
    const noEffect=await work.PATCH(request("no-effect","staff","PATCH",{jobVersion:1,ticketNo:1,deliveryVersion:0,buyerMessageId:'m-no-effect'}),ctx("no-effect"));
    assert.equal(noEffect.status,409); assert.match((await noEffect.json()).message,/缺少.*效果图/);
    const stillManual = await read("no-effect","artist");
    assert.equal(stillManual.route,"manual"); assert.equal(stillManual.manualTask.canSubmit,true);
    assert.equal(stillManual.manualTask.version,1);
    await seed("text");
    await pool.query("UPDATE users SET is_designer=0 WHERE id='buyer'");
    assert.ok(!('submittedBy' in (await list('queued','buyer')).deliveryVersions[1]));
    assert.equal((await read("text")).hollow,false);
    assert.equal((await send("text",undefined,"整单恢复镂空")).status,200);
    assert.equal((await read("text")).hollow,true);
    const staff={id:"staff",username:"审核员",isReviewer:false,isAdmin:true,isDesigner:false};
    const queued = await thread("text","staff");
    const task=queued.workingTask;
    assert.deepEqual(task,{jobId:(await read("text")).jobId,jobVersion:1,ticketNo:1,status:"queued",mode:"manual",artistName:'手工画师'});
    assert.ok(!(await thread("text","buyer")).workingTask);
    const resolve = (jobVersion:number,clientId=randomUUID()) => revision.POST(request("text","staff","POST",{
      description:"已与买家核对，无需修改",resolvesTicket:1,clientId,jobVersion,buyerMessageId:queued.messages[0].id}),ctx("text"));
    assert.equal((await resolve(0)).status,409);
    const closeId=randomUUID();
    assert.equal((await resolve(1,closeId)).status,200);
    assert.equal((await resolve(1,closeId)).status,200);
    assert.equal((await thread("text","staff")).workingTask,null);
    await progress('text',null);
    assert.equal((await read("text")).hollow,false, 'closing without delivery must discard the pending finish');
    const [closed]=await pool.query<mysql.RowDataPacket[]>("SELECT status,version FROM dispatch_automation_jobs WHERE order_id='text'");
    assert.deepEqual([closed[0].status,closed[0].version],["closed",2]);
    await revision.POST(request("text","buyer","POST",{newTicket:true,clientId:randomUUID(),description:"第二次申请"}),ctx("text"));
    const form = new FormData();
    const secondMessage = (await thread('text','staff')).messages.at(-1).id;
    form.set('buyerMessageId',secondMessage);
    for (const [k,v] of Object.entries({deliveryVersion:"0",ticketNo:"2",clientId:randomUUID(),note:"整单恢复镂空"})) form.set(k,v);
    assert.equal((await work.POST(request("text","staff","POST",form),ctx("text"))).status,200);
    const next=(await thread("text","staff")).workingTask;
    assert.equal(next.ticketNo,2);
    await progress('text','assigned',0,2);
    assert.deepEqual((await list('text','buyer')).ticketProgress,{ticketNo:2,stage:'assigned',reviewCount:0});
    const req={clientId:randomUUID(),fingerprint:randomUUID()};
    let uploads=0;
    const draft=(ticketNo:number, version=next.jobVersion)=>submitManualAfterSaleDraft("text",staff,version,req,async(jobId:string)=>{
      uploads++;
      return {effectKey:`dispatch-review/${jobId}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${jobId}/psd-${randomUUID()}.psd`};
    },{ticketNo,buyerMessageId:secondMessage});
    await assert.rejects(draft(1),/工单/);
    await assert.rejects(draft(2,next.jobVersion-1),/更新/);
    const [a,b]=await Promise.all([draft(2),draft(2)]);
    assert.deepEqual(a,b); assert.equal(a.jobId,next.jobId); assert.equal(uploads,1);
    const [replaced]=await pool.query<mysql.RowDataPacket[]>("SELECT source FROM dispatch_automation_drafts WHERE job_id=? AND review_version=?",[a.jobId,a.version]);
    assert.equal(replaced[0].source,"replacement");
    const blockedResolve = await revision.POST(request("text","staff","POST",{description:"草稿在审核",resolvesTicket:2,clientId:randomUUID(),jobVersion:a.version}),ctx("text"));
    assert.equal(blockedResolve.status,409);
    await progress('text','review',1,2);
    const returned = await dispatchAutomation.decide(a.jobId,a.version,'revise','再改边缘',undefined,'staff');
    await progress('text','assigned',1,2);
    const artist = {id:'artist',username:'手工画师',isDesigner:true,isAdmin:false};
    const started = await startManualAfterSaleWork('text',artist,{ticketNo:2,version:returned.version});
    assert.deepEqual(await startManualAfterSaleWork('text',artist,{ticketNo:2,version:returned.version}),started);
    const acknowledgement = (await historyFor('text')).at(-1);
    assert.deepEqual([acknowledgement?.kind,acknowledgement?.ticketNo,acknowledgement?.at,acknowledgement?.by?.name],
      ['started',2,started.startedAt,'手工画师']);
    await pool.query("UPDATE dispatch_automation_jobs SET updated_at = UTC_TIMESTAMP(3) - INTERVAL 30 MINUTE WHERE order_id='text'");
    await progress('text','working',1,2);
    const second = await submitManualAfterSaleDraft('text',artist,started.version,{clientId:randomUUID(),fingerprint:randomUUID()},async id=>({
      effectKey:`dispatch-review/${id}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${id}/psd-${randomUUID()}.psd`,
    }));
    await progress('text','review',2,2);
    await revision.POST(request("text","buyer","POST",{newTicket:true,clientId:randomUUID(),description:"第三次申请"}),ctx("text"));
    await progress('text','review',2,2);
    await approve('text',second.jobId,second.version,2);
    assert.equal((await list('text')).deliveryVersions[1].submittedBy?.name,'手工画师');
    await progress('text',null);
    const delivered = await list('text','buyer');
    assert.equal(delivered.hasOpenTickets,true);
    assert.deepEqual(delivered.deliveryVersions.map((row:{ticketNo?:number})=>row.ticketNo),[undefined,2]);
    assert.equal((await read("text")).hollow,true);
    const third = new FormData();
    third.set('buyerMessageId',(await thread('text','staff')).messages.find((m:{ticketNo?:number})=>m.ticketNo===3).id);
    for (const [k,v] of Object.entries({deliveryVersion:"1",ticketNo:"3",clientId:randomUUID(),note:"不要镂空"})) third.set(k,v);
    assert.equal((await work.POST(request("text","staff","POST",third),ctx("text"))).status,200);
    assert.equal((await read("text")).hollow,false);
    await progress('text','assigned',0,3);
    const rounds = await historyFor('text');
    assert.deepEqual(rounds.map(e=>[e.ticketNo,e.kind]),[[1,'assigned'],[2,'assigned'],[2,'submitted'],[2,'returned'],[2,'started'],[2,'submitted'],[3,'assigned']]);
    assert.ok(rounds.every(e=>e.at && e.at.endsWith('Z')));
    assert.deepEqual(rounds.filter(e=>e.ticketNo===2).map(e=>e.version),[next.jobVersion,a.version,a.version,started.version,second.version]);
    assert.equal(rounds[2].handEdited,true);
    assert.deepEqual(rounds[4],acknowledgement);
    assert.equal(rounds[5].number,2);
    assert.equal(rounds[5].by?.name,'手工画师');
    assert.equal(rounds[2].by?.name,'审核员');
    assert.doesNotMatch(JSON.stringify(rounds),/dispatch-review|再改边缘|恢复镂空|submittedById|actorId|checks/);
    const pending = (await thread('text','staff')).workingTask;
    await startManualAfterSaleWork('text',artist,{ticketNo:3,version:pending.jobVersion});
    await progress('text','working',0,3);
    const seen = await thread('text','staff');
    const current = seen.workingTask;
    const closeWorking = (buyerMessageId:string) => revision.POST(request('text','staff','POST',{
      description:'仍使用上次交付版本',resolvesTicket:3,clientId:randomUUID(),jobVersion:current.jobVersion,buyerMessageId}),ctx('text'));
    const supplement = async (quotedTicket:number, description:string) => {
      const response = await revision.POST(request('text','buyer','POST',{quotedTicket,description,clientId:randomUUID()}),ctx('text'));
      assert.equal(response.status,200);
      return (await response.json()).data.messages.at(-1).id;
    };
    const first = await supplement(3,'右上角也要补好');
    const latestSupplement = await supplement(3,'左下角不要改');
    for (const id of [seen.messages.at(-1).id,first]) {
      const stale = await closeWorking(id);
      assert.equal(stale.status,409);
      assert.match((await stale.json()).message,/买家.*留言/);
    }
    assert.deepEqual((await thread('text','staff')).workingTask,current);
    await progress('text','working',0,3);
    await supplement(2,'上一张工单已核对');
    const closeThird = await closeWorking(latestSupplement);
    assert.equal(closeThird.status,200);
    assert.equal((await closeThird.json()).data.ticketProgress,null);
    assert.equal((await read("text")).hollow,true, 'closing must preserve the most recent approved override');
    await seed('edited');
    assert.equal((await send('edited')).status,200);
    const editing=(await thread('edited','staff')).workingTask;
    const reviewView = async () => {
      const req = request('edited','buyer');
      req.nextUrl.searchParams.set('review','1');
      return revision.GET(req,ctx('edited'));
    };
    assert.equal((await reviewView()).status,403);
    await seed('self-close');
    await seed('self-repair');
    const asDesk = (req:NextRequest) => {req.headers.set('x-dispatch-view','hall'); return req;};
    const own = (id:string) => revision.GET(asDesk(request(id,'buyer')),ctx(id)).then(r=>r.json()).then(r=>r.data);
    assert.equal((await own('self-close')).canHandle,false);
    assert.equal((await work.GET(asDesk(request('self-repair','buyer')),ctx('self-repair'))).status,403);
    await pool.query("UPDATE users SET is_admin=1 WHERE id='buyer'");
    assert.equal((await thread('self-close','buyer')).canHandle,false);
    assert.equal((await own('self-close')).canHandle,true);
    assert.equal((await own('self-close')).canApply,false);
    assert.equal((await work.GET(request('self-repair','buyer'),ctx('self-repair'))).status,403);
    const closeSelf = asDesk(request('self-close','buyer','POST',{description:'已核对',clientId:randomUUID(),quotedTicket:1,resolvesTicket:1,buyerMessageId:'m-self-close'}));
    assert.equal((await revision.POST(closeSelf,ctx('self-close'))).status,200);
    assert.equal((await thread('self-close','buyer')).messages[0].ticketState,'resolved');
    const selfForm=new FormData();
    for (const [field,value] of Object.entries({deliveryVersion:'0',ticketNo:'1',note:'保留分层',buyerMessageId:'m-self-repair',clientId:randomUUID()})) selfForm.set(field,value);
    assert.equal((await work.POST(asDesk(request('self-repair','buyer','POST',selfForm)),ctx('self-repair'))).status,200);
    assert.equal((await own('self-repair')).workingTask.ticketNo,1);
    assert.equal((await thread('self-repair','buyer')).messages[0].ticketState,'working');
    assert.ok(!('workingTask' in await thread('edited','buyer')));
    assert.equal(await historyFor('edited','buyer'),undefined);
    assert.deepEqual((await (await reviewView()).json()).data.workingTask,editing);
    await pool.query("UPDATE users SET is_admin=0 WHERE id='buyer'");
    const uploadText = '为售后工单 #1 上传手改稿并提交审核';
    const brief = await dispatchAutomation.decide(editing.jobId,editing.jobVersion,'supplement',uploadText,undefined,'staff');
    const edited=await submitManualAfterSaleDraft('edited',staff,brief.version,{clientId:randomUUID(),fingerprint:randomUUID()},async id=>({
      effectKey:`dispatch-review/${id}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${id}/psd-${randomUUID()}.psd`,
    }),{ticketNo:1,buyerMessageId:'m-edited'});
    const [supplements] = await pool.query<mysql.RowDataPacket[]>(`SELECT review_version FROM dispatch_automation_review_messages
      WHERE job_id=? AND message_kind='supplement' ORDER BY review_version`,[edited.jobId]);
    assert.deepEqual(supplements.map(row=>row.review_version),[editing.jobVersion], 'uploading a draft is not a second instruction');

    // Replay the old upload audit marker next to a real, identically worded reviewer message.
    await pool.query(`INSERT INTO dispatch_automation_review_messages(job_id,review_version,reviewer_id,message_kind,note,attachments,created_at)
      SELECT job_id,review_version-1,submitted_by_id,'supplement',?,'[]',created_at + INTERVAL 1000 MICROSECOND
      FROM dispatch_automation_drafts WHERE job_id=? AND review_version=?`,[uploadText,edited.jobId,edited.version]);
    await pool.query("INSERT INTO users(id,username,password,is_admin) VALUES ('admin','管理员','x',1)");
    const reviews = await import('@/app/api/admin/dispatch-reviews/route');
    for (const user of ['admin','staff']) {
      const req = request('edited',user);
      req.nextUrl.searchParams.set('job',edited.jobId);
      const response = await reviews.GET(req);
      assert.equal(response.status,200);
      const [item] = (await response.json()).items;
      assert.deepEqual(item.reviewHistory.map((m:{version:number;note:string})=>[m.version,m.note]),[[editing.jobVersion,uploadText]]);
      assert.equal(item.drafts[0].source,'replacement');
      assert.equal(item.drafts[0].submittedBy?.name,'审核员');
      const events = await historyFor('edited',user);
      assert.deepEqual(events.map(e=>e.kind),['assigned','submitted']);
      assert.equal(events[1].handEdited,true);
      assert.equal(events[1].by?.name,'审核员');
    }
    await approve('edited',edited.jobId,edited.version);
    assert.equal((await list('edited')).deliveryVersions[1].handEdited,true);
    assert.equal((await thread('edited','staff')).timeline.at(-1).handEdited,true);
    assert.ok(!('handEdited' in (await thread('edited','buyer')).timeline.at(-1)));

    await seed('direct');
    await requestAfterSaleWork('direct',staff,0,'',{clientId:randomUUID(),fingerprint:randomUUID()},async()=>[],
      {ticketNo:1,buyerMessageId:'m-direct'},async id=>({
        effectKey:`dispatch-review/${id}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${id}/psd-${randomUUID()}.psd`,
      }));
    assert.deepEqual((await historyFor('direct')).map(e=>[e.kind,e.handEdited,e.number]),
      [['submitted',true,1]],'staff uploading their own draft did not assign an artist');

    await t.test('a service hold covers every ticket, without losing a manual assignment or approving a held revision',async()=>{
      const order='hold-tickets';
      await seed(order);
      const [manualStart,assignment]=await Promise.all([
        import('@/app/api/dispatch/orders/[id]/after-sale-work/start/route'),import('@/app/api/admin/dispatch-orders/route'),
      ]);
      const post=(user:string,description:string,fields:object={})=>revision.POST(request(order,user,'POST',{
        clientId:randomUUID(),description,...fields,
      }),ctx(order));
      const buyerNote=async(description:string,quotedTicket?:number)=>{
        const response=await post('buyer',description,quotedTicket ? {quotedTicket} : {newTicket:true});
        assert.equal(response.status,200);
        return (await response.json()).data.messages.at(-1).id as string;
      };
      const resume=(resumeIntervention:string,buyerMessageId=resumeIntervention)=>
        post('staff','已沟通，继续核对原工单。',{resumeIntervention,buyerMessageId});
      // The hold is raised on #2. Mutations of #1 use the correct ticket-specific message and version.
      const firstHold=await buyerNote('转人工');
      assert.equal((await send(order,'automation')).status,409);
      assert.equal((await send(order)).status,409);
      assert.equal((await thread(order,'staff')).workingTask,null);
      assert.equal((await resume(firstHold)).status,200);
      assert.equal((await send(order)).status,200);
      const originalTask=(await thread(order,'staff')).workingTask;
      assert.equal(originalTask.ticketNo,1);
      const version=originalTask.jobVersion;
      const start=()=>manualStart.POST(request(order,'artist','POST',{ticketNo:1,version}),ctx(order));
      const paused=await buyerNote('申请退款，停止制作',2);
      assert.equal((await start()).status,409);
      const currentBrief={ticketNo:1,jobVersion:version,buyerMessageId:'m-'+order};
      assert.equal((await work.PATCH(request(order,'staff','PATCH',{...currentBrief,deliveryVersion:0}),ctx(order))).status,409);
      assert.equal((await assignment.PATCH(request(order,'staff','PATCH',{
        orderId:order,expectedDesignerId:'artist',expectedVersion:version,expectedStatus:'delivered',designerId:'robot',
      }))).status,409);
      assert.equal((await post('staff','不再修稿',{resolvesTicket:1,jobVersion:version,buyerMessageId:currentBrief.buyerMessageId})).status,409);
      assert.equal((await post('staff','请稍等，我先核实。')).status,200);
      const latest=await buyerNote('工单一的底色也请核实',1);
      const held=await thread(order,'staff');
      assert.equal(held.intervention.messageId,paused);
      assert.equal(held.intervention.buyerMessageId,latest);
      assert.equal(held.intervention.willQueue,false);
      assert.equal((await resume(paused)).status,409);
      assert.equal((await start()).status,409);
      assert.equal(await dispatchAutomation.claim(1,true),null);
      assert.equal((await resume(paused,latest)).status,200);
      assert.deepEqual((await thread(order,'staff')).workingTask,originalTask);
      await progress(order,'assigned');
      const accepted=await start();
      assert.equal(accepted.status,200);
      const proof=await submitManualAfterSaleDraft(order,artist,(await accepted.json()).version,
        {clientId:randomUUID(),fingerprint:randomUUID()},async id=>({
          effectKey:`dispatch-review/${id}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${id}/psd-${randomUUID()}.psd`,
        }));
      const heldReview=await buyerNote('转人工',2);
      const approveHeld=request(order,'staff','POST',{
        action:'approve',jobId:proof.jobId,version:proof.version,buyerMessageId:latest,
      });
      approveHeld.headers.set('content-type','application/json');
      const attempt=await reviews.POST(approveHeld);
      assert.equal(attempt.status,409);
      assert.match((await attempt.json()).message,/暂停/);
      assert.equal((await resume(heldReview)).status,200);
      const restored=await thread(order,'staff');
      assert.ok(!restored.intervention);
      assert.equal(restored.workingTask.jobVersion,proof.version);
      assert.deepEqual(restored.messages.filter((m:{ticketNo?:number})=>m.ticketNo)
        .map((m:{ticketNo:number;ticketState:string})=>[m.ticketNo,m.ticketState]),[[1,'working'],[2,'open']]);
      assert.deepEqual((await historyFor(order)).map(event=>event.kind),['assigned','started','submitted']);
      assert.equal((await list(order,'buyer')).deliveryVersions.length,1);
      await progress(order,'review',1);
    });

    await seed('guard');
    const respond = async (description:string, ticketNo?:number) => {
      const response = await revision.POST(request('guard','buyer','POST',{
        ...(ticketNo ? {quotedTicket:ticketNo} : {newTicket:true}),description,clientId:randomUUID(),
      }),ctx('guard'));
      assert.equal(response.status,200);
      return (await response.json()).data.messages.at(-1).id;
    };
    const changed = async (response:Response) => {
      assert.equal(response.status,409);
      assert.equal((await response.json()).code,'BUYER_MESSAGE_CHANGED');
    };
    const original = (await thread('guard','staff')).messages[0].id;
    const newer = await respond('保留星星',1);
    const latestNote = await respond('实底不要镂空',1);
    const unrelated = await respond('另一张工单');
    const workForm = new FormData();
    for (const [k,v] of Object.entries({deliveryVersion:'0',ticketNo:'1',clientId:randomUUID(),note:'改底色'})) workForm.set(k,v);
    const assign = () => work.POST(request('guard','staff','POST',workForm),ctx('guard'));
    await changed(await assign());
    for (const id of [original,newer,unrelated]) {
      workForm.set('buyerMessageId',id);
      await changed(await assign());
    }
    assert.equal((await read('guard')).jobId,null);
    const staffUpload = await import('@/app/api/dispatch/orders/[id]/after-sale-work/staff-draft/route');
    const manualUpload = await import('@/app/api/dispatch/orders/[id]/after-sale-work/manual-draft/route');
    const files = new FormData();
    for (const [k,v] of Object.entries({deliveryVersion:'0',ticketNo:'1',clientId:randomUUID(),buyerMessageId:newer})) files.set(k,v);
    files.set('effect',new File(['invalid'],'effect.png'));
    files.set('psd',new File(['invalid'],'plate.psd'));
    await changed(await staffUpload.POST(request('guard','staff','POST',files),ctx('guard')));
    workForm.set('buyerMessageId',latestNote);
    const assigned = await assign();
    assert.equal(assigned.status,200);
    const guardTask = (await thread('guard','staff')).workingTask;
    const latestWorking = await respond('左下角保持不变',1);
    const replay = await assign();
    assert.equal(replay.status,200);
    assert.deepEqual(await replay.json(),await assigned.json());
    files.set('version',String(guardTask.jobVersion));
    files.set('buyerMessageId',latestNote);
    await changed(await manualUpload.POST(request('guard','staff','POST',files),ctx('guard')));
    const transfer = (buyerMessageId:string,additionalNote?:string) => work.PATCH(request('guard','staff','PATCH',{
      deliveryVersion:0,jobVersion:guardTask.jobVersion,ticketNo:1,buyerMessageId,additionalNote,
    }),ctx('guard'));
    const extra = '整单不要镂空，保留左下角原画。';
    await changed(await transfer(latestNote,extra));
    assert.deepEqual((await thread('guard','staff')).workingTask,guardTask);
    await respond('另一工单也有新留言',2);
    const reference = {key:`dispatch-review/${guardTask.jobId}/annotation-${randomUUID()}.png`,name:'定位图.png',size:42};
    await pool.query(`UPDATE dispatch_automation_jobs SET revision_attachments=?,checks_json=JSON_OBJECT('revisionHollow',TRUE)
      WHERE id=?`,[JSON.stringify([reference]),guardTask.jobId]);
    await t.test('the assigned reviewer can see the actual brief, without buyer chat or file keys',async()=>{
      assert.deepEqual((await read('guard')).automationHandoff,{
        queued:true,ticketNo:1,jobVersion:guardTask.jobVersion,note:'改底色',attachmentCount:1,plate:false,
      });
      assert.equal((await read('guard','artist')).automationHandoff,null);
      assert.equal((await work.GET(request('guard','buyer'),ctx('guard'))).status,403);
    });
    await t.test('the new artist receives only the confirmed addition and existing reference, not the private chat',async()=>{
      assert.equal((await transfer(latestWorking,`  ${extra}  `)).status,200);
      assert.equal((await transfer(latestWorking,extra)).status,409);
      const claimed=await dispatchAutomation.claimOrder('DPguard',undefined,guardTask.jobId);
      assert.ok(claimed);
      assert.equal(claimed.revisionNote,`改底色\n${extra}`);
      assert.deepEqual(claimed.revisionAttachments,[reference]);
      assert.equal(claimed.order.hollow,false);
      assert.equal(claimed.flatStage,'preview');
      assert.ok(!JSON.stringify(await thread('guard','buyer')).includes('保留左下角原画'));
    });
    await t.test('a handoff cannot silently discard the old brief or change an approved plate',async()=>{
      const order='guard-plate';
      await seed(order);
      assert.equal((await send(order)).status,200);
      const patch=(additionalNote:string)=>work.PATCH(request(order,'staff','PATCH',{
        deliveryVersion:0,jobVersion:1,ticketNo:1,buyerMessageId:'m-'+order,additionalNote,
      }),ctx(order));
      for (const note of ['退款','暂停制作','什么时候能交稿？','整单恢复镂空\n整单改成实底','字'.repeat(2001)])
        assert.equal((await patch(note)).status,400);
      await pool.query('UPDATE dispatch_automation_jobs SET revision_note=? WHERE order_id=?',['字'.repeat(16000),order]);
      assert.equal((await patch('补字')).status,400);
      await pool.query(`UPDATE dispatch_automation_jobs SET revision_note='保留原分层',checks_json=JSON_OBJECT('flatStage','approved') WHERE order_id=?`,[order]);
      assert.equal((await read(order)).automationHandoff.plate,true);
      assert.equal((await patch('换底色')).status,409);
      assert.equal((await read(order,'artist')).manualTask.note,'保留原分层');
      assert.equal((await patch('   ')).status,200);
    });
  } finally {
    await (await getMysqlPool()).end(); await root.query("DROP DATABASE IF EXISTS "+dbName); await root.end();
  }
});
