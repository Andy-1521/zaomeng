'use client';

import { useId, useRef, useState } from 'react';
import { Check, Eye, PencilLine, Upload } from 'lucide-react';
import { formatLabel, isImageOnly, templateSizeLimit, type MaterialTemplate } from '@/lib/dispatchTemplates';
import { toUserFacingErrorMessage } from '@/lib/userFacingError';
import Button from './ui/Button';
import OrderNumber, { copyOrderNumber } from './OrderNumber';
import FormDialog, { FormDialogHeader } from './FormDialog';
import modal from './FormDialog.module.css';
import styles from './DispatchPublishControls.module.css';
import { usePublishTemplate } from './DispatchPublishControls';
import DispatchPositionPreview from './DispatchPositionPreview';

type Order = {
  id: string; orderNumber: string; title: string; status: string; deliveredAt?: string | null;
  requirementsRevision?: string; hollow: boolean; note: string | null;
  material: string; materialTemplate?: MaterialTemplate | null; customMaterial: string | null;
};
type Edit = { kind: 'template' | 'note'; revision: string; hollow: boolean };

function showLatestNote(element: HTMLDivElement | null) {
  if (element) element.scrollTop = element.scrollHeight;
}

export default function DispatchRequirements({ order, images }: { order: Order; images: string[] }) {
  const titleId = useId();
  const picker = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const request = useRef<{payload: string; id: string} | null>(null);
  const [edit, setEdit] = useState<Edit>();
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [rejectedRevision, setRejectedRevision] = useState<string>();
  const template = usePublishTemplate();
  const { custom, uploading, preview: { guide, loading, failed, retry } } = template;
  const revision = !order.deliveredAt && ['pending_assignment','in_progress'].includes(order.status) ? order.requirementsRevision : undefined;
  const canReplace = !isImageOnly(order.materialTemplate);
  const replacing = edit?.kind === 'template';
  const text = note.trim();
  const duplicate = !!text && order.note?.split(/^买家补充：/m).some(entry => entry.trim() === text);
  const changed = replacing ? !!custom && !template.blocked : !duplicate && (!!text || edit?.hollow !== order.hollow);
  const stale = edit?.revision === rejectedRevision || edit?.revision !== revision || (replacing && !canReplace);
  const canRecover = stale && revision && !replacing && !!text;
  const busy = sending || uploading;
  const currentTemplate = order.materialTemplate && 'key' in order.materialTemplate ? order.materialTemplate.name : order.customMaterial || formatLabel(order.material);
  function editNote() {
    if (!revision) return;
    setSaved(''); setError('');
    setEdit({kind:'note', revision, hollow:order.hollow});
  }
  function close() {
    if (inFlight.current || uploading) return;
    // Keep only the unsent text in this order's detail dialog, never stale production choices.
    if (!replacing && !stale) setNote('');
    setEdit(undefined); setError(''); setPreview(false); template.reset();
  }
  function refresh() { window.dispatchEvent(new Event('dispatchOrdersChanged')); }
  async function submit() {
    if (!edit || !changed || busy || inFlight.current || stale) return;
    const update = replacing ? {materialTemplate: custom} : {
      ...(text && {note: text}), ...(edit.hollow !== order.hollow && {hollow: edit.hollow}),
    };
    const payload = JSON.stringify({revision: edit.revision, ...update});
    if (request.current?.payload !== payload) request.current = {payload, id: crypto.randomUUID()};
    inFlight.current = true;
    setSending(true); setError('');
    try {
      const response = await fetch(`/api/dispatch/orders/${encodeURIComponent(order.id)}/requirements`, {
        method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({revision: edit.revision, requestId: request.current.id, ...update}), signal: AbortSignal.timeout(30000),
      });
      const result = await response.json().catch(()=>null);
      if (response.status === 409) { setRejectedRevision(edit.revision); refresh(); return; }
      if (!response.ok || !result?.success) {
        setError(toUserFacingErrorMessage(result?.message, '更新失败，请重试')); return;
      }
      request.current = null;
      if (!replacing) setNote('');
      setEdit(undefined); template.reset(); refresh();
      setSaved(replacing ? 'PSD 模板已更新' : '制作要求已更新');
    } catch { setError('提交结果待核实，请查看订单或重试'); }
    finally { inFlight.current = false; setSending(false); }
  }

  if (!revision && !edit) return null;
  return <div className="mb-3 flex flex-col items-start gap-2">
    {revision && <>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" type="button" className="min-h-9" onClick={editNote}><PencilLine size={15}/>补充要求</Button>
        {canReplace && <Button variant="secondary" type="button" className="min-h-9" onClick={()=>picker.current?.click()}><Upload size={15}/>更换 PSD 模板</Button>}
        {canReplace && <span className="text-xs text-white/65">模板最大 {templateSizeLimit}</span>}
      </div>
      {saved && <span role="status" className="inline-flex items-center gap-1 text-xs text-emerald-200"><Check size={14}/>{saved}</span>}
      {!edit && text && <span role="status" className="text-xs text-amber-200">补充说明草稿已保留</span>}
      {canReplace && <input ref={picker} type="file" hidden accept=".psd" aria-label="上传新 PSD 模板" disabled={busy}
        onChange={event=>{
          const file = event.currentTarget.files?.[0]; event.currentTarget.value='';
          if (!file || busy) return;
          if (!edit) setEdit({kind:'template', revision, hollow:order.hollow});
          setSaved(''); setError(''); void template.upload(file);
        }}/>}
    </>}
    {edit && <FormDialog titleId={titleId} close={close} className={`${modal.panel} ${modal.publish} flex w-[480px] flex-col text-sm`}>
      <FormDialogHeader title={replacing ? '更换 PSD 模板' : '补充制作要求'} titleId={titleId} close={close} closeLabel="关闭更新窗口" disabled={busy}/>
      <div className={modal.body}>
        <fieldset className={styles.fields} disabled={busy || stale}>
          <div className="min-w-0">
            <strong className="block truncate" title={order.title}>{order.title}</strong>
            <OrderNumber compact orderNumber={order.orderNumber} onCopy={copyOrderNumber}/>
          </div>
          {replacing ? <>
            <p className="break-words text-xs text-white/65 [overflow-wrap:anywhere]">当前模板：{currentTemplate}</p>
            <div className={styles.toolbar}>
              <span className="font-medium">新模板</span>
              <div className={styles.tools}>
                {guide && custom && <Button type="button" onClick={()=>setPreview(true)}><Eye size={16}/>预览模板</Button>}
                <Button type="button" onClick={()=>picker.current?.click()} className={custom && guide ? 'before:mr-1 before:h-3 before:w-px before:bg-white/20' : ''}><Upload size={16}/>重新选择</Button>
              </div>
            </div>
            {custom && <p className="-mt-2 [overflow-wrap:anywhere]">{custom.name}</p>}
            {(loading || uploading) && <p role="status" className="text-xs text-white/65">{uploading ? '正在上传模板…' : '正在读取模板…'}</p>}
            {template.error && <p role="alert" className="text-sm text-rose-200">{template.error}</p>}
            {failed && <div role="alert" className="flex items-center justify-between gap-2 text-xs text-rose-200">无法读取模板，请检查 PSD 文件<Button type="button" variant="secondary" onClick={retry}>重试预览</Button></div>}
            {custom && guide && <p className="text-xs text-white/65">{guide.width} × {guide.height} px · 确认后将按新模板分层。</p>}
          </> : <>
            {order.note && <div key={revision} ref={showLatestNote} className="max-h-[100px] overflow-y-auto whitespace-pre-wrap break-words text-xs leading-5 text-white/65">当前要求：{order.note}</div>}
            <div className={styles.toolbar}>
              <span>工艺</span>
              <div className={styles.presets} role="radiogroup" aria-label="工艺">
                {[false,true].map(hollow=><label key={String(hollow)}><input type="radio" name={titleId} checked={(stale ? order.hollow : edit.hollow)===hollow}
                  onChange={()=>setEdit({...edit,hollow})}/>{hollow?'镂空':'实底'}</label>)}
              </div>
            </div>
            <label>补充说明<textarea aria-label="补充说明" value={note} rows={4} maxLength={1000} onChange={event=>setNote(event.target.value)}
              placeholder="例如：保留右下角文字和原有配色" className="zaomeng-input mt-2 block w-full resize-none p-3 text-base sm:text-sm"/></label>
            {!stale && duplicate && <p role="status" className="text-xs text-amber-200">与已有备注相同，请修改或清空补充说明。</p>}
          </>}
        </fieldset>
        {(stale || error) && <p role="alert" className="px-[var(--dialog-inset)] pb-3 text-sm text-amber-200">
          {canRecover ? '订单已变化，草稿已保留，请核对最新要求。' : stale ? '订单已变化，请返回订单核对最新要求。' : error}
        </p>}
      </div>
      <footer className={`${modal.footer} justify-end`}>
        <Button type="button" variant="secondary" disabled={busy} onClick={close}>{stale?'返回订单':'取消'}</Button>
        {canRecover && <Button variant="primary" type="button" disabled={busy}
          onClick={revision===rejectedRevision ? refresh : editNote}>{revision===rejectedRevision ? '刷新订单' : '继续编辑'}</Button>}
        {!stale && <Button variant="primary" type="button" disabled={busy || !changed} onClick={()=>void submit()}>{sending?'提交中…':replacing?'确认使用新模板':'更新要求'}</Button>}
      </footer>
      {preview && guide && custom && <DispatchPositionPreview guide={guide} title={custom.name} images={images} close={()=>setPreview(false)}/>}
    </FormDialog>}
  </div>;
}
