'use client';

import type { AccountProfile } from "@/lib/accountIdentity";
import Button from "@/components/ui/Button";
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { artistCheckIds, artistCheckInstructions } from "@/lib/dispatchArtistChecks";
import WorkspaceSelect from "./WorkspaceSelect";
import DispatchImageField from './DispatchImageField';
import ChatTextarea from './ChatTextarea';
import ReviewScreenshotEditor from './ReviewScreenshotEditor';
import { MAX_DISPATCH_REVISION_ATTACHMENTS as maxFiles, isPsdName, revisionFileError } from '@/lib/dispatchRevision';

export type ArtworkRevisionEntry = {
  version: number; kind?:string; artistCheck?: string; ticketNo?: number | null; deliveryVersion?: number; draftVersion?: number | null; round?: number | null; reviewerAccount?: AccountProfile; reviewerName: string; note: string; attachments: {name: string; size: number; url: string}[]; createdAt: string;
};

type ReplyChoice = 'recommended' | 'request-photo' | 'custom';

export function ArtworkRevisionComposer({ disabled, submit, submitLabel = '提交工单并重新制作', chat = false, artistName, reviewHint, requestPhoto }: { requestPhoto?:()=>void; reviewHint?:string; artistName?: string; disabled: boolean; submitLabel?: string; chat?: boolean; submit: (data: FormData) => Promise<void | boolean> }) {
  const [artistCheck,setArtistCheck] = useState('');
  const [note,setNote] = useState('');
  const [choice, setChoice] = useState<ReplyChoice | null>(null);
  const drafts = useRef<Partial<Record<ReplyChoice, string>>>({});
  const noteId = useId();
  const noteField = useRef<HTMLTextAreaElement>(null);
  const [files,setFiles] = useState<{ file: File; url: string; name: string }[]>([]);
  const [editing,setEditing] = useState<string | null>(null);
  const [error,setError] = useState('');
  const submitting = useRef(false);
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
  function choose(next: ReplyChoice) {
    drafts.current[choice ?? 'custom'] = note;
    const template = next === 'recommended' ? '先按可见图案、重复元素和画面结构补全遮挡处；模糊、反光部位可临摹重绘或单独生成后拼回。保留已确认部分的比例、位置和风格。先提交完整效果图与对比图，标注推测补全的位置，等我确认画面后再做 PSD 分层。无法判断的文字、标识不要擅自编造，单独标出。' : '';
    setChoice(next);
    setNote(drafts.current[next] ?? template.slice(0, 2000));
    if (next === 'request-photo') requestPhoto?.();
    else if (next === 'custom') noteField.current?.focus({preventScroll:true});
  }
  function add(selected: File[]) {
    if (disabled) return;
    if (selected.length + files.length > maxFiles) { setError('每条消息最多添加 3 个附件'); return; }
    const invalid = selected.map(revisionFileError).find(Boolean);
    if (invalid) { setError(invalid); return; }
    setError(''); setFiles([...files,...selected.map(entry)]);
  }
  async function send(e: FormEvent) {
    e.preventDefault();
    if (disabled || submitting.current || (!note.trim() && !files.length)) return;
    const data = new FormData();
    data.set('note',note.trim());
    if (artistName && artistCheck) data.set('artistCheck', artistCheck);
    files.forEach(({file})=>data.append('files',file));
    submitting.current = true;
    try {
      if (await submit(data) === true) {
        files.forEach(f=>release(f.url)); setFiles([]); setNote(''); setArtistCheck(''); setError('');
        drafts.current = {}; setChoice(null);
      }
    } finally { submitting.current = false; }
  }
  return <form aria-label={chat ? "画师对话" : "退回修改工单"} onSubmit={send} className="mt-3 space-y-2">
    {reviewHint && <fieldset disabled={disabled} className="min-w-0 space-y-1 text-sm"><legend className="mb-1 font-medium text-white/80">如何处理这些疑点？</legend>
      {([
        ['recommended', '先补全或重绘，出对比图确认'],
        ['request-photo', '联系用户补充清晰图'],
        ['custom', '自定义'],
      ] as const).map(([key,label],index) => <label key={key} className={'flex min-w-0 cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 leading-5 hover:bg-white/[.04] '+(choice === key ? 'bg-white/[.07] text-white' : 'text-white/75')}>
        <input type="radio" name={noteId+'-choice'} value={key} checked={choice === key} onChange={()=>choose(key)} className="mt-1 size-3.5 shrink-0 accent-violet-300" />
        <span className="min-w-0 break-words">{index+1}. {label}{key === 'recommended' && <span className="ml-1 inline-block whitespace-nowrap text-violet-200">（推荐）</span>}</span>
      </label>)}
    </fieldset>}
    {choice === 'request-photo' && requestPhoto && <Button variant="secondary" type="button" disabled={disabled} onClick={requestPhoto}>打开买家沟通</Button>}
    <label htmlFor={noteId} className={chat ? "sr-only" : "text-sm font-medium"}>修改要求</label>
    {artistName && <details className="text-xs text-white/65">
      <summary className="w-fit cursor-pointer py-1">后续接单提醒{artistCheck ? " · 已选择" : "（可选）"}</summary>
      <p className="my-2">发送时保存所选核对项，{artistName}以后接单时也会收到。</p>
      <WorkspaceSelect label="后续接单提醒" value={artistCheck} disabled={disabled} onChange={setArtistCheck}
        options={[{value:"", label:"仅反馈本单"}, ...artistCheckIds.map(key => ({value:key, label:artistCheckInstructions[key]}))]} />
    </details>}
    <DispatchImageField revisionFiles label="附件" files={files} busy={disabled} limit={maxFiles} onUpload={add}
      onRemove={i=>{release(files[i].url);setFiles(files.filter((_,index)=>i!==index));}}
      onPreview={url=>setEditing(url)}
      footerAction={<Button variant="primary" type="submit" disabled={disabled || (!note.trim() && !files.length)} className="rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-40">{submitLabel}</Button>}>
      <ChatTextarea enterToSend={chat} ref={noteField} id={noteId} value={note} onChange={e=>{setNote(e.target.value); if (reviewHint && !choice) setChoice('custom');}} maxLength={2000} rows={chat ? 2 : 3}
        placeholder="写下要改的地方，粘贴截图或拖入图片、PSD…" disabled={disabled}
        className={chat ? undefined : "resize-y"} />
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
