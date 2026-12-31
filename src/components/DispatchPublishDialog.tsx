"use client";

import { useEffect, useRef, useState } from 'react';
import { PencilLine, RotateCcw, Trash2, Upload, ZoomIn } from 'lucide-react';
import { useUser } from '@/contexts/UserContext';
import { dispatchPricing, formatDiamonds, quoteDiamonds } from '@/lib/diamondWallet';
import { DISPATCH_SOURCE_FOLDER, DISPATCH_ATTACHMENT_FOLDER, MAX_DISPATCH_SOURCE_BYTES, MAX_DISPATCH_ATTACHMENT_BYTES } from '@/lib/dispatchPublishImages';
import { showToast } from '@/lib/toast';
import { toUserFacingErrorMessage } from '@/lib/userFacingError';
import { DeliveryTierField, ListingField, TemplateField, usePublishTemplate } from './DispatchPublishControls';
import DiamondPaymentButton from './DiamondPaymentButton';
import DispatchImageField from './DispatchImageField';
import DispatchThumbnail from './DispatchThumbnail';
import FeedbackImagePreview from './FeedbackImagePreview';
import FormDialog, { FormDialogHeader } from './FormDialog';
import modal from './FormDialog.module.css';
import styles from './DispatchPublishControls.module.css';
import Button from './ui/Button';

type Attachment = {name:string; url:string; size:number};
type Props = {
  open:boolean; close:()=>void; onPublished:()=>void; initialImage:string|null; initialName:string|null;
  upload:(file:File,folder:string)=>Promise<Attachment>;
};

function titleFor(name:string) {
  const title = name.replace(/\.(png|webp|jpe?g)$/i,'').replace(/_淘宝搜索$/,'').trim().slice(0,100);
  return title.length >= 2 ? title : '临摹图案';
}

