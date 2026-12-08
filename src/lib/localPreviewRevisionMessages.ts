import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { DispatchActor } from "./dispatchActor";
import { getRevisionRole, RevisionAccessError, revisionConversation, revisionSenderIds, type RevisionSubmission, type StoredRevisionMessage } from "./dispatchRevisionConversation";
import { mayReviewOrder } from "./dispatchReviewer";
import { afterSaleTimeline } from "./dispatchAfterSaleTimeline";
import { listPreviewDispatchOrders, previewPublishedVersions, previewDispatchQueue, previewWallet } from "./localPreviewDispatchOrders";
import { readDevPreviewUsers } from "./devPreviewUser";
import { listLegacyDispatchPreviewTickets } from "./devPreviewSupportTickets";

function cachePath() {
  return join(process.cwd(), ".cache", "dispatch-revision-messages-preview.json");
}

export async function listPreviewRevisionMessages(): Promise<StoredRevisionMessage[]> {
  try {
    const state = JSON.parse(await readFile(cachePath(), "utf8"));
    if (!Array.isArray(state.messages)) throw new Error("本地售后消息记录无效");
    return state.messages;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function previewRevisionConversation(orderId: string, actor: DispatchActor, submission?: RevisionSubmission) {
  return previewDispatchQueue.run(async () => {
    const orders = await listPreviewDispatchOrders();
    const order = orders?.find(order => order.id === orderId);
    if (!order) throw new RevisionAccessError(404, "派单不存在");
    const role = getRevisionRole(order, actor);
    const readOnly = role === "admin" && !mayReviewOrder({reviewerId:order.reviewerId ?? null},actor);
    if (submission && readOnly) throw new RevisionAccessError(403,"请先接手审核");
    const [messages, tickets, versions] = await Promise.all([listPreviewRevisionMessages(), listLegacyDispatchPreviewTickets(), previewPublishedVersions(orderId)]);
    const stored = messages.filter(message => message.orderId === orderId);
    const legacy = tickets.filter(ticket => ticket.userId === order.userId && ticket.relatedOrderNumber === order.orderNumber && ticket.pageUrl === "/dispatch");
    const ids = new Set(revisionSenderIds(order, stored, legacy, submission && actor.id));
    if (order.status === "completed") ids.add(order.userId);
    const participants = ids.size ? (await readDevPreviewUsers(true)).filter(user => ids.has(user.id)) : [];
    const senders = new Map(await Promise.all(participants.map(async user => {
      const { balance } = await previewWallet(user.id);
      return [user.id, { name: user.username, avatar: user.avatar || null, isReviewer: user.isReviewer, isDesigner: user.isDesigner, isAdmin: user.isAdmin, isVip: balance.vipCents > 0 }] as const;
    })));
    const { added, data } = revisionConversation(order, actor, role, stored, legacy, submission, senders);
    if (added) {
      if (added.resolvesTicket) {
        const target = stored.find(m => m.ticketNo === added.resolvesTicket);
        if (target) target.ticketState = "resolved";
      }
      const path = cachePath();
      await mkdir(dirname(path), { recursive: true });
      const temp = path + "." + randomUUID();
      await writeFile(temp, JSON.stringify({ messages: [...messages, added] }), "utf8");
      await rename(temp, path);
    }
    return { ...data, ...(readOnly && {canSend:false,canHandle:false}), protectDelivery: role === "buyer" && order.status !== "completed", timeline: afterSaleTimeline(order, versions, data.messages, senders.get(order.userId)?.name || null) };
  });
}
