import { randomUUID } from "node:crypto";
import type { DispatchActor } from "./dispatchActor";
import type { DispatchRevisionAttachment } from "./dispatchRevision";

export type RevisionMessage = {
  id: string;
  role: "buyer" | "designer" | "admin";
  text: string;
  attachments: DispatchRevisionAttachment[];
  createdAt: string;
};

export type StoredRevisionMessage = RevisionMessage & {
  orderId: string;
  senderId: string;
  role: "buyer" | "designer";
  clientId: string | null;
};

export type RevisionOrder = {
  id: string;
  orderNumber: string;
  userId: string;
  status: string;
  designerUserId: string | null;
  designerName: string | null;
};

type LegacyRevisionTicket = {
  id: string;
  description: string;
  attachments?: DispatchRevisionAttachment[] | null;
  createdAt: string;
  handledAt?: string | null;
  updatedAt?: string | null;
  adminNote: string | null;
};

export type RevisionSubmission = { description: string; attachments: DispatchRevisionAttachment[]; clientId?: string };

export class RevisionAccessError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export function getRevisionRole(order: RevisionOrder, actor: DispatchActor): RevisionMessage["role"] {
  if (order.userId === actor.id) return "buyer";
  if (order.designerUserId === actor.id || (!order.designerUserId && (actor.isDesigner || actor.isAdmin)
      && actor.username && actor.username === order.designerName)) return "designer";
  if (actor.isAdmin) return "admin";
  throw new RevisionAccessError(403, "没有权限查看此订单的售后对话");
}

function utcTimestamp(value: string) {
  const utc = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
    ? value.replace(" ", "T") + "Z" : value;
  return new Date(utc).toISOString();
}

export function revisionConversation(
  order: RevisionOrder,
  actor: DispatchActor,
  role: RevisionMessage["role"],
  stored: StoredRevisionMessage[],
  tickets: LegacyRevisionTicket[],
  submission?: RevisionSubmission,
) {
  const opened = stored.length > 0 || tickets.length > 0;
  const canSend = order.status === "delivered" && (role === "buyer" || (opened && role === "designer"));
  let added: StoredRevisionMessage | undefined;
  if (submission) {
    const existing = submission.clientId && stored.find(message => message.senderId === actor.id && message.clientId === submission.clientId);
    if (existing) {
      const sameAttachments = existing.attachments.length === submission.attachments.length && existing.attachments.every((image, i) =>
        image.name === submission.attachments[i].name && image.url === submission.attachments[i].url && image.size === submission.attachments[i].size);
      if (existing.text !== submission.description || !sameAttachments) throw new RevisionAccessError(409, "该消息已提交，内容无法更改");
    } else {
      if (role === "admin") throw new RevisionAccessError(403, "仅买家和接单画师可以发送消息");
      if (!canSend) throw new RevisionAccessError(409, "当前订单无法发送售后消息");
      if (!opened && !submission.description) throw new RevisionAccessError(400, "请填写修改内容");
      // Keep the reply order stable even for sends committed in the same millisecond.
      const lastTime = stored.length ? Date.parse(utcTimestamp(stored[stored.length - 1].createdAt)) : 0;
      const createdAt = new Date(Math.max(Date.now(), lastTime + 1)).toISOString();
      added = {
        id: randomUUID(), orderId: order.id, senderId: actor.id, role, text: submission.description,
        attachments: submission.attachments, clientId: submission.clientId ?? null, createdAt,
      };
    }
  }

  const messages: RevisionMessage[] = [];
  for (const ticket of tickets) {
    messages.push({ id: "ticket-" + ticket.id, role: "buyer", text: ticket.description,
      attachments: ticket.attachments ?? [], createdAt: utcTimestamp(ticket.createdAt) });
    if (ticket.adminNote?.trim()) {
      messages.push({ id: "note-" + ticket.id, role: "admin", text: ticket.adminNote, attachments: [],
        createdAt: utcTimestamp(ticket.handledAt || ticket.updatedAt || ticket.createdAt) });
    }
  }
  for (const { id, role: senderRole, text, attachments, createdAt } of added ? [...stored, added] : stored) {
    messages.push({ id, role: senderRole, text, attachments, createdAt: utcTimestamp(createdAt) });
  }
  messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { data: { messages, canSend }, added };
}
