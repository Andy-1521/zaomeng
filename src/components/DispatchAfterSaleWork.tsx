"use client";

import CloseButton from "@/components/ui/CloseButton";
import Button from "@/components/ui/Button";
import { useEffect, useRef, useState } from "react";
import type { RevisionMessage } from '@/lib/dispatchRevisionConversation';
import { DispatchThumbnails } from './DispatchImageField';
import DispatchDraftFiles, { type DraftErrors } from "./DispatchDraftFiles";
import modal from "./FormDialog.module.css";
import { ArtworkRevisionComposer } from "./ArtworkRevisionTicket";
import { requestedHollow, suggestedRepair } from '@/lib/dispatchRevisionFinish';
import { isTicketChat } from '@/lib/dispatchTicketMessages';

type Method = "upload" | "artist" | "automation";
type Handoff = {jobVersion:number|null; ticketNo:number|null} & (
  {queued:false} | {queued:true; note:string; attachmentCount:number; plate:boolean}
);
type WorkStatus = { imageOnly:boolean; hollow:boolean; checkArtist?: {id:string;name:string}|null; jobId:string|null; automationHandoff?: Handoff | null; eligible: boolean; deliveryVersion: number; route: "manual" | "automation"; reason: string | null; afterSaleRevision?:string|null; afterSaleArtist?:string|null };

