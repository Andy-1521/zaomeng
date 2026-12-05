import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { requireReviewOwner } from "./dispatchReviewer";
import { mayReviewOrder } from "@/lib/dispatchReviewer";
import { afterSaleTimeline } from "@/lib/dispatchAfterSaleTimeline";
import type { DispatchActor } from "@/lib/dispatchActor";
import { getRevisionRole, RevisionAccessError, revisionConversation, revisionSenderIds, type RevisionSubmission } from "@/lib/dispatchRevisionConversation";
import { automationJobs, artworkFailures } from "./shared/dispatchAutomationSchema";
import { latestAfterSaleBrief } from "./dispatchAfterSaleWork";
import { getDb } from "./client";
import { dispatchDeliveryVersions, dispatchOrders, dispatchRevisionMessages, supportTickets, users } from "./shared/schema";

export async function databaseRevisionConversation(orderId: string, actor: DispatchActor, submission?: RevisionSubmission) {
  const db = await getDb();
  return db.transaction(async tx => {
    const query = tx.select({
      reviewerId: dispatchOrders.reviewerId, id: dispatchOrders.id, userId: dispatchOrders.userId, orderNumber: dispatchOrders.orderNumber,
      deliveredAt: dispatchOrders.deliveredAt, confirmedAt: dispatchOrders.confirmedAt, comparisonImageUrl: dispatchOrders.comparisonImageUrl,
      designerName: dispatchOrders.designerName, designerUserId: dispatchOrders.designerUserId, status: dispatchOrders.status,
    }).from(dispatchOrders).where(eq(dispatchOrders.id, orderId)).limit(1);
    // Serialize sends and receipt confirmation on the same order row.
    const [order] = submission ? await query.for("update") : await query;
    if (!order) throw new RevisionAccessError(404, "派单不存在");
    const role = getRevisionRole(order, actor);
    const readOnly = role === "admin" && !mayReviewOrder(order,actor);
    if (submission && role === "admin") await requireReviewOwner(tx,order,actor.id);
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
      id: users.id, name: users.username, avatar: users.avatar, isDesigner: users.isDesigner, isReviewer: users.isReviewer, isAdmin: users.isAdmin,
      isVip: sql`vip_cents > 0`.mapWith(value => Number(value) > 0),
    }).from(users).where(inArray(users.id, senderIds)) : [];
    const senders = new Map(profiles.map(profile => [profile.id, profile]));
    const hasWorkingTicket = role === "admin" && stored.some(m => m.ticketState === "working");
    const brief = hasWorkingTicket ? await latestAfterSaleBrief(tx,orderId,versions.at(-1)?.version ?? 0) : null;
    const jobQuery = brief?.ticketNo && stored.some(m=>m.ticketNo===brief.ticketNo && m.ticketState==="working")
      ? tx.select().from(automationJobs).where(and(eq(automationJobs.id,brief.jobId),eq(automationJobs.orderId,orderId))) : null;
    const [job] = jobQuery ? (submission?.resolvesTicket ? await jobQuery.for("update") : await jobQuery) : [];
    const workingTask = job && brief && !["approved","closed"].includes(job.status) ? {
      ticketNo:brief.ticketNo,jobId:job.id,jobVersion:job.version,mode:job.mode,status:job.status,
    } : null;
    const mayClose = workingTask && submission?.resolvesTicket === workingTask.ticketNo && submission.jobVersion === workingTask.jobVersion &&
      workingTask.mode==="manual" && ["queued","failed"].includes(workingTask.status) && !!submission.description;
    const { added, data } = revisionConversation(order, actor, role, stored, tickets, submission, senders, mayClose ? submission.resolvesTicket : undefined);
    if (added) {
      if (mayClose && job) {
        if (job.status==="failed") await tx.insert(artworkFailures).values({jobId:job.id,version:job.version,round:job.round,
          action:"close",failedAt:job.updatedAt,handledAt:sql`UTC_TIMESTAMP(3)`,reason:job.error || "制作中断",issue:job.issue});
        await tx.update(automationJobs).set({status:"closed",version:job.version+1,lease:null,leaseExpiresAt:null,
          workerStage:null,workerProgressAt:null,error:null,issue:null,updatedAt:sql`UTC_TIMESTAMP(3)`}).where(eq(automationJobs.id,job.id));
      }
      if (added.resolvesTicket) await tx.update(dispatchRevisionMessages).set({ticketState:"resolved"}).where(and(
        eq(dispatchRevisionMessages.orderId,orderId),eq(dispatchRevisionMessages.ticketNo,added.resolvesTicket)));
      await tx.insert(dispatchRevisionMessages).values({
        ...added, createdAt: added.createdAt.replace("T", " ").replace("Z", ""),
      });
    }
    return { ...data, ...(readOnly && {canSend:false,canHandle:false}), ...(role==="admin" ? {workingTask:mayClose && added ? null : workingTask} : {}), protectDelivery: role === "buyer" && order.status !== "completed", timeline: afterSaleTimeline(order, versions, data.messages, senders.get(order.userId)?.name || null) };
  });
}
