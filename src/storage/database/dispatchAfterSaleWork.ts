import { requireReviewOwner } from "./dispatchReviewer";
import { requireNoIntervention } from '@/lib/dispatchAutomationError';
import { mayReviewOrder } from "@/lib/dispatchReviewer";
import { deliveryIsoTime } from "@/lib/dispatchDeliveryHistory";
import { automaticRepairBrief, requestedHollow, revisionFinish, revisionHollow } from "@/lib/dispatchRevisionFinish";
import { isServiceFollowUp, requestsIntervention, serviceTopics } from '@/lib/dispatchTicketMessages';
import { previousDelivery } from "@/lib/dispatchDeliveryHistory";
import { isImageOnly } from "@/lib/dispatchTemplates";
import {createHash,randomUUID} from "node:crypto";
import {and,asc,desc,eq,gte,inArray,isNotNull,ne,or,sql} from "drizzle-orm";
import {automationArtistIds} from "@/lib/dispatchAutomationArtists";
import type {ArtistCheckId} from "@/lib/dispatchArtistChecks";
import type {DispatchActor} from "@/lib/dispatchActor";
import {getDb} from "./client";
import {dispatchRevisionMessages as messages,dispatchOrders as orders,dispatchDeliveryVersions as deliveries,users} from "./shared/schema";
import {artworkFailures,automationReviewMessages,automationJobs as jobs,automationDrafts as drafts,afterSaleWork,afterSaleStarts,automationSettings, type ReviewScreenshot} from "./shared/dispatchAutomationSchema";
import {DispatchAutomationError,archiveDraft,currentTicketBuyerMessages,preserveLiveDraft,resetFlatApproval,restartApprovedPlate,revisionBaseFiles,verifyAssets,type ArchivedAssets} from "./dispatchAutomation";
import {buyerMessages} from "./dispatchOrderManager";

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0];
type Identity = {clientId:string; fingerprint:string};
type TicketBrief = {ticketNo:number; buyerMessageId?:string};
type UploadDraft = (jobId:string, imageOnly:boolean) => Promise<ArchivedAssets>;
const now = sql`UTC_TIMESTAMP(3)`;
const conflict = (reason: string) => new DispatchAutomationError(409,reason);

// Both buyer replies and staff actions lock the same order before reading its messages.
async function requireCurrentBrief(tx:Transaction,orderId:string,ticket:TicketBrief,state:'open'|'working') {
  const brief=await currentTicketBuyerMessages(tx,orderId,ticket.ticketNo,state);
  if (!ticket.buyerMessageId || ticket.buyerMessageId !== brief.at(-1)?.id)
    throw new DispatchAutomationError(409,'买家有新留言，请核对本工单最新要求后再提交','BUYER_MESSAGE_CHANGED');
  return brief;
}

async function context(tx:Transaction,orderId:string,actor:DispatchActor,write:boolean) {
  const query = tx.select().from(orders).where(eq(orders.id,orderId));
  const [order] = write ? await query.for("update") : await query;
  if (!order) throw new DispatchAutomationError(404,"订单不存在");
  const staff = actor.isAdmin && (actor.id !== order.userId || (actor.afterSaleDesk === true && ['delivered','completed'].includes(order.status)));
  const artist = actor.id !== order.userId && (actor.isDesigner || actor.isAdmin) && (order.designerUserId ? order.designerUserId===actor.id : actor.isDesigner && order.designerName===actor.username);
  if (!staff && !artist) throw new DispatchAutomationError(403,"没有权限处理此售后工单");
  if (staff && write) await requireReviewOwner(tx,order,actor.id);
  if (write) requireNoIntervention(order);
  const jobQuery=tx.select().from(jobs).where(eq(jobs.orderId,order.id));
  const [job] = write ? await jobQuery.for("update") : await jobQuery;
  const [last]=await tx.select({version:deliveries.version,buyerMessages:deliveries.buyerMessages}).from(deliveries)
    .where(eq(deliveries.orderId,order.id)).orderBy(desc(deliveries.version)).limit(1);
  const [counts]=await tx.select({total:buyerMessages}).from(orders).where(eq(orders.id,order.id));
  const deliveryVersion=last?.version ?? 0;
  const count=Number(counts.total);
  const numbered = staff || (artist && job?.mode === "manual" && ["delivered","completed"].includes(order.status))
    ? await tx.select({no:messages.ticketNo,state:messages.ticketState}).from(messages).where(and(eq(messages.orderId,orderId),isNotNull(messages.ticketNo))) : [];
  const open = numbered.filter(ticket => ticket.state === "open");
  const reason=order.interventionMessageId ? '订单已暂停，请先联系接待人' : !["delivered","completed"].includes(order.status) ? "仅已交付的订单可发起修稿" : job && !["approved","closed"].includes(job.status) ? "这张订单已有内部制作任务"
    : (numbered.length || order.status === "completed") ? (open.length ? null : "当前没有待处理工单")
    : count<=(last?.buyerMessages ?? 0) ? "等待买家提交本版售后问题" : null;
  return {order,job,staff,artist,deliveryVersion,count,reason,open,numbered};
}

