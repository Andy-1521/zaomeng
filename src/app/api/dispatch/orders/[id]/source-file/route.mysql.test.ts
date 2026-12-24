import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { writePsdBuffer } from "ag-psd";
import OSS from "ali-oss";
import mysql from "mysql2/promise";
import { NextRequest } from "next/server";

const socketPath = process.env.DISPATCH_TEST_MYSQL_SOCKET;
test("only the assigned artist of an unmanaged first delivery can upload a private PSD", { skip: !socketPath }, async t => {
  const database = "dispatch_source_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({ socketPath, user: "root" });
  Object.assign(process.env, {
    MYSQL_URL: `mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`,
    AUTH_COOKIE_SECRET: randomUUID(), ALIYUN_OSS_ACCESS_KEY_ID: "fixture", ALIYUN_OSS_ACCESS_KEY_SECRET: "fixture",
    ALIYUN_OSS_REGION: "oss-cn-hangzhou", ALIYUN_OSS_BUCKET: "dispatch-fixture",
  });
  const psd = writePsdBuffer({ width: 32, height: 32, children: [{ name: "图案" }] });
  const stored: string[] = [];
  t.mock.method(OSS.prototype, "put", async (key: string, bytes: Buffer, options: {headers: Record<string, string>}) => {
    assert.equal(options.headers["x-oss-object-acl"], "private");
    assert.deepEqual(bytes, psd);
    stored.push(key);
    return {};
  });
  await root.query("CREATE DATABASE " + database);
  const { getMysqlPool } = await import("@/storage/database/client");
  try {
    await (await import("@/storage/database/init-db")).initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query(`INSERT INTO users(id,username,password,is_admin,is_designer) VALUES
      ('admin','管理员','t',1,0),('buyer','买家','t',0,0),('artist','手工','t',0,1),('other','另一位','t',0,1)`);
    await pool.query(`INSERT INTO dispatch_orders(id,order_number,user_id,title,source_image_url,material,delivery_hours,designer_user_id,designer_name,status)
      VALUES ('o','DPo','buyer','临摹','/cover','通用',24,'artist','手工','in_progress')`);
    const { createAuthCookieValue } = await import("@/lib/serverAuth");
    const { POST } = await import("./route");
    async function upload(actor: string, expected: number, bytes = psd) {
      const before = stored.length;
      const body = new FormData();
      body.set("file", new File([new Uint8Array(bytes)], "图案.psd"));
      const request = new NextRequest("http://localhost/api/dispatch/orders/o/source-file", { method: "POST", body });
      if (actor) request.cookies.set("user", createAuthCookieValue({ id: actor }));
      const response = await POST(request, { params: Promise.resolve({ id: "o" }) });
      assert.equal(response.status, expected);
      assert.equal(stored.length, before + Number(expected === 200));
      if (expected === 200) {
        assert.ok(stored.at(-1)?.startsWith(`dispatch-source/${actor}/`));
        assert.equal((await response.json()).data.key, stored.at(-1));
      }
    }
    await upload("", 401);
    for (const actor of ["buyer", "other", "admin"]) await upload(actor, 403);
    await upload("artist", 400, psd.subarray(0, psd.length - 1));
    await upload("artist", 200);
    await pool.query("UPDATE dispatch_orders SET designer_user_id=NULL");
    await upload("artist", 200);
    await upload("other", 403);
    await pool.query("UPDATE dispatch_orders SET designer_user_id='admin',designer_name='管理员'");
    await upload("admin", 200);
    await pool.query(`UPDATE dispatch_orders SET designer_user_id='artist',designer_name='手工',material_template='{"imageOnly":true}'`);
    await upload("artist", 400);
    await pool.query("UPDATE dispatch_orders SET material_template=NULL");
    await t.test("after-sale history never reopens direct uploads", async () => {
      await pool.query(`INSERT INTO dispatch_revision_messages(id,order_id,sender_id,sender_role,message_text,attachments,created_at)
        VALUES ('m','o','buyer','buyer','修改颜色',JSON_ARRAY(),NOW())`);
      for (const status of ["delivered", "completed", "cancelled", "pending_assignment"]) {
        await pool.execute("UPDATE dispatch_orders SET status=?", [status]);
        await upload("artist", 409);
      }
    });
    await t.test("manual and automated jobs must use their review workflow", async () => {
      await pool.query("UPDATE dispatch_orders SET status='in_progress'");
      await pool.query(`INSERT INTO dispatch_automation_jobs(id,order_id,status,version,attempt,revision_note,updated_at,production_mode)
        VALUES ('j','o','queued',1,0,'',NOW(),'manual')`);
      await upload("artist", 409);
      await pool.query("UPDATE dispatch_automation_jobs SET production_mode='automation',status='review'");
      await upload("artist", 409);
    });
  } finally {
    await (await getMysqlPool()).end();
    await root.query("DROP DATABASE IF EXISTS " + database);
    await root.end();
  }
});
