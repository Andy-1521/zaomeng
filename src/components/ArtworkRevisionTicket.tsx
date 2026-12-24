'use client';

import type { AccountProfile } from "@/lib/accountIdentity";
import Button from "@/components/ui/Button";
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { artistCheckIds, artistCheckInstructions } from "@/lib/dispatchArtistChecks";
import { completionRevisionText as completion, requestedHollow } from '@/lib/dispatchRevisionFinish';
import WorkspaceSelect from "./WorkspaceSelect";
import DispatchImageField from './DispatchImageField';
import ChatTextarea from './ChatTextarea';
import ReviewScreenshotEditor from './ReviewScreenshotEditor';
import { MAX_DISPATCH_REVISION_ATTACHMENTS as maxFiles, isPsdName, revisionFileError } from '@/lib/dispatchRevision';

export type ArtworkRevisionEntry = {
  withdrawn?:boolean;
  version: number; kind?:string; artistCheck?: string; ticketNo?: number | null; deliveryVersion?: number; draftVersion?: number | null; round?: number | null; reviewerAccount?: AccountProfile; reviewerName: string; note: string; attachments: {name: string; size: number; url: string}[]; createdAt: string;
};

const selfReviewNote = '请对照原图和买家最新要求，复查还原度、清晰度、细节和工艺。保留正确部分，修正后说明改动，不得原样重交。无法定位问题时请先询问审核员。';

export function ArtworkRevisionComposer({ disabled, submit, submitLabel = '提交工单并重新制作', chat = false, artistName, quickReply, requestPhoto, hollow, selfReviewVersion, canLearn, initialNote='' }: {
  initialNote?:string; canLearn?:boolean; requestPhoto?:()=>void; quickReply?:boolean; artistName?: string; hollow?:boolean;
  selfReviewVersion?:number; disabled: boolean; submitLabel?: string; chat?: boolean; submit: (data: FormData) => Promise<void | boolean>;
}) {
  const [preference,setArtistCheck] = useState<string|null>(null);
  const artistCheck = canLearn ? preference ?? 'auto' : preference === 'auto' ? '' : preference ?? '';
  const [note,setNote] = useState(initialNote);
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
    if (disabled) return;
    if (selected.length + files.length > maxFiles) { setError('每条消息最多添加 3 个附件'); return; }
    const invalid = selected.map(revisionFileError).find(Boolean);
    if (invalid) { setError(invalid); return; }
    setError(''); setFiles([...files,...selected.map(entry)]);
  }
  const empty = !note.trim() && !files.length;
  const selfReview = selfReviewVersion !== undefined && empty && !error;
  async function send(text: string) {
    if (disabled || submitting.current || (!text && !files.length)) return;
    if (requested === 'conflict') return;
    setError('');
    const data = new FormData();
    data.set('note',text);
    if (artistName && artistCheck) data.set('artistCheck', artistCheck);
    files.forEach(({file})=>data.append('files',file));
    submitting.current = true;
    try {
      if (await submit(data) === true) {
        files.forEach(f=>release(f.url)); setFiles([]); setNote(''); setArtistCheck(null); setError('');
      }
    } finally { submitting.current = false; }
  }
  return <form aria-label={chat ? "画师对话" : "退回修改工单"} data-review-editing={chat && !!(note.trim() || files.length || preference)}
    onSubmit={event=>{event.preventDefault(); void send(note.trim());}} className="mt-3 space-y-2">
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
  </form>;
}
