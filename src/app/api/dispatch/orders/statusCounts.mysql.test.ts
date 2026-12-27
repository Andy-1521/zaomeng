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

test("status filters count distinct visible orders across pages, including current and legacy after-sale work", { skip: !socketPath }, async () => {
  const database = "hall_counts_" + randomUUID().replaceAll("-", "");
  const root = await mysql.createConnection({ user: "root", socketPath });
  const oldUrl = process.env.MYSQL_URL;
  try {
    await root.query("CREATE DATABASE " + database + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    process.env.MYSQL_URL = "mysql://root@localhost/" + database + "?socketPath=" + encodeURIComponent(socketPath!);
    await initializeDatabase();
    const pool = await getMysqlPool();
    await pool.query("INSERT INTO users (id, username, password, is_admin, is_reviewer, is_designer) VALUES ('admin','admin','t',1,0,0), ('reviewer','reviewer','t',0,1,0), ('artist','artist','t',0,0,1), ('buyer','buyer','t',0,0,0)");
    const rows: (string | null)[][] = [];
    function add(id: string, status: string, buyer = "buyer", designer: string | null = null) {
      rows.push([id, id, buyer, id, "/cover", "菲林壳", status, designer, "24"]);
    }
    for (let n = 0; n < 101; n++) add("pending-" + n, "pending_assignment", "other");
    for (const id of ["open", "legacy", "revised", "resolved", "plain"]) add(id, "delivered", "buyer", "artist");
    add("complete", "completed", "other");
    add("cancelled", "cancelled");
    add("working", "in_progress", "other");
    await pool.query("INSERT INTO dispatch_orders (id, order_number, user_id, title, source_image_url, material, status, designer_name, delivery_hours) VALUES ?", [rows]);
    await pool.query("INSERT INTO dispatch_revision_messages (id,order_id,sender_id,sender_role,message_text,attachments,created_at,ticket_no,ticket_state) VALUES ('1','open','buyer','buyer','edit','[]',NOW(),1,'working'), ('2','open','buyer','buyer','edit','[]',NOW(),2,'open'), ('3','resolved','buyer','buyer','edit','[]',NOW(),1,'resolved'), ('4','revised','buyer','buyer','edit','[]',NOW(),NULL,NULL)");
    await pool.query("INSERT INTO support_tickets (id,user_id,type,title,description,page_url,related_order_number) VALUES ('t','buyer','order','edit','edit','/dispatch','legacy')");
    await pool.query("INSERT INTO dispatch_delivery_versions (order_id,version,buyer_messages) VALUES ('revised',1,1)");

    async function list(user: string, query: string, status = 200) {
      const request = new NextRequest("http://localhost/api/dispatch/orders?" + query);
      request.cookies.set("user", createAuthCookieValue({ id: user }));
      const response = await GET(request);
      assert.equal(response.status, status);
      return response.json();
    }
    const all = await list("admin", "view=hall&page=2");
    assert.equal(all.data.length, 9);
    assert.equal(all.counts.all, 109);
    assert.equal(all.counts.pending_assignment, 101);
    assert.equal(all.counts.aftersale, 2);
    assert.equal(all.counts.delivered, 3);
    const first = await list("admin", "view=hall&pageSize=20");
    const ids = new Set<string>();
    for (let page = 1; page <= 6; page++) {
      const result = page === 1 ? first : await list("admin", `view=hall&pageSize=20&page=${page}`);
      assert.deepEqual(result.counts, all.counts);
      assert.equal(result.data.length, page === 6 ? 9 : 20);
      assert.equal(result.hasMore, page < 6);
      for (const row of result.data) ids.add(row.id);
    }
    assert.equal(ids.size, 109);
    const linked = await list("admin", `view=hall&pageSize=20&page=6&order=${first.data[0].id}`);
    assert.equal(linked.detailOnlyId, first.data[0].id);
    assert.equal(linked.data.length, 10);
    const size = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
    const fullBytes = size((await list('admin', 'view=hall')).data);
    console.log('dispatch bytes (default, compact)', fullBytes, size(first.data));
    assert.ok(size(first.data) < fullBytes / 3);
    for (const pageSize of ['0', '1.2', '101', 'invalid']) {
      const invalid = new NextRequest(`http://localhost/api/dispatch/orders?view=hall&pageSize=${pageSize}`);
      invalid.cookies.set('user', createAuthCookieValue({id:'admin'}));
      assert.equal((await GET(invalid)).status, 400);
    }
    await list("reviewer", "view=hall&status=aftersale&order=revised", 403);
    const afterSale = await list("admin", "view=hall&status=aftersale&order=revised");
    assert.equal(afterSale.detailOnlyId, "revised");
    assert.deepEqual(afterSale.data.map((row: { id: string }) => row.id).sort(), ["legacy", "open", "revised"]);
    assert.deepEqual(afterSale.counts, all.counts);
    const review = await list("admin", "view=hall&status=delivered");
    assert.deepEqual(review.data.map((row: { id: string }) => row.id).sort(), ["plain", "resolved", "revised"]);
    await list("buyer", "view=hall&order=working", 403);
    await list("artist", "view=mine&order=working", 403);
    const designerHall = await list("artist", "view=hall&status=aftersale&order=revised");
    assert.equal(designerHall.counts.all, 106);
    assert.equal(designerHall.counts.pending_assignment, 101);
    assert.equal(designerHall.counts.aftersale, 2);
    assert.equal(designerHall.counts.delivered, 3);
    assert.equal(designerHall.detailOnlyId, 'revised');
    assert.deepEqual(designerHall.data.map((row: { id: string }) => row.id).sort(), ["legacy", "open", "revised"]);
    assert.equal(designerHall.hasMore, false);
    for (const row of designerHall.data) {
      for (const field of ['reviewOwnership','buyerAccount','buyerName','canAssign','artworkReview','ticketProgress','hasOrderConversation']) {
        assert.equal(field in row, false, field);
      }
    }
    const firstArtist = await list('artist', 'view=hall');
    const secondArtist = await list('artist', 'view=hall&page=2');
    assert.deepEqual(firstArtist.counts, designerHall.counts);
    assert.deepEqual(secondArtist.counts, designerHall.counts);
    assert.equal(firstArtist.hasMore, true);
    assert.equal(secondArtist.hasMore, false);
    const visible = new Set([...firstArtist.data, ...secondArtist.data].map(row => row.id));
    assert.equal(visible.size, 106);
    for (const id of ['working', 'complete', 'cancelled']) assert.equal(visible.has(id), false);
    const deniedTarget = await list('artist', 'view=hall&status=artwork&order=working');
    assert.equal(deniedTarget.detailOnlyId, undefined);
    assert.deepEqual(deniedTarget.data.map((row:{id:string})=>row.id), firstArtist.data.map((row:{id:string})=>row.id));
    const pendingOnly = await list('artist', 'view=hall&status=pending_assignment&order=plain');
    assert.equal(pendingOnly.detailOnlyId, 'plain');
    assert.equal(pendingOnly.data.length, 101);
    assert.ok(pendingOnly.data.slice(0,-1).every((order: { status: string }) => order.status === 'pending_assignment'));
    const searched = await list('artist', 'view=hall&q=plain&order=working');
    assert.equal(searched.counts.all, 1);
    assert.equal(searched.data[0].id, 'plain');
    assert.equal(searched.detailOnlyId, undefined);
    const accepted = await list("artist", "view=accepted&group=aftersale");
    assert.equal(accepted.counts.all, 5);
    assert.equal(accepted.counts.aftersale, accepted.data.length);
    const mine = await list("buyer", "view=mine&group=review");
    assert.equal(mine.counts.all, 6);
    assert.equal(mine.counts.review, mine.data.length);

    const revision = "a".repeat(64);
    await pool.execute(`UPDATE dispatch_orders SET user_id='buyer', designer_user_id='admin', designer_name='admin',
      requirements_revision=? WHERE id='working'`, [revision]);
    async function working(user: string, view: string) {
      const result = await list(user, `view=${view}&order=working`);
      const order = result.data.find((row: {id: string}) => row.id === 'working');
      assert.ok(order);
      return order;
    }
    assert.equal((await working('admin', 'hall&status=delivered')).requirementsRevision, revision);
    assert.equal((await working('admin', 'accepted')).requirementsRevision, revision);
    assert.equal((await working('buyer', 'mine')).requirementsRevision, revision);
    await list('reviewer', 'view=hall&status=in_progress&order=working', 403);
    await pool.query("UPDATE dispatch_orders SET designer_user_id='artist' WHERE id='working'");
    assert.equal('requirementsRevision' in await working('admin', 'hall&status=in_progress'), false);
    assert.equal((await working('artist', 'hall&status=completed')).requirementsRevision, revision);
    await pool.query("UPDATE dispatch_orders SET designer_user_id=NULL WHERE id='working'");
    assert.equal((await working('admin', 'hall&status=in_progress')).requirementsRevision, revision);
    await pool.query("UPDATE dispatch_orders SET user_id='admin', designer_user_id='admin', designer_name='artist' WHERE id='working'");
    const reassigned = await list('artist', 'view=hall&status=in_progress&order=working');
    assert.equal(reassigned.counts.in_progress, 0);
    assert.deepEqual(reassigned.data, []);
    await pool.query("UPDATE dispatch_orders SET designer_user_id='artist', designer_name='artist' WHERE id='working'");
    assert.equal((await working('admin', 'hall&status=in_progress')).requirementsRevision, revision);
    await pool.query("UPDATE dispatch_orders SET designer_user_id='', created_at=DATE_ADD(NOW(), INTERVAL 10 MINUTE) WHERE id='working'");
    const legacyArtist = await list('artist', 'view=hall&pageSize=1');
    assert.equal(legacyArtist.counts.all, 107);
    assert.equal(legacyArtist.data[0].id, 'working');
    assert.equal(legacyArtist.data[0].requirementsRevision, revision);
  } finally {
    await (await getMysqlPool()).end();
    if (oldUrl === undefined) delete process.env.MYSQL_URL;
    else process.env.MYSQL_URL = oldUrl;
    await root.query("DROP DATABASE IF EXISTS " + database);
    await root.end();
  }
});