type WorkContext = Awaited<ReturnType<typeof context>>;
type HandoffState = {jobVersion:number|null; ticketNo:null; queued:false} |
  {jobVersion:number; ticketNo:number|null; queued:true; note:string; attachmentCount:number; plate:boolean};

export async function latestAfterSaleBrief(tx:Transaction, orderId:string, deliveryVersion:number) {
  const [brief] = await tx.select({ticketNo:afterSaleWork.ticketNo,jobId:afterSaleWork.jobId,jobVersion:afterSaleWork.jobVersion}).from(afterSaleWork)
    .where(and(eq(afterSaleWork.orderId,orderId),eq(afterSaleWork.deliveryVersion,deliveryVersion)))
    .orderBy(desc(afterSaleWork.jobVersion)).limit(1);
  return brief;
}

async function automationHandoffState(tx:Transaction, ctx:WorkContext): Promise<HandoffState|null> {
  if (ctx.job?.checks?.layerRevision) return null;
  if (!ctx.staff || !["delivered","completed"].includes(ctx.order.status) || ctx.job?.mode === "automation") return null;
  if (!ctx.reason) return ctx.order.afterSalePreference ? null : {jobVersion:ctx.job?.version ?? null, ticketNo:null, queued:false};
  if (!ctx.job || !["queued","processing"].includes(ctx.job.status) || ctx.job.lease !== null) return null;
  const brief = await latestAfterSaleBrief(tx,ctx.order.id,ctx.deliveryVersion);
  if (brief?.jobId !== ctx.job.id || (brief.ticketNo !== null && !ctx.numbered.some(t => t.no === brief.ticketNo && t.state === "working"))) return null;
  return {jobVersion:ctx.job.version, ticketNo:brief.ticketNo, queued:true, note:ctx.job.revisionNote,
    attachmentCount:ctx.job.revisionAttachments?.length ?? 0, plate:ctx.job.checks?.flatStage==='approved'};
}

export async function requireRevisionBase(tx:Transaction, ctx:Pick<WorkContext,'job'|'order'|'deliveryVersion'>) {
  // A two-stage artist has already supplied a flat pair; its PSD may not exist yet.
  if (ctx.job && !['closed','approved'].includes(ctx.job.status) && ctx.job.checks?.flatStage && ctx.job.effectKey && ctx.job.comparisonKey && !ctx.job.psdKey) return;
  const base = await revisionBaseFiles(tx,ctx.order,ctx.job,ctx.deliveryVersion);
  const missing = [!isImageOnly(ctx.order.materialTemplate) && !base.previousPsdKey && "分层 PSD", !base.previousDeliveryEffect && !base.previousEffectKey && "效果图"].filter(Boolean);
  if (missing.length) throw conflict(`当前稿件缺少${missing.join("和")}，请上传完整手改稿再提交审核`);
}

