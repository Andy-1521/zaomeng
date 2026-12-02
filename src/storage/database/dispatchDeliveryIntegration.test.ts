import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { dispatchOrderManager } from "./dispatchOrderManager";
import { getMysqlPool } from "./client";
import { requestAfterSaleWork, submitManualAfterSaleDraft,readAfterSaleWork } from "./dispatchAfterSaleWork";
import { dispatchAutomation } from "./dispatchAutomation";
import { initializeDatabase } from "./init-db";
import { GET as orders } from "@/app/api/dispatch/orders/route";
import { GET as notifications, PATCH as markRead } from "@/app/api/notifications/route";
import { GET as conversation, POST as message } from "@/app/api/dispatch/orders/[id]/revision/route";
import { POST as deliver } from "@/app/api/dispatch/orders/[id]/deliver/route";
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
    await pool.query("INSERT INTO users(id,username,is_reviewer,password) VALUES ('reviewer','接待员',1,'fixture')");
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,hollow,delivery_hours,
      designer_user_id,designer_name,status,comparison_image_url,source_file_key,delivered_at)
      VALUES ('order','DPTEST','buyer','测试','test','菲林壳',0,24,'artist','画师','delivered','old-image','private-old',UTC_TIMESTAMP())`);
    assert.equal((await group("review"))[0].revisionCount, 0);
    await chat("buyer", "请改色");
    assert.equal((await group("aftersale")).length, 1);
    const revision = { comparisonImageUrl: "new-image", sourceFileKey: null, clientId: "r1" };
    const write = (submission: typeof revision | { comparisonImageUrl: null; sourceFileKey: string; clientId: string }) =>
      dispatchOrderManager.deliver("order", "artist", "画师", submission);
    const outsider = await deliver(request("other", "/api/dispatch/orders/order/deliver", { sourceFileKey: "dispatch-source/other/test.psd" }), context);
    assert.equal(outsider.status, 403);
    const blocked = await source(request("buyer", "/api/dispatch/orders/order/source"), context);
    assert.equal(blocked.status, 403);
    await assert.rejects(write(revision),/内部工单/);
    const staff={id:"reviewer",username:"审核员",isAdmin:false,isDesigner:false,isReviewer:true};
    const artist={id:"artist",username:"画师",isAdmin:false,isDesigner:true};
    const identity=()=>({clientId:randomUUID(),fingerprint:randomUUID()});
    async function reviewAndRelease(base:number) {
      const issue=identity(), content=identity();
      let uploaded=0;
      const post=()=>requestAfterSaleWork("order",staff,base,"接待已确认要求",issue,async()=>[]);
      const [one,two]=await Promise.all([post(),post()]);
      assert.equal(one.jobId,two.jobId); assert.equal(one.route,"manual");
      await assert.rejects(requestAfterSaleWork("order",staff,base,"其他提交",identity(),async()=>[]),/已有内部制作/);
      assert.equal(await dispatchOrderManager.confirm("order","buyer"),null);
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
    assert.deepEqual(review.deliveryVersions.map((v: {comparisonImageUrl: string}) => v.comparisonImageUrl), ["old-image","/api/dispatch/orders/order/approved-effect?version=1"]);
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
    const receipt = await markRead(request("buyer", "/api/notifications", {keys:[revisionNotices[0].key]}));
    assert.equal(receipt.status, 200);
    const seen = (await (await notifications(request("buyer", "/api/notifications"))).json()).data.items;
    assert.equal(seen.find((n: {key:string}) => n.key === revisionNotices[0].key).read, true);
    assert.equal(seen.find((n: {key:string}) => n.key === revisionNotices[1].key).read, false);
    await dispatchOrderManager.confirm("order", "buyer");
    assert.equal((await group("completed"))[0].revisionAwaitingReview, false);
    for (const role of ["buyer","reviewer"]) {
      const record = await conversation(request(role,"/api/dispatch/orders/order/revision"),context);
      assert.equal(record.status,200);
      const {data} = await record.json();
      assert.equal(data.canSend,false);
      assert.ok(data.messages.length >= 2);
      assert.deepEqual(data.timeline.filter((event:{kind:string})=>event.kind==="delivery").map((event:{version:number})=>event.version),[0,1,2]);
      assert.equal(data.timeline.at(-1).kind,"receipt");
    }
    await assert.rejects(write(revision),/审核/);
  } finally {
    await (await getMysqlPool()).end();
    if (originalUrl === undefined) delete process.env.MYSQL_URL;
    else process.env.MYSQL_URL = originalUrl;
    await root.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await root.end();
  }
});
