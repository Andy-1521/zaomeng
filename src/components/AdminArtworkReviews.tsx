'use client';

import { useUser } from '@/contexts/UserContext';
import FileAction from "@/components/ui/FileAction";
import type { ReviewOwnership } from "@/lib/dispatchReviewer";
import DispatchAccount from './DispatchAccount';
import DispatchArtistPicker from './DispatchArtistPicker';
import AdminArtistUsage from './AdminArtistUsage';
import FormDialog, { FormDialogHeader } from './FormDialog';
import modal from './FormDialog.module.css';
import type { AccountProfile } from "@/lib/accountIdentity";
import Button from "@/components/ui/Button";
import WorkspaceSelect from "./WorkspaceSelect";
import ArtworkComparison from './ArtworkComparison';
import { reviewImageIdentity } from '@/lib/reviewImageIdentity';
import OrderNumber, { copyOrderNumber } from './OrderNumber';
import { DeliveryTimeBadge } from './DispatchPublishControls';
import { formatLabel } from '@/lib/dispatchTemplates';
import DispatchDraftFiles, { type DraftErrors } from "./DispatchDraftFiles";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type FormEvent } from 'react';
import { Check, ChevronDown, FileCheck2, MessageSquareText, Replace, Undo2 } from 'lucide-react';
import { useDispatchChatUnread, useNotificationInbox } from '@/lib/useDispatchChatUnread';
import DispatchAfterSaleDialog, { type ContactPoint } from './DispatchAfterSaleDialog';
import FeedbackImagePreview from './FeedbackImagePreview';
import DispatchReviewPsdPreview from './DispatchReviewPsdPreview';
import { ArtworkRevisionComposer, type ArtworkRevisionEntry } from './ArtworkRevisionTicket';
import { DispatchThumbnails } from './DispatchImageField';
import { dispatchDraftLabel } from '@/lib/dispatchDraftLabel';
import { compareReviewEvents, reviewRounds } from '@/lib/dispatchReviewRounds';
import { buyerTicketMessages, isTicketChat, notesAfterSubmission, ticketMessageSummary, type ReviewBuyerMessage } from '@/lib/dispatchTicketMessages';
import { draftHollow, layersOnlyRevision, proposedHollow, revisionPreflight } from '@/lib/dispatchRevisionPreflight';
import { workerStageLabel, type WorkerStage } from "@/lib/dispatchWorkerStage";
import styles from './AdminArtworkReviews.module.css';
import market from '@/app/market/Market.module.css';

import { dispatchFailure, isWorkerInterruption } from '@/lib/dispatchFailure';

const endpoint = '/api/admin/dispatch-reviews';
const statusLabel = {closed:'工单已解决',intervention:'制作中断 · 待管理员处理',queued:'等待画师接手',processing:'正在制作',review:'已返稿 · 待审核',delivered:'已交付'};
type ImageDownload = { url: string; name: string };
type Preview = ImageDownload & { inspectTransparency?: boolean };
type Issue = { nextStep:string; images:ImageDownload[] };
type ReviewFiles = {
  effectPreviewUrl?: string | null; effectUrl?: string | null; effectDownload?: ImageDownload | null; psdUrl?: string | null;
  comparisonUrl?: string | null; checks?: Record<string, unknown> | null;
  reviewPoints?: {text:string; url?:string|null}[];
};
type Draft = ReviewFiles & {
  obsolete?: boolean;
  flatApprovedAt?:string|null;
  version: number; round: number | null; fileVersion: number | null; label: string;
  source: 'worker' | 'artist' | 'replacement' | 'legacy'; createdAt: string | null;
  submittedBy?: AccountProfile;
  status: 'review' | 'returned' | 'approved' | 'superseded'; decidedAt: string | null; approvedBy?: string | null;
};
const draftStatuses = { review: '待审', returned: '已退回', approved: '已交付', superseded: '已替换' };

function draftState(draft: Draft) {
  if (draft.checks?.supersededBeforeReview === true) return '旧要求 · 仅对照';
  if (draft.flatApprovedAt) return '画面已确认';
  if (draft.status === 'approved' || draft.status === 'returned') return draftStatuses[draft.status];
  return draft.obsolete ? '旧要求 · 仅对照' : draftStatuses[draft.status];
}

type ArtworkReview = ReviewFiles & {
  intervention?: boolean;
  templateKind?: 'custom' | 'preset';
  imageOnly: boolean;
  singleReview?: boolean;
  canReviseLayers?:boolean;
  revisionMode?:'artwork'|'layers';
  failureStage?:string|null;
  reviewOwnership:ReviewOwnership;
  orderStatus: string; customMaterial: string | null; deliveryHours: number; hollow: boolean; originalHollow: boolean;
  sourceDownloads?: (ImageDownload | null)[];
  jobId: string; orderId: string; orderNumber: string; title: string; version: number;
  sourceImageUrl: string; sourceImageUrls?: string[]; sourcePreviewUrls?: (string | null)[]; material: string;
  round: number | null; currentDraftVersion: number | null; drafts: Draft[];
  notes?: string | null; deadline?: string | null; revisionNote?: string | null;
  activeTicketNo?: number | null; resolvedTicketNo?: number | null; latestBuyerMessageId?: string | null;
  priorDeliveries?: {version:number; at:string|null; url:string|null}[];
  starts?: {version:number; at:string|null; plate:boolean; by?:AccountProfile}[];
  decisions?: {version:number; selected:number; deliveryVersion?:number; at:string; by:string|null; reviewerAccount?:AccountProfile}[];
  artist?: AccountProfile;
  replyUntil?:string|null;
  worker?: {stage:WorkerStage|null; progressAt:string|null; contactAt:string; stale:boolean; quiet:boolean}|null;
  mode?: 'automation' | 'manual'; updatedAt?: string;
  issue?: Issue | null;
  failureHistory?: {issue?:Issue|null; version:number; round:number|null; reason:string; failedAt:string|null; action:'retry'|'revise'|'replace'|'reassign'|'close'; handledAt:string|null}[];
  workHistory?: ArtworkRevisionEntry[]; reviewHistory?: ArtworkRevisionEntry[]; reason?: string | null; status: keyof typeof statusLabel;
};
type Action = 'plate' | 'supplement' | 'approve' | 'retry' | 'revise' | 'replace';

type RenewImage = (url:string) => Promise<string | undefined>;

function renewedImage(item:ArtworkReview, url:string) {
  const identity = reviewImageIdentity(url);
  const candidates = [item.sourceImageUrl, ...(item.sourceImageUrls ?? []),
    ...(item.priorDeliveries ?? []).map(d=>d.url),
    ...[item,...item.drafts].flatMap(d=>[d.effectUrl,d.comparisonUrl,...(d.reviewPoints ?? []).map(p=>p.url)]),
    ...[item,...(item.failureHistory ?? [])].flatMap(entry=>entry.issue?.images.map(image=>image.url) ?? []),
    ...[...(item.workHistory ?? []),...(item.reviewHistory ?? [])].flatMap(entry=>entry.attachments.map(image=>image.url))];
  return candidates.find(candidate=>candidate && reviewImageIdentity(candidate)===identity) ?? undefined;
}

function isActionable(item: ArtworkReview) {
  return item.status === 'review' || item.status === 'intervention';
}

function awaitingReissue(item: ArtworkReview) {
  const last = item.workHistory?.at(-1);
  return item.status === 'closed' && !!last?.withdrawn && (!item.resolvedTicketNo || last.ticketNo !== item.resolvedTicketNo);
}

function deadlineTime(item: ArtworkReview) {
  return Date.parse(item.deadline ?? '') || Infinity;
}

function displayDeadline(item: ArtworkReview) {
  const time = deadlineTime(item);
  if (!Number.isFinite(time)) return '未设置时限';
  return new Intl.DateTimeFormat('zh-CN', {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false}).format(time);
}

function urgency(item: ArtworkReview) {
  const remaining = deadlineTime(item) - Date.now();
  if (!isActionable(item) || remaining > 2 * 3600000) return '';
  return remaining <= 0 ? '已超时' : '即将到期';
}

const checkLabels: Record<string,string> = {
  summary:'摘要', findings:'核验项', comment:'备注', pass:'通过', name:'名称', status:'状态',
  templateName:'订单模板', visualReview:'视觉核对', notes:'核验备注', revisionRegions:'返修对照区域数', revisionException:'未能原位对照',
};
function artistMessage(text: string) {
  return text.replace(/Codex\s*/gi, '制作端');
}

function checkText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (Array.isArray(value)) return value.map(checkText).filter(Boolean).join('、');
  if (typeof value === 'object') return Object.entries(value).map(([key, detail]) => {
    const text = checkText(detail);
    return text && checkLabels[key] ? checkLabels[key] + ' ' + text : '';
  }).filter(Boolean).join('，');
  return artistMessage(String(value).trim());
}

function reviewLines(text:string) {
  return text.replace(/([。！？])[；;]+/g,'$1').split(/(?<=[。；;！？])(?=[^。；;！？])|\n+/).map(line=>line.trim()).filter(Boolean);
}

function ReviewNotes({text}: {text:string}) {
  const lines = reviewLines(text);
  return <div className={styles.reviewNotes}>{lines.map((line,index)=><p key={index}>{line}</p>)}</div>;
}

// Old drafts retain the production-side instruction. It is not a question for the buyer.
function missingLocalProof(text:string) {
  const note = text.trim().replace(/^(?:待核(?:对|实|验)?|待确认|需复核)\s*[:：]\s*/, '').replace(/[\s。！？…，；：.!?,;:]+$/, '');
  return note === '首稿局部核对记录缺失或与成稿不符，请运行 flat_check.py 补齐同部位对照' ||
    note === '首稿缺少有效的局部对照，请对照原照核对成稿细节';
}
function internalContactNote(text:string) {
  return /\bflat_check\.py\b/i.test(text) || missingLocalProof(text);
}
function lacksProof(files:ReviewFiles) {
  // All eight point slots can be occupied by real questions. The summary still carries the warning.
  const summary = files.checks?.visualReview;
  return files.reviewPoints?.some(point=>missingLocalProof(point.text)) ||
    (typeof summary === 'string' && missingLocalProof(summary.split('。',1)[0]));
}
const proofAdvice = '局部对照未通过核验，请对照原照检查成稿细节。';
const artistExplanation = '画师说明（非核验结论）';