async function automaticArtist(tx:Transaction, ctx:WorkContext) {
  await requireRevisionBase(tx,ctx);
  const ids = automationArtistIds();
  const [artist] = ids.length ? await tx.select({id:users.id,name:users.username}).from(users)
    .where(and(inArray(users.id,ids),ne(users.id,ctx.order.userId),eq(users.isActive,true),eq(users.isDesigner,true)))
    .orderBy(sql`RAND()`).limit(1).for("share") : [];
  if (!artist) throw new DispatchAutomationError(409,"当前没有可接手的自动画师，请检查画师配置");
  return artist;
}

function recordHandoff(tx:Transaction, jobId:string, version:number, actorId:string, artistName:string, automatic=true, additionalNote?:string) {
  const note = `售后修稿转交${automatic ? '自动' : '人工'}画师「${artistName}」`;
  return tx.insert(automationReviewMessages).values({jobId,version,reviewerId:actorId,kind:"reassign",
    note:additionalNote ? `${note}\n${additionalNote}` : note, attachments:[], createdAt:now});
}

export async function handoffQueuedAfterSaleWork(orderId:string,actor:DispatchActor,
    expected:{deliveryVersion:number;jobVersion:number;ticketNo:number|null;buyerMessageId?:string;additionalNote?:string}) {
  return (await getDb()).transaction(async tx=>{
    const ctx = await context(tx,orderId,actor,true);
    if (!ctx.staff) throw new DispatchAutomationError(403,"需要售后接待权限");
    const state = await automationHandoffState(tx,ctx);
    if (!ctx.job || !state?.queued || state.jobVersion!==expected.jobVersion || state.ticketNo!==expected.ticketNo ||
      ctx.deliveryVersion!==expected.deliveryVersion) throw conflict("修稿任务已更新，请刷新后重试");
    if (expected.ticketNo !== null) await requireCurrentBrief(tx,orderId,{ticketNo:expected.ticketNo,buyerMessageId:expected.buyerMessageId},'working');
    // Only the reviewer's explicit instruction belongs in the artist brief, never the private conversation.
    const note = expected.additionalNote?.trim();
    if (note && state.plate) throw conflict('画面已确认，请先退回修改再补充要求');
    if (note && (requestsIntervention(note) || isServiceFollowUp({text:note,attachmentCount:0},true)))
      throw new DispatchAutomationError(400,'请只填写修稿要求，暂停、退款或咨询请在订单沟通中处理');
    const revisionNote = [state.note,note].filter(Boolean).join('\n');
    if (note && (note.length>2000 || revisionNote.length>16000))
      throw new DispatchAutomationError(400,'补充要求过长，请精简后再转交');
    const update = note ? {revisionNote,checks:resetFlatApproval(ctx.job.checks,note)} : await restartApprovedPlate(tx,ctx.job);
    const artist = await automaticArtist(tx,ctx);
    await tx.update(jobs).set({...update,mode:"automation",productionArtistId:artist.id,version:ctx.job.version+1,status:"queued",
      workerStage:null,workerProgressAt:null,leaseRound:0,lease:null,leaseExpiresAt:null,updatedAt:now})
      .where(eq(jobs.id,ctx.job.id));
    await recordHandoff(tx,ctx.job.id,ctx.job.version,actor.id,artist.name,true,note);
    return {jobId:ctx.job.id,status:"queued",route:"automation"};
  });
}

async function manualPhase(tx: Transaction, ctx: WorkContext) {
  if (!ctx.artist || ctx.job?.mode !== "manual" || !['delivered','completed'].includes(ctx.order.status)) return null;
  const brief = await latestAfterSaleBrief(tx,ctx.order.id,ctx.deliveryVersion);
  if (brief?.jobId!==ctx.job.id) return null;
  return brief.ticketNo===null ? (ctx.numbered.length ? null : brief)
    : ctx.numbered.some(t => t.no === brief.ticketNo && t.state === "working") ? brief : null;
}

