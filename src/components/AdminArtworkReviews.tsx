'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import OrderImageActions from './OrderImageActions';
import { useNotificationInbox } from '@/lib/useDispatchChatUnread';
import DispatchAfterSaleDialog from './DispatchAfterSaleDialog';
import FeedbackImagePreview from './FeedbackImagePreview';
import DispatchReviewPsdPreview from './DispatchReviewPsdPreview';
import { ArtworkRevisionComposer, type ArtworkRevisionEntry } from './ArtworkRevisionTicket';
import { DispatchThumbnails } from './DispatchImageField';
import { dispatchDraftLabel } from '@/lib/dispatchDraftLabel';
import styles from './AdminArtworkReviews.module.css';

const endpoint = '/api/admin/dispatch-reviews';
const statusLabel = { review: '待审稿', intervention: '需人工介入', processing: '制作中', queued: '待制作', delivered: '已交付' };
type ImageDownload = { url: string; name: string };
type ReviewFiles = {
  effectUrl?: string | null; effectDownload?: ImageDownload | null; psdUrl?: string | null;
  comparisonUrl?: string | null; checks?: Record<string, unknown> | null;
};
type Draft = ReviewFiles & {
  version: number; round: number | null; fileVersion: number | null; label: string;
  source: 'worker' | 'artist' | 'replacement' | 'legacy'; createdAt: string | null;
  status: 'review' | 'returned' | 'approved' | 'superseded'; decidedAt: string | null; approvedBy?: string | null;
};
const draftStatuses = { review: '待审', returned: '已退回', approved: '已交付', superseded: '已替换' };

type ArtworkReview = ReviewFiles & {
  orderStatus: string; customMaterial: string | null; deliveryHours: number;
  sourceDownloads?: (ImageDownload | null)[];
  jobId: string; orderId: string; orderNumber: string; title: string; version: number;
  sourceImageUrl: string; sourceImageUrls?: string[]; material: string;
  round: number | null; currentDraftVersion: number | null; drafts: Draft[];
  notes?: string | null; deadline?: string | null; revisionNote?: string | null;
  mode?: 'automation' | 'manual'; updatedAt?: string;
  failureHistory?: {version:number; round:number|null; reason:string; failedAt:string|null; action:'retry'|'revise'|'replace'; handledAt:string|null}[];
  workHistory?: ArtworkRevisionEntry[]; reviewHistory?: ArtworkRevisionEntry[]; reason?: string | null; status: keyof typeof statusLabel;
};
type Action = 'approve' | 'retry' | 'revise' | 'replace';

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
  visualReview:'视觉核对', notes:'核验备注', layers:'图层', layerCount:'图层数',
};
function checkText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (Array.isArray(value)) return value.map(checkText).filter(Boolean).join('、');
  if (typeof value === 'object') return Object.entries(value).map(([key, detail]) => {
    const text = checkText(detail);
    return text ? (checkLabels[key] || key) + ' ' + text : '';
  }).filter(Boolean).join('，');
  return String(value);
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
  if (typeof value.templateApplied === 'boolean') records.push(['套版', value.templateApplied ? '已套版' : '未套版']);
  const layers = Array.isArray(value.layers) ? value.layers.filter((item): item is string => typeof item === 'string') : [];
  const layerCount = layers.length || (typeof value.layerCount === 'number' ? value.layerCount : 0);
  if (layerCount) records.push(['图层', layerCount + ' 层' + (layers.length ? ' · ' + layers.join(' / ') : '')]);
  const formatted = new Set(['generation','requiresVisualAttention','visualPassed','width','height','ppi','colorMode','bitDepth','photoshopReopened','hollow','templateApplied']);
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
  version: number; time: string | null; title: string; detail?: string; draft?: Draft; ticket?: ArtworkRevisionEntry;
};
const reviewDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

const sourcesByType = {worker:'AI 画师返稿', artist:'画师返稿', replacement:'人工替换文件', legacy:'历史存档'};

