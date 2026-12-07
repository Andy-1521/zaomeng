import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { initializeDatabase } from "@/storage/database/init-db";
import { getMysqlPool } from "@/storage/database/client";
import { GET, POST } from "./route";

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("customer service preserves legacy replies, scopes conversations and appends retried messages once", { skip: !socketPath }, async () => {
  const name = "support_chat_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({ socketPath, user: "root" });
  process.env.MYSQL_URL = "mysql://root@localhost/" + name + "?socketPath=" + encodeURIComponent(socketPath!);
  function req(user: string, query: string, body?: object) {
    const request = new NextRequest("http://localhost/api/support/chat?" + query, body ? { method: "POST", body: JSON.stringify(body) } : {});
    if (user) request.cookies.set("user", createAuthCookieValue({ id: user }));
    return request;
  }
  try {
    await root.query("CREATE DATABASE " + name + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users(id,username,password,is_admin) VALUES ('staff','客服','x',1),('buyer','买家','x',0)");
    const query = "ticket=old";
    await pool.query("INSERT INTO support_tickets(id,user_id,type,title,description,admin_note) VALUES ('old','buyer','other','旧咨询','最初的问题','历史回复')");
    assert.equal((await GET(req("", query))).status, 401);
    assert.equal((await GET(req("other", query))).status, 404);
    assert.equal((await POST(req("buyer", query + "&desk=1", { clientId: randomUUID(), text: "越权" }))).status, 403);
    const first = await (await GET(req("buyer", query))).json();
    assert.deepEqual(first.messages.map((m: {body:string}) => m.body), ["最初的问题","历史回复"]);
    const invalidMessages = [
      { text: " " }, { text: "长".repeat(4001) },
      { attachments: Array(7).fill({}) }, { attachments: [{ name: "截图", size: 1, url: "/invalid" }] },
    ];
    for (const invalid of invalidMessages) {
      assert.equal((await POST(req("buyer", query, { clientId: randomUUID(), ...invalid }))).status, 400);
    }
    assert.equal((await GET(req("buyer", query + "&after=-1"))).status, 400);
    const follow = { clientId: randomUUID(), text: "还有一个问题" };
    const attempts = await Promise.all([POST(req("buyer", query, follow)), POST(req("buyer", query, follow))]);
    assert.ok(attempts.every(r => r.ok));
    assert.equal((await POST(req("staff", query + "&desk=1", { clientId: randomUUID(), text: "新的回复" }))).status, 200);
    const history = await (await GET(req("buyer", query))).json();
    assert.deepEqual(history.messages.map((m: {body:string}) => m.body), ["最初的问题","历史回复","还有一个问题","新的回复"]);
    assert.deepEqual((await (await GET(req("buyer", query + "&after=" + history.cursor))).json()).messages, []);
    const initial = { clientId: randomUUID(), text: "独立咨询" };
    assert.equal((await POST(req("buyer", "", initial))).status, 200);
    assert.equal((await POST(req("buyer", "", initial))).status, 200);
    assert.equal((await POST(req("other", "", initial))).status, 404);
    await pool.query("UPDATE support_tickets SET status='closed' WHERE id='old'");
    const again = { clientId: randomUUID(), text: "重新咨询" };
    assert.equal((await POST(req("buyer", query, again))).status, 200);
    const [reopened] = await pool.query<mysql.RowDataPacket[]>("SELECT status FROM support_tickets WHERE id='old'");
    assert.equal(reopened[0].status, "pending");
    const delta = await (await GET(req("buyer", query + "&after=" + history.cursor))).json();
    assert.deepEqual(delta.messages.map((m: {id:string}) => m.id), [again.clientId]);
    await pool.query("INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours) VALUES ('order','DPX','buyer','款式','/source','菲林',24)");
    await pool.query("UPDATE support_tickets SET page_url='/dispatch',related_order_number='DPX' WHERE id='old'");
    assert.equal((await GET(req("buyer", query))).status, 404);
    assert.equal((await POST(req("staff", query + "&desk=1", follow))).status, 404);
  } finally {
    await (await getMysqlPool()).end();
    await root.query("DROP DATABASE IF EXISTS " + name);
    await root.end();
  }
});
