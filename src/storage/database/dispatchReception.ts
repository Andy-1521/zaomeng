import { createHash, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { receptionIntent, type Intent, type ReceptionState, type Change } from '@/lib/dispatchReception';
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
import { automationJobs as jobs, automationApprovals as approvals, automationSettings, afterSaleWork, automationReviewMessages as events } from './shared/dispatchAutomationSchema';
import { buyerMessages } from './dispatchOrderManager';
import { requireReviewOwner } from './dispatchReviewer';
import { reviseJob } from './dispatchRequirements';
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

export function receptionPolicy(createdEpoch:number) {
  const active=(from?:string)=>!!from && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(from) && createdEpoch*1000>=Date.parse(from);
  const service=active(process.env.DISPATCH_RECEPTION_FROM), repair=active(process.env.DISPATCH_FIRST_REPAIR_FROM);
  return {service,repair,enabled:service||repair};
}

export async function setReception(orderId:string,admin:string,human:boolean,revision:string) {
  await (await getDb()).transaction(async tx=>{
    const [row]=await tx.select({order:orders,created:epoch}).from(orders).where(eq(orders.id,orderId)).for('update');
    if (!row || row.order.userId===admin || !receptionPolicy(row.created).enabled) throw new RevisionAccessError(403,'无法操作此订单');
    const {order}=row;
    await requireReviewOwner(tx,order,admin);
    if ((order.serviceState?.revision ?? '0')!==revision || (!human && (order.interventionMessageId || cancellationPending(order.cancellationHistory))))
      throw new RevisionAccessError(409,'请核对最新留言和暂停状态');
    await tx.update(orders).set({serviceDue:null,serviceState:{...order.serviceState,revision:randomUUID(),human,reason:undefined,pending:undefined}}).where(eq(orders.id,orderId));
  });
}

export async function enqueueReception(tx:Tx,order:Pick<Order,'id'|'status'|'serviceState'|'requirementsRevision'> & {createdEpoch:number},
    added:StoredRevisionMessage,stored:StoredRevisionMessage[],delivery:number,manual:boolean) {
  const policy=receptionPolicy(order.createdEpoch);
  const state:ReceptionState={...order.serviceState,revision:randomUUID()};
  const old=state.pending;
  state.pending=undefined;
  if (manual || added.role!=='buyer' || (!order.serviceState && stored.some(m=>m.role!=='buyer' && m.senderId!==actor.id))) state.human=true;
  if (!state.human && (policy.service || (policy.repair && (added.ticketNo || old)))) {
    const ids=[...(old?.ids ?? []),added.id];
    const intent=receptionIntent([...stored.filter(m=>ids.includes(m.id)),added]);
    const [job]=await tx.select({version:jobs.version,question:jobs.questionId}).from(jobs).where(eq(jobs.orderId,order.id)).for('update');
    if (ids.length>16 || job?.question || (old && (old.requirements!==order.requirementsRevision || old.delivery!==delivery || old.status!==order.status))) {
      state.human=true;state.reason='请核对最新要求';
    } else if (intent.kind!=='ignore' || added.ticketNo) {
      state.pending={ids,requirements:order.requirementsRevision,status:order.status,jobVersion:job?.version ?? null,delivery,
        hold:intent.kind!=='questions'};
    }
  }
  await tx.update(orders).set({serviceState:state,serviceDue:state.pending ? sql`UTC_TIMESTAMP(3)+INTERVAL 15 SECOND`:null}).where(eq(orders.id,order.id));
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

async function firstRepair(tx:Tx,order:Order,job:Job,turn:StoredRevisionMessage[],changes:Change[],delivery:number) {
  const first=turn[0], artist=job.productionArtistId ?? order.designerUserId;
  if (!first.afterReceipt || first.ticketNo!==1 || first.ticketState!=='open' || first.quotedTicket || turn.slice(1).some(m=>m.ticketNo || (m.quotedTicket && m.quotedTicket!==1)) ||
      order.status!=='completed' || order.afterSalePreference || order.serviceState?.freeRepair || job.mode!=='automation' || !job.singleReview || job.status!=='approved' ||
      !artist || artist===order.userId || !automationArtistIds().includes(artist) || !job.effectKey || !job.comparisonKey ||
      (!isImageOnly(order.materialTemplate) && !job.psdKey) || changes.some(c=>c.scope==='finish')) return false;
  const [available]=await tx.select({id:users.id}).from(users).where(and(eq(users.id,artist),eq(users.isDesigner,true),eq(users.isActive,true))).for('share');
  const [prior]=await tx.select({id:afterSaleWork.jobId}).from(afterSaleWork).where(eq(afterSaleWork.orderId,order.id)).limit(1);
  const [approved]=await tx.select().from(approvals).where(and(eq(approvals.orderId,order.id),eq(approvals.deliveryVersion,delivery)));
  if (prior || available?.id!==artist || approved?.version!==job.version || approved.effectKey!==job.effectKey || (approved.selectedVersion ?? approved.version)!==job.version ||
      order.sourceFileKey!==job.psdKey) return false;
  const note=changes.map(c=>c.note).join('\n'),layers=changes[0].scope==='layers';
  const hash=layers ? await layerBase(tx,order,job,job.version) : undefined;
  const [counts]=await tx.select({total:buyerMessages}).from(orders).where(eq(orders.id,order.id));
  const checks={...revisionFinish(job.checks),flatStage:'preview',revisionMode:layers?'layers':'artwork',
    ...(layers && {layerRevision:{draftVersion:job.version,flatSha256:hash,binding:layerBinding(order,job,note)}})};
  await tx.insert(events).values({jobId:job.id,version:job.version,kind:layers?'revise_layers':'revise',reviewerId:actor.id,note,attachments:[],createdAt:now});
  await tx.update(chat).set({ticketState:'working'}).where(eq(chat.id,first.id));
  await tx.update(jobs).set({status:'queued',version:job.version+1,round:(job.round ?? 0)+1,checks,revisionNote:note,revisionAttachments:[],
    lease:null,leaseExpiresAt:null,leaseRound:0,error:null,issue:null,workerStage:null,workerProgressAt:null,updatedAt:now}).where(eq(jobs.id,job.id));
  await tx.insert(afterSaleWork).values({orderId:order.id,jobId:job.id,actorId:actor.id,ticketNo:1,deliveryVersion:delivery,jobVersion:job.version+1,
    buyerMessages:Number(counts.total),note,attachments:[],clientId:'auto'+first.id.replaceAll('-',''),fingerprint:digest(first.id+note),createdAt:now});
  return true;
}

async function history(tx:Tx,id:string) {
  return tx.select().from(chat).where(eq(chat.orderId,id)).orderBy(asc(chat.createdAt),asc(chat.id));
}

async function complete(id:string,revision:string,intent:Intent) {
  await (await getDb()).transaction(async tx=>{
    const [settings]=await tx.select().from(automationSettings).where(eq(automationSettings.id,1)).for('share');
    const [row]=await tx.select({order:orders,created:epoch}).from(orders).where(eq(orders.id,id)).for('update');
    if (!row) return;
    const {order,created}=row;
    const state=order.serviceState, pending=state?.pending;
    if (!state || !pending || state.revision!==revision || state.human) return;
    const policy=receptionPolicy(created);
    const stored=await history(tx,id), turn=stored.slice(-pending.ids.length);
    const [job]=await tx.select().from(jobs).where(eq(jobs.orderId,id)).for('update');
    const [last]=await tx.select({version:deliveries.version}).from(deliveries).where(eq(deliveries.orderId,id)).orderBy(desc(deliveries.version)).limit(1);
    const valid=policy.enabled && !order.interventionMessageId && !cancellationPending(order.cancellationHistory) && !job?.questionId &&
      order.status===pending.status && order.requirementsRevision===pending.requirements && pending.delivery===(last?.version ?? 0) &&
      turn.length===pending.ids.length && turn.every((m,i)=>m.id===pending.ids[i] && m.senderId===order.userId && m.role==='buyer');
    state.pending=undefined;state.revision=randomUUID();
    let answer='';
    if (valid && policy.service && intent.kind==='questions' && !turn.some(m=>m.ticketNo)) {
      const stage=productionStage(job),delivery=isImageOnly(order.materialTemplate)?'image':requiresInitialPsdPair(order.materialTemplate)?'psd':null;
      const replies=intent.topics.map(t=>replyText(t,{status:order.status,delivery,hollow:revisionHollow(job?.checks) ?? order.hollow,
        stage,revision,template:delivery==='psd'?replyTemplate(order.material,order.materialTemplate,order.userId):undefined}));
      if (replies.every(Boolean)) answer=[...new Set(replies)].join('');
    } else if (valid && intent.kind==='change' && (job?.version ?? null)===pending.jobVersion) {
      const changes=intent.changes, note=changes.map(c=>c.note).join('\n');
      if (policy.service && order.status==='in_progress' && !order.deliveredAt && job?.status==='review' && changes[0].scope==='layers') {
        const hash=await layerBase(tx,order,job,job.version);
        const requirementsRevision=digest(revision);
        const revisionNote=[job.revisionNote,note].filter(Boolean).join('\n').slice(-16000);
        const binding=layerBinding({...order,requirementsRevision},job,revisionNote);
        await tx.insert(events).values({jobId:job.id,version:job.version,kind:'revise_layers',reviewerId:actor.id,note,attachments:[],createdAt:now});
        await tx.update(jobs).set({version:job.version+1,status:'queued',revisionNote,revisionAttachments:[],round:(job.round ?? 0)+1,
          checks:{...revisionFinish(job.checks),flatStage:'preview',revisionMode:'layers',layerRevision:{draftVersion:job.version,flatSha256:hash,binding}},
          lease:null,leaseExpiresAt:null,leaseRound:0,workerStage:null,workerProgressAt:null,updatedAt:now}).where(eq(jobs.id,job.id));
        await tx.update(orders).set({requirementsRevision,updatedAt:now}).where(eq(orders.id,id));
        answer='好的，只调整 PSD 分层，画面保持不变。';
      } else if (policy.service && order.status==='in_progress' && !order.deliveredAt && !changes.some(c=>c.scope==='layers') &&
          job && !['approved','closed'].includes(job.status)) {
        const hollow=changes.find(c=>c.scope==='finish')?.hollow;
        const different=changes.some(c=>c.scope==='finish' ? c.hollow!==(revisionHollow(job.checks) ?? order.hollow) :
          !state.changes?.some(old=>old.field===c.field && old.note===c.note));
        if (different) {
          await reviseJob(tx,order,`买家最新要求：${note}`,hollow);
          await tx.update(orders).set({requirementsRevision:digest(revision),updatedAt:now,...(hollow!==undefined && {hollow,finishConfirmed:true})}).where(eq(orders.id,id));
        }
        answer='好的，'+note;
      } else if (policy.repair && settings?.enabled && job && stored.filter(m=>m.ticketNo).length===1 &&
          await firstRepair(tx,order,job,turn,changes,pending.delivery)) {
        state.freeRepair=1;answer='好的，'+note;
      }
      if (answer) state.changes=[...(state.changes ?? []).filter(c=>!changes.some(n=>n.field===c.field)),...changes];
    }
    const ticket = turn.find(m=>m.ticketNo && m.ticketState==='open');
    const acknowledge = !answer && valid && policy.service && ticket && !ticket.beforeDelivery;
    if (!answer) { state.human=true;state.reason='请人工核对最新留言'; }
    if (acknowledge) {
      const text = turn.map(m=>m.text).join(' ');
      const received = turn.some(m=>m.attachments.length) ? '收到您发的附件了。' : '收到您的反馈了。';
      answer = received + (/字|文案/.test(text) && /模糊|看不清|不够清晰|不清楚|不清晰/.test(text)
        ? '我们会对照原图核对文字清晰度。如果有准确原文，也可以直接发给我。'
        : '我们会对照订单核实，有进展会在这里回复您。');
    }
    if (answer && policy.service && (acknowledge || stored.findLast(m=>m.role==='admin')?.text!==answer)) {
      const clientId = acknowledge ? 'service:ack:'+ticket.id : 'service:v2:'+turn.at(-1)!.id;
      const {added}=revisionConversation(order,actor,'admin',stored,[],{clientId,description:answer,attachments:[],quotedTicket:ticket?.ticketNo ?? undefined});
      if (added) await tx.insert(chat).values({...added,createdAt:added.createdAt.replace('T',' ').replace('Z','')});
    }
    await tx.update(orders).set({serviceState:state,serviceDue:null}).where(eq(orders.id,id));
  },{isolationLevel:'read committed'});
}

// The due time is also the lease. A crash after sending a classifier request must not bill it twice.
export async function processReception() {
  const task=await (await getDb()).transaction(async tx=>{
    const [order]=await tx.select({id:orders.id,serviceState:orders.serviceState,userId:orders.userId,created:epoch}).from(orders).where(sql`${orders.serviceDue} <= UTC_TIMESTAMP(3)`)
      .orderBy(asc(orders.serviceDue)).limit(1).for('update',{skipLocked:true});
    if (!order) return;
    const state=order.serviceState, pending=state?.pending;
    if (!state || !pending || state.human) {await tx.update(orders).set({serviceDue:null}).where(eq(orders.id,order.id));return;}
    const turn=(await history(tx,order.id)).slice(-pending.ids.length);
    const intent:Intent=pending.busy || turn.some((m,i)=>m.id!==pending.ids[i] || m.senderId!==order.userId) ? {kind:'human'}:receptionIntent(turn);
    pending.busy=intent.kind==='unknown';
    await tx.update(orders).set({serviceState:state,serviceDue:sql`UTC_TIMESTAMP(3)+INTERVAL 45 SECOND`}).where(eq(orders.id,order.id));
    return {id:order.id,revision:state.revision,intent,text:receptionPolicy(order.created).service?turn[0]?.text:undefined};
  },{isolationLevel:'read committed'});
  if (!task) return false;
  const intent=task.intent.kind==='unknown' && task.text && process.env.DISPATCH_RECEPTION_FROM ? await classifyQuestion(task.text) : task.intent;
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
