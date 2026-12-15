import { changeDispatchReviewer } from "@/storage/database/dispatchReviewer";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import type { InboxItem } from "@/lib/notificationFeed";
import { getMysqlPool } from "@/storage/database/client";
import { initializeDatabase } from "@/storage/database/init-db";
import { GET, PATCH } from "./route";
import { POST as sendRevision } from "@/app/api/dispatch/orders/[id]/revision/route";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("dispatch inbox preserves active tasks, review decisions and unread chat for their recipients", {skip: !socketPath}, async t => {
  const root = await mysql.createConnection({socketPath, user:"root"});
  const database = "dispatch_inbox_" + randomUUID().replaceAll("-","");
  const original = process.env.MYSQL_URL;
  function request(actor: string, keys?: string[], active = false) {
    const req = new NextRequest("http://localhost/api/notifications" + (active ? "?scope=active" : ""), {method:keys ? "PATCH" : "GET",
      body:keys ? JSON.stringify({keys}) : undefined});
    req.cookies.set("user", createAuthCookieValue({id:actor}));
    return req;
  }
  async function inbox(actor: string, active = false): Promise<InboxItem[]> {
    const response = await GET(request(actor, undefined, active));
    assert.equal(response.status,200);
    const {data} = await response.json();
    assert.equal(data.partial,false);
    assert.equal(data.totalCount, data.items.length);
    if (active) assert.ok(data.items.every((item: InboxItem) => !item.handled && (!item.read || item.actionable)));
    assert.equal(data.unreadCount, data.items.filter((item: InboxItem) => !item.read).length);
    assert.equal(data.actionableCount, data.items.filter((item: InboxItem) => item.actionable && !item.handled).length);
    return data.items;
  }
  try {
    await root.query("CREATE DATABASE " + database);
    process.env.MYSQL_URL = `mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`;
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users (id,username,password,is_admin,is_designer) VALUES ('buyer','买家','x',0,0),('designer','画师','x',0,1),('admin','审核甲','x',1,0),('second-admin','审核乙','x',1,0)");
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,designer_name,created_at)
      VALUES ('open','DP1','buyer','待认领','test','测试',3,'pending_assignment',NULL,NULL,FROM_UNIXTIME(?)),
      ('work','DP2','buyer','自动制作','test','测试',9,'in_progress','designer','画师',FROM_UNIXTIME(?)),
      ('chat','DP3','buyer','已交稿','test','测试',24,'delivered','designer','画师','2026-11-01 05:00:00')`,
      [Date.parse('2026-11-01T02:00:00Z') / 1000, Date.parse('2026-11-01T04:00:00Z') / 1000]);
    const done = Array.from({length:30},(_,i)=>['done'+i,'DP-done'+i,'buyer','已完成'+i,'test','测试',24,'completed','designer','画师']);
    await pool.query('INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,designer_name) VALUES ?', [done]);
    const chat = Array.from({length:30},(_,i)=>['msg'+i,'chat','designer','designer','消息'+i,'[]','2026-11-02 04:00:00']);
    await pool.query('INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,created_at) VALUES ?', [chat]);
    await pool.query("INSERT INTO dispatch_automation_jobs (id,order_id,status,lease,version,attempt,revision_note,updated_at) VALUES ('job','work','review','lease',2,1,'',UTC_TIMESTAMP(3))");
    await pool.query("INSERT INTO users(id,username,password,is_reviewer) VALUES ('staff','接待员','x',1)");
    await pool.query("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,created_at) VALUES ('question','chat','buyer','buyer','效果需要调整','[]',UTC_TIMESTAMP(3))");
    const intake = await inbox('staff');
    const originalFeed = await GET(request('staff'));
    const tag = originalFeed.headers.get('etag');
    assert.ok(tag);
    const conditional = (id: string) => {
      const next = request(id);
      next.headers.set('if-none-match',tag);
      return GET(next);
    };
    const same = await conditional('staff');
    assert.equal(same.status,304);
    assert.equal(await same.text(),'');
    assert.equal((await conditional('buyer')).status,200);
    assert.ok(intake.some(n => n.alertType==='review-ready'));
    assert.ok(intake.some(n => n.status==='待接待' && n.actionable && n.href.includes('view=hall')));
    await pool.query("INSERT INTO users(id,username,password,is_reviewer) VALUES ('colleague','其他审核员','x',1)");
    for (const id of ["work","chat"]) await changeDispatchReviewer(id,"staff",{action:"claim"});
    const other = await inbox("colleague");
    assert.ok(!other.some(n=>n.alertType==="review-ready" || n.status==="待接待" || n.chat?.messageId==="question"),"已接手订单仅通知负责审核员和管理员");
    assert.ok((await inbox("staff")).some(n=>n.alertType==="review-ready"));
    await changeDispatchReviewer("work","admin",{action:"assign",reviewerId:"colleague",expectedReviewerId:"staff"});
    assert.equal((await conditional('staff')).status,200);
    assert.ok(!(await inbox("staff")).some(n=>n.alertType==="review-ready"));
    assert.ok((await inbox("colleague")).some(n=>n.alertType==="review-ready"));
    await changeDispatchReviewer("work","admin",{action:"assign",reviewerId:"staff",expectedReviewerId:"colleague"});
    assert.ok(!intake.some(n => n.pendingClaim || n.kind==='admin-support' || n.kind==='admin-market'));
    await pool.query("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,created_at) VALUES ('answer','chat','staff','admin','已收到','[]',DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 1 SECOND))");
    assert.ok(!(await inbox('staff')).some(n => n.status==='待接待'));
    await pool.query("INSERT INTO dispatch_automation_jobs(id,order_id,production_mode,status,version,attempt,revision_note,updated_at) VALUES ('manual','chat','manual','queued',1,0,'简报',UTC_TIMESTAMP(3))");
    assert.ok((await inbox('designer')).some(n => n.alertType==='revision-assigned' && n.href.includes('view=accepted')));
    assert.ok(!(await inbox('buyer')).some(n => n.alertType==='revision-assigned'));
    const first = (await inbox('admin')).find(item=>item.kind==='admin-artwork')!;
    assert.equal(first.actionable,true); assert.equal(first.alertType,'review-ready');
    assert.equal(first.deadline,'2026-11-01T13:00:00.000Z');
    assert.equal((await PATCH(request('admin',[first.key],true))).status,200);
    assert.equal((await inbox('admin')).find(item=>item.id===first.id)?.read,true);
    assert.equal((await inbox('admin',true)).find(item=>item.id===first.id)?.read,true);
    await pool.query("UPDATE dispatch_automation_jobs SET version=3,lease=NULL WHERE id='job'");
    const replaced = (await inbox('admin')).find(item=>item.kind==='admin-artwork')!;
    assert.equal(replaced.alertType,'revision-ready'); assert.notEqual(replaced.key,first.key); assert.equal(replaced.read,false);
    await pool.query("INSERT INTO dispatch_automation_review_messages (job_id,review_version,reviewer_id,note,attachments,created_at) VALUES ('job',3,'admin','内部意见','[]',UTC_TIMESTAMP(3))");
    await pool.query("UPDATE dispatch_automation_jobs SET status='queued',version=4 WHERE id='job'");
    const returned = (await inbox('admin')).filter(item=>item.kind==='admin-artwork');
    assert.equal(returned.length,1); assert.equal(returned[0].read,true); assert.equal(returned[0].actionable,false); assert.equal(returned[0].handled,true);
    assert.ok(!(await inbox('admin',true)).some(item => item.kind === 'admin-artwork'));
    await pool.query("UPDATE dispatch_automation_jobs SET status='review',version=6,lease='lease2' WHERE id='job'");
    const revision = (await inbox('admin')).filter(item=>item.kind==='admin-artwork');
    assert.equal(revision.length,2); assert.equal(revision.filter(item=>item.alertType==='revision-ready' && item.actionable && !item.read).length,1);
    const colleagueRevision = (await inbox('second-admin')).filter(item => item.kind === 'admin-artwork');
    assert.deepEqual(colleagueRevision.filter(item => !item.read).map(item => item.alertType), ['revision-ready']);
    await pool.query("UPDATE dispatch_automation_jobs SET status='failed',version=7 WHERE id='job'");
    assert.ok((await inbox('admin')).some(item=>item.alertType==='review-failed'));
    const artist = await inbox('designer');
    assert.ok(artist.some(item=>item.alertType==='design-due' && item.orderId==='work' && item.deadline==='2026-11-01T13:00:00.000Z'));
    assert.ok(!artist.some(item=>item.pendingClaim), '画师只收到已指派订单的制作提醒');
    assert.ok((await inbox('admin')).some(item=>item.pendingClaim && item.actionLabel==='指派画师' && item.deadline==='2026-11-01T05:00:00.000Z'));
    assert.ok(!artist.some(item=>item.kind==='admin-artwork' || item.alertType==='chat'));
    await pool.query("INSERT INTO support_tickets(id,user_id,type,title,description,handled_by,admin_note,status) VALUES ('support-case','buyer','other','测试问题','需要帮助','admin','已经处理','resolved')");
    const personalTickets = await import("@/app/api/support/tickets/route");
    const support = (await (await personalTickets.GET(request("buyer"))).json()).data.find((item:{id:string})=>item.id==="support-case");
    assert.equal(support.adminNote,"已经处理");
    assert.ok(!("handledBy" in support));
    const adminTickets = await import("@/app/api/admin/support-tickets/route");
    const adminSupport = (await (await adminTickets.GET(request("admin"))).json()).data.find((item:{id:string})=>item.id==="support-case");
    assert.equal(adminSupport.handlerName,"审核甲");
    const buyer = await inbox('buyer');
    assert.equal(buyer.find(item=>item.id==="support-support-case")?.description,"客服回复：已经处理");
    assert.ok(!JSON.stringify(buyer).includes("审核甲"));
    assert.ok(!buyer.some(item=>item.kind==='admin-artwork' || item.pendingClaim));
    assert.ok(buyer.some(item=>item.orderId==='work' && item.title==='画师已接单' && !item.actionable));
    assert.ok(buyer.filter(item=>item.alertType==='chat' && !item.read).length===31);
    await pool.query("INSERT INTO dispatch_automation_approvals (order_id,review_version,delivery_version,reviewer_id,approved_at,effect_key) VALUES ('work',9,0,'admin',UTC_TIMESTAMP(3),'private-key')");
    await pool.query("UPDATE dispatch_automation_jobs SET status='approved',version=9 WHERE id='job'");
    await pool.query("UPDATE dispatch_orders SET status='delivered',delivered_at=UTC_TIMESTAMP(),updated_at=UTC_TIMESTAMP() WHERE id='work'");
    const approved = (await inbox('admin')).filter(item=>item.kind==='admin-artwork');
    assert.equal(approved.length,2); assert.ok(approved.every(item=>item.handled && item.read && !item.actionable));
    assert.ok(!(await inbox('admin',true)).some(item => item.kind === 'admin-artwork'));
    const colleague = await inbox('second-admin');
    const history = colleague.filter(item => item.kind === 'admin-artwork');
    assert.equal(history.length, 2);
    assert.ok(history.every(item => item.handled && item.read && !item.actionable));
    assert.ok(colleague.some(item => item.chat?.messageId === 'question' && !item.read));
    assert.ok((await inbox('buyer')).some(item=>item.alertType==='delivery-ready' && item.orderId==='work' && item.actionable));
    const context = { params: Promise.resolve({id:"work"}) };
    async function send(actor: string, body: object) {
      const req = new NextRequest("http://localhost/api/dispatch/orders/work/revision", {
        method: "POST", body: JSON.stringify({clientId:randomUUID(), ...body}),
      });
      req.cookies.set("user", createAuthCookieValue({id:actor}));
      assert.equal((await sendRevision(req, context)).status, 200);
    }
    const intakeForWork = async () => (await inbox("staff")).find(item => item.orderId === "work" && item.status === "待接待");
    const buyerActions = async () => (await inbox("buyer")).filter(item => item.orderId === "work" && item.actionable);
    await send("buyer", {newTicket:true, description:"第一张工单"});
    const firstTicket = await intakeForWork();
    assert.ok(firstTicket?.actionable && !firstTicket.read && firstTicket.title.includes("1 张"));
    assert.equal((await PATCH(request("staff",[firstTicket.key]))).status,200);
    assert.ok((await intakeForWork())?.read);
    assert.deepEqual(await buyerActions(), []);
    await send("buyer", {newTicket:true, description:"第二张工单"});
    const secondTicket = await intakeForWork();
    assert.ok(secondTicket?.actionable && !secondTicket.read && secondTicket.title.includes("2 张"));
    await send("staff", {resolvesTicket:2, quotedTicket:2, description:"第二个问题已说明"});
    assert.match((await intakeForWork())!.title, /1 张/);
    assert.deepEqual(await buyerActions(), []);
    await send("staff", {resolvesTicket:1, quotedTicket:1, description:"第一个问题已说明"});
    assert.equal(await intakeForWork(), undefined);
    const ready = await buyerActions();
    assert.deepEqual(ready.map(item => item.actionLabel), ["确认交付"]);
    assert.equal((await PATCH(request("buyer",[ready[0].key]))).status,200);
    assert.ok((await buyerActions())[0].read);
    assert.ok(await dispatchOrderManager.confirm("work", "buyer", 0));
    assert.deepEqual(await buyerActions(), []);

    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,reviewer_id,designer_user_id)
      VALUES ('pre','DP-pre','buyer','制作沟通','test','测试',24,'in_progress','staff','designer')`);
    const requestMessage = (actor: string, description: string, fields: object = {}) => {
      const req = new NextRequest("http://localhost/api/dispatch/orders/pre/revision", {method:"POST",
        body: JSON.stringify({clientId:description, description, ...fields})});
      req.cookies.set("user", createAuthCookieValue({id:actor}));
      return sendRevision(req, {params:Promise.resolve({id:"pre"})});
    };
    assert.equal((await requestMessage("buyer","first")).status,409);
    assert.equal((await requestMessage("colleague","first")).status,403);
    assert.equal((await requestMessage("designer","first")).status,403);
    const start = await requestMessage("staff","question");
    assert.equal(start.status,200);
    const prompt = (await start.json()).data.messages[0];
    assert.equal(prompt.beforeDelivery,true);
    assert.equal((await requestMessage("buyer","ticket",{newTicket:true})).status,409);
    assert.equal((await requestMessage("staff","resolve",{resolvesTicket:1})).status,409);
    assert.equal((await requestMessage("buyer","quote",{quotedTicket:1})).status,409);
    const reply = (await (await requestMessage("buyer","answer")).json()).data;
    assert.equal(reply.canApply,false);
    assert.equal(reply.messages.length,2);
    assert.equal(reply.messages[0].sender.name,"客服");
    const notices = async (actor:string) => (await inbox(actor)).filter(item=>item.orderId==="pre" && item.alertType==="chat");
    const [question] = await notices("buyer");
    assert.equal(question.chat?.messageId,prompt.id);
    assert.equal(question.title,"订单沟通新消息");
    assert.equal((await PATCH(request("buyer",[question.key]))).status,200);
    assert.equal((await notices("buyer"))[0].read,true);
    assert.ok(!(await inbox('buyer',true)).some(item => item.key === question.key));
    assert.ok((await inbox('staff',true)).some(item => item.chat?.messageId === reply.messages[1].id));
    assert.equal((await notices("staff"))[0].chat?.messageId,reply.messages[1].id);
    assert.equal((await notices("admin")).length,1);
    assert.equal((await notices("colleague")).length,0);
    assert.equal((await notices("designer")).length,0);
    const {GET:listOrders} = await import("@/app/api/dispatch/orders/route");
    const listOrder = async (actor = "buyer", view = "mine") => {
      const req = new NextRequest("http://localhost/api/dispatch/orders?view=" + view + "&order=pre");
      req.cookies.set("user",createAuthCookieValue({id:actor}));
      return (await (await listOrders(req)).json()).data.find((order:{id:string})=>order.id==="pre");
    };
    assert.equal((await listOrder()).hasOrderConversation,true);
    assert.equal((await listOrder("designer","accepted")).hasOrderConversation,undefined);
    await pool.query("UPDATE dispatch_orders SET status='delivered',delivered_at=UTC_TIMESTAMP() WHERE id='pre'");
    assert.equal((await listOrder()).hasAfterSale,false);
    assert.ok((await dispatchOrderManager.list({group:"review"})).some(row=>row.id==="pre"));
    const {GET:readThread} = await import("@/app/api/dispatch/orders/[id]/revision/route");
    const thread = (await (await readThread(request("buyer"),{params:Promise.resolve({id:"pre"})})).json()).data;
    assert.deepEqual(thread.timeline.map((event:{kind:string})=>event.kind),["message","message","delivery"]);
    assert.equal(thread.timeline[1].version,null);
    const ticket = (await (await requestMessage("buyer","revision",{newTicket:true})).json()).data;
    assert.equal(ticket.messages.at(-1).ticketNo,1);
    assert.equal((await listOrder()).hasAfterSale,true);

    const decisions = Array.from({length:100}, (_, i) => ['job', 100 + i, 'admin', '退改', '[]', '2026-11-01 05:00:00']);
    await pool.query('INSERT INTO dispatch_automation_review_messages(job_id,review_version,reviewer_id,note,attachments,created_at) VALUES ?', [decisions]);
    const historyBody = await (await GET(request('admin'))).text();
    const activeResponse = await GET(request('admin', undefined, true));
    const activeBody = await activeResponse.text();
    const allItems: InboxItem[] = JSON.parse(historyBody).data.items;
    const activeItems: InboxItem[] = JSON.parse(activeBody).data.items;
    assert.equal(allItems.filter(item => item.handled).length, 100);
    assert.deepEqual(activeItems, allItems.filter(item => !item.handled && (!item.read || item.actionable)));
    const conditionalActive = request('admin', undefined, true);
    conditionalActive.headers.set('if-none-match', activeResponse.headers.get('etag')!);
    assert.equal((await GET(conditionalActive)).status, 304);
    t.diagnostic(`Admin history vs active inbox: ${allItems.length} vs ${activeItems.length} events, ${Buffer.byteLength(historyBody)} vs ${Buffer.byteLength(activeBody)} uncompressed bytes`);

  } finally {
    await (await getMysqlPool()).end();
    if (original===undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL=original;
    await root.query("DROP DATABASE IF EXISTS "+database);
    await root.end();
  }
});
