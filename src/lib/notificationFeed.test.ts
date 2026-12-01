import assert from "node:assert/strict";
import test from "node:test";
import { groupNotifications, type InboxItem } from "./notificationFeed";

const row = (id: string, extra: Partial<InboxItem> = {}): InboxItem => ({
  id, key: id, kind: "dispatch", title: id, description: id, tone: "info",
  href: "/dispatch?view=mine&order=A", createdAt: "2026-10-01", read: false,
  orderId: "A", ...extra,
});

test("one order keeps every receipt and link, with an active action ahead of a newer message", () => {
  const confirm = row("delivery", { actionLabel: "确认交付", actionable: true, read: true });
  const chat = row("chat", { chat: { orderId: "A", messageId: "m" }, href: confirm.href + "&chat=1", createdAt: "2026-11-01" });
  const wallet = row("wallet", { orderId: undefined, kind: "wallet", href: "/profile/transactions", createdAt: "2026-12-01" });
  const waiting = row("chat-B", { orderId: "B", chat: { orderId: "B", messageId: "b" } });
  const groups = groupNotifications([wallet, chat, waiting, confirm]);
  assert.deepEqual(groups.map(group => group.section), ["action", "chat", "updates"]);
  assert.deepEqual(groups[0].items, [chat, confirm]);
  assert.equal(groups[0].primary, confirm);
  assert.equal(groups[0].unreadCount, 1);
  assert.equal(groupNotifications([{ ...chat, read: true }])[0].section, "updates");
});

test("reading a task never clears the order action; independent non-order events stay separate", () => {
  const task = row("task", { read: true, actionable: true, actionLabel: "交付作品" });
  const first = row("sale-1", { kind: "wallet", orderId: undefined, href: "/profile/transactions" });
  const second = { ...first, id: "sale-2", key: "sale-2" };
  const groups = groupNotifications([task, first, second]);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].section, "action");
  assert.equal(groups[0].unreadCount, 0);
});
