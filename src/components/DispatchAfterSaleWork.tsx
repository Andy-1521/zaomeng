"use client";

import CloseButton from "@/components/ui/CloseButton";
import Button from "@/components/ui/Button";
import { useEffect, useRef, useState } from "react";
import DispatchDraftFiles from "./DispatchDraftFiles";
import { ArtworkRevisionComposer } from "./ArtworkRevisionTicket";

type Method = "upload" | "artist" | "automation";
type WorkStatus = { checkArtist?: {id:string;name:string}|null; jobId:string|null; automationHandoff?: {jobVersion:number|null; ticketNo:number|null; queued:boolean} | null; eligible: boolean; deliveryVersion: number; route: "manual" | "automation"; reason: string | null };

export default function DispatchAfterSaleWork({ orderId, ticketNo, initialMode = "artist", activeTask, onClose, onSent, onReview }: {
  onReview:(id:string)=>void; initialMode?:Method; activeTask?:{jobVersion:number;mode:string;status:string}|null;
  orderId:string; ticketNo?:number; onClose:()=>void; onSent:()=>void;
}) {
  const [preferredMethod, setMethod] = useState<Method>(initialMode);
  const [effect, setEffect] = useState<File | null>(null);
  const [psd, setPsd] = useState<File | null>(null);
  const [reviewJob,setReviewJob] = useState("");
  const [conflict,setConflict] = useState(false);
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
        const response = await fetch(endpoint, { signal: abort.signal, cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.data) throw new Error(result.message || "修稿状态读取失败");
        if (!abort.signal.aborted) setStatus(result.data);
      } catch (err) { if (!abort.signal.aborted) setError(err instanceof Error ? err.message : "修稿状态读取失败"); }
    }
    void read();
    return () => abort.abort();
  }, [endpoint, retry]);

  const resumeManual = activeTask?.mode === "manual" && ["queued","failed"].includes(activeTask.status);
  const handoff = status?.automationHandoff;
  const queuedHandoff = handoff?.queued && handoff.ticketNo === ticketNo;
  const available:Method[] = [];
  if (status?.eligible || resumeManual) available.push("upload");
  if (status?.eligible) available.push("artist");
  if (handoff && (!handoff.queued || queuedHandoff)) available.push("automation");
  const method = available.includes(preferredMethod) ? preferredMethod : available[0];
  const direct = method === "upload";
  async function submit(data: FormData) {
    if (inFlight.current || !status || !available.includes(method)) return;
    inFlight.current = true; setSending(true); setError("");
    try {
      const files = Array.from(data.values()).filter((entry): entry is File => entry instanceof File);
      if (method === "artist" && data.has("artistCheck") && status.checkArtist) data.set("checkArtistId",status.checkArtist.id);
      const payload = JSON.stringify([method, ticketNo, activeTask?.jobVersion, status.deliveryVersion, data.get("note"), data.get("artistCheck"), data.get("checkArtistId"), files.map(f => [f.name, f.size, f.lastModified])]);
      if (attempt.current?.payload !== payload) attempt.current = { payload, id: crypto.randomUUID() };
      if (ticketNo) data.set("ticketNo",String(ticketNo));
      data.set("clientId", attempt.current.id);
      data.set("deliveryVersion", String(status.deliveryVersion));
      if (direct && resumeManual) data.set("version",String(activeTask.jobVersion));
      if (method === "automation" && handoff) {
        data.set("target","automation");
        data.set("jobVersion",String(handoff.jobVersion ?? ""));
      }
      const response = method === "automation" && queuedHandoff
        ? await fetch(endpoint,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({
          deliveryVersion:status.deliveryVersion,jobVersion:handoff.jobVersion,ticketNo:handoff.ticketNo,
        })})
        : await fetch(direct ? endpoint + (resumeManual ? "/manual-draft" : "/staff-draft") : endpoint,{method:"POST",body:data});
      const result = await response.json();
      if (!response.ok || !result.success) {
        if (response.status === 409) { setConflict(true); onSent(); }
        throw new Error(result.message || "提交修稿失败，请重试");
      }
      if (direct) setReviewJob(result.jobId ?? status.jobId);
      setSuccess(direct ? "手改稿已上传，等待审核。" : result.route === "manual" ? "修稿任务已发给接单画师。" : "修稿任务已提交至制作队列。");
      onSent();
    } catch (err) { setError(err instanceof Error ? err.message : "连接失败，请重试"); }
    finally { inFlight.current = false; setSending(false); }
  }
  return <dialog ref={dialog} aria-label="提交内部修稿" className="fixed inset-0 m-auto max-h-[85dvh] w-[min(30rem,92vw)] overflow-y-auto rounded-2xl border border-white/15 bg-[#121723] p-5 text-white backdrop:bg-black/65"
    onCancel={e => { e.preventDefault(); e.stopPropagation(); if (!inFlight.current) onClose(); }}
    onDragEnter={e => e.stopPropagation()} onDragOver={e => e.stopPropagation()} onDrop={e => e.stopPropagation()}>
    <header className="mb-3 flex items-center justify-between gap-2"><h3 className="font-medium">内部修稿工单{ticketNo && ` · #${ticketNo}`}</h3>
      <CloseButton type="button" aria-label="关闭内部修稿" disabled={sending} onClick={onClose} /></header>
    {success ? <p role="status" className="text-sm text-emerald-200">{success} {reviewJob && <Button type="button" variant="secondary" onClick={()=>onReview(reviewJob)}>打开审稿</Button>}</p> : <>
      {conflict ? <Button type="button" variant="secondary" onClick={onClose}>返回工单查看最新状态</Button> : status ? available.length > 0 ? <>
        <div className="mb-3 flex flex-wrap gap-2 text-xs" role="group" aria-label="修稿方式">
          {available.map(choice => <Button key={choice} type="button" aria-pressed={method === choice} disabled={sending}
            variant="secondary"
            onClick={()=>{setMethod(choice);setError("");}}>{{upload:"上传手改稿",artist:status.route === "automation" ? "交给画师修改" : "交给接单画师",automation:"转交自动画师"}[choice]}</Button>)}
        </div>
        {method === "automation" && queuedHandoff ? <div>
          <p className="text-sm text-white/70">接手画师会收到上版交付文件和本轮修改要求，返稿后由你审核。</p>
          <Button variant="primary" type="button" disabled={sending} className="mt-3" onClick={()=>void submit(new FormData())}>{sending ? "转交中…" : "确认转交"}</Button>
        </div> : direct ? <form onSubmit={e => {
          e.preventDefault(); if (!effect || !psd) return;
          const form = new FormData(); form.set("effect",effect); form.set("psd",psd); void submit(form);
        }}>
          <DispatchDraftFiles effect={effect} psd={psd} setEffect={setEffect} setPsd={setPsd} disabled={sending}/>
          <Button variant="primary" type="submit" disabled={sending || !effect || !psd} className="mt-3">{sending ? "正在上传…" : "提交审核"}</Button>
        </form> : <ArtworkRevisionComposer artistName={method === "artist" ? status.checkArtist?.name : undefined} disabled={sending} submitLabel={method === "automation" ? "提交并转交自动画师" : "提交修稿要求"} submit={submit} />}

      </> : <p className="text-sm text-white/70">{status.reason || "当前订单无法发起修稿"}</p>
        : !error && <p role="status" className="text-sm text-white/60">正在读取工单…</p>}
      {error && <div role="alert" className="mt-2 text-xs text-rose-200">{error} {!status && <Button type="button" onClick={() => setRetry(value => value + 1)}>重试</Button>}</div>}
    </>}
  </dialog>;
}