function ProductionFeedback({item, draft, onPreview, children}: {
  item:ArtworkReview; draft?:Draft; children?:ReactNode; onPreview:(url:string,name:string)=>void;
}) {
  const request = [...(item.reviewHistory ?? []), ...(item.workHistory ?? [])].sort((a,b)=>b.version-a.version)[0];
  const who = item.mode === 'manual' ? '画师' : 'AI 画师';
  const stopped = item.status === 'intervention';
  const current = item.status === 'review' || item.status === 'delivered';
  const actor = stopped ? '制作端检测' : item.status === 'queued' ? '制作队列' :
    current && draft ? sourcesByType[draft.source] : who;
  const outcome = {
    intervention:'制作中断 · 待审核员处理', queued:`等待${who}接手`,
    processing:`${who}制作中`, review:'已返稿 · 待审核员核对', delivered:'审核通过 · 已交付',
  }[item.status];
  const check = current && draft?.checks?.visualReview;
  const flagged = current && (draft?.checks?.visualPassed === false || draft?.checks?.requiresVisualAttention === true);
  const summary = typeof check === 'string' ? check : check && typeof check === 'object' && 'summary' in check && typeof check.summary === 'string' ? check.summary : '';
  return <section className={styles.feedback} aria-label="内部制作反馈">
    <div className={styles.feedbackHead}><h3>内部制作反馈</h3><strong data-state={item.status}>{outcome}</strong></div>
    {(request || item.revisionNote) && <div className={styles.feedbackRow}><span>审核员要求</span><div>
      {request && <small>{request.reviewerName} · {reviewDate.format(new Date(request.createdAt))}</small>}
      <p>{request ? request.note || '见标注图' : item.revisionNote}</p>
      {!!request?.attachments.length && <DispatchThumbnails files={request.attachments} onPreview={onPreview}/>}
    </div></div>}
    <div className={styles.feedbackRow}><span>{actor}</span><div>
      {item.updatedAt && <small><time dateTime={item.updatedAt}>{reviewDate.format(new Date(item.updatedAt))}</time></small>}
      <p>{stopped ? item.reason || '制作端报告异常' : item.status === 'queued' ? '任务已进入制作队列。' :
        item.status === 'processing' ? '已接手，等待提交效果图和 PSD。' : item.status === 'delivered' ? '该版本已通过人工审核。' :
        draft?.source === 'replacement' ? '替换文件已就绪，请核对本轮修改要求。' : '文件已提交，请核对效果图和 PSD 图层。'}</p>
      {stopped && <small>本轮未生成新稿。</small>}
      {(summary || flagged) && <details className={flagged ? styles.attention : styles.checkDetails}><summary>{flagged ? '自动核对发现疑点 · 查看待核对项' : '查看本稿自动核对意见'}</summary><p>{summary || '请核对原照、效果图和 PSD 图层。'}</p></details>}
    </div></div>
    {children}
  </section>;
}

function ReviewTimeline({ item, busy, onPreview }: {
  item: ArtworkReview;
  busy: boolean; onPreview: (url: string, name: string) => void;
}) {
  const drafts = item.drafts ?? [];
  const events: TimelineEvent[] = [];
  for (const draft of drafts) {
    events.push({kind:'draft', version:draft.version, time:draft.createdAt, title:draft.label, detail:sourcesByType[draft.source], draft});
    if (draft.status === 'approved') events.push({kind:'approval', version:draft.version, time:draft.decidedAt,
      title:'审核通过并交付', detail:[draft.approvedBy,draft.label].filter(Boolean).join(' · ')});
  }
  for (const f of item.failureHistory ?? []) {
    events.push({kind:'failure', version:f.version, time:f.failedAt, title:`${dispatchDraftLabel(f.round)} · 制作中断`, detail:f.reason});
    if (f.action === 'retry') events.push({kind:'handling',version:f.version,time:f.handledAt,title:'审核员发起重试'});
  }
  if (item.status === 'intervention') events.push({kind:'failure',version:item.version,time:item.updatedAt ?? null,
    title:`${dispatchDraftLabel(item.round)} · 制作中断`, detail:item.reason || undefined});
  for (const ticket of item.reviewHistory ?? []) {
    const target = drafts.find(d => d.version === ticket.draftVersion);
    events.push({kind:'return', version:ticket.version, time:ticket.createdAt, title:'退回修改',
      detail:[ticket.reviewerName,target?.label].filter(Boolean).join(' · '), ticket});
  }
  for (const ticket of item.workHistory ?? []) {
    events.push({kind:'request', version:ticket.version, time:ticket.createdAt, title:ticket.ticketNo ? `工单 #${ticket.ticketNo} 发起修稿` : '发起售后修稿',
      detail:ticket.reviewerName + ' · ' + (ticket.deliveryVersion ? '第 ' + ticket.deliveryVersion + ' 次公开返稿' : '首次交付'), ticket});
  }
  // Job versions order submissions and decisions even for archived files without timestamps.
  events.sort((a,b) => a.version - b.version);
  if (!events.length) return null;
  return <details className={styles.versions}>
    <summary><span>稿件记录</span><small>{events.length} 条记录</small><i aria-hidden="true" /></summary>
    <ol aria-label="审稿时间线">{events.map(event => {
      const {draft, ticket} = event;
      const current = !!draft && draft.version === item.currentDraftVersion;
      return <li key={event.kind + event.version} data-current={current}>
        <div className={styles.eventHead}>
          {event.time ? <time dateTime={event.time}>{reviewDate.format(new Date(event.time))}</time> : <small>时间未记录</small>}
          {draft && <small>{draft.version === item.currentDraftVersion && draft.status === 'review' ? '当前待审' : draftStatuses[draft.status]}</small>}
        </div>
        {draft ? <>
          <strong>{event.title}</strong>
          <div className={styles.draftLinks}>
            {draft.effectUrl && <button type="button" disabled={busy} onClick={() => onPreview(draft.effectUrl!, draft.label + '效果图')}>查看大图</button>}
            {draft.psdUrl && <DispatchReviewPsdPreview jobId={item.jobId} version={draft.version} compact />}
          </div>
        </> : <strong>{event.title}</strong>}
        {event.detail && <p>{event.detail}</p>}
        {ticket?.note && <p className={styles.eventNote}>{ticket.note}</p>}
        {!!ticket?.attachments.length && <DispatchThumbnails files={ticket.attachments} onPreview={onPreview}/>}
      </li>;
    })}</ol>
  </details>;
}

