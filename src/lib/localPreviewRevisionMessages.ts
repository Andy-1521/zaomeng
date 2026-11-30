import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { DispatchActor } from "./dispatchActor";
import { getRevisionRole, RevisionAccessError, revisionConversation, type RevisionSubmission, type StoredRevisionMessage } from "./dispatchRevisionConversation";
import { listPreviewDispatchOrders, previewDispatchQueue } from "./localPreviewDispatchOrders";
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
    const [messages, tickets] = await Promise.all([listPreviewRevisionMessages(), listLegacyDispatchPreviewTickets()]);
    const { added, data } = revisionConversation(order, actor, role, messages.filter(message => message.orderId === orderId),
      tickets.filter(ticket => ticket.userId === order.userId && ticket.relatedOrderNumber === order.orderNumber && ticket.pageUrl === "/dispatch"), submission);
    if (added) {
      const path = cachePath();
      await mkdir(dirname(path), { recursive: true });
      const temp = path + "." + randomUUID();
      await writeFile(temp, JSON.stringify({ messages: [...messages, added] }), "utf8");
      await rename(temp, path);
    }
    return data;
  });
}
