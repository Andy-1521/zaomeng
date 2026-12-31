import { createHash, randomUUID } from 'node:crypto';
import {enqueueReception,receptionPolicy,productionStage,replyTemplate} from './dispatchReception';
import {requirementSummary} from '@/lib/dispatchReception';
import type { PlannedRepair } from './dispatchAfterSaleWork';
import { and, asc, count, eq, gte, inArray, lt, notExists, sql } from "drizzle-orm";
import { requireReviewOwner } from "./dispatchReviewer";
import { productionConversation } from './dispatchRequirements';
import { isServiceFollowUp, repairFeeInquiry, requestsIntervention, serviceTopics } from '@/lib/dispatchTicketMessages';
import { cancellationPending } from '@/lib/dispatchCancellation';
import { isImageOnly, requiresInitialPsdPair } from '@/lib/dispatchTemplates';
import { automaticRepairBrief, revisionHollow } from '@/lib/dispatchRevisionFinish';
import { suggestServiceReply, type ServiceReplyFacts } from '@/lib/dispatchServiceReply';
import type { StoredRevisionMessage } from '@/lib/dispatchRevisionConversation';
import { mayReviewOrder } from "@/lib/dispatchReviewer";
import { buyerTicketProgress, ticketProgressFor, type TicketReview } from "@/lib/dispatchTicketProgress";
import { deliveryIsoTime } from '@/lib/dispatchDeliveryHistory';
import { isWorkerInterruption } from '@/lib/dispatchFailure';
import { reviewRounds, withdrawnRepair } from '@/lib/dispatchReviewRounds';
import { afterSaleTimeline } from "@/lib/dispatchAfterSaleTimeline";
import type { DispatchActor } from "@/lib/dispatchActor";
import { getRevisionRole, RevisionAccessError, revisionConversation, revisionSenderIds, type RevisionSubmission } from "@/lib/dispatchRevisionConversation";
import { afterSaleWork as work, afterSaleStarts, automationReviewMessages as decisions, automationJobs, artworkFailures, automationApprovals as approvals, automationDrafts as drafts } from "./shared/dispatchAutomationSchema";
import { activeRevisionJobs, deliveryArchive } from "./dispatchOrderManager";
import { pendingReplyTicketsSql } from './dispatchTicketReplies';
import { getDb } from "./client";
import { dispatchOrders, dispatchRevisionMessages, supportTickets, users } from "./shared/schema";

type ReviewRecord = TicketReview & {accountId?:string | null};

type ConversationTx = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>['transaction']>[0]>[0];

// The order lock serializes a hold with claims, handoffs and delivery. A hold is not
// a failed drawing: leave submitted drafts, prior approvals and real failures intact.
async function handleIntervention(tx:ConversationTx, order:{id:string;interventionMessageId:string|null},
  stored:StoredRevisionMessage[], canResume:boolean, added?:StoredRevisionMessage, submission?:RevisionSubmission) {
  const trigger = added?.role === 'buyer' && requestsIntervention(added.text) ? added : undefined;
  const messageId = order.interventionMessageId ?? trigger?.id;
  const latest = added?.role === 'buyer' ? added : stored.findLast(m => m.role === 'buyer');
  if (added?.resumesIntervention) {
    if (!canResume) throw new RevisionAccessError(403,'仅接待人可解除暂停');
    if (!order.interventionMessageId || order.interventionMessageId !== added.resumesIntervention || !latest ||
        submission?.buyerMessageId !== latest.id || !added.text.trim() || added.resolvesTicket || added.waitMinutes)
      throw new RevisionAccessError(409,'暂停状态或买家留言已更新，请核对最新留言再解除暂停');
    await tx.update(dispatchOrders).set({interventionMessageId:null,updatedAt:sql`UTC_TIMESTAMP()`}).where(eq(dispatchOrders.id,order.id));
    return;
  }
  if (!messageId) return;
  if (added?.waitMinutes || added?.resolvesTicket) throw new RevisionAccessError(409,'请先处理买家的人工介入请求');
  const query = tx.select().from(automationJobs).where(eq(automationJobs.orderId,order.id));
  const start = !!trigger && !order.interventionMessageId;
  const [job] = start ? await query.for('update') : await query;
  const willQueue = job?.mode === 'automation' && (job.status === 'queued' || job.status === 'processing');
  if (start) {
    await tx.update(dispatchOrders).set({interventionMessageId:messageId,updatedAt:sql`UTC_TIMESTAMP()`}).where(eq(dispatchOrders.id,order.id));
    if (job?.mode === 'automation' && (willQueue || job.questionId || job.replyUntil)) {
      await tx.update(automationJobs).set({questionId:null,replyUntil:null,
        ...(willQueue && {status:'queued' as const, lease:null,leaseExpiresAt:null,leaseRound:0,
          workerStage:null,workerProgressAt:null,version:job.version+1,updatedAt:sql`UTC_TIMESTAMP(3)`}),
      }).where(eq(automationJobs.id,job.id));
    }
  }
  return {messageId,buyerMessageId:latest?.id ?? messageId,canResume,willQueue:!!willQueue};
}

