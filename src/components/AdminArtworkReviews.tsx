'use client';

import { useUser } from '@/contexts/UserContext';
import FileAction from "@/components/ui/FileAction";
import DispatchReviewerControl from "@/components/DispatchReviewerControl";
import type { ReviewOwnership } from "@/lib/dispatchReviewer";
import { AccountAvatar, AccountIdentity, AccountName } from "@/components/AccountIdentity";
import type { AccountProfile } from "@/lib/accountIdentity";
import Button from "@/components/ui/Button";
import WorkspaceSelect from "./WorkspaceSelect";
import DispatchThumbnail from "./DispatchThumbnail";
import DispatchDraftFiles from "./DispatchDraftFiles";
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import OrderImageActions from './OrderImageActions';
import { useDispatchChatUnread, useNotificationInbox } from '@/lib/useDispatchChatUnread';
import DispatchAfterSaleDialog, { type ContactPoint } from './DispatchAfterSaleDialog';
import FeedbackImagePreview from './FeedbackImagePreview';
import DispatchReviewPsdPreview from './DispatchReviewPsdPreview';
import { ArtworkRevisionComposer, type ArtworkRevisionEntry } from './ArtworkRevisionTicket';
import { DispatchThumbnails } from './DispatchImageField';
import { dispatchDraftLabel } from '@/lib/dispatchDraftLabel';
import { workerStageLabel, type WorkerStage } from "@/lib/dispatchWorkerStage";
import styles from './AdminArtworkReviews.module.css';
import market from '@/app/market/Market.module.css';

import { dispatchFailure, isStorageInterruption } from '@/lib/dispatchFailure';

const endpoint = '/api/admin/dispatch-reviews';
const statusLabel = { closed:'已结案', review: '待审稿', intervention: '需人工介入', processing: '制作中', queued: '待制作', delivered: '已交付' };
type ImageDownload = { url: string; name: string };
type Issue = { nextStep:string; images:ImageDownload[] };
type ReviewFiles = {
  effectPreviewUrl?: string | null; effectUrl?: string | null; effectDownload?: ImageDownload | null; psdUrl?: string | null;
  comparisonUrl?: string | null; checks?: Record<string, unknown> | null;
};
type Draft = ReviewFiles & {
  flatApprovedAt?:string|null;
  reviewPoints?: {text:string; url?:string|null}[];
  version: number; round: number | null; fileVersion: number | null; label: string;
  source: 'worker' | 'artist' | 'replacement' | 'legacy'; createdAt: string | null;
  status: 'review' | 'returned' | 'approved' | 'superseded'; decidedAt: string | null; approvedBy?: string | null;
};
const draftStatuses = { review: '待审', returned: '已退回', approved: '已交付', superseded: '已替换' };

type ArtworkReview = ReviewFiles & {
  failureStage?:string|null;
  reviewOwnership:ReviewOwnership;
  orderStatus: string; customMaterial: string | null; deliveryHours: number; hollow?: boolean;
  sourceDownloads?: (ImageDownload | null)[];
  jobId: string; orderId: string; orderNumber: string; title: string; version: number;
  sourceImageUrl: string; sourceImageUrls?: string[]; sourcePreviewUrls?: (string | null)[]; material: string;
  round: number | null; currentDraftVersion: number | null; drafts: Draft[];
  notes?: string | null; deadline?: string | null; revisionNote?: string | null;
  decisions?: {version:number; selected:number; at:string; by:string|null; reviewerAccount?:AccountProfile}[];
  artist?: AccountProfile;
  queue?: {contactAt:string|null; stale:boolean}|null;
  worker?: {stage:WorkerStage|null; progressAt:string|null; contactAt:string; stale:boolean; quiet:boolean}|null;
  mode?: 'automation' | 'manual'; updatedAt?: string;
  issue?: Issue | null;
  failureHistory?: {issue?:Issue|null; version:number; round:number|null; reason:string; failedAt:string|null; action:'retry'|'revise'|'replace'|'reassign'; handledAt:string|null}[];
  workHistory?: ArtworkRevisionEntry[]; reviewHistory?: ArtworkRevisionEntry[]; reason?: string | null; status: keyof typeof statusLabel;
};
type Action = 'plate' | 'supplement' | 'approve' | 'retry' | 'revise' | 'replace';

function isActionable(item: ArtworkReview) {
  return item.status === 'review' || item.status === 'intervention';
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
  workflowVersion:'开工时彩绘流程版本', previousPsdSha256:'返修依据 PSD SHA-256', templateName:'订单模板', templateSha256:'模板文件 SHA-256',
  visualReview:'视觉核对', notes:'核验备注', layers:'图层', layerCount:'图层数', revisionRegions:'返修对照区域数', revisionException:'未能原位对照',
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
    return text ? (checkLabels[key] || key) + ' ' + text : '';
  }).filter(Boolean).join('，');
  return artistMessage(String(value));
}

