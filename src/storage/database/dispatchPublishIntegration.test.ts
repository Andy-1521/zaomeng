import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { POST as publish, GET as listOrders } from "@/app/api/dispatch/orders/route";
import { GET as adminOrders } from "@/app/api/admin/dispatch-orders/route";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { getMysqlPool } from "./client";
import { initializeDatabase } from "./init-db";
import { dispatchTimestamp, formatDispatchWaitTime } from "@/lib/dispatchCardState";

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("publishes multiple source images through the API and reads them back for buyers and admins", { skip: !socketPath }, async () => {
  const database = "dispatch_publish_test_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({ socketPath, user: "root" });
  const originalUrl = process.env.MYSQL_URL;
  const uploadedUrls = ["cover", "side", "back"].map(name => `https://dispatch-fixture.oss-cn-hangzhou.aliyuncs.com/${name}.png`);
  const urls = [uploadedUrls[2], uploadedUrls[0], uploadedUrls[1]];
  const endpoint = "http://localhost/api/dispatch/orders";
  function request(user: string, body?: object) {
    const req = new NextRequest(endpoint, body ? { method: "POST", body: JSON.stringify(body) } : undefined);
    req.cookies.set("user", createAuthCookieValue({ id: user }));
    return req;
  }
  try {
    await root.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    process.env.MYSQL_URL = `mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`;
    execFileSync(process.execPath, ["--import", "tsx", "-e",
      "require('./src/storage/database/init-db').initializeDatabase().then(async () => (await require('./src/storage/database/client').getMysqlPool()).end())"],
      { env: process.env });
    const pool = await getMysqlPool();
    await pool.query("SET SESSION time_zone = '+08:00'");
    await pool.query("INSERT INTO users(id,username,is_admin,password,ordinary_cents) VALUES ('buyer','买家',0,'fixture',1000),('admin','管理员',1,'fixture',0)");
    // Simulate a single-image order created before the source_image_urls migration.
    await pool.query("ALTER TABLE dispatch_orders DROP COLUMN source_image_urls, DROP COLUMN material_template, DROP COLUMN allow_market_listing");
    await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,hollow,delivery_hours) VALUES ('legacy','DPold','buyer','旧单',?,'透明壳',0,24)", [uploadedUrls[0]]);
    await initializeDatabase();
    const body = { allowMarketListing: true, requestId: randomUUID(), expectedCents: 390, title: "多图", material: "透明 PC 硬壳", deliveryHours: 24, sourceImageUrls: urls,
      hollow: true, hollowDetails: "摄像头", hollowAttachments: [{ name: "孔位", url: urls[1], size: 100 }],
      note: "背面", noteAttachments: [{ name: "背面", url: urls[0], size: 200 }] };
    assert.equal((await publish(request("buyer", { ...body, sourceImageUrls: [urls[0], "https://unapproved.example/image"] }))).status, 400);
    assert.equal((await publish(request("buyer", { ...body, expectedCents: 490 }))).status, 400);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await publish(request("buyer", body));
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).data.sourceImageUrls, urls);
    }
    const published = Date.parse('2026-12-14T07:01:44Z');
    await pool.query("UPDATE dispatch_orders SET created_at=FROM_UNIXTIME(?) WHERE order_number=?", [published / 1000, 'DP' + body.requestId]);
    for (const response of [await listOrders(request("buyer")), await adminOrders(request("admin"))]) {
      assert.equal(response.status, 200);
      const { data } = await response.json();
      assert.equal(data.length, 2);
      const order = data.find((item: {title: string}) => item.title === body.title);
      assert.equal(dispatchTimestamp(order.createdAt), published);
      assert.equal(formatDispatchWaitTime(order.createdAt, published + 240000), '已等4分');
      assert.ok(order.materialTemplate.id);
      assert.equal(order.sourceImageUrl, urls[0]);
      assert.deepEqual(order.sourceImageUrls, urls);
      assert.deepEqual(order.hollowAttachments, body.hollowAttachments);
      assert.deepEqual(order.noteAttachments, body.noteAttachments);
      const legacy = data.find((item: {id: string}) => item.id === "legacy");
      assert.equal(legacy.sourceImageUrl, uploadedUrls[0]);
      assert.equal(legacy.sourceImageUrls, null);
      assert.equal(legacy.materialTemplate, null);
    }
    const [[balance]] = await pool.query<mysql.RowDataPacket[]>("SELECT ordinary_cents FROM users WHERE id='buyer'");
    assert.equal(balance.ordinary_cents, 610);
    const privateOrder = { ...body, requestId: randomUUID(), allowMarketListing: false, expectedCents: 440 };
    assert.equal((await publish(request("buyer",{...privateOrder,allowMarketListing:undefined}))).status,400);
    assert.equal((await publish(request("buyer",{...privateOrder,expectedCents:390}))).status,400);
    assert.equal((await publish(request("buyer",{...privateOrder,expectedCents:540}))).status,400);
    await pool.query("UPDATE users SET ordinary_cents=440 WHERE id='buyer'");
    const placed = await publish(request("buyer",privateOrder));
    assert.equal(placed.status,200);
    assert.equal((await placed.json()).data.allowMarketListing,false);
    assert.equal((await publish(request("buyer",{...privateOrder,allowMarketListing:true,expectedCents:390}))).status,400);
    const [[charged]] = await pool.query<mysql.RowDataPacket[]>("SELECT ordinary_delta FROM diamond_entries WHERE reference_id=?", ["DP" + privateOrder.requestId]);
    assert.equal(charged.ordinary_delta,-440);
    const [[legacy]] = await pool.query<mysql.RowDataPacket[]>("SELECT allow_market_listing FROM dispatch_orders WHERE id='legacy'");
    assert.equal(legacy.allow_market_listing,null);
  } finally {
    await (await getMysqlPool()).end();
    if (originalUrl === undefined) delete process.env.MYSQL_URL;
    else process.env.MYSQL_URL = originalUrl;
    await root.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await root.end();
  }
});
