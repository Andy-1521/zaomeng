import { automaticRepairBrief, requestedHollow } from './dispatchRevisionFinish';
import { isServiceFollowUp, requestsIntervention, serviceTopics } from './dispatchTicketMessages';
import { isImageOnly, type MaterialTemplate } from './dispatchTemplates';

type Scope = 'layers'|'artwork'|'finish';
export type Change = {scope:Scope; field:string; note:string; hollow?:boolean};
export type ReceptionState = {
  human?:boolean; reason?:string; revision:string; freeRepair?:number;
  pending?:{ids:string[]; requirements:string; status:string; jobVersion:number|null; delivery:number; busy?:boolean; hold:boolean};
  changes?:Change[];
};
export type ReceptionView = {human:boolean; reason?:string; revision:string; pending:boolean; canManage:boolean; summary:ReturnType<typeof requirementSummary>};
export function requirementSummary(order:{note:string|null;material:string;materialTemplate:MaterialTemplate|null;hollow:boolean;
  requirementsRevision:string;serviceState:ReceptionState|null;finishConfirmed:boolean}) {
  const image=isImageOnly(order.materialTemplate);
  return {version:order.requirementsRevision, original:order.note || '', template:image ? '无需模板' : order.material,
    delivery:image ? '高清成稿' : '高清成稿和分层 PSD', finish:order.hollow?'镂空':'实底', confirmed:order.finishConfirmed,
    changes:order.serviceState?.changes ?? [], pending:!!order.serviceState?.pending?.hold};
}

type Topic=NonNullable<ReturnType<typeof serviceTopics>>[number];
type Message={text:string;attachments:readonly unknown[]};
export type Intent={kind:'questions';topics:Topic[]}|{kind:'change';changes:Change[]}|{kind:'ignore'|'human'|'unknown'};

// Forward only a complete match, never free-form model output or a fragment of a compound instruction.
function edit(message:Message):Change|undefined {
  const text=message.text.replace(/\s/g,'').replace(/^(?:麻烦|请)?(?:帮我)?/,'').replace(/[。！!]+$/,'');
  if (/^(?:只|仅)?(?:重新|修改|调整|重做|改一下|改)?(?:PSD)?分层(?:，?(?:画面|平面稿)不(?:改|变|动))?$/i.test(text) && /改|调整|重|只|仅/.test(text))
    return {scope:'layers',field:'layers',note:'仅修改 PSD 分层，保持已确认平面稿不变。'};
  if (/^(?:把)?(?:底色和元素|背景和图案)(?:分开|拆成两层)$/.test(text))
    return {scope:'layers',field:'layers',note:'底色与元素分为两层，保持平面稿不变。'};
  const color=/^把?((?:左上角|右上角|左下角|右下角|中间)?(?:文字|标题|图案|边框|背景|底色))(?:颜色)?改[成为]([深浅]?[红橙黄绿青蓝紫粉黑白灰棕米]色|#[a-f\d]{6})(?:，其他不变)?$/i.exec(text);
  if (color) return {scope:'artwork',field:color[1].replace('背景','底色'),note:`${color[1]}改为${color[2]}，其他不变。`};
  const local=/^(?:去掉|删除|移除)(左上角|右上角|左下角|右下角)的?(文字|小字|水印以外的文字|星星|爱心|边框)$/.exec(text);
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
    if (isServiceFollowUp({text,attachmentCount:0},true) || /^(?:嗯嗯?|好哒|谢谢啦|OK)[!！。]*$/i.test(text.trim())) continue;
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
