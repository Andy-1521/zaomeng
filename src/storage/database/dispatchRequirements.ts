import { createHash, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DispatchAutomationError, requireNoIntervention } from '@/lib/dispatchAutomationError';
import { isWorkerInterruption } from '@/lib/dispatchFailure';
import { activeMaterialFields, isImageOnly, normalizeMaterialTemplate } from '@/lib/dispatchTemplates';
import { requestedHollow, revisionFinish, revisionHollow } from '@/lib/dispatchRevisionFinish';
import { replyWaitOptions } from '@/lib/dispatchRevision';
import { isServiceFollowUp, requestsIntervention } from '@/lib/dispatchTicketMessages';
import type { StoredRevisionMessage } from '@/lib/dispatchRevisionConversation';
import { deliveryIsoTime } from '@/lib/dispatchDeliveryHistory';
import { getDb } from './client';
import { preserveLiveDraft, productionQuestion, requireUnlockedArtwork } from './dispatchAutomation';
import { artworkFailures, automationDrafts as drafts, automationJobs as jobs, automationReviewMessages as events } from './shared/dispatchAutomationSchema';
import { dispatchOrders as orders, dispatchRevisionMessages as chat } from './shared/schema';

const input = z.strictObject({
  requestId: z.uuid(), revision: z.string().regex(/^(0|[a-f0-9]{64})$/),
  note: z.string().trim().min(1).max(1000).optional(), hollow: z.boolean().optional(),
  materialTemplate: z.strictObject({key:z.string().max(500), name:z.string().trim().max(154)}).optional(),
});
const now = sql`UTC_TIMESTAMP(3)`;
const stale = () => new DispatchAutomationError(409, '订单已变化，请核对最新要求');
type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>['transaction']>[0]>[0];

// The live worker can refresh text but not its original print settings or template.
// Mixed instructions may not parse as a whole-print change, so check both sides.
function canRefreshPreview(job:typeof jobs.$inferSelect,question:StoredRevisionMessage,answer:StoredRevisionMessage) {
  if (job.mode!=='automation' || job.status!=='processing' || job.checks?.flatStage!=='preview' ||
      !job.lease || !job.leaseExpiresAt || Date.parse(deliveryIsoTime(job.leaseExpiresAt)!) <= Date.now() ||
      job.replyUntil || job.questionId!==question.id || !question.waitMinutes || question.attachments.length ||
      answer.attachments.length || !answer.text.trim() || /[?？]/.test(answer.text)) return false;
  const text=(question.text+'\n'+answer.text).replace(/\s/g,'');
  return !/工艺|镂空|实底|透底|透明|白墨|模[板版]|分层|制版|菲林|全屏|PSD|退款|退单|投诉|取消订单|转人工|暂停|停止制作/i.test(text);
}

function withoutPendingQuestion(job:typeof jobs.$inferSelect, question?:StoredRevisionMessage) {
  if (question?.clientId?.startsWith('service:ask:') && job.questionId===question.id) {
    return job.revisionNote.replace(`待确认：${question.text}\n先处理不受影响的部分，${question.waitMinutes} 分钟内未收到回复，按已有资料继续，标记未确认处供审稿核对。`,'').trim();
  }
  if (!question?.waitMinutes || job.questionId !== question.id || job.replyUntil) return job.revisionNote;
  // A reviewer may have added instructions after timeout. Remove only this
  // question's complete generated block, including the pre-attachment format.
  const notes = `\n${job.revisionNote}\n`;
  const formats = question.attachments.length ? [question, {...question, attachments:[]}] : [question];
  for (const format of formats) {
    const block = `\n${productionQuestion(format,true)}\n`;
    const index = notes.lastIndexOf(block);
    if (index >= 0) return (notes.slice(0,index) + notes.slice(index+block.length-1)).slice(1,-1);
  }
  return job.revisionNote;
}

