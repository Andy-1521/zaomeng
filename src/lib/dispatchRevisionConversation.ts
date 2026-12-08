import type { AccountRoles } from "@/lib/accountIdentity";
import { randomUUID } from "node:crypto";
import type { DispatchActor } from "./dispatchActor";
import type { DispatchRevisionAttachment } from "./dispatchRevision";

export type RevisionSender = AccountRoles & { name: string; avatar: string | null; isVip: boolean };

export type RevisionMessage = {
  beforeDelivery?: boolean;
  afterReceipt?: boolean;
  ticketNo?: number | null;
  ticketState?: "open" | "working" | "resolved" | null;
  ticketDelivery?: number | null;
  quotedTicket?: number | null;
  resolvesTicket?: number | null;
  sender: RevisionSender;
  isOwn: boolean;
  id: string;
  role: "buyer" | "designer" | "admin";
  text: string;
  attachments: DispatchRevisionAttachment[];
  createdAt: string;
};

export type StoredRevisionMessage = Omit<RevisionMessage, "sender" | "isOwn"> & {
  orderId: string;
  senderId: string;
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
  handledBy?: string | null;
  handledAt?: string | null;
  updatedAt?: string | null;
  adminNote: string | null;
};

export type RevisionSubmission = { jobVersion?: number; newTicket?: boolean; quotedTicket?: number; resolvesTicket?: number; description: string; attachments: DispatchRevisionAttachment[]; clientId?: string };

export class RevisionAccessError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export function getRevisionRole(order: RevisionOrder, actor: DispatchActor): "buyer" | "admin" {
  if (order.userId === actor.id) return "buyer";
  if (actor.isAdmin || actor.isReviewer) return "admin";
  throw new RevisionAccessError(403, "没有权限查看此订单的对话");
}

function utcTimestamp(value: string) {
  const utc = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
    ? value.replace(" ", "T") + "Z" : value;
  return new Date(utc).toISOString();
}

export function revisionSenderIds(order: RevisionOrder, stored: StoredRevisionMessage[], tickets: LegacyRevisionTicket[], submittingId?: string) {
  const ids = new Set(stored.map(message => message.senderId));
  if (submittingId) ids.add(submittingId);
  if (tickets.length) ids.add(order.userId);
  for (const ticket of tickets) {
    if (ticket.handledBy && ticket.adminNote?.trim()) ids.add(ticket.handledBy);
  }
  return [...ids];
}

