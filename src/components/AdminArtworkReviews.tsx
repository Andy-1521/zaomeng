'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import AdminArtworkSettings from './AdminArtworkSettings';
import styles from './AdminArtworkReviews.module.css';

const endpoint = '/api/admin/dispatch-reviews';
const statusLabel = { review: '待审稿', intervention: '需人工介入', processing: '制作中', queued: '待制作', delivered: '已交付' };
type ArtworkReview = {
  jobId: string; orderId: string; orderNumber: string; title: string; version: number;
  sourceImageUrl: string; sourceImageUrls?: string[]; effectUrl?: string | null;
  psdUrl?: string | null; comparisonUrl?: string | null; material: string;
  notes?: string | null; deadline?: string | null; revisionNote?: string | null;
  reason?: string | null; checks?: Record<string, unknown> | null; status: keyof typeof statusLabel;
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

function orderQueue(rows: ArtworkReview[]) {
  return [...rows].sort((a,b) =>
    Number(isActionable(b)) - Number(isActionable(a))
    || Number(a.status === 'delivered') - Number(b.status === 'delivered')
    || deadlineTime(a) - deadlineTime(b)
    || a.orderNumber.localeCompare(b.orderNumber));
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
  const formatted = new Set(['width','height','ppi','colorMode','bitDepth','photoshopReopened','hollow','templateApplied']);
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

function ReviewDetail({item, locked, busy, submit}: {
  item: ArtworkReview; locked: boolean; busy: boolean;
  submit: (item: ArtworkReview, action: Action, payload?: string | FormData) => Promise<void>;
}) {
  const [mode, setMode] = useState<'revise' | 'replace' | null>(null);
  const [note, setNote] = useState('');
  const [effect, setEffect] = useState<File | null>(null);
  const [psd, setPsd] = useState<File | null>(null);
  const [sourceIndex, setSourceIndex] = useState(0);
  const sources = Array.from(new Set([item.sourceImageUrl, ...(item.sourceImageUrls ?? [])].filter(Boolean)));
  const disabled = busy || locked;
  function saveReplacement(event: FormEvent) {
    event.preventDefault();
    const form = new FormData();
    if (effect) form.set('effect', effect);
    if (psd) form.set('psd', psd);
    void submit(item, 'replace', form);
  }
  return <article className={styles.detail} aria-label="审稿详情">
    <header className={styles.detailHeader}>
      <div className={styles.meta}><span>{item.orderNumber}</span><span>{item.material}</span><span>{item.version ? 'V' + item.version : '尚无稿件'}</span></div>
      <h2>{item.title}</h2>
      <p>交付时限 <time dateTime={item.deadline || undefined}>{displayDeadline(item)}</time> {urgency(item) && <strong className={styles.urgent}>{urgency(item)}</strong>}</p>
    </header>
    {item.reason && item.status === 'intervention' && <p className={styles.warning}><strong>介入原因</strong> {item.reason}</p>}
    {item.notes && <p className={styles.note}><strong>订单备注</strong><span>{item.notes}</span></p>}
    {item.revisionNote && <p className={styles.note}><strong>修改要求</strong><span>{item.revisionNote}</span></p>}
    <div className={styles.pair}>
      <figure>
        <figcaption>订单原照 {sources.length > 1 && <span>{sourceIndex + 1} / {sources.length}</span>}</figcaption>
        {sources[sourceIndex] ? <a href={sources[sourceIndex]} target="_blank" rel="noreferrer" aria-label="查看完整原照"><img src={sources[sourceIndex]} alt="订单原照" /></a> : <p>暂无原照</p>}
      </figure>
      <figure>
        <figcaption>独立效果图</figcaption>
        {item.effectUrl ? <a href={item.effectUrl} target="_blank" rel="noreferrer" aria-label="查看完整效果图"><img src={item.effectUrl} alt="独立效果图" /></a> : <p>尚无效果图</p>}
      </figure>
    </div>
    {sources.length > 1 && <div className={styles.sourceTabs} aria-label="切换原照">{sources.map((url,i) => <button type="button" key={url} aria-pressed={sourceIndex === i} onClick={()=>setSourceIndex(i)}>原照 {i+1}</button>)}</div>}
    <section className={styles.files} aria-label="文件核验">
      <div className={styles.filesHead}><h3>文件核验</h3><div>
        {item.comparisonUrl && <a href={item.comparisonUrl} target="_blank" rel="noreferrer">内部对比图 ↗</a>}
        {item.psdUrl && <a href={item.psdUrl} download>下载完整 PSD</a>}
      </div></div>
      <FileChecks value={item.checks}/>
    </section>
    {isActionable(item) && <div className={styles.actions}>
      {item.status === 'review' && <>
        <button className={styles.primary} type="button" disabled={disabled || !item.effectUrl || !item.psdUrl || mode !== null} onClick={()=>void submit(item,'approve')}>通过并交付 V{item.version}</button>
        <button disabled={disabled} aria-expanded={mode === 'revise'} type="button" onClick={()=>setMode(mode === 'revise' ? null : 'revise')}>退回修改</button>
      </>}
      {item.status === 'intervention' && <button type="button" disabled={disabled || mode !== null} onClick={()=>void submit(item,'retry')}>重新制作</button>}
      <button type="button" disabled={disabled} aria-expanded={mode === 'replace'} onClick={()=>setMode(mode === 'replace' ? null : 'replace')}>手工替换文件</button>
    </div>}
    {mode === 'revise' && <form className={styles.form} onSubmit={event=>{event.preventDefault(); void submit(item,'revise',note.trim());}}>
      <label>修改要求<textarea value={note} rows={3} maxLength={2000} required onChange={event=>setNote(event.target.value)}/></label>
      <button type="submit" disabled={disabled || !note.trim()}>提交修改要求</button>
    </form>}
    {mode === 'replace' && <form className={styles.form} onSubmit={saveReplacement}>
      <label>效果图文件<input type="file" accept="image/png,image/jpeg,image/webp" onChange={event=>setEffect(event.target.files?.[0] ?? null)}/></label>
      <label>PSD 文件<input type="file" accept=".psd" onChange={event=>setPsd(event.target.files?.[0] ?? null)}/></label>
      <p className={styles.muted}>{item.status === 'intervention' ? '请上传效果图和 PSD，保存后可审阅新版本。' : '可单独替换一个文件，保存后需审阅新版本。'}</p>
      <button type="submit" disabled={disabled || (!effect && !psd) || (item.status === 'intervention' && (!effect || !psd))}>保存为新版本</button>
    </form>}
  </article>;
}

export default function AdminArtworkReviews() {
  const [items, setItems] = useState<ArtworkReview[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [locked, setLocked] = useState(false);
  const sequence = useRef(0);
  const mutating = useRef(false);
  const [filter, setFilter] = useState<'all' | 'review' | 'intervention'>('all');
  const filtered = items.filter(row => filter === 'all' || row.status === filter);
  const missingJob = loaded && !!selectedId && !items.some(row => row.jobId === selectedId);
  const selected = missingJob ? undefined : filtered.find(row=>row.jobId === selectedId) ?? filtered[0];
  const load = useCallback(async () => {
    const seq = ++sequence.current;
    setLoading(true);
    try {
      const response = await fetch(endpoint, {cache:'no-store'});
      const body = await response.json();
      if (!response.ok || !Array.isArray(body.items)) throw new Error(body.message || '审稿队列读取失败，请刷新重试。');
      if (seq !== sequence.current) return;
      setItems(orderQueue(body.items)); setLoaded(true); setError(''); setLocked(false);
    } catch (err) {
      if (seq === sequence.current) {setError(err instanceof Error ? err.message : '审稿队列读取失败'); setLocked(true);}
    } finally { if (seq === sequence.current) setLoading(false); }
  }, []);
  useEffect(() => {
    setSelectedId(new URLSearchParams(window.location.search).get('job') || '');
    void load();
    return () => { ++sequence.current; };
  }, [load]);
  // Keep the draft in front of the reviewer stable until they explicitly refresh or act on it.
  useEffect(() => {
    if (!loaded || busy || locked || (selected && isActionable(selected))) return;
    const timer = window.setInterval(()=>{ if (!document.hidden && !mutating.current) void load(); },30000);
    return ()=>window.clearInterval(timer);
  }, [busy, loaded, locked, selected, load]);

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
      const success = {approve:'稿件已交付，等待买家确认。', revise:'修改要求已提交。', retry:'已重新加入制作队列。', replace:'新版本已保存，等待审稿。'};
      setMessage(success[action]);
      window.dispatchEvent(new Event('dispatchOrdersChanged'));
      await load();
    } catch (err) {setError(err instanceof Error ? err.message : '审稿操作失败，请刷新后重试。');}
    finally {mutating.current = false; setBusy(false);}
  }
  function select(item: ArtworkReview) {
    setSelectedId(item.jobId); setMessage('');
    const url = new URL(window.location.href);
    url.searchParams.set('job',item.jobId);
    window.history.replaceState(null,'',url);
  }
  const filters = [['all','全部'],['review','待审稿'],['intervention','需介入']] as const;
  return <section aria-label="彩绘审稿" className={styles.root}>
    <AdminArtworkSettings/>
    <div className={styles.toolbar}><div className={styles.filters}>
      {filters.map(([key,label])=><button key={key} type="button" disabled={busy} aria-pressed={filter === key}
        onClick={()=>{setFilter(key); setMessage('');}}>{label} <span>{key === 'all' ? items.length : items.filter(i=>i.status === key).length}</span></button>)}
    </div><button className={styles.refresh} type="button" disabled={loading || busy} onClick={()=>void load()}>刷新队列</button></div>
    {error && <p role="alert" className={styles.warning}>{error}</p>}
    {message && <p role="status" className={styles.success}>{message}</p>}
    {!loaded && !error && <p role="status" className={styles.empty}>正在加载审稿队列…</p>}
    {loaded && !filtered.length && <p className={styles.empty}>{filter === 'all' ? '暂无彩绘审稿任务' : '当前筛选下暂无任务'}</p>}
    {missingJob && <p role="status" className={styles.warning}>该稿件已不在审稿队列中。</p>}
    {filtered.length > 0 && <div className={styles.layout}>
      <nav className={styles.queue} aria-label="稿件队列">
        {filtered.map(item=><button type="button" key={item.jobId} disabled={busy || loading} aria-current={selected?.jobId === item.jobId || undefined} onClick={()=>select(item)}>
          <span className={styles.rowMeta}>{item.orderNumber}<span data-status={item.status}>{statusLabel[item.status]}</span></span>
          <strong>{item.title}</strong><span className={styles.rowTime}>{urgency(item) && <b>{urgency(item)} · </b>}{displayDeadline(item)}</span>
        </button>)}
      </nav>
      {selected && <ReviewDetail key={selected.jobId + ':' + selected.version + ':' + selected.status} item={selected} locked={locked || loading} busy={busy} submit={submit}/>}
    </div>}
  </section>;
}
