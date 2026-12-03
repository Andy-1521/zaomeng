import {randomUUID} from "node:crypto";
import {and,desc,eq,isNotNull,sql} from "drizzle-orm";
import type {DispatchActor} from "@/lib/dispatchActor";
import {getDb} from "./client";
import {dispatchRevisionMessages as messages,dispatchOrders as orders,dispatchDeliveryVersions as deliveries,users} from "./shared/schema";
import {automationJobs as jobs,automationDrafts as drafts,afterSaleWork, type ReviewScreenshot} from "./shared/dispatchAutomationSchema";
import {DispatchAutomationError,archiveDraft,preserveLiveDraft,type DraftAssets} from "./dispatchAutomation";
import {buyerMessages} from "./dispatchOrderManager";

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0];
type Identity = {clientId:string; fingerprint:string};
const now = sql`UTC_TIMESTAMP(3)`;
const conflict = (reason: string) => new DispatchAutomationError(409,reason);

async function context(tx:Transaction,orderId:string,actor:DispatchActor,write:boolean) {
  const query = tx.select().from(orders).where(eq(orders.id,orderId));
  const [order] = write ? await query.for("update") : await query;
  if (!order) throw new DispatchAutomationError(404,"订单不存在");
  const staff = actor.id !== order.userId && !!(actor.isAdmin || actor.isReviewer);
  const artist = actor.id !== order.userId && (order.designerUserId ? order.designerUserId===actor.id : actor.isDesigner && order.designerName===actor.username);
  if (!staff && !artist) throw new DispatchAutomationError(403,"没有权限处理此售后工单");
  const jobQuery=tx.select().from(jobs).where(eq(jobs.orderId,order.id));
  const [job] = write ? await jobQuery.for("update") : await jobQuery;
  const [last]=await tx.select({version:deliveries.version,buyerMessages:deliveries.buyerMessages}).from(deliveries)
    .where(eq(deliveries.orderId,order.id)).orderBy(desc(deliveries.version)).limit(1);
  const [counts]=await tx.select({total:buyerMessages}).from(orders).where(eq(orders.id,order.id));
  const deliveryVersion=last?.version ?? 0;
  const count=Number(counts.total);
  const numbered = staff ? await tx.select({no:messages.ticketNo,state:messages.ticketState}).from(messages).where(and(eq(messages.orderId,orderId),isNotNull(messages.ticketNo))) : [];
  const open = numbered.filter(ticket => ticket.state === "open");
  const reason=order.status!=="delivered" ? "仅待确认的已交付订单可发起修稿" : job && job.status!=="approved" ? "这张订单已有内部制作任务"
    : numbered.length ? (open.length ? null : "当前没有待处理工单")
    : count<=(last?.buyerMessages ?? 0) ? "等待买家提交本版售后问题" : null;
  return {order,job,staff,artist,deliveryVersion,count,reason,open};
}

export async function readAfterSaleWork(orderId:string,actor:DispatchActor) {
  return (await getDb()).transaction(async tx=>{
    const {job,staff,artist,deliveryVersion,reason}=await context(tx,orderId,actor,false);
    return {eligible:staff && !reason,route:job?.mode ?? "manual",deliveryVersion,jobId:job?.id ?? null,reason,
      manualTask:artist && job?.mode==="manual" && job.status!=="approved" ? {
        jobId:job.id,version:job.version,effectKey:job.effectKey,psdKey:job.psdKey,note:job.revisionNote,attachments:job.revisionAttachments ?? [],
        canSubmit:job.status==="queued" || job.status==="failed",
      }:null};
  });
}

