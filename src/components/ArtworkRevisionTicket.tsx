'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import DispatchImageField from './DispatchImageField';
import ReviewScreenshotEditor from './ReviewScreenshotEditor';
import { MAX_DISPATCH_REVISION_ATTACHMENTS as maxFiles, MAX_DISPATCH_REVISION_ATTACHMENT_SIZE as maxBytes } from '@/lib/dispatchRevision';

export type ArtworkRevisionEntry = {
  version: number; kind?:string; ticketNo?: number | null; deliveryVersion?: number; draftVersion?: number | null; round?: number | null; reviewerName: string; note: string; attachments: {name: string; size: number; url: string}[]; createdAt: string;
};

export function ArtworkRevisionComposer({ disabled, submit, submitLabel = '提交工单并重新制作', chat = false }: { disabled: boolean; submitLabel?: string; chat?: boolean; submit: (data: FormData) => Promise<void | boolean> }) {
  const [note,setNote] = useState('');
  const [files,setFiles] = useState<{ file: File; url: string; name: string }[]>([]);
  const [editing,setEditing] = useState<string | null>(null);
  const [error,setError] = useState('');
  const urls = useRef(new Set<string>());
  useEffect(() => {
    const allocated = urls.current;
    return () => { allocated.forEach(url=>URL.revokeObjectURL(url)); };
  }, []);
  function entry(file: File) {
    const url = URL.createObjectURL(file);
    urls.current.add(url);
    return { file, name:file.name, url };
  }
  function release(url: string) { URL.revokeObjectURL(url); urls.current.delete(url); }
  function add(selected: File[]) {
    if (disabled) return;
    if (selected.length + files.length > maxFiles) { setError('每张工单最多添加 3 张截图'); return; }
    if (selected.some(f=> !['image/png','image/jpeg','image/webp'].includes(f.type) || !f.size || f.size > maxBytes)) {
      setError('请选择 8 MB 内的 PNG、JPG 或 WebP 图片'); return;
    }
    setError(''); setFiles([...files,...selected.map(entry)]);
  }
  async function send(e: FormEvent) {
    e.preventDefault();
    if (disabled || (!note.trim() && !files.length)) return;
    const data = new FormData();
    data.set('note',note.trim());
    files.forEach(({file})=>data.append('files',file));
    if (await submit(data) === true) {
      files.forEach(f=>release(f.url)); setFiles([]); setNote(''); setError('');
    }
  }
  return <form aria-label={chat ? "画师对话" : "退回修改工单"} onSubmit={send} className="mt-3 space-y-2">
    <label htmlFor="artwork-revision-note" className={chat ? "sr-only" : "text-sm font-medium"}>修改要求</label>
    <DispatchImageField label="截图" files={files} busy={disabled} limit={maxFiles} onUpload={add}
      onRemove={i=>{release(files[i].url);setFiles(files.filter((_,index)=>i!==index));}}
      onPreview={url=>setEditing(url)}
      footerAction={<button type="submit" disabled={disabled || (!note.trim() && !files.length)} className="zaomeng-primary-button rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-40">{submitLabel}</button>}>
      <textarea id="artwork-revision-note" value={note} onChange={e=>setNote(e.target.value)} maxLength={2000} rows={chat ? 2 : 3}
        onKeyDown={e=>{if(chat && !e.nativeEvent.isComposing && e.key==='Enter' && !e.shiftKey){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}
        onPaste={e=>{const pasted=Array.from(e.clipboardData.files);if(pasted.length){e.preventDefault();add(pasted);}}}
        placeholder="写下要改的地方，或粘贴、拖入截图…" disabled={disabled}
        className="block w-full resize-y bg-transparent text-sm leading-6 outline-none" />
    </DispatchImageField>
    {!!files.length && <p className="text-xs text-white/55">点缩略图可放大并画笔标注。</p>}
    {error && <p role="alert" className="text-xs text-rose-200">{error}</p>}
    {editing && <ReviewScreenshotEditor url={editing} onClose={()=>setEditing(null)} onSave={blob=>{
      const old=files.find(f=>f.url===editing);
      if (!old) return;
      const next=entry(new File([blob], old.name.replace(/\.[^.]+$/,'')+'-标注.webp',{type:blob.type}));
      setFiles(files.map(f=>f===old ? next : f)); release(old.url); setEditing(null);
    }}/>}
  </form>;
}