function FileChecks({files, version, imageOnly}: {files: ReviewFiles; version?: number | null; imageOnly:boolean}) {
  const [open,setOpen] = useState(false);
  const id = useId();
  const hasPsd = !imageOnly && !!files.psdUrl;
  const value = files.checks ?? {};
  const replacedPsd = hasPsd && value.psdReplaced === true;
  const records: [string, string][] = [];
  if (replacedPsd) records.push(['手改 PSD', '已替换，图层和制版效果待复核']);
  if (typeof value.width === 'number' && typeof value.height === 'number') records.push([replacedPsd ? '画面尺寸' : '画布', value.width + ' × ' + value.height + ' px']);
  if (!replacedPsd && typeof value.ppi === 'number') records.push(['分辨率', value.ppi + ' ppi']);
  if (!replacedPsd && typeof value.colorMode === 'string') records.push(['色彩模式', value.colorMode]);
  if (!replacedPsd && typeof value.bitDepth === 'number') records.push(['位深', value.bitDepth + ' 位']);
  const showPlate = hasPsd && !replacedPsd;
  if (showPlate && typeof value.photoshopReopened === 'boolean') records.push(['Photoshop 复检', value.photoshopReopened ? '已重新打开' : '待核对']);
  if (showPlate && value.whiteInkVerified === true) records.push(['白墨通道', '重开后与制版图一致']);
  const proposal = proposedHollow(value);
  if (proposal !== undefined) records.push(['画师拟用工艺', proposal ? '镂空' : '实底']);
  else if (typeof value.hollow === 'boolean') records.push(['工艺', value.hollow ? '镂空' : '实底']);
  if (showPlate && value.resumedRender === true) records.push(['返修续作', '沿用上次分层文件，从 Photoshop 制版恢复']);
  if (value.resumedRevision === true) records.push(['画面续作', '已恢复上次返修对照记录']);
  if (showPlate && typeof value.templateApplied === 'boolean') records.push(['套版', value.templateApplied ? (value.templateSha256 ? '基于订单模板制版' : '已匹配模板规格') : '未套版']);
  const layers = showPlate && Array.isArray(value.layers) ? value.layers.filter((item): item is string => typeof item === 'string' && !!item.trim()) : [];
  const layerCount = layers.length || (typeof value.layerCount === 'number' ? value.layerCount : 0);
  if (showPlate && layerCount) records.push(['图层', layers.length ? `${layerCount} 个图层或组` : `${layerCount} 层`]);
  const visualLabel = replacedPsd ? '画面自检' : '画师自检';
  const missingProof = lacksProof(files);
  if (missingProof) records.push(['画面核验',proofAdvice]);
  else if (value.requiresVisualAttention || value.visualPassed === false) records.push([visualLabel,'有待核对项']);
  else if (value.visualPassed === true) records.push([visualLabel,'已通过']);
  // Only show evidence recorded for this draft, never storage keys or workflow metadata.
  const flatReview = showPlate && value.singleReview === true && typeof value.flatVisualReview === 'string'
    ? artistMessage(value.flatVisualReview.trim()) : '';
  let fullReview = '';
  for (const [key,label] of Object.entries(checkLabels)) {
    if (key === 'templateName' && !showPlate) continue;
    const text = checkText(value[key]);
    if (key === 'visualReview' && (missingProof || text.length > 100)) fullReview = text;
    else if (text) records.push([key === 'revisionException' && showPlate && layersOnlyRevision(value) ? '分层返修' : label,text]);
  }
  const buyerReview = Array.isArray(value.buyerReview) ? value.buyerReview.filter((line):line is string=>typeof line === 'string' && !!line.trim()).map(artistMessage) : [];
  // Quote the artist without converting routine reconstruction into a blocked review.
  const estimate = reviewLines([flatReview,fullReview,...buyerReview].join('\n'))
    .map(line=>line.replace(/(?:，(?:范围)?见\s*[\w.-]+\.(?:png|jpe?g)|（[\w.-]+\.(?:png|jpe?g)）)(?=。|$)/gi,''))
    .find(line=>/推补|估绘|估描|推测补绘|按同款补形/.test(line) && !/\.(?:png|jpe?g)\b|复审通过|自检通过/i.test(line));
  if (estimate) records.push(['推补说明',estimate]);
  if (!records.length && !flatReview && !fullReview && !buyerReview.length) return null;
  const close = () => setOpen(false);
  return <>
    <Button type="button" aria-haspopup="dialog" className={styles.checkButton} onClick={()=>setOpen(true)}>
      <FileCheck2 size={15} aria-hidden/>文件核验详情
    </Button>
    {open && <FormDialog className={`${modal.panel} ${modal.workspace} ${styles.report}`} titleId={id} close={close}>
      <FormDialogHeader titleId={id} title={'文件核验详情' + (version ? ` · V${version}` : '')} close={close} closeLabel="关闭文件核验"/>
      <div className={modal.body}>
        <dl className={styles.checks}>{records.map(([label,text]) => <div key={label}><dt>{label}</dt><dd>{text}</dd></div>)}</dl>
        {!!buyerReview.length && <details className={styles.layerNames}>
          <summary>买家要求核对 · {buyerReview.length} 项</summary>
          <ol className="list-decimal space-y-2 pl-5">{buyerReview.map((text,index)=><li key={index}>{text}</li>)}</ol>
        </details>}
        {flatReview && <details className={styles.layerNames}><summary>画面自检原文</summary><ReviewNotes text={flatReview}/></details>}
        {fullReview && <details className={styles.layerNames} open={!missingProof && (value.requiresVisualAttention === true || value.visualPassed === false)}>
          <summary>{missingProof ? artistExplanation : flatReview ? 'PSD 自检原文' : '自检原文'}</summary><ReviewNotes text={fullReview}/>
        </details>}
        {!!layers.length && <details className={styles.layerNames}><summary>图层与分组名称</summary><p>{layers.join(' / ')}</p></details>}
      </div>
    </FormDialog>}
  </>;
}

type TimelineEvent = {
  kind: 'draft' | 'return' | 'request' | 'approval' | 'failure' | 'handling' | 'reassign' | 'start';
  publishedUrl?: string | null;
  historicalVersion?: number;
  version: number; time: string | null; title: string; detail?: string; issue?:Issue|null; account?: AccountProfile; draft?: Draft; ticket?: ArtworkRevisionEntry;
};
const publishedTitle = (version:number) => version === 0 ? '首次交付' : `第 ${version} 次返稿`;
const reviewDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

function IssueEvidence({issue, onPreview}: {issue:Issue; onPreview:(url:string,name:string)=>void}) {
  return <>
    {!!issue.images.length && <div className={styles.issueImages}>{issue.images.map(image =>
      <Button type="button" key={image.url.split('?')[0]} onClick={()=>onPreview(image.url,image.name)} aria-label={'放大查看' + image.name}>
        <img src={image.url} alt="" /><span>{image.name}</span>
      </Button>)}</div>}
    <details className={styles.checkDetails}><summary>画师原反馈</summary><p>{issue.nextStep}</p></details>
  </>;
}

function ArtistStatus({item, disconnected, showAccount=true, onPreview}: {item:ArtworkReview; disconnected:boolean; showAccount?:boolean; onPreview:(url:string,name:string)=>void}) {
  const worker = item.mode !== 'manual' && item.status === 'processing' ? item.worker : null;
  const retrying = worker?.stage === 'reconnecting' || worker?.stage === 'capacity_wait';
  let label = statusLabel[item.status];
  let tone = {closed:'done',intervention:'error', review:'review', processing:'active', queued:'neutral', delivered:'done'}[item.status];
  if (item.status==='closed') {
    if (item.orderStatus==='cancelled') { label='订单已取消'; tone='neutral'; }
    else if (item.orderStatus==='pending_assignment') { label='画师已退单，待重新指派'; tone='waiting'; }
    else if (awaitingReissue(item)) { label='自动派修已撤回'; tone='neutral'; }
  }
  const manualRevision = item.mode === 'manual' && !!item.workHistory?.at(-1)?.ticketNo;
  if (item.mode === 'manual' && item.status === 'queued' && !manualRevision) label = '等待上传手改稿';
  const problem = item.status === 'intervention' && (!item.issue || isWorkerInterruption(item.reason)) ? dispatchFailure(item.reason,item.failureStage) : null;
  if (problem) label = problem.label;
  else if (item.status === 'intervention' && item.issue) { label = '待回复画师'; tone = 'active'; }
  if (!item.imageOnly && item.status === 'review' && item.checks?.flatStage === 'preview') label = '画面待确认';
  if (!item.imageOnly && item.checks?.flatStage === 'approved') {
    if (item.status === 'queued') label = '等待 PSD 分层';
    if (item.status === 'processing') label = '正在制作 PSD';
    if (item.status === 'review') label = '待审 PSD';
  }
  if (manualRevision && item.status === 'queued') label = '待画师接手';
  if (manualRevision && item.status === 'processing') label = '画师已接手 · 修稿中';
  if (worker) {
    label = worker.stale ? '画师联系中断 · 等待重新连接' : worker.stage ? workerStageLabel[worker.stage] : '已接单，等待画师上报制作阶段';
    tone = worker.stale ? 'error' : retrying ? 'waiting' : 'active';
  }
  if (item.replyUntil) { label='等买家回复'; tone='waiting'; }
  if (disconnected) { label='网站连接中断，画师状态待更新'; tone='waiting'; }
  const contact = worker?.contactAt;
  return <div className={styles.artistStatus} aria-label="画师状态">
    <div><div className={styles.statusLine}>{showAccount && item.artist?.name && <DispatchAccount profile={item.artist}/>}<span data-tone={tone} aria-live="polite">{label}</span></div>
      {contact && <small>最近联系 {reviewDate.format(new Date(contact))}
        {worker?.progressAt && <>　{retrying ? '最近重试' : '最近制作进展'} {reviewDate.format(new Date(worker.progressAt))}</>}</small>}
      {worker?.stale && worker.stage && <small>上次上报 · {workerStageLabel[worker.stage]}</small>}
      {!disconnected && worker?.quiet && !worker.stale && !retrying && <small>画师仍在线，已有两分钟以上未上报新进展。</small>}
      {problem && <p className={styles.problem}>{problem.advice}</p>}
      {!problem && item.status === 'intervention' && item.issue && item.reason && <p className={styles.issueReason}>{artistMessage(item.reason)}</p>}
      {!problem && item.status === 'intervention' && item.issue && <IssueEvidence issue={item.issue} onPreview={onPreview}/>}
    </div>
  </div>;
}

function draftFeedback(draft:Draft) {
  const check = draft.checks?.visualReview;
  const flagged = draft.checks?.visualPassed === false || draft.checks?.requiresVisualAttention === true;
  const raw = typeof check === 'string' ? check : check && typeof check === 'object' && 'summary' in check && typeof check.summary === 'string' ? check.summary : '';
  const summary = artistMessage(raw);
  const points = draft.reviewPoints?.length ? draft.reviewPoints : (
    summary.split(/[。；;\n]+/).map(s => s.trim()).filter(s =>
      /仍难辨|仍有|无法辨|难以辨|无法确认|看不清|待核|尚未|需.{0,24}(?:确认|复核|补拍|补图)|请(?:审核员|管理员)/.test(s)
    ).map(text => ({text, url:null}))
  );
  return {flagged, summary, points};
}

