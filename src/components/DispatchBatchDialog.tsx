"use client";

import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { PageLink as Link } from '@/components/PageNavigation';
import { CircleCheck, RotateCcw, ZoomIn } from 'lucide-react';
import { useUser } from '@/contexts/UserContext';
import { quoteBatch, type BatchItem } from '@/lib/dispatchBatch';
import { dispatchPricing, formatDiamonds } from '@/lib/diamondWallet';
import { DeliveryTierField, ListingField, TemplateField, usePublishTemplate } from './DispatchPublishControls';
import DispatchPushSettings from './DispatchPushSettings';
import FormDialog, { FormDialogHeader } from './FormDialog';
import modal from './FormDialog.module.css';
import controls from './DispatchControls.module.css';
import Button from './ui/Button';
import CloseButton from './ui/CloseButton';
import DiamondAmount from './DiamondAmount';
import DiamondPaymentButton from './DiamondPaymentButton';
import DispatchThumbnail from './DispatchThumbnail';

type Photo = { id: string; imageUrl: string; thumbnailUrl?: string | null; pageTitle?: string | null };
type Line = Omit<BatchItem,'hollow'> & { hollow?: boolean; included: boolean; warning: string };
type BatchDraft = {
  rows: Line[]; hours: number; listing: boolean;
  sharedNote: string; sharedHollow: boolean; historyIncomplete: boolean;
  template: Pick<ReturnType<typeof usePublishTemplate>, 'enabled' | 'format' | 'custom' | 'error' | 'pendingDefault'>;
};
// Account key: current gallery selection. Ordered photo key: editable draft or exact retry.
export type BatchRetries = Map<string, { photos: Photo[]; draft?: BatchDraft; pending?: {body:string; total:number} }>;
export const batchKey = (userId:string | undefined, photos:Photo[] = []) => JSON.stringify([userId, ...photos.map(photo => photo.id)]);
const unknownMessage = '提交结果待核实，请重试原批次。';
const field = 'zaomeng-input w-full min-w-0 rounded-lg px-3 py-2 text-base sm:text-sm';
const endpoint = '/api/dispatch/orders/batch';
const post = (body: string, signal: AbortSignal) => fetch(endpoint, {
  method: 'POST', headers: {'Content-Type': 'application/json'}, body, signal,
});