export async function startManualAfterSaleWork(orderId:string,actor:DispatchActor,expected:{ticketNo:number;version:number}) {
  return (await getDb()).transaction(async tx => {
    const ctx = await context(tx,orderId,actor,true);
    const {job,order} = ctx;
    if (!ctx.artist || job?.mode !== "manual") throw new DispatchAutomationError(403,"仅当前接单画师可开始修稿");
    if ((await manualPhase(tx,ctx))?.ticketNo !== expected.ticketNo)
      throw conflict("工单状态已更新，请刷新后重试");
    if (job.status === "processing" && job.version === expected.version + 1 && job.workerProgressAt)
      return {version:job.version,startedAt:deliveryIsoTime(job.workerProgressAt)};
    if (job.status !== "queued" || job.version !== expected.version) throw conflict("修稿任务已更新，请刷新后重试");
    // A manual acknowledgement has no worker lease or heartbeat timeout.
    const version = job.version + 1;
    await tx.update(jobs).set({status:"processing",version,workerStage:null,workerProgressAt:now,
      lease:null,leaseExpiresAt:null,updatedAt:now}).where(eq(jobs.id,job.id));
    const [saved] = await tx.select({startedAt:jobs.workerProgressAt}).from(jobs).where(eq(jobs.id,job.id));
    await tx.insert(afterSaleStarts).values({jobId:job.id,version,artistId:actor.id,plate:false,startedAt:saved.startedAt!});
    return {version,startedAt:deliveryIsoTime(saved.startedAt)};
  });
}

async function manualBrief(tx:Transaction, order:WorkContext['order'], job:typeof jobs.$inferSelect) {
  const attachments = job.revisionAttachments ?? [];
  if (['delivered','completed'].includes(order.status)) return {note:job.revisionNote,attachments};
  // The worker brief can include private multi-line chat and buyer uploads. The
  // order already carries the formal requirements; only forward staff annotations.
  const messages = await tx.select({note:automationReviewMessages.note}).from(automationReviewMessages)
    .where(and(eq(automationReviewMessages.jobId,job.id),ne(automationReviewMessages.reviewerId,order.userId),
      inArray(automationReviewMessages.kind,['revise','revise_layers','supplement'])))
    .orderBy(asc(automationReviewMessages.version));
  const notes = messages.map(message=>message.note).filter(Boolean);
  const hollow = revisionHollow(job.checks);
  if (hollow !== undefined) notes.push(`本轮工艺：${hollow ? '镂空' : '实底，不要镂空'}`);
  return {note:notes.join('\n').slice(-16000),
    attachments:attachments.filter(image=>'key' in image)};
}

async function manualFeedback(tx:Transaction,order:WorkContext['order'],job:typeof jobs.$inferSelect,phaseVersion?:number) {
  if (!job.effectKey || !['queued','processing','failed'].includes(job.status) ||
      (order.status!=='in_progress' && phaseVersion===undefined)) return;
  // A PSD-only replacement can reuse the same effect. Check the newest draft
  // first, not the most recent return that happens to share its effect key.
  const events=automationReviewMessages;
  const [draft]=await tx.select({version:drafts.version,effect:drafts.effectKey,psd:drafts.psdKey,
    checks:drafts.checks,note:events.note}).from(drafts)
    .leftJoin(events,and(eq(events.jobId,drafts.jobId),eq(events.version,drafts.version),inArray(events.kind,['revise','revise_layers']),ne(events.reviewerId,order.userId)))
    .where(and(eq(drafts.jobId,job.id),gte(drafts.version,phaseVersion ?? 0)))
    .orderBy(desc(drafts.version)).limit(1);
  if (!draft || draft.note===null || draft.version>=job.version || draft.effect!==job.effectKey || draft.psd!==job.psdKey ||
      draft.checks?.supersededBeforeReview===true) return;
  const [changed]=await tx.select({version:events.version}).from(events)
    .where(and(eq(events.jobId,job.id),eq(events.kind,'buyer'),gte(events.version,draft.version))).limit(1);
  if (!changed) return {version:draft.version,note:draft.note};
}

