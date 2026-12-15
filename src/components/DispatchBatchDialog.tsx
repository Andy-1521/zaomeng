"use client";

import { useEffect, useRef, useState } from 'react';
import { Layers, X, ZoomIn } from 'lucide-react';
import { useUser } from '@/contexts/UserContext';
import { quoteBatch, type BatchItem } from '@/lib/dispatchBatch';
import { formatDiamonds } from '@/lib/diamondWallet';
import { orderFormats } from '@/lib/dispatchTemplates';

type Photo = { id: string; imageUrl: string; thumbnailUrl?: string | null; pageTitle?: string | null };
type Line = BatchItem & { included: boolean; warning: string };
const field = 'min-w-0 rounded-lg border border-white/15 bg-black/25 px-2.5 py-2 text-sm text-white outline-none focus:border-violet-400';
const endpoint = '/api/dispatch/orders/batch';
const post = (body: string, signal: AbortSignal) => fetch(endpoint, {
  method: 'POST', headers: {'Content-Type': 'application/json'}, body, signal,
});

export default function DispatchBatchDialog({photos, onClose}: {photos: Photo[]; onClose: (done: boolean) => void}) {
  const {user, refreshUser} = useUser();
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef('');
  const busy = useRef(false);
  const [rows, setRows] = useState<Line[]>([]);
  const [hours, setHours] = useState(24);
  const [listing, setListing] = useState(false);
  const [material, setMaterial] = useState<string>(orderFormats[0]);
  const [message, setMessage] = useState('');
  const [check, setCheck] = useState(0);
  const [zoom, setZoom] = useState<Photo>();
  const [stage, setStage] = useState<'editing'|'sending'|'unknown'|'done'>('editing');
  const selected = rows.filter(row => row.included);
  const quote = quoteBatch(selected.length, hours, listing, {ordinaryCents: user?.ordinaryCents ?? 0, vipCents: user?.vipCents ?? 0});
  const invalid = selected.some(row => row.title.trim().length < 2);
  const close = () => {
    if (zoom) setZoom(undefined);
    else if (!busy.current) onClose(stage === 'done');
  };

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    let active = true;
    setMessage('');
    void (async () => {
      try {
        const response = await post(JSON.stringify({action:'check', items:photos.map(({id}) => ({id}))}), controller.signal);
        const result = await response.json();
        if (!active) return;
        if (!response.ok) return setMessage(result.message || '素材核对失败');
        setRows(photos.map(({id, pageTitle}, i) => {
          const first = result.duplicates[i];
          const warning = first >= 0 ? `与第 ${first+1} 张重复` : result.previous[i] ? '已下过单' : '';
          const name = pageTitle?.trim().replace(/_淘宝搜索$/, '') || '彩绘图案';
          return {id, title:`${name.slice(0,94)} ${i+1}`, hollow:false, note:'', included:!warning, warning};
        }));
      } catch { if (active) setMessage('无法核对图库，请检查网络后重试'); }
      finally { clearTimeout(timer); }
    })();
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [photos, check]);

  function edit(index: number, patch: Partial<Line>) {
    setRows(current => current.map((row,i) => i === index ? {...row, ...patch} : row));
    setMessage('');
  }

  async function submit() {
    if (busy.current || !selected.length || invalid || (!pending.current && !quote.affordable)) return;
    if (!pending.current) pending.current = JSON.stringify({
      requestId:crypto.randomUUID(), action:'publish', deliveryHours:hours, allowMarketListing:listing, material,
      total:quote.total, items:selected.map(({id,title,hollow,note,warning},i) => ({id,title,hollow,note,repeat:!!warning,expectedCents:quote.amounts[i]})),
    });
    busy.current = true;
    setStage('sending');
    setMessage('');
    try {
      const response = await post(pending.current, AbortSignal.timeout(30000));
      const result = await response.json();
      if (response.ok && result.success && result.count === selected.length) {
        setStage('done');
        window.dispatchEvent(new Event('dispatchOrdersChanged'));
        void refreshUser();
      } else if (response.status >= 400 && response.status < 500) {
        pending.current = '';
        setStage('editing');
        setMessage(result.message || '请核对订单后重新提交');
        void refreshUser();
      } else throw new Error();
    } catch {
      setStage('unknown');
      setMessage('提交结果待核实，请重试原批次或查看我的订单');
    } finally { busy.current = false; }
  }

  return <dialog ref={dialog} aria-labelledby="batch-title" onCancel={event => {event.preventDefault(); close();}}
    className="m-auto w-[min(760px,96vw)] max-w-none rounded-xl border border-white/15 bg-[#16161d] text-sm text-white shadow-2xl backdrop:bg-black/70 [color-scheme:dark]">
    <div className="flex max-h-[92dvh] flex-col">
      <header className="flex items-center gap-2 border-b border-white/10 px-4 py-3 sm:px-6">
        <Layers size={19} className="text-violet-300"/><h2 id="batch-title" className="text-lg font-semibold">批量下单</h2>
        <span className="text-xs text-white/60">每张图单独下单</span>
        <button className="ml-auto p-2" aria-label="关闭批量下单" disabled={stage==='sending'} onClick={close}><X size={18}/></button>
      </header>
      {stage === 'done' ? <section className="space-y-5 p-8 text-center">
        <p className="text-base">已发布 {selected.length} 笔订单，实付 {formatDiamonds(JSON.parse(pending.current).total)} 钻</p>
        <a href="/dispatch?view=mine" className="inline-block text-violet-300">查看我的订单</a>
      </section> : <>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6">
          <fieldset disabled={stage !== 'editing'} className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-white/10 py-4 text-white/80">
              <label>交期 <select className={field} value={hours} onChange={e=>setHours(Number(e.target.value))}>
                {[24,9,3].map(h=><option key={h} value={h}>{h} 小时</option>)}</select></label>
              <label>PSD 模板 <select className={field} value={material} onChange={e=>setMaterial(e.target.value)}>
                {orderFormats.map(name=><option key={name}>{name}</option>)}</select></label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={listing} onChange={e=>setListing(e.target.checked)}/>允许平台使用成品（每单省 0.5 钻）</label>
            </div>
            {!rows.length && <div className="py-8 text-center">{message ? <button onClick={()=>setCheck(n=>n+1)}>重新核对</button> : '正在核对图库素材…'}</div>}
            {rows.map((row,i) => {
              const photo=photos[i];
              return <div key={row.id} className="flex items-center gap-2 border-b border-white/10 py-3 last:border-0 sm:gap-4">
                <input className="size-4 shrink-0 accent-violet-500" type="checkbox" aria-label={`下单第 ${i+1} 张`} checked={row.included} onChange={e=>edit(i,{included:e.target.checked})}/>
                <button type="button" title="查看原图" onClick={()=>setZoom(photo)} className="relative size-16 shrink-0 overflow-hidden rounded-lg bg-black/30 sm:size-24">
                  <img src={photo.thumbnailUrl || photo.imageUrl} alt={`原图 ${i+1}`} className="size-full object-contain"/>
                  <ZoomIn size={20} className="absolute bottom-1 right-1 rounded bg-black/65 p-0.5"/>
                </button>
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <span className="text-white/60">第 {i+1} 张</span>
                    {row.warning && <span className="text-amber-300">{row.warning}{row.included ? '，再次下单' : '，已跳过'}</span>}
                    <label className="ml-auto flex items-center gap-1"><input type="checkbox" disabled={!row.included} checked={row.hollow} onChange={e=>edit(i,{hollow:e.target.checked})}/>镂空</label>
                    {row.included && <span className="text-violet-200">{formatDiamonds(quote.amounts[selected.indexOf(row)])} 钻</span>}
                  </div>
                  <div className="grid gap-2 sm:grid-cols-[2fr_3fr]">
                    <input className={field} disabled={!row.included} aria-label={`图案名称 ${i+1}`} maxLength={100} value={row.title} onChange={e=>edit(i,{title:e.target.value})}/>
                    <textarea rows={1} className={field} disabled={!row.included} aria-label={`备注 ${i+1}`} placeholder="备注（选填）" maxLength={2000} value={row.note} onChange={e=>edit(i,{note:e.target.value})}/>
                  </div>
                </div>
              </div>;
            })}
          </fieldset>
        </div>
        <footer className="border-t border-white/10 px-4 py-4 sm:px-6">
          <p role="status" className="text-sm text-amber-300">{message || (invalid ? '图案名称至少需要两个字' : !quote.affordable ? '钻石余额不足' : '')}</p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>已选 {selected.length} / {photos.length} 张</span>
            {stage === 'unknown' && <a href="/dispatch?view=mine" target="_blank" rel="noreferrer">我的订单</a>}
            <button onClick={submit} disabled={stage==='sending' || !selected.length || invalid || (!quote.affordable && stage!=='unknown')}
              className="rounded-lg bg-violet-600 px-4 py-2.5 font-medium text-white hover:bg-violet-500 disabled:opacity-45">
              {stage==='sending' ? '提交中…' : stage==='unknown' ? '重试原批次' : `确认发布 ${selected.length} 单，实付 ${formatDiamonds(quote.total)} 钻`}
            </button>
          </div>
        </footer>
      </>}
    </div>
    {zoom && <button className="absolute inset-0 flex size-full items-center justify-center bg-black/95 p-3" onClick={()=>setZoom(undefined)} aria-label="关闭原图">
      <img className="max-h-full max-w-full object-contain" alt="原图预览" src={zoom.imageUrl}/><X className="absolute right-3 top-3"/>
    </button>}
  </dialog>;
}
