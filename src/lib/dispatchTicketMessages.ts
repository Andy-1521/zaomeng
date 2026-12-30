import type { RevisionMessage } from './dispatchRevisionConversation';
import { dispatchTimestamp } from './dispatchCardState';

type BuyerText = Pick<RevisionMessage,'text'|'attachments'>;

function questionBody(question:string) {
  return question.replace(/\s/g,'').replace(/^(?:你好[，,]?|您好[，,]?)?(?:请问(?:一下)?|想问下|麻烦问下)?[，,]?/,'')
    .replace(/^(?:我这单|这单|这张图|这个订单|我的订单)/,'').replace(/[？?。！!~～]+$/,'')
    .replace(/[，,。！!？?](?:谢谢[你您]?|麻烦回复)$/,'');
}

export const repairFeeReply='原订单的售后改稿是免费的，不另外收费。';

// Outside an after-sale conversation the question must explicitly name a revision.
export function repairFeeInquiry(question:string,afterSale=false) {
  const text=questionBody(question);
  const scope=/^(?:申请|提交)?(?:售后(?:工单)?|工单)?(?:再次|继续|再)?(?:改稿|修稿|返修|修改稿?|改图|修图|改一下)?/.exec(text)![0];
  if (!afterSale && !/售后|工单|改|修/.test(scope)) return false;
  const fee=text.slice(scope.length).replace(/[呀啊呢]$/,'');
  if (/^(?:(?:费用|价格|收费)(?:是|要)?多少(?:钱)?|(?:需要|要|收)?多少钱|怎么收费|收不收费)$/.test(fee)) return true;
  if (!/[？?吗么]|是否|是不是|要不要|需不需要/.test(question)) return false;
  return /^(?:还?(?:是不是|是|是否)?免费(?:的)?|还?(?:会不会|会|要不要|需不需要|需要|要|得|是否需要|是否)?(?:另外|额外|另行|再)?(?:收费|收钱|付费|付钱|加钱|花钱|扣钻石|扣费|要钱))[吗么]?$/.test(fee);
}

// Policy questions are neither production answers nor requests for a refund.
function refundInquiry(question:string) {
  const text=questionBody(question);
  return /^还?(?:能不能|可不可以|能否|是否可以|是否能)(?:申请)?退款[吗么]?$/.test(text) ||
    /^(?:还?(?:可以|能)(?:申请)?退款[吗么]|退款[，,]?(?:可以吗|[吗么]|(?:需要?|要)?等?多久(?:能|才|才能)?(?:到账)?|什么时候(?:能)?到账))$/.test(text);
}

function stopInquiry(question:string) {
  const text=questionBody(question).replace(/^[，,]?(?:你们|画师)?(?:现在)?(?:已经?)?/,'');
  return /^(?:能不能|可不可以|能否|是否(?:可以|能)?)先?(?:停工|终止制作|暂停制作|停止制作)[吗么]?$/.test(text) ||
    /^(?:可以|能)?先?(?:停工|终止制作|暂停制作|停止制作)(?:了?[吗么]|了?没有?)$/.test(text) ||
    (/[?？]\s*$/.test(question) && /^(?:停工|终止制作|暂停制作|停止制作)了?$/.test(text));
}

const artworkPart=/字|图案|标志|背景|角落|[左右上下][边角侧]|第[一二三四五六七八九十\d]+行|这(?:个(?!订单)|处|里|部分)/;

function explicitStop(part:string,previous:string) {
  const command=part.replace(/^(?:我?这单|这个订单|我的订单|整单)/,'');
  // A short object can name just one part of the artwork, not the whole job.
  if (command===part && artworkPart.test(previous) && !/(?:有问题|不对|错了)$/.test(previous)) return false;
  return /^(?:请|麻烦)?(?:你们|帮我|给我|帮忙|画师)?(?:(?:暂时|现在|马上|立刻)?先?(?:停工|终止制作)|暂时先?(?:别|不要|不用)制作了?)(?:一下|吧|谢谢[你您]?)?$/.test(command);
}

