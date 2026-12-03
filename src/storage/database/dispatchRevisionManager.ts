import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterSaleTimeline } from "@/lib/dispatchAfterSaleTimeline";
import type { DispatchActor } from "@/lib/dispatchActor";
import { getRevisionRole, RevisionAccessError, revisionConversation, revisionSenderIds, type RevisionSubmission } from "@/lib/dispatchRevisionConversation";
import { getDb } from "./client";
import { dispatchDeliveryVersions, dispatchOrders, dispatchRevisionMessages, supportTickets, users } from "./shared/schema";

export async function databaseRevisionConversation(orderId: string, actor: DispatchActor, submission?: RevisionSubmission) {
  const db = await getDb();
  return db.transaction(async tx => {
    const query = tx.select({
      id: dispatchOrders.id, userId: dispatchOrders.userId, orderNumber: dispatchOrders.orderNumber,
      deliveredAt: dispatchOrders.deliveredAt, confirmedAt: dispatchOrders.confirmedAt, comparisonImageUrl: dispatchOrders.comparisonImageUrl,
      designerName: dispatchOrders.designerName, designerUserId: dispatchOrders.designerUserId, status: dispatchOrders.status,
    }).from(dispatchOrders).where(eq(dispatchOrders.id, orderId)).limit(1);
    // Serialize sends and receipt confirmation on the same order row.
    const [order] = submission ? await query.for("update") : await query;
    if (!order) throw new RevisionAccessError(404, "派单不存在");
    const role = getRevisionRole(order, actor);
    const stored = await tx.select().from(dispatchRevisionMessages)
      .where(eq(dispatchRevisionMessages.orderId, orderId))
      .orderBy(asc(dispatchRevisionMessages.createdAt), asc(dispatchRevisionMessages.id));
    const tickets = await tx.select({
      id: supportTickets.id, description: supportTickets.description, attachments: supportTickets.attachments,
      adminNote: supportTickets.adminNote, handledBy: supportTickets.handledBy, handledAt: supportTickets.handledAt, updatedAt: supportTickets.updatedAt,
      createdAt: supportTickets.createdAt,
    }).from(supportTickets).where(and(
      eq(supportTickets.userId, order.userId), eq(supportTickets.relatedOrderNumber, order.orderNumber),
      eq(supportTickets.pageUrl, "/dispatch"),
    )).orderBy(asc(supportTickets.createdAt), asc(supportTickets.id));
    const versions = await tx.select({
      version: dispatchDeliveryVersions.version, deliveredAt: dispatchDeliveryVersions.deliveredAt,
      comparisonImageUrl: dispatchDeliveryVersions.comparisonImageUrl, designerName: dispatchDeliveryVersions.designerName,
      buyerMessages: dispatchDeliveryVersions.buyerMessages,
    }).from(dispatchDeliveryVersions).where(eq(dispatchDeliveryVersions.orderId, order.id)).orderBy(asc(dispatchDeliveryVersions.version));
    const senderIds = revisionSenderIds(order, stored, tickets, submission && actor.id);
    if (order.status === "completed" && !senderIds.includes(order.userId)) senderIds.push(order.userId);
    const profiles = senderIds.length ? await tx.select({
      id: users.id, name: users.username, avatar: users.avatar,
      isVip: sql`vip_cents > 0`.mapWith(value => Number(value) > 0),
    }).from(users).where(inArray(users.id, senderIds)) : [];
    const senders = new Map(profiles.map(profile => [profile.id, profile]));
    const { added, data } = revisionConversation(order, actor, role, stored, tickets, submission, senders);
    if (added) {
      if (added.resolvesTicket) await tx.update(dispatchRevisionMessages).set({ticketState:"resolved"}).where(and(
        eq(dispatchRevisionMessages.orderId,orderId),eq(dispatchRevisionMessages.ticketNo,added.resolvesTicket)));
      await tx.insert(dispatchRevisionMessages).values({
        ...added, createdAt: added.createdAt.replace("T", " ").replace("Z", ""),
      });
    }
    return { ...data, protectDelivery: role === "buyer" && order.status !== "completed", timeline: afterSaleTimeline(order, versions, data.messages, senders.get(order.userId)?.name || null) };
  });
}
