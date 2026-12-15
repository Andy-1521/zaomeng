"use client";

import { useEffect, useRef, useState } from 'react';
import { PageLink as Link } from '@/components/PageNavigation';
import { Layers, ZoomIn } from 'lucide-react';
import { useUser } from '@/contexts/UserContext';
import { quoteBatch, type BatchItem } from '@/lib/dispatchBatch';
import { dispatchPricing, formatDiamonds } from '@/lib/diamondWallet';
import { orderFormats } from '@/lib/dispatchTemplates';
import { DeliveryTierField, ListingField, TemplateField } from './DispatchPublishControls';
import DispatchMaterialTemplate, { uploadDispatchTemplate } from './DispatchMaterialTemplate';
import FormDialog, { FormDialogHeader } from './FormDialog';
import modal from './FormDialog.module.css';
import Button from './ui/Button';
import DiamondAmount from './DiamondAmount';
import DiamondPaymentButton from './DiamondPaymentButton';

type Photo = { id: string; imageUrl: string; thumbnailUrl?: string | null; pageTitle?: string | null };
type Line = BatchItem & { included: boolean; warning: string };
const field = 'zaomeng-input w-full min-w-0 rounded-lg px-3 py-2 text-sm';
const endpoint = '/api/dispatch/orders/batch';
const post = (body: string, signal: AbortSignal) => fetch(endpoint, {
  method: 'POST', headers: {'Content-Type': 'application/json'}, body, signal,
});

