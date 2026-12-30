import { automaticRepairBrief, requestedHollow } from './dispatchRevisionFinish';
import { isServiceFollowUp, repairFeeInquiry, requestsIntervention, serviceTopics } from './dispatchTicketMessages';
import { isImageOnly, type MaterialTemplate } from './dispatchTemplates';

type Scope = 'layers'|'artwork'|'finish';
export type Change = {scope:Scope; field:string; note:string; hollow?:boolean};
export const servicePhases = {auto:'智能接待', buyer:'等待客户', artist:'等待画师', pending:'等待人工', human:'人工接管', resolved:'已解决'};
export type ServicePhase = keyof typeof servicePhases;
export type Handoff = {request:string; status:string; done:string; decision:string};
export type ReceptionState = {
  human?:boolean; reason?:string; revision:string; freeRepair?:number;
  phase?:ServicePhase; handoff?:{id:string; at:number}; clarification?:string[]; blockDelivery?:boolean; localOnly?:boolean;
  pending?:{ids:string[]; requirements:string; status:string; jobVersion:number|null; delivery:number; busy?:boolean; hold:boolean; pilot?:boolean; repairing?:boolean};
  changes?:Change[];
};
export type ReceptionView = {human:boolean; phase?:ServicePhase; handoff?:Handoff; reason?:string; revision:string; pending:boolean; canManage:boolean; summary:ReturnType<typeof requirementSummary>};
export function requirementSummary(order:{note:string|null;material:string;materialTemplate:MaterialTemplate|null;hollow:boolean;
  requirementsRevision:string;serviceState:ReceptionState|null;finishConfirmed:boolean}) {
  const image=isImageOnly(order.materialTemplate);
  return {version:order.requirementsRevision, original:order.note || '', template:image ? '无需模板' : order.material,
    delivery:image ? '高清成稿' : '高清成稿和分层 PSD', finish:order.hollow?'镂空':'实底', confirmed:order.finishConfirmed,
    changes:order.serviceState?.changes ?? [], pending:!!order.serviceState?.pending?.hold};
}

type Topic=NonNullable<ReturnType<typeof serviceTopics>>[number];
type Message={text:string;attachments:readonly unknown[]};
export type Intent={kind:'questions';topics:Topic[]}|{kind:'change';changes:Change[];feeAsked?:boolean}|{kind:'ignore'|'human'|'unknown'};

// Only remove a complete pricing question, never a condition or a billing dispute.
export function separateRepairFee(text:string) {
  if (repairFeeInquiry(text,true)) return '';
  const parts=text.split(/([，,。；;？?\n]+)/);
  if (parts.length<3) return text;
  if (!parts.at(-1)?.trim()) parts.splice(-2);
  if (parts.length<3) return text;
  if (repairFeeInquiry(parts.at(-1)!,true)) return parts.slice(0,-2).join('').trim();
  if (repairFeeInquiry(parts[0],true)) return parts.slice(2).join('').trim();
  return text;
}

