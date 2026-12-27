import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { GET, PATCH } from "@/app/api/admin/dispatch-orders/route";
import { POST as changeRole } from "@/app/api/admin/account-role/route";
import { POST as setReviewer } from "@/app/api/admin/set-reviewer/route";
import { POST as setDesigner } from "@/app/api/admin/set-designer/route";
import * as reviewerRoute from "@/app/api/dispatch/orders/[id]/reviewer/route";
import { GET as acceptedOrders } from "@/app/api/dispatch/orders/route";
import { GET as manualWork } from "@/app/api/dispatch/orders/[id]/after-sale-work/route";
import * as autoClaim from "@/app/api/admin/dispatch-orders/auto-claim/route";
import { getMysqlPool } from "./client";
import { initializeDatabase } from "./init-db";
import { assignmentStates } from "./dispatchAssignment";
import { dispatchAutomation } from "./dispatchAutomation";
import { databaseRevisionConversation } from './dispatchRevisionManager';
import { handoffQueuedAfterSaleWork,readAfterSaleWork,requestAfterSaleWork,submitManualAfterSaleDraft } from "./dispatchAfterSaleWork";

const socketPath=process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("admin assignment transfers ownership, suspends an old lease, and requires review for a manual first draft", {skip:!socketPath}, async t=>{
  const dbName="assign_test_"+randomUUID().replaceAll("-","");
  const root=await mysql.createConnection({socketPath,user:"root"});
  const oldUrl=process.env.MYSQL_URL, oldArtist=process.env.DISPATCH_AUTOMATION_DESIGNER_ID;
  function req(user:string, body?:object, url="http://localhost/api/admin/dispatch-orders?view=artists", method="PATCH") {
    const request=new NextRequest(url,body?{method,body:JSON.stringify(body)}:{});
    request.cookies.set("user",createAuthCookieValue({id:user}));
    return request;
  }
  try {
    await root.query("CREATE DATABASE "+dbName+" CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    process.env.MYSQL_URL="mysql://root@localhost/"+dbName+"?socketPath="+encodeURIComponent(socketPath!);
    process.env.DISPATCH_AUTOMATION_DESIGNER_ID="worker";
    await initializeDatabase();
    const pool=await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_admin,is_designer,is_active) VALUES ('admin','管理','t',1,0,1),('buyer','买家','t',0,0,1),('worker','自动','t',0,1,1),('artist','手工','t',0,1,1),('disabled','停用','t',0,1,0)");
    await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours) VALUES ('o','DPo','buyer','样品','/cover','菲林壳',24)");
    await pool.query("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 3 MINUTE WHERE id='o'");
    const pending={orderId:"o",expectedDesignerId:null,expectedVersion:null,expectedStatus:"pending_assignment",designerId:"worker"};
    assert.equal((await autoClaim.PATCH(req("buyer",{enabled:false}))).status,403);
    assert.equal((await autoClaim.PATCH(req("admin",{enabled:false}))).status,200);
    assert.equal((await (await autoClaim.GET(req("admin"))).json()).enabled,false);
    assert.equal(await dispatchAutomation.claim(),null);
    assert.equal((await autoClaim.PATCH(req("admin",{enabled:true}))).status,200);
    const missingPreviewArtist = "local-user-" + randomUUID();
    assert.equal((await PATCH(req("admin",{...pending,designerId:missingPreviewArtist}))).status,400);
    const missing = await (await PATCH(req("admin",{...pending,designerId:missingPreviewArtist}))).json();
    assert.match(missing.message,/有效的画师/);
    assert.equal((await PATCH(req("buyer",pending))).status,403);
    await t.test("active admin can assign only themselves as a non-designer and produce a manual draft", async () => {
      await pool.query("INSERT INTO users(id,username,password,is_admin,is_designer,is_active) VALUES ('other-admin','其他管理员','t',1,0,1),('inactive-admin','停用管理员','t',1,0,0)");
      const candidates = (await (await GET(req("admin"))).json()).artists;
      assert.deepEqual(candidates.map((artist:{id:string}) => artist.id).sort(), ["admin","artist","worker"]);
      assert.equal(candidates[0].id, "admin");
      assert.equal(candidates[0].isSelf, true);
      assert.equal(candidates[0].isAutomation,false);
      assert.deepEqual(candidates.filter((p:{isAutomation:boolean})=>p.isAutomation).map((p:{id:string})=>p.id),['worker']);
      assert.equal((await GET(req("inactive-admin"))).status, 403);
      await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours)
        VALUES ('self','DPself','buyer','手工作品','/cover','菲林壳',24),('own','DPown','admin','本人订单','/cover','菲林壳',24)`);
      const assignment = {...pending, orderId:"self", designerId:"admin"};
      assert.equal((await PATCH(req("admin", {...assignment, designerId:"other-admin"}))).status, 400);
      assert.equal((await PATCH(req("admin", {...assignment, orderId:"own"}))).status, 400);
      assert.equal((await PATCH(req("inactive-admin", {...assignment, designerId:"inactive-admin"}))).status, 403);
      assert.equal((await PATCH(req("admin", assignment))).status, 200);
      assert.equal((await PATCH(req("admin", assignment))).status, 409);
      const accepted = await acceptedOrders(req("admin", undefined, "http://localhost/api/dispatch/orders?view=accepted"));
      const rows = (await accepted.json()).data;
      assert.deepEqual(rows.map((row:{id:string;manualRevision:string}) => [row.id,row.manualRevision]), [["self","queued"]]);
      const ctx = {params:Promise.resolve({id:"self"})};
      const task = (await (await manualWork(req("admin"),ctx)).json()).data.manualTask;
      assert.equal(task.canSubmit, true);
      assert.equal((await (await manualWork(req("other-admin"),ctx)).json()).data.manualTask, null);
      const actor = {id:"admin",username:"管理",isAdmin:true,isDesigner:false};
      const submit = (id:string) => submitManualAfterSaleDraft("self",{...actor,id},task.version,
        {clientId:randomUUID(),fingerprint:randomUUID()}, async jobId => ({
          psdKey:`dispatch-review/${jobId}/psd-${randomUUID()}.psd`, effectKey:`dispatch-review/${jobId}/effect-${randomUUID()}.jpg`,
        }));
      await assert.rejects(submit("other-admin"), /仅当前接单画师/);
      assert.equal((await submit("admin")).status, "review");
      const [state] = await pool.query<mysql.RowDataPacket[]>(`SELECT u.is_designer,o.designer_user_id,o.status,o.source_file_key,j.production_mode
        FROM users u JOIN dispatch_orders o ON o.designer_user_id=u.id JOIN dispatch_automation_jobs j ON j.order_id=o.id WHERE o.id='self'`);
      assert.deepEqual({...state[0]}, {is_designer:0,designer_user_id:"admin",status:"in_progress",source_file_key:null,production_mode:"manual"});
    });
    await t.test("only administrators may assign, even on orders with a previous reviewer",async()=>{
      const {changeDispatchReviewer} = await import("./dispatchReviewer");
      await pool.query("INSERT INTO users(id,username,password,is_reviewer) VALUES ('r1','一审','t',1),('r2','二审','t',1)");
      await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours) VALUES ('review-own','DP-review-own','buyer','审核单','/cover','菲林壳',24)");
      const order={...pending,orderId:"review-own",designerId:"artist"};
      for (const actor of ["artist","r1","r2"]) assert.equal((await PATCH(req(actor,order))).status,403);
      await assert.rejects(changeDispatchReviewer(order.orderId,"r1",{action:"claim"}), {status:403});
      await pool.query("UPDATE dispatch_orders SET reviewer_id='r1' WHERE id=?",[order.orderId]);
      assert.equal((await PATCH(req("r2",order))).status,403);
      assert.equal((await PATCH(req("r1",order))).status,403);
      assert.equal((await PATCH(req("admin",order))).status,200);
      const hall = async (id:string) => (await (await acceptedOrders(req(id,undefined,"http://localhost/api/dispatch/orders?view=hall"))).json()).data.find((row:{id:string})=>row.id===order.orderId);
      for (const id of ["r1","r2"]) {
        assert.equal((await acceptedOrders(req(id,undefined,"http://localhost/api/dispatch/orders?view=hall"))).status,403);
      }
      assert.equal((await hall("admin")).canAssign,true);
      assert.equal((await hall("admin")).reviewOwnership.reviewer.name,"一审");
    });
    await t.test('suspended reviewer endpoints reject mutations without losing the previous assignment or role', async () => {
      const post = (actor:string, body:object, route:string) => req(actor,body,'http://localhost/api/'+route,'POST');
      assert.equal((await changeRole(post('admin',{targetUserId:'buyer',role:'reviewer'},'admin/account-role'))).status,403);
      assert.equal((await setReviewer(post('admin',{targetUserId:'buyer',isReviewer:true},'admin/set-reviewer'))).status,403);
      assert.equal((await setReviewer(post('admin',{targetUserId:'r1',isReviewer:false},'admin/set-reviewer'))).status,403);
      assert.equal((await setDesigner(post('admin',{targetUserId:'r1',isDesigner:false},'admin/set-designer'))).status,200);
      const [roles] = await pool.query<mysql.RowDataPacket[]>("SELECT id,is_reviewer FROM users WHERE id IN ('buyer','r1') ORDER BY id");
      assert.deepEqual(roles.map(row=>[row.id,row.is_reviewer]),[['buyer',0],['r1',1]]);
      assert.equal((await GET(req('admin',undefined,'http://localhost/api/admin/dispatch-orders?view=reviewers'))).status,403);
      await pool.query(`INSERT INTO dispatch_reviewer_history(order_id,reviewer_id,actor_id,action,created_at)
        VALUES ('review-own','r1','admin','assign',UTC_TIMESTAMP())`);
      const route = 'dispatch/orders/review-own/reviewer';
      const context = {params:Promise.resolve({id:'review-own'})};
      for (const actor of ['r1','admin']) {
        for (const change of [{action:'claim'}, {action:'release'}, {action:'assign',expectedReviewerId:'r1',reviewerId:'r2'}]) {
          assert.equal((await reviewerRoute.POST(post(actor,change,route),context)).status,403);
        }
      }
      const history = (actor:string) => reviewerRoute.GET(req(actor,undefined,'http://localhost/api/'+route),context);
      assert.equal((await history('r1')).status,403);
      const {history:entries} = await (await history('admin')).json();
      assert.equal(entries.length,1);
      assert.equal(entries[0].next.name,'一审');
    });
    await t.test('combined review claims cannot change the order or write history',async()=>{
      await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours) VALUES ('together','DP-together','buyer','同步接手','/cover','菲林壳',24)");
      const move = {...pending,orderId:'together',designerId:'artist',claimReview:true};
      const hall = async (id:string) => (await (await acceptedOrders(req(id,undefined,'http://localhost/api/dispatch/orders?view=hall'))).json()).data.find((row:{id:string})=>row.id===move.orderId);
      assert.equal((await hall('admin')).canClaimAndAssign,false);
      const claims = await Promise.all(['r1','r2','buyer','admin'].map(id=>PATCH(req(id,move))));
      assert.deepEqual(claims.map(res=>res.status),[403,403,403,403]);
      const [history]=await pool.query<mysql.RowDataPacket[]>("SELECT action,actor_id,reviewer_id FROM dispatch_reviewer_history WHERE order_id='together'");
      assert.deepEqual(history,[]);
      assert.equal((await hall('admin')).status,'pending_assignment');
      assert.equal((await PATCH(req('admin',{...move,claimReview:false}))).status,200);
    });
    await t.test('an administrator can choose the next after-sale artist without changing a finished delivery', async () => {
      await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,designer_name,comparison_image_url,source_file_key)
        VALUES ('future','DP-future','buyer','售后交接','/cover','菲林壳',24,'completed','worker','自动','/approved','original.psd'),
        ('cancel','DP-cancel','buyer','已取消','/cover','菲林壳',24,'cancelled',NULL,NULL,NULL,NULL)`);
      const row = async (id:string,view='hall') => (await (await acceptedOrders(req(id,undefined,'http://localhost/api/dispatch/orders?view='+view))).json()).data.find((r:{id:string})=>r.id==='future');
      const move={orderId:'future',designerId:'artist',expectedStatus:'completed',expectedDesignerId:'worker',expectedVersion:null,afterSaleRevision:null};
      assert.equal((await row('admin')).canClaimAndAssign,false);
      assert.equal((await PATCH(req('buyer',move))).status,403);
      assert.equal((await PATCH(req('admin',{...move,designerId:'disabled'}))).status,400);
      assert.equal((await PATCH(req('admin',{...move,orderId:'cancel',expectedDesignerId:null}))).status,409);
      assert.equal((await PATCH(req('admin',move))).status,200);
      assert.equal((await PATCH(req('admin',move))).status,409);
      const saved=await row('admin');
      assert.equal(saved.afterSaleAssignment.artist.name,'手工');
      assert.equal(saved.designerAccount.name,'自动');
      assert.equal(saved.assignmentVersion,null);
      assert.equal(saved.status,'completed');
      assert.equal((await PATCH(req('r2',{...move,afterSaleRevision:saved.afterSaleAssignment.revision}))).status,403);
      assert.ok(!('afterSaleAssignment' in (await row('buyer','mine'))));
      assert.equal(await row('artist','accepted'),undefined);
      const [before] = await pool.query<mysql.RowDataPacket[]>('SELECT designer_user_id,source_file_key,comparison_image_url FROM dispatch_orders WHERE id="future"');
      assert.deepEqual({...before[0]}, {designer_user_id:'worker',source_file_key:'original.psd',comparison_image_url:'/approved'});
      await pool.query(`INSERT INTO dispatch_revision_messages (id,order_id,sender_id,sender_role,message_text,attachments,ticket_no,ticket_state,created_at)
        VALUES ('future-ticket','future','buyer','buyer','改一下边缘','[]',1,'open',UTC_TIMESTAMP())`);
      const reviewer={id:'admin',username:'管理',isAdmin:true,isReviewer:false,isDesigner:false};
      const status=await readAfterSaleWork('future',reviewer);
      assert.equal(status.route,'manual');
      assert.equal(status.afterSaleRevision,saved.afterSaleAssignment.revision);
      const send=(rev:string|null)=>requestAfterSaleWork('future',reviewer,0,'修正边缘',{clientId:randomUUID(),fingerprint:randomUUID()},async()=>[],
        {ticketNo:1,buyerMessageId:'future-ticket'},undefined,undefined,undefined,rev);
      await assert.rejects(send(null),/画师已变化/);
      await pool.query("UPDATE users SET is_active=0 WHERE id='artist'");
      await assert.rejects(send(status.afterSaleRevision),/不可用/);
      await pool.query("UPDATE users SET is_active=1 WHERE id='artist'");
      assert.equal((await send(status.afterSaleRevision)).route,'manual');
      assert.equal((await row('artist','accepted')).manualRevision,'queued');
      assert.equal((await row('admin')).afterSaleAssignment,undefined);
      const [archive]=await pool.query<mysql.RowDataPacket[]>("SELECT designer_id,source_file_key FROM dispatch_delivery_versions WHERE order_id='future'");
      assert.deepEqual({...archive[0]},{designer_id:'worker',source_file_key:'original.psd'});
    });
    await t.test('a production clarification belongs to the order, not the individual worker',async ctx=>{
      await pool.query("INSERT INTO users(id,username,password,is_designer,is_active) VALUES ('worker2','自动二','t',1,1)");
      process.env.DISPATCH_AUTOMATION_DESIGNER_ID='worker,worker2';
      ctx.after(async()=>{
        process.env.DISPATCH_AUTOMATION_DESIGNER_ID='worker';
        await pool.query("UPDATE dispatch_automation_jobs SET status='closed' WHERE order_id IN ('wait-move','wait-review','wait-manual')");
      });
      const staff={id:'admin',username:'管理',isAdmin:true,isDesigner:false};
      const buyer={id:'buyer',username:'买家',isAdmin:false,isDesigner:false};
      const chat=(description:string)=>({description,attachments:[],clientId:randomUUID()});
      async function start(orderId:string) {
        await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours)
          VALUES (?,?,'buyer','等待买家','/cover','菲林壳',24)`,[orderId,'DP'+orderId]);
        const state=async()=>(await assignmentStates([orderId])).get(orderId)!;
        assert.equal((await PATCH(req('admin',{...pending,orderId}))).status,200);
        const jobId=(await state()).reviewJobId!;
        const current=async()=>(await dispatchAutomation.get(jobId))!;
        const claim=()=>dispatchAutomation.claimOrder('DP'+orderId,undefined,jobId);
        const move=(expectedDesignerId:string,designerId:string,expectedVersion:number)=>PATCH(req('admin',{
          orderId,expectedStatus:'in_progress',expectedDesignerId,designerId,expectedVersion}));
        const ask=(jobVersion:number)=>databaseRevisionConversation(orderId,staff,{
          ...chat('右下角文字要什么颜色？'),waitMinutes:5,jobVersion});
        const expire=()=>pool.query('UPDATE dispatch_automation_jobs SET reply_until=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?',[jobId]);
        return {jobId,state,current,claim,move,ask,expire};
      }
      await ctx.test('automatic handoff preserves the exact wait, timeout and late answers across new leases',async()=>{
        const id='wait-move';
        const {jobId,current,claim,move,ask,expire}=await start(id);
        const wait=(await ask((await current()).version)).productionWait!;
        assert.ok(wait.until);
        assert.equal((await move('worker','worker2',wait.version)).status,200);
        assert.equal((await current()).replyUntil,wait.until);
        assert.equal(await claim(),null);
        assert.equal((await move('worker2','artist',(await current()).version)).status,409);
        await expire();
        assert.equal((await move('worker2','worker',(await current()).version)).status,200);
        const first=await claim(); assert.ok(first);
        assert.match(first.revisionNote,/买家尚未回复/);
        assert.equal((await move('worker','worker2',first.version)).status,200);
        await assert.rejects(dispatchAutomation.renew(jobId,first.lease),{status:409});
        const resumed=await claim(); assert.ok(resumed);
        assert.equal(resumed.revisionNote,first.revisionNote);
        await databaseRevisionConversation(id,buyer,chat('右下角用红字'));
        const brief=await dispatchAutomation.workerBrief(jobId,resumed.lease);
        assert.match(brief.note,/右下角用红字/);
        assert.doesNotMatch(brief.note,/尚未回复/);
        assert.equal((await move('worker2','worker',brief.version)).status,200);
        await databaseRevisionConversation(id,buyer,chat('保留原来的手写笔画'));
        assert.match((await current()).revisionNote,/右下角用红字[\s\S]*保留原来的手写笔画/);
        assert.equal((await move('worker','artist',(await current()).version)).status,200);
      });
      await ctx.test('an old picker cannot invalidate a draft while review is waiting for a reply',async()=>{
        const {jobId,state,current,claim,move,ask,expire}=await start('wait-review');
        const work=await claim(); assert.ok(work);
        const flat=await dispatchAutomation.submitFlat(jobId,work.lease,work.version,`dispatch-review/${jobId}/effect-${randomUUID()}.png`,
          `dispatch-review/${jobId}/comparison-${randomUUID()}.png`,{hollow:work.order.hollow});
        await ask(flat.version);
        assert.equal((await state()).canAssign,false);
        for (const to of ['artist','worker2']) assert.equal((await move('worker',to,flat.version)).status,409);
        assert.equal((await current()).status,'review');
        await expire();
        assert.equal((await state()).canAssign,true);
        assert.equal((await move('worker','artist',flat.version)).status,200);
      });
      await ctx.test('manual first-draft handoff forwards review notes and marks, not private replies or their attachments',async()=>{
        const id='wait-manual';
        const {jobId,current,move,ask}=await start(id);
        const mark={name:'标注.png',size:48,key:`dispatch-review/${jobId}/note-${randomUUID()}.png`};
        const note=await dispatchAutomation.decide(jobId,(await current()).version,'supplement','保留签名',undefined,staff.id,[mark]);
        await ask(note.version);
        await databaseRevisionConversation(id,buyer,{...chat('右下角用红字\n仅供接待人核对'),attachments:[{url:'https://example.test/private.png',name:'私图.png',size:64}]});
        assert.equal((await move('worker','artist',(await current()).version)).status,200);
        const read=()=>readAfterSaleWork(id,{id:'artist',username:'手工',isDesigner:true,isAdmin:false});
        const manual=(await read()).manualTask;
        assert.equal(manual?.note,'保留签名');
        assert.deepEqual(manual?.attachments,[mark]);
        await databaseRevisionConversation(id,buyer,chat('整单不要镂空，谢谢您'));
        const corrected=await read();
        assert.equal(corrected.hollow,false);
        assert.equal(corrected.manualTask?.note,'保留签名\n本轮工艺：实底，不要镂空');
        assert.equal((await move('artist','worker',(await current()).version)).status,200);
        assert.match((await current()).revisionNote,/右下角用红字/);
      });
    });
    for (const designerId of ["buyer","disabled"]) assert.equal((await PATCH(req("admin",{...pending,designerId}))).status,400);
    assert.equal((await PATCH(req("admin",pending))).status,200);
    const job=await dispatchAutomation.claim();assert.ok(job);
    const move={orderId:"o",expectedDesignerId:"worker",expectedVersion:job.version,expectedStatus:"in_progress",designerId:"artist"};
    const moves=await Promise.all([PATCH(req("admin",move)),PATCH(req("admin",move))]);
    assert.deepEqual(moves.map(res=>res.status).sort(),[200,409]);
    await assert.rejects(dispatchAutomation.renew(job.jobId,job.lease),/状态或版本已更新/);
    assert.equal(await dispatchAutomation.claim(),null);
    const actor={id:"artist",username:"手工",isAdmin:false,isDesigner:true};
    const task=(await readAfterSaleWork("o",actor)).manualTask;assert.ok(task?.canSubmit);
    const assets={psdKey:`dispatch-review/${job.jobId}/psd-${randomUUID()}.psd`,effectKey:`dispatch-review/${job.jobId}/effect-${randomUUID()}.jpg`};
    const identity={clientId:randomUUID(),fingerprint:randomUUID()};
    const submit=(id:string)=>submitManualAfterSaleDraft("o",{...actor,id},task.version,identity,async()=>assets);
    await assert.rejects(submit("worker"),/没有权限|接单画师/);
    const draft=await submit("artist"); assert.equal(draft.status,"review");
    const [before]=await pool.query<mysql.RowDataPacket[]>("SELECT status,source_file_key FROM dispatch_orders WHERE id='o'");
    assert.equal(before[0].status,"in_progress");assert.equal(before[0].source_file_key,null);
    await dispatchAutomation.decide(job.jobId,draft.version,"approve",undefined,undefined,"admin");
    const [after]=await pool.query<mysql.RowDataPacket[]>("SELECT status,source_file_key,designer_user_id FROM dispatch_orders WHERE id='o'");
    assert.deepEqual([after[0].status,after[0].source_file_key,after[0].designer_user_id],["delivered",assets.psdKey,"artist"]);
    const [logs]=await pool.query<mysql.RowDataPacket[]>("SELECT note FROM dispatch_automation_review_messages WHERE job_id=? AND message_kind='reassign' ORDER BY review_version",[job.jobId]);
    assert.deepEqual(logs.map(x=>x.note),["指派给「自动」","从「自动」改派给「手工」"]);
    await pool.query("UPDATE dispatch_orders SET status='completed', confirmed_at=UTC_TIMESTAMP() WHERE id='o'");
    const received={...move,expectedStatus:"completed",expectedVersion:draft.version,expectedDesignerId:"artist",designerId:"worker"};
    assert.equal((await PATCH(req("admin",received))).status,409);
    await pool.query("INSERT INTO dispatch_revision_messages (id,order_id,sender_id,sender_role,message_text,attachments,ticket_no,ticket_state,created_at) VALUES ('o-ticket','o','buyer','buyer','边缘需调整','[]',1,'open',UTC_TIMESTAMP())");
    assert.equal((await PATCH(req("admin",received))).status,200);
    assert.equal((await PATCH(req("admin",received))).status,409);
    assert.equal(await dispatchAutomation.claim(), null);
    const [unchanged] = await pool.query<mysql.RowDataPacket[]>("SELECT o.status,j.status job,j.production_mode,m.ticket_state FROM dispatch_orders o JOIN dispatch_automation_jobs j ON j.order_id=o.id JOIN dispatch_revision_messages m ON m.order_id=o.id WHERE o.id='o'");
    assert.deepEqual([unchanged[0].status,unchanged[0].job,unchanged[0].production_mode,unchanged[0].ticket_state], ["completed","approved","automation","open"]);
    const staff = {id:"admin",username:"管理",isAdmin:true,isDesigner:false};
    await requestAfterSaleWork("o",staff,0,"修正边缘",{clientId:randomUUID(),fingerprint:randomUUID()},async()=>[],{ticketNo:1,buyerMessageId:'o-ticket'});
    const [published] = await pool.query<mysql.RowDataPacket[]>("SELECT version, designer_id FROM dispatch_delivery_versions WHERE order_id='o'");
    assert.deepEqual(published.map(v=>[v.version,v.designer_id]),[[0,"artist"]]);
    const [revisions] = await pool.query<mysql.RowDataPacket[]>("SELECT COUNT(*) drafts FROM dispatch_automation_drafts WHERE job_id=?",[job.jobId]);
    assert.equal(revisions[0].drafts,1);
    const [current] = await pool.query<mysql.RowDataPacket[]>("SELECT version FROM dispatch_automation_jobs WHERE order_id='o'");
    const snapshot = (await assignmentStates(['o'])).get('o')!;
    assert.equal(snapshot.assignmentBuyerMessageId,'o-ticket');
    const toArtist={...received,designerId:"artist",expectedDesignerId:"worker",expectedVersion:current[0].version};
    assert.equal((await PATCH(req('admin',toArtist))).status,409);
    await pool.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,quoted_ticket,created_at)
      VALUES ('new-request','o','buyer','buyer','只保留右侧描边','[]',1,UTC_TIMESTAMP(3) + INTERVAL 1 SECOND)`);
    const stale=await PATCH(req('admin',{...toArtist,buyerMessageId:snapshot.assignmentBuyerMessageId}));
    assert.equal(stale.status,409);
    assert.match((await stale.json()).message,/买家.*留言/);
    const list=async(user:string,view:string)=>(await (await acceptedOrders(req(user,undefined,`http://localhost/api/dispatch/orders?view=${view}&order=o`))).json()).data.find((r:{id:string})=>r.id==='o');
    const updated=await list('admin','hall');
    assert.equal(updated.assignmentBuyerMessageId,'new-request');
    assert.equal(updated.assignmentVersion,current[0].version);
    assert.equal(updated.designerUserId,'worker');
    assert.equal((await list('buyer','mine')).assignmentBuyerMessageId,undefined);
    await pool.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,ticket_no,ticket_state,created_at)
      VALUES ('other-ticket','o','buyer','buyer','另外一个问题','[]',2,'open',UTC_TIMESTAMP(3) + INTERVAL 2 SECOND)`);
    const buyerMessageId=updated.assignmentBuyerMessageId;
    assert.equal((await PATCH(req('admin',{...toArtist,buyerMessageId}))).status,200);
    assert.equal((await PATCH(req('admin',{...received,buyerMessageId,expectedVersion:current[0].version+1}))).status,200);
    const [receipt]=await pool.query<mysql.RowDataPacket[]>("SELECT status,confirmed_at FROM dispatch_orders WHERE id='o'");
    assert.equal(receipt[0].status,"completed"); assert.ok(receipt[0].confirmed_at);
    await t.test('reassigning a reviewed PSD retains the approved flat pair and archives the prior plate',async()=>{
      const first = await dispatchAutomation.claim(1,true);
      assert.equal(first?.jobId,job.jobId);
      const effectKey=`dispatch-review/${job.jobId}/effect-${randomUUID()}.png`;
      const comparisonKey=`dispatch-review/${job.jobId}/comparison-${randomUUID()}.png`;
      const flat=await dispatchAutomation.submitFlat(job.jobId,first!.lease,first!.version,effectKey,comparisonKey,{width:1344});
      await dispatchAutomation.decide(job.jobId,flat.version,'plate',undefined,undefined,staff.id,[],flat.version,undefined,buyerMessageId);
      const reassignPlate = async (viaPicker:boolean) => {
        const worker=await dispatchAutomation.claimOrder('DPo',true,job.jobId);
        assert.ok(worker);
        const psdKey=`dispatch-review/${job.jobId}/psd-${randomUUID()}.psd`;
        await dispatchAutomation.submit(job.jobId,worker.lease,{effectKey,comparisonKey,psdKey,checks:{width:2048,layers:6}},worker.version);
        const reviewVersion=worker.version+1;
        assert.equal((await list('admin','hall')).assignmentPendingReview,true);
        assert.equal((await list('buyer','mine')).assignmentPendingReview,undefined);
        assert.equal((await PATCH(req('admin',{...toArtist,expectedVersion:reviewVersion,buyerMessageId}))).status,200);
        assert.equal((await list('admin','hall')).assignmentPendingReview,undefined);
        if (viaPicker) {
          assert.equal((await PATCH(req('admin',{...received,expectedVersion:reviewVersion+1,buyerMessageId}))).status,200);
        } else {
          await handoffQueuedAfterSaleWork('o',staff,{jobVersion:reviewVersion+1,deliveryVersion:0,ticketNo:1,buyerMessageId});
        }
        const [saved]=await pool.query<mysql.RowDataPacket[]>('SELECT psd_key FROM dispatch_automation_drafts WHERE job_id=? AND review_version=?',[job.jobId,reviewVersion]);
        assert.equal(saved[0].psd_key,psdKey);
        const [queued]=await pool.query<mysql.RowDataPacket[]>('SELECT status,psd_key,checks_json FROM dispatch_automation_jobs WHERE id=?',[job.jobId]);
        const {status,psd_key,checks_json:checks}=queued[0];
        assert.deepEqual([status,psd_key,checks.flatStage,checks.flatVersion,checks.flatEffect,checks.flatComparison],
          ['queued',null,'approved',flat.version,effectKey,comparisonKey]);
        assert.deepEqual([checks.width,checks.layers,checks.psdChecks],[1344,undefined,undefined]);
      };
      await reassignPlate(true);
      await reassignPlate(false);
      const resumed=await dispatchAutomation.claimOrder('DPo',true,job.jobId);
      assert.equal(resumed?.flatVersion,flat.version);
      assert.equal(resumed?.previousPsdKey,null);
    });

    // Old hand-deliveries have an order-level chat and may have neither a job nor a version archive.
    await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,designer_name,comparison_image_url,source_file_key) VALUES ('old','DPold','buyer','旧手工单','/cover','菲林壳',24,'delivered','artist','手工','/old-cover','old.psd')");
    await pool.query("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,created_at) VALUES ('old-note','old','buyer','buyer','修改颜色','[]',UTC_TIMESTAMP())");
    assert.equal((await assignmentStates(["old"])).get("old")?.canAssign,true);
    const legacy = {orderId:"old",designerId:"worker",expectedStatus:"delivered",expectedDesignerId:"artist",expectedVersion:null};
    assert.equal((await PATCH(req("admin",legacy))).status,200);
    const [owner] = await pool.query<mysql.RowDataPacket[]>("SELECT designer_id,source_file_key FROM dispatch_delivery_versions WHERE order_id='old' AND version=0");
    assert.deepEqual([owner[0].designer_id,owner[0].source_file_key],["artist","old.psd"]);
    const [idle] = await pool.query<mysql.RowDataPacket[]>("SELECT status,production_mode FROM dispatch_automation_jobs WHERE order_id='old'");
    assert.deepEqual([idle[0].status,idle[0].production_mode],["closed","automation"]);
    assert.equal((await readAfterSaleWork("old",staff)).eligible,true);

    for (const pendingReview of [true,false]) await t.test(`a ${pendingReview ? 'pending' : 'returned'} staff upload can be reassigned despite a planned after-sale artist`, async () => {
      const id = pendingReview ? 'staff-pending' : 'staff-return';
      const buyerMessageId = id+'-ticket';
      await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,designer_name,comparison_image_url,source_file_key)
        VALUES (?, ?,'buyer','手改后改派','/cover','菲林壳',24,'completed','artist','手工','/original','original.psd')`, [id,'DP-'+id]);
      const move = {orderId:id,designerId:'worker',expectedStatus:'completed',expectedDesignerId:'artist',expectedVersion:null};
      const assign = async (body:object) => (await PATCH(req('admin',body))).status;
      assert.equal(await assign({...move,afterSaleRevision:null}),200);
      await pool.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,ticket_no,ticket_state,created_at)
        VALUES (?,?,'buyer','buyer','修正描边','[]',1,'open',UTC_TIMESTAMP())`, [buyerMessageId,id]);
      assert.equal(await assign(move),409,'an old client cannot override a planned artist before work begins');
      const review = await requestAfterSaleWork(id,staff,0,'人工修改稿已提交审核',{clientId:randomUUID(),fingerprint:randomUUID()},
        async()=>[],{ticketNo:1,buyerMessageId},async jobId=>({effectKey:`dispatch-review/${jobId}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${jobId}/psd-${randomUUID()}.psd`}));
      assert.equal(review.status,'review');
      const draft = (await assignmentStates([id])).get(id)!;
      assert.equal(draft.assignmentPendingReview,true);
      const version = pendingReview ? draft.assignmentVersion! :
        (await dispatchAutomation.decide(review.jobId,draft.assignmentVersion!,'revise','补齐右侧描边',undefined,staff.id)).version;
      const current = (await assignmentStates([id])).get(id)!;
      assert.equal(current.canAssign,true);
      assert.equal(current.afterSaleOnly,false);
      assert.equal(current.assignmentVersion,version);
      assert.equal(await assign({...move,expectedVersion:draft.assignmentVersion}),409);
      const handoff = {...move,expectedVersion:current.assignmentVersion,buyerMessageId:current.assignmentBuyerMessageId};
      assert.equal(await assign(handoff),200);
      assert.equal(await assign(handoff),409);
      const [work] = await pool.query<mysql.RowDataPacket[]>(`SELECT j.version,j.status,j.production_mode,o.designer_user_id,o.after_sale_preference,o.source_file_key,m.ticket_state
        FROM dispatch_orders o JOIN dispatch_automation_jobs j ON j.order_id=o.id JOIN dispatch_revision_messages m ON m.order_id=o.id WHERE o.id=?`,[id]);
      assert.deepEqual({...work[0]}, {version:version+1,status:'queued',production_mode:'automation',designer_user_id:'worker',after_sale_preference:null,source_file_key:'original.psd',ticket_state:'working'});
      const [history] = await pool.query<mysql.RowDataPacket[]>('SELECT version,designer_id,source_file_key,comparison_image_url FROM dispatch_delivery_versions WHERE order_id=?',[id]);
      assert.deepEqual(history.map(row=>({...row})),[{version:0,designer_id:'artist',source_file_key:'original.psd',comparison_image_url:'/original'}]);
      if (pendingReview) {
        const [archive] = await pool.query<mysql.RowDataPacket[]>('SELECT source,submitted_by_id,effect_key,psd_key FROM dispatch_automation_drafts WHERE job_id=?',[review.jobId]);
        assert.equal(archive.length,1);
        assert.deepEqual([archive[0].source,archive[0].submitted_by_id],['replacement',staff.id]);
        // The preceding plate test still occupies one slot.
        const claimed = await dispatchAutomation.claim(2,true);
        assert.equal(claimed?.jobId,review.jobId);
        assert.deepEqual([claimed?.previousEffectKey,claimed?.previousPsdKey],[archive[0].effect_key,archive[0].psd_key]);
      }
    });
    await t.test('a picker handoff checks the original file pair before queueing an automatic correction',async()=>{
      const id='no-pair';
      await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,designer_name,comparison_image_url)
        VALUES (?, 'DP-no-pair','buyer','旧售后单','/cover','菲林壳',24,'completed','artist','手工','/original')`,[id]);
      await pool.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,ticket_no,ticket_state,created_at)
        VALUES ('no-pair-ticket',?,'buyer','buyer','补描边','[]',1,'open',UTC_TIMESTAMP())`,[id]);
      await requestAfterSaleWork(id,staff,0,'补描边',{clientId:randomUUID(),fingerprint:randomUUID()},async()=>[],{ticketNo:1,buyerMessageId:'no-pair-ticket'});
      const result=await PATCH(req('admin',{orderId:id,expectedStatus:'completed',expectedDesignerId:'artist',expectedVersion:1,
        designerId:'worker',buyerMessageId:'no-pair-ticket'}));
      assert.equal(result.status,409);
      assert.match((await result.json()).message,/缺少.*PSD/);
      assert.equal((await readAfterSaleWork(id,actor)).manualTask?.version,1);
    });
  } finally {
    await (await getMysqlPool()).end();
    if(oldUrl===undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL=oldUrl;
    if(oldArtist===undefined) delete process.env.DISPATCH_AUTOMATION_DESIGNER_ID; else process.env.DISPATCH_AUTOMATION_DESIGNER_ID=oldArtist;
    await root.query("DROP DATABASE IF EXISTS "+dbName);await root.end();
  }
});
