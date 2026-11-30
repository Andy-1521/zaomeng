import { and, asc, eq } from "drizzle-orm";
import type { DispatchActor } from "@/lib/dispatchActor";
import { getRevisionRole, RevisionAccessError, revisionConversation, type RevisionSubmission } from "@/lib/dispatchRevisionConversation";
import { getDb } from "./client";
import { dispatchOrders, dispatchRevisionMessages, supportTickets } from "./shared/schema";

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
      adminNote: supportTickets.adminNote, handledAt: supportTickets.handledAt, updatedAt: supportTickets.updatedAt,
      createdAt: supportTickets.createdAt,
    }).from(supportTickets).where(and(
      eq(supportTickets.userId, order.userId), eq(supportTickets.relatedOrderNumber, order.orderNumber),
      eq(supportTickets.pageUrl, "/dispatch"),
    )).orderBy(asc(supportTickets.createdAt), asc(supportTickets.id));
    const { added, data } = revisionConversation(order, actor, role, stored, tickets, submission);
    if (added) {
      await tx.insert(dispatchRevisionMessages).values({
        ...added, createdAt: added.createdAt.replace("T", " ").replace("Z", ""),
      });
    }
    return data;
  });
}