function FileChecks({value}: {value?: ArtworkReview['checks']}) {
  if (!value) return <p className={styles.muted}>暂无文件核验记录</p>;
  const records: [string, string][] = [];
  if (typeof value.width === 'number' && typeof value.height === 'number') records.push(['画布', value.width + ' × ' + value.height + ' px']);
  if (typeof value.ppi === 'number') records.push(['分辨率', value.ppi + ' ppi']);
  if (typeof value.colorMode === 'string') records.push(['色彩模式', value.colorMode]);
  if (typeof value.bitDepth === 'number') records.push(['位深', value.bitDepth + ' 位']);
  if (typeof value.photoshopReopened === 'boolean') records.push(['Photoshop 复检', value.photoshopReopened ? '已重新打开' : '待核对']);
  if (typeof value.hollow === 'boolean') records.push(['镂空要求', value.hollow ? '镂空' : '实底']);
  if (value.resumedRender === true) records.push(['返修续作', '沿用上次分层文件，从 Photoshop 制版恢复']);
  if (typeof value.templateApplied === 'boolean') records.push(['套版', value.templateApplied ? (value.templateSha256 ? '基于订单模板制版' : '已匹配模板规格') : '未套版']);
  const layers = Array.isArray(value.layers) ? value.layers.filter((item): item is string => typeof item === 'string') : [];
  const layerCount = layers.length || (typeof value.layerCount === 'number' ? value.layerCount : 0);
  if (layerCount) records.push(['图层', layerCount + ' 层' + (layers.length ? ' · ' + layers.join(' / ') : '')]);
  const formatted = new Set(['flatStage','flatEffect','flatComparison','flatReviewer','flatVersion','flatApprovedAt','flatSha256','psdChecks','reviewPoints','resumedRender','generation','requiresVisualAttention','visualPassed','width','height','ppi','colorMode','bitDepth','photoshopReopened','hollow','templateApplied']);
  if (layerCount && Array.isArray(value.layers) && layers.length === value.layers.length) formatted.add('layers');
  if (layerCount) formatted.add('layerCount');
  for (const [key, detail] of Object.entries(value)) {
    if (formatted.has(key)) continue;
    const text = checkText(detail);
    if (text) records.push([checkLabels[key] || key,text]);
  }
  return records.length ? <dl className={styles.checks}>{records.map(([label, text], index) => <div key={index}><dt>{label}</dt><dd>{text}</dd></div>)}</dl>
    : <p className={styles.muted}>暂无文件核验记录</p>;
}

type TimelineEvent = {
  kind: 'draft' | 'return' | 'request' | 'approval' | 'failure' | 'handling';
  version: number; time: string | null; title: string; detail?: string; issue?:Issue|null; account?: AccountProfile; draft?: Draft; ticket?: ArtworkRevisionEntry;
};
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

function ArtistStatus({item, disconnected, onPreview}: {item:ArtworkReview; disconnected:boolean; onPreview:(url:string,name:string)=>void}) {
  const {worker, queue} = item;
  const retrying = worker?.stage === 'reconnecting' || worker?.stage === 'capacity_wait';
  let label = {closed:'工单已解决',intervention:'制作中断 · 待审核员处理',queued:'等待画师接手',processing:'正在制作',review:'已返稿 · 待审核',delivered:'已交付'}[item.status];
  let tone = {closed:'done',intervention:'error', review:'review', processing:'active', queued:'neutral', delivered:'done'}[item.status];
  if (item.mode === 'manual' && item.status === 'queued') label = '等待上传手改稿';
  const problem = item.status === 'intervention' && !item.issue ? dispatchFailure(item.reason,item.failureStage) : null;
  if (problem) label = problem.label;
  if (item.status === 'intervention' && item.issue) { label = '待回复画师'; tone = 'active'; }
  if (item.status === 'review' && item.checks?.flatStage === 'preview') label = '画面待确认';
  if (item.checks?.flatStage === 'approved' && ['processing','queued'].includes(item.status)) label = '画面已确认 · 等待制版';
  if (queue) {
    label = !queue.contactAt ? '等待画师首次连接'
      : queue.stale ? '近期未收到画师联系' : '画师在线，正在排队';
    tone = queue.stale ? 'waiting' : 'neutral';
  }
  if (worker) {
    label = worker.stale ? '画师联系中断 · 等待重新连接' : worker.stage ? workerStageLabel[worker.stage] : '已接单，等待画师上报制作阶段';
    tone = worker.stale ? 'error' : retrying ? 'waiting' : 'active';
  }
  if (disconnected) { label='网站连接中断，画师状态待更新'; tone='waiting'; }
  const contact = worker?.contactAt ?? queue?.contactAt;
  return <div className={styles.artistStatus} aria-label="画师状态">
    <AccountAvatar account={item.artist ?? {}} size={32}/>
    <div><div className={styles.statusLine}><strong><AccountName name={item.artist?.name || '画师'}/></strong><span data-tone={tone} aria-live="polite">{label}</span></div>
      {contact && <small>最近联系 {reviewDate.format(new Date(contact))}
        {worker?.progressAt && <>　{retrying ? '最近重试' : '最近制作进展'} {reviewDate.format(new Date(worker.progressAt))}</>}</small>}
      {worker?.stale && worker.stage && <small>上次上报 · {workerStageLabel[worker.stage]}</small>}
      {!disconnected && worker?.quiet && !worker.stale && !retrying && <small>画师仍在线，已有两分钟以上未上报新进展。</small>}
      {problem && <p className={styles.problem}>{problem.advice}</p>}
      {item.status === 'intervention' && item.issue && item.reason && <p className={styles.issueReason}>{artistMessage(item.reason)}</p>}
      {item.status === 'intervention' && item.issue && <IssueEvidence issue={item.issue} onPreview={onPreview}/>}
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
      /仍难辨|仍有|无法辨|难以辨|无法确认|看不清|待核|尚未|需.{0,24}(?:确认|复核|补拍|补图)|请审核员/.test(s)
    ).map(text => ({text, url:null}))
  );
  return {flagged, summary, points};
}