export function revisionConversation(
  order: RevisionOrder,
  actor: DispatchActor,
  role: ReturnType<typeof getRevisionRole>,
  stored: StoredRevisionMessage[],
  tickets: LegacyRevisionTicket[],
  submission?: RevisionSubmission,
  senders: ReadonlyMap<string, RevisionSender> = new Map(),
  closableWorkingTicket?: number,
) {
  const beforeDelivery = order.status === "in_progress";
  const opened = stored.some(message => !message.beforeDelivery) || tickets.length > 0;
  const delivered = order.status === "delivered" || order.status === "completed";
  const canSend = beforeDelivery
    ? role === "admin" || stored.some(message => message.beforeDelivery && message.role === "admin")
    : delivered && (role === "buyer" || opened);
  let added: StoredRevisionMessage | undefined;
  if (submission) {
    const existing = submission.clientId && stored.find(message => message.senderId === actor.id && message.clientId === submission.clientId);
    if (beforeDelivery && (submission.newTicket || submission.quotedTicket || submission.resolvesTicket))
      throw new RevisionAccessError(409, "订单交付后才可操作售后工单");
    if (submission.newTicket && role !== "buyer" || submission.resolvesTicket && role !== "admin")
      throw new RevisionAccessError(403, "当前账号无法执行此工单操作");
    if (submission.quotedTicket && !stored.some(m=>m.ticketNo===submission.quotedTicket)) throw new RevisionAccessError(400,"引用的工单不属于本订单");
    if (existing) {
      const sameAttachments = existing.attachments.length === submission.attachments.length && existing.attachments.every((image, i) =>
        image.name === submission.attachments[i].name && image.url === submission.attachments[i].url && image.size === submission.attachments[i].size);
      if ((existing.quotedTicket ?? null) !== (submission.quotedTicket ?? null) || Boolean(existing.ticketNo) !== Boolean(submission.newTicket) || (existing.resolvesTicket ?? null) !== (submission.resolvesTicket ?? null) || existing.text !== submission.description || !sameAttachments) throw new RevisionAccessError(409, "该消息已提交，内容无法更改");
    } else {
      if (!canSend) throw new RevisionAccessError(409, "当前订单无法发送消息");
      if (!submission.description && !submission.attachments.length) throw new RevisionAccessError(400, "请填写问题或添加图片");
      if (submission.resolvesTicket && !stored.some(m => m.ticketNo === submission.resolvesTicket && (m.ticketState === "open" || (m.ticketState === "working" && m.ticketNo === closableWorkingTicket))))
        throw new RevisionAccessError(409,"工单状态已更新，请刷新后重试");
      // Keep the reply order stable even for sends committed in the same millisecond.
      const lastTime = stored.length ? Date.parse(utcTimestamp(stored[stored.length - 1].createdAt)) : 0;
      const createdAt = new Date(Math.max(Date.now(), lastTime + 1)).toISOString();
      added = {
        ...(submission.newTicket ? {ticketNo: stored.reduce((max,m)=>Math.max(max,m.ticketNo ?? 0),0) + 1, ticketState:"open" as const} : {}),
        ...(submission.quotedTicket ? {quotedTicket:submission.quotedTicket} : {}),
        ...(submission.resolvesTicket ? {resolvesTicket: submission.resolvesTicket} : {}),
        ...(beforeDelivery && {beforeDelivery:true}),
        ...(order.status === "completed" ? {afterReceipt:true} : {}),
        id: randomUUID(), orderId: order.id, senderId: actor.id, role, text: submission.description,
        attachments: submission.attachments, clientId: submission.clientId ?? null, createdAt,
      };
    }
  }

  function sender(id: string | null | undefined, fallbackName: string): RevisionSender {
    const profile = id ? senders.get(id) : undefined;
    return { name: profile?.name || fallbackName, avatar: profile?.avatar || null, isVip: profile?.isVip === true,
      ...(profile?.isDesigner && { isDesigner: true }), ...(profile?.isReviewer && { isReviewer: true }), ...(profile?.isAdmin && { isAdmin: true }) };
  }

  const serviceSender: RevisionSender = {name:"客服",avatar:null,isVip:false};
  const showStaff = role !== "buyer" && actor.isAdmin;
  const messages: RevisionMessage[] = [];
  for (const ticket of tickets) {
    messages.push({ id: "ticket-" + ticket.id, role: "buyer", isOwn: order.userId === actor.id, sender: sender(order.userId, "买家"), text: ticket.description,
      attachments: ticket.attachments ?? [], createdAt: utcTimestamp(ticket.createdAt) });
    if (ticket.adminNote?.trim()) {
      messages.push({ id: "note-" + ticket.id, role: "admin", isOwn: ticket.handledBy === actor.id, sender: showStaff ? sender(ticket.handledBy, "客服") : serviceSender, text: ticket.adminNote, attachments: [],
        createdAt: utcTimestamp(ticket.handledAt || ticket.updatedAt || ticket.createdAt) });
    }
  }
  for (const { id, senderId, role: senderRole, text, attachments, createdAt, beforeDelivery, afterReceipt, ticketNo, ticketState, ticketDelivery, resolvesTicket, quotedTicket } of added ? [...stored, added] : stored) {
    const fallbackName = senderRole === "buyer" ? "买家" : senderRole === "admin" ? "客服" : senderId === order.designerUserId && order.designerName ? order.designerName : "画师";
    messages.push({ id, ...(beforeDelivery && {beforeDelivery:true}), ...(afterReceipt ? {afterReceipt:true} : {}), ...(quotedTicket ? {quotedTicket} : {}), ...(ticketNo ? {ticketNo, ticketDelivery, ticketState:added?.resolvesTicket === ticketNo ? "resolved" : ticketState} : {}), ...(resolvesTicket ? {resolvesTicket} : {}), role: senderRole, isOwn: senderId === actor.id, sender: !showStaff && (senderRole === "admin" || (role === "buyer" && senderRole !== "buyer")) ? serviceSender : sender(senderId, fallbackName), text, attachments, createdAt: utcTimestamp(createdAt) });
  }
  messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { data: { messages, canSend, canApply:role === "buyer" && delivered, canHandle: role === "admin" && opened && delivered }, added };
}
