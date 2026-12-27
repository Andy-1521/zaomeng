import { DispatchAutomationError } from './dispatchAutomationError';

export const solidRevisionText = '整单改为实底，平面稿、效果图和 PSD 都不要镂空。';
export const hollowRevisionText = '整单恢复镂空，平面稿、效果图和 PSD 都要镂空。';
export const completionRevisionText = '按原图笔触补齐镜头、手指和支架遮挡处，延续印花到画布四边，保留已确认细节。看不清的原文请标出。';

type Checks = Record<string, unknown> | null | undefined;

// A single unambiguous request can seed an editable brief. Do not forward
// conversation text, reconcile conflicting messages or infer a local mask.
export function suggestedRepair(messages:readonly {text:string;attachments:readonly unknown[]}[]) {
  if (messages.length!==1 || messages[0].attachments.length) return '';
  const text=messages[0].text.trim();
  if (/[\r\n]|保留|原图|底色|效果图/.test(text.replace(/[ \t\u3000]/g,''))) return '';
  // Never replace additional artwork directions with a finish-only suggestion.
  const finish=wholePrintRequest(text,false);
  if (typeof finish==='boolean')
    return finish ? '整单改为镂空，其他不变。' : '整单改为实底，不要镂空，其他不变。';
  const request=text.replace(/\s/g,'').replace(/^(?:麻烦|请)?(?:帮我)?/,'').replace(/[。！!]+$/,'');
  if (/^(?:补全|补齐|还原)(?:镜头|摄像头)(?:挡住|遮挡)(?:的)?(?:图案|部分|花纹)$/.test(request))
    return '对照原照补齐镜头遮挡处的印花，保留其他已确认细节。';
  if (/^(?:去掉|去除|清理)(?:图案)?边缘的?白边$/.test(request))
    return '清理图案边缘的白边，保留原有白色图案和细线，其他区域不变。';
  return '';
}

// Automatic work is narrower than the editable suggestion: a local background
// change is not authority to change the entire print.
export function automaticRepairBrief(message:{text:string;attachments:readonly unknown[]}) {
  const note=suggestedRepair([message]);
  if (!note) return '';
  if (requestedHollow(note)===undefined) return note;
  return /^(?:请|就)?(?:整单|这单|整张图?|全图)/.test(message.text.replace(/\s/g,'')) &&
    !/背景|底色/.test(message.text.replace(/\s/g,'')) ? note : '';
}

export function revisionHollow(checks?: Checks) {
  return typeof checks?.revisionHollow === 'boolean' ? checks.revisionHollow : undefined;
}

// Only the latest explicit instruction can change the print, never an old message,
// an attachment, an artist reminder or a worker's report about what it made.
export function requestedHollow(note: string) {
  const lines = note.split(/\r?\n/).map(line => line.trim());
  const solid = lines.includes(solidRevisionText);
  const hollow = lines.includes(hollowRevisionText);
  if (solid || hollow) {
    const conflicts = lines.some(line => {
      if (line === solidRevisionText || line === hollowRevisionText) return false;
      const requested = wholePrintRequest(line);
      return requested !== undefined && requested !== hollow;
    });
    if ((solid && hollow) || conflicts) return 'conflict';
    return hollow;
  }
  // The composer appends the shortcut on its own line. Keep the full note for the artist.
  return wholePrintRequest(lines.filter(line => line !== completionRevisionText).join('\n'));
}

const fullBacking = /^请?把?(?:原图|原来)?的?(?:[深浅]?[红橙黄绿青蓝紫粉黑白灰棕米]色?)?(?:底色?|背景)铺满(?:整张图?|全图|整个画布)$/;
const noTransparency = /^(?:别|不要|不)再?留透明的?(?:区域|地方|部分)$/;

// A preview-only change or a local edit must not turn the entire print opaque.
function wholePrintRequest(note: string, allowDetails=true): boolean | 'conflict' | undefined {
  const clauses = note.split(/[，,。.!！；;\n]/).map(part => part.replace(/\s/g, '')
    .replace(/^(请|就)?(?:这单|整张图)/, '$1整单')).filter(Boolean);
  const entireOrder = clauses.some(part => /^(?:请|就)?(?:整单|整张|全图)/.test(part));
  const backing = allowDetails && fullBacking.test(clauses[0] ?? '');
  const leadingFinish = backing || (allowDetails && /^(?:请|就)?(?:整单|整张|全图|不要镂空$)/.test(clauses[0] ?? ''));
  let requested: boolean | undefined;
  let includesBase = false;
  for (const clause of clauses) {
    let value: boolean;
    if (allowDetails && (fullBacking.test(clause) || (backing && noTransparency.test(clause)) ||
        (/^请?(?:整单|整张|全图)/.test(clause) && noTransparency.test(clause.replace(/^请?(?:整单|整张|全图)/,''))))) value = false;
    else if (/^(?:请|就)?(?:整单|整张|全图|背景|底色)?(?:都)?(?:(?:不|不要|不用|不需要|别|取消)镂空|(?:改[为成]|做成?|要)?实底)(?:的了?|了|来)?$/.test(clause) ||
        /^(?:请|就)?(?:要)?加上原图(?:上)?的底色$/.test(clause)) value = false;
    else if (/^(?:请|就)?(?:整单|整张|全图|背景)?(?:恢复|改成|改为|重新做成|要|需要|做成?)?镂空(?:的)?$/.test(clause)) value = true;
    else if (/^(?:就)?(?:加一(?:层|次)|补上|加上)底色(?:层|图)?$/.test(clause) || /^效果图也不(?:需要|要|用)镂空$/.test(clause)) {
      includesBase = true;
      continue;
    } else if (/^(?:其他|其它|其余)(?:不动|不变)$/.test(clause) || /^(?:谢谢[你您]?|多谢|辛苦了|感谢)$/.test(clause)) continue;
    else if (entireOrder && /^保留(?:原字|原文字|文字|签名|原图文字)$/.test(clause)) continue;
    else if (leadingFinish && requested !== undefined && !/[？?吗么]|如果|是否|镂空|实底|透明|底色|工艺|效果图|印刷/.test(clause) &&
        /^(?:(?:请)?(?:保留|去掉|补齐|补全|删掉|移除).+|.+(?:保留|不变|不动))$/.test(clause)) continue;
    else return undefined;
    if (requested !== undefined && requested !== value) return 'conflict';
    requested = value;
  }
  return requested && includesBase ? undefined : requested;
}

export function revisionFinish(checks: Checks, note?: string): {revisionHollow?: boolean} {
  const hollow = (note ? requestedHollow(note) : undefined) ?? revisionHollow(checks);
  if (hollow === 'conflict') throw new DispatchAutomationError(400, '本轮工艺冲突，请只选实底或镂空');
  return hollow === undefined ? {} : {revisionHollow:hollow};
}