export async function readAfterSaleWork(orderId:string,actor:DispatchActor) {
  return (await getDb()).transaction(async tx=>{
    const ctx=await context(tx,orderId,actor,false);
    const {job,staff,artist,deliveryVersion,reason}=ctx;
    const phase=await manualPhase(tx,ctx);
    const mayHandle = staff && mayReviewOrder(ctx.order,actor);
    const preference = mayHandle && !reason ? ctx.order.afterSalePreference : null;
    const [nextArtist] = preference ? await tx.select({name:users.username,isDesigner:users.isDesigner}).from(users).where(eq(users.id,preference.artistId)) : [];
    const route = preference ? nextArtist?.isDesigner && automationArtistIds().includes(preference.artistId) ? "automation" : "manual" : job?.mode ?? "manual";
    const recipient = job?.productionArtistId ?? ctx.order.designerUserId;
    const [checkArtist] = mayHandle && !reason && !preference && route === "automation" && recipient && recipient !== ctx.order.userId
      ? await tx.select({id:users.id,name:users.username}).from(users).where(eq(users.id,recipient)) : [];
    return {imageOnly:isImageOnly(ctx.order.materialTemplate),hollow:revisionHollow(job?.checks) ?? ctx.order.hollow,checkArtist:checkArtist ?? null,automationHandoff:mayHandle && !ctx.order.interventionMessageId ? await automationHandoffState(tx,ctx) : null,eligible:mayHandle && !reason,route,deliveryVersion,jobId:job?.id ?? null,reason,
      afterSaleRevision:preference?.revision ?? null,afterSaleArtist:nextArtist?.name ?? null,
      manualTask:artist && job?.mode==="manual" && !["approved","closed"].includes(job.status) ? {
        jobId:job.id,version:job.version,effectKey:job.effectKey,psdKey:job.psdKey,...await manualBrief(tx,ctx.order,job),
        ticketNo:phase?.ticketNo ?? null, feedback:await manualFeedback(tx,ctx.order,job,phase?.jobVersion),
        startedAt:job.status==="processing" ? deliveryIsoTime(job.workerProgressAt) : null,
        canSubmit:!ctx.order.interventionMessageId && ["queued","processing","failed"].includes(job.status),
      }:null};
  });
}

type Consent = NonNullable<NonNullable<WorkContext['order']['afterSalePreference']>['autoRepair']>;
export type PlannedRepair = Consent & {orderId:string; revision:string; ticketNo:number; messageId:string; note:string};

// Only the server's post-commit callback has the consumed authorization. Never
// accept an actor or a normalized work brief from the buyer's request body.
export async function dispatchPlannedRepair(plan:PlannedRepair) {
  const db=await getDb();
  const [actor]=await db.select({id:users.id,username:users.username,isAdmin:users.isAdmin,isReviewer:users.isReviewer,
    isDesigner:users.isDesigner}).from(users).where(and(eq(users.id,plan.actorId),eq(users.isActive,true)));
  if (!actor || actor.id!==plan.actorId || !actor.isAdmin) throw conflict('派修授权已失效');
  const identity={clientId:'auto'+plan.messageId.replaceAll('-',''),fingerprint:createHash('sha256').update(JSON.stringify(plan)).digest('hex')};
  return requestAfterSaleWork(plan.orderId,actor,plan.deliveryVersion,plan.note,identity,async()=>[],
    {ticketNo:plan.ticketNo,buyerMessageId:plan.messageId,consent:plan},undefined,undefined,undefined,plan.revision);
}