async function ticketReviewRecords(tx: Pick<Awaited<ReturnType<typeof getDb>>, 'select'>, orderId:string, showReviewers:boolean) {
  // Keep unnumbered briefs as boundaries: an older ticket must not inherit their drafts.
  const phases = await tx.select({version:work.jobVersion,ticketNo:work.ticketNo,jobId:work.jobId,actor:work.actorId,at:work.createdAt,clientId:work.clientId})
    .from(work).where(eq(work.orderId,orderId)).orderBy(asc(work.jobVersion));
  const first = phases.find(p=>p.ticketNo);
  if (!first) return [];
  const submissions = await tx.select({
    version:drafts.version, source:drafts.source, author:drafts.submittedById, at:drafts.createdAt,
    decision:decisions.kind, decidedAt:decisions.createdAt, reviewer:decisions.reviewerId, delivery:approvals.deliveryVersion, approved:approvals.version,
  }).from(drafts)
    .leftJoin(decisions,and(eq(decisions.jobId,drafts.jobId),eq(decisions.version,drafts.version)))
    .leftJoin(approvals,and(eq(approvals.orderId,orderId),eq(approvals.effectKey,drafts.effectKey),
      eq(drafts.version,sql`COALESCE(${approvals.selectedVersion}, ${approvals.version})`)))
    .where(and(eq(drafts.jobId,first.jobId),gte(drafts.version,first.version),
      sql`COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${drafts.checks}, '$.supersededBeforeReview')), 'false') <> 'true'`))
    .orderBy(asc(drafts.version));
  const transfers = await tx.select({kind:decisions.kind,version:decisions.version,at:decisions.createdAt,reviewer:decisions.reviewerId})
    .from(decisions).where(and(eq(decisions.jobId,first.jobId),inArray(decisions.kind,['reassign','buyer']),gte(decisions.version,first.version)));
  const approved = submissions.flatMap(d=>d.approved===null ? [] : [{version:d.approved}]);
  const rounds = reviewRounds(submissions,phases,approved);
  const records:ReviewRecord[] = [];
  const starts = await tx.select().from(afterSaleStarts)
    .where(and(eq(afterSaleStarts.jobId,first.jobId),gte(afterSaleStarts.version,first.version)));
  for (const {version,artistId,plate,startedAt} of starts) {
    const ticketNo = rounds.phaseAt(version)?.ticketNo;
    if (ticketNo) records.push({ticketNo,version,kind:'started',at:deliveryIsoTime(startedAt),accountId:artistId,...(plate && {plate:true})});
  }
  const failures = await tx.select({version:artworkFailures.version,at:artworkFailures.failedAt,
    reason:artworkFailures.reason,question:sql<number>`${artworkFailures.issue} IS NOT NULL`}).from(artworkFailures)
    .where(and(eq(artworkFailures.jobId,first.jobId),gte(artworkFailures.version,first.version)))
    .unionAll(tx.select({version:automationJobs.version,at:automationJobs.updatedAt,
      reason:sql<string>`COALESCE(${automationJobs.error}, '')`,question:sql<number>`${automationJobs.issue} IS NOT NULL`}).from(automationJobs)
      .where(and(eq(automationJobs.id,first.jobId),eq(automationJobs.status,'failed'),gte(automationJobs.version,first.version))));
  for (const {version,at,reason,question} of failures) {
    const ticketNo = rounds.phaseAt(version)?.ticketNo;
    const kind = question && !isWorkerInterruption(reason) ? 'question' : 'interrupted';
    if (ticketNo) records.push({ticketNo,version,kind,at:deliveryIsoTime(at)});
  }
  const directUploads = new Set(submissions.filter(d=>d.source==='replacement').map(d=>d.version));
  for (const phase of phases) {
    // Opening the ticket with a staff upload archives both records at the same version.
    if (phase.ticketNo && !directUploads.has(phase.version)) records.push({ticketNo:phase.ticketNo,kind:'assigned',version:phase.version,
      at:deliveryIsoTime(phase.at),accountId:showReviewers ? phase.actor : null,...(phase.clientId.startsWith('auto') && {automatic:true})});
  }
  for (const draft of submissions) {
    const {version,decision} = draft;
    const ticketNo = rounds.phaseAt(version)?.ticketNo;
    const number = rounds.submissions.get(version);
    if (!ticketNo || !number) continue;
    const handEdited = draft.source === 'replacement';
    records.push({ticketNo,version,kind:'submitted',number,at:deliveryIsoTime(draft.at),
      accountId:handEdited && !showReviewers ? null : draft.author,
      ...(handEdited && {handEdited:true}), ...(draft.delivery !== null && {deliveryVersion:draft.delivery})});
    if (decision === 'revise' || decision === 'revise_layers' || decision === 'plate') records.push({ticketNo,version,kind:decision==='plate' ? 'plate' : 'returned',
      at:deliveryIsoTime(draft.decidedAt),accountId:showReviewers ? draft.reviewer : null});
  }
  for (const transfer of transfers) {
    if (transfer.kind==='buyer') {
      const phase=withdrawnRepair(phases,transfer);
      if (phase?.ticketNo) records.push({ticketNo:phase.ticketNo,version:transfer.version,kind:'withdrawn',at:deliveryIsoTime(transfer.at)});
      continue;
    }
    const phaseId = rounds.phaseId({kind:'reassign',version:transfer.version});
    const phase = phases.find(p=>String(p.version)===phaseId);
    // A transfer recorded while opening a new brief is already represented by its assignment.
    if (!phase?.ticketNo || transfer.version < phase.version) continue;
    records.push({ticketNo:phase.ticketNo,version:transfer.version,kind:'reassigned',
      at:deliveryIsoTime(transfer.at),accountId:showReviewers ? transfer.reviewer : null});
  }
  return records.sort((a,b)=>a.version-b.version);
}