function DraftChecks({draft, onPreview}: {draft:Draft; onPreview:(url:string,name:string)=>void}) {
  const {flagged, summary, points} = draftFeedback(draft);
  if (!flagged && !summary) return null;
  // Sort a display copy only. Buyer contact images use the original point indexes.
  const priority = (text:string) => Number(/原文|文字|字形|标识|款式|目标款|白墨|半透|分版|冲突/.test(text));
  const pointRows = [...points].sort((a,b)=>priority(b.text)-priority(a.text)).map(point => <li key={points.indexOf(point)}>
    {point.url ? <Button type="button" onClick={()=>onPreview(point.url!,point.text)} aria-label={'查看局部图 · '+point.text}>
      <img loading="lazy" src={point.url} alt={point.text+'局部截图'} /><span>{point.text}</span>
    </Button> : <span>{point.text}</span>}
  </li>);
  return <div className={flagged ? styles.attention : undefined}>
    {flagged && <><strong>待核对{points.length ? ` · ${points.length} 处` : ''}</strong>
      {points.length ? <ul className={styles.reviewPoints}>{pointRows.slice(0,2)}</ul> : <p>{summary ? '请查看画师自检原文。' : '请对照原照和效果图核对。'}</p>}
      {points.length > 2 && <details className={styles.checkDetails}><summary>另有 {points.length - 2} 处待核对</summary>
        <ul className={styles.reviewPoints}>{pointRows.slice(2)}</ul></details>}
    </>}
    {summary && <details className={styles.checkDetails}><summary>自检原文</summary><p>{summary}</p></details>}
  </div>;
}