// Match complete requests, not print copy, negations or questions about refund policy.
export function requestsIntervention(text:string) {
  const prose = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g,'文字');
  return prose.split(/[。.!！；;]|(?<=[？?])/).some(sentence => {
    if (refundInquiry(sentence) || stopInquiry(sentence)) return false;
    const parts = sentence.replace(/[？?]$/,'').replace(/[^\S\n]/g,'').split(/[，,\n]+/).filter(Boolean);
    const copy = parts.findIndex(part=>/(?:字|文案|写上|印上|内容)[：:]$/.test(part));
    return parts.some((part,index) => {
      if (refundInquiry(part) || stopInquiry(part)) return false;
      const inCopy=copy>=0 && index>copy;
      if (inCopy && /^(?:退款|投诉|暂停制作|转人工)$/.test(part)) return false;
      if (!inCopy && explicitStop(part,parts[index-1] ?? '')) return true;
      const request = part.replace(/^(?:我?这单|这个订单|我的订单)(?=请|麻烦|帮我|给我)/,'')
        .replace(/^(?:请问|麻烦|请|能不能|能否|可以)?(?:现在|马上)?(?:你们|帮我|给我|帮忙|画师)?(?:现在|马上|先)?/, '')
        .replace(/(?:一下|吧|了|吗|可以吗|谢谢|谢谢您|谢谢你)+$/, '');
      if (/^(?:我?这单)?(?:我想要?|需要|我?要求?|申请|我要申请)?(?:(?:转接?|找|联系)人工(?:客服)?(?:处理|服务)?|人工(?:客服|处理|介入)?|客服介入|投诉|退款|退钱|退单|取消(?:这单|(?:这(?:笔|个|张))?订单))$/.test(request)) return true;
      if (/^(?:我?这单)?(?:不要|不用|别)(?:做|画|制作)了(?:直接|请|给我)?退款$/.test(request)) return true;
      // A previous clause can supply the object of “不要改了”, e.g. “右下角这个字，不要改了”.
      if (/^(?:别|不要|不用)/.test(request) && artworkPart.test(parts[index-1] ?? '')) return false;
      if (/(?:不要|不用|别)改$/.test(request) && /(?:按原稿|照旧|继续制作)/.test(parts[index+1] ?? '')) return false;
      return /^(?:我?这(?:单|张图?|个订单)|订单)?(?:先)?(?:(?:暂停|停止|停)(?:一下)?(?:制作|画图|修稿|处理|这单)?|(?:别|不要|不用)再?(?:继续)?(?:做|画|改|制作|修稿))$/.test(request);
    });
  });
}

// A question we can answer from order facts is not an answer to a pending production question.
export function serviceQuestion(question:string) {
  if (stopInquiry(question)) return 'manual';
  const text=questionBody(question).replace(/[吗么][呀啊]?$/,'吗');
  const progress=text.replace(/^(?:修改稿|修稿|画稿|(?:我的|这张|这个)?(?:售后工单|售后|工单))/,'').replace(/^现在/,'');
  if (/^(?:进度怎么样了?|是什么进度|(?:画|做|改)?到哪(?:一步|里)?了|还没(?:好|做好|画好|改好|完成|出图)吗|还(?:要|需|需要|得|有)多久)$/.test(progress) ||
      /^(?:画师)?(?:已经|已)?(?:接手|接单|开工|开始(?:画图?|做|制作|修稿)|(?:画|做|改|修改)[好完]|交稿|交付)(?:了?吗|了?没有?)$/.test(progress) ||
      /^(?:(?:还(?:要|需|需要|得|有))?多久|什么时候)(?:才?能|可以)?(?:交付|交稿|出图|[做画改]?好|完成)$/.test(progress)) return 'progress';
  if (/^(?:(?:已|已经)?(?:提审|提交审核)了?(?:几|多少)次了?|第几次提审了?)$/.test(progress)) return 'submissions';
  // A question about approval or an ambiguous count needs a person, not a new brief.
  if (/^(?:(?:这是)?第几次了|(?:画师)?(?:改|修改|交付)了几次了?|(?:已|已经)?审核通过了?吗)$/.test(progress)) return 'manual';
  if (/^(?:(?:有|含|包含|包括|带)(?:分层)?(?:PSD(?:文件)?|源文件|分层文件)吗|(?:交付|包含)(?:哪些|什么)文件)$/i.test(text)) return 'delivery';
  if (/^(?:选的|下单选的)?是(?:(?:镂空|实底)的?吗|镂空还是实底|实底还是镂空)$/.test(text)) return 'finish';
  const selection=text.replace(/^(?:下单)?(?:用的|选的)/,'').replace(/模版/g,'模板');
  if (/^是?(?:哪个|哪种|哪款|什么)(?:PSD)?模板$/i.test(selection) ||
      /^是(?:我上传的|通用的?|自定义的?)(?:PSD)?模板吗$/i.test(selection) ||
      /^(?:PSD)?模板是(?:我上传的|通用的?|自定义的?)吗$/i.test(selection)) return 'template';
  if (/^是?(?:全屏图?还是非全屏图?|非全屏图?还是全屏图?)$/.test(selection) ||
      /^是非?全屏图?(?:模板)?吗$/.test(selection)) return 'templateFormat';
  return null;
}

// A single bubble can contain several questions. Never drop an unrecognized clause.
export function serviceTopics(text:string) {
  const classify=(part:string)=>serviceQuestion(part) ?? (refundInquiry(part) ? 'refund' as const : null);
  const single=classify(text);
  if (single) return [single];
  const parts=text.split(/[?？。；;\n]+|(?<=[吗么没])[，,]/).map(part=>part.trim()).filter(Boolean);
  if (parts.length<2) return null;
  const topics=parts.map(classify);
  return topics.every(topic=>topic!==null) ? topics : null;
}

