"use client";

import { useEffect, useRef, useState } from "react";
import { ArtworkRevisionComposer } from "./ArtworkRevisionTicket";

type WorkStatus = { eligible: boolean; deliveryVersion: number; route: "manual" | "automation"; reason: string | null };

export default function DispatchAfterSaleWork({ orderId, ticketNo, onClose, onSent }: { orderId: string; ticketNo?:number; onClose: () => void; onSent: () => void }) {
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

  async function submit(data: FormData) {
    if (inFlight.current || !status?.eligible) return;
    inFlight.current = true; setSending(true); setError("");
    try {
      const files = data.getAll("files").filter((entry): entry is File => entry instanceof File);
      const payload = JSON.stringify([status.deliveryVersion, data.get("note"), files.map(f => [f.name, f.size, f.lastModified])]);
      if (attempt.current?.payload !== payload) attempt.current = { payload, id: crypto.randomUUID() };
      if (ticketNo) data.set("ticketNo",String(ticketNo));
      data.set("clientId", attempt.current.id);
      data.set("deliveryVersion", String(status.deliveryVersion));
      const response = await fetch(endpoint, { method: "POST", body: data });
      const result = await response.json();
      if (!response.ok || !result.success) {
        if (response.status === 409) { setStatus(null); setRetry(value => value + 1); }
        throw new Error(result.message || "提交修稿失败，请重试");
      }
      setSuccess(result.route === "manual" ? "修稿任务已发给原画师。" : "修稿任务已提交至制作队列。");
      onSent();
    } catch (err) { setError(err instanceof Error ? err.message : "连接失败，请重试"); }
    finally { inFlight.current = false; setSending(false); }
  }
  return <dialog ref={dialog} aria-label="提交内部修稿" className="fixed inset-0 m-auto max-h-[85dvh] w-[min(30rem,92vw)] overflow-y-auto rounded-2xl border border-white/15 bg-[#121723] p-5 text-white backdrop:bg-black/65"
    onCancel={e => { e.preventDefault(); e.stopPropagation(); if (!inFlight.current) onClose(); }}
    onDragEnter={e => e.stopPropagation()} onDragOver={e => e.stopPropagation()} onDrop={e => e.stopPropagation()}>
    <header className="mb-3 flex items-center justify-between gap-2"><h3 className="font-medium">内部修稿工单{ticketNo && ` · #${ticketNo}`}</h3>
      <button type="button" aria-label="关闭内部修稿" disabled={sending} onClick={onClose} className="rounded-lg px-2 py-1 text-sm text-white/65">关闭</button></header>
    {success ? <p role="status" className="text-sm text-emerald-200">{success}</p> : <>
      {status ? status.eligible ? <>
        <p className="text-xs text-white/65">{status.deliveryVersion ? `第 ${status.deliveryVersion} 次返稿` : "首次交付"} · 接收方为{status.route === "manual" ? "原画师" : "彩绘制作端"}</p>
        <ArtworkRevisionComposer disabled={sending} submit={submit} />
      </> : <p className="text-sm text-white/70">{status.reason || "当前订单无法发起修稿"}</p>
        : !error && <p role="status" className="text-sm text-white/60">正在读取工单…</p>}
      {error && <div role="alert" className="mt-2 text-xs text-rose-200">{error} {!status && <button type="button" onClick={() => setRetry(value => value + 1)}>重试</button>}</div>}
    </>}
  </dialog>;
}