async function checkPlannedRepair(tx:Transaction,ctx:WorkContext,plan:PlannedRepair) {
  const {order,job,numbered}=ctx;
  if (process.env.DISPATCH_OPT_IN_REPAIRS!=='1' || order.status!=='completed' || order.reviewerId!==plan.reviewerId ||
      (job?.version ?? null)!==plan.jobVersion || numbered.filter(t=>t.state!=='resolved').length!==1 ||
      !order.afterSalePreference || !automationArtistIds().includes(order.afterSalePreference.artistId))
    throw conflict('派修授权已失效');
  // The callback runs after the buyer's request. A final acknowledgement must
  // never hide an intervening edit, staff reply or question about the brief.
  const start=tx.select({at:messages.createdAt}).from(messages).where(eq(messages.id,plan.messageId));
  const [application,...replies]=await tx.select().from(messages)
    .where(and(eq(messages.orderId,order.id),gte(messages.createdAt,start)))
    .orderBy(asc(messages.createdAt),asc(messages.id));
  if (application?.id!==plan.messageId || application.senderId!==order.userId || application.role!=='buyer' ||
      !application.afterReceipt || application.quotedTicket || application.ticketNo!==plan.ticketNo || application.ticketState!=='open' ||
      automaticRepairBrief(application)!==plan.note || requestedHollow(plan.note)===(revisionHollow(job?.checks) ?? order.hollow))
    throw conflict('需人工核对本次修改');
  for (const reply of replies) {
    const topics=serviceTopics(reply.text);
    if (reply.role!=='buyer' || reply.senderId!==order.userId || !reply.afterReceipt || reply.beforeDelivery || reply.ticketNo ||
        (reply.quotedTicket!==null && reply.quotedTicket!==plan.ticketNo) || requestsIntervention(reply.text) ||
        !isServiceFollowUp(reply,true) || topics?.some(topic=>topic!=='progress' && topic!=='submissions'))
      throw conflict('需人工核对本次修改');
  }
  return replies.at(-1)?.id ?? application.id;
}

