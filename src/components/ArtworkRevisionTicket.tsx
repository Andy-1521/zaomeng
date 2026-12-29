'use client';

import type { AccountProfile } from "@/lib/accountIdentity";
import Button from "@/components/ui/Button";
import { Layers, Paintbrush } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { artistCheckIds, artistCheckInstructions } from "@/lib/dispatchArtistChecks";
import { completionRevisionText as completion, requestedHollow } from '@/lib/dispatchRevisionFinish';
import WorkspaceSelect from "./WorkspaceSelect";
import DispatchImageField from './DispatchImageField';
import ChatTextarea from './ChatTextarea';
import ReviewScreenshotEditor from './ReviewScreenshotEditor';
import { MAX_DISPATCH_REVISION_ATTACHMENTS as maxFiles, isPsdName, revisionFileError } from '@/lib/dispatchRevision';

export type ArtworkRevisionEntry = {
  withdrawn?:boolean; revisionMode?:'artwork'|'layers';
  version: number; kind?:string; artistCheck?: string; ticketNo?: number | null; deliveryVersion?: number; draftVersion?: number | null; round?: number | null; reviewerAccount?: AccountProfile; reviewerName: string; note: string; attachments: {name: string; size: number; url: string}[]; createdAt: string;
};

const selfReviewNote = '请对照原图和买家最新要求，复查还原度、清晰度、细节和工艺。保留正确部分，修正后说明改动，不得原样重交。无法定位问题时请先询问管理员。';

