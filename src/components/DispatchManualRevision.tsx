"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { DispatchThumbnails } from "./DispatchImageField";
import FeedbackImagePreview from "./FeedbackImagePreview";

type ManualTask = {
  effectUrl?:string|null; psdUrl?:string|null; version: number; note: string; attachments: {name: string; url: string; size: number}[]; canSubmit: boolean;
};

export default function DispatchManualRevision({orderId, status, onSubmitted}: {
  orderId: string; status: "queued" | "review" | "failed"; onSubmitted: () => void;
}) {
  const endpoint = "/api/dispatch/orders/" + encodeURIComponent(orderId) + "/after-sale-work";
  const [task, setTask] = useState<ManualTask | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{name: string; url: string} | null>(null);
  const [effect, setEffect] = useState<File | null>(null);
  const [psd, setPsd] = useState<File | null>(null);
  const clientId = useRef("");
  const submitting = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setTask(null);
    setError("");
    async function load() {
      try {
        const response = await fetch(endpoint, {cache:"no-store",signal:controller.signal});
        const result = await response.json();
        if (!response.ok || !result.data?.manualTask) throw new Error(result.message || "当前没有制作任务");
        setTask(result.data.manualTask);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "读取制作要求失败");
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt, endpoint, status]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!task?.canSubmit || !effect || !psd || submitting.current) return;
    if (!effect.size || effect.size > 15 * 1024 * 1024 || !psd.size || psd.size > 120 * 1024 * 1024) {
      setError("请选择 15 MB 内的效果图和 120 MB 内的 PSD"); return;
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    const files = new FormData();
    clientId.current ||= crypto.randomUUID();
    files.set("clientId",clientId.current);
    files.set("version",String(task.version));
    files.set("effect",effect);
    files.set("psd",psd);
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
    } finally { submitting.current = false; setBusy(false); }
  }
  return <section aria-label="画师制作任务" className="mt-4 rounded-xl border border-violet-200/20 bg-violet-300/[.035] p-4">
    <h3 className="text-sm font-semibold">制作要求</h3>
    {!task && !error && <p role="status" className="mt-2 text-xs text-white/60">正在读取制作要求…</p>}
    {error && <div role="alert" className="mt-2 text-sm text-rose-200">{error}{!task && <button type="button" onClick={() => {clientId.current = ""; setEffect(null); setPsd(null); setAttempt(value => value + 1);}} className="ml-2 underline">重新加载</button>}</div>}
    {task && <>
      {task.note && <p className="my-2 whitespace-pre-wrap break-words text-sm">{task.note}</p>}
      {(task.effectUrl || task.psdUrl) && <div className="my-2 flex gap-3 text-xs text-violet-200">
        {task.effectUrl && <button type="button" onClick={()=>setPreview({url:task.effectUrl!,name:"上版效果图"})}>查看上版效果图</button>}
        {task.psdUrl && <a href={task.psdUrl}>下载上版 PSD</a>}
      </div>}
      <DispatchThumbnails files={task.attachments} onPreview={(url,name) => setPreview({url,name})} />
      {task.canSubmit ? <form aria-label="提交稿件审核" onSubmit={submit} className="mt-3 space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          {(["effect","psd"] as const).map(kind => <label key={kind} className="block min-w-0 text-xs text-white/65">{kind === "effect" ? "效果图" : "分层 PSD"}
            <input type="file" required disabled={busy} accept={kind === "effect" ? "image/png,image/jpeg,image/webp" : ".psd"}
              className="mt-1 block w-full min-w-0 rounded-lg border border-white/10 p-2 file:mr-2 file:text-violet-200" onChange={e => {
                clientId.current = "";
                (kind === "effect" ? setEffect : setPsd)(e.target.files?.[0] ?? null);
              }} />
          </label>)}
        </div>
        <button type="submit" disabled={busy || !effect || !psd} className="zaomeng-primary-button rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-40">{busy ? "正在提交…" : "提交稿件审核"}</button>
      </form> : <p role="status" className="mt-3 text-xs text-violet-200">稿件已提交，等待审核。</p>}
    </>}
    {preview && <FeedbackImagePreview image={preview} zoomable close={() => setPreview(null)} />}
  </section>;
}
