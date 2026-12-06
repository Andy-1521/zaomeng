import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { GET, PATCH } from "@/app/api/admin/dispatch-orders/route";
import { GET as acceptedOrders } from "@/app/api/dispatch/orders/route";
import { GET as manualWork } from "@/app/api/dispatch/orders/[id]/after-sale-work/route";
import * as autoClaim from "@/app/api/admin/dispatch-orders/auto-claim/route";
import { getMysqlPool } from "./client";
import { initializeDatabase } from "./init-db";
import { assignmentStates } from "./dispatchAssignment";
import { dispatchAutomation } from "./dispatchAutomation";
import { readAfterSaleWork,requestAfterSaleWork,submitManualAfterSaleDraft } from "./dispatchAfterSaleWork";

const socketPath=process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("admin assignment transfers ownership, suspends an old lease, and requires review for a manual first draft", {skip:!socketPath}, async t=>{
  const dbName="assign_test_"+randomUUID().replaceAll("-","");
  const root=await mysql.createConnection({socketPath,user:"root"});
  const oldUrl=process.env.MYSQL_URL, oldArtist=process.env.DISPATCH_AUTOMATION_DESIGNER_ID;
  function req(user:string, body?:object, url="http://localhost/api/admin/dispatch-orders?view=artists") {
    const request=new NextRequest(url,body?{method:"PATCH",body:JSON.stringify(body)}:{});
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
    await t.test("only the current reviewer or admin may assign an artist",async()=>{
      const {changeDispatchReviewer} = await import("./dispatchReviewer");
      await pool.query("INSERT INTO users(id,username,password,is_reviewer) VALUES ('r1','一审','t',1),('r2','二审','t',1)");
      await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours) VALUES ('review-own','DP-review-own','buyer','审核单','/cover','菲林壳',24)");
      const order={...pending,orderId:"review-own",designerId:"artist"};
      for (const actor of ["artist","r1","r2"]) assert.equal((await PATCH(req(actor,order))).status,403);
      await changeDispatchReviewer(order.orderId,"r1",{action:"claim"});
      assert.equal((await PATCH(req("r2",order))).status,403);
      assert.equal((await PATCH(req("r1",order))).status,200);
      const hall = async (id:string) => (await (await acceptedOrders(req(id,undefined,"http://localhost/api/dispatch/orders?view=hall"))).json()).data.find((row:{id:string})=>row.id===order.orderId);
      assert.equal((await hall("r1")).canAssign,true);
      assert.equal((await hall("r2")).canAssign,false);
      for (const id of ["r1","r2"]) {
        const row = await hall(id);
        assert.equal(row.reviewOwnership.reviewer,null);
        assert.equal(row.reviewOwnership.canWrite,id==="r1");
        assert.ok(!("reviewerId" in row));
      }
      assert.equal((await hall("admin")).reviewOwnership.reviewer.name,"一审");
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
    await pool.query("INSERT INTO dispatch_revision_messages (id,order_id,sender_id,sender_role,message_text,attachments,ticket_no,ticket_state,created_at) VALUES ('ticket-1','o','buyer','buyer','边缘需调整','[]',1,'open',UTC_TIMESTAMP())");
    assert.equal((await PATCH(req("admin",received))).status,200);
    assert.equal((await PATCH(req("admin",received))).status,409);
    assert.equal(await dispatchAutomation.claim(), null);
    const [unchanged] = await pool.query<mysql.RowDataPacket[]>("SELECT o.status,j.status job,j.production_mode,m.ticket_state FROM dispatch_orders o JOIN dispatch_automation_jobs j ON j.order_id=o.id JOIN dispatch_revision_messages m ON m.order_id=o.id WHERE o.id='o'");
    assert.deepEqual([unchanged[0].status,unchanged[0].job,unchanged[0].production_mode,unchanged[0].ticket_state], ["completed","approved","automation","open"]);
    const staff = {id:"admin",username:"管理",isAdmin:true,isDesigner:false};
    await requestAfterSaleWork("o",staff,0,"修正边缘",{clientId:randomUUID(),fingerprint:randomUUID()},async()=>[],1);
    const [published] = await pool.query<mysql.RowDataPacket[]>("SELECT version, designer_id FROM dispatch_delivery_versions WHERE order_id='o'");
    assert.deepEqual(published.map(v=>[v.version,v.designer_id]),[[0,"artist"]]);
    const [revisions] = await pool.query<mysql.RowDataPacket[]>("SELECT COUNT(*) drafts FROM dispatch_automation_drafts WHERE job_id=?",[job.jobId]);
    assert.equal(revisions[0].drafts,1);
    const [current] = await pool.query<mysql.RowDataPacket[]>("SELECT version FROM dispatch_automation_jobs WHERE order_id='o'");
    assert.equal((await PATCH(req("admin",{...received,designerId:"artist",expectedDesignerId:"worker",expectedVersion:current[0].version}))).status,200);
    assert.equal((await PATCH(req("admin",{...received,expectedVersion:current[0].version+1}))).status,200);
    const [receipt]=await pool.query<mysql.RowDataPacket[]>("SELECT status,confirmed_at FROM dispatch_orders WHERE id='o'");
    assert.equal(receipt[0].status,"completed"); assert.ok(receipt[0].confirmed_at);
    assert.ok(await dispatchAutomation.claim());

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
  } finally {
    await (await getMysqlPool()).end();
    if(oldUrl===undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL=oldUrl;
    if(oldArtist===undefined) delete process.env.DISPATCH_AUTOMATION_DESIGNER_ID; else process.env.DISPATCH_AUTOMATION_DESIGNER_ID=oldArtist;
    await root.query("DROP DATABASE IF EXISTS "+dbName);await root.end();
  }
});
