import { requireReviewOwner } from "./dispatchReviewer";
import { mayReviewOrder } from "@/lib/dispatchReviewer";
import {randomUUID} from "node:crypto";
import {and,desc,eq,inArray,isNotNull,ne,sql} from "drizzle-orm";
import {automationArtistIds} from "@/lib/dispatchAutomationArtists";
import type {ArtistCheckId} from "@/lib/dispatchArtistChecks";
import type {DispatchActor} from "@/lib/dispatchActor";
import {getDb} from "./client";
import {dispatchRevisionMessages as messages,dispatchOrders as orders,dispatchDeliveryVersions as deliveries,users} from "./shared/schema";
import {artworkFailures,automationReviewMessages,automationJobs as jobs,automationDrafts as drafts,afterSaleWork, type ReviewScreenshot} from "./shared/dispatchAutomationSchema";
import {DispatchAutomationError,archiveDraft,preserveLiveDraft,revisionBaseFiles,type DraftAssets} from "./dispatchAutomation";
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
  const artist = actor.id !== order.userId && (actor.isDesigner || actor.isAdmin) && (order.designerUserId ? order.designerUserId===actor.id : actor.isDesigner && order.designerName===actor.username);
  if (!staff && !artist) throw new DispatchAutomationError(403,"没有权限处理此售后工单");
  if (staff && write) await requireReviewOwner(tx,order,actor.id);
  const jobQuery=tx.select().from(jobs).where(eq(jobs.orderId,order.id));
  const [job] = write ? await jobQuery.for("update") : await jobQuery;
  const [last]=await tx.select({version:deliveries.version,buyerMessages:deliveries.buyerMessages}).from(deliveries)
    .where(eq(deliveries.orderId,order.id)).orderBy(desc(deliveries.version)).limit(1);
  const [counts]=await tx.select({total:buyerMessages}).from(orders).where(eq(orders.id,order.id));
  const deliveryVersion=last?.version ?? 0;
  const count=Number(counts.total);
  const numbered = staff ? await tx.select({no:messages.ticketNo,state:messages.ticketState}).from(messages).where(and(eq(messages.orderId,orderId),isNotNull(messages.ticketNo))) : [];
  const open = numbered.filter(ticket => ticket.state === "open");
  const reason=!["delivered","completed"].includes(order.status) ? "仅已交付的订单可发起修稿" : job && !["approved","closed"].includes(job.status) ? "这张订单已有内部制作任务"
    : (numbered.length || order.status === "completed") ? (open.length ? null : "当前没有待处理工单")
    : count<=(last?.buyerMessages ?? 0) ? "等待买家提交本版售后问题" : null;
  return {order,job,staff,artist,deliveryVersion,count,reason,open,numbered};
}

type WorkContext = Awaited<ReturnType<typeof context>>;
type HandoffState = {jobVersion:number|null; ticketNo:number|null; queued:boolean};

export async function latestAfterSaleBrief(tx:Transaction, orderId:string, deliveryVersion:number) {
  const [brief] = await tx.select({ticketNo:afterSaleWork.ticketNo,jobId:afterSaleWork.jobId}).from(afterSaleWork)
    .where(and(eq(afterSaleWork.orderId,orderId),eq(afterSaleWork.deliveryVersion,deliveryVersion)))
    .orderBy(desc(afterSaleWork.jobVersion)).limit(1);
  return brief;
}

async function automationHandoffState(tx:Transaction, ctx:WorkContext): Promise<HandoffState|null> {
  if (!ctx.staff || !["delivered","completed"].includes(ctx.order.status) || ctx.job?.mode === "automation") return null;
  if (!ctx.reason) return {jobVersion:ctx.job?.version ?? null, ticketNo:null, queued:false};
  if (ctx.job?.status !== "queued" || ctx.job.lease !== null) return null;
  const brief = await latestAfterSaleBrief(tx,ctx.order.id,ctx.deliveryVersion);
  if (brief?.jobId !== ctx.job.id || (brief.ticketNo !== null && !ctx.numbered.some(t => t.no === brief.ticketNo && t.state === "working"))) return null;
  return {jobVersion:ctx.job.version, ticketNo:brief.ticketNo, queued:true};
}

async function automaticArtist(tx:Transaction, ctx:WorkContext) {
  const base = await revisionBaseFiles(tx,ctx.order,ctx.job,ctx.deliveryVersion);
  const missing = [!base.previousPsdKey && "分层 PSD", !base.previousDeliveryEffect && !base.previousEffectKey && "效果图"].filter(Boolean);
  if (missing.length) throw conflict(`当前稿件缺少${missing.join("和")}，请上传完整手改稿再提交审核`);
  const ids = automationArtistIds();
  const [artist] = ids.length ? await tx.select({id:users.id,name:users.username}).from(users)
    .where(and(inArray(users.id,ids),ne(users.id,ctx.order.userId),eq(users.isActive,true),eq(users.isDesigner,true)))
    .orderBy(sql`RAND()`).limit(1).for("share") : [];
  if (!artist) throw new DispatchAutomationError(409,"当前没有可接手的自动画师，请检查画师配置");
  return artist;
}

