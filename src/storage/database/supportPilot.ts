import {randomUUID} from 'node:crypto';
import {and,asc,desc,eq,inArray,sql} from 'drizzle-orm';
import {getAliyunOSSKeyFromUrl,getAliyunOSSThumbnailUrlFromUrl,isConfiguredAliyunOSSUrl} from '@/lib/aliyunOSS';
import {normalizeDispatchRevisionSubmission} from '@/lib/dispatchRevision';
import {RevisionAccessError} from '@/lib/dispatchRevisionConversation';
import {separateRepairFee,type ServicePhase} from '@/lib/dispatchReception';
import {decideTurn,selectOrder,servicePilot,type Decision,type Turn} from '@/lib/servicePilot';
import {getDb} from './client';
import {supportReception as queue,supportTickets as tickets,supportMessages as messages,dispatchOrders as orders} from './shared/schema';
import {generalFeedback,supportHandoff} from './supportTicketManager';
import {databaseRevisionConversation} from './dispatchRevisionManager';
import {understand} from './serviceDecision';

type Tx=Parameters<Parameters<Awaited<ReturnType<typeof getDb>>['transaction']>[0]>[0];
type Ticket=typeof tickets.$inferSelect;
export type SupportState={revision:string;phase:ServicePhase;ids:string[];choices?:string[];busy?:boolean;reason?:string;orderId?:string;asked?:boolean;handoff?:{id:string;at:number}};
const service='system:support';
const fresh=():SupportState=>({phase:'auto',revision:randomUUID(),ids:[]});
const stale=()=>new RevisionAccessError(409,'会话已变化，请刷新后再试');
const now=sql`UTC_TIMESTAMP()`;
async function read(tx:Tx,ticket:Ticket):Promise<SupportState> {
  const [row]=await tx.select().from(queue).where(eq(queue.ticketId,ticket.id));
  const state=row?.state??{...fresh(),revision:'0'};
  if (ticket.handledBy===supportHandoff) state.phase='pending';
  else if (ticket.handledBy && ticket.handledBy!==service || (!ticket.handledBy && ticket.adminNote)) state.phase='human';
  return state;
}

async function save(tx:Tx,ticketId:string,state:SupportState,waiting=false) {
  const due=waiting?sql`UTC_TIMESTAMP(3)+INTERVAL 5 SECOND`:null;
  await tx.insert(queue).values({ticketId,state,due}).onDuplicateKeyUpdate({set:{state,due}});
}

// All writers take the ticket lock first. A new turn cancels a leased model result.
export async function enqueueSupport(tx:Tx,ticket:Ticket,id:string,staff=false) {
  if (!servicePilot(ticket.userId)) return false;
  const state=await read(tx,ticket);
  if (staff) state.phase='human';
  const waiting=state.phase!=='human' && state.phase!=='pending';
  if (waiting) {
    state.ids=[...state.ids,id].slice(-17);state.phase='auto';state.choices=undefined;state.busy=false;state.orderId=undefined;
    await tx.update(tickets).set({status:'processing',handledBy:service}).where(eq(tickets.id,ticket.id));
  }
  state.revision=randomUUID();
  await save(tx,ticket.id,state,waiting);
  return true;
}

async function recent(tx:Tx,user:string,ids?:string[]) {
  return tx.select({id:orders.id,number:orders.orderNumber,source:orders.sourceImageUrl,status:orders.status}).from(orders)
    .where(and(eq(orders.userId,user),inArray(orders.status,['pending_assignment','in_progress','delivered','completed']),ids?inArray(orders.id,ids):undefined))
    .orderBy(desc(orders.createdAt),desc(orders.id)).limit(8);
}

async function load(tx:Tx,ticket:Ticket,state:SupportState) {
  const rows=await tx.select().from(messages).where(eq(messages.ticketId,ticket.id)).orderBy(desc(messages.sequence)).limit(28);
  const turn:Turn[]=state.ids.map(id=>{
    if (id==='first') return {text:ticket.description,attachments:ticket.attachments??[]};
    const message=rows.find(m=>m.clientId===id && m.role==='customer');
    if (!message) throw stale();
    return {text:message.body,attachments:message.attachments??[]};
  });
  return {turn,history:rows.filter(m=>!state.ids.includes(m.clientId)).slice(0,8).reverse().map(m=>`${m.role}:${m.body}`)};
}