function ReviewTimeline({ item, busy, open, onOpen, onPreview, archive }: {
  item: ArtworkReview; archive?: boolean;
  open:boolean; onOpen:(open:boolean)=>void; busy: boolean; onPreview: (url: string, name: string) => void;
}) {
  const listRef=useRef<HTMLOListElement>(null);
  const following=useRef(true);
  const drafts = item.drafts ?? [];
  const events: TimelineEvent[] = [];
  for (const draft of drafts) {
    events.push({kind:'draft', version:draft.version, time:draft.createdAt, title:draft.checks?.flatStage === 'preview' ? draft.label+' · 画面预审' : draft.label, detail:draft.source === 'replacement' ? '人工替换文件' : draft.source === 'legacy' ? '历史存档' : '返稿', draft});
    if (!item.decisions && draft.status === 'approved' && !draft.flatApprovedAt) events.push({kind:'approval', version:draft.version, time:draft.decidedAt,
      title:'审核通过并交付', detail:[draft.approvedBy,draft.label].filter(Boolean).join(' · ')});
  }
  for (const decision of item.decisions ?? []) {
    const selected=drafts.find(d=>d.version===decision.selected);
    events.push({kind:'approval',version:decision.version,time:decision.at,title:'审核通过并交付',account:decision.reviewerAccount ?? (decision.by ? {name:decision.by} : undefined), detail:selected?.label});
  }
  for (const f of item.failureHistory ?? []) {
    events.push({kind:'failure', version:f.version, time:f.failedAt, title:`${dispatchDraftLabel(f.round)} · ${f.issue ? '等待审核员回复' : '制作中断'}`, detail:artistMessage(f.reason), issue:f.issue});
    if (f.action === 'retry') events.push({kind:'handling',version:f.version,time:f.handledAt,title:'审核员发起重试'});
  }
  if (item.status === 'intervention') events.push({kind:'failure',version:item.version,time:item.updatedAt ?? null,
    title:`${dispatchDraftLabel(item.round)} · ${item.issue ? '等待审核员回复' : '制作中断'}`, detail:item.reason ? artistMessage(item.reason) : undefined, issue:item.issue});
  for (const ticket of item.reviewHistory ?? []) {
    const target = drafts.find(d => d.version === ticket.draftVersion);
    events.push({kind:ticket.kind === 'plate' ? 'handling' : 'return', version:ticket.version, time:ticket.createdAt, title:ticket.kind === 'plate' ? '画面已确认，进入 PSD 分层' : target && ticket.kind!=='supplement' && ticket.kind!=='reassign' ? `退回修改 · ${target.label}` : '', ticket});
  }
  for (const ticket of item.workHistory ?? []) {
    events.push({kind:'request', version:ticket.version, time:ticket.createdAt, title:ticket.ticketNo ? `工单 #${ticket.ticketNo} 发起修稿` : '发起售后修稿',
      detail:(ticket.deliveryVersion ? '第 ' + ticket.deliveryVersion + ' 次公开返稿' : '首次交付'), ticket});
  }
  // Job versions order submissions and decisions even for archived files without timestamps.
  events.sort((a,b) => a.version - b.version);
  if (item.revisionNote && !(item.workHistory?.length || item.reviewHistory?.length)) {
    events.unshift({kind:'request',version:0,time:null,title:'修改要求',detail:item.revisionNote});
  }
  useEffect(()=>{
    const list=listRef.current;
    if (open && following.current && list) list.scrollTop=list.scrollHeight;
  },[open,events.length]);
  return <details open={open} className={styles.versions} onToggle={event=>{
    if (event.target !== event.currentTarget) return;
    onOpen(event.currentTarget.open);
    if (!event.currentTarget.open) return;
    const list=event.currentTarget.querySelector('ol');
    following.current=true;
    if (list) list.scrollTop=list.scrollHeight;
  }}>
    <summary><span>审核记录</span><small>{events.length} 条记录</small><i aria-hidden="true" /></summary>
    {!events.length && <p className={styles.muted}>暂无审核记录</p>}
    <ol aria-label="审稿时间线" tabIndex={0} ref={listRef} onScroll={e=>{
      const list=e.currentTarget;
      following.current=list.scrollHeight-list.scrollTop-list.clientHeight<24;
    }}>{events.map(event => {
      const {draft, ticket} = event;
      const current = !!draft && draft.version === item.currentDraftVersion;
      const earlierArtist = !!draft && item.reviewHistory?.some(change => change.kind === 'reassign' && change.version >= draft.version);
      return <li key={event.kind + event.version} data-current={current}>
        <div className={styles.eventHead}>
          {event.account && <AccountIdentity account={event.account}/>}
          {ticket && <AccountIdentity account={ticket.reviewerAccount ?? {name:ticket.reviewerName}}/>}
          {event.time ? <time dateTime={event.time}>{reviewDate.format(new Date(event.time))}</time> : <small>时间未记录</small>}
          {draft && <small>{draft.flatApprovedAt ? '画面已确认' : draft.version === item.currentDraftVersion && draft.status === 'review' ? '当前待审' : draftStatuses[draft.status]}</small>}
        </div>
        {draft ? <>
          <strong>{event.title}</strong>
          <div className={styles.draftLinks}>
            {draft.effectUrl && <FileAction action="view" disabled={busy} onClick={() => onPreview(draft.effectUrl!, draft.label + '效果图')} />}
            {archive && draft.effectDownload && <FileAction action="effect" href={draft.effectDownload.url} download={draft.effectDownload.name} />}
            {archive && draft.comparisonUrl && <FileAction action="comparison" onClick={() => onPreview(draft.comparisonUrl!, draft.label + '内部对比图')} />}
            {archive && draft.psdUrl && <FileAction action="psd" href={draft.psdUrl} download />}
            {draft.psdUrl && <DispatchReviewPsdPreview jobId={item.jobId} version={draft.version} compact />}
          </div>
        </> : event.title && <strong>{event.title}</strong>}
        {draft && (draft.source === 'worker' || draft.source === 'artist') ?
          <p className={styles.byline}><AccountIdentity account={(earlierArtist ? undefined : item.artist) ?? {name: earlierArtist ? '原接单画师' : '画师'}} size={20}/> · 返稿</p> :
          event.detail && <p>{event.detail}</p>}
        {event.issue && <IssueEvidence issue={event.issue} onPreview={onPreview}/>}
        {draft && <DraftChecks draft={draft} onPreview={onPreview}/>}
        {ticket?.artistCheck && <p>画师后续接单提醒 · {ticket.artistCheck}</p>}
        {ticket?.note && <p className={styles.eventNote}>{ticket.note}</p>}
        {!!ticket?.attachments.length && <DispatchThumbnails files={ticket.attachments} onPreview={onPreview}/>}
      </li>;
    })}</ol>
  </details>;
}

type TicketUpload = (file:File, folder:string)=>Promise<{name:string; url:string; size:number}>;