export async function requestAfterSaleWork(orderId:string,actor:DispatchActor,deliveryVersion:number,note:string,request:Identity,
    upload:(jobId:string)=>Promise<ReviewScreenshot[]>, ticketNo?:number, uploadDraft?:(jobId:string)=>Promise<DraftAssets>) {
  return (await getDb()).transaction(async tx=>{
    const ctx=await context(tx,orderId,actor,true);
    if (!ctx.staff) throw new DispatchAutomationError(403,"需要售后接待权限");
    const [prior]=await tx.select().from(afterSaleWork).where(and(eq(afterSaleWork.orderId,orderId),eq(afterSaleWork.clientId,request.clientId)));
    if (prior) {
      if (prior.ticketNo !== (ticketNo ?? null) || prior.actorId!==actor.id || prior.fingerprint!==request.fingerprint || prior.deliveryVersion!==deliveryVersion)
        throw conflict("该提交标识已经用于其他要求");
      return {jobId:prior.jobId, status:ctx.job?.status ?? "queued", route:ctx.job?.mode ?? "manual"};
    }
    if (ctx.reason || deliveryVersion!==ctx.deliveryVersion) throw conflict(ctx.reason || "交付版本已更新，请刷新后重试");
    if ((ctx.open.length || ticketNo) && !ctx.open.some(ticket => ticket.no === ticketNo)) throw conflict("请选择本次处理的待处理工单");
    if (ticketNo) await tx.update(messages).set({ticketState:"working"}).where(and(eq(messages.orderId,orderId),eq(messages.ticketNo,ticketNo)));
    const jobId=ctx.job?.id ?? randomUUID();
    const attachments=await upload(jobId);
    if (!uploadDraft && !note.trim() && !attachments.length) throw new DispatchAutomationError(400,"请填写修稿要求或添加标注图");
    const revisionNote=note.trim() || "请查看本轮修改附件。";
    const assets = uploadDraft ? await uploadDraft(jobId) : null;
    const status = assets ? "review" : "queued";
    const round = ctx.job ? (ctx.job.round === null ? null : ctx.job.round + 1) : deliveryVersion + 1;
    const newDraft = assets ? {...assets, comparisonKey:null, checks:null} : {};
    const version=(ctx.job?.version ?? 0)+1;
    if (ctx.job) {
      await preserveLiveDraft(tx,ctx.job);
      await tx.update(jobs).set({...newDraft,status,round,version,revisionNote,issue:null,
        revisionAttachments:attachments,error:null,lease:null,leaseExpiresAt:null,updatedAt:now}).where(eq(jobs.id,jobId));
    } else {
      if (!ctx.order.designerUserId) {
        if (!ctx.order.designerName) throw conflict("订单缺少接单画师");
        const owners=await tx.select({id:users.id}).from(users).where(and(eq(users.username,ctx.order.designerName),eq(users.isDesigner,true))).limit(2);
        if (owners.length !== 1) throw conflict("无法确认原接单画师");
        await tx.update(orders).set({designerUserId:owners[0].id}).where(eq(orders.id,orderId));
      }
      await tx.insert(jobs).values({id:jobId,orderId,mode:"manual",...newDraft,round,status,version,attempt:0,leaseRound:1,
        revisionNote,revisionAttachments:attachments,updatedAt:now});
    }
    if (assets) await archiveDraft(tx,{id:jobId,round},version,"replacement",assets,request);
    await tx.insert(afterSaleWork).values({orderId,jobId,actorId:actor.id,ticketNo,deliveryVersion,jobVersion:version,buyerMessages:ctx.count,
      note,attachments,...request,createdAt:now});
    return {jobId,status,route:ctx.job?.mode ?? "manual"};
  });
}

export async function submitManualAfterSaleDraft(orderId:string,actor:DispatchActor,version:number,request:Identity,
    upload:(jobId:string)=>Promise<DraftAssets>) {
  return (await getDb()).transaction(async tx=>{
    const {artist,job,order}=await context(tx,orderId,actor,true);
    if (!artist || job?.mode!=="manual") throw new DispatchAutomationError(403,"仅当前接单画师可提交本单稿件");
    const [prior]=await tx.select({version:drafts.version,fingerprint:drafts.fingerprint}).from(drafts)
      .where(and(eq(drafts.jobId,job.id),eq(drafts.clientId,request.clientId)));
    if (prior) {
      if (prior.fingerprint!==request.fingerprint || prior.version!==version+1) throw conflict("同一提交标识的内容已改变");
      return {status:job.status,version:prior.version};
    }
    if (!["in_progress","delivered"].includes(order.status) || job.version!==version || !["queued","failed"].includes(job.status))
      throw conflict("修稿任务已更新，请刷新后重试");
    const assets=await upload(job.id);
    await archiveDraft(tx,job,version+1,"artist",assets,request);
    await tx.update(jobs).set({...assets,comparisonKey:null,checks:null,status:"review",version:version+1,error:null,updatedAt:now})
      .where(eq(jobs.id,job.id));
    return {status:"review",version:version+1};
  });
}