export function repairFollowUp(text:string, previous?:Change[]) {
  const clean=text.trim().replace(/^(?:(?:还(?:是)?)?没(?:有)?[修改]好|(?:再)?补充(?:一句|一下)?|另外|还有)[，,:：。 ]+/, '');
  const corner=/^(?:还有|另外)?([左右][上下]角)的?(图案|星星|爱心|花纹|边框)也?补(?:一下|齐|全|完整)[吧。！!]*$/.exec(clean);
  if (corner) return `补全${corner[1]}的${corner[2]}`;
  const color=/^(?:还是|那就)?(?:改成|换成|改为)([深浅]?[红橙黄绿青蓝紫粉黑白灰棕米]色|#[a-f\d]{6})[吧。！!]*$/i.exec(clean);
  const only=previous?.length===1 && previous[0];
  if (color && only && only.note.startsWith(only.field+'改为') && /改为(?:[深浅]?.色|#[a-f\d]{6})，其他不变。$/i.test(only.note))
    return `${only.field}改为${color[1]}`;
  return clean || text;
}

// Keep the target explicit: an individual motif is never the whole artwork layer.
function layerChange(text:string):Change|undefined {
  const request=text.replace(/^(?:把|将)/,'').replace(/[,，](?:其余|其他|其它)不(?:变|动)$/,'');
  const target=(name:string)=>{
    if (/^(?:全部|所有|整体)?(?:元素|图案)(?:图层|层|整体)?$/.test(name)) return '元素';
    const named=/^(?:图层「([\p{L}\d_-]{1,24})」|「([\p{L}\d_-]{1,24})」图层|((?:左上角|右上角|左下角|右下角|中间)?(?:标题|文字|星星|爱心|边框|标志|Logo|LOGO))(?:图层|层)?)$/u.exec(name);
    const label=named && (named[1] || named[2] || named[3]);
    return label && !/^(底色|背景|背景色|元素)$/.test(label) ? label : undefined;
  };
  const change=(name:string,format:(label:string)=>string):Change|undefined=>{
    const field=target(name);
    if (field) return {scope:'artwork',field,note:format(field==='元素'?'全部元素':`图层「${field}」`)+'。'};
  };
  const move=/^(.+?)(?:向|往)?([上下左右])移(?:动)?([1-9]\d{0,3})(?:像素|px)$/i.exec(request);
  if (move) return change(move[1],label=>`${label}向${move[2]}移动${move[3]}像素，其他不变`);
  const scale=/^(.+?)(?:以中心为准)?(放大|缩小|缩放)(到|至|为)?([1-9]\d{0,2})[%％]$/.exec(request);
  if (scale) {
    const [,name,verb,to,amount]=scale;
    if (!to && verb==='缩放') return;
    const percent=to ? +amount : 100+(verb==='缩小'?-1:1)*Number(amount);
    if (percent<1 || percent>999 || percent===100 || (verb==='缩小' && percent>100) || (verb==='放大' && percent<100)) return;
    return change(name,label=>`${label}以中心为准缩放到${percent}%，其他不变`);
  }
  const hide=/^(?:隐藏(.+?)|(.+?)隐藏)(?:[,，]只保留底色)?$/.exec(request);
  if (hide) {
    const name=hide[1] || hide[2];
    if ((target(name)==='元素') !== request.endsWith('只保留底色')) return;
    return change(name,label=>label==='全部元素'?'隐藏全部元素，只保留底色':`隐藏${label}，其他不变`);
  }
}

// Forward only a complete match, never free-form model output or a fragment of a compound instruction.
function edit(message:Message):Change|undefined {
  const text=message.text.replace(/\s/g,'').replace(/^(?:麻烦|请)?(?:帮我)?/,'').replace(/[。！!]+$/,'');
  if (!/\d\s+\d|[「」][^「」]*\s+[^「」]*[「」]/.test(message.text)) {
    const layer=layerChange(text);
    if (layer) return layer;
  }
  if (/^(?:只|仅)?(?:重新|修改|调整|重做|改一下|改)?(?:PSD)?分层(?:，?(?:画面|平面稿)不(?:改|变|动))?$/i.test(text) && /改|调整|重|只|仅/.test(text))
    return {scope:'layers',field:'layers',note:'仅修改 PSD 分层，保持已确认平面稿不变。'};
  if (/^(?:把)?(?:底色和元素|背景和图案)(?:分开|拆成两层)$/.test(text))
    return {scope:'layers',field:'layers',note:'底色与元素分为两层，保持平面稿不变。'};
  const color=/^把?((?:左上角|右上角|左下角|右下角|中间)?(?:文字|标题|图案|边框|背景|底色))(?:颜色)?改[成为]([深浅]?[红橙黄绿青蓝紫粉黑白灰棕米]色|#[a-f\d]{6})(?:，其他不变)?$/i.exec(text);
  if (color) return {scope:'artwork',field:color[1].replace('背景','底色'),note:`${color[1].replace('背景','底色')}改为${color[2]}，其他不变。`};
  const local=/^(?:去掉|删除|移除)(左上角|右上角|左下角|右下角)的?(文字|小字|星星|爱心|边框)$/.exec(text);
  if (local) return {scope:'artwork',field:local[1]+local[2],note:`去掉${local[1]}的${local[2]}，其他不变。`};
  const note=automaticRepairBrief(message);
  if (note.includes('白边')) return {scope:'artwork',field:'edges',note};
  const hollow=requestedHollow(note);
  if (note && typeof hollow==='boolean') return {scope:'finish',field:'finish',note,hollow};
}

export function receptionIntent(messages:Message[]):Intent {
  const changes=new Map<string,Change>(), topics=new Set<Topic>();
  let unknown=false;
  for (const message of messages) {
    const {text}=message;
    if (message.attachments.length || requestsIntervention(text)) return {kind:'human'};
    const questions=serviceTopics(text);
    if (questions) { for (const topic of questions) topics.add(topic); continue; }
    if (isServiceFollowUp({text,attachmentCount:0},true) || /^(?:你好|您好|嗯嗯?|好哒|谢谢啦|OK)[!！。]*$/i.test(text.trim())) continue;
    const change=edit(message);
    if (!change) {
      if (/退[单款钱]|取消|停[工止]|投诉|人工|重画|重新生|整[图张]|不要|别改|算了|还是|改成|撤回|文件|附件|地址|电话|微信|联系|@|https?:|\d{5}/i.test(text)) return {kind:'human'};
      unknown=true;continue;
    }
    if (changes.has(change.field) && changes.get(change.field)?.note!==change.note) return {kind:'human'};
    changes.set(change.field,change);
  }
  if (unknown) return {kind:messages.length===1?'unknown':'human'};
  if (changes.size) return topics.size || (changes.size>1 && (changes.has('finish') || changes.has('layers'))) ? {kind:'human'} : {kind:'change',changes:[...changes.values()]};
  return topics.size ? {kind:'questions',topics:[...topics]} : {kind:'ignore'};
}
