import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DispatchActor } from "@/lib/dispatchActor";
import { getRevisionRole, RevisionAccessError, revisionConversation, revisionSenderIds, type RevisionSubmission } from "@/lib/dispatchRevisionConversation";
import { queueBuyerRevision } from "./dispatchAutomation";
import { getDb } from "./client";
import { dispatchOrders, dispatchRevisionMessages, supportTickets, users } from "./shared/schema";

export async function databaseRevisionConversation(orderId: string, actor: DispatchActor, submission?: RevisionSubmission) {
  const db = await getDb();
  return db.transaction(async tx => {
    const query = tx.select({
      id: dispatchOrders.id, userId: dispatchOrders.userId, orderNumber: dispatchOrders.orderNumber,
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
    const senderIds = revisionSenderIds(order, stored, tickets, submission && actor.id);
    const profiles = senderIds.length ? await tx.select({
      id: users.id, name: users.username, avatar: users.avatar,
      isVip: sql`vip_cents > 0`.mapWith(value => Number(value) > 0),
    }).from(users).where(inArray(users.id, senderIds)) : [];
    const senders = new Map(profiles.map(profile => [profile.id, profile]));
    const { added, data } = revisionConversation(order, actor, role, stored, tickets, submission, senders);
    if (added) {
      await tx.insert(dispatchRevisionMessages).values({
        ...added, createdAt: added.createdAt.replace("T", " ").replace("Z", ""),
      });
      if (added.role === "buyer") await queueBuyerRevision(tx, order.id, added.text, added.attachments);
    }
    return data;
  });
}
