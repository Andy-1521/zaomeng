import type { RevisionMessage } from './dispatchRevisionConversation';
import type { orderFormats } from './dispatchTemplates';
import type { TicketProgress } from './dispatchTicketProgress';
import { buyerTicketMessages, serviceTopics } from './dispatchTicketMessages';

export type ServiceReplyFacts = {
  status:string;
  hollow:boolean;
  delivery:'image'|'psd'|null;
  template?:'custom' | typeof orderFormats[number];
  stage:'assigned'|'working'|'review'|null;
  revision:string;
};

type Conversation = {
  canSend:boolean;
  replyFacts?:ServiceReplyFacts;
  intervention?:unknown;
  cancellationPending?:boolean;
  productionWait?:{until:string|null};
  workingTask?:{ticketNo:number;status:string}|null;
  ticketProgress?:TicketProgress|null;
  messages:Pick<RevisionMessage,'id'|'role'|'isOwn'|'text'|'attachments'|'beforeDelivery'|'afterReceipt'|'ticketNo'|'ticketState'|'quotedTicket'>[];
};

export function replyText(topic:NonNullable<ReturnType<typeof serviceTopics>>[number], facts:ServiceReplyFacts, ticket?:TicketProgress|null) {
  if (topic==='progress') {
    if (!facts.stage) return null;
    const subject=ticket || ['completed','delivered'].includes(facts.status) ? '修改稿' : '这张图';
    if (facts.stage==='assigned') return '您的需求已收到，还没开始制作。';
    if (facts.stage==='working') return `${subject}正在制作中。`;
    if (facts.stage==='review') return `${subject}还在处理中，完成后会发给您。`;
  }
  if (topic==='submissions' && (ticket || facts.status==='completed' || facts.status==='delivered') && facts.stage)
    return '您可以在订单里查看已收到的稿件。';
  if (ticket) return null;
  if (topic==='delivery') {
    if (facts.delivery==='image') return '这单选的是仅高清成稿，不含分层 PSD。';
    if (facts.delivery==='psd') return '这单选的是高清成稿和分层 PSD。';
  }
  if (topic==='finish' && typeof facts.hollow==='boolean')
    return facts.hollow ? '工艺选的是镂空。' : '工艺选的是实底，不镂空。';
  if ((topic==='template' || topic==='templateFormat') && facts.delivery==='psd') {
    if (facts.template==='custom' && topic==='template') return '订单里选的是您上传的 PSD 模板。';
    if (facts.template==='通用') return '订单里选的是非全屏图通用 PSD 模板。';
    if (facts.template==='全屏图') return '订单里选的是全屏图（菲林壳）通用 PSD 模板。';
  }
  return null;
}

export function suggestServiceReply(thread:Conversation, orderStatus:string) {
  const {replyFacts:facts,workingTask,productionWait,ticketProgress,messages}=thread;
  const last=messages.at(-1);
  if (!thread.canSend || workingTask===undefined || thread.intervention || thread.cancellationPending || productionWait?.until ||
      !facts || facts.status!==orderStatus || !/^[a-f0-9]{64}$/.test(facts.revision) ||
      last?.role!=='buyer' || last.ticketNo) return null;
  const afterSale=orderStatus==='delivered' || orderStatus==='completed';
  if (afterSale) {
    const pending=messages.filter(m=>m.ticketNo && m.ticketState!=='resolved');
    if (!workingTask || !ticketProgress || !facts.stage || pending.length!==1 ||
        pending[0].ticketState!=='working' || pending[0].ticketNo!==workingTask.ticketNo ||
        ticketProgress.ticketNo!==workingTask.ticketNo ||
        ticketProgress.stage!==facts.stage || workingTask.status!==({assigned:'queued',working:'processing',review:'review'})[facts.stage]) return null;
  } else if (orderStatus!=='in_progress' || workingTask || ticketProgress) return null;

  // The accepted ticket starts a new turn. Never truncate an unanswered buyer turn to fit the limit.
  const start=messages.findLastIndex(m=>m.role!=='buyer' || (workingTask && m.ticketNo===workingTask.ticketNo))+1;
  if (messages.length-start>3) return null;
  const questions=messages.slice(start);
  const ticket=workingTask ? buyerTicketMessages(messages,workingTask.ticketNo).slice(-questions.length) : null;
  const previous=messages.findLast(m=>m.role==='admin')?.text;
  const answers=new Set<string>();
  let count=0;
  for (const [index,question] of questions.entries()) {
    if (question.isOwn || question.attachments.length || question.ticketNo || !question.id || question.id.startsWith('ticket-') ||
        !!question.afterReceipt!==!!last.afterReceipt || (ticket ? ticket[index]!==question : !question.beforeDelivery || question.quotedTicket)) return null;
    const topics=serviceTopics(question.text);
    if (!topics) return null;
    count+=topics.length;
    if (count>3) return null;
    for (const topic of topics) {
      const answer=replyText(topic,facts,ticketProgress);
      if (!answer || previous?.includes(answer)) return null;
      answers.add(answer);
    }
  }
  return {text:[...answers].join(''),replyToMessageId:last.id,replyFactsRevision:facts.revision};
}