// The notification belongs to the handoff, not to a message in the buyer's chat.
export async function handoffSupport(tx:Tx,id:string,reason?:string) {
  await tx.update(tickets).set({handledBy:supportHandoff,status:'pending',updatedAt:now}).where(eq(tickets.id,id));
  await save(tx,id,{...fresh(),phase:'pending',reason,handoff:{id:randomUUID(),at:Date.now()}});
}

async function answer(tx:Tx,id:string,state:SupportState,body:string) {
  if (body) await tx.insert(messages).values({ticketId:id,role:'staff',body,clientId:randomUUID(),attachments:[]});
  await tx.update(tickets).set({handledBy:service,status:state.phase==='resolved'?'resolved':'processing',
    ...(body && {adminNote:body,handledAt:now}),updatedAt:now}).where(eq(tickets.id,id));
  if (state.phase!=='buyer') state.ids=[];
  state.revision=randomUUID();state.busy=false;
  await save(tx,id,state);
}

export async function processSupport() {
  const db=await getDb();
  const [head]=await db.select({id:queue.ticketId}).from(queue).where(sql`${queue.due}<=UTC_TIMESTAMP(3)`).orderBy(asc(queue.due)).limit(1);
  if (!head) return false;
  const task=await db.transaction(async tx=>{
    const [ticket]=await tx.select().from(tickets).where(and(eq(tickets.id,head.id),generalFeedback)).for('update');
    const [row]=await tx.select().from(queue).where(and(eq(queue.ticketId,head.id),sql`${queue.due}<=UTC_TIMESTAMP(3)`)).for('update');
    if (!row) return;
    const state=row.state;
    if (!ticket || ticket.handledBy!==service || state.phase!=='auto') {await save(tx,head.id,state);return;}
    if (state.busy || !servicePilot(ticket.userId) || state.ids.length>16) {
      await handoffSupport(tx,head.id,'接待中断或留言过长，请人工核实');return;
    }
    await tx.update(queue).set({state:{...state,busy:true},due:sql`UTC_TIMESTAMP(3)+INTERVAL 45 SECOND`}).where(eq(queue.ticketId,head.id));
    return {ticket,state,...await load(tx,ticket,state)};
  });
  if (!task) return true;
  const {ticket,state,turn,history}=task;
  const decision:Decision=await understand(turn,{buyer:ticket.userId,history});
  await db.transaction(async tx=>{
    const [current]=await tx.select().from(tickets).where(and(eq(tickets.id,ticket.id),eq(tickets.userId,ticket.userId),generalFeedback)).for('update');
    if (!current || current.handledBy!==service || (await read(tx,current)).revision!==state.revision) return;
    if (servicePilot(ticket.userId)) {
      if (decision.kind==='reply' || decision.kind==='ignore') return answer(tx,ticket.id,{...fresh(),phase:'resolved'},decision.kind==='reply'?decision.text:'');
      if (decision.kind==='clarify' && !state.asked) return answer(tx,ticket.id,{...state,asked:true,phase:'buyer'},decision.text);
      if (decision.kind==='choose' && !state.asked) {
        const candidates=await recent(tx,ticket.userId);
        const numbers=turn.map(m=>m.text).join(' ').match(/DP[\w-]+/ig)??[];
        const matching=candidates.filter(c=>!numbers.length || numbers.length===1 && c.number.toLowerCase()===numbers[0].toLowerCase());
        if (matching.length===1 && matching[0].status==='pending_assignment' && decideTurn(turn,true).kind==='questions')
          return answer(tx,ticket.id,{...fresh(),phase:'resolved'},'已收到订单，正在等待指派。');
        const choices=matching.filter(c=>c.status!=='pending_assignment').map(c=>c.id);
        if (choices.length) return answer(tx,ticket.id,{...state,choices,phase:'buyer',asked:true},selectOrder);
      }
    }
    await handoffSupport(tx,ticket.id,decision.kind==='handoff'?decision.reason:'无法确认关联订单或客户要求');
  });
  return true;
}

