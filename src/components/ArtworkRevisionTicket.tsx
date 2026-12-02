'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import DispatchImageField, { DispatchThumbnails } from './DispatchImageField';
import FeedbackImagePreview from './FeedbackImagePreview';
import ReviewScreenshotEditor from './ReviewScreenshotEditor';
import { MAX_DISPATCH_REVISION_ATTACHMENTS as maxFiles, MAX_DISPATCH_REVISION_ATTACHMENT_SIZE as maxBytes } from '@/lib/dispatchRevision';

export type ArtworkRevisionEntry = {
  version: number; deliveryVersion?: number; draftVersion?: number | null; round?: number | null; reviewerName: string; note: string; attachments: {name: string; size: number; url: string}[]; createdAt: string;
};

export function ArtworkRevisionHistory({ entries, drafts, onSelect, work = false }: {
  work?: boolean;
  entries: ArtworkRevisionEntry[]; drafts: {version: number; label: string}[]; onSelect: (version: number) => void;
}) {
  const [preview, setPreview] = useState<{ name: string; url: string } | null>(null);
  if (!entries.length) return null;
  return <section aria-label={work ? "售后修稿要求" : "内部退回工单"} className="my-3 rounded-xl border border-white/10 p-3">
    <h3 className="mb-2 text-sm font-medium">{work ? "售后修稿要求" : "退回工单"} · {entries.length}</h3>
    <ol className="space-y-3">{entries.map(entry => {
      const draft = drafts.find(row => row.version === entry.draftVersion);
      const fallback = entry.round == null ? '未关联稿件文件' : (entry.round === 0 ? '初稿' : `第 ${entry.round} 次修改`) + ' · 无关联文件';
      return <li key={entry.version} className="border-l-2 border-violet-300/35 pl-3">
      <div className="flex flex-wrap items-baseline gap-2 text-xs text-white/60">
        <strong className="text-white/85">{entry.reviewerName}</strong>{work ? <span>基于{entry.deliveryVersion ? `第 ${entry.deliveryVersion} 次公开返稿` : "首次交付"}</span> : draft ? <button type="button" className="text-violet-200 underline underline-offset-2" onClick={() => onSelect(draft.version)}>查看退回稿 · {draft.label}</button> : <span>{fallback}</span>}
        <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString('zh-CN', {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time>
      </div>
      {entry.note && <p className="my-1 whitespace-pre-wrap break-words text-sm">{entry.note}</p>}
      <DispatchThumbnails files={entry.attachments} onPreview={(url,name)=>setPreview({url,name})}/>
    </li>;
    })}</ol>
    {preview && <FeedbackImagePreview image={preview} close={()=>setPreview(null)}/>}
  </section>;
}

export function ArtworkRevisionComposer({ disabled, submit }: { disabled: boolean; submit: (data: FormData) => Promise<void> }) {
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
    await submit(data);
  }
  return <form aria-label="退回修改工单" onSubmit={send} className="mt-3 space-y-2">
    <label htmlFor="artwork-revision-note" className="text-sm font-medium">修改要求</label>
    <DispatchImageField label="截图" files={files} busy={disabled} limit={maxFiles} onUpload={add}
      onRemove={i=>{release(files[i].url);setFiles(files.filter((_,index)=>i!==index));}}
      onPreview={url=>setEditing(url)}
      footerAction={<button type="submit" disabled={disabled || (!note.trim() && !files.length)} className="zaomeng-primary-button rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-40">提交工单并重新制作</button>}>
      <textarea id="artwork-revision-note" value={note} onChange={e=>setNote(e.target.value)} maxLength={2000} rows={3}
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
