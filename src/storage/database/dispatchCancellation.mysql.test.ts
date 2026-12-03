import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { getMysqlPool } from "./client";
import { initializeDatabase } from "./init-db";
import { dispatchOrderManager } from "./dispatchOrderManager";
import { POST } from "@/app/api/dispatch/orders/[id]/cancel/route";

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("cancellation enforces ownership and pending status, and reverses the original debit once", {skip: !socketPath}, async () => {
  const dbName = "cancel_test_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({socketPath, user:"root"});
  const oldUrl = process.env.MYSQL_URL;
  const id = randomUUID();
  function cancel(user: string | null, order = id) {
    const req = new NextRequest("http://localhost/api/dispatch/orders/" + order + "/cancel", {method:"POST"});
    if (user) req.cookies.set("user", createAuthCookieValue({id:user}));
    return POST(req, {params:Promise.resolve({id:order})});
  }
  try {
    await root.query("CREATE DATABASE " + dbName + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    process.env.MYSQL_URL = "mysql://root@localhost/" + dbName + "?socketPath=" + encodeURIComponent(socketPath!);
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,ordinary_cents,vip_cents) VALUES ('buyer','Buyer','test',200,10),('artist','Artist','test',0,0)");
    async function order(id: string) {
      await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours) VALUES (?,?,'buyer','图案','/cover','菲林壳',24)", [id,"DP"+id]);
    }
    await order(id);
    await pool.query("INSERT INTO diamond_entries(user_id,reference_id,kind,ordinary_delta,vip_delta,list_cents) VALUES ('buyer',?,'dispatch',0,-441,490)",[id]);
    assert.equal((await cancel(null)).status,401);
    assert.equal((await cancel("artist")).status,404);
    const cancelled = await Promise.all([cancel("buyer"),cancel("buyer")]);
    assert.deepEqual(cancelled.map(response=>response.status),[200,200]);
    const refundsReturned = await Promise.all(cancelled.map(async response=>(await response.json()).refundedCents));
    assert.deepEqual(refundsReturned.sort((a:number,b:number)=>a-b),[0,441]);
    assert.equal((await dispatchOrderManager.getById(id))?.status,"cancelled");
    await assert.rejects(dispatchOrderManager.claim(id,"artist","画师"));
    const [balances] = await pool.query<mysql.RowDataPacket[]>("SELECT ordinary_cents,vip_cents FROM users WHERE id='buyer'");
    assert.deepEqual([balances[0].ordinary_cents,balances[0].vip_cents],[200,451]);
    const assigned = randomUUID();
    await order(assigned);
    await dispatchOrderManager.claim(assigned,"artist","画师");
    assert.equal((await cancel("buyer",assigned)).status,409);

    const ordinary = randomUUID();
    await order(ordinary);
    await pool.query("INSERT INTO diamond_entries(user_id,reference_id,kind,ordinary_delta,vip_delta,list_cents) VALUES ('buyer',?,'dispatch',-490,0,490)",["DP"+ordinary]);
    assert.equal((await (await cancel("buyer",ordinary)).json()).refundedCents,490);
    const [restored] = await pool.query<mysql.RowDataPacket[]>("SELECT ordinary_cents,vip_cents FROM users WHERE id='buyer'");
    assert.deepEqual([restored[0].ordinary_cents,restored[0].vip_cents],[690,451]);

    const race = randomUUID();
    await order(race);
    const [claim,withdraw] = await Promise.allSettled([dispatchOrderManager.claim(race,"artist","画师"),cancel("buyer",race)]);
    assert.equal(withdraw.status,"fulfilled");
    if (withdraw.status === "fulfilled") assert.equal(withdraw.value.status, claim.status === "fulfilled" ? 409 : 200);
    const legacy = randomUUID();
    await order(legacy);
    assert.equal((await (await cancel("buyer",legacy)).json()).refundedCents,0);
    const [refunds] = await pool.query<mysql.RowDataPacket[]>("SELECT reference_id FROM diamond_entries WHERE kind='dispatch-refund'");
    assert.deepEqual(refunds.map(row=>row.reference_id).sort(),["DP"+id,"DP"+ordinary].sort());
  } finally {
    await (await getMysqlPool()).end();
    if (oldUrl === undefined) delete process.env.MYSQL_URL; else process.env.MYSQL_URL=oldUrl;
    await root.query("DROP DATABASE IF EXISTS "+dbName); await root.end();
  }
});