export default function DispatchAfterSaleWork({ orderId, ticketNo, initialMode = "artist", activeTask, buyerMessages, onPreview, onRefresh, onClose, onSent, onReview, selfDesk }: {
  selfDesk?:boolean;
  onReview:(id:string)=>void; initialMode?:Method; activeTask?:{jobVersion:number;mode:string;status:string}|null;
  buyerMessages:RevisionMessage[]; onPreview:(url:string,name:string)=>void; onRefresh:()=>void;
  orderId:string; ticketNo?:number; onClose:()=>void; onSent:()=>void;
}) {
  const [preferredMethod, setMethod] = useState<Method>(initialMode);
  const [effect, setEffect] = useState<File | null>(null);
  const [psd, setPsd] = useState<File | null>(null);
  const [fileErrors, setFileErrors] = useState<DraftErrors>({});
  const [reviewJob,setReviewJob] = useState("");
  const [conflict,setConflict] = useState(false);
  const latestId = buyerMessages.at(-1)?.id;
  const [buyerMessageId,setBuyerMessageId] = useState(latestId);
  const [messageConflict,setMessageConflict] = useState(false);
  const [extra,setExtra] = useState('');
  const noteList = useRef<HTMLOListElement>(null);
  const firstNew = buyerMessages.findIndex(message=>message.id === buyerMessageId) + 1;
  const newCount = buyerMessages.length - firstNew;
  const needsReview = !!ticketNo && (!latestId || messageConflict || newCount > 0);
  const [retry, setRetry] = useState(0);
  const [status, setStatus] = useState<WorkStatus | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [success, setSuccess] = useState("");
  const inFlight = useRef(false);
  const attempt = useRef<{ payload: string; id: string } | null>(null);
  const endpoint = `/api/dispatch/orders/${encodeURIComponent(orderId)}/after-sale-work`;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    async function read() {
      setError("");
      try {
        const response = await fetch(endpoint, { signal: abort.signal, cache: "no-store", headers:selfDesk ? {'x-dispatch-view':'hall'} : undefined });
        const result = await response.json();
        if (!response.ok || !result.data) throw new Error(result.message || "修稿状态读取失败");
        if (!abort.signal.aborted) setStatus(result.data);
      } catch (err) { if (!abort.signal.aborted) setError(err instanceof Error ? err.message : "修稿状态读取失败"); }
    }
    void read();
    return () => abort.abort();
  }, [endpoint, retry, selfDesk]);

  const resumeManual = activeTask?.mode === "manual" && ["queued","processing","failed"].includes(activeTask.status);
  const handoff = status?.automationHandoff;
  const queuedHandoff = handoff?.queued && handoff.ticketNo === ticketNo && activeTask?.jobVersion === handoff.jobVersion;
  // A failed manual task accepts replacement files but is never eligible for handoff.
  const staleTask = status && resumeManual && (activeTask.status === "failed"
    ? status.route !== "manual" || status.eligible || !!handoff
    : !queuedHandoff);
  function close() {
    if (inFlight.current) return;
    if (staleTask) onSent();
    onClose();
  }
  const available:Method[] = [];
  if (status?.eligible || resumeManual) available.push("upload");
  if (status?.eligible) available.push("artist");
  if (handoff && (!handoff.queued || queuedHandoff)) available.push("automation");
  const method = available.includes(preferredMethod) ? preferredMethod : available[0];
  const direct = method === "upload";
  const transfer = method === 'automation' && queuedHandoff;
  const additionalNote = transfer && !handoff.plate ? extra.trim() : '';
  const finish = requestedHollow(additionalNote);
  const filesReady = !fileErrors.effect && !fileErrors.psd && !!effect && (status?.imageOnly || !!psd);
  useEffect(()=>{
    const list = noteList.current;
    if (list) list.scrollTop = list.scrollHeight;
  },[latestId,status]);

  async function submit(data: FormData) {
    if (inFlight.current || !status || staleTask || conflict || needsReview || finish==='conflict' || !available.includes(method)) return;
    inFlight.current = true; setSending(true); setError("");
    try {
      const files = Array.from(data.values()).filter((entry): entry is File => entry instanceof File);
      if (method === "artist" && data.has("artistCheck") && status.checkArtist) data.set("checkArtistId",status.checkArtist.id);
      if (method === "artist" && status.afterSaleRevision) data.set("afterSaleRevision",status.afterSaleRevision);
      const payload = JSON.stringify([method, ticketNo, buyerMessageId, activeTask?.jobVersion, status.deliveryVersion, data.get("note"), data.get("artistCheck"), data.get("checkArtistId"), data.get("afterSaleRevision"), files.map(f => [f.name, f.size, f.lastModified])]);
      if (attempt.current?.payload !== payload) attempt.current = { payload, id: crypto.randomUUID() };
      if (ticketNo) data.set("ticketNo",String(ticketNo));
      if (ticketNo && buyerMessageId) data.set("buyerMessageId",buyerMessageId);
      data.set("clientId", attempt.current.id);
      data.set("deliveryVersion", String(status.deliveryVersion));
      if (direct && resumeManual) data.set("version",String(activeTask.jobVersion));
      if (method === "automation" && handoff) {
        data.set("target","automation");
        data.set("jobVersion",String(handoff.jobVersion ?? ""));
      }
      const response = method === "automation" && queuedHandoff
        ? await fetch(endpoint,{method:"PATCH",headers:{"Content-Type":"application/json",...(selfDesk && {'x-dispatch-view':'hall'})},body:JSON.stringify({
          deliveryVersion:status.deliveryVersion,jobVersion:handoff.jobVersion,ticketNo:handoff.ticketNo,buyerMessageId,
          ...(additionalNote && {additionalNote}),
        })})
        : await fetch(direct ? endpoint + (resumeManual ? "/manual-draft" : "/staff-draft") : endpoint,{method:"POST",body:data,headers:selfDesk ? {'x-dispatch-view':'hall'} : undefined});
      const result = await response.json();
      if (!response.ok || !result.success) {
        if (response.status === 409 && result.code === 'BUYER_MESSAGE_CHANGED' && ticketNo) {
          setMessageConflict(true);
          onRefresh();
          return;
        }
        if (response.status === 409) { setConflict(true); onSent(); }
        throw new Error(result.message || "提交修稿失败，请重试");
      }
      if (direct) setReviewJob(result.jobId ?? status.jobId);
      setSuccess(direct ? "手改稿已上传，等待审核。" : method === "artist" && status.afterSaleArtist ? `修稿任务已交给${status.afterSaleArtist}。` : result.route === "manual" ? "修稿任务已发给接单画师。" : "修稿任务已提交至制作队列。");
      onSent();
    } catch (err) { setError(err instanceof Error ? err.message : "连接失败，请重试"); }
    finally { inFlight.current = false; setSending(false); }
  }
  return <dialog ref={dialog} aria-label="提交内部修稿" className={`${modal.panel} ${modal.workspace} fixed inset-0 m-auto w-[min(30rem,92vw)] p-5 backdrop:bg-black/75 backdrop:backdrop-blur-sm`}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); close(); }}
    onDragEnter={e => e.stopPropagation()} onDragOver={e => e.stopPropagation()} onDrop={e => e.stopPropagation()}>
    <header className="mb-3 flex items-center justify-between gap-2"><h3 className="font-medium">内部修稿工单{ticketNo && ` · #${ticketNo}`}</h3>
      <CloseButton type="button" aria-label="关闭内部修稿" disabled={sending} onClick={close} /></header>
    {success ? <p role="status" className="text-sm text-emerald-200">{success} {reviewJob && <Button type="button" variant="secondary" onClick={()=>onReview(reviewJob)}>打开审稿</Button>}</p> : <>
      {staleTask && <p role="alert" className="mb-3 text-sm text-amber-200">修稿任务已更新，请核对最新进度。</p>}
      {conflict || staleTask ? <Button type="button" variant="secondary" onClick={close}>返回工单查看最新状态</Button> : status ? available.length > 0 ? <>
        {ticketNo && <section aria-label="本工单买家留言" className="mb-3 border-b border-white/10 pb-3 text-sm [overflow-wrap:anywhere]">
          <p className="mb-1 text-xs text-white/65">{buyerMessages.length > 1 ? `买家留言 · ${buyerMessages.length} 条` : '买家要求'}</p>
          <ol ref={noteList} className="max-h-[min(22dvh,10rem)] space-y-1 overflow-y-auto overscroll-contain">
            {buyerMessages.map((message,index)=><li key={message.id} tabIndex={-1} className={index >= firstNew ? 'text-amber-200' : 'text-white/90'}>
              <p className="whitespace-pre-wrap">{buyerMessages.length > 1 && <span className="mr-2 text-xs text-white/60">{message.ticketNo ? '申请' : isTicketChat(message) ? '沟通' : '补充'}</span>}{message.text}</p>
              <DispatchThumbnails files={message.attachments} onPreview={onPreview}/>
            </li>)}
          </ol>
          {needsReview && <div role="alert" className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200">
            {newCount ? <>买家新增 {newCount} 条留言，草稿已保留。
              <Button type="button" variant="secondary" disabled={sending} onClick={()=>{
                (noteList.current?.children[firstNew] as HTMLElement | undefined)?.focus();
                setBuyerMessageId(latestId);
                setMessageConflict(false);
                setError('');
              }}>核对新留言</Button></> : <>请重新读取本工单最新留言，草稿已保留。
              <Button type="button" variant="secondary" disabled={sending} onClick={onRefresh}>重新读取</Button></>}
          </div>}
        </section>}
        {activeTask?.status === 'processing' && <p className="mb-2 text-xs text-amber-200">画师已接手，上传手改稿或转交后，原画师将无法再提交本轮稿件。</p>}
        <div className="mb-3 flex w-fit max-w-full flex-wrap gap-1 rounded-lg bg-[var(--zm-control)] p-1" role="group" aria-label="修稿方式">
          {available.map(choice => <Button key={choice} type="button" aria-pressed={method === choice} disabled={sending || needsReview}
            variant="segment" className="max-w-full whitespace-normal break-all"
            onClick={()=>{setMethod(choice);setError("");}}>{{upload:"上传手改稿",artist:status.afterSaleArtist ? `交给${status.afterSaleArtist}` : status.route === "automation" ? "交给画师修改" : "交给接单画师",automation:"转交自动画师"}[choice]}</Button>)}
        </div>
        {transfer ? <section aria-label="转交给画师的内容" className="space-y-3 text-sm">
          <div>
            <p className="mb-1 text-xs text-white/65">原修改要求{handoff.attachmentCount > 0 && ` · 原附件 ${handoff.attachmentCount} 份`}</p>
            <p className="max-h-28 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{handoff.note || '无文字要求'}</p>
          </div>
          {handoff.plate ? <p>按已确认平面制版</p> : <label className="block">转交补充说明
            <textarea aria-label="转交补充说明" value={extra} rows={3} maxLength={2000} disabled={sending}
              className="zaomeng-input mt-2 block w-full resize-y p-3 text-base sm:text-sm"
              placeholder="选填，买家聊天不会自动转发" onChange={e=>{setExtra(e.target.value);setError('');}}/>
          </label>}
          <div className="flex items-center justify-between gap-3">
            {finish==='conflict' ? <p role="alert" className="text-xs text-rose-200">实底和镂空要求冲突</p> :
              <span aria-live="polite" className="text-xs text-white/65">{typeof finish==='boolean' ? '本轮' : '当前'}{(finish ?? status.hollow) ? '镂空' : '实底'}</span>}
            <Button variant="primary" type="button" disabled={sending || needsReview || finish==='conflict'} onClick={()=>void submit(new FormData())}>{sending ? "转交中…" : "确认转交"}</Button>
          </div>
        </section> : direct ? <form onSubmit={e => {
          e.preventDefault(); if (!filesReady) return;
          const form = new FormData(); form.set("effect",effect);
          if (psd && !status.imageOnly) form.set("psd",psd);
          void submit(form);
        }}>
          <DispatchDraftFiles effect={effect} psd={psd} errors={fileErrors} setErrors={setFileErrors} disabled={sending} imageOnly={status.imageOnly}
            setEffect={file=>{attempt.current=null;setEffect(file);}} setPsd={file=>{attempt.current=null;setPsd(file);}}/>
          <Button variant="primary" type="submit" disabled={sending || needsReview || !filesReady} className="mt-3">{sending ? "正在上传…" : "提交审核"}</Button>
        </form> : null}
        {status.eligible && <div hidden={direct || transfer}>
          <ArtworkRevisionComposer initialNote={ticketNo && !needsReview ? suggestedRepair(buyerMessages) : ''}
            hollow={status.hollow} artistName={method === "artist" ? status.checkArtist?.name : undefined} disabled={direct || !!transfer || sending || needsReview} submitLabel={method === "automation" ? "提交并转交自动画师" : "提交修稿要求"} submit={submit} />
        </div>}

      </> : <p className="text-sm text-white/70">{status.reason || "当前订单无法发起修稿"}</p>
        : !error && <p role="status" className="text-sm text-white/60">正在读取工单…</p>}
      {error && <div role="alert" className="mt-2 text-xs text-rose-200">{error} {!status && <Button type="button" onClick={() => setRetry(value => value + 1)}>重试</Button>}</div>}
    </>}
  </dialog>;
}