function DraftChecks({draft, onPreview}: {draft:Draft; onPreview:(url:string,name:string)=>void}) {
  const {flagged, summary, points} = draftFeedback(draft);
  if (!flagged && !summary) return null;
  if (flagged && summary && points.length===1 && missingLocalProof(points[0].text)) {
    return <details className={`${styles.attention} ${styles.proofOnly}`}>
      <summary><span>{proofAdvice}</span></summary>
      <strong>{artistExplanation}</strong><ReviewNotes text={summary}/>
    </details>;
  }
  // Sort a display copy only. Buyer contact images use the original point indexes.
  const priority = (text:string) => Number(/原文|文字|字形|标识|款式|目标款|白墨|半透|分版|冲突/.test(text));
  const pointRows = [...points].sort((a,b)=>priority(b.text)-priority(a.text)).map(point => <li key={points.indexOf(point)}>
    {missingLocalProof(point.text) ? <span>{proofAdvice}</span> :
    point.url ? <Button type="button" onClick={()=>onPreview(point.url!,point.text)} aria-label={'查看局部图 · '+point.text}>
      <img loading="lazy" src={point.url} alt={point.text+'局部截图'} /><span>{point.text}</span>
    </Button> : <span>{point.text}</span>}
  </li>);
  return <div className={flagged ? styles.attention : undefined}>
    {flagged && <><strong>待核对{points.length ? ` · ${points.length} 处` : ''}</strong>
      {points.length ? <ul className={styles.reviewPoints}>{pointRows.slice(0,2)}</ul> : <p>{summary ? '请查看画师自检原文。' : '请对照原照和效果图核对。'}</p>}
      {points.length > 2 && <details className={styles.checkDetails}><summary>另有 {points.length - 2} 处待核对</summary>
        <ul className={styles.reviewPoints}>{pointRows.slice(2)}</ul></details>}
    </>}
    {summary && <details className={styles.checkDetails}><summary>{lacksProof(draft) ? artistExplanation : '自检原文'}</summary><ReviewNotes text={summary}/></details>}
  </div>;
}

function ReviewTimeline({ item, busy, open, onOpen, onPreview, archive, activeVersion }: {
  item: ArtworkReview; archive?: boolean; activeVersion: number | null;
  open:boolean; onOpen:(open:boolean)=>void; busy: boolean; onPreview: (url: string, name: string, inspectTransparency?: boolean) => void;
}) {
  const listRef=useRef<HTMLOListElement>(null);
  const following=useRef(true);
  const revealLatest=useRef(false);
  const drafts = item.drafts ?? [];
  const [filter,setFilter] = useState('all');
  const {phases,phaseAt,phaseId,counts,submissions} = reviewRounds(drafts,item.workHistory,item.decisions);
  const events: TimelineEvent[] = [];
  const publishedByVersion = new Map(item.priorDeliveries?.map(d=>[d.version,d]));
  const reviewedVersions = new Set(item.decisions?.map(d=>d.deliveryVersion));
  const historical = (item.priorDeliveries ?? []).filter(d=>!reviewedVersions.has(d.version));
  for (const start of item.starts ?? []) {
    events.push({kind:'start',version:start.version,time:start.at,title:start.plate ? '接手制版' : '接手修稿',account:start.by});
  }
  for (const published of historical) {
    events.push({kind:'approval',version:0,time:published.at,title:publishedTitle(published.version),
      historicalVersion:published.version,publishedUrl:published.url});
  }
  for (const draft of drafts) {
    const phase = phaseAt(draft.version);
    const label = phase ? draft.source === 'replacement' ? '手改稿' : '修改稿' : draft.label;
    events.push({kind:'draft', version:draft.version, time:draft.createdAt, title:draft.checks?.flatStage === 'preview' ? label+' · 画面预审' : label,
      detail:draft.source === 'replacement' && !phase ? '人工替换文件' : draft.source === 'legacy' ? '历史存档' : undefined, draft});
    if (!item.decisions && draft.status === 'approved' && !draft.flatApprovedAt) events.push({kind:'approval', version:draft.version, time:draft.decidedAt,
      title:`审核通过并交付 · V${draft.version}`, account:draft.approvedBy ? {name:draft.approvedBy} : undefined});
  }
  for (const decision of item.decisions ?? []) {
    const delivery = decision.deliveryVersion == null ? '审核通过并交付' : publishedTitle(decision.deliveryVersion);
    events.push({kind:'approval',version:decision.version,time:decision.at,title:`${delivery} · 已交付 V${decision.selected}`,
      publishedUrl:decision.deliveryVersion == null ? null : publishedByVersion.get(decision.deliveryVersion)?.url,
      account:decision.reviewerAccount ?? (decision.by ? {name:decision.by} : undefined),
      detail:decision.selected !== decision.version ? `审至 V${decision.version}，选用此前稿件` : undefined});
  }
  const failureEvent = (round:number|null, reason?:string|null, issue?:Issue|null, stage?:string|null) => {
    const question = isWorkerInterruption(reason) ? null : issue;
    const problem = dispatchFailure(reason, stage);
    return {
      title: `${dispatchDraftLabel(round)} · ${question ? '画师提问' : problem.label}`,
      detail: question ? (reason ? artistMessage(reason) : undefined) : problem.advice,
      issue:question,
    };
  };
  for (const f of item.failureHistory ?? []) {
    events.push({kind:'failure', version:f.version, time:f.failedAt, ...failureEvent(f.round,f.reason,f.issue)});
    if (f.action === 'retry') events.push({kind:'handling',version:f.version,time:f.handledAt,title:'人工发起重试'});
    if (f.action === 'close') events.push({kind:'handling',version:f.version,time:f.handledAt,title:'客服已回复并解决工单'});
  }
  if (item.status === 'intervention') {
    // The current advice and question already appear in ArtistStatus. Keep past incidents in full.
    const current = failureEvent(item.round,item.reason,item.issue,item.failureStage);
    events.push({kind:'failure',version:item.version,time:item.updatedAt ?? null,...current,detail:undefined});
  }
  for (const ticket of item.reviewHistory ?? []) {
    const target = drafts.find(d => d.version === ticket.draftVersion);
    const title = ticket.kind === 'buyer' ? '买家更新要求' : ticket.kind === 'plate' ? `V${ticket.version} 画面已确认，进入 PSD 分层`
      : ticket.kind === 'supplement' ? '补充要求' : ticket.kind === 'reassign' ? '转交画师'
      : ticket.revisionMode === 'layers' ? `仅修改分层 · V${target?.version ?? ticket.version}`
      : target ? `退回修改 · V${target.version}` : '调整要求并重试';
    events.push({kind:ticket.kind === 'reassign' ? 'reassign' : ticket.kind === 'plate' ? 'handling' : 'return', version:ticket.version, time:ticket.createdAt, title, ticket});
  }
  for (const ticket of item.workHistory ?? []) {
    const action=ticket.kind==='automatic' ? '自动派修' : '发起修稿';
    events.push({kind:'request', version:ticket.version, time:ticket.createdAt, title:ticket.ticketNo ? `售后工单 #${ticket.ticketNo} · ${action}` : '发起售后修稿',
      detail:ticket.deliveryVersion == null ? undefined : ticket.deliveryVersion ? `基于第 ${ticket.deliveryVersion} 次返稿` : '基于首次交付', ticket});
  }
  if (item.revisionNote && !(item.workHistory?.length || item.reviewHistory?.length)) {
    events.push({kind:'request',version:0,time:null,title:'修改要求',detail:item.revisionNote});
  }
  events.sort(compareReviewEvents);
  // Keep incident numbers stable across filters. Artist questions are not failed attempts.
  const interruptions = new Map(events.filter(event=>event.kind==='failure' && !event.issue)
    .map((event,index)=>[event,index+1]));
  const visible = filter === 'all' ? events : events.filter(event => (event.historicalVersion != null ? 'published' : phaseId(event)) === filter);
  const options = [{value:'all',label:'全部审核记录'}];
  if (events.some(event => phaseId(event) === 'unassigned')) options.push({value:'unassigned',label:'交付后改派'});
  options.push(...phases.slice().reverse().map(phase => ({
    value:String(phase.version),label:(phase.ticketNo ? `售后工单 #${phase.ticketNo}` : `售后修稿 · V${phase.version}`) +
      (item.workHistory?.some(w=>w.version===phase.version && w.withdrawn) ? ' · 已撤回' : ` · ${counts.get(phase.version) ?? 0} 次提审`),
  })));
  if (events.some(event => event.historicalVersion == null && phaseId(event) === '0')) options.push({value:'0',label:`首次审稿 · ${counts.get(0) ?? 0} 次提审`});
  if (historical.length) options.push({value:'published',label:`历史交付 · ${historical.length} 次交付`});
  const approvals = events.filter(event => event.kind === 'approval').length;
  useLayoutEffect(()=>{
    const list=listRef.current;
    if (!open || !list) return;
    if (following.current || revealLatest.current) list.scrollTop=list.scrollHeight;
    // A filter change can lengthen the timeline beyond the outer dialog's viewport.
    if (revealLatest.current) list.scrollIntoView({block:'nearest'});
    revealLatest.current=false;
  },[open,filter,visible.length]);
  return <details open={open} className={styles.versions} onToggle={event=>{
    if (event.target !== event.currentTarget) return;
    revealLatest.current = !archive && !open && event.currentTarget.open;
    onOpen(event.currentTarget.open);
    if (!event.currentTarget.open) return setFilter('all');
    following.current=true;
  }}>
    <summary><span>审核记录</span><small>{phases.length>0 && '全单 · '}{interruptions.size > 0 && `${interruptions.size} 次中断 · `}{submissions.size} 次提审 · {approvals} 次交付</small><i aria-hidden="true" /></summary>
    {options.length > 2 && <div className="mb-2"><WorkspaceSelect label="筛选审核记录" options={options} value={filter}
      onChange={value=>{following.current=true;revealLatest.current=!archive;setFilter(value);}}/></div>}
    {!events.length && <p className={styles.muted}>暂无审核记录</p>}
    <ol aria-label="审稿时间线" tabIndex={0} ref={listRef} onScroll={e=>{
      const list=e.currentTarget;
      following.current=list.scrollHeight-list.scrollTop-list.clientHeight<24;
    }}>{visible.map(event => {
      const {draft, ticket, publishedUrl} = event;
      const actor = event.account ?? ticket?.reviewerAccount ?? (ticket?.reviewerName ? {name:ticket.reviewerName} : null);
      const ticketNo = event.kind === 'reassign' ? phases.find(phase=>String(phase.version)===phaseId(event))?.ticketNo : phaseAt(event.version)?.ticketNo;
      const submission = draft && submissions.get(draft.version);
      const current = !!draft && draft.version === item.currentDraftVersion;
      const state = draft && (current && draft.status === 'review' && !draft.obsolete ? '当前待审' : draftState(draft));
      const previewTitle = draft ? `${state} · V${draft.version} · ${ticketNo ? `工单 #${ticketNo}` : draft.label}` : '';
      const earlierArtist = !!draft && item.reviewHistory?.some(change => change.kind === 'reassign' && change.version >= draft.version);
      return <li key={`${event.kind}:${event.version}:${event.historicalVersion ?? ticket?.kind ?? ''}`} data-current={current} data-event={event.kind}>
        <div className={styles.eventHead}>
          {draft && <b>{ticketNo ? `工单 #${ticketNo} · ` : ''}{submission ? `第 ${submission} 次提审` : '未送审'} · V{draft.version}</b>}
          {interruptions.has(event) && <b className={styles.interruption}>第 {interruptions.get(event)} 次中断</b>}
          {actor?.name?.trim() && <DispatchAccount profile={actor}/>}
          {event.time ? <time dateTime={event.time}>{reviewDate.format(new Date(event.time))}</time> : <small>时间未记录</small>}
          {draft && <small>{state}</small>}
        </div>
        {draft ? <>
          <strong><span>{event.title}</span><small> · {draftHollow(item,draft) ? '镂空' : '实底'}</small></strong>
          <div className={styles.draftLinks}>
            {draft.effectUrl && <FileAction action="view" disabled={busy} onClick={() => onPreview(draft.effectUrl!, previewTitle, draftHollow(item,draft))} />}
            {archive && draft.effectDownload && <FileAction action="effect" href={draft.effectDownload.url} download={draft.effectDownload.name} />}
            {archive && draft.comparisonUrl && <FileAction action="comparison" onClick={() => onPreview(draft.comparisonUrl!, `${previewTitle} · 内部对比图`)} />}
            {archive && draft.psdUrl && <FileAction action="psd" href={draft.psdUrl} download />}
            {draft.psdUrl && !item.imageOnly && draft.version !== activeVersion &&
              <DispatchReviewPsdPreview item={item} version={draft.version} contextLabel={`查看 V${draft.version} PSD 图层`} />}
            {(archive || !current) && draft.effectUrl && <FileChecks files={draft} version={draft.version} imageOnly={item.imageOnly}/>}
          </div>
        </> : event.title && <strong>{(event.kind === 'reassign' || event.kind === 'start') && ticketNo ? `工单 #${ticketNo} · ` : ''}{event.title}</strong>}
        {publishedUrl && <FileAction action="view" disabled={busy} onClick={()=>onPreview(publishedUrl,event.title,item.originalHollow)} />}
        {draft?.submittedBy ? <p className={styles.byline}><DispatchAccount profile={draft.submittedBy}/> · {draft.source === 'replacement' ? '手改稿' : '返稿'}</p> : draft && (draft.source === 'worker' || draft.source === 'artist') ?
          <p className={styles.byline}>{earlierArtist ? '原接单画师' : item.artist?.name ? <DispatchAccount profile={item.artist}/> : '画师'} · 返稿</p> :
          event.detail && <p>{event.detail}</p>}
        {event.issue && event.version!==item.version && <IssueEvidence issue={event.issue} onPreview={onPreview}/>}
        {draft && <DraftChecks draft={draft} onPreview={onPreview}/>}
        {ticket?.artistCheck && <p>画师后续接单提醒 · {ticket.artistCheck}</p>}
        {ticket?.note && <p className={styles.eventNote}>{ticket.note}</p>}
        {!!ticket?.attachments.length && <DispatchThumbnails files={ticket.attachments} onPreview={onPreview}/>}
      </li>;
    })}</ol>
  </details>;
}

