import { createHash, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { receptionIntent, repairFollowUp, separateRepairFee, type Intent, type ReceptionState, type Change } from '@/lib/dispatchReception';
import { repairFeeInquiry, repairFeeReply } from '@/lib/dispatchTicketMessages';
import { buildOpenAICompatVisionUrl, getOpenAICompatVisionApiKey, getOpenAICompatVisionModel } from '@/lib/openaiCompatible';
import { RevisionAccessError, revisionConversation, type StoredRevisionMessage } from '@/lib/dispatchRevisionConversation';
import { replyText } from '@/lib/dispatchServiceReply';
import { isImageOnly, requiresInitialPsdPair, orderFormats, reviewTemplate, type MaterialTemplate } from '@/lib/dispatchTemplates';
import { deliveryIsoTime } from '@/lib/dispatchDeliveryHistory';
import type { ServiceReplyFacts } from '@/lib/dispatchServiceReply';
import { cancellationPending } from '@/lib/dispatchCancellation';
import { revisionHollow, revisionFinish } from '@/lib/dispatchRevisionFinish';
import { automationArtistIds } from '@/lib/dispatchAutomationArtists';
import { getDb } from './client';
import { dispatchOrders as orders, dispatchRevisionMessages as chat, dispatchDeliveryVersions as deliveries, users } from './shared/schema';
import { automationJobs as jobs, automationApprovals as approvals, automationDrafts as drafts, automationSettings, afterSaleWork, automationReviewMessages as events } from './shared/dispatchAutomationSchema';
import { buyerMessages } from './dispatchOrderManager';
import { requireReviewOwner } from './dispatchReviewer';
import { productionConversation, reviseJob } from './dispatchRequirements';
import { decideTurn, escalation, servicePilot, type Decision } from '@/lib/servicePilot';
import { understand } from './serviceDecision';
import {replyWaitOptions} from '@/lib/dispatchRevision';
import { layerBase, layerBinding } from './dispatchAutomation';

type Tx=Parameters<Parameters<Awaited<ReturnType<typeof getDb>>['transaction']>[0]>[0];
type Order=typeof orders.$inferSelect;
type Job=typeof jobs.$inferSelect;
const actor={id:'system:dispatch-service',username:'订单助手',isAdmin:false,isDesigner:false};
const now=sql`UTC_TIMESTAMP(3)`;
const epoch=sql`UNIX_TIMESTAMP(${orders.createdAt})`.mapWith(Number);
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');

export function replyTemplate(material:string, selection:MaterialTemplate|null, owner:string):ServiceReplyFacts['template'] {
  const template = reviewTemplate(material,selection);
  if (template?.kind === 'preset') return orderFormats.find(format => format === material);
  if (template?.kind !== 'custom' || typeof template.key !== 'string') return;
  const prefix = `dispatch-templates/users/${owner}/`;
  if (template.key.startsWith(prefix) && /^[a-f0-9-]{36}\.psd$/.test(template.key.slice(prefix.length))) return 'custom';
}

export function productionStage(job?: Job): ServiceReplyFacts['stage'] {
  if (job?.status === 'queued') return 'assigned';
  if (job?.status === 'review') return 'review';
  if (job?.status !== 'processing') return null;
  if (job.mode === 'manual') return job.workerProgressAt ? 'working' : null;
  const now = Date.now();
  return job.lease && job.leaseExpiresAt && Date.parse(deliveryIsoTime(job.leaseExpiresAt)!) > now &&
    Date.parse(deliveryIsoTime(job.updatedAt)!) > now - 90_000 && job.workerStage !== 'reconnecting' && job.workerStage !== 'capacity_wait'
    ? 'working' : null;
}

export function receptionPolicy(createdEpoch:number,buyer='') {
  const active=(from?:string)=>!!from && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(from) && createdEpoch*1000>=Date.parse(from);
  const pilot=servicePilot(buyer);
  const service=pilot || active(process.env.DISPATCH_RECEPTION_FROM), repair=active(process.env.DISPATCH_FIRST_REPAIR_FROM);
  return {service,repair,enabled:service||repair,pilot};
}

export async function setReception(orderId:string,admin:string,human:boolean,revision:string,minutes?:number) {
  await (await getDb()).transaction(async tx=>{
    const [row]=await tx.select({order:orders,created:epoch}).from(orders).where(eq(orders.id,orderId)).for('update');
    if (!row || row.order.userId===admin || !receptionPolicy(row.created,row.order.userId).enabled) throw new RevisionAccessError(403,'无法操作此订单');
    const {order}=row;
    await requireReviewOwner(tx,order,admin);
    if ((order.serviceState?.revision ?? '0')!==revision || (!human && (order.interventionMessageId || cancellationPending(order.cancellationHistory))))
      throw new RevisionAccessError(409,'请核对最新留言和暂停状态');
    if (minutes!==undefined) {
      if (!servicePilot(order.userId) || order.serviceState?.phase!=='buyer' || !replyWaitOptions.some(m=>m===minutes))
        throw new RevisionAccessError(409,'请核对等待时间');
      const [result]=await tx.update(jobs).set({replyUntil:sql`UTC_TIMESTAMP(3)+INTERVAL ${minutes} MINUTE`})
        .where(and(eq(jobs.orderId,orderId),sql`${jobs.questionId} IS NOT NULL AND ${jobs.replyUntil}>UTC_TIMESTAMP(3)`));
      if (!result.affectedRows) throw new RevisionAccessError(409,'等待已结束，请刷新');
      await tx.update(orders).set({serviceState:{...order.serviceState,revision:randomUUID()}}).where(eq(orders.id,orderId));
      return;
    }
    await tx.update(orders).set({serviceDue:null,serviceState:{...order.serviceState,revision:randomUUID(),human,reason:undefined,pending:undefined,
      phase:human?'human':'auto',handoff:undefined,clarification:undefined,blockDelivery:undefined}}).where(eq(orders.id,orderId));
  });
}

export async function enqueueReception(tx:Tx,order:Pick<Order,'id'|'userId'|'status'|'serviceState'|'requirementsRevision'> & {createdEpoch:number},
    added:StoredRevisionMessage,stored:StoredRevisionMessage[],delivery:number,manual:boolean) {
  const policy=receptionPolicy(order.createdEpoch,order.userId);
  const state:ReceptionState={...order.serviceState,revision:randomUUID()};
  const old=state.pending;
  state.pending=undefined;
  if (manual || added.role!=='buyer' || (!order.serviceState && stored.some(m=>m.role!=='buyer' && m.senderId!==actor.id))) state.human=true;
  if (!state.human && (policy.service || (policy.repair && (added.ticketNo || old)))) {
    const ids=[...(old?.ids ?? []),added.id];
    const turn=[...stored.filter(m=>ids.includes(m.id)),added];
    const feeOnly=policy.service && turn.every(m=>!m.attachments.length && repairFeeInquiry(m.text,['delivered','completed'].includes(order.status)));
    const intent=feeOnly ? {kind:'reply'} : policy.pilot?decideTurn(turn,true):receptionIntent(turn);
    const [job]=await tx.select({version:jobs.version,status:jobs.status,question:jobs.questionId}).from(jobs).where(eq(jobs.orderId,order.id)).for('update');
    if (ids.length>16 || (job?.question && !policy.pilot) || (old && (old.requirements!==order.requirementsRevision || old.delivery!==delivery || old.status!==order.status))) {
      state.human=true;state.reason='请核对最新要求';
    } else if (intent.kind!=='ignore' || added.ticketNo) {
      state.pending={ids,requirements:order.requirementsRevision,status:order.status,jobVersion:job?.version ?? null,delivery,
        ...(policy.pilot && state.freeRepair && job?.status==='processing' && {repairing:true}),
        pilot:policy.pilot,hold:!['questions','reply','download','deadline'].includes(intent.kind)};
    }
  }
  if (policy.pilot) {
    if (added.role!=='buyer') {
      state.phase='human';state.handoff=undefined;state.reason=undefined;state.clarification=undefined;state.blockDelivery=undefined;
    } else if (state.human && (state.phase!=='human' || manual)) {
      state.phase='pending';state.handoff ??= {id:added.id,at:Date.now()};state.reason ??= escalation(added.text) ?? '请核实客户请求';
    } else if (state.pending) state.phase='auto';
  }
  await tx.update(orders).set({serviceState:state,serviceDue:state.pending ? policy.pilot?sql`UTC_TIMESTAMP(3)+INTERVAL 5 SECOND`:sql`UTC_TIMESTAMP(3)+INTERVAL 15 SECOND`:null}).where(eq(orders.id,order.id));
  return state;
}

// The classifier only sees whitelisted vocabulary. It has no tools and cannot author messages or edits.
export async function classifyQuestion(text:string):Promise<Intent> {
  const human:Intent={kind:'human'};
  if (!getOpenAICompatVisionApiKey() || text.length>100 || !/进度|多久|模板|模版|工艺|文件|分层|交付|出图|画好|做好|弄好|成稿/.test(text)) return human;
  const words=text.match(/进度|多久|模板|模版|工艺|文件|分层|交付|出图|画好|做好|弄好|成稿|镂空|实底|什么时候|现在|到哪|什么|哪种|怎么|还有|需要|能否|请问|可以|了吗|没|吗|呢|呀|啊|[?？]/g);
  if (!words || !/[?？吗呢没]|多久|什么时候|怎么|哪种/.test(words.join('')) || /改|换|重|不要|取消|不对|错|要求/.test(text)) return human;
  try {
    const response=await fetch(buildOpenAICompatVisionUrl('/chat/completions'),{method:'POST',signal:AbortSignal.timeout(7000),redirect:'error',
      headers:{'Content-Type':'application/json',Authorization:`Bearer ${getOpenAICompatVisionApiKey()}`},
      body:JSON.stringify({model:getOpenAICompatVisionModel(),max_tokens:60,messages:[
        {role:'system',content:'只分类单一订单咨询。仅返回 JSON {"topic":"progress|delivery|template|finish|manual"}，进度、交付文件、模板、工艺分别对应前四项，不确定选 manual。'},
        {role:'user',content:words.join(' ')}]})});
    if (!response.ok) return human;
    const {topic}=JSON.parse((await response.json()).choices[0].message.content);
    const evidence={progress:/进度|多久|交付|出图|画好|做好|弄好/,delivery:/文件|分层|成稿/,template:/模[板版]/,finish:/工艺|实底|镂空/};
    for (const [key,pattern] of Object.entries(evidence)) if (topic===key && pattern.test(text)) return {kind:'questions',topics:[key as keyof typeof evidence]};
  } catch { /* A failed or uncertain request is not retried. */ }
  return human;
}

// Before receipt the pilot can correct the delivered artwork, not change the whole print or PSD structure.
function localCorrection(order:Order,changes:Change[]) {
  return order.status==='delivered' && !!order.deliveredAt && !order.confirmedAt &&
    changes.every(c=>c.scope==='artwork' && c.field!=='元素') && changes.some(c=>c.field!=='保留色');
}

async function startRepair(tx:Tx,order:Order,job:Job,stored:StoredRevisionMessage[],turn:StoredRevisionMessage[],changes:Change[],delivery:number,pilot:boolean) {
  const first=turn[0], artist=job.productionArtistId ?? order.designerUserId;
  const ticketNo=first.ticketNo;
  const eligible=order.status==='completed' ? first.afterReceipt :
    pilot && localCorrection(order,changes) && turn.every(m=>!m.beforeDelivery && !m.afterReceipt);
  if (!eligible || !ticketNo || first.ticketState!=='open' || first.quotedTicket || turn.slice(1).some(m=>m.ticketNo || (m.quotedTicket && m.quotedTicket!==ticketNo)) ||
      stored.some(m=>m.ticketNo && m.id!==first.id && m.ticketState!=='resolved') ||
      order.afterSalePreference || order.serviceState?.freeRepair || job.mode!=='automation' || !job.singleReview || job.status!=='approved' ||
      !artist || artist===order.userId || !automationArtistIds().includes(artist) || !job.effectKey || !job.comparisonKey ||
      (!isImageOnly(order.materialTemplate) && !job.psdKey) || changes.some(c=>c.scope==='finish')) return false;
  const [available]=await tx.select({id:users.id}).from(users).where(and(eq(users.id,artist),eq(users.isDesigner,true),eq(users.isActive,true))).for('share');
  const [prior]=await tx.select().from(afterSaleWork).where(eq(afterSaleWork.orderId,order.id)).orderBy(desc(afterSaleWork.jobVersion)).limit(1);
  if (prior || ticketNo!==1) {
    // Continue only the defect on the last delivered service ticket, never a new commission.
    const last=order.serviceState?.changes;
    if (!pilot || !prior || prior.actorId!==actor.id || prior.jobId!==job.id || prior.ticketNo!==ticketNo-1 ||
        prior.deliveryVersion!==delivery-1 || !stored.some(m=>m.ticketNo===prior.ticketNo && m.ticketDelivery===delivery && m.ticketState==='resolved') ||
        !last?.length || last.map(c=>c.note).join('\n')!==prior.note ||
        !changes.every(c=>last.some(old=>old.scope===c.scope && old.field===c.field)) || changes.every(c=>c.field==='保留色')) return false;
  }
  const [approved]=await tx.select().from(approvals).where(and(eq(approvals.orderId,order.id),eq(approvals.deliveryVersion,delivery)));
  if (available?.id!==artist || approved?.version!==job.version || approved.effectKey!==job.effectKey || (approved.selectedVersion ?? approved.version)!==job.version ||
      order.sourceFileKey!==job.psdKey) return false;
  const note=changes.map(c=>c.note).join('\n'),layers=changes[0].scope==='layers';
  const hash=layers ? await layerBase(tx,order,job,job.version) : undefined;
  const [counts]=await tx.select({total:buyerMessages}).from(orders).where(eq(orders.id,order.id));
  const checks={...revisionFinish(job.checks),flatStage:'preview',revisionMode:layers?'layers':'artwork',
    ...(layers && {layerRevision:{draftVersion:job.version,flatSha256:hash,binding:layerBinding(order,job,note)}})};
  await tx.insert(events).values({jobId:job.id,version:job.version,kind:layers?'revise_layers':'revise',reviewerId:actor.id,note,attachments:[],createdAt:now});
  await tx.update(chat).set({ticketState:'working'}).where(eq(chat.id,first.id));
  await tx.update(jobs).set({status:'queued',version:job.version+1,round:(job.round ?? 0)+1,checks,revisionNote:note,revisionAttachments:turn.flatMap(m=>m.attachments),
    lease:null,leaseExpiresAt:null,leaseRound:0,error:null,issue:null,workerStage:null,workerProgressAt:null,updatedAt:now}).where(eq(jobs.id,job.id));
  await tx.insert(afterSaleWork).values({orderId:order.id,jobId:job.id,actorId:actor.id,ticketNo,deliveryVersion:delivery,jobVersion:job.version+1,
    buyerMessages:Number(counts.total),note,attachments:[],clientId:'auto'+first.id.replaceAll('-',''),fingerprint:digest(first.id+note),createdAt:now});
  return true;
}

async function supplementRepair(tx:Tx,order:Order,job:Job,stored:StoredRevisionMessage[],turn:StoredRevisionMessage[],changes:Change[],delivery:number) {
  const ticketNo=order.serviceState?.freeRepair, current=order.serviceState?.changes;
  if (!ticketNo || !current?.length || order.afterSalePreference || job.mode!=='automation' || !job.singleReview ||
      !['queued','processing','review'].includes(job.status) || job.questionId || job.checks?.layerRevision || job.checks?.layersOnlyRevision ||
      !stored.some(m=>m.ticketNo===ticketNo && m.ticketState==='working') || stored.some(m=>m.ticketNo && m.ticketNo!==ticketNo && m.ticketState!=='resolved') ||
      turn.some(m=>m.ticketNo || m.beforeDelivery || (m.quotedTicket && m.quotedTicket!==ticketNo)) ||
      [...current,...changes].some(c=>c.scope!=='artwork')) return false;
  const merged=[...new Map([...current,...changes].map(c=>[c.field,c])).values()];
  if ((ticketNo>1 && changes.some(c=>!current.some(old=>old.field===c.field))) ||
      (order.status!=='completed' && !localCorrection(order,merged))) return false;
  const [work]=await tx.select().from(afterSaleWork).where(and(eq(afterSaleWork.jobId,job.id),eq(afterSaleWork.orderId,order.id),
    eq(afterSaleWork.deliveryVersion,delivery))).orderBy(desc(afterSaleWork.jobVersion)).limit(1).for('update');
  if (!work || work.actorId!==actor.id || work.ticketNo!==ticketNo || work.note!==job.revisionNote || current.map(c=>c.note).join('\n')!==work.note) return false;
  const queued=job.status==='queued';
  const queuedVersion=queued ? job.version : job.version-job.leaseRound-(job.status==='review'?1:0);
  const origin=and(eq(events.jobId,job.id),eq(events.version,queuedVersion-1),eq(events.reviewerId,actor.id),
    eq(events.kind,queuedVersion===work.jobVersion?'revise':'buyer'));
  const [event]=await tx.select().from(events).where(origin).for('update');
  if (queuedVersion<work.jobVersion || event?.note!==work.note || (queued && job.lease)) return false;
  const note=merged.map(c=>c.note).join('\n');
  const extra=turn.flatMap(m=>m.attachments);
  const revisionAttachments=[...(job.revisionAttachments??[]),...extra];
  if (note.length>16000 || revisionAttachments.length>3) return false;
  const [counts]=await tx.select({total:buyerMessages}).from(orders).where(eq(orders.id,order.id));
  if (queued) {
    await tx.update(events).set({note}).where(origin);
    await tx.update(jobs).set({revisionNote:note,revisionAttachments}).where(eq(jobs.id,job.id));
  } else if (note!==work.note || extra.length) {
    // Replay the complete merged instructions from the delivered pair. A partly edited
    // draft would apply relative changes twice. Revoke the previous lease atomically.
    const [base]=await tx.select({effectKey:drafts.effectKey,comparisonKey:drafts.comparisonKey,psdKey:drafts.psdKey,checks:drafts.checks})
      .from(drafts).innerJoin(approvals,and(eq(approvals.orderId,order.id),eq(approvals.deliveryVersion,delivery),
        eq(approvals.version,drafts.version),eq(approvals.effectKey,drafts.effectKey)))
      .where(and(eq(drafts.jobId,job.id),eq(drafts.version,work.jobVersion-1)));
    if (!base?.psdKey || base.psdKey!==order.sourceFileKey || !base.comparisonKey || !base.effectKey) return false;
    await tx.insert(events).values({jobId:job.id,version:job.version,kind:'buyer',reviewerId:actor.id,note,attachments:[],createdAt:now});
    await tx.update(jobs).set({...base,revisionNote:note,revisionAttachments,status:'queued',version:job.version+1,
      checks:{...revisionFinish(base.checks),flatStage:'preview',revisionMode:'artwork',repairBaseVersion:work.jobVersion-1},
      lease:null,leaseExpiresAt:null,leaseRound:0,workerStage:null,workerProgressAt:null,updatedAt:now}).where(eq(jobs.id,job.id));
  }
  await tx.update(afterSaleWork).set({note,buyerMessages:Number(counts.total),fingerprint:digest(work.clientId+note)})
    .where(and(eq(afterSaleWork.jobId,job.id),eq(afterSaleWork.jobVersion,work.jobVersion)));
  return merged;
}

async function history(tx:Tx,id:string) {
  return tx.select().from(chat).where(eq(chat.orderId,id)).orderBy(asc(chat.createdAt),asc(chat.id));
}

async function complete(id:string,revision:string,intent:Decision) {
  await (await getDb()).transaction(async tx=>{
    const [settings]=await tx.select().from(automationSettings).where(eq(automationSettings.id,1)).for('share');
    const [row]=await tx.select({order:orders,created:epoch}).from(orders).where(eq(orders.id,id)).for('update');
    if (!row) return;
    const {order,created}=row;
    const state=order.serviceState, pending=state?.pending;
    if (!state || !pending || state.revision!==revision || state.human) return;
    const policy=receptionPolicy(created,order.userId);
    const pilot=policy.pilot && pending.pilot;
    const stored=await history(tx,id), turn=stored.slice(-pending.ids.length);
    const [job]=await tx.select().from(jobs).where(eq(jobs.orderId,id)).for('update');
    const [last]=await tx.select({version:deliveries.version}).from(deliveries).where(eq(deliveries.orderId,id)).orderBy(desc(deliveries.version)).limit(1);
    // The only allowed transition during debounce is the same automatic repair entering review.
    const justSubmitted=pilot && pending.repairing && state.freeRepair && intent.kind==='change' && job?.status==='review' &&
      job.lease && pending.jobVersion!==null && job.version===pending.jobVersion+1;
    const sameJob=pending.jobVersion===(job?.version??null) || !!justSubmitted;
    const valid=policy.enabled && (!pending.pilot || pilot) && !order.interventionMessageId && !cancellationPending(order.cancellationHistory) && (pilot || !job?.questionId) &&
      (!pilot || sameJob) &&
      order.status===pending.status && order.requirementsRevision===pending.requirements && pending.delivery===(last?.version ?? 0) &&
      turn.length===pending.ids.length && turn.every((m,i)=>m.id===pending.ids[i] && m.senderId===order.userId && m.role==='buyer');
    state.pending=undefined;state.revision=randomUUID();
    const prior=pilot && state.clarification ? stored.filter(m=>state.clarification!.includes(m.id) && m.role==='buyer') : [];
    const request=[...prior,...turn];
    let answer='';
    if (valid && intent.kind==='reply' && (pilot || policy.service)) {
      answer=intent.text;
      if (pilot && answer===repairFeeReply && request.some(m=>m.ticketState==='open')) {
        state.clarification=prior.length ? prior.map(m=>m.id) : pending.ids;state.phase='buyer';
        answer+='您想改哪里？';
      }
    }
    else if (pilot && valid && intent.kind==='clarify' && !prior.length) {
      state.clarification=pending.ids;state.blockDelivery=pending.hold;state.phase='buyer';answer=intent.text;
    } else if (pilot && valid && intent.kind==='download') {
      if (isImageOnly(order.materialTemplate)) answer='这单只购买了高清成稿，不含 PSD。';
      else if (order.status!=='completed') answer='这单含 PSD，交付并确认收货后，打开订单详情就能下载源文件。';
      else if (order.sourceFileKey) answer='打开这笔订单的详情，在交付文件里下载 PSD 源文件。';
    } else if (pilot && valid && intent.kind==='deadline' && order.status==='in_progress' && job && productionStage(job)) {
      const due=(created+order.deliveryHours*3600)*1000;
      if (due>Date.now()) answer=`这单约定的交付时间是${new Date(due).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})}（北京时间），暂时不能承诺提前完成。`;
    } else if (pilot && valid && intent.kind==='template' && !order.deliveredAt) {
      const replaced=stored.findLast(m=>m.clientId?.startsWith('requirements:') && m.text.startsWith('买家已更换 PSD 模板：'));
      if (replaced && replyTemplate(order.material,order.materialTemplate,order.userId)==='custom' && job?.checks?.templateChanged) answer='已核实，这单的制作要求里已经换成您新上传的 PSD 模板。';
      else if (!prior.length && !isImageOnly(order.materialTemplate)) {
        answer='这单还没核实到新模板。请在订单的「补充要求」中上传 PSD 并提交。';state.phase='buyer';state.clarification=pending.ids;state.blockDelivery=true;
      }
    } else if (valid && policy.service && intent.kind==='questions' && (pilot || !turn.some(m=>m.ticketNo))) {
      const stage=productionStage(job),delivery=isImageOnly(order.materialTemplate)?'image':requiresInitialPsdPair(order.materialTemplate)?'psd':null;
      const replies=intent.topics.map(t=>replyText(t,{status:order.status,delivery,hollow:revisionHollow(job?.checks) ?? order.hollow,
        stage,revision,template:delivery==='psd'?replyTemplate(order.material,order.materialTemplate,order.userId):undefined}));
      if (replies.every(Boolean)) answer=[...new Set(replies)].join('');
      else if (pilot && intent.topics.length===1 && intent.topics[0]==='progress' && ['delivered','completed'].includes(order.status) && !stored.some(m=>m.ticketState==='working'))
        answer=order.status==='completed'?'这单已经确认收货，可以在订单详情查看作品。':'已经交付了，点开订单就能查看作品。';
    } else if (valid && intent.kind==='change' && sameJob) {
      const changes=intent.changes, note=changes.map(c=>c.note).join('\n');
      const attachments=request.flatMap(m=>m.attachments);
      if (pilot && (job?.status==='failed' || (job?.mode==='automation' && !job.singleReview))) throw new Error('制作状态需人工核实');
      if (pilot && job?.questionId && changes.length===1 && changes[0].scope==='finish' && !attachments.length && order.status==='in_progress') {
        const reply=turn.at(-1)!;
        await productionConversation(tx,order,false,stored.slice(0,-turn.length),{...reply,text:changes[0].hollow?'镂空':'实底'});
        const [next]=await tx.select({status:jobs.status}).from(jobs).where(eq(jobs.id,job.id));
        if (next.status==='queued') state.localOnly=true;
        await tx.update(jobs).set({questionId:null,replyUntil:null}).where(eq(jobs.id,job.id));
        answer='好的，'+note;
      } else if (policy.service && order.status==='in_progress' && !order.deliveredAt && job?.status==='review' && changes[0].scope==='layers') {
        const hash=await layerBase(tx,order,job,job.version);
        const requirementsRevision=digest(revision);
        const revisionNote=[job.revisionNote,note].filter(Boolean).join('\n').slice(-16000);
        const binding=layerBinding({...order,requirementsRevision},job,revisionNote);
        await tx.insert(events).values({jobId:job.id,version:job.version,kind:'revise_layers',reviewerId:actor.id,note,attachments:[],createdAt:now});
        await tx.update(jobs).set({version:job.version+1,status:'queued',revisionNote,revisionAttachments:[],round:(job.round ?? 0)+1,
          checks:{...revisionFinish(job.checks),flatStage:'preview',revisionMode:'layers',layerRevision:{draftVersion:job.version,flatSha256:hash,binding}},
          lease:null,leaseExpiresAt:null,leaseRound:0,workerStage:null,workerProgressAt:null,updatedAt:now}).where(eq(jobs.id,job.id));
        await tx.update(orders).set({requirementsRevision,updatedAt:now}).where(eq(orders.id,id));
        if (pilot) state.localOnly=true;
        answer='好的，只调整 PSD 分层，画面保持不变。';
      } else if (policy.service && order.status==='in_progress' && !order.deliveredAt && !changes.some(c=>c.scope==='layers') &&
          job && !['approved','closed'].includes(job.status)) {
        const hollow=changes.find(c=>c.scope==='finish')?.hollow;
        const different=changes.some(c=>c.scope==='finish' ? c.hollow!==(revisionHollow(job.checks) ?? order.hollow) :
          !state.changes?.some(old=>old.field===c.field && old.note===c.note));
        if (different || (pilot && (attachments.length || job.questionId || (hollow!==undefined && !order.finishConfirmed)))) {
          await reviseJob(tx,order,`买家最新要求：${note}`,hollow,false,undefined,stored.find(m=>m.id===job.questionId));
          if (pilot && job.mode==='automation' && (job.attempt || job.effectKey)) state.localOnly=true;
          if (attachments.length) await tx.update(jobs).set({revisionAttachments:[...(job.revisionAttachments ?? []),...attachments]}).where(eq(jobs.id,job.id));
          await tx.update(orders).set({requirementsRevision:digest(revision),updatedAt:now,...(hollow!==undefined && {hollow,finishConfirmed:true})}).where(eq(orders.id,id));
        }
        answer='好的，'+note;
      } else if (pilot && state.freeRepair && job && settings?.enabled && policy.repair) {
        const merged=await supplementRepair(tx,order,job,stored,request,changes,pending.delivery);
        if (merged) {
          state.changes=merged;
          answer='好的，已补充到这次修改里。';
        }
      } else if (policy.repair && settings?.enabled && job &&
          await startRepair(tx,order,job,stored,request,changes,pending.delivery,!!pilot)) {
        if (pilot) state.changes=changes;
        state.freeRepair=request[0].ticketNo!;answer='好的，'+note;
      }
      if (answer && !(pilot && state.freeRepair)) state.changes=[...(state.changes ?? []).filter(c=>!changes.some(n=>n.field===c.field)),...changes];
    }
    const ticket = request.find(m=>m.ticketNo && m.ticketState==='open');
    if (!answer) { state.human=true;state.reason='请人工核对最新留言'; }
    if (pilot) {
      if (state.human) {
        state.reason=!valid?'订单或稿件已变化，请核对最新留言':intent.kind==='handoff'?intent.reason:intent.kind==='change'?'需核对修改范围、授权及当前稿件':'请核实后回复客户';
        state.phase='pending';state.handoff={id:pending.ids.at(-1)!,at:Date.now()};state.blockDelivery=!!(state.blockDelivery || pending.hold);
      } else if (state.phase!=='buyer') {
        state.phase=intent.kind==='change'?'artist':job?.questionId?'buyer':'resolved';
        if (intent.kind==='change') {
          state.clarification=undefined;state.blockDelivery=undefined;
          const notes=intent.changes.map(c=>c.scope==='finish'?c.hollow?'改为镂空':'改为实底':c.note.replace(/，其余不变。|，其他不变。|。$/g,'')).join('，');
          if (answer.startsWith('好的，') && !answer.includes('已补充')) answer=`好的，${notes}。`;
        }
      }
    }
    if (answer && intent.kind==='change' && intent.feeAsked) answer+=repairFeeReply;
    if (!state.human && answer && policy.service && (pilot || stored.findLast(m=>m.role==='admin')?.text!==answer)) {
      const clientId = 'service:v2:'+turn.at(-1)!.id;
      const {added}=revisionConversation(order,actor,'admin',stored,[],{clientId,description:answer,attachments:[],quotedTicket:ticket?.ticketNo ?? turn.at(-1)?.quotedTicket ?? undefined});
      if (added) await tx.insert(chat).values({...added,createdAt:added.createdAt.replace('T',' ').replace('Z','')});
    }
    await tx.update(orders).set({serviceState:state,serviceDue:null}).where(eq(orders.id,id));
  },{isolationLevel:'read committed'});
}

// The due time is also the lease. A crash after sending a classifier request must not bill it twice.
export async function processReception() {
  const task=await (await getDb()).transaction(async tx=>{
    const [order]=await tx.select({id:orders.id,serviceState:orders.serviceState,userId:orders.userId,created:epoch,note:orders.note,hollow:orders.hollow,sourceImageUrl:orders.sourceImageUrl,comparisonImageUrl:orders.comparisonImageUrl}).from(orders).where(sql`${orders.serviceDue} <= UTC_TIMESTAMP(3)`)
      .orderBy(asc(orders.serviceDue)).limit(1).for('update',{skipLocked:true});
    if (!order) return;
    const state=order.serviceState, pending=state?.pending;
    if (!state || !pending || state.human) {await tx.update(orders).set({serviceDue:null}).where(eq(orders.id,order.id));return;}
    const all=await history(tx,order.id),turn=all.slice(-pending.ids.length);
    const pilot=pending.pilot && servicePilot(order.userId);
    const prior=pilot ? all.filter(m=>state.clarification?.includes(m.id) && m.role==='buyer') : [];
    const request=[...prior,...turn];
    const question=all.findLast(m=>m.clientId?.startsWith('service:ask:'));
    const waitingCopy=pilot && question?.text.includes('准确原文') && !all.slice(all.indexOf(question)+1,-request.length).some(m=>m.role==='buyer' && /^原文/.test(m.text));
    const location=turn.length===1 && !turn[0].attachments.length && /^(?:就?是)?([左右][上下]角)?(?:的|那个)?(星星|爱心|边框|花纹|图案)[。！!]*$/.exec(turn[0].text);
    const ambiguous=prior.filter(m=>/^([左右][上下]角)(?:的)?(?:那个|这个)?(?:也)?补(?:一下|齐|全|完整)[。！!]*$/.test(m.text));
    const confirmed=location && ambiguous.length===1 && (!location[1] || ambiguous[0].text.startsWith(location[1]));
    const clarified=confirmed ? prior.map(m=>m===ambiguous[0]?{...m,text:`补全${m.text.slice(0,3)}的${location[2]}`}:m):
      prior.length===1 && !prior[0].attachments.length && /^(?:刚才那张|这张|这个)?(?:帮我)?改一下[吧。]?$/.test(prior[0].text) ? turn:request;
    const afterSale=pilot && ['delivered','completed'].includes(pending.status);
    const returned=afterSale ? new Set(all.filter(m=>m.ticketState==='resolved' && m.ticketDelivery && m.ticketDelivery<=pending.delivery).map(m=>m.ticketDelivery)).size : 0;
    const retryText=/^(?:上次|这次|刚才|这一稿)?(?:还(?:是)?|依然)?没(?:有)?[修改]好(?:了)?(?:[，,。 ]*(?:请|麻烦)?(?:继续|再)(?:修改|改一下|修一下|改改|改|修))?[！!。]*$/;
    const pricing=['delivered','completed'].includes(pending.status) && !clarified.some(m=>m.attachments.length) && clarified.length<=16;
    const feeOnly=turn.every(m=>!m.attachments.length && repairFeeInquiry(m.text,['delivered','completed'].includes(pending.status)));
    const edits=pricing ? clarified.map(m=>({...m,text:separateRepairFee(m.text)})) : clarified;
    const feeAsked=edits.some((m,i)=>m.text!==clarified[i].text);
    const normalized=edits.filter(m=>m.text || m.attachments.length).map(m=>{
      if (afterSale) m={...m,text:repairFollowUp(m.text,request.length===1 && (state.freeRepair || (m.ticketNo??0)>1) ? state.changes : undefined)};
      const copy=waitingCopy && /^(?:原文|小字|文字)(?:是|为|：|:)\s*[「“]?([\p{L}\d -]{1,40})[」”]?$/u.exec(m.text);
      if (confirmed && m.text.startsWith('补全')) return {...m,attachments:[]};
      return copy ? {...m,text:`小字改为「${copy[1]}」`}:m;
    });
    // After repeated deliveries, don't silently replay the same fix on a bare complaint.
    const retry=afterSale && (request[0]?.ticketNo??0)>1 && !request[0].attachments.length && retryText.test(request[0].text.trim()) &&
      (returned<2 || request.length>1 || /继续|再[修改]/.test(request[0].text));
    const last=state.changes?.length===1 ? state.changes[0] : undefined;
    const repeatable=retry && last?.scope==='artwork' && last.field!=='保留色' && !/移动|缩放|标注处/.test(last.note) &&
      !all.slice(all.findLastIndex(m=>m.ticketDelivery===pending.delivery)).some(m=>m.role==='buyer' && m.attachments.length);
    const intent:Decision=pending.busy || turn.length!==pending.ids.length || turn.some((m,i)=>m.id!==pending.ids[i] || m.senderId!==order.userId) ? {kind:'human'}:
      feeOnly ? {kind:'reply',text:repairFeeReply} :
      retry && request.length===1 ? repeatable ? {kind:'change',changes:[last]} : {kind:'clarify',text:'哪一处还没修好？请告诉我具体要改的地方。'} :
      pilot ? decideTurn(retry ? normalized.slice(1) : normalized,true,afterSale ? {returned,asked:prior.length>0} : undefined) : pending.pilot?{kind:'human'}:receptionIntent(feeAsked ? normalized : turn);
    if (feeAsked && intent.kind==='change' && turn.some(m=>separateRepairFee(m.text)!==m.text)) intent.feeAsked=true;
    pending.busy=intent.kind==='unknown';
    const [approved]=pilot && pending.busy && order.comparisonImageUrl===`/api/dispatch/orders/${encodeURIComponent(order.id)}/approved-effect?version=${pending.delivery}`
      ? await tx.select({key:approvals.effectKey,jobId:jobs.id}).from(approvals).innerJoin(jobs,eq(jobs.orderId,approvals.orderId))
        .where(and(eq(approvals.orderId,order.id),eq(approvals.deliveryVersion,pending.delivery))) : [];
    const effectKey=approved?.key.startsWith(`dispatch-review/${approved.jobId}/effect-`) && !approved.key.includes('..') ? approved.key:undefined;
    await tx.update(orders).set({serviceState:state,serviceDue:sql`UTC_TIMESTAMP(3)+INTERVAL 45 SECOND`}).where(eq(orders.id,order.id));
    return {id:order.id,revision:state.revision,intent,text:receptionPolicy(order.created).service?turn[0]?.text:undefined,pilot,request:normalized,
      context:{buyer:order.userId,order,effectKey,history:all.slice(0,-turn.length).slice(-8).map(m=>`${m.role==='buyer'?'客户':'客服'}：${m.text}`)}};
  },{isolationLevel:'read committed'});
  if (!task) return false;
  const intent=task.intent.kind!=='unknown'?task.intent:task.pilot?await understand(task.request,task.context):task.text && process.env.DISPATCH_RECEPTION_FROM ? await classifyQuestion(task.text) : task.intent;
  try {await complete(task.id,task.revision,intent);} catch {await complete(task.id,task.revision,{kind:'human'});}
  return true;
}

export function startReception() {
  let busy=false;
  setInterval(async()=>{
    if (busy) return;
    busy=true;
    try {for (let i=0;i<10 && await processReception();i++) { /* drain due turns */ }}
    catch {console.warn('[Dispatch] 订单助手暂不可用，留言已保留');}
    finally {busy=false;}
  },1000).unref();
}