export default function DispatchBatchDialog({photos, onClose}: {photos: Photo[]; onClose: (done: boolean) => void}) {
  const {user, refreshUser} = useUser();
  const pending = useRef('');
  const busy = useRef(false);
  const [rows, setRows] = useState<Line[]>([]);
  const [hours, setHours] = useState(24);
  const [listing, setListing] = useState(false);
  const [material, setMaterial] = useState<string>(orderFormats[0]);
  const [template, setTemplate] = useState<{key:string;name:string}>();
  const [uploading, setUploading] = useState(false);
  const custom = material === '自定义';
  const [message, setMessage] = useState('');
  const [check, setCheck] = useState(0);
  const [historyIncomplete, setHistoryIncomplete] = useState(false);
  const [zoom, setZoom] = useState<Photo>();
  const [stage, setStage] = useState<'editing'|'sending'|'unknown'|'done'>('editing');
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
        setHistoryIncomplete(!!result.historyIncomplete);
        setRows(photos.map(({id, pageTitle}, i) => {
          const first = result.duplicates[i];
          const warning = [first >= 0 && `与第 ${first+1} 张重复`, result.previous[i] && '已下过单'].filter(Boolean).join('，');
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

  async function upload(file: File) {
    if (locked) return;
    setUploading(true);
    setMessage('');
    try { setTemplate(await uploadDispatchTemplate(file)); }
    catch (error) {
      setTemplate(undefined);
      setMessage(error instanceof Error ? error.message : '请重新上传 PSD');
    } finally { setUploading(false); }
  }

  async function submit() {
    if (busy.current || uploading || (custom && !template) || !selected.length || invalid || (!pending.current && !quote.affordable)) return;
    if (!pending.current) pending.current = JSON.stringify({
      requestId:crypto.randomUUID(), action:'publish', deliveryHours:hours, allowMarketListing:listing, material,
      materialTemplate:custom ? template : undefined,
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

  const action = stage === 'unknown' ? '重试原批次' : `确认发布 ${selected.length} 单`;
  const status = message || (invalid ? '图案名称至少需要两个字' : !quote.affordable ? '钻石余额不足' : '');
  return <FormDialog titleId="batch-title" close={close} className={`${modal.panel} ${modal.publish} flex w-[calc(100%-1.5rem)] max-w-3xl flex-col text-sm`}>
      <FormDialogHeader title="批量下单" titleId="batch-title" icon={<Layers size={20} />} close={close}
        closeLabel="关闭批量下单" disabled={stage === 'sending' || uploading} />
      {stage === 'done' ? <section className="space-y-5 p-8 text-center">
        <p className="text-base">已发布 {selected.length} 笔订单，实付 <DiamondAmount cents={JSON.parse(pending.current).total} /></p>
        <Link href="/dispatch?view=mine" className={`${modal.primary} zaomeng-primary-button`}>查看我的订单</Link>
      </section> : <>
        <div className={`${modal.body} px-[var(--dialog-inset)]`}>
          <fieldset disabled={locked} className="min-w-0">
            <div className="grid gap-4 border-b border-white/10 py-4 sm:grid-cols-2">
              <TemplateField allowCustom value={material} onChange={value => {setMaterial(value);setMessage('');}} disabled={locked} />
              <DeliveryTierField hours={hours} onChange={setHours} />
              {custom && <div className="min-w-0 space-y-2 sm:col-span-2">
                <p className="text-xs text-white/65">本批次共用 PSD</p>
                <DispatchMaterialTemplate images={photos.filter((_,i)=>rows[i]?.included).map(p=>p.imageUrl)}
                  material={material} value={template ?? {none:true}} busy={locked} onUpload={upload}
                  onPreview={(imageUrl,title)=>setZoom({imageUrl,id:'template',pageTitle:title})}/>
              </div>}
            </div>
            {!rows.length ? <div className="py-8 text-center text-white/65">
              {message ? <Button variant="secondary" onClick={() => setCheck(n => n + 1)}>重新核对</Button> : '正在核对图库素材…'}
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
                  <img src={photo.thumbnailUrl || photo.imageUrl} alt={`原图 ${i+1}`} className="size-full object-contain"/>
                  <ZoomIn size={20} className="absolute bottom-1 right-1 rounded bg-black/65 p-0.5"/>
                </Button>
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <span className="text-white/60">第 {i+1} 张</span>
                    {row.warning && <span className="text-amber-200/90">{row.warning}{row.included && '，再次下单'}</span>}
                    {row.included ? <>
                      <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-white/80">
                        <input type="checkbox" className="size-4 cursor-pointer accent-violet-400" checked={row.hollow} onChange={e=>edit(i,{hollow:e.target.checked})}/>镂空
                      </label>
                      <DiamondAmount cents={quote.amounts[selected.indexOf(row)]} />
                    </> : <span className="ml-auto text-white/50">已跳过</span>}
                  </div>
                  {row.included && <div className="grid gap-2 sm:grid-cols-[2fr_3fr]">
                    <input className={field} aria-label={`图案名称 ${i+1}`} placeholder="图案名称（必填）" required minLength={2} aria-invalid={row.title.trim().length < 2} maxLength={100} value={row.title} onChange={e=>edit(i,{title:e.target.value})}/>
                    <textarea rows={1} className={`${field} min-h-[38px] resize-y`} aria-label={`备注 ${i+1}`} placeholder="备注（选填）" maxLength={2000} value={row.note} onChange={e=>edit(i,{note:e.target.value})}/>
                  </div>}
                </div>
              </div>;
            })}
          </fieldset>
        </div>
        <footer className={`${modal.footer} flex-wrap justify-end`}>
          {status && <p role="status" className="w-full text-xs text-amber-200">{status}
            {stage === 'unknown' && <a href="/dispatch?view=mine" className="ml-2 underline" target="_blank" rel="noreferrer">我的订单</a>}
          </p>}
          <ListingField checked={listing} onChange={setListing} disabled={locked} savings={savings} />
          <Button variant="secondary" type="button" onClick={close} disabled={stage === 'sending' || uploading} className="min-h-[38px] px-4">取消</Button>
          <DiamondPaymentButton payable={quote.total} listPrice={price.list * selected.length} actionText={action}
            partialVipCount={vipCount < selected.length ? vipCount : undefined} label={`${action}，实付 ${formatDiamonds(quote.total)} 钻`}
            pendingLabel={stage === 'sending' ? '提交中…' : undefined} onClick={submit}
            disabled={uploading || (custom && !template) || !selected.length || invalid || (!quote.affordable && stage !== 'unknown')} />
        </footer>
      </>}
      {zoom && <FormDialog titleId="batch-image-title" close={close} className={`${modal.panel} flex w-[min(95vw,900px)] flex-col`}>
        <FormDialogHeader title="原图预览" titleId="batch-image-title" close={close} closeLabel="关闭原图" />
        <img className="min-h-0 object-contain" alt="原图预览" src={zoom.imageUrl} />
      </FormDialog>}
  </FormDialog>;
}