// Call only after locking the order. Any revision must invalidate older delivery
// candidates, even when a running preview can absorb it without a new lease.
export async function reviseJob(tx: Transaction, order: {id:string;userId:string}, text: string, hollow?: boolean, templateChanged = false,
  answer?: StoredRevisionMessage, question?: StoredRevisionMessage) {
  const [job] = await tx.select().from(jobs).where(eq(jobs.orderId, order.id)).for('update');
  if (!job) return;
  requireUnlockedArtwork(job.checks);
  if (job.status === 'approved') throw stale();
  await preserveLiveDraft(tx, job);
  await tx.insert(events).values({jobId:job.id, version:job.version, reviewerId:order.userId,
    kind:'buyer', note:text, attachments:[], createdAt:now});
  const revisionNote=[withoutPendingQuestion(job,question),text].filter(Boolean).join('\n').slice(-16000);
  if (question && answer && hollow===undefined && !templateChanged && canRefreshPreview(job,question,answer)) {
    // workerBrief reloads the note; submitFlat requeues an upload made against the old version.
    await tx.update(jobs).set({revisionNote,version:job.version+1}).where(eq(jobs.id,job.id));
    return;
  }
  const checks = {
    ...(hollow === undefined ? revisionFinish(job.checks) : {revisionHollow:hollow}),
    ...(job.mode === 'automation' && {flatStage:'preview'}),
    ...((templateChanged || job.checks?.templateChanged === true) && {templateChanged:true}),
  };
  // Failed jobs still need their original intervention. A buyer edit is not a retry authorization.
  const stopped = job.status === 'failed' || job.status === 'closed';
  await tx.update(jobs).set({checks, version:job.version+1, lease:null, leaseExpiresAt:null, leaseRound:0,
    replyUntil:null, ...(!answer && {questionId:null}),
    ...(answer?.attachments.length && {revisionAttachments:[...(job.revisionAttachments ?? []),...answer.attachments]}),
    status: stopped ? job.status : 'queued', workerStage:null, workerProgressAt:null,
    ...(templateChanged && {psdKey:null}),
    ...(job.status === 'review' && job.round !== null && {round:job.round+1}),
    revisionNote,
    ...(!stopped && {updatedAt:now}),
  }).where(eq(jobs.id,job.id));
}

// A whole-print instruction can also contain new work. Only a standalone answer
// to a finish question can confirm an existing brief without a new revision.
async function canKeepFinish(tx:Transaction, job:typeof jobs.$inferSelect, hollow:boolean, finish:boolean,
  question:StoredRevisionMessage, answer:StoredRevisionMessage) {
  if (!question.waitMinutes || question.attachments.length || answer.attachments.length ||
      !/^(?:请问|请确认|请确认一下)?(?:背景|底色|整单|整张|全图)?(?:是否|是否要|是否需要|要不要|需不需要)?(?:镂空|实底)(?:(?:还是|或)(?:实底|镂空))?(?:吗|呢)?[?？。]*$/.test(question.text.replace(/\s/g,'')) ||
      !/^(?:请|就)?(?:整单|整张|全图|背景|底色)?(?:都)?(?:要|需要|不|不要|不用|不需要|别|做|做成)?(?:镂空|实底)(?:的)?(?:[，,。！!]?谢谢[您你]?)?[。！!]*$/.test(answer.text.replace(/\s/g,''))) return false;

  const checks=job.checks;
  if (finish !== (revisionHollow(checks) ?? hollow) || !checks ||
      (checks.hollow !== undefined && checks.hollow !== finish)) return false;
  const review=job.status==='review';
  const approved=checks.flatStage==='approved';
  if (!review && (job.status!=='processing' || (!approved && checks.flatStage!=='preview'))) return false;
  if ((review || approved) && (!job.effectKey || checks.hollow !== finish)) return false;
  if (approved && (!checks.flatReviewer || !Number.isInteger(checks.flatVersion) || !job.comparisonKey ||
      checks.flatEffect !== job.effectKey || checks.flatComparison !== job.comparisonKey)) return false;

  // A concurrent upload may have committed since the chat snapshot. Read its
  // archive under the same job lock, including all still-selectable candidates.
  const history=await tx.select({version:drafts.version, checks:drafts.checks, effect:drafts.effectKey,
    comparison:drafts.comparisonKey, psd:drafts.psdKey, source:drafts.source}).from(drafts)
    .where(eq(drafts.jobId,job.id)).for('update');
  for (const draft of history) {
    if (draft.source!=='worker' || draft.checks?.hollow !== finish || (revisionHollow(draft.checks) ?? finish) !== finish) return false;
    // The top-level finish may have been copied from an earlier flat proof.
    const psd=draft.checks.psdChecks;
    const sameReport=job.singleReview && draft.checks.singleReview === true;
    if (draft.psd && !sameReport && (!psd || typeof psd!=='object' || !('hollow' in psd) || psd.hollow!==finish)) return false;
  }
  const matches=(version:unknown,psd:string|null)=>history.some(d=>d.version===version && d.effect===job.effectKey &&
    d.comparison===job.comparisonKey && d.psd===psd && d.checks?.supersededBeforeReview!==true);
  return (!review || matches(job.version,job.psdKey)) && (!approved || matches(checks.flatVersion,null));
}

