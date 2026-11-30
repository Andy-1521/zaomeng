import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { getOrdersWithAfterSale, listDispatchChatNotifications } from "./dispatchAfterSale";
import { listDevPreviewSupportTickets, updateDevPreviewSupportTicket } from "./devPreviewSupportTickets";

test("routes legacy and new order messages to their recipients while preserving ordinary feedback", async () => {
  const original = process.cwd();
  const dir = await mkdtemp(join(original, ".after-sale-test-"));
  const cache = join(dir, ".cache");
  try {
    await mkdir(cache);
    const buyer = { id: "buyer", username: "买家", isAdmin: false, isDesigner: false };
    const designer = { id: "designer", username: "画师", isAdmin: false, isDesigner: true };
    const order = { title: "鲸鱼", userId: buyer.id, designerUserId: designer.id, designerName: designer.username };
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
    assert.deepEqual(await getOrdersWithAfterSale(orders, true), new Set(["legacy", "new"]));
    assert.deepEqual((await listDevPreviewSupportTickets({})).map(t => t.id).sort(), ["different-buyer", "general"]);
    await assert.rejects(updateDevPreviewSupportTicket({ id: "legacy", handledBy: "admin", status: "closed" }), /不存在/);
    for (const [actor, view, counterpart] of [[buyer, "mine", designer], [designer, "accepted", buyer]] as const) {
      const inbox = await listDispatchChatNotifications(actor, true);
      assert.equal(inbox.length, 2);
      assert.equal(inbox[0].href, "/dispatch?view=" + view + "&order=new&chat=1");
      assert.ok(inbox[0].description.includes(counterpart.id + " 新消息"));
      assert.equal(inbox[1].href, "/dispatch?view=" + view + "&order=legacy&chat=1");
    }
    assert.deepEqual(await listDispatchChatNotifications({ ...buyer, id: "other" }, true), []);
  } finally {
    process.chdir(original);
    await rm(dir, { recursive: true, force: true });
  }
});
