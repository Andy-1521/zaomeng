import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { DispatchActor } from "./dispatchActor";
import { getRevisionRole, RevisionAccessError, revisionConversation, revisionSenderIds, type RevisionSubmission, type StoredRevisionMessage } from "./dispatchRevisionConversation";
import { mayReviewOrder } from "./dispatchReviewer";
import { afterSaleTimeline } from "./dispatchAfterSaleTimeline";
import { listPreviewDispatchOrders, previewPublishedVersions, previewDispatchQueue, previewWallet, type PreviewDispatchOrder } from "./localPreviewDispatchOrders";
import { dispatchTimestamp } from './dispatchCardState';
import { cancellationPending } from './dispatchCancellation';
import type { DeliveryVersion } from './dispatchDeliveryHistory';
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

function currentQuestion(message:StoredRevisionMessage, confirmedAt:number) {
  return !confirmedAt || message.afterReceipt || dispatchTimestamp(message.createdAt)>=Math.floor(confirmedAt/1000)*1000+1000;
}

// Match pendingTicketReplyAt. An explicit quote is local to that message and
// its direct reply; unquoted buyer follow-ups still use the last application.
async function pendingTicketNumbers(orderId:string, messages:StoredRevisionMessage[], confirmedAt:number, versions?:DeliveryVersion[]) {
  const byTicket = new Map<number,{asked:number;handled:number;delivery?:number|null}>();
  let current = 0, previousQuote = 0;
  for (const m of messages) {
    if (m.ticketNo) current = m.ticketNo;
    const no = m.resolvesTicket || m.quotedTicket || (m.role !== 'buyer' && previousQuote) || current;
    previousQuote = m.role === 'buyer' ? m.quotedTicket || 0 : 0;
    if (!no) continue;
    const times = byTicket.get(no) ?? {asked:0,handled:0};
    if (m.ticketDelivery) times.delivery = m.ticketDelivery;
    const at = dispatchTimestamp(m.createdAt);
    if (m.role !== 'buyer' || m.ticketState === 'working' || m.ticketState === 'resolved') times.handled = at;
    else if (currentQuestion(m,confirmedAt)) times.asked = at;
    byTicket.set(no,times);
  }
  const pending = [...byTicket].filter(([,t])=>t.asked>t.handled);
  if (!pending.some(([,t])=>t.delivery)) return pending.map(([no])=>no);
  const deliveries = new Map((versions ?? await previewPublishedVersions(orderId)).map(v=>[v.version,dispatchTimestamp(v.deliveredAt || '')]));
  return pending.filter(([,t])=>!t.delivery || t.asked>(deliveries.get(t.delivery) || 0)).map(([no])=>no);
}

export async function previewDeskTickets(orders: PreviewDispatchOrder[], actor: DispatchActor) {
  const targets = orders.filter(order => ['in_progress', 'delivered', 'completed'].includes(order.status)
    && (actor.isAdmin || !order.reviewerId || order.reviewerId === actor.id));
  const byNumber = new Map(targets.map(order => [order.orderNumber, order.id]));
  const resolutions = new Map<string,StoredRevisionMessage[]>();
  const afterSale = new Map<string,StoredRevisionMessage[]>();
  const times = new Map(targets.map(order => [order.id, {before: order.status === 'in_progress', asked: 0,
    confirmedAt: order.status==='completed' ? dispatchTimestamp(order.confirmedAt || '') || 0 : 0,
    handled: dispatchTimestamp(order.deliveredAt || '') || 0}]));
  const [messages, tickets] = await Promise.all([listPreviewRevisionMessages(), listLegacyDispatchPreviewTickets()]);
  for (const message of messages) {
    const entry = times.get(message.orderId);
    if (!entry || message.clientId?.startsWith('requirements:')) continue;
    if (!entry.before && !message.beforeDelivery) {
      const thread = afterSale.get(message.orderId) ?? [];
      thread.push(message);
      afterSale.set(message.orderId,thread);
    }
    if (!entry.before && !message.beforeDelivery && (message.ticketState === 'resolved' || message.resolvesTicket)) {
      const history = resolutions.get(message.orderId) ?? [];
      history.push(message);
      resolutions.set(message.orderId, history);
    }
    const at = dispatchTimestamp(message.createdAt);
    if (message.role !== 'buyer' || message.ticketState === 'working' || message.ticketState === 'resolved') entry.handled = Math.max(entry.handled, at);
    else if (!!message.beforeDelivery === entry.before && currentQuestion(message,entry.confirmedAt)) entry.asked = Math.max(entry.asked, at);
  }
  for (const ticket of tickets) {
    const entry = times.get(byNumber.get(ticket.relatedOrderNumber ?? '') ?? '');
    if (!entry) continue;
    const at = dispatchTimestamp(ticket.createdAt);
    if (at>entry.confirmedAt && (ticket.status === 'pending' || ticket.status === 'processing')) entry.asked = Math.max(entry.asked, at);
    if (ticket.adminNote?.trim()) entry.handled = Math.max(entry.handled, dispatchTimestamp(ticket.handledAt || ticket.updatedAt || ticket.createdAt));
  }
  const reply = new Set<string>();
  for (const order of targets) {
    const item = times.get(order.id)!;
    if (order.userId === actor.id) continue;
    const thread = afterSale.get(order.id);
    if (item.asked > item.handled || (thread?.some(m=>(m.ticketNo ?? 0)>1) && (await pendingTicketNumbers(order.id,thread,item.confirmedAt)).length)) reply.add(order.id);
  }
  return { reply, resolutions };
}

export function previewRevisionConversation(orderId: string, actor: DispatchActor, submission?: RevisionSubmission, reviewRead = false) {
  return previewDispatchQueue.run(async () => {
    const orders = await listPreviewDispatchOrders();
    const order = orders?.find(order => order.id === orderId);
    if (!order) throw new RevisionAccessError(404, "派单不存在");
    const role = getRevisionRole(order, actor, reviewRead && !submission);
    const readOnly = role === "admin" && !mayReviewOrder({reviewerId:order.reviewerId ?? null},actor);
    if (submission && readOnly) throw new RevisionAccessError(403,"请先接手审核");
    if (submission?.resumeIntervention) throw new RevisionAccessError(409,'离线预览不支持解除暂停，请在开发站处理');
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
    let pendingReplyTickets: number[] | undefined;
    if (role === 'admin' && order.userId !== actor.id && data.canHandle && !cancellationPending(order.cancellationHistory)
        && !('interventionMessageId' in order && order.interventionMessageId)) {
      const thread = (added ? [...stored,added] : stored).filter(m=>!m.beforeDelivery && !m.clientId?.startsWith('requirements:'));
      if (thread.some(m=>(m.ticketNo ?? 0)>1)) {
        const confirmedAt = order.status === 'completed' ? dispatchTimestamp(order.confirmedAt || '') || 0 : 0;
        pendingReplyTickets = await pendingTicketNumbers(orderId,thread,confirmedAt,versions);
      }
    }
    return { ...data, ...(pendingReplyTickets && {pendingReplyTickets}), ...(readOnly && {canSend:false,canHandle:false}), protectDelivery: role === "buyer" && order.status !== "completed", timeline: afterSaleTimeline(order, versions, data.messages, senders.get(order.userId)?.name || null) };
  });
}
