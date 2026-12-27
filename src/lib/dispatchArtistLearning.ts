import { artistCheckIds, type ArtistCheckId } from './dispatchArtistChecks';

type Feedback = {
  kind: string;
  version: number;
  note: string;
  artistCheck?: string | null;
  checkArtistId?: string | null;
};
type Draft = {
  version: number;
  source: string;
  submittedById: string | null;
  checks?: Record<string, unknown> | null;
};

// Match the whole finding, not a keyword inside a preference, quotation or question.
const findings: Record<ArtistCheckId, RegExp> = {
  lettering: /^(?:(?:有)?错别?字|(?:文字|字母|英文(?:单词|字母)?|中文|汉字|数字|文案)(?:(?:出现|有)?(?:错别?字|漏字|缺字|多字)|(?:拼写|方向|内容)错误|(?:写|拼)错|方向反|缺失))了?$/,
  orientation: /^(?:主体|人物|图案|画面|构图)?(?:(?:朝向|方向)(?:错误|画反|反)|(?:左右|上下)(?:颠倒|画反|反了))了?$/,
  edges: /^(?:(?:图案|画面)?(?:边缘|边沿|拼接处|接缝处)(?:(?:出现|有)?(?:明显的?)?(?:白边|毛刺|锯齿|断层|断线|缝隙)|错位)|(?:镜头|摄像头)?孔位(?:错位|偏移))了?$/,
  whiteInk: /^(?:白墨(?:通道|版|蒙版|层)?(?:黑白反|反了|缺失|错位|漏印)|镂空(?:区|区域|处)(?:有白墨残留|残留白墨)|实印区(?:被)?误镂空)了?$/,
};

// The caller supplies the rejected draft and the actual selected draft from the same job and brief.
export function inferArtistCheck(feedback: Feedback, returned: Draft | null | undefined, adopted: Draft | null | undefined): ArtistCheckId | undefined {
  if (feedback.kind !== 'revise' || feedback.artistCheck != null || !feedback.checkArtistId?.trim() ||
      returned?.source !== 'worker' || adopted?.source !== 'worker' ||
      feedback.checkArtistId !== returned.submittedById || feedback.checkArtistId !== adopted.submittedById ||
      !Number.isSafeInteger(returned.version) || returned.version < 0 || feedback.version !== returned.version ||
      !Number.isSafeInteger(adopted.version) || adopted.version <= returned.version ||
      returned.checks?.supersededBeforeReview || adopted.checks?.supersededBeforeReview || adopted.checks?.flatStage === 'preview') return;

  if (!feedback.note || feedback.note.length > 120) return;
  const finding = feedback.note.trim().replace(/[ \t\u3000]/g,'')
    .replace(/^(?:退回原因[：:]|审核发现)/,'')
    .replace(/^(?:左上角|右上角|左下角|右下角|顶部|底部|左侧|右侧|中间)的?/,'')
    .replace(/[。.!！]+$/,'')
    .replace(/[，,。]请(?:(?:按|对照)原(?:图|照))?(?:逐字)?(?:修正|修改|修复|改正|补齐|清理|核对)$/,'');
  const matches = artistCheckIds.filter(id=>findings[id].test(finding));
  return matches.length === 1 ? matches[0] : undefined;
}