async function deliveredDraft(tx:ConversationTx,jobId:string,orderId:string,deliveryVersion:number) {
  const [delivered]=await tx.select({checks:drafts.checks,effectKey:drafts.effectKey,psdKey:drafts.psdKey,comparisonKey:drafts.comparisonKey})
    .from(approvals).innerJoin(drafts,and(eq(drafts.jobId,jobId),eq(drafts.effectKey,approvals.effectKey),
      eq(drafts.version,sql`COALESCE(${approvals.selectedVersion}, ${approvals.version})`)))
    .where(and(eq(approvals.orderId,orderId),eq(approvals.deliveryVersion,deliveryVersion)));
  return delivered;
}

// A changed request invalidates only the original, unclaimed automatic dispatch.
// The brief is already set, so a bare acknowledgement is not a new instruction.
// The delivered files still belong to the previous version; never discard them.
async function withdrawQueuedRepair(tx:ConversationTx, job:Awaited<ReturnType<typeof activeRevisionJobs>>[number],
    added:StoredRevisionMessage, stored:StoredRevisionMessage[]) {
  if (!job.ticketNo || job.workVersion==null || job.reviewCount || job.mode!=='automation' || job.status!=='queued' ||
      (!added.ticketNo && !requestsIntervention(added.text) &&
        ((added.quotedTicket && added.quotedTicket!==job.ticketNo) || isServiceFollowUp(added,true) ||
        (!added.attachments.length && repairFeeInquiry(added.text,true))))) return false;
  const ticket=stored.find(m=>m.ticketNo===job.ticketNo && m.ticketState==='working');
  if (!ticket) return false;
  const start=job.workVersion;
  const [phase]=await tx.select({delivery:work.deliveryVersion}).from(work).where(and(
    eq(work.jobId,job.id),eq(work.jobVersion,start),eq(work.ticketNo,job.ticketNo),
    notExists(tx.select({v:afterSaleStarts.version}).from(afterSaleStarts)
      .where(and(eq(afterSaleStarts.jobId,job.id),gte(afterSaleStarts.version,start)))),
    eq(work.clientId,'auto'+ticket.id.replaceAll('-',''))));
  if (!phase) return false;
  // A staff note advances the version without starting work. The unique (job, version)
  // key makes a complete run of notes distinguishable from a handoff, claim or retry.
  if (start!==job.version) {
    const [notes]=await tx.select({total:count()}).from(decisions).where(and(eq(decisions.jobId,job.id),
      eq(decisions.kind,'supplement'),gte(decisions.version,start),lt(decisions.version,job.version)));
    if (notes.total!==job.version-start) return false;
  }
  const previous=await deliveredDraft(tx,job.id,job.orderId,phase.delivery);
  const at=sql`UTC_TIMESTAMP(3)`;
  await tx.insert(decisions).values({jobId:job.id,version:job.version,reviewerId:added.senderId,kind:'buyer',
    note:'买家补充了要求，已撤回未接手的自动派修。',attachments:[],createdAt:at});
  // Invalidate stale claims, but do not count an unstarted repair as a revision.
  const round = job.round === null ? null : Math.max(0,job.round-1);
  await tx.update(automationJobs).set({status:'closed',version:job.version+1,round,checks:previous?.checks ?? null,
    questionId:null,replyUntil:null,revisionNote:'',revisionAttachments:[],updatedAt:at}).where(eq(automationJobs.id,job.id));
  await tx.update(dispatchRevisionMessages).set({ticketState:'open'}).where(eq(dispatchRevisionMessages.id,ticket.id));
  return true;
}