export async function supportView(tx:Tx,ticket:Ticket,staff:boolean) {
  if (!servicePilot(ticket.userId)) return;
  const state=await read(tx,ticket);
  const choices=!staff && state.phase==='buyer' && state.choices ? await recent(tx,ticket.userId,state.choices):[];
  const latest=staff && state.phase==='pending' ? await tx.select({text:messages.body}).from(messages).where(and(eq(messages.ticketId,ticket.id),eq(messages.role,'customer'))).orderBy(desc(messages.sequence)).limit(3):[];
  return {revision:state.revision,phase:state.phase,orderId:state.orderId,
    ...(staff && state.phase==='pending' && {handoff:{request:[ticket.description,...latest.reverse().map(m=>m.text)].map(t=>t||'图片咨询').join('；').slice(-240),status:'未关联订单',done:'已保留本次咨询',decision:state.reason||'请核实客户诉求'}}),
    choices:await Promise.all(choices.map(async o=>({id:o.id,number:o.number,thumbnail:getAliyunOSSKeyFromUrl(o.source)?.startsWith(`uploads/dispatch-reference/${ticket.userId}/`)
      ? await getAliyunOSSThumbnailUrlFromUrl(o.source,144,900):null})))};
}

export async function manageSupport(id:string,admin:string,revision:string,human:boolean) {
  await (await getDb()).transaction(async tx=>{
    const [ticket]=await tx.select().from(tickets).where(and(eq(tickets.id,id),generalFeedback)).for('update');
    if (!ticket || !servicePilot(ticket.userId) || (await read(tx,ticket)).revision!==revision) throw stale();
    await save(tx,id,{...fresh(),phase:human?'human':'auto'});
    await tx.update(tickets).set({status:'processing',handledBy:human?admin:service,updatedAt:now}).where(eq(tickets.id,id));
  });
}

export async function linkSupport(id:string,buyer:string,revision:string,orderId:string) {
  const actor={id:buyer,username:'买家',isAdmin:false,isDesigner:false};
  const thread=await databaseRevisionConversation(orderId,actor,undefined,false,false,async(tx,order,stored)=>{
    const [ticket]=await tx.select().from(tickets).where(and(eq(tickets.id,id),eq(tickets.userId,buyer),generalFeedback)).for('update');
    if (!ticket || ticket.handledBy!==service) throw stale();
    const state=await read(tx,ticket);
    if (state.revision!==revision || state.phase!=='buyer' || !state.choices?.includes(orderId)) throw stale();
    const {turn}=await load(tx,ticket,state);
    const description=turn.map(m=>m.text.replace(/DP[a-z0-9_-]+/ig,n=>n.toLowerCase()===order.orderNumber.toLowerCase()?'':n)).join('\n').trim()||'进度怎么样了？';
    const attachments=turn.flatMap(m=>m.attachments);
    if (description.length>3000 || attachments.length>3) throw stale();
    const afterSale=['delivered','completed'].includes(order.status);
    const intent=decideTurn([{text:afterSale && !attachments.length?separateRepairFee(description):description,attachments}],true);
    const newTicket=afterSale && !stored.some(m=>m.ticketNo && m.ticketState!=='resolved') &&
      ['change','unknown','clarify'].includes(intent.kind);
    await answer(tx,id,{...fresh(),phase:'resolved',orderId},`已关联 ${order.orderNumber}，请在订单沟通中继续。`);
    return normalizeDispatchRevisionSubmission({description,attachments,newTicket,clientId:'support_'+revision},buyer,isConfiguredAliyunOSSUrl);
  });
  return `/dispatch?view=mine&order=${encodeURIComponent(orderId)}&chat=1&message=${encodeURIComponent(thread.messages.at(-1)!.id)}`;
}