export function ArtworkRevisionComposer({ disabled, submit, submitLabel = '提交工单并重新制作', chat = false, artistName, quickReply, requestPhoto, hollow, selfReviewVersion, canLearn, initialNote='', layerRevision }: {
  layerRevision?: { version:number; buyerMessageId?:string };
  initialNote?:string; canLearn?:boolean; requestPhoto?:()=>void; quickReply?:boolean; artistName?: string; hollow?:boolean;
  selfReviewVersion?:number; disabled: boolean; submitLabel?: string; chat?: boolean; submit: (data: FormData) => Promise<void | boolean>;
}) {
  const [preference,setArtistCheck] = useState<string|null>(null);
  const artistCheck = canLearn ? preference ?? 'auto' : preference === 'auto' ? '' : preference ?? '';
  const [note,setNote] = useState(initialNote);
  const [layerNote,setLayerNote] = useState('');
  const [layerTarget,setLayerTarget] = useState<typeof layerRevision>();
  const layerChanged = !!layerTarget && (layerTarget.version !== layerRevision?.version || layerTarget.buyerMessageId !== layerRevision?.buyerMessageId);
  const changeFinish = !!layerTarget && requestedHollow(layerNote) !== undefined;
  const layerBlocked = layerChanged || changeFinish || !layerNote.trim();
  const noteId = useId();
  const noteField = useRef<HTMLTextAreaElement>(null);
  const [files,setFiles] = useState<{ file: File; url: string; name: string }[]>([]);
  const [editing,setEditing] = useState<string | null>(null);
  const [error,setError] = useState('');
  const submitting = useRef(false);
  const urls = useRef(new Set<string>());
  const restorePreviews = useEffectEvent(() => {
    if (!files.some(f=>!urls.current.has(f.url))) return;
    const restored=files.map(f=>urls.current.has(f.url) ? f : entry(f.file));
    if (editing) setEditing(restored[files.findIndex(f=>f.url===editing)]?.url ?? null);
    setFiles(restored);
  });
  useEffect(() => {
    const allocated = urls.current;
    // Activity restarts effects when an in-progress handoff becomes visible again.
    restorePreviews();
    return () => { allocated.forEach(url=>URL.revokeObjectURL(url)); allocated.clear(); };
  }, []);
  function entry(file: File) {
    const url = URL.createObjectURL(file);
    urls.current.add(url);
    return { file, name:file.name, url };
  }
  function release(url: string) { URL.revokeObjectURL(url); urls.current.delete(url); }
  const requested = requestedHollow(note);
  function addCompletion() {
    const text = [note,completion].filter(Boolean).join('\n');
    setNote(text);
    setError('');
    noteField.current?.focus({preventScroll:true});
    requestAnimationFrame(() => {
      const field = noteField.current;
      if (!field || field.value !== text) return;
      field.setSelectionRange(text.length,text.length);
      field.scrollTop = field.scrollHeight;
    });
  }
  function add(selected: File[]) {
    if (disabled || layerTarget) return;
    if (selected.length + files.length > maxFiles) { setError('每条消息最多添加 3 个附件'); return; }
    const invalid = selected.map(revisionFileError).find(Boolean);
    if (invalid) { setError(invalid); return; }
    setError(''); setFiles([...files,...selected.map(entry)]);
  }
  const empty = !note.trim() && !files.length;
  const selfReview = selfReviewVersion !== undefined && empty && !error;
  async function send(text: string) {
    if (disabled || submitting.current || (!text && !files.length)) return;
    if (layerTarget ? layerBlocked || files.length : requested === 'conflict') return;
    setError('');
    const data = new FormData();
    data.set('note',text);
    if (layerTarget) {
      data.set('revisionMode','layers');
      data.set('selectedVersion',String(layerTarget.version));
      if (layerTarget.buyerMessageId) data.set('buyerMessageId',layerTarget.buyerMessageId);
    } else {
      if (layerRevision) data.set('revisionMode','artwork');
      if (artistName && artistCheck) data.set('artistCheck', artistCheck);
      files.forEach(({file})=>data.append('files',file));
    }
    submitting.current = true;
    try {
      if (await submit(data) === true) {
        files.forEach(f=>release(f.url)); setFiles([]); setNote(''); setArtistCheck(null); setError('');
        setLayerNote(''); setLayerTarget(undefined);
      }
    } finally { submitting.current = false; }
  }
  const modeButton = 'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md px-2 text-xs text-white/65 aria-pressed:bg-white/10 aria-pressed:text-white disabled:opacity-45';
  return <form aria-label={chat ? "画师对话" : "退回修改工单"} data-review-composer={chat} data-review-editing={chat && !!(note.trim() || layerNote.trim() || files.length || preference)}
    onSubmit={event=>{event.preventDefault(); void send((layerTarget ? layerNote : note).trim());}} className="mt-3 space-y-2">
    {(layerRevision || layerTarget) && <div className="grid grid-cols-2 gap-1 rounded-lg bg-black/20 p-1" role="group" aria-label="修改范围">
      <Button type="button" className={modeButton} disabled={disabled} aria-pressed={!layerTarget} onClick={()=>setLayerTarget(undefined)}><Paintbrush size={15}/>修改画面</Button>
      <Button type="button" className={modeButton} disabled={disabled || !layerRevision || !!files.length || layerChanged} aria-pressed={!!layerTarget}
        onClick={()=>setLayerTarget(layerRevision)}><Layers size={15}/>仅修改分层</Button>
    </div>}
    {layerTarget ? <>
      <p className="text-xs leading-5 text-white/70">沿用 V{layerTarget.version} 画面，只调整 PSD，不重新生图。</p>
      {layerChanged && <p role="alert" className="text-xs text-amber-200">稿件或买家要求已更新，请重新核对后再选修改范围。</p>}
      <label htmlFor={noteId} className="sr-only">分层要求</label>
      <div className="rounded-lg border border-white/12 bg-white/[0.03] px-3 py-2.5 focus-within:border-violet-300/45"
        onDrop={event=>{if (event.dataTransfer.types.includes('Files')) event.preventDefault();}}
        onDragOver={event=>{if (event.dataTransfer.types.includes('Files')) {event.preventDefault();event.dataTransfer.dropEffect='none';}}}
        onPaste={event=>{if (event.clipboardData.files.length) event.preventDefault();}}>
        <ChatTextarea enterToSend={false} id={noteId} required value={layerNote} onChange={event=>setLayerNote(event.target.value)} maxLength={2000} rows={3}
          placeholder="填写分层要求，例如：文字和底色分别独立成层" disabled={disabled || layerChanged}/>
      </div>
      {changeFinish && <p role="alert" className="text-xs text-amber-200">更改实底或镂空会影响画面，请选择「修改画面」。</p>}
      <div className="flex justify-end"><Button variant="primary" type="submit" disabled={disabled || layerBlocked}
        className="rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-40">退回修改分层</Button></div>
    </> : <>
    {layerRevision && !!files.length && <p className="text-xs text-white/65">移除附件后可仅修改分层。</p>}
    <div className="flex flex-wrap items-center gap-2">
      <span aria-live="polite" className="text-xs text-white/65">
        {typeof requested === 'boolean' ? `本轮${requested ? '镂空' : '实底'}` : typeof hollow === 'boolean' && `当前${hollow ? '镂空' : '实底'}`}
      </span>
      {quickReply && <Button variant="secondary" type="button" disabled={disabled || note.includes(completion) || note.length + completion.length + 1 > 2000} onClick={addCompletion}>补齐遮挡和四边</Button>}
      {quickReply && requestPhoto && <Button className="py-2 text-xs text-white/65 hover:text-white" type="button" disabled={disabled} onClick={requestPhoto}>向买家要清晰图</Button>}
    </div>
    <label htmlFor={noteId} className={chat ? "sr-only" : "text-sm font-medium"}>修改要求</label>
    {artistName && <details className="text-xs text-white/65">
      <summary className="w-fit cursor-pointer py-1">后续接单提醒{artistCheck === 'auto' ? ' · 采用后归纳' : artistCheck ? ' · 已选择' : ' · 仅本单'}</summary>
      <WorkspaceSelect label="后续接单提醒" value={artistCheck} disabled={disabled} onChange={setArtistCheck}
        options={[{value:"", label:"仅反馈本单"}, ...(canLearn ? [{value:'auto',label:'采用返稿后归纳通用核对项'}] : []), ...artistCheckIds.map(key => ({value:key, label:artistCheckInstructions[key]}))]} />
    </details>}
    <DispatchImageField revisionFiles label="附件" files={files} busy={disabled} limit={maxFiles} onUpload={add}
      onRemove={i=>{release(files[i].url);setFiles(files.filter((_,index)=>i!==index));}}
      onPreview={url=>setEditing(url)}
      footerAction={<Button variant="primary" type={selfReview ? 'button' : 'submit'} disabled={disabled || (empty && !selfReview)}
        title={selfReview ? selfReviewNote : undefined} onClick={selfReview ? ()=>void send(selfReviewNote) : undefined}
        className="rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-40">{selfReview ? `退回自查 · V${selfReviewVersion}` : submitLabel}</Button>}>
      <ChatTextarea enterToSend={chat} ref={noteField} id={noteId} value={note} onChange={e=>setNote(e.target.value)} maxLength={2000} rows={chat ? 2 : 3}
        placeholder="写下要改的地方，粘贴截图或拖入图片、PSD…" disabled={disabled}
        className={chat ? undefined : "resize-y"} />
    </DispatchImageField>
    {files.some(item => !isPsdName(item.name)) && <p className="text-xs text-white/55">点缩略图可放大并画笔标注。</p>}
    {requested === 'conflict' ? <p role="alert" className="text-xs text-rose-200">本轮工艺冲突，请说明整单要做实底还是镂空。</p> :
      error && <p role="alert" className="text-xs text-rose-200">{error}</p>}
    {editing && <ReviewScreenshotEditor url={editing} onClose={()=>setEditing(null)} onSave={blob=>{
      const old=files.find(f=>f.url===editing);
      if (!old) return;
      const next=entry(new File([blob], old.name.replace(/\.[^.]+$/,'')+'-标注.webp',{type:blob.type}));
      setFiles(files.map(f=>f===old ? next : f)); release(old.url); setEditing(null);
    }}/>}
    </>}
  </form>;
}
