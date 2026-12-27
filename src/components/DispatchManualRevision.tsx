"use client";

import FileAction from "@/components/ui/FileAction";
import Button from "@/components/ui/Button";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { DispatchThumbnails } from "./DispatchImageField";
import DispatchDraftFiles, { type DraftErrors } from "./DispatchDraftFiles";
import FeedbackImagePreview from "./FeedbackImagePreview";

type ManualTask = {
  imageOnly: boolean;
  ticketNo?: number | null; startedAt?: string | null;
  feedback?: {version:number; note:string} | null;
  effectUrl?:string|null; psdUrl?:string|null; version: number; note: string; attachments: {name: string; url: string; size: number}[]; canSubmit: boolean;
};

type Props = {
  orderId: string; status: "queued" | "processing" | "review" | "failed"; onSubmitted: () => void;
};

export default function DispatchManualRevision(props: Props) {
  // Keep any local draft selection when the artist acknowledges the task.
  return <RevisionTask key={`${props.orderId}:${props.status === "processing" ? "queued" : props.status}`} {...props}/>;
}

function RevisionTask({orderId, status, onSubmitted}: Props) {
  const endpoint = "/api/dispatch/orders/" + encodeURIComponent(orderId) + "/after-sale-work";
  const [task, setTask] = useState<ManualTask | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [action, setAction] = useState<"start" | "submit" | null>(null);
  const busy = action !== null;
  const [preview, setPreview] = useState<{name: string; url: string} | null>(null);
  const [effect, setEffect] = useState<File | null>(null);
  const [psd, setPsd] = useState<File | null>(null);
  const [fileErrors, setFileErrors] = useState<DraftErrors>({});
  const filesReady = !fileErrors.effect && !fileErrors.psd && !!effect && (task?.imageOnly || !!psd);
  const feedback = task?.canSubmit ? task.feedback : null;
  const note = task?.note ?? '';
  // Only split an exact final message. A later supplement may change the instructions.
  const lastIsFeedback = !!feedback?.note && (note === feedback.note || note.endsWith('\n'+feedback.note));
  const brief = lastIsFeedback ? note.slice(0,-feedback.note.length).trimEnd() : note;
  const clientId = useRef("");
  const submitting = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, {cache:"no-store",signal:controller.signal});
        const result = await response.json();
        if (!response.ok || !result.data?.manualTask) throw new Error(result.message || "当前没有制作任务");
        if (!controller.signal.aborted) setTask({...result.data.manualTask, imageOnly:result.data.imageOnly === true});
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "读取制作要求失败");
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt, endpoint, status]);
  async function start() {
    if (!task?.ticketNo || task.startedAt || submitting.current) return;
    submitting.current = true;
    setAction("start");
    setError("");
    try {
      const response = await fetch(endpoint + "/start", {method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({ticketNo:task.ticketNo,version:task.version})});
      const result = await response.json();
      if (!response.ok || !result.success) {
        if (response.status === 403 || response.status === 409) {
          setTask(null);
          window.dispatchEvent(new Event("dispatchOrdersChanged"));
        }
        throw new Error(result.message || "开始修稿失败");
      }
      setTask({...task,version:result.version,startedAt:result.startedAt});
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "开始修稿失败");
    } finally { submitting.current = false; setAction(null); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!task?.canSubmit || !filesReady || submitting.current) return;
    if (!effect.size || effect.size > 15 * 1024 * 1024 || (!task.imageOnly && (!psd?.size || psd.size > 120 * 1024 * 1024))) {
      setError(task.imageOnly ? "请选择 15 MB 内的效果图" : "请选择 15 MB 内的效果图和 120 MB 内的 PSD"); return;
    }
    submitting.current = true;
    setAction("submit");
    setError("");
    const files = new FormData();
    clientId.current ||= crypto.randomUUID();
    files.set("clientId",clientId.current);
    files.set("version",String(task.version));
    files.set("effect",effect);
    if (psd && !task.imageOnly) files.set("psd",psd);
    try {
      const response = await fetch(endpoint + "/manual-draft", {method:"POST",body:files});
      const result = await response.json();
      if (!response.ok || !result.success) {
        if (response.status === 409) setTask(null);
        throw new Error(result.message || "稿件提交失败");
      }
      setTask({...task,canSubmit:false});
      setEffect(null);
      setPsd(null);
      onSubmitted();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "稿件提交失败");
    } finally { submitting.current = false; setAction(null); }
  }
  return <section aria-label="画师制作任务" className="mt-4 rounded-xl border border-violet-200/20 bg-violet-300/[.035] p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">制作要求{task?.ticketNo && ` · 工单 #${task.ticketNo}`}</h3>
      {task?.ticketNo && task.canSubmit && (task.startedAt
        ? <time dateTime={task.startedAt} role="status" className="text-xs text-emerald-200">已接手 · {new Date(task.startedAt).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})}</time>
        : status === "queued" && <Button variant="secondary" type="button" disabled={busy} onClick={()=>void start()}>{action === "start" ? "正在接手…" : "开始修稿"}</Button>)}
    </div>
    {!task && !error && <p role="status" className="mt-2 text-xs text-white/60">正在读取制作要求…</p>}
    {error && <div role="alert" className="mt-2 text-sm text-rose-200">{error}{!task && <Button type="button" onClick={() => {clientId.current = ""; setEffect(null); setPsd(null); setFileErrors({}); setError(""); setAttempt(value => value + 1);}} className="ml-2 underline">重新加载</Button>}</div>}
    {task && <>
      {(feedback || task.effectUrl || task.psdUrl) && <div role="group" aria-label="上版文件" className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        {feedback && <strong className="text-sm font-medium text-amber-200">V{feedback.version} 已退回</strong>}
        {task.effectUrl && <FileAction action="view" onClick={()=>setPreview({url:task.effectUrl!,name:feedback ? `已退回 · V${feedback.version} 效果图` : '上版效果图'})} />}
        {task.psdUrl && <FileAction action="psd" href={task.psdUrl} />}
      </div>}
      {feedback && <p aria-label="退回意见" className="mt-1 whitespace-pre-wrap break-words text-sm text-amber-100">{feedback.note || '请查看退回标注。'}</p>}
      {brief && <div className="my-2 text-sm">
        {feedback && <span className="text-xs text-white/60">{lastIsFeedback ? '此前要求' : '完整制作要求'}</span>}
        <p className="whitespace-pre-wrap break-words">{brief}</p>
      </div>}
      <DispatchThumbnails files={task.attachments} onPreview={(url,name) => setPreview({url,name})} />
      {task.canSubmit ? <form aria-label="提交稿件审核" onSubmit={submit} className="mt-3 space-y-3">
        <DispatchDraftFiles effect={effect} psd={psd} errors={fileErrors} setErrors={setFileErrors} disabled={busy} imageOnly={task.imageOnly}
          setEffect={file => {clientId.current=""; setEffect(file);}} setPsd={file => {clientId.current=""; setPsd(file);}}/>
        <Button variant="primary" type="submit" disabled={busy || !filesReady} className="rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-40">{action === "submit" ? "正在提交…" : "提交稿件审核"}</Button>
      </form> : <p role="status" className="mt-3 text-xs text-violet-200">稿件已提交，等待审核。</p>}
    </>}
    {preview && <FeedbackImagePreview image={preview} zoomable close={() => setPreview(null)} />}
  </section>;
}
