import { randomUUID } from "node:crypto";
import { automationArtistIds } from "@/lib/dispatchAutomationArtists";
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "./client";
import { dispatchOrders, users } from "./shared/schema";
import { automationJobs, automationReviewMessages, artworkFailures } from "./shared/dispatchAutomationSchema";
import { DispatchAutomationError, preserveLiveDraft } from "./dispatchAutomation";

type Assignment = {
  orderId:string; designerId:string; expectedDesignerId:string|null; expectedStatus:string; expectedVersion:number|null;
};

export async function assignDispatchArtist(actorId:string, input:Assignment) {
  const db = await getDb();
  const now = sql`UTC_TIMESTAMP(3)`;
  return db.transaction(async tx => {
    const [order] = await tx.select().from(dispatchOrders).where(eq(dispatchOrders.id,input.orderId)).for("update");
    if (!order) throw new DispatchAutomationError(404,"订单不存在");
    const [job] = await tx.select().from(automationJobs).where(eq(automationJobs.orderId,order.id)).for("update");
    if (order.designerUserId !== input.expectedDesignerId || order.status !== input.expectedStatus || (job?.version ?? null) !== input.expectedVersion)
      throw new DispatchAutomationError(409,"接单信息已变化，请刷新后重新选择");
    const ongoingRevision = ["delivered","completed"].includes(order.status) && job && !["approved","closed"].includes(job.status);
    if (!(order.status === "pending_assignment" || order.status === "in_progress" || ongoingRevision))
      throw new DispatchAutomationError(409,"当前订单没有可改派的制作任务");
    const [artist] = await tx.select({id:users.id, name:users.username}).from(users)
      .where(and(eq(users.id,input.designerId),eq(users.isDesigner,true),eq(users.isActive,true))).for("share");
    if (!artist || artist.id === order.userId) throw new DispatchAutomationError(400,"请选择有效的画师，买家不能接自己的订单");
    if (artist.id === (job?.productionArtistId ?? order.designerUserId)) return;
    const jobId = job?.id ?? randomUUID();
    const version = job?.version ?? 0;
    const mode = automationArtistIds().includes(artist.id) ? "automation" : "manual";
    if (job) {
      await preserveLiveDraft(tx,job);
      if (job.status === "failed") await tx.insert(artworkFailures).values({
        jobId,version,round:job.round,reason:job.error || "制作中断",issue:job.issue,failedAt:job.updatedAt,action:"reassign",handledAt:now,
      });
      await tx.update(automationJobs).set({mode,productionArtistId:null,status:"queued",version:version+1,lease:null,leaseExpiresAt:null,
        leaseRound:0,workerStage:null,workerProgressAt:null,error:null,issue:null,updatedAt:now}).where(eq(automationJobs.id,jobId));
    } else {
      await tx.insert(automationJobs).values({id:jobId,orderId:order.id,status:"queued",mode,version:1,round:0,attempt:0,leaseRound:0,revisionNote:"",updatedAt:now});
    }
    const note = order.designerName ? `从「${order.designerName}」改派给「${artist.name}」` : `指派给「${artist.name}」`;
    await tx.insert(automationReviewMessages).values({jobId,version,kind:"reassign",reviewerId:actorId,note,attachments:[],createdAt:now});
    await tx.update(dispatchOrders).set({designerName:artist.name,designerUserId:artist.id,status:ongoingRevision ? order.status : "in_progress",updatedAt:now})
      .where(eq(dispatchOrders.id,order.id));
  }, {isolationLevel:"read committed"});
}