function recordHandoff(tx:Transaction, jobId:string, version:number, actorId:string, artistName:string) {
  return tx.insert(automationReviewMessages).values({jobId,version,reviewerId:actorId,kind:"reassign",
    note:`售后修稿转交自动画师「${artistName}」`, attachments:[], createdAt:now});
}

export async function handoffQueuedAfterSaleWork(orderId:string,actor:DispatchActor,
    expected:{deliveryVersion:number;jobVersion:number;ticketNo:number|null}) {
  return (await getDb()).transaction(async tx=>{
    const ctx = await context(tx,orderId,actor,true);
    if (!ctx.staff) throw new DispatchAutomationError(403,"需要售后接待权限");
    const state = await automationHandoffState(tx,ctx);
    if (!ctx.job || !state?.queued || state.jobVersion!==expected.jobVersion || state.ticketNo!==expected.ticketNo ||
      ctx.deliveryVersion!==expected.deliveryVersion) throw conflict("修稿任务已更新，请刷新后重试");
    const artist = await automaticArtist(tx,ctx);
    await tx.update(jobs).set({mode:"automation",productionArtistId:artist.id,version:ctx.job.version+1,updatedAt:now})
      .where(eq(jobs.id,ctx.job.id));
    await recordHandoff(tx,ctx.job.id,ctx.job.version,actor.id,artist.name);
    return {jobId:ctx.job.id,status:"queued",route:"automation"};
  });
}

export async function readAfterSaleWork(orderId:string,actor:DispatchActor) {
  return (await getDb()).transaction(async tx=>{
    const ctx=await context(tx,orderId,actor,false);
    const {job,staff,artist,deliveryVersion,reason}=ctx;
    const mayHandle = staff && mayReviewOrder(ctx.order,actor);
    const recipient = job?.productionArtistId ?? ctx.order.designerUserId;
    const [checkArtist] = mayHandle && !reason && job?.mode === "automation" && recipient && recipient !== ctx.order.userId
      ? await tx.select({id:users.id,name:users.username}).from(users).where(eq(users.id,recipient)) : [];
    return {checkArtist:checkArtist ?? null,automationHandoff:mayHandle ? await automationHandoffState(tx,ctx) : null,eligible:mayHandle && !reason,route:job?.mode ?? "manual",deliveryVersion,jobId:job?.id ?? null,reason,
      manualTask:artist && job?.mode==="manual" && !["approved","closed"].includes(job.status) ? {
        jobId:job.id,version:job.version,effectKey:job.effectKey,psdKey:job.psdKey,note:job.revisionNote,attachments:job.revisionAttachments ?? [],
        canSubmit:job.status==="queued" || job.status==="failed",
      }:null};
  });
}

