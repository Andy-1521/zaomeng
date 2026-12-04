import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";
import { createAuthCookieValue } from "@/lib/serverAuth";
import { getMysqlPool } from "@/storage/database/client";
import { initializeDatabase } from "@/storage/database/init-db";
import { GET } from "./route";

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("admin queue filters and counts matching orders before pagination, including after-sale orders after receipt", { skip: !socketPath }, async () => {
  const database = "admin_queue_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({ user: "root", socketPath });
  const previousUrl = process.env.MYSQL_URL;
  try {
    await root.query("CREATE DATABASE " + database + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    process.env.MYSQL_URL = "mysql://root@localhost/" + database + "?socketPath=" + encodeURIComponent(socketPath!);
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users (id,username,password,is_admin) VALUES ('admin','admin','t',1), ('buyer','buyer','t',0), ('assistant','协作画师','t',0)");
    const received = Array.from({length: 25}, (_, i) => "received-" + i);
    const rows = [...received.map(id => [id,"completed"]), ["legacy","delivered"], ["revised","delivered"], ["finished","completed"], ["unrelated","completed"]]
      .map(([id,status]) => [id, id, "buyer", id === "unrelated" ? id : "match", "/image", "菲林壳", 24, status]);
    await pool.query("INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,delivery_hours,status) VALUES ?", [rows]);
    await pool.query("INSERT INTO dispatch_revision_messages (id,order_id,sender_id,sender_role,message_text,attachments,ticket_no,ticket_state,created_at) VALUES ?",
      [received.map(id => [id,id,"buyer","buyer","改图","[]",1,"working",new Date()])]);
    await pool.query("INSERT INTO support_tickets (id,user_id,type,title,description,page_url,related_order_number) VALUES ('legacy','buyer','order','edit','edit','/dispatch','legacy'), ('revised','buyer','order','edit','edit','/dispatch','revised')");
    await pool.query("INSERT INTO dispatch_delivery_versions (order_id,version,buyer_messages) VALUES ('revised',1,1)");
    await pool.query("INSERT INTO dispatch_automation_jobs (id,order_id,status,version,attempt,lease_round,revision_note,updated_at,production_artist_id) VALUES ('job','received-0','queued',1,0,0,'',NOW(),'assistant')");
    async function list(status: string, page = 1, keyword = "match") {
      const request = new NextRequest("http://localhost/api/admin/dispatch-orders?keyword=" + encodeURIComponent(keyword) + "&status=" + status + "&page=" + page);
      request.cookies.set("user",createAuthCookieValue({id:"admin"}));
      const response = await GET(request);
      assert.equal(response.status,200);
      return response.json();
    }
    const first = await list("aftersale");
    const second = await list("aftersale",2);
    assert.equal(first.hasMore,true);
    assert.equal(first.data.length,25);
    assert.equal(second.hasMore,false);
    assert.deepEqual([...first.data,...second.data].map(row => row.id).sort(), [...received,"legacy"].sort());
    assert.equal(first.counts.all,28);
    assert.equal(first.counts.aftersale,26);
    const byAssignee = await list("aftersale", 1, "协作画师");
    assert.equal(byAssignee.counts.all, 1);
    assert.deepEqual(byAssignee.data.map((row: {id:string}) => row.id), ["received-0"]);
    assert.equal(first.counts.delivered,1);
    assert.equal(first.counts.completed,1);
    assert.equal((await list("delivered")).data[0].id,"revised");
    assert.deepEqual((await list("completed")).data.map((row:{id:string})=>row.id),["finished"]);
  } finally {
    await (await getMysqlPool()).end();
    if (previousUrl === undefined) delete process.env.MYSQL_URL;
    else process.env.MYSQL_URL = previousUrl;
    await root.query("DROP DATABASE IF EXISTS " + database);
    await root.end();
  }
});