function ReviewDetail({item, upload, locked, busy, disconnected, historyOpen, setHistoryOpen, reload, submit}: {
  reload: () => void; upload?:TicketUpload; item: ArtworkReview; locked: boolean; busy: boolean; disconnected:boolean; historyOpen:boolean; setHistoryOpen:(value:boolean)=>void;
  submit: (item: ArtworkReview, action: Action, payload?: number | FormData) => Promise<boolean>;
}) {
  const [mode, setMode] = useState<'replace' | null>(null);

  const [choice,setChoice]=useState<{review:number; selected:number}|null>(null);
  const [ticketOpen, setTicketOpen] = useState(false);
  const [contactText,setContactText] = useState('');
  const {user} = useUser();
  const {markRendered} = useDispatchChatUnread(user?.id);
  function returnToReview() {
    setTicketOpen(false);
    reload();
  }
  const drafts = item.drafts ?? [];
  const draft = drafts.at(-1);
  const flatReview = item.status === 'review' && item.checks?.flatStage === 'preview';
  const stopped = item.status === 'intervention';
  const approvedFlat = item.checks?.flatStage === 'approved';
  const storageFailure = approvedFlat && item.mode === 'automation' && isStorageInterruption(item.reason);
  const problem = stopped && (!item.issue || storageFailure) ? dispatchFailure(item.reason,item.failureStage) : null;
  const files: ReviewFiles = draft ?? item;
  const selecting = choice?.review===item.version && item.status==='review';
  const selected = selecting ? drafts.find(d=>d.version===choice.selected) : null;
  const mayWrite = item.reviewOwnership?.canWrite === true;
  const canAct = mayWrite && isActionable(item);
  const contactPoints: ContactPoint[] = [];
  const imagePath = (source:string,index:number) => endpoint + '/contact-image?' + new URLSearchParams({
    job:item.jobId,version:String(item.version),source,index:String(index),
  });
  if (item.status === 'review' && draft && draft.version === item.currentDraftVersion) {
    const feedback = draftFeedback(draft);
    if (feedback.flagged) feedback.points.forEach((point,i) => contactPoints.push({
      text:point.text, preview:point.url ?? undefined, image:point.url ? imagePath('draft',i) : undefined,
    }));
  } else if (item.status === 'intervention' && item.issue) {
    for (const [i,image] of item.issue.images.entries()) {
      contactPoints.push({text:image.name, preview:image.url, image:imagePath('issue',i)});
    }
    if (!contactPoints.length) contactPoints.push({text:item.issue.nextStep});
  }
  const round = item.round == null ? null : dispatchDraftLabel(item.round);
  const [effect, setEffect] = useState<File | null>(null);
  const [psd, setPsd] = useState<File | null>(null);
  const [sourceIndex, setSourceIndex] = useState(0);
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null);
  const sources = Array.from(new Set([item.sourceImageUrl, ...(item.sourceImageUrls ?? [])].filter(Boolean)));
  const disabled = busy || locked;
  const revision = !!(item.round || item.revisionNote || item.reviewHistory?.some(entry => entry.kind !== 'reassign' && entry.kind !== 'plate'));
  const repairLabels = { queued: '等待返修', processing: '正在返修', intervention: '返修异常' } as const;
  const plateLabels = {queued:'等待 PSD 分层',processing:'正在制作 PSD',review:'待审 PSD'} as const;
  const status = flatReview ? '待审效果图'
    : item.checks?.flatStage === 'approved' && item.status in plateLabels ? plateLabels[item.status as keyof typeof plateLabels]
    : stopped ? item.issue ? '待回复画师' : approvedFlat ? '制版中断' : revision ? '返修中断' : '制作中断' : revision && item.status in repairLabels ? repairLabels[item.status as keyof typeof repairLabels] : statusLabel[item.status];
  function saveReplacement(event: FormEvent) {
    event.preventDefault();
    const form = new FormData();
    if (!approvedFlat && effect) form.set('effect', effect);
    if (psd) form.set('psd', psd);
    void submit(item, 'replace', form).then(ok=>{if(ok){setMode(null);setEffect(null);setPsd(null);}});
  }
  return <article className={styles.detail} aria-label="审稿详情">
    <header className={styles.detailHeader}>
      <div className={styles.meta}><span>订单号 {item.orderNumber}</span><span>{item.customMaterial || item.material}{item.hollow && ' · 镂空'}</span><span>{status}</span>{round && <span>{round}</span>}</div>
      <div className={styles.reviewTitle}><h2>{item.title}</h2>
        <Button variant="secondary" type="button" aria-haspopup="dialog" onClick={() => {setContactText('');setTicketOpen(true);}}>{mayWrite && upload ? '联系买家' : '查看买家工单'}</Button>
      </div>
      {item.reviewOwnership && <div>审核员 <DispatchReviewerControl orderId={item.orderId} title={item.title} state={item.reviewOwnership} onSaved={reload}/></div>}
      <p>交付时限 <time dateTime={item.deadline || undefined}>{displayDeadline(item)}</time> {urgency(item) && <strong className={styles.urgent}>{urgency(item)}</strong>}</p>
    </header>
    {stopped && <ArtistStatus item={item} disconnected={disconnected} onPreview={(url,name)=>setPreview({url,name})}/>}
    {item.notes && <p className={styles.note}><strong>订单备注</strong><span>{item.notes}</span></p>}
    <div className={styles.pair}>
      <figure>
        <figcaption>订单原照 {sources.length > 1 && <span>{sourceIndex + 1} / {sources.length}</span>}</figcaption>
        {sources[sourceIndex] ? <div className={`group relative ${styles.imageFrame}`}>
          <DispatchThumbnail className={market.checker} preview={item.sourcePreviewUrls?.[sourceIndex]} original={sources[sourceIndex]} alt="订单原照" />
          <OrderImageActions label="订单原照" download={item.sourceDownloads?.[sourceIndex] ?? null} onView={() => setPreview({ url: sources[sourceIndex], name: '订单原照' })} />
        </div> : <p>暂无原照</p>}
      </figure>
      <figure>
        <figcaption>{stopped && draft ? '上次效果图' : '最新效果图'}{draft && " · V"+draft.version}{item.status === 'delivered' && item.currentDraftVersion != null && item.currentDraftVersion !== draft?.version && "（已交付 V"+item.currentDraftVersion+"）"}</figcaption>
        {files.effectUrl ? <div className={`group relative ${styles.imageFrame}`}>
          <DispatchThumbnail className={market.checker} preview={files.effectPreviewUrl} original={files.effectUrl} alt="独立效果图" />
          <OrderImageActions label="独立效果图" effect download={files.effectDownload ?? null} onView={() => setPreview({ url: files.effectUrl!, name: '独立效果图' })} />
        </div> : <p>尚无效果图</p>}
      </figure>
    </div>
    {sources.length > 1 && <div className={styles.sourceTabs} aria-label="切换原照">{sources.map((url,i) => <Button type="button" key={url} aria-pressed={sourceIndex === i} onClick={()=>setSourceIndex(i)}>原照 {i+1}</Button>)}</div>}
    <section className={styles.files} aria-label="文件核验">
      <div className={styles.filesHead}><h3>{flatReview ? '画面预审' : '文件核验'}{draft && " · V"+draft.version}</h3><div>
        {files.comparisonUrl && (typeof files.checks?.revisionRegions === 'number'
          ? <Button type="button" variant="secondary" onClick={()=>setPreview({url:files.comparisonUrl!,name:'上版、本版和改动位置'})}>对照改动 · {files.checks.revisionRegions} 处</Button>
          : <FileAction action="comparison" onClick={() => setPreview({ url: files.comparisonUrl!, name: '内部对比图' })} />)}
        {files.psdUrl && <FileAction action="psd" href={files.psdUrl} download />}
      </div></div>
      {files.psdUrl && <DispatchReviewPsdPreview jobId={item.jobId} version={draft?.version ?? item.version}/>}
      <details className={styles.checkDetails}><summary>文件核验详情</summary><FileChecks value={files.checks}/></details>
    </section>
    <section aria-label="审稿与返修">
      {!stopped && <ArtistStatus item={item} disconnected={disconnected} onPreview={(url,name)=>setPreview({url,name})}/>}
      {mayWrite && problem && <div className={styles.actions}><Button variant="secondary" type="button" disabled={disabled || mode!==null}
        onClick={()=>void submit(item,'retry')}>{approvedFlat ? '保留确认稿，重试分层' : problem.retry}</Button></div>}
      {!historyOpen && item.status === 'review' && draft && draft.version === item.currentDraftVersion &&
        (draft.checks?.visualPassed === false || draft.checks?.requiresVisualAttention === true) &&
        <DraftChecks draft={draft} onPreview={(url,name)=>setPreview({url,name})}/>}
      <ReviewTimeline item={item} busy={busy} open={historyOpen} onOpen={setHistoryOpen} onPreview={(url,name) => setPreview({url,name})}/>
      {mayWrite && mode !== 'replace' && !['delivered','closed'].includes(item.status) && <ArtworkRevisionComposer chat quickReply={canAct && !problem} artistName={item.mode === "automation" ? item.artist?.name : undefined} disabled={disabled || selecting}
        requestPhoto={mayWrite && upload ? () => {setContactText('这张图有局部遮挡或细节不清，方便补充这些位置的清晰照片吗？');setTicketOpen(true);} : undefined}
        submitLabel={approvedFlat ? '改要求并重审画面' : !canAct ? '发送补充要求' : !stopped ? '退回修改' : item.issue ? '回复并继续制作' : '调整要求并重试'}
        submit={async data=>{
          const sent=await submit(item,canAct ? 'revise' : 'supplement',data);
          if (sent) setHistoryOpen(true);
          return sent;
        }}/>}
    </section>
    {ticketOpen && <DispatchAfterSaleDialog initialText={contactText} onMessagesRendered={markRendered} {...(mayWrite && upload && ["in_progress","delivered","completed"].includes(item.orderStatus) ?
      { readOnly:false as const, upload, contactPoints, onSent:()=>window.dispatchEvent(new Event("dispatchOrdersChanged")), onReview:returnToReview } : {readOnly:true as const})} order={{
      id:item.orderId, title:item.title, orderNumber:item.orderNumber, status:item.orderStatus, material:item.material,
      customMaterial:item.customMaterial, deliveryHours:item.deliveryHours, sourceImageUrl:item.sourceImageUrl,
    }} close={returnToReview}/>}
    {preview && <FeedbackImagePreview image={{...preview, inspectTransparency: !!item.hollow && drafts.some(d => d.effectUrl === preview.url)}} zoomable close={() => setPreview(null)} />}
    {canAct && <div className={styles.actions}>
      {flatReview && <Button variant="primary" type="button" disabled={disabled || !files.effectUrl || !files.comparisonUrl} onClick={()=>void submit(item,'plate')}>确认画面，开始 PSD 分层</Button>}
      {!flatReview && mode !== 'replace' && item.status === 'review' && draft?.status === 'review' && draft.version === item.currentDraftVersion && <Button variant="primary" type="button" disabled={disabled || !files.effectUrl || !files.psdUrl} aria-expanded={selecting} onClick={()=>setChoice({review:item.version,selected:draft.version})}>选择交付版本</Button>}
      {item.checks?.flatStage !== 'preview' && !(approvedFlat && stopped) && <Button variant="secondary" type="button" disabled={disabled || selecting} aria-expanded={mode === 'replace'} onClick={()=>setMode(mode === 'replace' ? null : 'replace')}>{mode === 'replace' ? '取消替换' : approvedFlat ? '替换 PSD' : '手工替换文件'}</Button>}
    </div>}
    {mayWrite && selected && <section className={styles.deliveryChoice} aria-label="选择交付稿件">
      <label>交付版本<WorkspaceSelect label="交付版本" autoFocus value={String(selected.version)} disabled={disabled}
        onChange={value => setChoice({review:item.version, selected:Number(value)})}
        options={[...drafts].reverse().filter(d => d.effectUrl && d.psdUrl).map(d => ({
          value: String(d.version),
          label: `V${d.version} · ${d.label}` + (d.version === item.currentDraftVersion ? ' · 最新稿' : '') + (d.status === 'returned' ? ' · 曾退回' : ''),
        }))} /></label>
      {selected.effectUrl && <Button type="button" onClick={()=>setPreview({url:selected.effectUrl!,name:selected.label+'交付预览'})}>
        <DispatchThumbnail className={market.checker} preview={selected.effectPreviewUrl} original={selected.effectUrl} alt={selected.label+'交付预览'}/></Button>}
      <DispatchReviewPsdPreview jobId={item.jobId} version={selected.version} compact/>
      <div className={styles.actions}><Button variant="secondary" type="button" disabled={busy} onClick={()=>setChoice(null)}>取消</Button>
        <Button variant="primary" type="button" disabled={disabled} onClick={()=>void submit(item,'approve',selected.version)}>确认交付 · V{selected.version}</Button></div>
    </section>}
    {canAct && mode === 'replace' && <form className={styles.form} onSubmit={saveReplacement}>
      <DispatchDraftFiles effect={effect} psd={psd} setEffect={setEffect} setPsd={setPsd} disabled={disabled} psdOnly={approvedFlat}/>
      <p className={styles.muted}>{approvedFlat ? '保留已确认的效果图，保存后重新审核 PSD。' : stopped ? '请上传效果图和 PSD，保存后可审阅新版本。' : '可单独替换一个文件，保存后需审阅新版本。'}</p>
      <Button variant="primary" type="submit" disabled={disabled || (!effect && !psd) || (approvedFlat && !psd) || (stopped && (!effect || !psd))}>{busy ? '正在上传并保存…' : '保存为新版本'}</Button>
    </form>}
  </article>;
}