export default function DispatchBatchDialog({photos, retries, onClose}: {
  photos: Photo[]; retries: [BatchRetries, Dispatch<SetStateAction<BatchRetries>>]; onClose: (done: boolean) => void;
}) {
  const {user, refreshUser} = useUser();
  // Keep notes in the mounted page, never in browser storage.
  const [saved, setSaved] = retries;
  const key = batchKey(user?.id, photos);
  const [entry] = useState(() => saved.get(key));
  const initial = entry?.draft;
  const retry = entry?.pending;
  const pending = useRef(retry?.body ?? '');
  const discarded = useRef(false);
  const busy = useRef(false);
  const [rows, setRows] = useState<Line[]>(retry ? initial?.rows ?? [] : []);
  const [hours, setHours] = useState(initial?.hours ?? 24);
  const [listing, setListing] = useState(initial?.listing ?? false);
  const [sharedNote, setSharedNote] = useState(initial?.sharedNote ?? '');
  const [sharedHollow, setSharedHollow] = useState(initial?.sharedHollow ?? false);
  const template = usePublishTemplate(initial?.template);
  const {uploading} = template;
  const {custom:templateCustom, enabled:templateEnabled, error:templateError, format:templateFormat, pendingDefault} = template;
  const [message, setMessage] = useState(retry ? unknownMessage : '');
  const [submittedTotal, setSubmittedTotal] = useState<number | undefined>(retry?.total);
  const [check, setCheck] = useState(0);
  const [confirmReset, setConfirmReset] = useState(false);
  const [restoreRows, setRestoreRows] = useState(initial?.rows);
  const [historyIncomplete, setHistoryIncomplete] = useState(initial?.historyIncomplete ?? false);
  const [zoom, setZoom] = useState<Photo>();
  const [stage, setStage] = useState<'editing'|'sending'|'unknown'|'done'>(retry ? 'unknown' : 'editing');
  const receiptTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (stage === 'done') receiptTitle.current?.focus();
  }, [stage]);
  const selected = rows.filter(row => row.included);
  const balance = {ordinaryCents: user?.ordinaryCents ?? 0, vipCents: user?.vipCents ?? 0};
  const quote = quoteBatch(selected.length, hours, listing, balance);
  const savings = Math.abs(quoteBatch(selected.length, hours, !listing, balance).total - quote.total);
  const price = dispatchPricing(hours, listing);
  const vipCount = quote.amounts.filter(amount => amount === price.vip).length;
  const locked = stage !== 'editing' || uploading;
  const invalid = selected.some(row => row.title.trim().length < 2);
  const close = () => {
    if (zoom) setZoom(undefined);
    else if (!busy.current && !uploading) onClose(stage === 'done');
  };

  const snapshot = useCallback((): BatchDraft => {
    return {rows:rows.length ? rows : restoreRows ?? [], hours, listing, sharedNote, sharedHollow, historyIncomplete,
      template:{enabled:templateEnabled, format:templateFormat, custom:templateCustom, error:templateError, pendingDefault}};
  }, [historyIncomplete, hours, listing, restoreRows, rows, sharedHollow, sharedNote, templateCustom, templateEnabled, templateError, templateFormat, pendingDefault]);
  useEffect(() => {
    if (stage === 'editing' && (rows.length || hours !== 24 || listing || sharedNote || sharedHollow || templateCustom || templateError)) discarded.current = false;
  }, [hours, listing, rows, sharedHollow, sharedNote, stage, templateCustom, templateError]);
  useEffect(() => {
    if (discarded.current || stage !== 'editing' || busy.current || uploading || !rows.length) return;
    const draft = snapshot();
    setSaved(previous => {
      const current = previous.get(key);
      if (current?.draft && JSON.stringify(current.draft) === JSON.stringify(draft) && current.photos === photos) return previous;
      return new Map(previous).set(key, {photos, draft});
    });
  }, [hours, historyIncomplete, key, listing, photos, rows, setSaved, sharedHollow, sharedNote, snapshot, stage, uploading]);

  function reset() {
    discarded.current = true;
    template.reset(); setHours(24); setListing(false); setSharedNote(''); setSharedHollow(false);
    setRestoreRows(undefined); setRows([]); setHistoryIncomplete(false); setMessage('');
    setConfirmReset(false); setCheck(value=>value+1);
    setSaved(previous => { const next = new Map(previous); next.delete(key); return next; });
  }

  useEffect(() => {
    if (retry && !check) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    let active = true;
    void (async () => {
      try {
        const response = await post(JSON.stringify({action:'check', items:photos.map(({id}) => ({id}))}), controller.signal);
        const result = await response.json();
        if (!active) return;
        if (!response.ok) return setMessage(result.message || '素材核对失败');
        setHistoryIncomplete(!!result.historyIncomplete);
        setRows(photos.map(({id, pageTitle}, i) => {
          const first = result.duplicates[i];
          const warning = [first >= 0 && `与第 ${first+1} 张重复`, result.previous[i] && '已下过单'].filter(Boolean).join('，');
          const previous = restoreRows?.[i];
          if (previous?.id === id) return {...previous, warning, included:previous.included && (!warning || warning === previous.warning)};
          const name = pageTitle?.trim().replace(/_淘宝搜索$/, '') || '彩绘图案';
          return {id, title:`${name.slice(0,94)} ${i+1}`, note:'', included:!warning, warning};
        }));
      } catch { if (active) setMessage('无法核对图库，请检查网络后重试'); }
      finally { clearTimeout(timer); }
    })();
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [photos, check, retry, restoreRows]);

  function edit(index: number, patch: Partial<Line>) {
    setRows(current => current.map((row,i) => i === index ? {...row, ...patch} : row));
    setMessage('');
  }

  async function submit() {
    if (busy.current || !selected.length || invalid || (!pending.current && (template.blocked || !quote.affordable))) return;
    if (!pending.current) pending.current = JSON.stringify({
      requestId:crypto.randomUUID(), action:'publish', deliveryHours:hours, allowMarketListing:listing, ...template.selection,
      total:quote.total, items:selected.map(({id,title,hollow,note,warning},i) => ({id,title,
        hollow:hollow ?? sharedHollow, note:note.trim() || sharedNote.trim(), repeat:!!warning,expectedCents:quote.amounts[i]})),
    });
    const body = pending.current;
    busy.current = true;
    setSubmittedTotal(payable);
    setStage('sending');
    setMessage('');
    try {
      const response = await post(body, AbortSignal.timeout(30000));
      const result = await response.json();
      if (response.ok && result.success && result.count === selected.length) {
        setStage('done');
        window.dispatchEvent(new Event('dispatchOrdersChanged'));
        void refreshUser();
      } else if (response.status >= 400 && response.status < 500) {
        pending.current = '';
        setSubmittedTotal(undefined);
        setStage('editing');
        setMessage(result.message || '请核对订单后重新提交');
        const draft = snapshot();
        setSaved(previous => new Map(previous).set(key, {photos, draft}));
        void refreshUser();
      } else throw new Error();
      if (response.ok) setSaved(previous => {
        const stored = previous.get(key);
        if (stored?.pending && stored.pending.body !== body) return previous;
        const next = new Map(previous);
        next.delete(key);
        next.delete(batchKey(user?.id));
        return next;
      });
    } catch {
      const draft = snapshot();
      setSaved(previous => new Map(previous).set(key, {photos, draft, pending:{body, total:payable}}));
      setStage('unknown');
      setMessage(unknownMessage);
    } finally { busy.current = false; }
  }

  const action = stage === 'unknown' ? '重试原批次' : `确认下单 ${selected.length} 单`;
  const payable = submittedTotal ?? quote.total;
  const status = message || (invalid ? '图案名称至少需要两个字' : !quote.affordable ? '钻石余额不足' : '');
  if (stage === 'done') return <FormDialog titleId="batch-title" close={close}
    className={`${controls.scope} ${modal.panel} ${modal.workspace} w-[min(380px,calc(100%-24px))] text-sm`}>
    <CloseButton className="absolute right-2 top-2" aria-label="关闭批量下单" onClick={close}/>
    <div className="flex flex-col items-center px-5 py-6 text-center">
      <CircleCheck size={34} strokeWidth={1.7} className="text-emerald-300" aria-hidden/>
      <h2 id="batch-title" ref={receiptTitle} tabIndex={-1} className="mt-3 text-lg font-semibold outline-none">已发布 {selected.length} 笔订单</h2>
      <p className="mt-1 flex items-center gap-1.5 text-sm tabular-nums"><span className="text-white/60">实付</span><DiamondAmount cents={payable}/></p>
      <Link href="/dispatch?view=mine" className="zaomeng-primary-button mt-5 min-h-9 px-5 text-[13px]">查看我的订单</Link>
    </div>
    {user && <DispatchPushSettings key={user.id} accountId={user.id} placement="receipt"/>}
  </FormDialog>;

  return <FormDialog titleId="batch-title" close={close} className={`${controls.scope} ${modal.panel} ${modal.publish} flex w-[calc(100%-1.5rem)] max-w-3xl flex-col text-sm`}>
      <FormDialogHeader title="图库批量下单" titleId="batch-title" close={close}
        closeLabel="关闭批量下单" disabled={stage === 'sending' || uploading} actions={!locked && (confirmReset ? <>
          <Button type="button" variant="danger" size="compact" onClick={reset}>确认清空</Button>
          <Button type="button" variant="secondary" size="compact" onClick={()=>setConfirmReset(false)}>取消</Button>
        </> : <Button type="button" variant="icon" className="size-9 text-white/65" title="清空草稿" aria-label="清空草稿" onClick={()=>setConfirmReset(true)}><RotateCcw size={17}/></Button>)}/>
        <div className={`${modal.body} px-[var(--dialog-inset)]`}>
          <fieldset disabled={locked} className="min-w-0">
            <div className="grid min-w-0 grid-cols-1 items-start gap-2 border-b border-white/10 py-3">
              <DeliveryTierField hours={hours} onChange={setHours} />
              <TemplateField template={template} images={photos.filter((_,i)=>rows[i]?.included).map(p=>p.imageUrl)} disabled={locked}/>
              <div>
                <div className="flex items-center justify-between text-sm">
                  <label htmlFor="batch-note">统一备注</label>
                  <label className="flex min-h-10 cursor-pointer items-center gap-2 text-xs"><input className="size-4" type="checkbox" checked={sharedHollow} onChange={e=>setSharedHollow(e.target.checked)}/>统一镂空</label>
                </div>
                <textarea id="batch-note" rows={2} className={`${field} resize-y`} placeholder="所有订单通用的临摹要求（选填）" maxLength={2000} value={sharedNote} onChange={e=>setSharedNote(e.target.value)}/>
              </div>
            </div>
            {!rows.length ? <div className="py-8 text-center text-white/65">
              {message ? <Button variant="secondary" onClick={() => { setMessage(''); setCheck(n => n + 1); }}>重新核对</Button> : '正在核对图库素材…'}
            </div> : <div className="flex items-center justify-between gap-2 pt-4 pb-1 text-xs text-white/60">
              <h3 className="font-medium text-white/85">订单明细</h3>
              <span>已选 {selected.length} / {photos.length} 张 · 一图一单</span>
            </div>}
            {historyIncomplete && <p role="status" className="pt-2 text-xs text-amber-200">部分历史图片未能比对，请核对是否重复下单。</p>}
            {rows.map((row,i) => {
              const photo=photos[i];
              return <div key={row.id} className="flex items-center gap-2 border-b border-white/10 py-3 last:border-0 sm:gap-3">
                <label className="-mx-1 flex min-h-10 shrink-0 cursor-pointer items-center px-1">
                  <input className="size-4 cursor-pointer accent-violet-400" type="checkbox" aria-label={`下单第 ${i+1} 张`} checked={row.included} onChange={e=>edit(i,{included:e.target.checked})}/>
                </label>
                <Button type="button" title="查看原图" aria-label={`查看原图 ${i+1}`} onClick={() => setZoom(photo)}
                  className={`relative shrink-0 overflow-hidden rounded-lg border border-white/10 bg-black/25 hover:border-white/35 ${row.included ? 'h-20 w-14 sm:w-20' : 'h-11 w-14 sm:w-20'}`}>
                  <DispatchThumbnail preview={photo.thumbnailUrl} original={photo.imageUrl} alt={`原图 ${i+1}`} className="size-full object-contain"/>
                  <ZoomIn size={20} className="absolute bottom-1 right-1 rounded bg-black/65 p-0.5"/>
                </Button>
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <span className="text-white/60">第 {i+1} 张</span>
                    {row.warning && <span className="text-amber-200/90">{row.warning}{row.included && '，再次下单'}</span>}
                    {row.included ? <>
                      <div className="ml-auto flex items-center gap-2">
                      {(row.hollow !== undefined || row.note) && <Button type="button" variant="icon" className="size-8" title="恢复统一要求" aria-label={`第 ${i+1} 张恢复统一要求`} onClick={()=>edit(i,{hollow:undefined,note:''})}><RotateCcw size={14}/></Button>}
                      <label className="flex min-h-8 cursor-pointer items-center gap-1.5 text-white/80">
                        <input type="checkbox" aria-label={`第 ${i+1} 张镂空`} className="size-4 cursor-pointer" checked={row.hollow ?? sharedHollow} onChange={e=>edit(i,{hollow:e.target.checked===sharedHollow ? undefined : e.target.checked})}/>镂空
                      </label>
                      </div>
                    </> : <span className="ml-auto text-white/50">已跳过</span>}
                  </div>
                  {row.included && <div className="grid gap-2 sm:grid-cols-[2fr_3fr]">
                    <input className={field} aria-label={`图案名称 ${i+1}`} placeholder="图案名称（必填）" required minLength={2} aria-invalid={row.title.trim().length < 2} maxLength={100} value={row.title} onChange={e=>edit(i,{title:e.target.value})}/>
                    <textarea rows={1} className={`${field} min-h-[38px] resize-y`} aria-label={`备注 ${i+1}`} placeholder={sharedNote.trim() ? '沿用统一备注' : '单独备注（选填）'} maxLength={2000} value={row.note} onChange={e=>edit(i,{note:e.target.value})}/>
                  </div>}
                </div>
              </div>;
            })}
          </fieldset>
        </div>
        <footer className={`${modal.footer} flex-wrap justify-end`}>
          {status && <p role="status" className="w-full text-xs text-amber-200">{status}
            {stage === 'unknown' && <a href="/dispatch?view=mine" className="ml-2 underline" target="_blank" rel="noreferrer">查看我的订单</a>}
          </p>}
          <ListingField checked={listing} onChange={setListing} disabled={locked} savings={savings} />
          <DiamondPaymentButton payable={payable} listPrice={price.list * selected.length} vipLabel="优惠" actionText={action}
            partialVipCount={vipCount < selected.length ? vipCount : undefined} label={`${action}，实付 ${formatDiamonds(payable)} 钻`}
            pendingLabel={stage === 'sending' ? '提交中…' : undefined} onClick={submit}
            disabled={!selected.length || invalid || (stage !== 'unknown' && (template.blocked || !quote.affordable))} />
        </footer>
      {zoom && <FormDialog titleId="batch-image-title" close={close} className={`${modal.panel} ${modal.workspace} flex w-[min(95vw,900px)] flex-col`}>
        <FormDialogHeader title="原图预览" titleId="batch-image-title" close={close} closeLabel="关闭原图" />
        <DispatchThumbnail className="min-h-0 object-contain" alt="原图预览" original={zoom.imageUrl} />
      </FormDialog>}
  </FormDialog>;
}
