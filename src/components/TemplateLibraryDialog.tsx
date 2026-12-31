"use client";

import Image from 'next/image';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Bookmark, Check, Ellipsis, PencilLine, Star, Trash2, Upload } from 'lucide-react';
import type { SavedTemplate, TemplateChange, TemplateFile, TemplateLibrary } from '@/lib/dispatchTemplateLibrary';
import { uploadDispatchTemplate, useTemplateGuide } from './DispatchMaterialTemplate';
import FormDialog, { FormDialogHeader } from './FormDialog';
import Button from './ui/Button';
import modal from './FormDialog.module.css';
import styles from './TemplateLibraryDialog.module.css';

const endpoint = '/api/dispatch/templates/library';

export function useTemplateLibrary(active: boolean, initialize: (library: TemplateLibrary) => void) {
  const [library, setLibrary] = useState<TemplateLibrary>();
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(()=>({active,attempt}),[active,attempt]);
  const [finished, setFinished] = useState<{request:typeof request; error?:string}>();
  const loadingLibrary = finished?.request !== request;
  const libraryError = !loadingLibrary && finished?.error;
  const reloadLibrary = () => setAttempt(n => n + 1);
  useEffect(() => {
    if (!request.active) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, {cache:'no-store',signal:AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])});
        const {data}: {data: TemplateLibrary} = await response.json();
        if (!response.ok || !Array.isArray(data?.items)) throw new Error();
        if (controller.signal.aborted) return;
        setLibrary(data);
        initialize(data);
        setFinished({request});
      } catch {
        if (!controller.signal.aborted) setFinished({request,error:'我的模板加载失败，请核对本单模板'});
      }
    }
    void load();
    return () => controller.abort();
  }, [request, initialize]);

  async function updateLibrary(change: TemplateChange) {
    const response = await fetch(endpoint, {method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({version:library?.version,change}), signal:AbortSignal.timeout(90000)});
    const result = await response.json();
    if (response.status === 409) reloadLibrary();
    if (!response.ok || !result.data?.items) throw new Error(result.message || '保存失败，请重试');
    setLibrary(result.data);
  }
  return {library, loadingLibrary, libraryError, reloadLibrary, updateLibrary};
}

type Edit = {action:'save'} | {action:'rename'|'remove'|'replace'; item: SavedTemplate};
const titles = {save:'保存为我的模板', rename:'重命名模板', remove:'移除模板', replace:'替换模板文件'};

