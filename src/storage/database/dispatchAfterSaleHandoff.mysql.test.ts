import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";


const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("staff can route a new ticket or its existing queued manual job to automation on the delivered files", {skip:!socketPath}, async()=>{
  const dbName = "dispatch_handoff_" + randomUUID().replaceAll("-","");
  Object.assign(process.env,{ALIYUN_OSS_REGION:"oss-cn-hangzhou",ALIYUN_OSS_BUCKET:"fixture",ALIYUN_OSS_ACCESS_KEY_ID:"fixture",ALIYUN_OSS_ACCESS_KEY_SECRET:"fixture"});
  // Database modules can initialize storage as a transitive import.
  const [{changeDispatchReviewer},{dispatchAutomation},{getMysqlPool},{initializeDatabase}] = await Promise.all([
    import('./dispatchReviewer'),import('./dispatchAutomation'),import('./client'),import('./init-db')]);
  const [work,worker,revision,{submitManualAfterSaleDraft}]=await Promise.all([
    import("@/app/api/dispatch/orders/[id]/after-sale-work/route"),import("@/app/api/dispatch/automation/worker/route"),
    import("@/app/api/dispatch/orders/[id]/revision/route"),import("./dispatchAfterSaleWork")]);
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
    await pool.query("INSERT INTO users(id,username,password,is_reviewer,is_designer,is_active) VALUES ('staff','审核员','x',1,0,1),('buyer','买家','x',0,1,1),('artist','手工画师','x',0,1,1),('robot','自动画师','x',0,1,1),('disabled','停用','x',0,1,0)");
    const effectKey = "dispatch-comparisons/artist/manual.png";
    const psdKey = "dispatch-source/artist/manual.psd";
    const effect = "https://fixture.oss-cn-hangzhou.aliyuncs.com/"+effectKey;
    const seed = async (order:string) => {
      await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,designer_user_id,designer_name,status,comparison_image_url,source_file_key) VALUES (?,?, 'buyer','测试','/photo','菲林壳',24,'artist','手工画师','delivered',?,?)",[order,"DP"+order,effect,psdKey]);
      await changeDispatchReviewer(order,"staff",{action:"claim"});
      await pool.query("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,ticket_no,ticket_state,attachments,created_at) VALUES (?,?,'buyer','buyer','请调整底色',1,'open','[]',UTC_TIMESTAMP())",[randomUUID(),order]);
    }
    await seed("queued"); await seed("new");
    await pool.query("INSERT INTO dispatch_delivery_versions(order_id,version,designer_id,designer_name,comparison_image_url,source_file_key,buyer_messages) VALUES ('queued',0,'artist','手工画师',?,?,0)",[effect,psdKey]);
    const read = async(order:string, user="staff") => (await (await work.GET(request(order,user),ctx(order))).json()).data;
    const send = (order:string,target?:string) => {
      const form = new FormData();
      form.set("deliveryVersion","0"); form.set("ticketNo","1"); form.set("note","保留原分层");
      form.set("clientId",randomUUID()); form.set("jobVersion","");
      if (target) form.set("target",target);
      return work.POST(request(order,"staff","POST",form),ctx(order));
    };
    assert.deepEqual((await read("new")).automationHandoff,{jobVersion:null,ticketNo:null,queued:false});
    assert.equal((await send("queued")).status,200);
    await pool.query("UPDATE dispatch_automation_jobs SET version=2 WHERE order_id='queued'");
    assert.deepEqual((await read("queued")).automationHandoff,{jobVersion:2,ticketNo:1,queued:true});
    assert.equal((await read("queued","artist")).automationHandoff,null);
    const move = (user:string, jobVersion=2, ticketNo=1) => work.PATCH(request("queued",user,"PATCH",{jobVersion,ticketNo,deliveryVersion:0}),ctx("queued"));
    assert.equal((await move("buyer")).status,403);
    assert.equal((await move("artist")).status,403);
    assert.equal((await move("staff",1)).status,409);
    assert.equal((await move("staff",2,2)).status,409);
    const moves = await Promise.all([move("staff"),move("staff")]);
    assert.deepEqual(moves.map(r=>r.status).sort(),[200,409]);
    assert.equal((await read("queued","artist")).manualTask,null);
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
      assert.equal(await dispatchAutomation.claim(1),null);
      const assets={effectKey:"dispatch-review/"+job.jobId+"/effect-"+randomUUID()+".png",psdKey:"dispatch-review/"+job.jobId+"/psd-"+randomUUID()+".psd",
        comparisonKey:"dispatch-review/"+job.jobId+"/comparison-"+randomUUID()+".png"};
      const flat=await dispatchAutomation.submitFlat(job.jobId,job.lease,job.version,assets.effectKey,assets.comparisonKey);
      await dispatchAutomation.decide(job.jobId,flat.version,"plate",undefined,undefined,"staff");
      const resume=(await dispatchAutomation.claim(1,true))!;
      await dispatchAutomation.submit(job.jobId,resume.lease,assets,resume.version);
      await dispatchAutomation.decide(job.jobId,resume.version+1,"approve",undefined,undefined,"staff");
      const [history]=await pool.query<mysql.RowDataPacket[]>("SELECT version,source_file_key,designer_id FROM dispatch_delivery_versions WHERE order_id=? ORDER BY version",[job.order.id]);
      assert.deepEqual(history.map(x=>x.source_file_key),[psdKey,assets.psdKey]);
      assert.equal(history[0].designer_id,"artist");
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
    await seed("no-effect");
    await pool.query("INSERT INTO dispatch_delivery_versions(order_id,version,designer_id,designer_name,source_file_key,buyer_messages) VALUES ('no-effect',0,'artist','手工画师',?,0)",[psdKey]);
    assert.equal((await send("no-effect")).status,200);
    const noEffect=await work.PATCH(request("no-effect","staff","PATCH",{jobVersion:1,ticketNo:1,deliveryVersion:0}),ctx("no-effect"));
    assert.equal(noEffect.status,409); assert.match((await noEffect.json()).message,/缺少.*效果图/);
    const stillManual = await read("no-effect","artist");
    assert.equal(stillManual.route,"manual"); assert.equal(stillManual.manualTask.canSubmit,true);
    assert.equal(stillManual.manualTask.version,1);
    await seed("text");
    assert.equal((await send("text")).status,200);
    const staff={id:"staff",username:"审核员",isReviewer:true,isAdmin:false,isDesigner:false};
    const thread=async(order:string,id:string)=> (await (await revision.GET(request(order,id),ctx(order))).json()).data;
    const task=(await thread("text","staff")).workingTask;
    assert.deepEqual(task,{jobId:(await read("text")).jobId,jobVersion:1,ticketNo:1,status:"queued",mode:"manual"});
    assert.ok(!(await thread("text","buyer")).workingTask);
    const resolve = (jobVersion:number,clientId=randomUUID()) => revision.POST(request("text","staff","POST",{
      description:"已与买家核对，无需修改",resolvesTicket:1,clientId,jobVersion}),ctx("text"));
    assert.equal((await resolve(0)).status,409);
    const closeId=randomUUID();
    assert.equal((await resolve(1,closeId)).status,200);
    assert.equal((await resolve(1,closeId)).status,200);
    assert.equal((await thread("text","staff")).workingTask,null);
    const [closed]=await pool.query<mysql.RowDataPacket[]>("SELECT status,version FROM dispatch_automation_jobs WHERE order_id='text'");
    assert.deepEqual([closed[0].status,closed[0].version],["closed",2]);
    await revision.POST(request("text","buyer","POST",{newTicket:true,clientId:randomUUID(),description:"第二次申请"}),ctx("text"));
    const form = new FormData();
    for (const [k,v] of Object.entries({deliveryVersion:"0",ticketNo:"2",clientId:randomUUID(),note:"本次需新稿"})) form.set(k,v);
    assert.equal((await work.POST(request("text","staff","POST",form),ctx("text"))).status,200);
    const next=(await thread("text","staff")).workingTask;
    assert.equal(next.ticketNo,2);
    const req={clientId:randomUUID(),fingerprint:randomUUID()};
    let uploads=0;
    const draft=(ticketNo:number, version=next.jobVersion)=>submitManualAfterSaleDraft("text",staff,version,req,async(jobId:string)=>{
      uploads++;
      return {effectKey:`dispatch-review/${jobId}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${jobId}/psd-${randomUUID()}.psd`};
    },ticketNo);
    await assert.rejects(draft(1),/工单/);
    await assert.rejects(draft(2,next.jobVersion-1),/更新/);
    const [a,b]=await Promise.all([draft(2),draft(2)]);
    assert.deepEqual(a,b); assert.equal(a.jobId,next.jobId); assert.equal(uploads,1);
    const [replaced]=await pool.query<mysql.RowDataPacket[]>("SELECT source FROM dispatch_automation_drafts WHERE job_id=? AND review_version=?",[a.jobId,a.version]);
    assert.equal(replaced[0].source,"replacement");
    const blockedResolve = await revision.POST(request("text","staff","POST",{description:"草稿在审核",resolvesTicket:2,clientId:randomUUID(),jobVersion:a.version}),ctx("text"));
    assert.equal(blockedResolve.status,409);
  } finally {
    await (await getMysqlPool()).end(); await root.query("DROP DATABASE IF EXISTS "+dbName); await root.end();
  }
});
