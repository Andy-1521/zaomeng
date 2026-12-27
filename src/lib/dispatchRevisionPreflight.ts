import { requestedHollow, revisionHollow } from './dispatchRevisionFinish';
import { ticketMessageSummary, type ReviewBuyerMessage } from './dispatchTicketMessages';

type Draft = {
  version:number; createdAt:string|null; status:string; source:string;
  effectUrl?:string|null; psdUrl?:string|null; comparisonUrl?:string|null;
  flatApprovedAt?:string|null; checks?:Record<string,unknown>|null;
};
type Order = {
  drafts:Draft[]; hollow:boolean; originalHollow?:boolean; imageOnly:boolean; templateKind?:string;
  decisions?:{selected:number;deliveryVersion?:number}[];
};
type Work = {version:number;deliveryVersion?:number};

// Private review objects get fresh signatures and different download names per version.
// Other URLs can identify different files by query (notably approved-effect?version=...).
function sameFile(a?:string|null, b?:string|null) {
  if (!a || !b) return false;
  const path = a.split('?',1)[0];
  return a === b || (/\/dispatch-review\/[^/]+\/(?:effect|psd)-[^/]+$/.test(path) && path === b.split('?',1)[0]);
}

function samePicture(a:Draft,b:Draft) {
  const digest=a.checks?.flatSha256;
  return sameFile(a.effectUrl,b.effectUrl) ||
    (typeof digest==='string' && /^[a-f0-9]{64}$/.test(digest) && digest===b.checks?.flatSha256);
}

const finish = (hollow:boolean) => hollow ? '镂空' : '实底';

export function proposedHollow(checks:Draft['checks']) {
  if (checks?.flatStage !== 'preview' && !(checks?.singleReview === true && !checks.flatStage)) return undefined;
  return typeof checks.proposedHollow === 'boolean' ? checks.proposedHollow : undefined;
}

export function layersOnlyRevision(checks:Draft['checks']) {
  return checks?.singleReview === true && checks.layersOnlyRevision === true && !checks.flatStage;
}

export function draftHollow(order:Pick<Order,'originalHollow'|'hollow'>, draft:Draft) {
  return proposedHollow(draft.checks) ?? revisionHollow(draft.checks) ??
    (typeof draft.checks?.hollow === 'boolean' ? draft.checks.hollow : order.originalHollow ?? order.hollow);
}

// This is a review aid, never a verdict on pixels, layers or delivery eligibility.
export function revisionPreflight(order:Order, work:Work, shown:Draft, messages:ReviewBuyerMessage[] = []) {
  const warnings:string[]=[];
  const checks=shown.checks ?? {};
  const earlier=order.drafts.filter(d=>d.version<shown.version && d.checks?.supersededBeforeReview!==true);
  const current=earlier.filter(d=>d.version>=work.version).sort((a,b)=>a.version-b.version);
  // A PSD submission or a PSD-only replacement doesn't make the artwork newer.
  const picture=current.find(d=>d.createdAt && samePicture(shown,d)) ?? shown;
  const delivery=work.deliveryVersion == null ? undefined : order.decisions?.find(d=>d.deliveryVersion===work.deliveryVersion);
  const base=earlier.find(d=>d.version===delivery?.selected && d.version<work.version);
  const returned=current.filter(d=>d.status==='returned');
  const references=base ? [base,...returned] : returned;
  const reusedPicture=references.findLast(d=>samePicture(shown,d));
  const reusedPsd=!order.imageOnly && references.findLast(d=>sameFile(shown.psdUrl,d.psdUrl));
  const layersOnly=shown.source==='worker' && !order.imageOnly && shown.psdUrl && layersOnlyRevision(checks);
  const label=(d:Draft)=>`${d===base ? '已交付稿' : '退回稿'} V${d.version}`;
  if (reusedPicture && (!layersOnly || reusedPicture===reusedPsd)) warnings.push(`效果图${reusedPicture===reusedPsd ? '和 PSD ' : ''}与${label(reusedPicture)} 相同`);
  if (reusedPsd && reusedPicture!==reusedPsd) warnings.push(`PSD 沿用${label(reusedPsd)}，请核对是否与效果图一致`);
  else if (!reusedPsd && !order.imageOnly && shown.source==='replacement') {
    const previous=current.findLast(d=>sameFile(shown.psdUrl,d.psdUrl));
    if (previous && !samePicture(shown,previous)) warnings.push(`效果图已替换，PSD 仍是 V${previous.version} 的文件`);
  }

  const {notes}=ticketMessageSummary(messages);
  const request=notes.map(m=>requestedHollow(m.text)).findLast(value=>value!==undefined);
  const expected=request ?? order.hollow;
  const declared=draftHollow(order,shown);
  if (expected==='conflict') warnings.push('买家的实底和镂空要求有冲突，请先确认工艺');
  else if (expected!==declared) warnings.push(`${request===undefined ? '本轮' : '买家'}要求${finish(expected)}，稿件标注${finish(declared)}`);
  else if (proposedHollow(checks)===undefined && typeof checks.hollow==='boolean' && checks.hollow!==declared)
    warnings.push(`本轮标注${finish(declared)}，画师自检记录为${finish(checks.hollow)}`);

  if (!order.imageOnly && checks.flatStage==='approved') {
    const flat=current.find(d=>d.version===checks.flatVersion);
    if (!flat?.flatApprovedAt || !samePicture(flat,shown)) warnings.push('无法对应已确认的平面稿，请核对 PSD 和效果图');
  }
  if (shown.source==='worker') {
    if (!shown.comparisonUrl) warnings.push('缺少内部对比图');
    if (layersOnly) warnings.push('画师标注画面不变，请核对 PSD 分层');
    else if (shown.comparisonUrl && checks.revisionException) warnings.push('返修未能原位对照，请核对改动范围');
    if (!order.imageOnly && shown.psdUrl) {
      if (checks.photoshopReopened!==true) warnings.push('缺少 Photoshop 重开记录');
      if (order.templateKind && checks.templateApplied===false) warnings.push('制版记录显示未套用订单模板');
    }
  }
  return {picture,warnings};
}