export default function AdminArtworkReviews({jobId, upload, archive = false}: {jobId: string; upload?:TicketUpload; archive?: boolean}) {
  const [preview, setPreview] = useState<ImageDownload | null>(null);
  const [item, setItem] = useState<ArtworkReview | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [locked, setLocked] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [retryRead, setRetryRead] = useState(false);
  const {items: inbox} = useNotificationInbox();
  // Preserve an open markup or return form while preventing decisions on an older draft.
  const newer = item && inbox.find(event => event.artworkJobId === jobId && event.actionable &&
    event.artworkVersion !== undefined && event.artworkVersion > item.version);
  const previousStatus = useRef<ArtworkReview['status'] | null>(null);
  const revision = useRef<string | undefined>(undefined);
  const sequence = useRef(0);
  const mutating = useRef(false);
  const load = useCallback(async (poll = false) => {
    const seq = ++sequence.current;
    setLoading(true);
    let retryable = true;
    try {
      const known = poll ? revision.current : undefined;
      const response = await fetch(endpoint + '?job=' + encodeURIComponent(jobId) + (archive ? '&archive=1' : ''), {
        cache:'no-store', signal:AbortSignal.timeout(12000), headers:known ? {'x-review-revision':known} : undefined,
      });
      retryable = response.ok || response.status >= 500 || response.status === 429;
      if (response.status === 401 || response.status === 403) {
        if (seq === sequence.current) { setItem(null); setLoaded(false); }
        throw new Error('需要审稿权限，请检查当前登录账号。');
      }
      const body = await response.json();
      if (seq !== sequence.current) return;
      if (response.ok && known && body.revision === known && body.progress?.jobId === jobId) {
        const {worker, queue, updatedAt} = body.progress;
        setItem(old => old?.jobId === jobId ? {...old, worker, queue, updatedAt} : old);
        setError(''); setLocked(false); setRetryRead(false);
        return;
      }
      if (!response.ok || !Array.isArray(body.items)) throw new Error(body.message || '稿件读取失败，请重试。');
      const current: ArtworkReview | null = body.items.find((row: ArtworkReview) => row.jobId === jobId) ?? null;
      revision.current = current ? body.revision : undefined;
      if (current?.status === 'review' && (previousStatus.current === 'queued' || previousStatus.current === 'processing')) {
        const label = current.drafts?.find(draft => draft.version === current.currentDraftVersion)?.label || '稿件';
        setMessage(`${label}已就绪，请复审。`);
      }
      if (current?.status === 'intervention' && previousStatus.current !== current.status) setMessage('');
      previousStatus.current = current?.status ?? null;
      setItem(current);
      setLoaded(true); setError(''); setLocked(false); setRetryRead(false);
    } catch (err) {
      if (seq === sequence.current) {setRetryRead(retryable); setError(err instanceof TypeError || err instanceof DOMException ? '暂时无法连接网站，正在重试。' : err instanceof Error ? err.message : '稿件读取失败'); setLocked(true);}
    } finally { if (seq === sequence.current) setLoading(false); }
  }, [jobId, archive]);
  useEffect(() => {
    revision.current = undefined; previousStatus.current = null; setHistoryOpen(archive); setItem(null); setLoaded(false); setMessage('');
    void load();
    return () => { ++sequence.current; };
  }, [load, archive]);
  useEffect(() => {
    if (busy || loading || (!retryRead && (locked || !item || !['queued','processing'].includes(item.status)))) return;
    const refresh = () => { if (!document.hidden && !mutating.current) void load(!retryRead); };
    const timer = window.setInterval(refresh,5000);
    document.addEventListener('visibilitychange', refresh);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [busy, loading, item, locked, retryRead, load]);

  async function submit(item: ArtworkReview, action: Action, payload?: number | FormData) {
    if (mutating.current || locked || !item.reviewOwnership?.canWrite) return false;
    mutating.current = true; setBusy(true); setError(''); setMessage('');
    const multipart = payload instanceof FormData;
    if (multipart) {payload.set('action',action); payload.set('jobId',item.jobId); payload.set('version',String(item.version));}
    try {
      const response = await fetch(endpoint, {method:'POST', headers:multipart ? undefined : {'Content-Type':'application/json'},
        body:multipart ? payload : JSON.stringify({jobId:item.jobId,version:item.version,action,selectedVersion:payload})});
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.success) {
        if (response.status === 403) await load();
        if (response.status === 409) setLocked(true);
        throw new Error(result?.message || (response.status === 413 ? '上传文件合计超过服务器限制，本次未保存。' : '未收到保存确认，请重新加载并核对稿件版本。'));
      }
      const success = {supplement:'补充要求已保存，画师将在后续制作步骤读取。',approve:'稿件已交付，等待买家确认。', revise:item.status==='review' ? '已退回修改，返稿后会通知你。' : '要求已发送，画师将继续制作。', retry:'已重新加入制作队列。', replace:'已保存 V'+result.version+'。请核对新稿，再选择交付版本。'};
      setMessage(action === 'plate' ? '画面已确认，已安排 PSD 分层。' : success[action]);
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
  return <section aria-label="彩绘审稿" className={styles.root}>
    {!loaded && !error && <p role="status" className={styles.empty}>正在加载稿件…</p>}
    {loaded && !item && <p className={styles.empty}>找不到这张稿件。</p>}
    {item && archive && <div className="space-y-3">
      <ArtistStatus item={item} disconnected={retryRead} onPreview={(url,name) => setPreview({url,name})}/>
      {(item.effectUrl || item.psdUrl || item.comparisonUrl) && !item.drafts.some(draft => draft.version === item.currentDraftVersion) &&
        <section className={styles.files} aria-label="当前制作文件"><div className={styles.filesHead}><h3>当前制作文件</h3><div>
          {item.effectUrl && <FileAction action="view" onClick={() => setPreview({url:item.effectUrl!, name:"效果图"})} />}
          {item.effectDownload && <FileAction action="effect" href={item.effectDownload.url} download={item.effectDownload.name} />}
          {item.comparisonUrl && <FileAction action="comparison" onClick={() => setPreview({url:item.comparisonUrl!, name:"内部对比图"})} />}
          {item.psdUrl && <FileAction action="psd" href={item.psdUrl} download />}
        </div></div>{item.psdUrl && item.currentDraftVersion != null && <DispatchReviewPsdPreview jobId={item.jobId} version={item.currentDraftVersion}/>}</section>}
      <ReviewTimeline item={item} archive open={historyOpen} onOpen={setHistoryOpen} busy={false} onPreview={(url,name) => setPreview({url,name})}/>
    </div>}
    {archive && preview && <FeedbackImagePreview zoomable image={preview} close={() => setPreview(null)} />}
    {item && !archive && <ReviewDetail key={item.jobId} item={item} upload={upload} historyOpen={historyOpen} setHistoryOpen={setHistoryOpen} disconnected={retryRead} locked={locked || Boolean(newer)} busy={busy} reload={() => { setLocked(true); void load(); }} submit={submit}/>}
    {error && <div role="alert" className={styles.warning}>{error} <Button type="button" disabled={busy || loading} onClick={()=>void load()}>重新加载</Button></div>}
    {newer && <div role="status" className={styles.warning}>
      有新的稿件状态，请刷新后审阅。 <Button type="button" disabled={busy || loading} onClick={()=>void load()}>查看最新稿件</Button>
    </div>}
    {message && !newer && <p role="status" className={styles.success}>{message}</p>}
  </section>;
}
