import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/dispatch/orders/[id]/release/route";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { getMysqlPool } from "./client";
import { initializeDatabase } from "./init-db";
import { dispatchOrderManager } from "./dispatchOrderManager";
import { dispatchAutomation } from "./dispatchAutomation";

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("artist release preserves payment, blocks stale work and supports manual and automated re-claim", {skip:!socketPath}, async () => {
  const database = "release_" + randomUUID().replaceAll("-","");
  const root = await mysql.createConnection({socketPath,user:"root"});
  const orderId = randomUUID(), artist = randomUUID(), next = randomUUID(), buyer = randomUUID();
  const submit = (user:string, requestId:string) => {
    const req = new NextRequest("http://localhost/api/dispatch/orders/"+orderId+"/release", {method:"POST",body:JSON.stringify({reason:"设备维护",requestId})});
    req.cookies.set("user",createAuthCookieValue({id:user}));
    return POST(req,{params:Promise.resolve({id:orderId})});
  };
  try {
    await root.query("CREATE DATABASE "+database);
    process.env.MYSQL_URL = "mysql://root@localhost/"+database+"?socketPath="+encodeURIComponent(socketPath!);
    process.env.DISPATCH_AUTOMATION_DESIGNER_ID = artist;
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,is_designer,password) VALUES (?, '画师一',1,'x'),(?,'画师二',1,'x'),(?,'买家',0,'x')",[artist,next,buyer]);
    await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,status,created_at) VALUES (?, ?, ?, '测试','/cover','菲林壳',24,'pending_assignment',NOW()-INTERVAL 10 MINUTE)",[orderId,"DP"+orderId,buyer]);
    await dispatchOrderManager.claim(orderId,artist,"画师一");
    assert.equal((await submit(buyer,randomUUID())).status,403);
    assert.equal((await submit(next,randomUUID())).status,403);
    const token = randomUUID();
    assert.deepEqual(await Promise.all([submit(artist,token), submit(artist,token)]).then(results=>results.map(r=>r.status)),[200,200]);
    assert.equal((await dispatchOrderManager.getById(orderId))?.designerUserId,null);
    await dispatchOrderManager.claim(orderId,next,"画师二");
    assert.equal((await submit(artist,token)).status,200);
    assert.equal((await dispatchOrderManager.getById(orderId))?.designerUserId,next);
    const job = randomUUID(), lease = randomUUID();
    await pool.query("INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,lease_round,lease,revision_note,updated_at) VALUES (?,?,'processing',3,1,1,?,'',UTC_TIMESTAMP())",[job,orderId,lease]);
    assert.equal((await submit(next,randomUUID())).status,200);
    await assert.rejects(dispatchAutomation.renew(job,lease));
    await dispatchOrderManager.claim(orderId,next,"画师二");
    const [[manual]] = await pool.query<mysql.RowDataPacket[]>("SELECT production_mode,status FROM dispatch_automation_jobs WHERE id=?",[job]);
    assert.deepEqual([manual.production_mode,manual.status],["manual","queued"]);
    assert.equal((await submit(next,randomUUID())).status,200);
    await pool.query("UPDATE dispatch_automation_settings SET enabled=1 WHERE id=1");
    assert.equal((await dispatchAutomation.claim(1))?.jobId,job);
    const [[log]] = await pool.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM dispatch_artist_releases WHERE order_id=? AND reason='设备维护'",[orderId]);
    assert.equal(log.n,3);
    const [[refund]] = await pool.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM diamond_entries WHERE kind='dispatch-refund'");
    assert.equal(refund.n,0);
    await pool.query("UPDATE dispatch_orders SET status='delivered' WHERE id=?",[orderId]);
    assert.equal((await submit(artist,randomUUID())).status,409);
  } finally {
    await (await getMysqlPool()).end(); await root.query("DROP DATABASE IF EXISTS "+database); await root.end();
  }
});