export async function requestAfterSaleWork(orderId:string,actor:DispatchActor,deliveryVersion:number,note:string,request:Identity,
    upload:(jobId:string)=>Promise<ReviewScreenshot[]>, ticket?:TicketBrief & {consent?:PlannedRepair}, uploadDraft?:UploadDraft, automation?:{jobVersion:number|null},
    reminder?:{checkArtistId:string;artistCheck:ArtistCheckId}, afterSaleRevision?:string|null) {
  const ticketNo = ticket?.ticketNo;
  return (await getDb()).transaction(async tx=>{
    if (ticket?.consent) {
      // Lock in the same order as a worker claim: policy, order, then job.
      const [policy]=await tx.select({enabled:automationSettings.enabled}).from(automationSettings).where(eq(automationSettings.id,1)).for('share');
      if (!policy?.enabled) throw conflict('自动派修已关闭');
    }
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
    if (ticket) {
      const buyerMessageId=ticket.consent ? await checkPlannedRepair(tx,ctx,ticket.consent) : ticket.buyerMessageId;
      const brief=await requireCurrentBrief(tx,orderId,{ticketNo:ticket.ticketNo,buyerMessageId},'open');
      const service=ctx.order.serviceState;
      // Staff dispatch acknowledges only the reviewed ticket, never another ticket's hold.
      if (!ticket.consent && service?.phase && (service.handoff || service.pending?.pilot || service.blockDelivery)) {
        const targetIds=[...(service.pending?.ids ?? []),...(service.clarification ?? [])];
        if (service.handoff) targetIds.push(service.handoff.id);
        if (!targetIds.length || !targetIds.every(id=>brief.some(m=>m.id===id)))
          throw conflict('请先核对其他工单或订单沟通中的待处理要求');
        await tx.update(orders).set({serviceDue:null,serviceState:{...service,revision:randomUUID(),phase:'human',human:true,
          reason:undefined,handoff:undefined,pending:undefined,clarification:undefined,blockDelivery:undefined}}).where(eq(orders.id,orderId));
      }
    }
    if (automation && (ctx.order.afterSalePreference || ctx.job?.mode === "automation" || (ctx.job?.version ?? null)!==automation.jobVersion || uploadDraft))
      throw conflict("修稿任务已更新，请刷新后重试");
    if (reminder && (ctx.order.afterSalePreference || automation || uploadDraft || ctx.job?.mode !== "automation" || reminder.checkArtistId === ctx.order.userId ||
        reminder.checkArtistId !== (ctx.job.productionArtistId ?? ctx.order.designerUserId)))
      throw conflict("接单画师已变化，请刷新后重新选择提醒");
    const preference = !uploadDraft && !automation ? ctx.order.afterSalePreference : null;
    if (!uploadDraft && !automation && (preference?.revision ?? null)!==(afterSaleRevision ?? null))
      throw conflict("售后画师已变化，请刷新后重新提交");
    const [planned] = preference ? await tx.select({id:users.id,name:users.username,isDesigner:users.isDesigner}).from(users)
      .where(and(eq(users.id,preference.artistId),eq(users.isActive,true),ne(users.id,ctx.order.userId),or(eq(users.isDesigner,true),eq(users.isAdmin,true))))
      .for("share") : [];
    if (preference && planned?.id!==preference.artistId) throw conflict("所选售后画师已不可用，请重新选择");
    const plannedAutomatic = !!planned?.isDesigner && automationArtistIds().includes(planned.id);
    if (ticket?.consent && !plannedAutomatic) throw conflict('自动画师已不可用');
    const productionArtist = automation ? await automaticArtist(tx,ctx) : null;
    const mode = planned ? (plannedAutomatic ? "automation" : "manual") : productionArtist ? "automation" : ctx.job?.mode ?? "manual";
    const productionArtistId = planned ? (plannedAutomatic ? planned.id : null) : productionArtist?.id ?? ctx.job?.productionArtistId;
    if (!uploadDraft && mode==='automation' && !productionArtist) {
      if (!planned) {
        const id=productionArtistId ?? ctx.order.designerUserId;
        const [available]=id && id!==ctx.order.userId && automationArtistIds().includes(id) ? await tx.select({id:users.id}).from(users)
          .where(and(eq(users.id,id),eq(users.isActive,true),eq(users.isDesigner,true))).for('share') : [];
        if (!available || available.id!==id) throw conflict('原画师已不可用，请重新指定售后画师');
      }
      await requireRevisionBase(tx,ctx);
    }
    const finish = revisionFinish(ctx.job?.checks,note);
    if (ticketNo) await tx.update(messages).set({ticketState:"working"}).where(and(eq(messages.orderId,orderId),eq(messages.ticketNo,ticketNo)));
    const jobId=ctx.job?.id ?? randomUUID();
    const attachments=await upload(jobId);
    if (!uploadDraft && !note.trim() && !attachments.length) throw new DispatchAutomationError(400,"请填写修稿要求或添加标注图");
    const revisionNote=note.trim() || "请查看本轮修改附件。";
    const checks = finish.revisionHollow === undefined ? null : finish;
    const imageOnly = isImageOnly(ctx.order.materialTemplate);
    const assets = uploadDraft ? {...verifyAssets(jobId,await uploadDraft(jobId,imageOnly),imageOnly),comparisonKey:null,checks} : null;
    const status = assets ? "review" : "queued";
    const round = ctx.job ? (ctx.job.round === null ? null : ctx.job.round + 1) : deliveryVersion + 1;
    // Legacy artist jobs can also have numbered tickets. Only a new opt-in,
    // two-stage history or a finish change requires the preview protocol here.
    const preview = !!ticket?.consent || ctx.job?.checks?.flatStage || finish.revisionHollow !== undefined;
    const newDraft = assets ?? {checks:preview ? {...finish,flatStage:"preview"} : checks};
    const version=(ctx.job?.version ?? 0)+1;
    if (planned) {
      if (!plannedAutomatic) {
        const [published] = await tx.select({version:deliveries.version}).from(deliveries).where(eq(deliveries.orderId,orderId)).limit(1);
        // Preserve the original attribution before handing the open correction to a manual artist.
        if (!published) await tx.insert(deliveries).values({...previousDelivery(ctx.order),orderId});
      }
      await tx.update(orders).set({afterSalePreference:null,...(!plannedAutomatic && {designerUserId:planned.id,designerName:planned.name})}).where(eq(orders.id,orderId));
    }
    if (ctx.job) {
      await preserveLiveDraft(tx,ctx.job);
      await tx.update(jobs).set({...newDraft,mode,productionArtistId,status,round,version,revisionNote,issue:null,
        revisionAttachments:attachments,error:null,lease:null,leaseExpiresAt:null,workerStage:null,workerProgressAt:null,
        questionId:null,replyUntil:null,updatedAt:now}).where(eq(jobs.id,jobId));
    } else {
      if (!ctx.order.designerUserId && (!planned || plannedAutomatic)) {
        if (!ctx.order.designerName) throw conflict("订单缺少接单画师");
        const owners=await tx.select({id:users.id}).from(users).where(and(eq(users.username,ctx.order.designerName),eq(users.isDesigner,true))).limit(2);
        if (owners.length !== 1) throw conflict("无法确认原接单画师");
        await tx.update(orders).set({designerUserId:owners[0].id}).where(eq(orders.id,orderId));
      }
      await tx.insert(jobs).values({id:jobId,orderId,mode,productionArtistId,...newDraft,round,status,version,attempt:0,leaseRound:1,
        revisionNote,revisionAttachments:attachments,updatedAt:now});
    }
    if (productionArtist) await recordHandoff(tx,jobId,version-1,actor.id,productionArtist.name);
    if (planned && planned.id !== (ctx.job?.productionArtistId ?? ctx.order.designerUserId))
      await recordHandoff(tx,jobId,version-1,actor.id,planned.name,plannedAutomatic);
    if (assets) await archiveDraft(tx,{id:jobId,round},version,"replacement",assets,actor.id,request);
    await tx.insert(afterSaleWork).values({orderId,jobId,actorId:actor.id,ticketNo,deliveryVersion,jobVersion:version,buyerMessages:ctx.count,
      note,attachments,...request,...reminder,createdAt:now});
    return {jobId,status,route:mode};
  });
}