type TicketUpload = (file:File, folder:string)=>Promise<{name:string; url:string; size:number}>;
type ReviewContext = {order?:ComponentProps<typeof DispatchAfterSaleDialog>['order']};

function useReviewTicket({orderId,jobId,version,latestBuyerMessageId,orderStatus,status,intervention}: ArtworkReview, ticketNo?: number | null) {
  const {items} = useNotificationInbox();
  const incoming = items.filter(event => event.chat?.orderId === orderId).map(event => event.chat!.messageId).join(',');
  const firstReview = orderStatus === 'in_progress' && status === 'review';
  const [snapshot, setSnapshot] = useState<{key:string; messages:ReviewBuyerMessage[]; failed?:boolean}>();
  const [hold,setHold] = useState<{key:string;active:boolean}>();
  const [retry, setRetry] = useState(0);
  const readInitially = !!ticketNo || (firstReview && !!(latestBuyerMessageId || incoming || retry));
  const holdKey = JSON.stringify([jobId,version,intervention]);
  const key = JSON.stringify([holdKey,ticketNo,firstReview,latestBuyerMessageId,incoming,retry]);
  useEffect(() => {
    if (!ticketNo && status!=='review' && status!=='intervention') return;
    const controller = new AbortController();
    let checking = false;
    let known: string | undefined = readInitially ? undefined : '0:';
    async function read() {
      const response = await fetch(`/api/dispatch/orders/${encodeURIComponent(orderId)}/revision?review=1`, {
        cache:'no-store', headers:known ? {'x-review-brief':known} : undefined,
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]),
      });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (response.ok && result?.success && (result.unchanged || Array.isArray(result.data?.messages))) {
        const active = !!(result.unchanged ? result.intervention : result.data?.intervention);
        setHold(old=>old?.key===holdKey && old.active===active ? old : {key:holdKey,active});
      }
      if (known && response.ok && result?.success && result.unchanged) return;
      if (!response.ok || !result?.success || !Array.isArray(result.data?.messages)) throw new Error('审稿留言读取失败');
      const messages:ReviewBuyerMessage[] = result.data.messages;
      const task = result.data.workingTask;
      if (controller.signal.aborted) return;
      const state = messages.find(message=>message.ticketNo === ticketNo)?.ticketState;
      const current = status === 'closed' ? state === 'open'
        : task?.jobId === jobId && task.jobVersion === version && task.ticketNo === ticketNo && state === 'working';
      const notes = firstReview ? messages.filter(m=>m.reviewNote) : current && ticketNo ? buyerTicketMessages(messages,ticketNo) : [];
      const failed = !!latestBuyerMessageId && !notes.some(m=>m.id===latestBuyerMessageId);
      const next = `${ticketNo ?? 0}:${notes.at(-1)?.id ?? ''}`;
      if (failed || next !== known) setSnapshot({key,messages:notes,failed});
      known = failed ? undefined : next;
    }
    async function refresh() {
      if (checking || document.hidden) return;
      checking = true;
      try { await read(); }
      catch {
        known = undefined;
        if (!controller.signal.aborted) setSnapshot({key,messages:[],failed:true});
      } finally { checking = false; }
    }
    if (readInitially) void refresh();
    const timer = status === 'review' || status === 'intervention' ? window.setInterval(refresh,5000) : undefined;
    document.addEventListener('visibilitychange',refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',refresh);
      controller.abort();
    };
  }, [orderId,jobId,version,ticketNo,firstReview,latestBuyerMessageId,key,holdKey,readInitially,status]);
  const current = snapshot?.key === key ? snapshot : undefined;
  const showNotes = !!ticketNo || (firstReview && (current ? !!current.failed || current.messages.length > 0 : readInitially));
  const paused = hold?.key === holdKey ? hold.active : !!intervention;
  return {paused,showNotes,messages:current?.failed ? [] : current?.messages, retry:()=>setRetry(value=>value+1)};
}

