import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { POST as start } from "@/app/api/dispatch/orders/[id]/after-sale-work/start/route";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { getMysqlPool } from "./client";
import { initializeDatabase } from "./init-db";
import { assignDispatchArtist } from "./dispatchAssignment";
import { readAfterSaleWork, requestAfterSaleWork, submitManualAfterSaleDraft, handoffQueuedAfterSaleWork } from "./dispatchAfterSaleWork";
import { dispatchAutomation } from "./dispatchAutomation";
import { listArtistRevisionTasks } from "./dispatchNotificationManager";
import { databaseRevisionConversation } from "./dispatchRevisionManager";

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("manual after-sale work starts explicitly and only for the current assignment", {skip:!socketPath}, async () => {
  const name = "dispatch_manual_start_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({socketPath,user:"root"});
  const original = process.env.MYSQL_URL;
  const automationArtists = process.env.DISPATCH_AUTOMATION_DESIGNER_IDS;
  const buyer = {id:"buyer",username:"买家",isAdmin:false,isDesigner:false};
  const staff = {id:"admin",username:"审核员",isAdmin:true,isDesigner:false};
  const artist = {id:"artist",username:"手工",isAdmin:false,isDesigner:true};
  const identity = () => ({clientId:randomUUID(),fingerprint:randomUUID()});
  const upload = async (id:string) => ({effectKey:`dispatch-review/${id}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${id}/psd-${randomUUID()}.psd`});
  const action = (user:string,version:number,ticketNo=1) => {
    const request = new NextRequest("http://localhost/api/dispatch/orders/o/after-sale-work/start", {
      method:"POST",body:JSON.stringify({ticketNo,version}),
    });
    request.cookies.set("user", createAuthCookieValue({id:user}));
    return start(request,{params:Promise.resolve({id:"o"})});
  };
  const progress = async () => (await databaseRevisionConversation("o",buyer)).ticketProgress;
  try {
    await root.query("CREATE DATABASE "+name+" CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    process.env.MYSQL_URL = `mysql://root@localhost/${name}?socketPath=${encodeURIComponent(socketPath!)}`;
    process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = "robot";
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query(`INSERT INTO users(id,username,password,is_admin,is_designer) VALUES
      ('admin','审核员','t',1,0),('buyer','买家','t',0,0),('artist','手工','t',0,1),('other','另一位','t',0,1),('robot','自动画师','t',0,1)`);
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,designer_user_id,designer_name,status,comparison_image_url,source_file_key)
      VALUES ('o','DPo','buyer','售后修稿','/cover','菲林壳',24,'artist','手工','completed','/old-cover','old.psd')`);
    for (const description of ["改边缘","换底色"]) await databaseRevisionConversation("o",buyer,{description,newTicket:true,attachments:[]});
    const ticket = {ticketNo:1,buyerMessageId:(await databaseRevisionConversation('o',staff)).messages[0].id};
    const {jobId} = await requestAfterSaleWork("o",staff,0,"改边缘",identity(),async()=>[],ticket);
    const task = (await readAfterSaleWork("o",artist)).manualTask!;
    assert.equal(task.ticketNo,1);
    assert.equal(task.startedAt,null);
    assert.equal((await progress())?.stage,"assigned");
    assert.equal((await listArtistRevisionTasks(artist.id)).length,1);
    for (const user of ["buyer","admin","other"]) assert.equal((await action(user,task.version)).status,403);
    assert.equal((await action(artist.id,task.version,2)).status,409);
    assert.equal((await action(artist.id,task.version+1)).status,409);
    const starts = await Promise.all([action(artist.id,task.version),action(artist.id,task.version)]);
    assert.deepEqual(starts.map(r=>r.status),[200,200]);
    const current = (await readAfterSaleWork("o",artist)).manualTask!;
    assert.ok(current.startedAt && current.canSubmit);
    assert.equal(current.version,task.version+1);
    for (const response of starts) assert.deepEqual(await response.json(),{success:true,version:current.version,startedAt:current.startedAt});
    assert.equal((await progress())?.stage,"working");
    assert.equal((await listArtistRevisionTasks(artist.id)).length,0);
    const [rows] = await pool.query<mysql.RowDataPacket[]>("SELECT lease,lease_expires_at FROM dispatch_automation_jobs WHERE order_id='o'");
    assert.deepEqual([rows[0].lease,rows[0].lease_expires_at],[null,null]);
    await assert.rejects(handoffQueuedAfterSaleWork("o",staff,{deliveryVersion:0,jobVersion:task.version,...ticket}),{status:409});
    await assert.rejects(submitManualAfterSaleDraft("o",staff,task.version,identity(),upload,ticket),{status:409});
    const draft = await submitManualAfterSaleDraft("o",artist,current.version,identity(),upload);
    assert.equal((await progress())?.stage,"working");
    assert.equal((await action(artist.id,current.version)).status,409);
    const returned = await dispatchAutomation.decide(jobId,draft.version,"revise","边缘再调整",undefined,staff.id);
    assert.equal((await progress())?.stage,"assigned");
    assert.equal((await readAfterSaleWork("o",artist)).manualTask?.startedAt,null);
    assert.equal((await action(artist.id,task.version)).status,409);
    const resumed = await action(artist.id,returned.version);
    assert.equal(resumed.status,200);
    const {version} = await resumed.json();
    await assignDispatchArtist(staff.id,{orderId:"o",designerId:"other",expectedDesignerId:artist.id,expectedVersion:version,expectedStatus:"completed",buyerMessageId:ticket.buyerMessageId});
    assert.equal((await progress())?.stage,"assigned");
    assert.equal((await action(artist.id,version)).status,403);
    await assert.rejects(submitManualAfterSaleDraft("o",artist,version,identity(),upload),{status:403});
    const reassigned = await action("other",version+1);
    assert.equal(reassigned.status,200);
    const fresh = (await reassigned.json()).version;
    const state = await readAfterSaleWork("o",staff);
    assert.deepEqual(state.automationHandoff,{ticketNo:1,jobVersion:fresh,queued:true,note:'改边缘\n边缘再调整',attachmentCount:0,plate:false});
    const ownDraft = await submitManualAfterSaleDraft("o",staff,fresh,identity(),upload,ticket);
    assert.equal(ownDraft.status,"review");
    assert.deepEqual(await progress(),{ticketNo:1,stage:"working",reviewCount:0});
    const next = await dispatchAutomation.decide(jobId,ownDraft.version,"revise","再改一次",undefined,staff.id);
    const acknowledged = await action("other",next.version);
    assert.equal(acknowledged.status,200);
    await handoffQueuedAfterSaleWork("o",staff,{...ticket,jobVersion:(await acknowledged.json()).version,deliveryVersion:0});
    assert.equal((await progress())?.stage,"assigned");
    assert.equal((await dispatchAutomation.claim(1,true))?.jobId,jobId);
    assert.equal((await progress())?.stage,"working");
  } finally {
    await (await getMysqlPool()).end();
    if (original === undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL = original;
    if (automationArtists === undefined) delete process.env.DISPATCH_AUTOMATION_DESIGNER_IDS;
    else process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = automationArtists;
    await root.query("DROP DATABASE IF EXISTS "+name);
    await root.end();
  }
});
