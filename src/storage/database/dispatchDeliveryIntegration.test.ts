import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { dispatchOrderManager } from "./dispatchOrderManager";
import { getMysqlPool } from "./client";
import { listBuyerDeliveries } from './dispatchPushEvents';
import { requestAfterSaleWork, submitManualAfterSaleDraft,readAfterSaleWork } from "./dispatchAfterSaleWork";
import { buyerTicketMessages } from '@/lib/dispatchTicketMessages';
import { dispatchAutomation } from "./dispatchAutomation";
import { initializeDatabase } from "./init-db";
import { GET as orders } from "@/app/api/dispatch/orders/route";
import { GET as notifications, PATCH as markRead } from "@/app/api/notifications/route";
import { GET as conversation, POST as message } from "@/app/api/dispatch/orders/[id]/revision/route";
import { POST as deliver } from "@/app/api/dispatch/orders/[id]/deliver/route";
import { POST as confirm } from "@/app/api/dispatch/orders/[id]/confirm/route";
import { GET as source } from "@/app/api/dispatch/orders/[id]/source/route";

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("MySQL delivery versions, retries, permissions, group transitions and buyer notifications", { skip: !socketPath }, async () => {
  const database = "dispatch_revision_test_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({ socketPath, user: "root" });
  const originalUrl = process.env.MYSQL_URL;
  const context = { params: Promise.resolve({ id: "order" }) };
  function request(user: string, path: string, body?: object) {
    const req = new NextRequest("http://localhost" + path, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined });
    req.cookies.set("user", createAuthCookieValue({ id: user }));
    return req;
  }
  async function group(name: string) {
    const response = await orders(request("buyer", "/api/dispatch/orders?group=" + name));
    assert.equal(response.status, 200);
    return (await response.json()).data;
  }
  async function chat(sender: string, description: string) {
    const response = await message(request(sender, "/api/dispatch/orders/order/revision", { description }), context);
    assert.equal(response.status, 200);
  }
  try {
    await root.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    process.env.MYSQL_URL = `mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`;
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,is_designer,password) VALUES ('buyer','买家',0,'fixture'),('artist','画师',1,'fixture'),('other','其他',1,'fixture')");
    await pool.query("INSERT INTO users(id,username,is_admin,password) VALUES ('reviewer','接待员',1,'fixture')");
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,hollow,delivery_hours,
      designer_user_id,designer_name,status,comparison_image_url,source_file_key,delivered_at)
      VALUES ('order','DPTEST','buyer','测试','test','菲林壳',0,24,'artist','画师','delivered','old-image','private-old',UTC_TIMESTAMP())`);
    assert.equal((await group("review"))[0].revisionCount, 0);
    await chat("buyer", "请改色");
    const chatFixtureImage = "/assets/logo.png";
    const conversationPath = "/api/dispatch/orders/order/revision";
    await pool.query("INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,created_at) VALUES (?,?,?,?,?,?,UTC_TIMESTAMP())",
      ["staff-image","order","reviewer","admin","效果示例",JSON.stringify([{name:"效果.png", url:chatFixtureImage, size:1024}])]);
    const guarded = await (await conversation(request("buyer", conversationPath), context)).json();
    const protectedUrl = guarded.data.messages.find((m:{id:string}) => m.id === "staff-image").attachments[0].url;
    assert.equal(protectedUrl, conversationPath + "?attachment=staff-image&index=0");
    assert.equal(guarded.data.timeline.find((e:{kind:string}) => e.kind === "delivery").image, "/api/dispatch/orders/order/delivery-image?version=0");
    const publicPreview = await conversation(request("buyer", protectedUrl), context);
    assert.equal(publicPreview.status,200);
    assert.equal(publicPreview.headers.get("content-type"),"image/webp");
    assert.equal((await conversation(request("other",protectedUrl),context)).status,403);
    assert.equal((await group("aftersale")).length, 1);
    const revision = { comparisonImageUrl: "new-image", sourceFileKey: null, clientId: "r1" };
    const write = (submission: typeof revision | { comparisonImageUrl: null; sourceFileKey: string; clientId: string }) =>
      dispatchOrderManager.deliver("order", "artist", "画师", submission);
    const outsider = await deliver(request("other", "/api/dispatch/orders/order/deliver", { sourceFileKey: "dispatch-source/other/test.psd" }), context);
    assert.equal(outsider.status, 403);
    const blocked = await source(request("buyer", "/api/dispatch/orders/order/source"), context);
    assert.equal(blocked.status, 403);
    await assert.rejects(write(revision),/内部工单/);
    const staff={id:"reviewer",username:"审核员",isAdmin:true,isDesigner:false,isReviewer:false};
    const artist={id:"artist",username:"画师",isAdmin:false,isDesigner:true};
    const identity=()=>({clientId:randomUUID(),fingerprint:randomUUID()});
    async function reviewAndRelease(base:number) {
      const issue=identity(), content=identity();
      let uploaded=0;
      const post=()=>requestAfterSaleWork("order",staff,base,"接待已确认要求",issue,async()=>[]);
      const [one,two]=await Promise.all([post(),post()]);
      assert.equal(one.jobId,two.jobId); assert.equal(one.route,"manual");
      await assert.rejects(requestAfterSaleWork("order",staff,base,"其他提交",identity(),async()=>[]),/已有内部制作/);
      assert.equal(await dispatchOrderManager.confirm("order","buyer",base),null);
      const detail=await readAfterSaleWork("order",artist);
      assert.equal(detail.manualTask?.note,"接待已确认要求");
      const old=(await dispatchOrderManager.getById("order"))!.comparisonImageUrl;
      const upload=async(jobId:string)=>{
        uploaded++;
        return {effectKey:`dispatch-review/${jobId}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${jobId}/psd-${randomUUID()}.psd`};
      };
      const send=()=>submitManualAfterSaleDraft("order",artist,detail.manualTask!.version,content,upload);
      const [draft,duplicate]=await Promise.all([send(),send()]);
      assert.equal(draft.version,duplicate.version); assert.equal(uploaded,1);
      assert.equal((await dispatchOrderManager.getById("order"))!.comparisonImageUrl,old);
      await assert.rejects(submitManualAfterSaleDraft("order",{...artist,id:"other"},detail.manualTask!.version,content,upload),/没有权限|原接单/);
      await dispatchAutomation.decide(one.jobId,draft.version,"approve",undefined,undefined,staff.id);
    }
    await reviewAndRelease(0);
    const [review] = await group("review");
    assert.equal(review.revisionCount, 1);
    assert.equal(review.revisionAwaitingReview, true);
    assert.deepEqual(review.deliveryVersions.map((v: {comparisonImageUrl: string}) => v.comparisonImageUrl), ["/api/dispatch/orders/order/delivery-image?version=0","/api/dispatch/orders/order/approved-effect?version=1"]);
    assert.ok(!JSON.stringify(review).includes("private-old"));
    assert.equal((await group("aftersale")).length, 0);
    await chat("reviewer", "修改完成");
    assert.equal((await group("review")).length, 1);
    await chat("buyer", "请提供新版源文件");
    assert.equal((await group("aftersale"))[0].revisionAwaitingReview, false);
    assert.equal((await group("review")).length, 0);
    await reviewAndRelease(1);
    const [psd] = await group("review");
    assert.equal(psd.revisionCount, 2);
    assert.deepEqual(psd.deliveryVersions.slice(1).map((v: {comparisonImageUrl: string}) => v.comparisonImageUrl), ["/api/dispatch/orders/order/approved-effect?version=1","/api/dispatch/orders/order/approved-effect?version=2"]);
    for (const [user, expected] of [["buyer", 2], ["artist", 0], ["other", 0]] as const) {
      const feed = await notifications(request(user, "/api/notifications"));
      assert.equal(feed.status, 200);
      assert.equal((await feed.json()).data.items.filter((n: {id: string}) => n.id.startsWith("dispatch-delivery-")).length, expected);
    }
    const inbox = (await (await notifications(request("buyer", "/api/notifications"))).json()).data.items;
    assert.equal(inbox.filter((n: {id: string}) => n.id === "dispatch-order").length, 0);
    const revisionNotices = inbox.filter((n: {id: string}) => n.id.startsWith("dispatch-delivery-"));
    // A newer revision retires the old inbox action, not its distinct delivery event.
    assert.equal(revisionNotices[0].read, false);
    assert.equal(revisionNotices[1].handled, true);
    assert.equal(revisionNotices[1].read, true);
    const deliveries = await listBuyerDeliveries(['buyer','artist','other'],0);
    assert.deepEqual([...deliveries.keys()], ['buyer']);
    assert.deepEqual(deliveries.get('buyer')?.map(e=>e.id), ['delivery:order:1','delivery:order:2']);
    const receipt = await markRead(request("buyer", "/api/notifications", {keys:[revisionNotices[0].key]}));
    assert.equal(receipt.status, 200);
    const seen = (await (await notifications(request("buyer", "/api/notifications"))).json()).data.items;
    assert.equal(seen.find((n: {key:string}) => n.key === revisionNotices[0].key).read, true);
    assert.equal(seen.find((n: {key:string}) => n.key === revisionNotices[1].key).read, true);
    assert.deepEqual(await listBuyerDeliveries(['buyer'],0),deliveries);
    await dispatchOrderManager.confirm("order", "buyer", 2);
    assert.equal((await group("completed"))[0].revisionAwaitingReview, false);
    for (const role of ["buyer","reviewer"]) {
      const record = await conversation(request(role,"/api/dispatch/orders/order/revision"),context);
      assert.equal(record.status,200);
      const {data} = await record.json();
      assert.equal(data.canSend,true);
      assert.ok(data.messages.length >= 2);
      assert.deepEqual(data.timeline.filter((event:{kind:string})=>event.kind==="delivery").map((event:{version:number})=>event.version),[0,1,2]);
      assert.equal(data.timeline.at(-1).kind,"receipt");
    }
    await assert.rejects(write(revision),/审核/);

    // A single conversation can have overlapping applications, each with its own disposition.
    const caseId = "numbered";
    const caseContext = {params: Promise.resolve({id:caseId})};
    const path = "/api/dispatch/orders/numbered/revision";
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,hollow,delivery_hours,
      designer_user_id,designer_name,status,comparison_image_url,delivered_at)
      VALUES ('numbered','DPNUM','buyer','并行售后','test','菲林壳',0,24,'artist','画师','delivered','original',UTC_TIMESTAMP())`);
    const post = (user:string, body:object) => message(request(user,path,body), caseContext);
    const application = {description:"调整颜色",newTicket:true,clientId:randomUUID()};
    for (const response of await Promise.all([post("buyer",application),post("buyer",application)])) {
      assert.equal(response.status,200);
      assert.deepEqual((await response.json()).data.messages.map((m:{ticketNo:number})=>m.ticketNo),[1]);
    }
    assert.equal((await post("buyer",{...application,description:"重复标识"})).status,409);
    assert.equal((await post("reviewer",{...application,clientId:randomUUID()})).status,403);
    assert.equal((await post("artist",{description:"回复"})).status,403);
    assert.equal(await dispatchOrderManager.confirm(caseId,"buyer",0),null);
    const ticketBrief = async (ticketNo:number) => {
      const {data} = await (await conversation(request('reviewer',path),caseContext)).json();
      return {ticketNo,buyerMessageId:buyerTicketMessages(data.messages,ticketNo).at(-1)!.id};
    };
    const firstBrief = await ticketBrief(1);
    await assert.rejects(requestAfterSaleWork(caseId,staff,0,"",identity(),async()=>[],firstBrief,async()=>{
      throw new Error("模拟稿件上传失败");
    }),/模拟稿件上传失败/);
    assert.equal((await readAfterSaleWork(caseId,staff)).eligible,true);
    const first = await requestAfterSaleWork(caseId,staff,0,"第一张工单的内部说明",identity(),async()=>[],firstBrief);
    assert.equal(await dispatchOrderManager.confirm(caseId,"buyer",0),null);
    const more = await Promise.all(["调整边缘","咨询格式"].map(description=>post("buyer",{description,newTicket:true,clientId:randomUUID()})));
    assert.deepEqual(more.map(r=>r.status),[200,200]);
    assert.equal((await post("buyer",{description:"补充要求",quotedTicket:99})).status,400);
    for (const sender of ["reviewer","buyer"]) assert.equal((await post(sender,{description:"引用原申请",quotedTicket:2})).status,200);
    const resolution={description:"格式已说明",clientId:randomUUID(),resolvesTicket:3,quotedTicket:3,buyerMessageId:(await ticketBrief(3)).buyerMessageId};
    assert.equal((await post("buyer",resolution)).status,403);
    assert.equal((await post("reviewer",{...resolution,quotedTicket:2})).status,400);
    assert.equal((await post("reviewer",{...resolution,resolvesTicket:1,quotedTicket:1})).status,409);
    async function approveNumbered(previousTicketDraft?: number) {
      const {manualTask} = await readAfterSaleWork(caseId,artist);
      const draft = await submitManualAfterSaleDraft(caseId,artist,manualTask!.version,identity(),async jobId=>({
        effectKey:`dispatch-review/${jobId}/effect-${randomUUID()}.png`,psdKey:`dispatch-review/${jobId}/psd-${randomUUID()}.psd`,
      }));
      if (previousTicketDraft !== undefined) {
        await assert.rejects(dispatchAutomation.decide(first.jobId,draft.version,"approve",undefined,undefined,staff.id,[],previousTicketDraft),
          {status:409, message:/本次修稿/});
        const {data} = await (await conversation(request("buyer",path),caseContext)).json();
        assert.equal(data.messages.find((m:{ticketNo:number})=>m.ticketNo===2).ticketState,"working");
        assert.deepEqual(data.timeline.filter((e:{kind:string})=>e.kind==="delivery").map((e:{version:number})=>e.version),[0,1]);
      }
      const {data:thread} = await (await conversation(request('reviewer',path),caseContext)).json();
      const {ticketNo} = thread.workingTask;
      const seen = thread.messages.findLast((m:{role:string;ticketNo?:number;quotedTicket?:number}) =>
        m.role === 'buyer' && (m.quotedTicket ?? m.ticketNo) === ticketNo);
      const approve = () => dispatchAutomation.decide(first.jobId,draft.version,"approve",undefined,undefined,staff.id,[],draft.version,undefined,seen.id);
      const [released, replayed] = await Promise.all([approve(),approve()]);
      assert.deepEqual(released,replayed);
      return draft.version;
    }
    const firstTicketDraft = await approveNumbered();
    assert.equal(await dispatchOrderManager.confirm(caseId,"buyer",1),null);
    assert.ok((await group("aftersale")).some((o:{id:string;hasOpenTickets:boolean})=>o.id===caseId && o.hasOpenTickets));
    const staffFeed = await notifications(request("reviewer","/api/notifications"));
    assert.ok((await staffFeed.json()).data.items.some((n:{orderId:string;title:string})=>n.orderId===caseId && n.title.includes("2 张")));
    for (let i=0;i<2;i++) assert.equal((await post("reviewer",resolution)).status,200);
    // Release the second case even though there have been no buyer messages since the first release.
    await requestAfterSaleWork(caseId,staff,1,"第二张工单的内部说明",identity(),async()=>[],await ticketBrief(2));
    await approveNumbered(firstTicketDraft);
    assert.equal((await post("buyer",{description:"谢谢",quotedTicket:1})).status,200);
    assert.equal((await readAfterSaleWork(caseId,staff)).eligible,false);
    await assert.rejects(requestAfterSaleWork(caseId,staff,2,"不应产生修稿",identity(),async()=>[]),/没有待处理工单/);
    const confirmPath = "/api/dispatch/orders/numbered/confirm";
    const confirmVersion = (deliveryVersion:number) => confirm(request("buyer",confirmPath,{deliveryVersion}),caseContext);
    assert.equal((await confirm(request("buyer",confirmPath,{}),caseContext)).status,409);
    assert.equal((await confirmVersion(-1)).status,400);
    assert.equal((await confirmVersion(1)).status,409);
    assert.equal((await dispatchOrderManager.getById(caseId))?.status,"delivered");
    assert.equal((await confirmVersion(2)).status,200);
    for (const sender of ["buyer","reviewer"]) {
      const record = await conversation(request(sender,path),caseContext);
      const {data} = await record.json();
      assert.equal(data.canSend,true);
      assert.deepEqual(data.messages.filter((m:{ticketNo:number})=>m.ticketNo).map((m:{ticketNo:number;ticketState:string;ticketDelivery:number|null})=>
        [m.ticketNo,m.ticketState,m.ticketDelivery]),[[1,"resolved",1],[2,"resolved",2],[3,"resolved",null]]);
      assert.equal(data.messages.filter((m:{quotedTicket:number})=>m.quotedTicket===2).length,2);
      assert.equal(data.messages.filter((m:{resolvesTicket:number})=>m.resolvesTicket===3).length,1);
      assert.equal(data.timeline.at(-1).kind,"receipt");
      assert.ok(!JSON.stringify(data).includes("内部说明"));
    }
    const receivedAt = (await dispatchOrderManager.getById(caseId))!.confirmedAt;
    const walletEntries = async () => (await pool.query<mysql.RowDataPacket[]>(
      "SELECT user_id,kind,reference_id,ordinary_delta,vip_delta FROM diamond_entries ORDER BY user_id,kind,reference_id"))[0];
    const paid = await walletEntries();
    for (const ticketNo of [4,5]) {
      const submitted = await post("buyer",{newTicket:true,description:"收货后申请 " + ticketNo,clientId:randomUUID()});
      assert.equal(submitted.status,200);
      const {data} = await submitted.json();
      assert.ok((await group("aftersale")).some((o:{id:string})=>o.id===caseId));
      assert.ok(!(await group("completed")).some((o:{id:string})=>o.id===caseId));
      const ticket = data.messages.at(-1);
      assert.equal(ticket.ticketNo,ticketNo);
      const intake = (await (await notifications(request("reviewer","/api/notifications"))).json()).data.items;
      assert.ok(intake.some((n:{orderId:string;status:string})=>n.orderId===caseId && n.status==="待接待"));
      await requestAfterSaleWork(caseId,staff,ticketNo-2,"需要调整",identity(),async()=>[],{ticketNo,buyerMessageId:ticket.id});
      await approveNumbered();
      const order = (await dispatchOrderManager.getById(caseId))!;
      assert.equal(order.status,"completed");
      assert.equal(order.confirmedAt,receivedAt);
      assert.ok((await group("completed")).some((o:{id:string})=>o.id===caseId));
      assert.equal((await confirmVersion(ticketNo-1)).status,409);
      const record = (await (await conversation(request("buyer",path),caseContext)).json()).data;
      assert.equal(record.messages.find((m:{ticketNo:number})=>m.ticketNo===ticketNo).ticketDelivery,ticketNo-1);
      assert.ok(record.timeline.findIndex((e:{kind:string})=>e.kind==="receipt") <
        record.timeline.findIndex((e:{id:string})=>e.id===ticket.id));
      const feed = (await (await notifications(request("buyer","/api/notifications"))).json()).data.items;
      const notice = feed.find((n:{id:string})=>n.id===`dispatch-delivery-${caseId}-${ticketNo-1}`);
      const target = new URL(notice.href,"http://localhost");
      assert.equal(target.pathname,"/dispatch");
      assert.equal(target.searchParams.get("view"),"mine");
      assert.equal(target.searchParams.get("order"),caseId);
      assert.equal(target.searchParams.get("message"),ticket.id);
      assert.equal(target.searchParams.has("chat"),false);
      assert.ok(!notice.reviewDelivery);
    }
    assert.equal((await post("buyer",{newTicket:true,description:"格式咨询",clientId:randomUUID()})).status,200);
    const answer = {quotedTicket:6,resolvesTicket:6,description:"已说明 PSD 兼容设置",clientId:randomUUID(),buyerMessageId:(await ticketBrief(6)).buyerMessageId};
    const [solved,retry] = await Promise.all([post("reviewer",answer),post("reviewer",answer)]);
    assert.deepEqual([solved.status,retry.status],[200,200]);
    const resolved = (await solved.json()).data.messages;
    assert.equal(resolved.find((m:{ticketNo:number})=>m.ticketNo===6).ticketState,"resolved");
    assert.equal(resolved.filter((m:{resolvesTicket:number})=>m.resolvesTicket===6).length,1);
    assert.deepEqual(await walletEntries(),paid);
  } finally {
    await (await getMysqlPool()).end();
    if (originalUrl === undefined) delete process.env.MYSQL_URL;
    else process.env.MYSQL_URL = originalUrl;
    await root.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await root.end();
  }
});