// Link buyer messages to production only for explicit finish changes or replies
// to a marked question. Keep ordinary service follow-ups in the chat.
export async function productionConversation(tx:Transaction, order:{id:string; userId:string; hollow:boolean}, staff:boolean,
  stored:StoredRevisionMessage[], added?:StoredRevisionMessage, expectedVersion?:number, lockJob=false) {
  if (!staff && !added) return;
  const query = tx.select().from(jobs).where(eq(jobs.orderId,order.id));
  const [job] = added || lockJob ? await query.for('update') : await query;
  const eligible = job?.mode === 'automation' && !job.checks?.layerRevision && (['queued','processing','review'].includes(job.status) ||
    (job.status === 'failed' && !!job.issue && !isWorkerInterruption(job.error)));
  const activeUntil = job?.replyUntil && Date.parse(deliveryIsoTime(job.replyUntil)!) > Date.now() ? deliveryIsoTime(job.replyUntil) : null;
  if (added?.waitMinutes) {
    if (!staff || !eligible || activeUntil || job.version !== expectedVersion || !replyWaitOptions.some(value=>value===added.waitMinutes)) throw stale();
    const until = new Date(Date.now()+added.waitMinutes*60000).toISOString();
    const holdReview = job.status === 'review';
    if (job.status === 'failed') await tx.insert(artworkFailures).values({jobId:job.id,version:job.version,round:job.round,
      reason:job.error || '制作中断',issue:job.issue,failedAt:job.updatedAt,handledAt:now,action:'retry'});
    // Keep an existing review intact. On timeout its reviewer may resume; never auto-approve.
    await tx.update(jobs).set({questionId:added.id,replyUntil:until.replace('T',' ').replace('Z',''),
      ...(!holdReview && {status:'queued' as const, version:job.version+1, lease:null,leaseExpiresAt:null,leaseRound:0,
        workerStage:null,workerProgressAt:null,error:null,issue:null,updatedAt:now}),
    }).where(eq(jobs.id,job.id));
    return {wait:{version:job.version+(holdReview ? 0 : 1),until}};
  }
  const questionIndex = added && job?.mode === 'automation' && job.questionId
    ? stored.findIndex(m=>m.id === job.questionId && m.role === 'admin' && m.beforeDelivery) : -1;
  const answered = questionIndex >= 0 && stored.slice(questionIndex+1).some(m=>m.role==='buyer' && !isServiceFollowUp(m,false));
  if (added?.role === 'buyer') {
    if (job && ['approved','closed'].includes(job.status)) return;
    const finish = requestedHollow(added.text);
    const question = stored[questionIndex];
    if (typeof finish !== 'boolean' && (!question || isServiceFollowUp(added,answered))) return;
    if (job?.mode === 'automation') {
      requireUnlockedArtwork(job.checks);
      const text = [question && !answered && productionQuestion(question), `买家回复：${added.text || '请查看附件'}`,
        !answered && '请对照最新回复核查现有稿件，仅修改不符合的部分；有歧义请标注给审核员。'].filter(Boolean).join('\n');
      if (question && !answered && (!activeUntil || question.clientId?.startsWith('service:ask:')) && typeof finish==='boolean' &&
          await canKeepFinish(tx,job,order.hollow,finish,question,added)) {
        // Keep the lease and any approved flat. The saved chat still invalidates
        // a stale review decision; the next substantive reply may change the brief.
        await tx.update(jobs).set({replyUntil:null,checks:{...job.checks,revisionHollow:finish},
          revisionNote:[withoutPendingQuestion(job,question),`买家已确认工艺：${added.text}`].filter(Boolean).join('\n').slice(-16000),
        }).where(eq(jobs.id,job.id));
      } else {
        await reviseJob(tx,order,text,typeof finish === 'boolean' ? finish : undefined,false,added,question);
      }
    } else if (job && typeof finish === 'boolean') {
      // The manual artist receives the print setting, not the private conversation.
      await reviseJob(tx,order,`买家确认工艺：${finish ? '镂空' : '实底，不要镂空'}`,finish);
    }
    await tx.update(orders).set({requirementsRevision:createHash('sha256').update(added.id).digest('hex'),updatedAt:now,
      ...(typeof finish === 'boolean' && {hollow:finish,finishConfirmed:true})}).where(eq(orders.id,order.id));
  } else if (answered && job?.questionId && !job.replyUntil && added?.role === 'admin') {
    // A timeout releases production, not the question. Progress messages are not answers.
    await tx.update(jobs).set({questionId:null}).where(eq(jobs.id,job.id));
  }
  if (staff) return {job,wait:eligible ? {version:job.version,until:activeUntil} : undefined};
}