export default function TemplateLibraryDialog({library, current, save, update, select, close}: {
  library: TemplateLibrary; current?: TemplateFile; save: boolean;
  update: (change: TemplateChange) => Promise<void>; select: (file?: TemplateFile) => void; close: () => void;
}) {
  const titleId = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [edit, setEdit] = useState<Edit | undefined>(save ? {action:'save'} : undefined);
  const [expanded, expand] = useState('');
  const [label, setLabel] = useState(current?.name.replace(/\.psd$/i,'').slice(0,40) ?? '');
  const [makeDefault, setDefault] = useState(false);
  const [replacement, setReplacement] = useState<TemplateFile>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const {guide, failed, loading, retry} = useTemplateGuide({material:'自定义', value:replacement});
  const naming = edit?.action === 'save' || edit?.action === 'rename';
  function dismiss() {
    if (busy) return;
    if (!edit || save) return close();
    setEdit(undefined); setReplacement(undefined); setError('');
  }
  async function run(work: () => Promise<void>) {
    setBusy(true); setError('');
    try { await work(); }
    catch (e) { setError(e instanceof Error && !(e instanceof TypeError || e instanceof DOMException) ? e.message : '操作失败，请重试'); }
    finally { setBusy(false); }
  }
  async function submit() {
    if (!edit) return;
    if (edit.action === 'save') {
      if (!current) return;
      await update({action:'save', file:current, label, makeDefault});
      return close();
    }
    const key = edit.item.key;
    if (edit.action === 'rename') await update({action:'rename',key,label});
    if (edit.action === 'remove') {
      await update({action:'remove',key});
      if (library.items.length === 1) return close();
    }
    if (edit.action === 'replace' && replacement && guide) {
      await update({action:'replace',key,file:replacement});
      if (current?.key === key) select(replacement);
    }
    setReplacement(undefined); expand(''); setEdit(undefined);
  }
  return <FormDialog titleId={titleId} close={dismiss} className={`${modal.panel} ${modal.workspace} ${styles.panel}`}>
    <FormDialogHeader titleId={titleId} title={edit ? titles[edit.action] : '我的模板'} icon={<Bookmark size={17}/>}
      close={dismiss} closeLabel="关闭我的模板" disabled={busy}/>
    <fieldset className={modal.body} disabled={busy}>
      {!edit && library.items.map(item => {
        const selected = item.key === current?.key;
        const primary = library.defaultKey === item.key;
        const star = primary ? '取消默认' : '设为默认';
        return <div className={styles.row} key={item.key}>
          <Button type="button" className={styles.choice} aria-label={`使用模板 ${item.label}`} aria-pressed={selected}
            onClick={()=>{select(item);close();}}>
            <Image width={36} height={44} src={item.thumbnail} unoptimized alt=""/>
            <span><strong>{item.label}</strong><small>{item.width} × {item.height}{primary && <em>默认</em>}</small></span>
            {selected && <Check size={16}/>}
          </Button>
          <Button type="button" variant="icon" className="size-10" aria-label={`${star} ${item.label}`} title={star}
            onClick={()=>void run(()=>update({action:'default',key:primary ? null : item.key}))}>
            <Star size={17} fill={primary ? 'currentColor' : 'none'} className={primary ? 'text-amber-300' : ''}/></Button>
          <Button type="button" variant="icon" className="size-10" title="管理模板" aria-label={`管理模板 ${item.label}`}
            aria-expanded={expanded===item.key} onClick={()=>expand(expanded===item.key ? '' : item.key)}><Ellipsis size={18}/></Button>
          {expanded===item.key && <div className={styles.actions}>
            <Button type="button" onClick={()=>{setLabel(item.label);setEdit({action:'rename',item});}}><PencilLine size={15}/>重命名</Button>
            <Button type="button" onClick={()=>setEdit({action:'replace',item})}><Upload size={15}/>替换文件</Button>
            <Button type="button" className="text-rose-300" onClick={()=>setEdit({action:'remove',item})}><Trash2 size={15}/>移除</Button>
          </div>}
        </div>;
      })}
      {edit && <form className={styles.editor} onSubmit={event=>{event.preventDefault(); void run(submit);}}>
        {naming && <input autoFocus className="zaomeng-input w-full rounded-md px-3 py-2" aria-label="模板名称" placeholder="模板名称"
          maxLength={40} value={label} onFocus={e=>e.target.select()} onChange={e=>setLabel(e.target.value)}/>}
        {edit.action==='save' && <label className="flex min-h-9 items-center gap-2"><input type="checkbox" checked={makeDefault}
          onChange={e=>setDefault(e.target.checked)}/>设为默认模板</label>}
        {edit.action==='remove' && <p>从我的模板中移除「{edit.item.label}」？本单和历史订单不受影响。</p>}
        {edit.action==='replace' && <>
          <p>替换「{edit.item.label}」的 PSD 文件，历史订单不变。</p>
          <input ref={picker} hidden type="file" accept=".psd" aria-label="选择替换文件" onChange={event=>{
            const file = event.target.files?.[0]; event.target.value='';
            if (file) void run(async()=>{setReplacement(undefined); setReplacement(await uploadDispatchTemplate(file));});
          }}/>
          <Button type="button" variant="secondary" onClick={()=>picker.current?.click()}><Upload size={16}/>选择 PSD 文件</Button>
          {replacement && <p>{replacement.name}</p>}
          {loading && <p>读取中…</p>}
          {failed && <Button type="button" onClick={retry}>重试预览</Button>}
          {guide && <div className="grid justify-items-center gap-2 text-xs"><Image src={guide.url} unoptimized alt="新模板预览" width={120} height={140}
            className="h-36 w-full bg-white object-contain"/>{guide.width} × {guide.height}</div>}
        </>}
        <div className="mt-2 flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={dismiss}>取消</Button>
          <Button type="submit" variant={edit.action==='remove'?'danger':'primary'} disabled={busy || (naming && !label.trim()) || (edit.action==='replace' && !guide)}>
            {busy ? '处理中…' : edit.action==='remove' ? '确认移除' : edit.action==='replace' ? '确认替换' : '保存'}</Button>
        </div>
      </form>}
    </fieldset>
    {error && <p role="alert" className="px-5 pb-4 text-sm text-rose-200">{error}</p>}
  </FormDialog>;
}