function ReviewDetail({item, locked, busy, submit}: {
  item: ArtworkReview; locked: boolean; busy: boolean;
  submit: (item: ArtworkReview, action: Action, payload?: string | FormData) => Promise<void>;
}) {
  const [mode, setMode] = useState<'revise' | 'replace' | null>(null);

  const [ticketOpen, setTicketOpen] = useState(false);
  const drafts = item.drafts ?? [];
  const draft = drafts.find(row => row.version === item.currentDraftVersion) ?? drafts.at(-1);
  const files: ReviewFiles = draft ?? item;
  const canAct = isActionable(item);
  const round = item.round == null ? null : item.round === 0 ? '初稿' : `第 ${item.round} 次修改`;
  const [effect, setEffect] = useState<File | null>(null);
  const [psd, setPsd] = useState<File | null>(null);
  const [sourceIndex, setSourceIndex] = useState(0);
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null);
  const sources = Array.from(new Set([item.sourceImageUrl, ...(item.sourceImageUrls ?? [])].filter(Boolean)));
  const disabled = busy || locked;
  const revision = !!(item.round || item.revisionNote || item.reviewHistory?.length);
  const repairLabels = { queued: '等待返修', processing: '正在返修', intervention: '返修异常' } as const;
  const status = revision && item.status in repairLabels ? repairLabels[item.status as keyof typeof repairLabels] : statusLabel[item.status];
  function saveReplacement(event: FormEvent) {
    event.preventDefault();
    const form = new FormData();
    if (effect) form.set('effect', effect);
    if (psd) form.set('psd', psd);
    void submit(item, 'replace', form);
  }
  return <article className={styles.detail} aria-label="审稿详情">
    <header className={styles.detailHeader}>
      <div className={styles.meta}><span>{item.orderNumber}</span><span>{item.material}</span><span>{status}</span>{round && <span>{round}</span>}</div>
      <div className={styles.reviewTitle}><h2>{item.title}</h2>
        <button type="button" aria-haspopup="dialog" onClick={() => setTicketOpen(true)}>查看买家工单</button>
      </div>
      <p>交付时限 <time dateTime={item.deadline || undefined}>{displayDeadline(item)}</time> {urgency(item) && <strong className={styles.urgent}>{urgency(item)}</strong>}</p>
    </header>
    <ProductionFeedback item={item} draft={draft} onPreview={(url,name)=>setPreview({url,name})}>
      {canAct && <div className={styles.actions}>
        <button className={item.status === 'intervention' ? styles.primary : undefined} type="button"
          disabled={disabled || mode === 'replace'} aria-expanded={mode === 'revise'}
          onClick={()=>setMode(mode === 'revise' ? null : 'revise')}>
          {mode === 'revise' ? '收起回复' : item.status === 'intervention' ? '回复并补充要求' : '退回修改'}
        </button>
        {item.status === 'intervention' && <button type="button" disabled={disabled || mode !== null}
          onClick={()=>void submit(item,'retry')}>按原要求重试</button>}
      </div>}
      {canAct && mode === 'revise' && <ArtworkRevisionComposer disabled={disabled}
        submitLabel={item.status === 'intervention' ? '发送并重新制作' : undefined}
        submit={data=>submit(item, 'revise', data)} />}
    </ProductionFeedback>
    {item.notes && <p className={styles.note}><strong>订单备注</strong><span>{item.notes}</span></p>}
    <div className={styles.pair}>
      <figure>
        <figcaption>订单原照 {sources.length > 1 && <span>{sourceIndex + 1} / {sources.length}</span>}</figcaption>
        {sources[sourceIndex] ? <div className={`group relative ${styles.imageFrame}`}>
          <img src={sources[sourceIndex]} alt="订单原照" />
          <OrderImageActions label="订单原照" download={item.sourceDownloads?.[sourceIndex] ?? null} onView={() => setPreview({ url: sources[sourceIndex], name: '订单原照' })} />
        </div> : <p>暂无原照</p>}
      </figure>
      <figure>
        <figcaption>{item.status === 'delivered' ? '最终交付效果图' : item.currentDraftVersion != null ? '本轮效果图' : files.effectUrl ? `上次留存效果图${draft ? ' · ' + draft.label : ''}` : '本轮效果图'}</figcaption>
        {files.effectUrl ? <div className={`group relative ${styles.imageFrame}`}>
          <img src={files.effectUrl} alt="独立效果图" />
          <OrderImageActions label="独立效果图" download={files.effectDownload ?? null} onView={() => setPreview({ url: files.effectUrl!, name: '独立效果图' })} />
        </div> : <p>尚无效果图</p>}
      </figure>
    </div>
    {sources.length > 1 && <div className={styles.sourceTabs} aria-label="切换原照">{sources.map((url,i) => <button type="button" key={url} aria-pressed={sourceIndex === i} onClick={()=>setSourceIndex(i)}>原照 {i+1}</button>)}</div>}
    <section className={styles.files} aria-label="文件核验">
      <div className={styles.filesHead}><h3>文件核验{!item.currentDraftVersion && draft && ` · ${draft.label}`}</h3><div>
        {files.comparisonUrl && <button type="button" className={styles.comparisonLink} onClick={() => setPreview({ url: files.comparisonUrl!, name: '内部对比图' })}>内部对比图</button>}
        {files.psdUrl && <a href={files.psdUrl} download>下载完整 PSD</a>}
      </div></div>
      {files.psdUrl && <DispatchReviewPsdPreview jobId={item.jobId} version={draft?.version ?? item.version}/>}
      <details className={styles.checkDetails}><summary>文件核验详情</summary><FileChecks value={files.checks}/></details>
    </section>
    <ReviewTimeline item={item} busy={busy} onPreview={(url,name) => setPreview({url,name})}/>
    {ticketOpen && <DispatchAfterSaleDialog readOnly order={{
      id:item.orderId, title:item.title, orderNumber:item.orderNumber, status:item.orderStatus, material:item.material,
      customMaterial:item.customMaterial, deliveryHours:item.deliveryHours, sourceImageUrl:item.sourceImageUrl,
    }} close={() => setTicketOpen(false)}/>}
    {preview && <FeedbackImagePreview image={preview} zoomable close={() => setPreview(null)} />}
    {canAct && <div className={styles.actions}>
      {item.status === 'review' && draft?.status === 'review' && draft.version === item.currentDraftVersion && <button className={styles.primary} type="button" disabled={disabled || !files.effectUrl || !files.psdUrl || mode !== null} onClick={()=>void submit(item,'approve')}>通过并交付</button>}
      <button type="button" disabled={disabled || mode === 'revise'} aria-expanded={mode === 'replace'} onClick={()=>setMode(mode === 'replace' ? null : 'replace')}>手工替换文件</button>
    </div>}
    {canAct && mode === 'replace' && <form className={styles.form} onSubmit={saveReplacement}>
      <label>效果图文件<input type="file" accept="image/png,image/jpeg,image/webp" onChange={event=>setEffect(event.target.files?.[0] ?? null)}/></label>
      <label>PSD 文件<input type="file" accept=".psd" onChange={event=>setPsd(event.target.files?.[0] ?? null)}/></label>
      <p className={styles.muted}>{item.status === 'intervention' ? '请上传效果图和 PSD，保存后可审阅新版本。' : '可单独替换一个文件，保存后需审阅新版本。'}</p>
      <button type="submit" disabled={disabled || (!effect && !psd) || (item.status === 'intervention' && (!effect || !psd))}>保存为新版本</button>
    </form>}
  </article>;
}