export type ServiceQuestion = { orderId:string; reviewerId:string|null; messageId:string };

// First contact is opt-in for new orders only. It must never claim the review queue.
function serviceEnabled(order:{reviewerId:string|null;userId:string;status:string;createdEpoch:number;deliveredAt:string|null}) {
  if (order.reviewerId !== null) return false;
  const from = process.env.DISPATCH_UNCLAIMED_SERVICE_FROM;
  return order.status === 'in_progress' && !order.deliveredAt && !!from && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(from) &&
    order.createdEpoch * 1000 >= Date.parse(from);
}

type LinkSupport = (tx:ConversationTx,order:{userId:string;status:string;orderNumber:string},history:StoredRevisionMessage[])=>Promise<RevisionSubmission>;
export function databaseRevisionConversation(orderId: string, actor: DispatchActor, submission?: RevisionSubmission, reviewRead = false, progressRead = false, link?:LinkSupport) {
  return conversation(orderId,actor,submission,reviewRead,progressRead,undefined,link);
}

export async function answerServiceQuestion(question:ServiceQuestion) {
  const actor = {id:'system:dispatch-service',username:'订单助手',isAdmin:false,isDesigner:false};
  await conversation(question.orderId,actor,undefined,false,false,question);
}

async function conversation(orderId: string, actor: DispatchActor, submission: RevisionSubmission|undefined, reviewRead:boolean, progressRead:boolean, question?:ServiceQuestion,link?:LinkSupport) {
  const db = await getDb();
  return db.transaction(async tx => {
    const query = tx.select({
      reviewerId: dispatchOrders.reviewerId, id: dispatchOrders.id, userId: dispatchOrders.userId, orderNumber: dispatchOrders.orderNumber,
      afterSalePreference:dispatchOrders.afterSalePreference,
      note:dispatchOrders.note,finishConfirmed:dispatchOrders.finishConfirmed,serviceState:dispatchOrders.serviceState,deliveryHours:dispatchOrders.deliveryHours,
      createdEpoch:sql`UNIX_TIMESTAMP(${dispatchOrders.createdAt})`.mapWith(Number),
      deliveredAt: dispatchOrders.deliveredAt, confirmedAt: dispatchOrders.confirmedAt, comparisonImageUrl: dispatchOrders.comparisonImageUrl,
      designerName: dispatchOrders.designerName, designerUserId: dispatchOrders.designerUserId, status: dispatchOrders.status,
      material: dispatchOrders.material, materialTemplate: dispatchOrders.materialTemplate, requirementsRevision:dispatchOrders.requirementsRevision,
      hollow: dispatchOrders.hollow, interventionMessageId:dispatchOrders.interventionMessageId, cancellationHistory:dispatchOrders.cancellationHistory,
    }).from(dispatchOrders).where(eq(dispatchOrders.id, orderId)).limit(1);
    // Serialize sends and receipt confirmation on the same order row.
    const [order] = submission || question || link ? await query.for("update") : await query;
    if (!order) throw new RevisionAccessError(404, "派单不存在");
    const policy=receptionPolicy(order.createdEpoch,order.userId);
    if (link && (!policy.pilot || order.userId!==actor.id)) throw new RevisionAccessError(404,'未找到可关联的订单');
    if (question) {
      if (policy.enabled || submission || order.reviewerId !== question.reviewerId || order.userId === actor.id || !serviceEnabled(order))
        throw new RevisionAccessError(403,'请由当前接待人处理');
      const [history] = await tx.select({id:sql<number>`id`}).from(sql`dispatch_reviewer_history`)
        .where(sql`order_id=${orderId}`).limit(1);
      if (history) throw new RevisionAccessError(409,'该单已有人工接待记录');
    }
    const role = question ? 'admin' : getRevisionRole(order, actor, reviewRead && !submission);
    const readOnly = role === "admin" && !question && !mayReviewOrder(order,actor);
    if (submission && role === "admin") await requireReviewOwner(tx,order,actor.id);
    const stored = await tx.select().from(dispatchRevisionMessages)
      .where(eq(dispatchRevisionMessages.orderId, orderId))
      .orderBy(asc(dispatchRevisionMessages.createdAt), asc(dispatchRevisionMessages.id));
    if (link) submission=await link(tx,order,stored);
    const tickets = await tx.select({
      id: supportTickets.id, description: supportTickets.description, attachments: supportTickets.attachments,
      adminNote: supportTickets.adminNote, handledBy: supportTickets.handledBy, handledAt: supportTickets.handledAt, updatedAt: supportTickets.updatedAt,
      createdAt: supportTickets.createdAt,
    }).from(supportTickets).where(and(
      eq(supportTickets.userId, order.userId), eq(supportTickets.relatedOrderNumber, order.orderNumber),
      eq(supportTickets.pageUrl, "/dispatch"),
    )).orderBy(asc(supportTickets.createdAt), asc(supportTickets.id));
    if (question?.reviewerId === null && (tickets.length || stored.some(m=>m.role!=='buyer' && m.senderId!==actor.id)))
      throw new RevisionAccessError(409,'该单已有人工沟通');
    const versions = await deliveryArchive(tx,[order],actor);
    const senderIds = revisionSenderIds(order, stored, tickets, submission && actor.id);
    const reviews = progressRead && role==='admin' && (order.userId!==actor.id || actor.afterSaleDesk) && stored.some(m=>m.ticketNo)
      ? await ticketReviewRecords(tx,orderId,!!actor.isAdmin) : undefined;
    for (const {accountId} of reviews ?? []) if (accountId && !senderIds.includes(accountId)) senderIds.push(accountId);
    if (order.status === "completed" && !senderIds.includes(order.userId)) senderIds.push(order.userId);
    const [job] = stored.some(m=>m.ticketState === 'working') && ['delivered','completed'].includes(order.status)
      ? await activeRevisionJobs(tx, [orderId], !!(question || submission?.resolvesTicket || submission?.replyToMessageId || (role==='buyer' && submission))) : [];
    const artistId = job?.productionArtistId ?? order.designerUserId;
    // Older manual tasks predate the start log. Never infer an automatic start from progress.
    if (reviews && job?.ticketNo && job.mode==='manual' && job.status==='processing' && job.workerProgressAt) {
      const at = deliveryIsoTime(job.workerProgressAt);
      if (!reviews.some(r=>r.kind==='started' && r.ticketNo===job.ticketNo && r.at===at && r.accountId===artistId))
        reviews.push({ticketNo:job.ticketNo,kind:'started',version:job.version,at,accountId:artistId});
    }
    if (role === 'admin' && job?.ticketNo && artistId && !senderIds.includes(artistId)) senderIds.push(artistId);
    const profiles = senderIds.length ? await tx.select({
      id: users.id, name: users.username, avatar: users.avatar, isDesigner: users.isDesigner, isReviewer: users.isReviewer, isAdmin: users.isAdmin,
      isVip: sql`vip_cents > 0`.mapWith(value => Number(value) > 0),
    }).from(users).where(inArray(users.id, senderIds)) : [];
    const senders = new Map(profiles.map(profile => [profile.id, profile]));
    const ticketReviews = reviews?.map(({accountId,...record}) => {
      const profile = accountId && senders.get(accountId);
      if (!profile) return record;
      const {name,avatar,isDesigner,isReviewer,isAdmin,isVip} = profile;
      return {...record,by:{name,avatar,isDesigner,isReviewer,isAdmin,isVip}};
    });
    const workingTask = role === 'admin' && job?.ticketNo ? {
      ticketNo:job.ticketNo,jobId:job.id,jobVersion:job.version,mode:job.mode,status:job.status,
      ...(job.staffDraft && {staffDraft:true}),
      artistName:(artistId && senders.get(artistId)?.name) || (job.productionArtistId ? null : order.designerName),
    } : null;
    const mayClose = workingTask && submission?.resolvesTicket === workingTask.ticketNo && submission.jobVersion === workingTask.jobVersion &&
      workingTask.mode==="manual" && ["queued","processing","failed"].includes(workingTask.status) && !!submission.description;
    const { added, data } = revisionConversation(order, actor, role, stored, tickets, submission, senders, mayClose ? submission?.resolvesTicket : undefined);
    const cancelling = cancellationPending(order.cancellationHistory);
    if (cancelling && (added?.waitMinutes || added?.resumesIntervention)) throw new RevisionAccessError(409,'请先处理取消申请');
    const mergeRepair=policy.pilot && order.serviceState?.freeRepair && !added?.ticketNo && !order.serviceState.human;
    const withdrawn=!mergeRepair && added?.role==='buyer' && job && await withdrawQueuedRepair(tx,job,added,stored);
    if (withdrawn) {
      const ticket=data.messages.find(m=>m.ticketNo===job.ticketNo);
      if (ticket) ticket.ticketState='open';
    }
    const intervention = await handleIntervention(tx,order,stored,!cancelling && role==='admin' && !readOnly && actor.id!==order.userId,added,submission);
    if (added && policy.enabled) order.serviceState=await enqueueReception(tx,order,added,stored,versions.at(-1)?.version ?? 0,
      !!(intervention || cancelling || withdrawn || tickets.length));
    const staffQuestion=stored.findLast(m=>m.role==='admin')?.waitMinutes;
    const deferEdit=policy.service && added?.role==='buyer' && (!order.serviceState?.human || policy.pilot && !staffQuestion);
    const production = order.status === 'in_progress' && !readOnly && !intervention && !cancelling
      ? await productionConversation(tx,order,role === 'admin',stored,deferEdit?undefined:added,submission?.jobVersion,!!question) : undefined;
    const productionWait = production?.wait;
    const ticketProgress = job && !withdrawn && !(mayClose && added) ? ticketProgressFor(job) : null;
    if (ticketProgress && intervention) ticketProgress.stage='paused';
    let replyFacts: ServiceReplyFacts | undefined;
    if (role === 'admin' && !readOnly && order.userId !== actor.id && data.canSend && !intervention && !cancelling && !productionWait?.until) {
      const {status,materialTemplate} = order;
      const stage = status === 'in_progress' ? productionStage(production?.job)
        : ticketProgress && ticketProgress.stage !== 'paused' ? ticketProgress.stage : null;
      const hollow = revisionHollow(production?.job?.checks) ?? order.hollow;
      const delivery = isImageOnly(materialTemplate) ? 'image' : requiresInitialPsdPair(materialTemplate) ? 'psd' : null;
      const template = delivery === 'psd' ? replyTemplate(order.material,materialTemplate,order.userId) : undefined;
      // Replacing a buyer upload can leave the category unchanged. Bind the draft to the actual selection.
      const revision = createHash('sha256').update(JSON.stringify([status,hollow,delivery,stage,order.requirementsRevision,template,materialTemplate,
        versions.at(-1)?.version,production?.job?.version ?? job?.version,job?.ticketNo,ticketProgress?.reviewCount,order.cancellationHistory?.length])).digest('hex');
      replyFacts = {status,hollow,delivery,stage,revision,...(template && {template})};
    }
    // Validate against the locked order and production snapshots; an exact replay adds no message.
    if (added && submission?.replyToMessageId && (!replyFacts || replyFacts.revision !== submission.replyFactsRevision))
      throw new RevisionAccessError(409,'订单状态已更新，请核对进度和最新留言后再回复');
    // Build the sole permitted automated write from the locked order, job and whole buyer turn.
    // Do not run a customer-service answer through production, ticket or review actions.
    if (question && replyFacts?.stage && data.messages.at(-1)?.id === question.messageId && !production?.job?.questionId) {
      const reply = suggestServiceReply({...data,replyFacts,workingTask,ticketProgress},order.status);
      if (reply) {
        const {added:answer} = revisionConversation(order,actor,role,stored,tickets,{
          clientId:`service:${question.messageId}`,description:reply.text,attachments:[],quotedTicket:workingTask?.ticketNo,
          replyToMessageId:reply.replyToMessageId,replyFactsRevision:reply.replyFactsRevision,
        },senders);
        if (answer) await tx.insert(dispatchRevisionMessages).values({...answer,createdAt:answer.createdAt.replace('T',' ').replace('Z','')});
      }
    }
    let plannedRepair:PlannedRepair|undefined;
    if (added) {
      const choice=order.afterSalePreference;
      // Consume on the first new exchange, even when the request is ambiguous or
      // the delayed callback never runs. A later ticket must not inherit consent.
      if (choice?.autoRepair) {
        const revision=randomUUID();
        await tx.update(dispatchOrders).set({afterSalePreference:{artistId:choice.artistId,revision}}).where(eq(dispatchOrders.id,order.id));
        if (!policy.enabled && process.env.DISPATCH_OPT_IN_REPAIRS==='1' && added.role==='buyer' && added.afterReceipt && added.ticketNo &&
            !added.quotedTicket && !cancelling && !intervention && !tickets.length && !stored.some(m=>m.ticketNo && m.ticketState!=='resolved')) {
          const note=automaticRepairBrief(added);
          if (note) plannedRepair={...choice.autoRepair,orderId,revision,ticketNo:added.ticketNo,messageId:added.id,note};
        }
      }
      if (mayClose && job) {
        if (job.status==="failed") await tx.insert(artworkFailures).values({jobId:job.id,version:job.version,round:job.round,
          action:"close",failedAt:job.updatedAt,handledAt:sql`UTC_TIMESTAMP(3)`,reason:job.error || "制作中断",issue:job.issue});
        // A text resolution cancels this revision. The next ticket must start from the delivered draft.
        const delivered=await deliveredDraft(tx,job.id,orderId,versions.at(-1)?.version ?? 0);
        const base = delivered ?? {checks:null,effectKey:null,psdKey:null,comparisonKey:null};
        await tx.update(automationJobs).set({...base,status:"closed",version:job.version+1,lease:null,leaseExpiresAt:null,
          questionId:null,replyUntil:null,workerStage:null,workerProgressAt:null,error:null,issue:null,updatedAt:sql`UTC_TIMESTAMP(3)`}).where(eq(automationJobs.id,job.id));
      }
      if (added.resolvesTicket) await tx.update(dispatchRevisionMessages).set({ticketState:"resolved"}).where(and(
        eq(dispatchRevisionMessages.orderId,orderId),eq(dispatchRevisionMessages.ticketNo,added.resolvesTicket)));
      await tx.insert(dispatchRevisionMessages).values({
        ...added, createdAt: added.createdAt.replace("T", " ").replace("Z", ""),
      });
    }
    // The last message may be our answer on another ticket. Read after the insert so it clears immediately.
    let pendingReplyTickets:number[] | undefined;
    if (!question && role==='admin' && !reviewRead && !intervention && stored.some(m=>(m.ticketNo ?? 0)>1)) {
      const [row]=await tx.select({numbers:sql.raw(pendingReplyTicketsSql())}).from(dispatchOrders).where(eq(dispatchOrders.id,orderId));
      pendingReplyTickets=typeof row.numbers==='string' ? JSON.parse(row.numbers) : row.numbers ?? [];
    }
    const serviceQuestion = !policy.enabled && added?.role === 'buyer' && !added.ticketNo && !added.attachments.length && !cancelling && !intervention &&
      serviceEnabled(order) && serviceTopics(added.text) ? {orderId, reviewerId:order.reviewerId, messageId:added.id} : undefined;
    const remaining=Math.ceil(((order.createdEpoch+order.deliveryHours*3600)*1000-Date.now())/60000);
    const stage=order.status==='in_progress'?`制作中，${remaining>0?`距交付 ${remaining} 分钟`:'已到交付时间'}`:order.status==='completed'?'已确认收货':'已交付';
    const handoff=policy.pilot && role==='admin' && order.serviceState?.handoff ? {
      request:data.messages.filter(m=>m.role==='buyer').slice(-4).map(m=>m.text||'图片标注').join('；').slice(-240),status:stage,
      done:order.serviceState.changes?.map(c=>c.note).join('')||'尚未更改制作要求',decision:order.serviceState.reason||'核实客户诉求',
    }:undefined;
    return { ...data, serviceQuestion, plannedRepair, ...(pendingReplyTickets && {pendingReplyTickets}), ...(replyFacts && {replyFacts}), intervention, ...(cancelling && {cancellationPending:true}), productionWait,
      ticketProgress:role==='buyer' ? buyerTicketProgress(ticketProgress) : ticketProgress, ...(ticketReviews && {ticketReviews}),
      ...(policy.enabled && {reception:{summary:requirementSummary(order),pending:!!order.serviceState?.pending,
        ...(policy.pilot && role==='admin' && {phase:order.serviceState?.phase,handoff}),
        human:!!order.serviceState?.human,canManage:role==='admin' && actor.isAdmin && actor.id!==order.userId && !readOnly,
        revision:order.serviceState?.revision ?? '0',...(role==='admin' && {reason:order.serviceState?.reason})}}),
      ...(readOnly && {canSend:false,canHandle:false}), ...(role==="admin" ? {workingTask:mayClose && added ? null : workingTask} : {}),
      protectDelivery: actor.id === order.userId && order.status !== "completed", timeline: afterSaleTimeline(order, versions, data.messages, senders.get(order.userId)?.name || null) };
  });
}
