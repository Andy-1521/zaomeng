import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { getMysqlPool } from "./client";
import { initializeArtworkDraftArchive, initializeDatabase } from "./init-db";
import { dispatchAutomation as jobs, inDispatchClaimHours } from "./dispatchAutomation";
import { dispatchOrderManager as orders } from "./dispatchOrderManager";
import { requestAfterSaleWork } from "./dispatchAfterSaleWork";
import { databaseRevisionConversation } from "./dispatchRevisionManager";

test("Shanghai claim hours support daytime, overnight and all-day windows", () => {
  for (const [hour, expected] of [[22,true],[23,true],[0,true],[5,true],[6,false],[12,false]] as const) {
    assert.equal(inDispatchClaimHours(22, 6, hour), expected);
    assert.equal(inDispatchClaimHours(0, 0, hour), true);
  }
  assert.equal(inDispatchClaimHours(9, 18, 9), true);
  assert.equal(inDispatchClaimHours(9, 18, 18), false);
});

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("MySQL isolates drafts, leases and retries, and publishes exactly the reviewed version", { skip: !socketPath }, async () => {
  const database = "dispatch_automation_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({ socketPath, user: "root" });
  const original = { ...process.env };
  try {
    await root.query("CREATE DATABASE " + database);
    process.env.MYSQL_URL = "mysql://root@localhost/" + database + "?socketPath=" + encodeURIComponent(socketPath!);
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_designer) VALUES ('artist','测试画师','x',1),('buyer','买家','x',0)");
    await pool.query(`INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,created_at)
      VALUES ('urgent','1','buyer','急单','src','磁吸翻盖皮套',3,'pending_assignment',NULL,NOW()),
             ('human','2','buyer','人工','src','磁吸翻盖皮套',24,'in_progress','human',NOW()),
             ('old','3','buyer','过期','src','磁吸翻盖皮套',24,'pending_assignment',NULL,NOW() - INTERVAL 25 HOUR),
             ('self','4','artist','自己','src','磁吸翻盖皮套',24,'pending_assignment',NULL,NOW()),
             ('order','5','buyer','标准','src','磁吸翻盖皮套',24,'pending_assignment',NULL,NOW())`);
    await pool.query(`INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours)
      VALUES ('custom','6','buyer','自绘模板','src','磁吸翻盖皮套',JSON_OBJECT('key','custom.psd'),24),
             ('unknown','7','buyer','自定义材质','src','自定义',NULL,24),
             ('wrong','8','buyer','无效模板','src','磁吸翻盖皮套',JSON_OBJECT('id','unknown'),24)`);
    delete process.env.DISPATCH_AUTOMATION_DESIGNER_ID;
    await assert.rejects(jobs.claim());
    process.env.DISPATCH_AUTOMATION_DESIGNER_ID = "artist";
    const defaults = { enabled: true, startHour: 0, endHour: 0, capacity: 1, urgent9: false, urgent3: false };
    assert.deepEqual(await jobs.settings(), defaults);
    await pool.query(`INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,delivery_hours)
      VALUES ('second','s','buyer','标准2','s','磁吸翻盖皮套',24)`);
    await jobs.saveSettings({ ...defaults, enabled: false }, "admin");
    assert.equal(await jobs.claim(), null);
    const queue = await jobs.queueContact();
    assert.ok(queue.contactAt);
    assert.equal(queue.paused, true);
    assert.equal(queue.stale, false);
    await jobs.saveSettings(defaults, "admin");
    const claims = await Promise.all([jobs.claim(), jobs.claim(), jobs.claim()]);
    const claim = claims.find(Boolean)!;
    assert.equal(claim.order.id, "order");
    assert.equal(claims.filter(Boolean).length, 1);
    const { jobId } = claim;
    await jobs.saveSettings({ ...defaults, enabled: false }, "admin");
    await jobs.renew(jobId, claim.lease, "model");
    const model = await jobs.get(jobId);
    assert.equal(model?.workerStage, "model");
    assert.ok(model.workerProgressAt);
    await jobs.renew(jobId, claim.lease);
    assert.equal((await jobs.get(jobId))?.workerProgressAt, model.workerProgressAt);
    await jobs.saveSettings(defaults, "admin");
    await pool.query("UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE id=?", [jobId]);
    const newer = (await jobs.claim())!;
    assert.ok(newer.lease !== claim.lease);
    await assert.rejects(jobs.renew(jobId, claim.lease, "upload"));
    assert.equal((await jobs.get(jobId))?.workerStage, null);
    const expire = () => pool.query("UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE id=?", [jobId]);
    await expire();
    const third = (await jobs.claim())!;
    assert.equal(third.attempt, 3);
    await expire();
    assert.equal(await jobs.claim(), null);
    const interrupted = (await jobs.get(jobId))!;
    assert.equal(interrupted.status, "failed");
    await jobs.decide(jobId, interrupted.version, "retry");
    assert.ok(await jobs.claim());
    await expire();
    const recovered = (await jobs.claim())!;
    assert.ok(recovered.lease);
    await jobs.fail(jobId, recovered.lease, "测试错误");
    const failed = (await jobs.get(jobId))!;
    assert.equal(failed.status, "failed");
    await jobs.decide(jobId, failed.version, "retry");
    const [failures] = await pool.query<mysql.RowDataPacket[]>("SELECT reason,action, review_version FROM dispatch_artwork_failures WHERE job_id=? ORDER BY review_version",[jobId]);
    assert.deepEqual(failures.map(f=>[f.reason,f.action,f.review_version]),[
      ["制作端连续三次失联，请检查连接后重试","retry",interrupted.version],["测试错误","retry",failed.version],
    ]);
    const retried = (await jobs.claim())!;
    const draft = { effectKey: `dispatch-review/${jobId}/effect-${randomUUID()}.png`, psdKey: `dispatch-review/${jobId}/psd-${randomUUID()}.psd`, comparisonKey: `dispatch-review/${jobId}/comparison-${randomUUID()}.png` };
    await jobs.submit(jobId, retried.lease, draft);
    assert.equal((await orders.getById("order"))!.comparisonImageUrl, null);
    assert.equal(await jobs.approvedEffect("order", 0), null);
    await assert.rejects(orders.deliver("order", "artist", "测试画师", { comparisonImageUrl: "bypass", sourceFileKey: null }));
    const first = (await jobs.get(jobId))!;
    await jobs.decide(jobId, first.version, "revise", "保留镂空", undefined, "admin");
    await jobs.saveSettings({ ...defaults, enabled: false }, "admin");
    assert.equal(await jobs.claim(), null);
    await jobs.saveSettings(defaults, "admin");
    const revision = (await jobs.claim())!;
    assert.equal(revision.previousEffectKey, draft.effectKey);
    assert.match(revision.revisionNote, /保留镂空/);
    await jobs.submit(jobId, revision.lease, draft);
    await jobs.submit(jobId, revision.lease, draft);
    const review = (await jobs.get(jobId))!;
    assert.equal(review.round, 1);
    const archived = await jobs.draftHistory([jobId]);
    assert.deepEqual(archived.map(row => [row.draft.round,row.draft.fileVersion]), [[0,1],[1,1]]);
    assert.equal(archived[0].returnNote,"保留镂空");
    const effectKey = `dispatch-review/${jobId}/effect-${randomUUID()}.webp`;
    const replace = await jobs.decide(jobId, review.version, "replace", "", { effectKey });
    await assert.rejects(jobs.decide(jobId, review.version, "approve"));
    await Promise.all([jobs.decide(jobId, replace.version, "approve", undefined, undefined, "admin"), jobs.decide(jobId, replace.version, "approve", undefined, undefined, "admin")]);
    const [audits] = await pool.query<mysql.RowDataPacket[]>("SELECT reviewer_id, approved_at FROM dispatch_automation_approvals WHERE order_id='order'");
    assert.equal(audits.length, 1);
    assert.equal(audits[0].reviewer_id, "admin");
    assert.ok(audits[0].approved_at);
    assert.deepEqual(await jobs.approvedEffect("order", 0), { userId: "buyer", effectKey });
    assert.equal((await orders.getById("order"))!.comparisonImageUrl, "/api/dispatch/orders/order/approved-effect?version=0");
    const buyer = { id:"buyer", username:"买家", isDesigner:false, isAdmin:false };
    const support = {id:"admin",username:"审核员",isAdmin:false,isReviewer:true,isDesigner:false};
    const thread = () => databaseRevisionConversation("order", buyer);
    const submitWork = (base:number, requestId:string, note:string) => requestAfterSaleWork("order",support,base,note,
      {clientId:requestId,fingerprint:requestId},async()=>[]);
    const message = { description:"请调红色", attachments:[], clientId:"retry-safe" };
    await databaseRevisionConversation("order", buyer, message);
    assert.equal((await jobs.get(jobId))!.status,"approved");
    const attachment={name:"示意图",size:128,url:"https://example.test/red.webp"};
    await databaseRevisionConversation("order",buyer,{description:"",attachments:[attachment]});
    await databaseRevisionConversation("order",support,{description:"收到，两处一起核对",attachments:[]});
    const internal="内部：对照 PANTONE 色板";
    await submitWork(0,"support-one",internal);
    await submitWork(0,"support-one",internal);
    const afterSale = (await jobs.claim())!;
    assert.equal(afterSale.revisionNote, internal);
    await databaseRevisionConversation("order", buyer, message);
    const extra = await jobs.decide(jobId,afterSale.version,"supplement","画布下沿补齐",undefined,"admin");
    const brief = await jobs.workerBrief(jobId,afterSale.lease);
    assert.match(brief.note,/画布下沿补齐/);
    assert.equal(brief.version,extra.version);
    assert.equal((await jobs.submit(jobId,afterSale.lease,draft,afterSale.version)).status,"queued");
    const continuation = (await jobs.claim())!;
    assert.equal(continuation.previousPsdKey,draft.psdKey);
    await assert.rejects(jobs.workerBrief(jobId,afterSale.lease));
    await jobs.submit(jobId,continuation.lease,draft,continuation.version);
    assert.equal(await orders.confirm("order", "buyer"), null);
    assert.equal(await jobs.approvedEffect("order", 1), null);
    const prior = await thread();
    assert.deepEqual(prior.timeline.map(e => e.kind),["delivery","message","message","message"]);
    assert.deepEqual(prior.messages[1].attachments,[attachment]);
    assert.ok(!JSON.stringify(prior).includes(internal));
    const final = (await jobs.get(jobId))!;
    assert.equal(final.round,2);
    assert.deepEqual((await jobs.draftHistory([jobId])).map(({draft})=>[draft.round,draft.fileVersion]),[[0,1],[1,1],[1,2],[2,1]]);
    await jobs.decide(jobId, final.version, "approve", undefined, undefined, "admin");
    const nextMessage = {description:"位置再往上",attachments:[],clientId:"second-message"};
    await databaseRevisionConversation("order",buyer,nextMessage);
    assert.equal((await jobs.get(jobId))!.status,"approved");
    await submitWork(1,"support-two","内部：位置上移");
    const task = (await jobs.claim())!;
    await jobs.submit(jobId,task.lease,draft);
    assert.equal((await thread()).timeline.filter(event => event.kind === "delivery").length,2);
    const nextReview = (await jobs.get(jobId))!;
    await jobs.decide(jobId,nextReview.version,"approve",undefined,undefined,"admin");
    await jobs.decide(jobId,nextReview.version,"approve",undefined,undefined,"admin");
    assert.equal((await orders.confirm("order", "buyer"))!.status, "completed");
    const completed = await thread();
    assert.equal(completed.canSend,false);
    assert.deepEqual(completed.timeline.map(event=>event.kind),["delivery","message","message","message","delivery","message","delivery","receipt"]);
    assert.deepEqual(completed.timeline.filter(event=>event.kind === "message").map(m=>m.version),[0,0,0,1]);
    assert.deepEqual(completed.timeline.filter(event=>event.kind === "delivery").map(d=>d.image),
      [0,1,2].map(n=>"/api/dispatch/orders/order/approved-effect?version="+n));
    assert.ok(!JSON.stringify(completed).includes("dispatch-review/"));
    await assert.rejects(databaseRevisionConversation("order",{id:"artist",username:"测试画师",isDesigner:true,isAdmin:false}),/没有权限/);
    assert.deepEqual(await jobs.approvedEffect("order", 1), {userId:"buyer", effectKey:draft.effectKey});
    assert.deepEqual(await jobs.approvedEffect("order", 0), {userId:"buyer", effectKey});
    // Simulate an older completed job where only the delivered effect/PSD pairs and the live files survived.
    await pool.execute("DELETE FROM dispatch_automation_drafts WHERE job_id=?", [jobId]);
    await initializeArtworkDraftArchive();
    await initializeArtworkDraftArchive();
    const recoveredArchive = await jobs.draftHistory([jobId]);
    assert.deepEqual(recoveredArchive.map(({draft})=>[draft.version,draft.source,draft.round,draft.fileVersion,draft.createdAt]),
      [[replace.version,"legacy",null,null,null],[final.version,"legacy",null,null,null],[nextReview.version,"legacy",null,null,null]]);
    assert.equal(recoveredArchive[0].draft.psdKey, draft.psdKey);
    assert.equal(recoveredArchive[0].draft.effectKey, effectKey);
    assert.equal(recoveredArchive[1].draft.effectKey, draft.effectKey);
    const second = (await jobs.claim())!;
    assert.equal(second.order.id, "second");
    await pool.query(`INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,delivery_hours,created_at)
      VALUES ('nine','nine','buyer','9小时','s','磁吸翻盖皮套',9,NOW()),
             ('old-three','old-three','buyer','超时急单','s','磁吸翻盖皮套',3,NOW() - INTERVAL 2 HOUR)`);
    await jobs.saveSettings({ ...defaults, urgent9: true, capacity: 2 }, "admin");
    assert.equal((await jobs.claim())!.order.id, "nine");
    assert.equal(await jobs.claim(), null);
    await jobs.saveSettings({ ...defaults, urgent3: true, capacity: 4 }, "admin");
    assert.equal((await jobs.claim())!.order.id, "urgent");
    assert.equal(await jobs.claim(), null);
  } finally {
    await (await getMysqlPool()).end();
    process.env = original;
    await root.query("DROP DATABASE IF EXISTS " + database);
    await root.end();
  }
});