export async function updateDispatchRequirements(orderId: string, buyerId: string, body: unknown, verifyTemplate: (key:string)=>Promise<void>) {
  const parsed = input.safeParse(body);
  if (!parsed.success) throw new DispatchAutomationError(400,'请检查补充要求或重新选择模板');
  const {revision,requestId,note,hollow,materialTemplate} = parsed.data;
  if (note && requestsIntervention(note)) throw new DispatchAutomationError(400,'请在订单沟通中联系接待人，暂停或退款请求不能作为绘图要求');
  const next = createHash('sha256').update(JSON.stringify(parsed.data)).digest('hex');
  const db = await getDb();
  if (materialTemplate) {
    try { normalizeMaterialTemplate('自定义',materialTemplate,buyerId); }
    catch { throw new DispatchAutomationError(400,'请重新上传自己的 PSD 模板'); }
    // Check the file outside the transaction, then recheck ownership and revision under lock.
    const [order] = await db.select().from(orders).where(and(eq(orders.id,orderId),eq(orders.userId,buyerId)));
    if (!order) throw new DispatchAutomationError(404,'找不到订单');
    if (isImageOnly(order.materialTemplate)) throw new DispatchAutomationError(400,'本单仅交付成稿，不需要 PSD 模板');
    if (order.requirementsRevision === next) return;
    requireNoIntervention(order);
    if (order.requirementsRevision !== revision || order.deliveredAt || !['pending_assignment','in_progress'].includes(order.status)) throw stale();
    await verifyTemplate(materialTemplate.key);
  }
  await db.transaction(async tx => {
    const [order] = await tx.select().from(orders).where(and(eq(orders.id,orderId),eq(orders.userId,buyerId))).for('update');
    if (!order) throw new DispatchAutomationError(404,'找不到订单');
    if (order.requirementsRevision === next) return;
    requireNoIntervention(order);
    if (order.requirementsRevision !== revision || order.deliveredAt || !['pending_assignment','in_progress'].includes(order.status)) throw stale();
    const clientId = 'requirements:' + requestId;
    const [prior] = await tx.select({id:chat.id}).from(chat).where(and(eq(chat.orderId,orderId),eq(chat.senderId,buyerId),eq(chat.clientId,clientId)));
    if (prior) throw stale();
    if (materialTemplate && (isImageOnly(order.materialTemplate) || (order.materialTemplate && 'key' in order.materialTemplate && order.materialTemplate.key === materialTemplate.key)))
      throw new DispatchAutomationError(400,'请选择新的 PSD 模板');
    const finish = note && requestedHollow(note);
    if (finish === 'conflict' || (typeof finish === 'boolean' && finish !== (hollow ?? order.hollow)))
      throw new DispatchAutomationError(400,'说明与工艺不一致，请核对实底或镂空选项');
    const text = [materialTemplate && `买家已更换 PSD 模板：${materialTemplate.name}`,
      hollow !== undefined && hollow !== order.hollow && `买家已改为${hollow ? '镂空' : '实底，不要镂空'}`,
      note && `买家补充：${note}`].filter(Boolean).join('\n');
    if (!text) throw new DispatchAutomationError(400,'请补充说明或更改工艺');
    const combined = note ? [order.note,`买家补充：${note}`].filter(Boolean).join('\n') : order.note;
    if (combined && combined.length > 16000) throw new DispatchAutomationError(400,'累计说明过长，请联系接待人');
    const changedFinish = hollow !== undefined && hollow !== order.hollow ? hollow : typeof finish === 'boolean' ? finish : undefined;
    await reviseJob(tx,order,text,changedFinish,!!materialTemplate);
    const fields = materialTemplate && activeMaterialFields(order, materialTemplate);
    const waiting=order.serviceState;
    const confirmsTemplate=materialTemplate && waiting?.phase==='buyer' && waiting.clarification?.length===1 &&
      (await tx.select({text:chat.text}).from(chat).where(and(eq(chat.orderId,order.id),eq(chat.id,waiting.clarification[0]))))[0]?.text.match(/模[板版]/);
    await tx.update(orders).set({note:combined, hollow, materialTemplate, requirementsRevision:next, updatedAt:now,
      ...(confirmsTemplate && {serviceState:{...waiting,revision:randomUUID(),phase:'artist' as const,clarification:undefined,blockDelivery:undefined}}),
      ...(fields && {material:fields.material, customMaterial:fields.customMaterial?.slice(0,60) ?? null}),
      ...(changedFinish !== undefined && {finishConfirmed:true})}).where(eq(orders.id,orderId));
    await tx.insert(chat).values({id:randomUUID(),orderId,senderId:buyerId,role:'buyer',beforeDelivery:true,
      text,attachments:[],clientId,createdAt:now});
  }, {isolationLevel:'read committed'});
}