type BuyerNote = BuyerText | {text:string; attachmentCount:number};

export function isServiceFollowUp(message:BuyerNote, answered:boolean) {
  if (('attachmentCount' in message ? message.attachmentCount : message.attachments.length) !== 0) return false;
  const text = message.text.replace(/\s/g,'').replace(/[！!。~～?？]+$/,'');
  const reminder = text.replace(/[，,。！!？?]谢谢[你您]?$/,'');
  return /^(?:谢谢[你您]?|辛苦了|多谢|感谢)$/.test(text) ||
    serviceTopics(message.text)!==null ||
    /^(?:麻烦|请)?(?:你们?)?(?:帮我|帮忙)?(?:催单|催(?:一下|下|一催)(?:进度)?|(?:能不能|能|可以)?再?快一?点(?:出图|交付|做好|完成)?)(?:吧|吗|可以吗)?$/.test(reminder) ||
    (answered && /^(?:好[的哒]?|收到[了]?|明白了|知道了)$/.test(text));
}

// For display only. Writes still validate the last message, including ordinary chat.
type TicketNote = BuyerNote & Pick<RevisionMessage,'ticketNo'|'ticketState'|'beforeDelivery'>;
export function isTicketChat(message:TicketNote) {
  return !message.ticketNo && isServiceFollowUp(message,!message.beforeDelivery);
}

export function ticketMessageSummary<T extends TicketNote>(messages:T[]) {
  const notes:T[] = [], chat:T[] = [];
  let briefKnown=false;
  for (const message of messages) {
    if (message.ticketNo) briefKnown=message.ticketState==='working' || message.ticketState==='resolved';
    const routine=briefKnown ? isTicketChat(message) : !message.ticketNo && isServiceFollowUp(message,false);
    (routine ? chat : notes).push(message);
  }
  return {notes,chat};
}

// Formal edits already update the order brief and invalidate the previous draft.
export function isBuyerChatNote(message:BuyerText & {clientId:string|null}) {
  return !message.clientId?.startsWith('requirements:') && !isServiceFollowUp(message,true);
}

type TicketMessage = Pick<RevisionMessage, 'id' | 'role' | 'beforeDelivery' | 'ticketNo' | 'quotedTicket' | 'ticketState'>;
export type ReviewBuyerMessage = TicketMessage & Pick<RevisionMessage,'text'|'reviewNote'|'createdAt'> & { attachmentCount:number };

type ResolutionMessage = Pick<RevisionMessage,'beforeDelivery'|'ticketNo'|'ticketState'|'ticketDelivery'|'resolvesTicket'|'createdAt'>;

// Match the resolved queue: only the linked delivery or closing reply ends a ticket.
// Older records may have neither, in which case the application is the only known time.
export function latestResolvedTicket(messages: readonly ResolutionMessage[], deliveries: readonly {version:number; at:string|null}[]) {
  const published = new Map(deliveries.map(d => [d.version, dispatchTimestamp(d.at ?? '')]));
  const replies = new Map<number, number>();
  for (const m of messages) {
    if (m.beforeDelivery || !m.resolvesTicket) continue;
    const at = dispatchTimestamp(m.createdAt);
    if (at > (replies.get(m.resolvesTicket) ?? 0)) replies.set(m.resolvesTicket, at);
  }
  let latest: {ticketNo:number; at:number} | undefined;
  let count = 0;
  for (const m of messages) {
    if (m.beforeDelivery || !m.ticketNo || m.ticketState !== 'resolved') continue;
    const at = (m.ticketDelivery && published.get(m.ticketDelivery)) || replies.get(m.ticketNo) || dispatchTimestamp(m.createdAt) || 0;
    if (!latest || at > latest.at || (at === latest.at && m.ticketNo > latest.ticketNo)) latest = {ticketNo:m.ticketNo, at};
    count++;
  }
  return latest && {...latest, count};
}

// The caller first narrows the conversation to the current ticket or order brief.
export function notesAfterSubmission<T extends Pick<RevisionMessage,'ticketNo'|'createdAt'>>(messages:T[], submittedAt?:string|null) {
  if (!submittedAt) return [];
  const at = Date.parse(submittedAt);
  return messages.filter(m=>!m.ticketNo && Date.parse(m.createdAt) > at);
}

// Older conversations have unquoted follow-ups. Only the original application
// changes that context; an explicit reference belongs to that message alone.
export function buyerTicketMessages<T extends TicketMessage>(messages: T[], ticketNo: number): T[] {
  let current: number | null = null;
  return messages.filter(message => {
    if (message.role !== 'buyer' || message.beforeDelivery || message.id.startsWith('ticket-')) return false;
    if (message.ticketNo) current = message.ticketNo;
    return (message.quotedTicket ?? current) === ticketNo;
  });
}
