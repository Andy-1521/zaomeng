import type { AccountProfile } from "@/lib/accountIdentity";
import { requireReviewOwner } from "./dispatchReviewer";
import { previousDelivery } from "@/lib/dispatchDeliveryHistory";
import { inAfterSale } from "./dispatchOrderManager";
import { randomUUID } from "node:crypto";
import { automationArtistIds } from "@/lib/dispatchAutomationArtists";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { getDb } from "./client";
import { dispatchDeliveryVersions, dispatchOrders, users } from "./shared/schema";
import { automationJobs, automationReviewMessages, artworkFailures } from "./shared/dispatchAutomationSchema";
import { DispatchAutomationError, preserveLiveDraft } from "./dispatchAutomation";

type Assignment = {
  orderId:string; designerId:string; expectedDesignerId:string|null; expectedStatus:string; expectedVersion:number|null;
};

export async function assignmentStates(ids: string[]) {
  const result = new Map<string, {
    reviewJobId: string | null; canAssign: boolean; assignmentVersion: number | null; productionArtistId: string | null;
    assignmentArtist: AccountProfile | null;
  }>();
  if (!ids.length) return result;
  const rows = await (await getDb()).select({ id: dispatchOrders.id, status: dispatchOrders.status,
    jobId: automationJobs.id, jobStatus: automationJobs.status, version: automationJobs.version, artist: automationJobs.productionArtistId, tickets: inAfterSale,
    name: users.username, avatar: users.avatar, isDesigner: users.isDesigner, isReviewer: users.isReviewer, isAdmin: users.isAdmin, vip: sql<number>`users.vip_cents > 0` })
    .from(dispatchOrders).leftJoin(automationJobs, eq(automationJobs.orderId, dispatchOrders.id))
    .leftJoin(users, eq(users.id, automationJobs.productionArtistId)).where(inArray(dispatchOrders.id, ids));
  for (const row of rows) result.set(row.id, { reviewJobId: row.jobId, canAssign: canAssign(row.status, row.jobStatus, Boolean(Number(row.tickets))),
    assignmentVersion: row.version, productionArtistId: row.artist,
    assignmentArtist: row.name ? {name: row.name, avatar: row.avatar, isDesigner: !!row.isDesigner, isReviewer: !!row.isReviewer, isAdmin: !!row.isAdmin, isVip: Boolean(Number(row.vip))} : null });
  return result;
}

function canAssign(status: string, job: string | null, open: boolean) {
  return ["pending_assignment", "in_progress"].includes(status) ||
    (["delivered", "completed"].includes(status) && (open || (!!job && !["approved", "closed"].includes(job))));
}

export async function assignDispatchArtist(actorId:string, input:Assignment) {
  const db = await getDb();
  const now = sql`UTC_TIMESTAMP(3)`;
  return db.transaction(async tx => {
    const [order] = await tx.select().from(dispatchOrders).where(eq(dispatchOrders.id,input.orderId)).for("update");
    if (!order) throw new DispatchAutomationError(404,"订单不存在");
    await requireReviewOwner(tx,order,actorId);
    const [job] = await tx.select().from(automationJobs).where(eq(automationJobs.orderId,order.id)).for("update");
    if (order.designerUserId !== input.expectedDesignerId || order.status !== input.expectedStatus || (job?.version ?? null) !== input.expectedVersion)
      throw new DispatchAutomationError(409,"接单信息已变化，请刷新后重新选择");
    const afterDelivery = ["delivered", "completed"].includes(order.status);
    const [ticket] = afterDelivery ? await tx.select({ open: inAfterSale }).from(dispatchOrders).where(eq(dispatchOrders.id, order.id)) : [];
    const waitingForBrief = afterDelivery && (!job || ["approved", "closed"].includes(job.status));
    if (!canAssign(order.status, job?.status ?? null, Boolean(Number(ticket?.open))))
      throw new DispatchAutomationError(409,"当前订单没有可改派的制作任务");
    const [artist] = await tx.select({id:users.id, name:users.username}).from(users)
      .where(and(eq(users.id,input.designerId), eq(users.isActive,true),
        or(eq(users.isDesigner,true), and(eq(users.id,actorId), eq(users.isAdmin,true))))).for("share");
    if (!artist || artist.id === order.userId) throw new DispatchAutomationError(400,"请选择有效的画师，买家不能接自己的订单");
    if (artist.id === (job?.productionArtistId ?? order.designerUserId)) return;
    const jobId = job?.id ?? randomUUID();
    const version = job?.version ?? 0;
    const mode = artist.id !== actorId && automationArtistIds().includes(artist.id) ? "automation" : "manual";
    let lastDelivery = 0;
    if (afterDelivery) {
      const [last] = await tx.select({ version: dispatchDeliveryVersions.version }).from(dispatchDeliveryVersions)
        .where(eq(dispatchDeliveryVersions.orderId, order.id)).orderBy(desc(dispatchDeliveryVersions.version)).limit(1);
      lastDelivery = last?.version ?? 0;
      if (!last) await tx.insert(dispatchDeliveryVersions).values({ ...previousDelivery(order), orderId: order.id });
    }
    if (waitingForBrief && job) {
      await preserveLiveDraft(tx, job);
      await tx.update(automationJobs).set({ mode, productionArtistId: null, version: version + 1 })
        .where(eq(automationJobs.id, jobId));
    } else if (job) {
      await preserveLiveDraft(tx,job);
      if (job.status === "failed") await tx.insert(artworkFailures).values({
        jobId,version,round:job.round,reason:job.error || "制作中断",issue:job.issue,failedAt:job.updatedAt,action:"reassign",handledAt:now,
      });
      await tx.update(automationJobs).set({mode,productionArtistId:null,status:"queued",version:version+1,lease:null,leaseExpiresAt:null,
        leaseRound:0,workerStage:null,workerProgressAt:null,error:null,issue:null,updatedAt:now}).where(eq(automationJobs.id,jobId));
    } else {
      await tx.insert(automationJobs).values({id:jobId,orderId:order.id,status:waitingForBrief ? "closed" : "queued",mode,version:1,round:lastDelivery,attempt:0,leaseRound:0,revisionNote:"",updatedAt:now});
    }
    const [previousArtist] = job?.productionArtistId ? await tx.select({name: users.username}).from(users)
      .where(eq(users.id, job.productionArtistId)) : [];
    const previousName = previousArtist?.name ?? order.designerName;
    const note = previousName ? `从「${previousName}」改派给「${artist.name}」` : `指派给「${artist.name}」`;
    await tx.insert(automationReviewMessages).values({jobId,version,kind:"reassign",reviewerId:actorId,note,attachments:[],createdAt:now});
    await tx.update(dispatchOrders).set({designerName:artist.name,designerUserId:artist.id,status:afterDelivery ? order.status : "in_progress",updatedAt:now})
      .where(eq(dispatchOrders.id,order.id));
  }, {isolationLevel:"read committed"});
}