export default function DispatchPublishDialog({open, close, onPublished, initialImage, initialName, upload}: Props) {
  const {user, refreshUser} = useUser();
  const template = usePublishTemplate(undefined, open && !!user);
  const [photo,setPhoto] = useState<Attachment>();
  const [sourceError,setSourceError] = useState('');
  const [title,setTitle] = useState('');
  const [hours,setHours] = useState(24);
  const [note,setNote] = useState('');
  const [attachments,setAttachments] = useState<Attachment[]>([]);
  const [hollow,setHollow] = useState(false);
  const [listing,setListing] = useState(true);
  const [preview,setPreview] = useState<{url:string;name:string}>();
  const [confirmReset,setConfirmReset] = useState(false);
  const [uploading,setUploading] = useState(false);
  const [sending,setSending] = useState(false);
  const [error,setError] = useState('');
  const [retryAmount,setRetryAmount] = useState<number>();
  const uncertain = retryAmount !== undefined;
  const inFlight = useRef(false);
  const pending = useRef('');
  const picker = useRef<HTMLInputElement>(null);
  const busy = uploading || sending || template.uploading;
  const locked = busy || uncertain;
  useEffect(()=>{
    if (initialImage && !pending.current) {
      const name = initialName || '图库素材';
      setPhoto({name,url:initialImage,size:0}); setTitle(titleFor(name)); setSourceError('');
    }
  },[initialImage,initialName]);
  if (!open || !user) return null;
  const price = dispatchPricing(hours,listing);
  const walletReady = user.ordinaryCents != null && user.vipCents != null;
  const alternate = dispatchPricing(hours,!listing);
  const quoteFor = (rate: typeof price) => quoteDiamonds(rate.list,user.ordinaryCents ?? 0,user.vipCents ?? 0,true,rate.vip);
  const quote = quoteFor(price);
  const savings = Math.abs(quoteFor(alternate).payable-quote.payable);
  const invalidTitle = !!photo && title.trim().length < 2;
  const disabled = busy || template.blocked || !photo || !!sourceError || invalidTitle || (!uncertain && (!walletReady || !quote.affordable));
  const changedTemplate = (template.custom?.key ?? null) !== (template.library?.defaultKey ?? null);
  const dirty = photo || sourceError || note || attachments.length || hours !== 24 || hollow || !listing || !template.enabled || changedTemplate || template.error || template.format !== '通用';
  function reset(newOrder = false) {
    template.reset(newOrder); setTitle(''); setPhoto(undefined); setSourceError(''); setAttachments([]); setNote(''); setHours(24); setHollow(false);
    setListing(true); setError(''); setConfirmReset(false); setRetryAmount(undefined); pending.current='';
  }
  function dismiss() { if (!busy) { setPreview(undefined); setConfirmReset(false); close(); } }
  async function uploadFiles(files:File[], main:boolean) {
    if (inFlight.current || locked || !files.length) return;
    if (main && files.length!==1) return setSourceError('单笔订单只能上传一张原图');
    if (!main && attachments.length+files.length>3) return setError('最多上传 3 张备注附图');
    const max = main ? MAX_DISPATCH_SOURCE_BYTES : MAX_DISPATCH_ATTACHMENT_BYTES;
    if (files.some(f=>!f.size || f.size>max || !(main ? /^image\/(png|jpeg|webp)$/i : /^image\//).test(f.type))) {
      if (main) return setSourceError(`请选择 ${max/1024/1024} MB 内的 PNG、JPG 或 WebP 原图`);
      return setError(`请选择 ${max/1024/1024} MB 内的图片`);
    }
    setError(''); setUploading(true); inFlight.current=true;
    try {
      const results = await Promise.allSettled(files.map(file=>upload(file,main ? DISPATCH_SOURCE_FOLDER : DISPATCH_ATTACHMENT_FOLDER)));
      const valid = results.flatMap(r=>r.status==='fulfilled' ? [r.value] : []);
      if (main) {
        if (!valid.length) return setSourceError(photo ? '原图替换失败，请重新上传' : '原图上传失败，请重新上传');
        if (!photo || title===titleFor(photo.name)) setTitle(titleFor(valid[0].name));
        setPhoto(valid[0]); setSourceError('');
      } else {
        setAttachments(a=>[...a,...valid]);
        if (valid.length!==files.length) setError(`${files.length-valid.length} 张附图上传失败，请重新选择`);
      }
    } finally { inFlight.current=false; setUploading(false); }
  }
  async function submit() {
    if (disabled || !photo || inFlight.current) return;
    setError(''); setSending(true); inFlight.current=true;
    // Retain the request ID and the exact quote if the response is lost.
    pending.current ||= JSON.stringify({requestId:crypto.randomUUID(), expectedCents:quote.payable, title:title.trim(),
      sourceImageUrls:[photo.url], ...template.selection, hollow, note, noteAttachments:attachments,
      deliveryHours:hours, allowMarketListing:listing});
    try {
      const response = await fetch('/api/dispatch/orders',{method:'POST',credentials:'include',
        headers:{'Content-Type':'application/json'},body:pending.current,signal:AbortSignal.timeout(30000)});
      const result = await response.json().catch(()=>null);
      if (response.status>=400 && response.status<500) {
        pending.current=''; setRetryAmount(undefined); void refreshUser();
        return setError(toUserFacingErrorMessage(result?.message || '', '请核对订单后重试'));
      }
      if (!response.ok || !result?.success) throw new Error();
      reset(true); void refreshUser(); window.dispatchEvent(new Event('dispatchOrdersChanged'));
      close(); onPublished(); showToast('需求已提交','success');
    } catch { setRetryAmount(payable); setError('提交结果待核实，请查看订单或重试原单'); }
    finally { inFlight.current=false; setSending(false); }
  }
  const action = uncertain ? '重试原单' : '确认下单';
  const payable = retryAmount ?? quote.payable;
  const warning = sourceError || error || (invalidTitle ? '订单名称至少需要两个字' : walletReady && !quote.affordable ? '钻石余额不足' : '');
  return <FormDialog titleId="dispatch-publish-title" close={dismiss} className={`${modal.panel} ${modal.publish} flex w-[528px] flex-col text-sm`}>
    <FormDialogHeader title="发布临摹需求" titleId="dispatch-publish-title" close={dismiss} closeLabel="关闭发布需求窗口" disabled={busy}
      actions={dirty && !locked && (confirmReset ? <>
        <Button type="button" variant="danger" size="compact" onClick={()=>reset()}>确认清空</Button>
        <Button type="button" variant="secondary" size="compact" onClick={()=>setConfirmReset(false)}>取消</Button>
      </> : <Button type="button" variant="icon" className="size-9 text-white/65" title="清空草稿" aria-label="清空草稿" onClick={()=>setConfirmReset(true)}><RotateCcw size={17}/></Button>)}/>
    <div className={modal.body}>
      <fieldset disabled={locked} className={styles.fields}>
        <div className={styles.source} onDragOver={e=>e.preventDefault()} onDrop={e=>{ e.preventDefault(); void uploadFiles([...e.dataTransfer.files],true); }}>
          <input type="file" hidden ref={picker} accept="image/png,image/jpeg,image/webp" aria-label="选择彩绘主图文件"
            onChange={e=>{ const files=Array.from(e.currentTarget.files || []); e.currentTarget.value=''; void uploadFiles(files,true); }}/>
          {!photo ? <Button type="button" className={styles.drop} onClick={()=>picker.current?.click()}>
            <span><Upload size={17}/>{uploading ? '上传中…' : '上传临摹原图'}</span><small>PNG、JPG、WebP</small>
          </Button> : <>
            <Button type="button" className={styles.photo} aria-label="放大原图" onClick={()=>setPreview(photo)}>
              <DispatchThumbnail original={photo.url} alt={photo.name} className="size-full object-contain"/><ZoomIn size={22}/>
            </Button>
            <label className={styles.title}><input type="text" aria-label="订单名称" aria-invalid={invalidTitle} value={title} maxLength={100} placeholder="订单名称" onFocus={e=>e.target.select()} onChange={e=>setTitle(e.target.value)}/><PencilLine size={14}/></label>
            <Button type="button" className="min-h-10 shrink-0 text-xs text-violet-200" onClick={()=>picker.current?.click()}>替换</Button>
            <Button type="button" variant="icon" className="size-9 shrink-0" aria-label="移除原图" title="移除原图" onClick={()=>{setPhoto(undefined);setTitle('');setSourceError('');setError('');}}><Trash2 size={16}/></Button>
          </>}
        </div>
        <DeliveryTierField hours={hours} onChange={setHours}/>
        <div className={styles.note}>
          <div className="mb-1 flex items-center justify-between">
            <label htmlFor="dispatch-note" className="font-medium">临摹备注 <small className="ml-1 text-white/55">选填</small></label>
            <label className={styles.toggle}><input type="checkbox" checked={hollow} onChange={e=>setHollow(e.target.checked)}/>需要镂空</label>
          </div>
          <DispatchImageField label="备注附件" files={attachments} limit={3} busy={locked} pasteFiles
            onUpload={files=>void uploadFiles(files,false)} onPreview={(url,name)=>setPreview({url,name})}
            onRemove={i=>setAttachments(a=>a.filter((_,index)=>i!==index))} counter={`${note.length}/2000`}>
            <textarea id="dispatch-note" value={note} onChange={e=>setNote(e.target.value)} rows={2} maxLength={2000}
              placeholder="例如：补全镜头遮挡的图案，保留右下角文字" className="block w-full resize-none bg-transparent outline-none placeholder:text-white/45"/>
          </DispatchImageField>
        </div>
        <TemplateField template={template} images={photo ? [photo.url] : []} disabled={locked}/>
      </fieldset>
    </div>
    <footer className={`${modal.footer} flex-wrap justify-end`}>
      {warning && <p role="alert" className="w-full text-xs text-amber-200">{warning}</p>}
      {!walletReady && !uncertain && <div className="w-full text-xs text-white/70">余额待核对<Button type="button" className="ml-2 text-violet-200" onClick={()=>void refreshUser()}>刷新余额</Button></div>}
      <ListingField checked={listing} onChange={setListing} disabled={locked} savings={savings}/>
      <DiamondPaymentButton payable={payable} listPrice={price.list} vipLabel="优惠" actionText={action} label={`${action}，实付 ${formatDiamonds(payable)} 钻`}
        pendingLabel={sending ? '提交中…' : undefined} disabled={disabled} onClick={()=>void submit()}/>
    </footer>
    {preview && <FeedbackImagePreview image={preview} zoomable close={()=>setPreview(undefined)}/>}
  </FormDialog>;
}