export async function requestAfterSaleWork(orderId:string,actor:DispatchActor,deliveryVersion:number,note:string,request:Identity,
    upload:(jobId:string)=>Promise<ReviewScreenshot[]>, ticketNo?:number, uploadDraft?:(jobId:string)=>Promise<DraftAssets>, automation?:{jobVersion:number|null},
    reminder?:{checkArtistId:string;artistCheck:ArtistCheckId}) {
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
    if (automation && (ctx.job?.mode === "automation" || (ctx.job?.version ?? null)!==automation.jobVersion || uploadDraft))
      throw conflict("修稿任务已更新，请刷新后重试");
    if (reminder && (automation || uploadDraft || ctx.job?.mode !== "automation" || reminder.checkArtistId === ctx.order.userId ||
        reminder.checkArtistId !== (ctx.job.productionArtistId ?? ctx.order.designerUserId)))
      throw conflict("接单画师已变化，请刷新后重新选择提醒");
    const productionArtist = automation ? await automaticArtist(tx,ctx) : null;
    const mode = productionArtist ? "automation" : ctx.job?.mode ?? "manual";
    if (ticketNo) await tx.update(messages).set({ticketState:"working"}).where(and(eq(messages.orderId,orderId),eq(messages.ticketNo,ticketNo)));
    const jobId=ctx.job?.id ?? randomUUID();
    const attachments=await upload(jobId);
    if (!uploadDraft && !note.trim() && !attachments.length) throw new DispatchAutomationError(400,"请填写修稿要求或添加标注图");
    const revisionNote=note.trim() || "请查看本轮修改附件。";
    const assets = uploadDraft ? await uploadDraft(jobId) : null;
    const status = assets ? "review" : "queued";
    const round = ctx.job ? (ctx.job.round === null ? null : ctx.job.round + 1) : deliveryVersion + 1;
    const newDraft = assets ? {...assets, comparisonKey:null, checks:null} : ctx.job?.checks?.flatStage ? {checks:{flatStage:"preview"}} : {};
    const version=(ctx.job?.version ?? 0)+1;
    if (ctx.job) {
      await preserveLiveDraft(tx,ctx.job);
      await tx.update(jobs).set({...newDraft,mode,productionArtistId:productionArtist?.id ?? ctx.job.productionArtistId,status,round,version,revisionNote,issue:null,
        revisionAttachments:attachments,error:null,lease:null,leaseExpiresAt:null,updatedAt:now}).where(eq(jobs.id,jobId));
    } else {
      if (!ctx.order.designerUserId) {
        if (!ctx.order.designerName) throw conflict("订单缺少接单画师");
        const owners=await tx.select({id:users.id}).from(users).where(and(eq(users.username,ctx.order.designerName),eq(users.isDesigner,true))).limit(2);
        if (owners.length !== 1) throw conflict("无法确认原接单画师");
        await tx.update(orders).set({designerUserId:owners[0].id}).where(eq(orders.id,orderId));
      }
      await tx.insert(jobs).values({id:jobId,orderId,mode,productionArtistId:productionArtist?.id,...newDraft,round,status,version,attempt:0,leaseRound:1,
        revisionNote,revisionAttachments:attachments,updatedAt:now});
    }
    if (productionArtist) await recordHandoff(tx,jobId,version-1,actor.id,productionArtist.name);
    if (assets) await archiveDraft(tx,{id:jobId,round},version,"replacement",assets,request);
    await tx.insert(afterSaleWork).values({orderId,jobId,actorId:actor.id,ticketNo,deliveryVersion,jobVersion:version,buyerMessages:ctx.count,
      note,attachments,...request,...reminder,createdAt:now});
    return {jobId,status,route:mode};
  });
}

export async function submitManualAfterSaleDraft(orderId:string,actor:DispatchActor,version:number,request:Identity,
    upload:(jobId:string)=>Promise<DraftAssets>, ticketNo?:number) {
  return (await getDb()).transaction(async tx=>{
    const {artist,staff,job,order,numbered,deliveryVersion}=await context(tx,orderId,actor,true);
    const staffDraft = ticketNo !== undefined;
    if (staffDraft && !staff) throw new DispatchAutomationError(403,"需要售后接待权限");
    if ((!staffDraft && !artist) || job?.mode!=="manual") throw new DispatchAutomationError(403,"仅当前接单画师可提交本单稿件");
    const [prior]=await tx.select({version:drafts.version,fingerprint:drafts.fingerprint}).from(drafts)
      .where(and(eq(drafts.jobId,job.id),eq(drafts.clientId,request.clientId)));
    if (prior) {
      if (prior.fingerprint!==request.fingerprint || prior.version!==version+1) throw conflict("同一提交标识的内容已改变");
      return {jobId:job.id,status:job.status,version:prior.version};
    }
    if (!["in_progress","delivered","completed"].includes(order.status) || job.version!==version || !["queued","failed"].includes(job.status))
      throw conflict("修稿任务已更新，请刷新后重试");
    if (staffDraft) {
      const brief = await latestAfterSaleBrief(tx,orderId,deliveryVersion);
      if (!["delivered","completed"].includes(order.status) || brief?.jobId!==job.id || brief.ticketNo!==ticketNo ||
        !numbered.some(t=>t.no===ticketNo && t.state==="working")) throw conflict("工单状态已更新，请刷新后重试");
    }
    const assets=await upload(job.id);
    if (job.status==="failed") await tx.insert(artworkFailures).values({jobId:job.id,version,round:job.round,
      reason:job.error || "制作中断",issue:job.issue,failedAt:job.updatedAt,action:"replace",handledAt:now});
    await archiveDraft(tx,job,version+1,staffDraft ? "replacement" : "artist",assets,request);
    if (staffDraft) await tx.insert(automationReviewMessages).values({jobId:job.id,version,reviewerId:actor.id,
      kind:"supplement",note:`为售后工单 #${ticketNo} 上传手改稿并提交审核`,attachments:[],createdAt:now});
    await tx.update(jobs).set({...assets,comparisonKey:null,checks:null,status:"review",version:version+1,error:null,issue:null,updatedAt:now})
      .where(eq(jobs.id,job.id));
    return {jobId:job.id,status:"review",version:version+1};
  });
}
