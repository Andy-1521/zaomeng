import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { getMysqlPool } from "./client";
import { initializeArtworkDraftArchive, initializeDatabase } from "./init-db";
import { dispatchAutomation as jobs } from "./dispatchAutomation";
import { dispatchOrderManager as orders, normalizeDispatchOrderInput } from "./dispatchOrderManager";
import { requestAfterSaleWork } from "./dispatchAfterSaleWork";
import { databaseRevisionConversation } from "./dispatchRevisionManager";
import { listBuyerDeliveries, listDispatchTimeAlerts } from './dispatchPushEvents';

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
    const deliveryAlerts = async () => ((await listBuyerDeliveries(['buyer'], 0)).get('buyer') ?? [])
      .filter(event => event.orderId === 'order').map(event => event.id);
    await pool.query("INSERT INTO users(id,username,password,is_designer) VALUES ('artist','测试画师','x',1),('buyer','买家','x',0)");
    await pool.query(`INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,delivery_hours,status,designer_user_id,created_at)
      VALUES ('human','2','buyer','人工','src','磁吸翻盖皮套',24,'in_progress','human',NOW()),
             ('old','3','buyer','过期','src','磁吸翻盖皮套',24,'pending_assignment',NULL,NOW() - INTERVAL 25 HOUR),
             ('self','4','artist','自己','src','磁吸翻盖皮套',24,'pending_assignment',NULL,NOW()),
             ('order','5','buyer','标准','src','磁吸翻盖皮套',24,'pending_assignment',NULL,NOW())`);
    await pool.query(`INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,material_template,delivery_hours)
      VALUES ('custom','6','buyer','自绘模板','src','磁吸翻盖皮套',JSON_OBJECT('key','custom.psd'),24),
             ('unknown','7','buyer','自定义材质','src','自定义',NULL,24),
             ('wrong','8','buyer','无效模板','src','磁吸翻盖皮套',JSON_OBJECT('id','unknown'),24)`);
    await pool.query("INSERT INTO users(id,username,password,is_admin) VALUES ('admin','审核员','x',1)");
    delete process.env.DISPATCH_AUTOMATION_DESIGNER_ID;
    await assert.rejects(jobs.claim());
    process.env.DISPATCH_AUTOMATION_DESIGNER_ID = "artist";
    await pool.query("UPDATE dispatch_automation_settings SET enabled=0,start_hour=1,end_hour=2,capacity=1,urgent_9h=0,urgent_3h=0");
    assert.equal(await jobs.claim(),null);
    await pool.query("UPDATE dispatch_automation_settings SET enabled=1 WHERE id=1");
    assert.equal(await jobs.claim(),null);
    await pool.query("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 3 MINUTE WHERE id='order'");
    const claims = await Promise.all([jobs.claim(), jobs.claim(), jobs.claim()]);
    const claim = claims.find(Boolean)!;
    assert.equal(claim.order.id, "order");
    assert.equal(claims.filter(Boolean).length, 1);
    const { jobId } = claim;
    const [queue] = await pool.query<mysql.RowDataPacket[]>("SELECT worker_poll_at >= UTC_TIMESTAMP() - INTERVAL 90 SECOND AS recent FROM dispatch_automation_settings WHERE id=1");
    assert.equal(queue[0].recent, 1);
    await jobs.renew(jobId, claim.lease, "model");
    const model = await jobs.get(jobId);
    assert.equal(model?.workerStage, "model");
    assert.ok(model.workerProgressAt);
    await jobs.renew(jobId, claim.lease);
    assert.equal((await jobs.get(jobId))?.workerProgressAt, model.workerProgressAt);
    await pool.query("UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE id=?", [jobId]);
    await pool.query("UPDATE dispatch_automation_settings SET enabled=0 WHERE id=1");
    const newer = (await jobs.claim())!;
    await pool.query("UPDATE dispatch_automation_settings SET enabled=1 WHERE id=1");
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
    await jobs.decide(jobId, interrupted.version, "retry", undefined, undefined, "admin");
    assert.ok(await jobs.claim());
    await expire();
    const recovered = (await jobs.claim())!;
    assert.ok(recovered.lease);
    await jobs.fail(jobId, recovered.lease, "测试错误");
    const failed = (await jobs.get(jobId))!;
    assert.equal(failed.status, "failed");
    await jobs.decide(jobId, failed.version, "retry", undefined, undefined, "admin");
    const [failures] = await pool.query<mysql.RowDataPacket[]>("SELECT reason,action, review_version FROM dispatch_artwork_failures WHERE job_id=? ORDER BY review_version",[jobId]);
    assert.deepEqual(failures.map(f=>[f.reason,f.action,f.review_version]),[
      ["制作端连续三次失联，请检查连接后重试","retry",interrupted.version],["测试错误","retry",failed.version],
    ]);
    const retried = (await jobs.claim())!;
    await pool.query("UPDATE dispatch_orders SET hollow=1 WHERE id='order'");
    const draft = { effectKey: `dispatch-review/${jobId}/effect-${randomUUID()}.png`, psdKey: `dispatch-review/${jobId}/psd-${randomUUID()}.psd`, comparisonKey: `dispatch-review/${jobId}/comparison-${randomUUID()}.jpg`, checks: {width:900, height:1890} };
    await jobs.submit(jobId, retried.lease, draft);
    assert.equal((await orders.getById("order"))!.comparisonImageUrl, null);
    assert.equal(await jobs.approvedEffect("order", 0), null);
    assert.equal(await jobs.approvedBackings("order", 0), null);
    await assert.rejects(orders.deliver("order", "artist", "测试画师", { comparisonImageUrl: "bypass", sourceFileKey: null }));
    const first = (await jobs.get(jobId))!;
    await jobs.decide(jobId, first.version, "revise", "保留镂空", undefined, "admin");
    assert.deepEqual(await deliveryAlerts(), []);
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
    // Older installations required a PSD even for an effect-only draft.
    await pool.query("ALTER TABLE dispatch_automation_drafts MODIFY psd_key VARCHAR(500) NOT NULL");
    await initializeArtworkDraftArchive();
    const [psdColumn] = await pool.query<mysql.RowDataPacket[]>("SHOW COLUMNS FROM dispatch_automation_drafts WHERE Field='psd_key'");
    assert.equal(psdColumn[0]?.Null, "YES");
    assert.deepEqual(await jobs.draftHistory([jobId]), archived);
    const effectKey = `dispatch-review/${jobId}/effect-${randomUUID()}.webp`;
    const replace = await jobs.decide(jobId, review.version, "replace", "", { effectKey }, "admin");
    assert.equal((await jobs.get(jobId))?.checks?.psdReplaced,undefined,"只换效果图不算替换 PSD");
    await assert.rejects(jobs.decide(jobId, review.version, "approve"));
    assert.deepEqual(await deliveryAlerts(), []);
    await Promise.all([jobs.decide(jobId, replace.version, "approve", undefined, undefined, "admin"), jobs.decide(jobId, replace.version, "approve", undefined, undefined, "admin")]);
    assert.deepEqual(await deliveryAlerts(), ['delivery:order:0']);
    const [audits] = await pool.query<mysql.RowDataPacket[]>("SELECT reviewer_id, approved_at FROM dispatch_automation_approvals WHERE order_id='order'");
    assert.equal(audits.length, 1);
    assert.equal(audits[0].reviewer_id, "admin");
    assert.ok(audits[0].approved_at);
    assert.deepEqual(await jobs.approvedEffect("order", 0), { userId: "buyer", status: "delivered", designerUserId: "artist", designerName: "测试画师", effectKey });
    assert.equal(await jobs.approvedBackings("order", 0), null, "a replacement cannot inherit a previous comparison");
    assert.equal((await orders.getById("order"))!.comparisonImageUrl, "/api/dispatch/orders/order/approved-effect?version=0");
    const buyer = { id:"buyer", username:"买家", isDesigner:false, isAdmin:false };
    const support = {id:"admin",username:"审核员",isAdmin:true,isReviewer:false,isDesigner:false};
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
    assert.equal(await orders.confirm("order", "buyer", 0), null);
    assert.equal(await jobs.approvedEffect("order", 1), null);
    const prior = await thread();
    assert.deepEqual(prior.timeline.map(e => e.kind),["delivery","message","message","message"]);
    assert.deepEqual(prior.messages[1].attachments,[attachment]);
    assert.ok(!JSON.stringify(prior).includes(internal));
    const final = (await jobs.get(jobId))!;
    assert.equal(final.round,2);
    assert.deepEqual((await jobs.draftHistory([jobId])).map(({draft})=>[draft.round,draft.fileVersion]),[[0,1],[1,1],[1,2],[2,1]]);
    await jobs.decide(jobId, final.version, "approve", undefined, undefined, "admin");
    const expectedSheet = {jobId, key:draft.comparisonKey, width:900, height:1890};
    assert.deepEqual(await jobs.approvedBackings("order", 1), expectedSheet);
    assert.equal(await jobs.approvedBackings("order", 2), null);
    assert.equal(await jobs.approvedBackings("human", 1), null);
    const nextMessage = {description:"位置再往上",attachments:[],clientId:"second-message"};
    await databaseRevisionConversation("order",buyer,nextMessage);
    assert.equal((await jobs.get(jobId))!.status,"approved");
    await submitWork(1,"support-two","内部：位置上移");
    const task = (await jobs.claim())!;
    const newComparison = `dispatch-review/${jobId}/comparison-${randomUUID()}.jpg`;
    await jobs.submit(jobId,task.lease,{...draft,comparisonKey:newComparison});
    assert.equal((await thread()).timeline.filter(event => event.kind === "delivery").length,2);
    const nextReview = (await jobs.get(jobId))!;
    await jobs.decide(jobId,nextReview.version,"approve",undefined,undefined,"admin");
    await jobs.decide(jobId,nextReview.version,"approve",undefined,undefined,"admin");
    assert.equal((await orders.confirm("order", "buyer", 2))!.status, "completed");
    assert.deepEqual(await deliveryAlerts(), ['delivery:order:0','delivery:order:1','delivery:order:2']);
    assert.deepEqual(await jobs.approvedBackings("order", 1), expectedSheet);
    assert.deepEqual(await jobs.approvedBackings("order", 2), {...expectedSheet, key:newComparison});
    const completed = await thread();
    assert.equal(completed.canSend,true);
    assert.deepEqual(completed.timeline.map(event=>event.kind),["delivery","message","message","message","delivery","message","delivery","receipt"]);
    assert.deepEqual(completed.timeline.filter(event=>event.kind === "message").map(m=>m.version),[0,0,0,1]);
    assert.deepEqual(completed.timeline.filter(event=>event.kind === "delivery").map(d=>d.image),
      [0,1,2].map(n=>"/api/dispatch/orders/order/approved-effect?version="+n));
    assert.ok(!JSON.stringify(completed).includes("dispatch-review/"));
    await assert.rejects(databaseRevisionConversation("order",{id:"artist",username:"测试画师",isDesigner:true,isAdmin:false}),/没有权限/);
    assert.deepEqual(await jobs.approvedEffect("order", 1), {userId:"buyer", status:"completed", designerUserId:"artist", designerName:"测试画师", effectKey:draft.effectKey});
    assert.deepEqual(await jobs.approvedEffect("order", 0), {userId:"buyer", status:"completed", designerUserId:"artist", designerName:"测试画师", effectKey});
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
    const confirmedAt = (await orders.getById("order"))!.confirmedAt;
    const reopenedTicket = await databaseRevisionConversation("order", buyer, {description:"收货后调色",attachments:[],newTicket:true,clientId:randomUUID()});
    await requestAfterSaleWork("order",support,2,"调色", {clientId:randomUUID(),fingerprint:randomUUID()},async()=>[],
      {ticketNo:1,buyerMessageId:reopenedTicket.messages.at(-1)!.id});
    const reopened = (await jobs.claim())!;
    assert.equal(reopened.jobId,jobId);
    await jobs.submit(jobId,reopened.lease,draft);
    const reopenedDraft = (await jobs.get(jobId))!;
    await jobs.decide(jobId,reopenedDraft.version,"approve",undefined,undefined,support.id,[],reopenedDraft.version,undefined,reopenedTicket.messages.at(-1)!.id);
    const repaired = (await orders.getById("order"))!;
    assert.equal(repaired.status,"completed");
    assert.equal(repaired.confirmedAt,confirmedAt);
    assert.equal((await thread()).messages.find(message=>message.ticketNo===1)?.ticketDelivery,3);

    await pool.query("UPDATE users SET ordinary_cents=5000 WHERE id='buyer'");
    await pool.query("UPDATE dispatch_automation_settings SET enabled=0 WHERE id=1");
    const pausedPublish = await orders.create("buyer",normalizeDispatchOrderInput({allowMarketListing:true,title:"暂停接单订单",material:"磁吸翻盖皮套",
      deliveryHours:24,sourceImageUrl:"https://example.test/paused.png"},"buyer"),390,randomUUID());
    assert.equal(pausedPublish?.status,"pending_assignment");
    assert.equal(pausedPublish?.designerUserId,null);
    const [pausedJobs] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM dispatch_automation_jobs WHERE order_id=?",[pausedPublish!.id]);
    assert.equal(pausedJobs.length,0);
    await orders.cancel(pausedPublish!.id,"buyer");
    await pool.query("UPDATE dispatch_automation_settings SET enabled=1 WHERE id=1");
    const publish = (hours: number, price: number, key=randomUUID()) => orders.create("buyer",
      normalizeDispatchOrderInput({allowMarketListing:true,title:"测试订单",material:"磁吸翻盖皮套",deliveryHours:hours,
        sourceImageUrl:"https://example.test/source.png"}, "buyer"),price,key);
    const stableKey = randomUUID();
    const [standard, repeated] = await Promise.all([publish(24,390,stableKey),publish(24,390,stableKey)]);
    assert.equal(standard?.id,repeated?.id);
    assert.equal(standard?.status,"pending_assignment");
    assert.equal(standard?.designerUserId,null);
    const [queued] = await pool.query<mysql.RowDataPacket[]>("SELECT status FROM dispatch_automation_jobs WHERE order_id=?",[standard!.id]);
    assert.deepEqual(queued,[]);
    assert.equal(await jobs.claim(4),null);
    const [charges] = await pool.query<mysql.RowDataPacket[]>("SELECT ordinary_cents FROM users WHERE id='buyer'");
    assert.equal(Number(charges[0].ordinary_cents),4610);
    const nine = await publish(9,490);
    const firstThree = await publish(3,590);
    await pool.query("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 2 HOUR WHERE id=?",[firstThree!.id]);
    const secondThree = await publish(3,590);
    await pool.query("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 4 MINUTE WHERE id IN (?,?,?)",[standard!.id,nine!.id,secondThree!.id]);
    const concurrent = (await Promise.all([jobs.claim(2),jobs.claim(2),jobs.claim(2)])).filter(job => job !== null);
    assert.equal(concurrent.length,2);
    assert.deepEqual(concurrent.map(job=>job.order.id).sort(),[firstThree!.id,secondThree!.id].sort());
    const alerts = await listDispatchTimeAlerts('admin', Date.now());
    assert.ok(alerts.some(event => event.id === `urgent:${secondThree!.id}`));
    assert.ok(alerts.some(event => event.id === `soon:${firstThree!.id}`));
    assert.ok(alerts.some(event => event.id === `urgent:${nine!.id}`));
    assert.equal(await jobs.claim(2),null);
    for (const [index,job] of concurrent.entries()) {
      const assets = {effectKey:`dispatch-review/${job.jobId}/effect-${randomUUID()}.png`,
        psdKey:`dispatch-review/${job.jobId}/psd-${randomUUID()}.psd`,
        comparisonKey:`dispatch-review/${job.jobId}/comparison-${randomUUID()}.png`,
        checks:{whiteInkVerified:true,photoshopReopened:true,width:123,reviewPoints:[{text:"核对边缘"}],visualPassed:true}};
      const other = concurrent.find(row => row.jobId !== job.jobId)!;
      await assert.rejects(jobs.submit(other.jobId,other.lease,assets));
      await jobs.submit(job.jobId,job.lease,assets);
      const history = await jobs.draftHistory([job.jobId]);
      assert.deepEqual(history.map(row=>[row.draft.jobId,row.draft.effectKey,row.draft.psdKey]),
        [[job.jobId,assets.effectKey,assets.psdKey]]);
      const psdKey=`dispatch-review/${job.jobId}/psd-${randomUUID()}.psd`;
      const newEffect=index ? `dispatch-review/${job.jobId}/effect-${randomUUID()}.png` : undefined;
      await jobs.decide(job.jobId,history[0].draft.version,"replace",undefined,{effectKey:newEffect,psdKey},"admin");
      const replaced=(await jobs.get(job.jobId))!;
      assert.equal(replaced.effectKey,newEffect ?? assets.effectKey);
      assert.equal(replaced.comparisonKey,newEffect ? null : assets.comparisonKey);
      assert.equal(replaced.psdKey,psdKey);
      assert.deepEqual(replaced.checks,newEffect ? {psdReplaced:true} : {psdReplaced:true,reviewPoints:assets.checks.reviewPoints});
    }
    for (const expected of [nine,standard]) {
      const picked = (await jobs.claim())!;
      assert.equal(picked.order.id,expected!.id);
      assert.equal(await jobs.claim(),null);
      await jobs.submit(picked.jobId,picked.lease,{effectKey:`dispatch-review/${picked.jobId}/effect-${randomUUID()}.png`,
        psdKey:`dispatch-review/${picked.jobId}/psd-${randomUUID()}.psd`});
    }
    assert.equal(await jobs.claim(),null);
    await pool.query("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 4 MINUTE WHERE id IN ('unknown','wrong','custom')");
    const noTemplate = await jobs.claim();
    assert.equal(noTemplate?.order.id,"unknown");
    assert.equal(noTemplate.order.materialTemplate,null);
    await jobs.submit(noTemplate.jobId,noTemplate.lease,{effectKey:`dispatch-review/${noTemplate.jobId}/effect-${randomUUID()}.png`,
      psdKey:`dispatch-review/${noTemplate.jobId}/psd-${randomUUID()}.psd`});
    assert.equal(await jobs.claim(),null);
    await pool.query("UPDATE users SET ordinary_cents=6000 WHERE id='buyer'");
    const artistIds = ["artist", ...Array.from({length:9}, (_,i) => "atelier" + (i+2))];
    for (const id of artistIds.slice(1)) await pool.execute("INSERT INTO users(id,username,password,is_designer) VALUES (?,?,'x',1)",[id,id]);
    process.env.DISPATCH_AUTOMATION_DESIGNER_IDS = artistIds.join(",");
    const batch = await Promise.all(Array.from({length:11},()=>publish(24,390)));
    assert.equal(await jobs.claim(10),null);
    await pool.query("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 4 MINUTE WHERE id IN (?)",[batch.map(order=>order!.id)]);
    const active = (await Promise.all(Array.from({length:15},()=>jobs.claim(10)))).filter(job=>job!==null);
    assert.equal(active.length,10);
    assert.equal(new Set(active.map(job=>job.order.designerUserId)).size,10);
    const pending = batch.find(order=>!active.some(job=>job.order.id===order!.id))!;
    assert.equal((await orders.getById(pending.id))?.status,"pending_assignment");
    await orders.cancel(pending.id,"buyer");
    const finished = active[0];
    await jobs.submit(finished.jobId,finished.lease,{effectKey:`dispatch-review/${finished.jobId}/effect-${randomUUID()}.png`,
      psdKey:`dispatch-review/${finished.jobId}/psd-${randomUUID()}.psd`});
    assert.equal(await jobs.claim(10),null);

    // Increase the limit with nine orders still active and the same ten artists.
    await pool.query("UPDATE users SET ordinary_cents=8000 WHERE id='buyer'");
    const extraOrders = await Promise.all(Array.from({length:12},()=>publish(24,390)));
    await pool.query("UPDATE dispatch_orders SET created_at=NOW() - INTERVAL 4 MINUTE WHERE id IN (?)",[extraOrders.map(order=>order!.id)]);
    const claimed = (await Promise.all(Array.from({length:24},()=>jobs.claim(20,true)))).filter(job=>job!==null);
    assert.equal(claimed.length,11);
    assert.ok(claimed.every(job=>job.flatStage==='preview'));
    const running = [...active.slice(1), ...claimed];
    assert.equal(new Set(running.map(job=>job.order.designerUserId)).size,10);
    assert.equal(new Set(running.map(job=>job.order.id)).size,20);
    assert.equal(new Set(running.map(job=>job.jobId)).size,20);
    assert.equal(new Set(running.map(job=>job.lease)).size,20);
    const waiting = extraOrders.filter(order=>!running.some(job=>job.order.id===order!.id));
    assert.equal(waiting.length,1);
    assert.equal((await orders.getById(waiting[0]!.id))?.status,'pending_assignment');
    assert.equal(await jobs.claim(20,true),null);
    await assert.rejects(jobs.claim(21,true),/制作并发数无效/);
  } finally {
    await (await getMysqlPool()).end();
    process.env = original;
    await root.query("DROP DATABASE IF EXISTS " + database);
    await root.end();
  }
});
