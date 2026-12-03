import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { GET, PATCH } from "@/app/api/admin/dispatch-orders/route";
import * as autoClaim from "@/app/api/admin/dispatch-orders/auto-claim/route";
import { getMysqlPool } from "./client";
import { initializeDatabase } from "./init-db";
import { dispatchAutomation } from "./dispatchAutomation";
import { readAfterSaleWork,submitManualAfterSaleDraft } from "./dispatchAfterSaleWork";

const socketPath=process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("admin assignment transfers ownership, suspends an old lease, and requires review for a manual first draft", {skip:!socketPath}, async()=>{
  const dbName="assign_test_"+randomUUID().replaceAll("-","");
  const root=await mysql.createConnection({socketPath,user:"root"});
  const oldUrl=process.env.MYSQL_URL, oldArtist=process.env.DISPATCH_AUTOMATION_DESIGNER_ID;
  function req(user:string, body?:object) {
    const request=new NextRequest("http://localhost/api/admin/dispatch-orders?view=artists",body?{method:"PATCH",body:JSON.stringify(body)}:{});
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
    assert.deepEqual((await(await GET(req("admin"))).json()).artists.map((a:{id:string})=>a.id).sort(),["artist","worker"]);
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
    const [logs]=await pool.query<mysql.RowDataPacket[]>("SELECT note FROM dispatch_automation_review_messages WHERE message_kind='reassign' ORDER BY review_version");
    assert.deepEqual(logs.map(x=>x.note),["指派给「自动」","从「自动」改派给「手工」"]);
  } finally {
    await (await getMysqlPool()).end();
    if(oldUrl===undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL=oldUrl;
    if(oldArtist===undefined) delete process.env.DISPATCH_AUTOMATION_DESIGNER_ID; else process.env.DISPATCH_AUTOMATION_DESIGNER_ID=oldArtist;
    await root.query("DROP DATABASE IF EXISTS "+dbName);await root.end();
  }
});