function ReviewTicketNotes({item, shown, ticketNo, openThread, messages, retry}: ReturnType<typeof useReviewTicket> & {
  item:ArtworkReview; shown?:Pick<Draft,'createdAt'|'version'>; ticketNo?:number|null; openThread:(messageId:string)=>void;
}) {
  const messageList = useRef<HTMLOListElement>(null);
  const {notes,chat} = ticketNo ? ticketMessageSummary(messages ?? []) : {notes:messages ?? [],chat:[]};
  const latestChat = chat.at(-1);
  const later = notesAfterSubmission(notes,shown?.createdAt);
  useEffect(()=>{
    const list = messageList.current;
    if (list) list.scrollTop = list.scrollHeight;
  },[messages]);
  return <section aria-label="本轮买家要求" className={styles.ticketNotes}>
    <div className="flex flex-wrap items-baseline gap-x-3">
      <strong className="font-medium text-white">{ticketNo ? `本轮买家要求 · 工单 #${ticketNo}` : '买家留言'}</strong>
      {notes.length > 0 && <span className="text-xs text-white/55">{notes.length} 条</span>}
      {latestChat && <Button type="button" className="text-xs text-indigo-200" title="定位最近一条沟通"
        onClick={()=>openThread(latestChat.id)}>其他沟通 · {chat.length} 条</Button>}
      {later.length > 0 && <Button type="button" className="basis-full text-left text-xs text-amber-200" title="查看提审后的第一条补充"
        onClick={()=>openThread(later[0].id)}>V{shown?.version} 提审后新增 {later.length} 条补充</Button>}
    </div>
    {!messages ? <p className={styles.muted}>正在读取买家消息…</p> : notes.length ?
      <ol ref={messageList} className="max-h-28 space-y-1 overflow-y-auto whitespace-pre-wrap text-white/85 [overflow-wrap:anywhere]">
        {!ticketNo && item.notes && <li><span className="mr-2 text-white/60">下单备注</span>{item.notes}</li>}
        {notes.map((message,index) => <li key={message.id}>
          {(index > 0 || (!ticketNo && item.notes)) && <span className="mr-2 text-white/60">补充</span>}{message.text}
          {!!message.attachmentCount && <Button type="button" variant="secondary" className="ml-1 text-xs" onClick={()=>openThread(message.id)}>查看附件 · {message.attachmentCount}</Button>}
        </li>)}
      </ol> : <p className="text-amber-200">{item.status === 'closed' ? '未能读取工单要求。' : '未能核对本轮要求，重新读取后才能交付。'}<Button type="button" onClick={retry}>重试</Button></p>}
    {ticketNo && item.notes && <details className="mt-1 text-white/65"><summary className="cursor-pointer">原始订单备注</summary>
      <p className="max-h-24 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{item.notes}</p></details>}
  </section>;
}

function ReplacementForm({imageOnly,approvedFlat,stopped,disabled,busy,save}: {
  imageOnly:boolean; approvedFlat:boolean; stopped:boolean; disabled:boolean; busy:boolean; save:(form:FormData)=>void;
}) {
  const [effect,setEffect] = useState<File | null>(null);
  const [psd,setPsd] = useState<File | null>(null);
  const [fileErrors,setFileErrors] = useState<DraftErrors>({});
  const ready = !fileErrors.effect && !fileErrors.psd && (imageOnly ? !!effect : approvedFlat ? !!psd : stopped ? !!effect && !!psd : !!effect || !!psd);
  function saveReplacement(event: FormEvent) {
    event.preventDefault();
    if (!ready || disabled) return;
    const form = new FormData();
    if (!approvedFlat && effect) form.set('effect',effect);
    if (psd && !imageOnly) form.set('psd',psd);
    save(form);
  }
  return <form className={styles.form} data-review-editing={!!(effect || psd)} onSubmit={saveReplacement}>
    <DispatchDraftFiles effect={effect} psd={psd} setEffect={setEffect} setPsd={setPsd} errors={fileErrors} setErrors={setFileErrors}
      disabled={disabled} psdOnly={approvedFlat} imageOnly={imageOnly}/>
    <p className={styles.muted}>{imageOnly ? '本单只交付效果图，保存后需审阅新版本。' : approvedFlat ? '保留已确认的效果图，保存后重新审核 PSD。' : stopped ? '请上传效果图和 PSD，保存后可审阅新版本。' : '可单独替换一个文件，保存后需审阅新版本。'}</p>
    <Button variant="primary" type="submit" disabled={disabled || !ready}>{busy ? '正在上传并保存…' : '保存为新版本'}</Button>
  </form>;
}

function ReviewDetail({item, order, upload, locked, busy, disconnected, historyOpen, setHistoryOpen, reload, renew, submit, nextJob}: ReviewContext & {
  nextJob?: string;
  renew: RenewImage;
  reload: () => void; upload?:TicketUpload; item: ArtworkReview; locked: boolean; busy: boolean; disconnected:boolean; historyOpen:boolean; setHistoryOpen:(value:boolean)=>void;
  submit: (item: ArtworkReview, action: Action, payload?: number | FormData, buyerMessageId?: string) => Promise<boolean>;
}) {
  const [editor, setMode] = useState<{replaceVersion:number} | 'revise' | null>(null);
  const replacementChanged = !!editor && editor !== 'revise' && editor.replaceVersion !== item.version;
  const mode = !editor || editor === 'revise' ? editor : replacementChanged ? null : 'replace';

  const [choice,setChoice]=useState<{review:number; selected:number; buyerMessageId?:string}|null>(null);
  const [ticketOpen, setTicketOpen] = useState<boolean | string>(false);
  const work = item.workHistory?.findLast(work=>work.version<=item.version);
  const ticketNo = awaitingReissue(item) ? work?.ticketNo : !['closed','delivered'].includes(item.status) && ['delivered','completed'].includes(item.orderStatus)
    ? item.activeTicketNo === undefined ? work?.ticketNo : item.activeTicketNo : null;
  const ticket = useReviewTicket(item,ticketNo);
  const paused = ticket.paused;
  const buyerMessageId = ticket.messages?.at(-1)?.id;
  const missingBrief = ticket.showNotes && !buyerMessageId;
  const [contactText,setContactText] = useState('');
  const {user} = useUser();
  const {markRendered} = useDispatchChatUnread(user?.id);
  function returnToReview() {
    setTicketOpen(false);
    reload();
  }
  const drafts = item.drafts ?? [];
  const reviewing = item.status === 'review';
  const waiting = ['queued','processing','intervention'].includes(item.status);
  const layerRepair = waiting && item.revisionMode === 'layers';
  const withdrawn = item.status === 'closed' && !!work?.withdrawn;
  const lastDelivery = item.decisions?.at(-1)?.selected ?? drafts.findLast(d=>d.status==='approved' && !d.flatApprovedAt)?.version;
  // A job version can advance without an upload. A delivery can also select an earlier draft.
  const draft = reviewing || item.status === 'delivered' ? drafts.find(d=>d.version === item.currentDraftVersion)
    : drafts.findLast(d=>d.version >= (work?.version ?? 0) && d.checks?.supersededBeforeReview !== true) ?? drafts.find(d=>d.version === lastDelivery);
  const flatReview = !item.imageOnly && !item.singleReview && item.status === 'review' && item.checks?.flatStage === 'preview';
  const stopped = item.status === 'intervention';
  const approvedFlat = !item.imageOnly && item.checks?.flatStage === 'approved';
  const problem = stopped && (!item.issue || isWorkerInterruption(item.reason)) ? dispatchFailure(item.reason,item.failureStage) : null;
  const briefChanged = choice?.review === item.version && !!buyerMessageId && choice.buyerMessageId !== buyerMessageId;
  const onlyChatChanged = briefChanged && ticketNo && ticket.messages &&
    ticket.messages.slice(ticket.messages.findIndex(m=>m.id===choice.buyerMessageId)+1).every(isTicketChat);
  const briefHeader = useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    if (briefChanged || paused) briefHeader.current?.scrollIntoView({block:'start',behavior:'instant'});
  },[briefChanged,paused]);
  const selecting = !paused && choice?.review===item.version && item.status==='review' && !missingBrief && !briefChanged;
  const eligible = drafts.filter(d => d.version >= (work?.version ?? 0) && d.checks?.supersededBeforeReview !== true &&
    !d.obsolete && d.effectUrl && (item.imageOnly || d.psdUrl));
  const selected = selecting ? eligible.find(d=>d.version===choice.selected) : null;
  const shown = selected ?? draft;
  const preflight = reviewing && shown && (work || layersOnlyRevision(shown.checks)) && !locked && !paused
    ? revisionPreflight(item,work ?? {version:0},shown,ticket.messages) : null;
  const revisionWarning = preflight?.warnings.length ? <p role="note" aria-label="返稿复核" className={styles.warning}>
    <strong>V{shown?.version} 需核对：</strong>{preflight.warnings.join('；')}。
  </p> : null;
  // A published manual file is reference-only, never an eligible draft for this revision.
  const manualBase = item.priorDeliveries?.find(d=>d.version === work?.deliveryVersion && d.url);
  const showManualBase = (waiting || withdrawn) && !shown && !!manualBase;
  const files: ReviewFiles = shown ?? (showManualBase ? {effectUrl:manualBase.url} : item);
  const olderChoice = !!selected && selected.version !== item.currentDraftVersion;
  const shownVersion = shown?.version ?? item.currentDraftVersion;
  const pairKey = `${item.version}:${shownVersion}`;
  const [readyPair, setReadyPair] = useState<string>();
  const pairReady = readyPair === pairKey;
  useEffect(()=>{
    if (!pairReady || !nextJob || item.status !== 'review') return;
    const connection = (navigator as Navigator & {connection?:{saveData?:boolean;effectiveType?:string}}).connection;
    if (connection?.saveData || /2g|3g/.test(connection?.effectiveType ?? '')) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async ()=>{
      if (document.hidden) return;
      try {
        const response = await fetch(endpoint+'?'+new URLSearchParams({job:nextJob,previews:'1'}),{signal:controller.signal,cache:'no-store'});
        if (!response.ok) return;
        const {previews} = await response.json();
        if (controller.signal.aborted || !Array.isArray(previews)) return;
        for (const src of previews) if (src) {
          const image = new window.Image();
          image.fetchPriority = 'low';
          image.src = src;
        }
      } catch { /* Opening the next job always reloads its current version and permissions. */ }
    },250);
    return ()=>{window.clearTimeout(timer);controller.abort();};
  },[pairReady,nextJob,item.status]);
  const updateReady = useCallback((ready:boolean)=>setReadyPair(ready ? pairKey : undefined),[pairKey]);
  const [previewed, setPreviewed] = useState('');
  const [armed, setArmed] = useState(false);
  if (paused && choice) chooseVersion();
  useEffect(()=>{
    if (!selected?.effectUrl || selected.effectUrl !== previewed) return;
    // Keep a second tap on the version picker from delivering an unseen draft.
    const timer = window.setTimeout(()=>setArmed(true),450);
    return ()=>window.clearTimeout(timer);
  },[selected?.effectUrl,previewed]);
  function chooseVersion(version?:number) {
    setArmed(false); setPreviewed('');
    setChoice(version == null ? null : {review:item.version,selected:version,buyerMessageId});
  }
  const proposalId = useId();
  const checks = selected ? selected.checks : item.checks;
  const proposal = item.status === 'review' && mode !== 'replace' ? proposedHollow(checks) : undefined;
  const finish = proposal ? '镂空' : '实底';
  const basis = typeof checks?.finishBasis === 'string' ? checks.finishBasis.trim() : '';
  const proposalNote = proposal !== undefined && <div role="note" aria-label="画师工艺判断" className={styles.warning}>
    <span id={proposalId}><strong>画师理解为「{finish}」</strong>，{flatReview ? `确认画面后将按${finish}进行 PSD 分层。` : `确认后将按${finish}交付效果图${item.imageOnly ? '' : '和 PSD'}。`}</span>
    {basis && <blockquote className="mt-1 text-white/80">本轮要求：“{basis}”</blockquote>}
  </div>;
  const mayWrite = item.reviewOwnership?.canWrite === true;
  const canAct = mayWrite && !paused && isActionable(item);
  // A question is not a production error. Keep answering it as the default,
  // and never turn an unanswered question into a repeated retry loop.
  const canRecheck = canAct && stopped && item.issue && !problem && item.mode === 'automation' &&
    item.orderStatus === 'in_progress' && item.singleReview && !layerRepair && !approvedFlat &&
    !drafts.length && !item.revisionNote && !item.replyUntil && !item.latestBuyerMessageId &&
    !item.failureHistory?.some(f=>f.issue && f.action === 'retry');
  const contactPoints: ContactPoint[] = [];
  const imagePath = (source:string,index:number) => endpoint + '/contact-image?' + new URLSearchParams({
    job:item.jobId,version:String(item.version),source,index:String(index),
  });
  if (item.status === 'review' && draft && draft.version === item.currentDraftVersion) {
    const feedback = draftFeedback(draft);
    if (feedback.flagged) feedback.points.forEach((point,i) => {
      if (internalContactNote(point.text)) return;
      contactPoints.push({text:point.text, preview:point.url ?? undefined, image:point.url ? imagePath('draft',i) : undefined});
    });
  } else if (stopped && item.issue && !problem) {
    for (const [i,image] of item.issue.images.entries()) {
      if (internalContactNote(image.name)) continue;
      contactPoints.push({text:image.name, preview:image.url, image:imagePath('issue',i)});
    }
    if (!contactPoints.length && !internalContactNote(item.issue.nextStep)) contactPoints.push({text:item.issue.nextStep});
  }
  const submission = reviewing && shown ? reviewRounds(drafts,item.workHistory).submissions.get(shown.version) : undefined;
  const [preview, setPreview] = useState<Preview | null>(null);
  const sources = Array.from(new Set([item.sourceImageUrl, ...(item.sourceImageUrls ?? [])].filter(Boolean)));
  const references = sources.map((url,i)=>({url,label:sources.length > 1 ? `原照 ${i+1}` : '订单原照',preview:item.sourcePreviewUrls?.[i],download:item.sourceDownloads?.[i]}));
  const previous = drafts.filter(d=>d.version !== shown?.version && d.effectUrl).reverse();
  const reference = reviewing && work && !olderChoice ? previous.find(d=>d.version >= work.version && d.status === 'returned')
    ?? previous.find(d=>d.version === lastDelivery) : undefined;
  const alternatives = previous.map(d=>({url:d.effectUrl,label:`${d.version === lastDelivery && item.status !== 'delivered' ? '上次交付' : d.version === item.currentDraftVersion && reviewing ? '最新待审' : draftState(d)} · V${d.version}`,
    preview:d.effectPreviewUrl,download:d.effectDownload,effect:true,hollow:draftHollow(item,d)}));
  const published = (item.priorDeliveries ?? []).filter(d=>d.url && !(showManualBase && d===manualBase)).map(d=>({
    url:d.url,label:d===manualBase && (waiting || reviewing) ? '上次交付' : publishedTitle(d.version),effect:true,hollow:item.originalHollow}));
  const preferred = reference ? alternatives[previous.indexOf(reference)]
    : reviewing && !olderChoice ? published.find(d=>d.url===manualBase?.url) : undefined;
  const otherSources = [...alternatives,...published].filter(source=>source !== preferred);
  const comparisonSources = preferred ? [preferred,...references,...otherSources] : [...references,...otherSources];
  const stale = locked && !busy;
  const resultState = stale ? '状态待更新' : olderChoice ? '已选旧稿' : reviewing ? '最新待审'
    : item.status === 'delivered' ? '已交付' : showManualBase ? '上次交付' : !shown ? files.effectUrl ? '历史稿' : '本轮稿件'
    : shown.version === lastDelivery ? '上次交付' : draftState(shown);
  const resultLabel = resultState + (shownVersion != null ? ` · V${shownVersion}` : '') +
    (shown ? ` · ${draftHollow(item,shown) ? '镂空' : '实底'}` : '');
  const pendingLabel = approvedFlat ? '画面已确认 · PSD 尚未提交' : shown || files.effectUrl ? '尚未提交新稿' : '尚未交稿';
  const disabled = busy || locked || paused || !!item.replyUntil;
  const composer = useRef<HTMLDivElement>(null);
  const replacement = useRef<HTMLDivElement>(null);
  const [detailsOpen,setDetailsOpen] = useState(false);
  const detailsId = useId();
  const delivery = useRef<HTMLElement>(null);
  useEffect(()=>{
    if (selecting) delivery.current?.scrollIntoView({block:'nearest'});
  },[selecting]);
  const canReplace = !layerRepair && (item.imageOnly || (approvedFlat ? !stopped : item.checks?.flatStage !== 'preview' || (stopped && item.singleReview)));
  const layerRevision = item.canReviseLayers && item.mode === 'automation' && item.singleReview && !item.imageOnly &&
    reviewing && !flatReview && !approvedFlat && !missingBrief && !selecting && pairReady &&
    draft?.source === 'worker' && draft.status === 'review' && draft.version === item.version && eligible.includes(draft)
    ? {version:draft.version, buyerMessageId} : undefined;
  const reviewStage = flatReview ? '待审效果图' : approvedFlat ? '待审 PSD' : null;
  const needsAttention = reviewing && shown && (shown.checks?.visualPassed === false || shown.checks?.requiresVisualAttention === true);
  const replaceLabel = mode === 'replace' ? '取消替换' : approvedFlat ? '替换 PSD' : '手工替换文件';
  const contactLabel = mayWrite && upload ? '联系买家' : '查看买家工单';
  const buyer = order?.buyerAccount ?? (order?.buyerName ? {name:order.buyerName} : null);
  const assigned = order?.assignmentArtist ?? item.artist ?? order?.designerAccount;
  const canReassign = order && order.canAssign && !layerRepair && !paused && !locked && !busy && !mode && !selecting;
  const artist = canReassign ? <DispatchArtistPicker order={{...order,assignmentArtist:assigned,designerName:order.designerName ?? null}}
    onSaved={reload}/> : assigned?.name && <DispatchAccount profile={assigned}/>;
  const earlierArtist = shown && item.reviewHistory?.some(entry => entry.kind === 'reassign' && entry.version >= shown.version);
  const credit = shown?.source === 'replacement' ? '手改稿' : earlierArtist ? (shown.submittedBy ? <DispatchAccount profile={shown.submittedBy}/> : '原接单画师') : !waiting && !showManualBase && !detailsOpen &&
    (order?.afterSaleOnly && assigned ? <DispatchAccount profile={assigned}/> : artist);
  const format = item.imageOnly ? '仅高清成稿' : `${item.customMaterial || formatLabel(item.material)} · 分层 PSD`;
  const decision = canAct && <div className={`${styles.actions} ${styles.decision}`}>
    {canReplace && <Button variant="secondary" type="button" className={styles.replaceFile} aria-label={replaceLabel} title={replaceLabel} disabled={disabled || selecting} aria-expanded={mode === 'replace'} onClick={()=>{
      setMode(mode === 'replace' ? null : {replaceVersion:item.version});
      if (mode!=='replace') requestAnimationFrame(()=>replacement.current?.scrollIntoView({block:'nearest'}));
    }}><Replace size={16}/><span>{replaceLabel}</span></Button>}
    {reviewing && mode !== 'replace' && <Button variant="secondary" type="button" disabled={disabled || selecting} aria-expanded={mode==='revise'} onClick={()=>{
      setMode(mode==='revise' ? null : 'revise');
      if (mode!=='revise') requestAnimationFrame(()=>composer.current?.querySelector('textarea')?.focus());
    }}><Undo2 size={16}/>{mode==='revise' ? '收起修改' : '退回修改'}</Button>}
    {flatReview && !mode && <Button variant="primary" type="button" aria-describedby={proposal !== undefined ? proposalId : undefined} disabled={disabled || missingBrief || !pairReady || !files.comparisonUrl} onClick={()=>void submit(item,'plate',undefined,buyerMessageId)}><Check size={16}/>确认画面，开始 PSD 分层</Button>}
    {!flatReview && !mode && reviewing && draft?.status === 'review' && draft.version === item.currentDraftVersion && <Button variant="primary" type="button" disabled={disabled || missingBrief || !pairReady || !eligible.includes(draft)} aria-expanded={selecting} onClick={()=>chooseVersion(selecting ? undefined : draft.version)}><Check size={16}/>选择交付版本</Button>}
  </div>;
  const fileTools = <section className={styles.files} aria-label="文件核验">
      <div className={styles.fileLinks}>
        {reviewing && reviewStage && <span className={styles.stageStatus}>{reviewStage}</span>}
        {submission && <span>第 {submission} 次提审</span>}
        {files.psdUrl && !item.imageOnly && <DispatchReviewPsdPreview item={item} version={shownVersion ?? item.version}
          contextLabel={`查看 ${resultLabel} PSD 图层`} />}
        {files.psdUrl && !item.imageOnly && <FileAction iconOnly action="psd" href={files.psdUrl} download />}
        {files.comparisonUrl && (typeof files.checks?.revisionRegions === 'number'
          ? <Button type="button" variant="secondary" onClick={()=>setPreview({url:files.comparisonUrl!,name:`${resultLabel} · 上版、本版和改动位置`})}>对照改动 · {files.checks.revisionRegions} 处</Button>
          : <FileAction action="comparison" aria-haspopup="dialog" onClick={() => setPreview({ url: files.comparisonUrl!, name: `${resultLabel} · 内部对比图` })} />)}
        {files.effectUrl && !showManualBase && <FileChecks key={shownVersion} files={files} version={shownVersion} imageOnly={item.imageOnly}/>}
      </div>
    </section>;
  const notices = <>
    {!historyOpen && needsAttention && <DraftChecks draft={shown} onPreview={(url,name)=>setPreview({url,name})}/>}
    {!selected && revisionWarning}
    {!selected && proposalNote}
  </>;
  return <article className={styles.detail} aria-label="审稿详情">
    <div className={styles.workspace} data-compact={stopped || (waiting && !files.effectUrl)}>
      {!order && <div className={styles.fallbackTitle}><h2>{item.title}</h2><DeliveryTimeBadge hours={item.deliveryHours}/></div>}
      <header ref={briefHeader} className={styles.brief}>
        <Button type="button" variant="icon" aria-label={contactLabel} title={contactLabel} aria-haspopup="dialog" onClick={() => {setContactText('');setTicketOpen(true);}}><MessageSquareText size={16}/></Button>
        {ticket.showNotes ? <ReviewTicketNotes key={`${item.version}:${ticketNo}`} item={item} shown={reviewing ? preflight?.picture ?? shown : undefined} ticketNo={ticketNo} {...ticket}
          openThread={id=>{setContactText('');setTicketOpen(id);}}/> :
          <p className={styles.note}><strong>客户要求</strong><span>{item.notes || `${format} · ${item.hollow ? '镂空' : '实底'}`}</span></p>}
        {stale ? <strong className="text-amber-200">稿件状态待更新</strong> : !paused && waiting && <strong className="text-amber-200">{pendingLabel}</strong>}
        <Button type="button" className={styles.more} aria-expanded={detailsOpen} aria-controls={detailsId} onClick={()=>setDetailsOpen(value=>!value)}>订单详情<ChevronDown size={15}/></Button>
        <section id={detailsId} hidden={!detailsOpen} aria-label="审稿订单信息" className={styles.orderInfo}>
        <div className={styles.participants}>
          {buyer && <DispatchAccount profile={buyer} identityLabel="买家"/>}
          {artist && <span>{order?.afterSaleAssignment ? '售后画师' : '画师'} {artist}</span>}
        </div>
        <div className={styles.meta}>
          <span>交付 <b>{format} · {item.hollow ? '镂空' : '实底'}</b>
            {typeof item.originalHollow === 'boolean' && item.originalHollow !== item.hollow && `（下单时为${item.originalHollow ? '镂空' : '实底'}）`}</span>
          {!ticketNo && work?.ticketNo && <span>售后工单 #{work.ticketNo}</span>}
          {item.orderStatus === 'in_progress' && item.deadline && <span>截止 <time dateTime={item.deadline}>{displayDeadline(item)}</time> {urgency(item) && <strong className={styles.urgent}>{urgency(item)}</strong>}</span>}
          <span className={order ? styles.mobileNumber : undefined}><OrderNumber orderNumber={item.orderNumber} onCopy={copyOrderNumber}/></span>
        </div>
        {detailsOpen && user?.isAdmin && <AdminArtistUsage key={item.orderId} orderId={item.orderId}/>}
        </section>
      </header>
      {paused ? <p className={styles.warning} role="alert">订单已暂停，请先处理买家请求。</p> : (waiting || item.status==='closed' || disconnected) && <ArtistStatus item={item} disconnected={disconnected} showAccount={!detailsOpen && item.status!=='closed'} onPreview={(url,name)=>setPreview({url,name})}/>}
      {!paused && item.replyUntil && <p className={styles.note} role="status">等待买家确认至 {reviewDate.format(new Date(item.replyUntil))}，届时{reviewing ? '可继续审稿' : '按已有资料继续制作'}。</p>}
      {briefChanged && <p role="alert" className={styles.warning}>{onlyChatChanged ? '买家有新消息' : '买家已补充要求'}，请核对后重新选择交付版本。</p>}
      {replacementChanged && !busy && canAct && <p role="alert" className={styles.warning}>稿件已更新，旧版替换文件已清空。请核对新版后重新选择。</p>}
      <ArtworkComparison key={pairKey} sources={comparisonSources} onReady={updateReady} onView={setPreview} renew={renew}
        review={{files:fileTools,actions:decision,beforeActions:notices,artist:credit}}
        result={{url:files.effectUrl,preview:files.effectPreviewUrl,label:resultLabel,download:files.effectDownload,effect:true,
          tone:stale || olderChoice || waiting || item.status==='closed' ? 'previous' : reviewing ? 'current' : 'delivered',
          emptyLabel:waiting ? '画师尚未交稿' : undefined,
          hollow:shown ? draftHollow(item,shown) : showManualBase ? item.originalHollow : proposedHollow(item.checks) ?? item.hollow}}/>
    </div>
    <div className={styles.support}>
    <section aria-label="审稿与返修">
      {layerRepair && <p className={styles.note}>仅修改分层 · 沿用原画稿，不重新生图。</p>}
      {mayWrite && !paused && (problem || (layerRepair && stopped)) && <div className={styles.actions}><Button variant="secondary" type="button" disabled={disabled || mode!==null}
        onClick={()=>void submit(item,'retry')}>{layerRepair ? '按原要求重试分层' : approvedFlat ? '保留确认稿，重试分层' : problem?.retry}</Button></div>}
      {canRecheck && <div className={styles.actions}><Button variant="secondary" type="button" disabled={disabled || disconnected || mode!==null}
        onClick={()=>{
          if (window.confirm(`按原要求重试「${item.title}」？\n不会发送答复或附加新要求。重试会消耗画师用量，如涉及生图，请先核对费用和重试授权。`)) void submit(item,'retry');
        }}>不补充，按原要求重试</Button></div>}
      <ReviewTimeline item={item} busy={busy} open={historyOpen} onOpen={setHistoryOpen} activeVersion={shownVersion}
        onPreview={(url,name,inspectTransparency) => setPreview({url,name,inspectTransparency})}/>
      {mayWrite && !layerRepair && !['delivered','closed'].includes(item.status) && <div ref={composer} className="scroll-mb-3" hidden={paused || mode==='replace' || (reviewing && mode!=='revise')}>
        <ArtworkRevisionComposer hollow={item.hollow} chat quickReply={canAct && !problem} artistName={item.mode === "automation" ? item.artist?.name : undefined} disabled={disabled || selecting}
        layerRevision={layerRevision}
        canLearn={reviewing && draft?.source==='worker' && item.mode==='automation'}
        selfReviewVersion={reviewing && mode === 'revise' && !selecting && !missingBrief && pairReady && !disabled &&
          shown?.status === 'review' && shown.version === item.version && shown.version === item.currentDraftVersion ? shown.version : undefined}
        requestPhoto={mayWrite && upload ? () => {setContactText('这张图有局部遮挡或细节不清，方便补充这些位置的清晰照片吗？');setTicketOpen(true);} : undefined}
        submitLabel={approvedFlat ? '改要求并重审画面' : !canAct ? '发送补充要求' : !stopped ? '退回修改' : problem ? '调整要求并重试' : '回复并继续制作'}
        submit={async data=>{
          const sent=await submit(item,canAct ? 'revise' : 'supplement',data);
          if (sent) {
            setHistoryOpen(true);setMode(null);
            if (!canAct) requestAnimationFrame(()=>composer.current?.scrollIntoView({block:'nearest'}));
          }
          return sent;
        }}/></div>}
    </section>
    {ticketOpen && <DispatchAfterSaleDialog initialTicketNo={ticketNo} messageId={typeof ticketOpen === 'string' ? ticketOpen : undefined} initialText={contactText} onMessagesRendered={markRendered} {...(mayWrite && upload && ["in_progress","delivered","completed"].includes(item.orderStatus) ?
      { readOnly:false as const, upload, contactPoints, onSent:()=>window.dispatchEvent(new Event("dispatchOrdersChanged")), onReview:returnToReview } : {readOnly:true as const})} order={{
      ...order, id:item.orderId, title:item.title, orderNumber:item.orderNumber, status:item.orderStatus, material:item.material,
      materialTemplate:item.imageOnly ? {imageOnly:true} : order?.materialTemplate, assignmentArtist:assigned,
      canAssign:!!canReassign && order?.canAssign,
      customMaterial:item.customMaterial, deliveryHours:item.deliveryHours, sourceImageUrl:item.sourceImageUrl,
    }} close={returnToReview}/>}
    {preview && <FeedbackImagePreview image={preview} zoomable renew={renew} close={() => setPreview(null)} />}
    {mayWrite && selected && <section ref={delivery} className={styles.deliveryChoice} aria-label="选择交付稿件">
      {olderChoice && <strong className="text-sm text-amber-200">已选旧稿 · V{selected.version}，最新待审为 V{item.currentDraftVersion}</strong>}
      <label>交付版本<WorkspaceSelect label="交付版本" autoFocus value={String(selected.version)} disabled={disabled}
        onChange={value => chooseVersion(Number(value))}
        options={eligible.reverse().map(d => ({
          value: String(d.version),
          label: `V${d.version} · ${ticketNo ? `工单 #${ticketNo}` : d.label} · ${draftHollow(item,d) ? '镂空' : '实底'}` + (d.version === item.currentDraftVersion ? ' · 最新稿' : '') + (d.status === 'returned' ? ' · 曾退回' : ''),
        }))} /></label>
      {previewed==='error' ? <p role="alert">交付预览加载失败。<Button type="button" variant="secondary" disabled={disabled} onClick={async()=>{
        if (selected.effectUrl && await renew(selected.effectUrl)) setPreviewed('');
      }}>重新加载</Button></p> : selected.effectUrl && <Button type="button" onClick={()=>setPreview({url:selected.effectUrl!,name:resultLabel,inspectTransparency:draftHollow(item,selected)})}>
        <img key={selected.version} className={market.checker} src={selected.effectUrl} alt={selected.label+'交付预览'}
          onLoad={()=>setPreviewed(selected.effectUrl!)} onError={()=>setPreviewed('error')}/></Button>}
      {revisionWarning}
      {proposalNote}
      <div className={styles.actions}><Button variant="secondary" type="button" disabled={busy} onClick={()=>chooseVersion()}>取消</Button>
        <Button variant="primary" type="button" aria-describedby={proposal !== undefined ? proposalId : undefined} disabled={disabled || !pairReady || !armed || previewed!==selected.effectUrl} onClick={()=>void submit(item,'approve',selected.version,buyerMessageId)}>确认交付 · V{selected.version}</Button></div>
    </section>}
    {mayWrite && isActionable(item) && canReplace && mode === 'replace' && <div hidden={paused} ref={replacement}>
      <ReplacementForm imageOnly={item.imageOnly} approvedFlat={approvedFlat} stopped={stopped} disabled={disabled} busy={busy}
        save={form=>void submit(item,'replace',form).then(ok=>{if(ok)setMode(null);})}/>
    </div>}
    </div>
  </article>;
}

