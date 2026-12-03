'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { artistCheckIds, artistCheckInstructions } from "@/lib/dispatchArtistChecks";
import DispatchImageField from './DispatchImageField';
import ReviewScreenshotEditor from './ReviewScreenshotEditor';
import { MAX_DISPATCH_REVISION_ATTACHMENTS as maxFiles, isPsdName, revisionFileError } from '@/lib/dispatchRevision';

export type ArtworkRevisionEntry = {
  version: number; kind?:string; artistCheck?: string; ticketNo?: number | null; deliveryVersion?: number; draftVersion?: number | null; round?: number | null; reviewerName: string; note: string; attachments: {name: string; size: number; url: string}[]; createdAt: string;
};

export function ArtworkRevisionComposer({ disabled, submit, submitLabel = '提交工单并重新制作', chat = false, artistName }: { artistName?: string; disabled: boolean; submitLabel?: string; chat?: boolean; submit: (data: FormData) => Promise<void | boolean> }) {
  const [artistCheck,setArtistCheck] = useState('');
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
    if (selected.length + files.length > maxFiles) { setError('每条消息最多添加 3 个附件'); return; }
    const invalid = selected.map(revisionFileError).find(Boolean);
    if (invalid) { setError(invalid); return; }
    setError(''); setFiles([...files,...selected.map(entry)]);
  }
  async function send(e: FormEvent) {
    e.preventDefault();
    if (disabled || (!note.trim() && !files.length)) return;
    const data = new FormData();
    data.set('note',note.trim());
    if (artistName && artistCheck) data.set('artistCheck', artistCheck);
    files.forEach(({file})=>data.append('files',file));
    if (await submit(data) === true) {
      files.forEach(f=>release(f.url)); setFiles([]); setNote(''); setArtistCheck(''); setError('');
    }
  }
  return <form aria-label={chat ? "画师对话" : "退回修改工单"} onSubmit={send} className="mt-3 space-y-2">
    <label htmlFor="artwork-revision-note" className={chat ? "sr-only" : "text-sm font-medium"}>修改要求</label>
    {artistName && <label className="block text-sm">给{artistName}下次接单的提醒
      <select value={artistCheck} onChange={event => setArtistCheck(event.target.value)} disabled={disabled}
        className="mt-1 block w-full rounded border border-white/20 bg-transparent p-2 text-sm">
        <option value="">仅反馈本单</option>
        {artistCheckIds.map(key => <option key={key} value={key}>{artistCheckInstructions[key]}</option>)}
      </select>
    </label>}
    <DispatchImageField revisionFiles label="附件" files={files} busy={disabled} limit={maxFiles} onUpload={add}
      onRemove={i=>{release(files[i].url);setFiles(files.filter((_,index)=>i!==index));}}
      onPreview={url=>setEditing(url)}
      footerAction={<button type="submit" disabled={disabled || (!note.trim() && !files.length)} className="zaomeng-primary-button rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-40">{submitLabel}</button>}>
      <textarea id="artwork-revision-note" value={note} onChange={e=>setNote(e.target.value)} maxLength={2000} rows={chat ? 2 : 3}
        onKeyDown={e=>{if(chat && !e.nativeEvent.isComposing && e.key==='Enter' && !e.shiftKey){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}
        placeholder="写下要改的地方，粘贴截图或拖入图片、PSD…" disabled={disabled}
        className="block w-full resize-y bg-transparent text-sm leading-6 outline-none" />
    </DispatchImageField>
    {files.some(item => !isPsdName(item.name)) && <p className="text-xs text-white/55">点缩略图可放大并画笔标注。</p>}
    {error && <p role="alert" className="text-xs text-rose-200">{error}</p>}
    {editing && <ReviewScreenshotEditor url={editing} onClose={()=>setEditing(null)} onSave={blob=>{
      const old=files.find(f=>f.url===editing);
      if (!old) return;
      const next=entry(new File([blob], old.name.replace(/\.[^.]+$/,'')+'-标注.webp',{type:blob.type}));
      setFiles(files.map(f=>f===old ? next : f)); release(old.url); setEditing(null);
    }}/>}
  </form>;
}