export async function submitManualAfterSaleDraft(orderId:string,actor:DispatchActor,version:number,request:Identity,
    upload:UploadDraft, ticket?:TicketBrief) {
  return (await getDb()).transaction(async tx=>{
    const {artist,staff,job,order,numbered,deliveryVersion}=await context(tx,orderId,actor,true);
    const staffDraft = ticket !== undefined;
    if (staffDraft && !staff) throw new DispatchAutomationError(403,"需要售后接待权限");
    if ((!staffDraft && !artist) || job?.mode!=="manual") throw new DispatchAutomationError(403,"仅当前接单画师可提交本单稿件");
    const [prior]=await tx.select({version:drafts.version,fingerprint:drafts.fingerprint}).from(drafts)
      .where(and(eq(drafts.jobId,job.id),eq(drafts.clientId,request.clientId)));
    if (prior) {
      if (prior.fingerprint!==request.fingerprint || prior.version!==version+1) throw conflict("同一提交标识的内容已改变");
      return {jobId:job.id,status:job.status,version:prior.version};
    }
    if (!["in_progress","delivered","completed"].includes(order.status) || job.version!==version || !["queued","processing","failed"].includes(job.status))
      throw conflict("修稿任务已更新，请刷新后重试");
    if (staffDraft) {
      const {ticketNo} = ticket;
      const brief = await latestAfterSaleBrief(tx,orderId,deliveryVersion);
      if (!["delivered","completed"].includes(order.status) || brief?.jobId!==job.id || brief.ticketNo!==ticketNo ||
        !numbered.some(t=>t.no===ticketNo && t.state==="working")) throw conflict("工单状态已更新，请刷新后重试");
      await requireCurrentBrief(tx,orderId,ticket,'working');
    }
    const checks = revisionHollow(job.checks) === undefined ? null : revisionFinish(job.checks);
    const imageOnly = isImageOnly(order.materialTemplate);
    const assets={...verifyAssets(job.id,await upload(job.id,imageOnly),imageOnly),comparisonKey:null,checks};
    if (job.status==="failed") await tx.insert(artworkFailures).values({jobId:job.id,version,round:job.round,
      reason:job.error || "制作中断",issue:job.issue,failedAt:job.updatedAt,action:"replace",handledAt:now});
    await archiveDraft(tx,job,version+1,staffDraft ? "replacement" : "artist",assets,actor.id,request);
    await tx.update(jobs).set({...assets,status:"review",version:version+1,error:null,issue:null,updatedAt:now})
      .where(eq(jobs.id,job.id));
    return {jobId:job.id,status:"review",version:version+1};
  });
}