type ReviewProps = ReviewContext & {jobId: string; upload?:TicketUpload; archive?: boolean;
  onOrderResolved?:(jobId:string,orderId:string,version:number)=>void;
  nextJob?:string;
  onDecision?:(orderId:string,selectedVersion:number,action:'approve'|'revise')=>void;
};

export default function AdminArtworkReviews(props: ReviewProps) {
  return <ReviewSession key={`${props.jobId}:${!!props.archive}`} {...props}/>;
}

function ReviewSession({jobId, upload, order, archive = false, onOrderResolved, onDecision, nextJob}: ReviewProps) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [item, setItem] = useState<ArtworkReview | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [locked, setLocked] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(archive);
  // A failed file renewal must stay pinned to the draft, even across connection retries.
  const [retryRead, setRetryRead] = useState<boolean | ArtworkReview>(false);
  const retryPin = typeof retryRead === 'object' ? retryRead : undefined;
  const {items: inbox} = useNotificationInbox();
  // Preserve an open markup or return form while preventing decisions on an older draft.
  const newer = item && inbox.find(event => event.artworkJobId === jobId && event.actionable &&
    event.artworkVersion !== undefined && event.artworkVersion > item.version);
  const previousStatus = useRef<ArtworkReview['status'] | null>(null);
  const revision = useRef<string | undefined>(undefined);
  const filesReadAt = useRef(0);
  const sequence = useRef(0);
  const mutating = useRef(false);
  const successNotice = useRef<HTMLParagraphElement>(null);
  const delivered = item?.status === 'delivered';
  const withdrawn = !!item && awaitingReissue(item);
  const archiveFiles = item?.status !== 'closed' ? '当前制作文件' : ['completed','delivered'].includes(item.orderStatus) ? '上次交付文件' : '历史制作文件';
  const notice = message && !newer && <p ref={successNotice} role="status" className={styles.success}>{message}</p>;
  const resolvedOrder = item?.orderId;
  const resolvedVersion = item?.version;
  useEffect(() => {
    if (resolvedOrder && resolvedVersion !== undefined) onOrderResolved?.(jobId, resolvedOrder, resolvedVersion);
  }, [jobId, resolvedOrder, resolvedVersion, onOrderResolved]);
  useLayoutEffect(() => {
    if (!busy && delivered && message) successNotice.current?.scrollIntoView({block:'start', behavior:'instant'});
  }, [busy, delivered, message]);
  const load = useCallback(async (poll = false, signal?:AbortSignal, pinned?:ArtworkReview) => {
    const seq = ++sequence.current;
    setLoading(true);
    let retryable = true;
    try {
      const known = poll ? revision.current : undefined;
      const response = await fetch(endpoint + '?job=' + encodeURIComponent(jobId) + (archive ? '&archive=1' : ''), {
        cache:'no-store', signal:signal && AbortSignal.any ? AbortSignal.any([signal,AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000), headers:known ? {'x-review-revision':known} : undefined,
      });
      retryable = response.ok || response.status >= 500 || response.status === 429;
      if (response.status === 401 || response.status === 403) {
        if (seq === sequence.current) { setItem(null); setLoaded(false); }
        throw new Error('需要审稿权限，请检查当前登录账号。');
      }
      const body = await response.json();
      if (seq !== sequence.current || signal?.aborted) return;
      if (response.ok && known && body.revision === known && body.progress?.jobId === jobId) {
        const {worker, updatedAt} = body.progress;
        setItem(old => old?.jobId === jobId ? {...old, worker, updatedAt} : old);
        setError(''); setLocked(false); setRetryRead(false);
        return;
      }
      if (!response.ok || !Array.isArray(body.items)) throw new Error(body.message || '稿件读取失败，请重试。');
      const current: ArtworkReview | null = body.items.find((row: ArtworkReview) => row.jobId === jobId) ?? null;
      // Never silently switch drafts under a return or delivery form when renewing links.
      if (pinned && (!current || current.orderId !== pinned.orderId || current.version !== pinned.version ||
          current.status !== pinned.status || current.currentDraftVersion !== pinned.currentDraftVersion)) {
        retryable = false;
        throw new Error('稿件状态已变化，请重新加载核对版本。');
      }
      const submitted = current?.drafts?.find(draft => draft.version === current.currentDraftVersion);
      const repair = current?.workHistory?.findLast(work=>work.version<=current.version);
      if (!archive && current?.status === 'review' && (!submitted?.effectUrl || submitted.status !== 'review' || submitted.obsolete ||
          submitted.checks?.supersededBeforeReview === true || (repair && submitted.version!==current.version))) {
        retryable = false;
        setMessage('');
        throw new Error('未能核对本轮待审稿，请重新加载。');
      }
      revision.current = current ? body.revision : undefined;
      if (current?.status === 'review' && (previousStatus.current === 'queued' || previousStatus.current === 'processing')) {
        setMessage(`${submitted?.label || '稿件'}已就绪，请复审。`);
      }
      if ((current?.status === 'intervention' || current?.status === 'processing' || current?.status === 'closed') && previousStatus.current !== current.status) setMessage('');
      previousStatus.current = current?.status ?? null;
      filesReadAt.current = Date.now();
      setItem(current);
      setLoaded(true); setError(''); setLocked(false); setRetryRead(false);
      return current;
    } catch (err) {
      if (!signal?.aborted && seq === sequence.current) {
        setRetryRead(retryable && (pinned ?? true));
        setError(err instanceof TypeError || err instanceof DOMException ? '暂时无法连接网站，正在重试。' : err instanceof Error ? err.message : '稿件读取失败');
        setLocked(true);
      }
    } finally { if (seq === sequence.current) setLoading(false); }
  }, [jobId, archive]);
  const renew:RenewImage = async url => {
    if (!item || loading || locked || newer || mutating.current) return;
    const current = await load(false,undefined,item);
    if (current) return renewedImage(current,url);
  };
  useEffect(() => {
    const controller = new AbortController();
    // Do not fetch a second set of signed files for a mount discarded by Strict Mode.
    queueMicrotask(() => { if (!controller.signal.aborted) void load(false,controller.signal); });
    return () => controller.abort();
  }, [load]);
  useEffect(() => {
    if (busy || loading || (!retryRead && (locked || !item))) return;
    if (!retryRead && item && !withdrawn && !item.replyUntil && !['queued','processing'].includes(item.status)) {
      // Thumbnails last at least 15 minutes. A hidden tab can sleep beyond the full file TTL.
      const lifetime = 12 * 60 * 1000;
      let timer: number | undefined;
      let requested = false;
      const refreshFiles = () => {
        window.clearTimeout(timer);
        if (requested || document.hidden || mutating.current) return;
        const remaining = filesReadAt.current + lifetime - Date.now();
        if (remaining > 0 && remaining <= lifetime) {
          timer = window.setTimeout(refreshFiles,remaining);
          return;
        }
        requested = true;
        void load(false,undefined,item);
      };
      refreshFiles();
      document.addEventListener('visibilitychange',refreshFiles);
      window.addEventListener('pageshow',refreshFiles);
      window.addEventListener('focus',refreshFiles);
      return () => {
        window.clearTimeout(timer);
        document.removeEventListener('visibilitychange',refreshFiles);
        window.removeEventListener('pageshow',refreshFiles);
        window.removeEventListener('focus',refreshFiles);
      };
    }
    const refresh = () => { if (!document.hidden && !mutating.current) void load(!retryRead,undefined,retryPin); };
    // A different reviewer or device can reissue a withdrawn repair without a local event.
    const timer = window.setInterval(refresh, withdrawn && !retryRead ? 15000 : 5000);
    if (withdrawn) window.addEventListener('dispatchOrdersChanged', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('dispatchOrdersChanged', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [busy, loading, item, locked, retryRead, retryPin, withdrawn, load]);

  async function submit(item: ArtworkReview, action: Action, payload?: number | FormData, buyerMessageId?: string) {
    if (mutating.current || locked || !item.reviewOwnership?.canWrite) return false;
    // An older GET must not clear a 409 lock or overwrite a newer submission.
    sequence.current++; setLoading(false);
    mutating.current = true; setBusy(true); setError(''); setMessage('');
    const multipart = payload instanceof FormData;
    if (multipart) {payload.set('action',action); payload.set('jobId',item.jobId); payload.set('version',String(item.version));}
    try {
      const response = await fetch(endpoint, {method:'POST', headers:multipart ? undefined : {'Content-Type':'application/json'},
        body:multipart ? payload : JSON.stringify({jobId:item.jobId,version:item.version,action,selectedVersion:payload,buyerMessageId})});
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.success) {
        if (response.status === 403) await load();
        if (response.status === 409) setLocked(true);
        throw new Error(result?.message || (response.status === 413 ? '上传文件合计超过服务器限制，本次未保存。' : '未收到保存确认，请重新加载并核对稿件版本。'));
      }
      const success = {
        supplement:'补充要求已保存，画师将在后续制作步骤读取。',
        approve:item.orderStatus === 'completed' ? '修改稿已交付，买家可直接下载。' : '稿件已交付，等待买家确认。',
        revise:multipart && payload.get('revisionMode') === 'layers' ? '已退回修改分层，沿用原画稿。' : item.status==='review' ? '已退回修改，返稿后会通知你。' : '要求已发送，画师将继续制作。',
        retry:'已重新加入制作队列。',
        replace:'已保存 V'+result.version+'。请核对新稿，再选择交付版本。',
      };
      setMessage(action === 'plate' ? '画面已确认，已安排 PSD 分层。' : success[action]);
      if (action === 'approve' && typeof payload === 'number' && result.status === 'approved' && result.version === item.version &&
          Number.isInteger(result.deliveryVersion) && result.deliveryVersion >= 0) onDecision?.(item.orderId,payload,action);
      if (action === 'revise' && item.status === 'review' && result.status === 'queued' && result.version === item.version+1)
        onDecision?.(item.orderId,item.version,action);
      window.dispatchEvent(new Event('dispatchOrdersChanged'));
      await load();
      if (action !== 'replace') setHistoryOpen(true);
      return true;
    } catch (err) {
      if (err instanceof TypeError && multipart) {
        setLocked(true);
        setError('上传连接中断，未收到保存确认。请重新加载核对版本，若版本未更新再重试。');
      } else setError(err instanceof Error ? err.message : '审稿操作失败，请刷新后重试。');
      return false;
    }
    finally {mutating.current = false; setBusy(false);}
  }
  return <section aria-label="彩绘审稿" className={styles.root} data-workspace={!archive} aria-busy={archive ? undefined : busy}>
    {!loaded && !error && <p role="status" className={styles.empty}>正在加载稿件…</p>}
    {loaded && !item && <p className={styles.empty}>找不到这张稿件。</p>}
    {item && archive && <div className="space-y-3">
      <ArtistStatus item={item} disconnected={!!retryRead} onPreview={(url,name) => setPreview({url,name})}/>
      {(item.effectUrl || item.psdUrl || item.comparisonUrl) && !item.drafts.some(draft => draft.version === item.currentDraftVersion) &&
        <section className={styles.files} aria-label={archiveFiles}><div className={styles.filesHead}><h3>{archiveFiles}</h3><div>
          {item.effectUrl && <FileAction action="view" onClick={() => setPreview({url:item.effectUrl!, name:"效果图", inspectTransparency:proposedHollow(item.checks) ?? item.hollow})} />}
          {item.effectDownload && <FileAction action="effect" href={item.effectDownload.url} download={item.effectDownload.name} />}
          {item.comparisonUrl && <FileAction action="comparison" onClick={() => setPreview({url:item.comparisonUrl!, name:"内部对比图"})} />}
          {item.psdUrl && <FileAction action="psd" href={item.psdUrl} download />}
        </div></div>{item.psdUrl && item.currentDraftVersion != null && <DispatchReviewPsdPreview item={item} version={item.currentDraftVersion}/>}</section>}
      <ReviewTimeline item={item} archive open={historyOpen} activeVersion={null} onOpen={setHistoryOpen} busy={false}
        onPreview={(url,name,inspectTransparency) => setPreview({url,name,inspectTransparency})}/>
    </div>}
    {archive && item && preview && <FeedbackImagePreview zoomable image={preview} renew={renew} close={() => setPreview(null)} />}
    {delivered && notice}
    {item && !archive && <ReviewDetail key={item.jobId} item={item} nextJob={nextJob} order={order} upload={upload} historyOpen={historyOpen} setHistoryOpen={setHistoryOpen} disconnected={!!retryRead} locked={locked || Boolean(newer)} busy={busy} reload={() => { setLocked(true); void load(); }} renew={renew} submit={submit}/>}
    {error && <div role="alert" className={styles.warning}>{error} <Button type="button" disabled={busy || loading} onClick={()=>void load(false,undefined,retryPin)}>重新加载</Button></div>}
    {newer && <div role="status" className={styles.warning}>
      有新的稿件状态，请刷新后审阅。 <Button type="button" disabled={busy || loading} onClick={()=>void load()}>查看最新稿件</Button>
    </div>}
    {!delivered && notice}
  </section>;
}
