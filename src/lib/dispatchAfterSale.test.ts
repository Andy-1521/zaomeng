import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";
import { GET, PATCH } from "../app/api/notifications/route";
import { createAuthCookieValue } from "./serverAuth";
import { getOrdersWithAfterSale, listDispatchChatNotifications } from "./dispatchAfterSale";
import { renderedChatKeys, countUnreadChats } from "./notificationFeed";
import { listDevPreviewSupportTickets, updateDevPreviewSupportTicket } from "./devPreviewSupportTickets";

test("routes legacy and new order messages to their recipients while preserving ordinary feedback", async () => {
  const original = process.cwd();
  const dir = await mkdtemp(join(original, ".after-sale-test-"));
  const cache = join(dir, ".cache");
  const mysql = process.env.MYSQL_URL;
  const database = process.env.DATABASE_URL;
  try {
    delete process.env.MYSQL_URL;
    delete process.env.DATABASE_URL;
    await mkdir(cache);
    const buyer = { id: "buyer", username: "买家", isAdmin: false, isDesigner: false };
    const designer = { id: "designer", username: "画师", isAdmin: false, isDesigner: true };
    const reviewer = { id: "reviewer", username: "接待", isDesigner: false, isAdmin: false, isReviewer: true };
    const admin = { ...reviewer, id: "admin", isAdmin: true, isReviewer: false };
    const order = { status: "delivered", title: "鲸鱼", userId: buyer.id, designerUserId: designer.id, designerName: designer.username };
    const orders = ["legacy", "new", "none"].map(id => ({ ...order, id, orderNumber: id + "-number" }));
    const ticket = { userId: buyer.id, pageUrl: "/dispatch", relatedOrderNumber: orders[0].orderNumber,
      description: "旧售后", adminNote: "旧回复", createdAt: "2025-06-01T01:01:01Z" };
    const tickets = [
      { ...ticket, id: "legacy" },
      { ...ticket, id: "general", relatedOrderNumber: null },
      { ...ticket, id: "different-buyer", userId: "other" },
    ];
    const messages = [buyer, designer].map(actor => ({
      orderId: "new", id: actor.id + "-message", senderId: actor.id, role: actor.id,
      text: actor.id + " 新消息", createdAt: "2025-06-02T01:01:01Z",
    }));
    await Promise.all([
      writeFile(join(cache, "dispatch-orders-preview.json"), JSON.stringify({ orders })),
      writeFile(join(cache, "support-tickets-preview.json"), JSON.stringify({ tickets })),
      writeFile(join(cache, "dispatch-revision-messages-preview.json"), JSON.stringify({ messages })),
    ]);
    process.chdir(dir);
    await writeFile(join(cache, "dev-users-preview.json"), JSON.stringify({ users: [buyer, designer, reviewer, admin] }));
    assert.deepEqual(await getOrdersWithAfterSale(orders, true), new Set(["legacy", "new"]));
    assert.deepEqual((await listDevPreviewSupportTickets({})).map(t => t.id).sort(), ["different-buyer", "general"]);
    await assert.rejects(updateDevPreviewSupportTicket({ id: "legacy", handledBy: "admin", status: "closed" }), /不存在/);
    assert.deepEqual(await listDispatchChatNotifications(reviewer, true), []);
    for (const [actor, view, counterpart] of [[buyer, "mine", designer], [admin, "hall", buyer]] as const) {
      const inbox = await listDispatchChatNotifications(actor, true);
      assert.equal(inbox.length, 2);
      assert.equal(inbox[0].href, "/dispatch?view=" + view + "&order=new&chat=1&message=" + counterpart.id + "-message");
      assert.deepEqual(inbox.map(item => item.chat), [
        { orderId: "new", messageId: counterpart.id + "-message" },
        { orderId: "legacy", messageId: (actor === buyer ? "note-" : "ticket-") + "legacy" },
      ]);
      const withReceipts = inbox.map(item => ({ ...item, key: item.id, read: false }));
      assert.deepEqual({ ...countUnreadChats(withReceipts) }, { new: 1, legacy: 1 });
      assert.deepEqual(renderedChatKeys(withReceipts, "new", [counterpart.id + "-message", "ticket-legacy"]), [inbox[0].id]);
      assert.deepEqual(renderedChatKeys(withReceipts, "legacy", []), []);
      assert.deepEqual(renderedChatKeys(withReceipts.map(item => ({ ...item, read: true })), "new", [counterpart.id + "-message"]), []);
      assert.ok(inbox[0].description.includes(counterpart.id + " 新消息"));
      assert.equal(inbox[1].href, "/dispatch?view=" + view + "&order=legacy&chat=1&message=" + (actor === buyer ? "note-legacy" : "ticket-legacy"));
    }
    assert.deepEqual(await listDispatchChatNotifications({ ...buyer, id: "other" }, true), []);
    async function feed(actor: typeof buyer) {
      const request = new NextRequest("http://localhost/api/notifications", {
        headers: { cookie: "user=" + createAuthCookieValue(actor) },
      });
      const response = await GET(request);
      assert.equal(response.status, 200);
      return (await response.json()).data.items as import("./notificationFeed").InboxItem[];
    }
    assert.deepEqual(await listDispatchChatNotifications(designer, true), []);
    await writeFile(join(cache, "market-preview.json"), JSON.stringify([
      {id:"archived", sellerId:buyer.id, status:"archived"},
      {id:"approved", sellerId:buyer.id, status:"approved"},
    ]));
    const buyerFeed = await feed(buyer);
    assert.deepEqual(buyerFeed.filter(item => item.kind === "market").map(item => item.id), ["market-approved"]);
    const designerFeed = await feed(designer);
    assert.deepEqual(buyerFeed.filter(item => item.actionable).map(item => [item.orderId, item.actionLabel]), [["none", "确认交付"]]);
    assert.deepEqual(designerFeed.filter(item => item.actionable).map(item => [item.orderId, item.actionLabel]).sort(),
      []);
    const deliveredAt = "2025-06-03T01:01:01Z";
    const versions = [0, 1, 2].map(version => ({ orderId: "new", deliveredAt, version, buyerMessages: 1 }));
    await writeFile(join(cache, "dispatch-orders-preview.json"), JSON.stringify({ orders, versions }));
    const revisedFeed = await feed(buyer);
    const revisions = revisedFeed.filter(item => item.orderId === "new" && !item.chat);
    assert.deepEqual(revisions.filter(item => item.actionable).map(item => [item.id, item.actionLabel]),
      [["dispatch-delivery-new-2", "确认修改稿"]]);
    assert.equal(revisions.length, 2);
    assert.equal((await feed(designer)).some(item => item.orderId === "new" && item.actionable), false);
    const many = Array.from({ length: 30 }, (_, index) => ({ ...messages[1], id: "design-" + index }));
    await writeFile(join(cache, "dispatch-revision-messages-preview.json"), JSON.stringify({ messages: many }));
    assert.equal((await listDispatchChatNotifications(buyer, true, { unreadOnly: true })).length, 31);

    function request(actor: typeof buyer, body?: object) {
      return new NextRequest("http://localhost/api/notifications?scope=dispatch-chat", {
        method: body ? "PATCH" : "GET", headers: { cookie: "user=" + createAuthCookieValue(actor) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    }
    const read = await PATCH(request(buyer, { orderId: "new", messageIds: ["design-3", "note-legacy"] }));
    assert.equal(read.status, 200);
    assert.equal((await read.json()).keys.length, 1);
    const buyerUnread = (await (await GET(request(buyer))).json()).data;
    assert.equal(buyerUnread.userId, buyer.id);
    assert.equal(buyerUnread.unreadCount, 30);
    assert.ok(buyerUnread.items.some((item: { chat: { messageId: string } }) => item.chat.messageId === "note-legacy"));
    const designerRead = await PATCH(request(designer, { orderId: "new", messageIds: ["design-4"] }));
    assert.deepEqual((await designerRead.json()).keys, []);
    assert.equal((await (await GET(request(buyer))).json()).data.unreadCount, 30);
  } finally {
    process.chdir(original);
    if (mysql !== undefined) process.env.MYSQL_URL = mysql;
    if (database !== undefined) process.env.DATABASE_URL = database;
    await rm(dir, { recursive: true, force: true });
  }
});
