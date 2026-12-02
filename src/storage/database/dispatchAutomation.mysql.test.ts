import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { getMysqlPool } from "./client";
import { initializeDatabase } from "./init-db";
import { dispatchAutomation as jobs, inDispatchClaimHours } from "./dispatchAutomation";
import { dispatchOrderManager as orders } from "./dispatchOrderManager";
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
    await jobs.saveSettings(defaults, "admin");
    const claims = await Promise.all([jobs.claim(), jobs.claim(), jobs.claim()]);
    const claim = claims.find(Boolean)!;
    assert.equal(claim.order.id, "order");
    assert.equal(claims.filter(Boolean).length, 1);
    const { jobId } = claim;
    await jobs.saveSettings({ ...defaults, enabled: false }, "admin");
    await jobs.renew(jobId, claim.lease);
    await jobs.saveSettings(defaults, "admin");
    await pool.query("UPDATE dispatch_automation_jobs SET lease_expires_at=UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE id=?", [jobId]);
    const newer = (await jobs.claim())!;
    assert.ok(newer.lease !== claim.lease);
    await assert.rejects(jobs.renew(jobId, claim.lease));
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
    const review = (await jobs.get(jobId))!;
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
    const message = { description:"请调红色", attachments:[], clientId:"retry-safe" };
    await databaseRevisionConversation("order", buyer, message);
    const afterSale = (await jobs.claim())!;
    assert.match(afterSale.revisionNote, /请调红色/);
    await databaseRevisionConversation("order", buyer, message);
    await jobs.submit(jobId, afterSale.lease, draft);
    assert.equal(await orders.confirm("order", "buyer"), null);
    assert.equal(await jobs.approvedEffect("order", 1), null);
    const final = (await jobs.get(jobId))!;
    await jobs.decide(jobId, final.version, "approve", undefined, undefined, "admin");
    assert.equal((await orders.confirm("order", "buyer"))!.status, "completed");
    assert.deepEqual(await jobs.approvedEffect("order", 1), {userId:"buyer", effectKey:draft.effectKey});
    assert.deepEqual(await jobs.approvedEffect("order", 0), {userId:"buyer", effectKey});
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