export default function AdminArtworkReviews({jobId}: {jobId: string}) {
  const [item, setItem] = useState<ArtworkReview | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [locked, setLocked] = useState(false);
  const {items: inbox} = useNotificationInbox();
  // Preserve an open markup or return form while preventing decisions on an older draft.
  const newer = item && inbox.find(event => event.artworkJobId === jobId && event.actionable &&
    event.artworkVersion !== undefined && event.artworkVersion > item.version);
  const previousStatus = useRef<ArtworkReview['status'] | null>(null);
  const sequence = useRef(0);
  const mutating = useRef(false);
  const load = useCallback(async () => {
    const seq = ++sequence.current;
    setLoading(true);
    try {
      const response = await fetch(endpoint + '?job=' + encodeURIComponent(jobId), {cache:'no-store'});
      const body = await response.json();
      if (!response.ok || !Array.isArray(body.items)) throw new Error(body.message || '稿件读取失败，请重试。');
      if (seq !== sequence.current) return;
      const current: ArtworkReview | null = body.items.find((row: ArtworkReview) => row.jobId === jobId) ?? null;
      if (current?.status === 'review' && (previousStatus.current === 'queued' || previousStatus.current === 'processing')) {
        const label = current.drafts?.find(draft => draft.version === current.currentDraftVersion)?.label || '稿件';
        setMessage(`${label}已就绪，请复审。`);
      }
      if (current?.status === 'intervention' && previousStatus.current !== current.status) setMessage('');
      previousStatus.current = current?.status ?? null;
      setItem(current);
      setLoaded(true); setError(''); setLocked(false);
    } catch (err) {
      if (seq === sequence.current) {setError(err instanceof Error ? err.message : '稿件读取失败'); setLocked(true);}
    } finally { if (seq === sequence.current) setLoading(false); }
  }, [jobId]);
  useEffect(() => {
    previousStatus.current = null; setItem(null); setLoaded(false); setMessage('');
    void load();
    return () => { ++sequence.current; };
  }, [load]);
  useEffect(() => {
    if (!item || !['queued','processing'].includes(item.status) || busy || locked) return;
    const timer = window.setInterval(()=>{ if (!document.hidden && !mutating.current) void load(); },5000);
    return ()=>window.clearInterval(timer);
  }, [busy, item, locked, load]);

  async function submit(item: ArtworkReview, action: Action, payload?: string | FormData) {
    if (mutating.current || loading || locked) return;
    mutating.current = true; setBusy(true); setError(''); setMessage('');
    const multipart = payload instanceof FormData;
    if (multipart) {payload.set('action',action); payload.set('jobId',item.jobId); payload.set('version',String(item.version));}
    try {
      const response = await fetch(endpoint, {method:'POST', headers:multipart ? undefined : {'Content-Type':'application/json'},
        body:multipart ? payload : JSON.stringify({jobId:item.jobId,version:item.version,action,note:payload})});
      const result = await response.json();
      if (!response.ok) {
        if (response.status === 409) setLocked(true);
        throw new Error(result.message || '审稿操作失败，请刷新后重试。');
      }
      const success = {approve:'稿件已交付，等待买家确认。', revise:'退回工单已提交，修改稿完成后会回到这里复审。', retry:'已重新加入制作队列。', replace:'新版本已保存，等待审稿。'};
      setMessage(success[action]);
      window.dispatchEvent(new Event('dispatchOrdersChanged'));
      await load();
    } catch (err) {setError(err instanceof Error ? err.message : '审稿操作失败，请刷新后重试。');}
    finally {mutating.current = false; setBusy(false);}
  }
  return <section aria-label="彩绘审稿" className={styles.root}>
    {error && <div role="alert" className={styles.warning}>{error} <button type="button" disabled={busy || loading} onClick={()=>void load()}>重新加载</button></div>}
    {newer && <div role="status" className={styles.warning}>
      有新的稿件状态，请刷新后审阅。 <button type="button" disabled={busy || loading} onClick={()=>void load()}>查看最新稿件</button>
    </div>}
    {message && !newer && <p role="status" className={styles.success}>{message}</p>}
    {!loaded && !error && <p role="status" className={styles.empty}>正在加载稿件…</p>}
    {loaded && !item && <p className={styles.empty}>找不到这张稿件。</p>}
    {item && <ReviewDetail key={item.jobId + ':' + item.version + ':' + item.status} item={item} locked={locked || loading || Boolean(newer)} busy={busy} submit={submit}/>}
  </section>;
}
