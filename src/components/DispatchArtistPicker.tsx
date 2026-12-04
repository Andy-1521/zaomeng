"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { showToast } from "@/lib/toast";
import modal from "./FormDialog.module.css";

type Artist = { id: string; name: string };
type AssignmentOrder = { id: string; title: string; userId?: string; designerUserId?: string | null;
  assignmentArtist?: { name: string } | null; productionArtistId?: string | null; assignmentVersion?: number | null; status: string; designerName: string | null };

export default function DispatchArtistPicker({ order, children, onSaved }: { order: AssignmentOrder; children: ReactNode; onSaved?: () => void }) {
  const [snapshot, setSnapshot] = useState<AssignmentOrder | null>(null);
  const [artists, setArtists] = useState<Artist[] | null>(null);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const currentName = order.assignmentArtist?.name ?? order.designerName;
  const label = currentName ? "更换画师" : "指派画师";

  useEffect(() => {
    if (!snapshot) return;
    const currentOrder = snapshot;
    const controller = new AbortController();
    dialog.current?.showModal();
    async function load() {
      try {
        const response = await fetch("/api/admin/dispatch-orders?view=artists", { signal: controller.signal, cache: "no-store" });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "画师列表加载失败");
        setArtists(data.artists.filter((artist: Artist) => artist.id !== currentOrder.userId && artist.id !== (currentOrder.productionArtistId ?? currentOrder.designerUserId)));
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "画师列表加载失败");
      }
    }
    void load();
    return () => controller.abort();
  }, [snapshot]);

  async function save() {
    if (!snapshot || saving || !selected) return;
    setSaving(true); setError("");
    try {
      const response = await fetch("/api/admin/dispatch-orders", { method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: snapshot.id, designerId: selected, expectedDesignerId: snapshot.designerUserId ?? null,
          expectedVersion: snapshot.assignmentVersion ?? null, expectedStatus: snapshot.status }) });
      const data = await response.json();
      if (!response.ok && response.status !== 409) throw new Error(data.message || "改派失败");
      showToast(response.ok ? "接单画师已更新" : data.message || "订单已变化，请重新选择画师", response.ok ? "success" : "error");
      dialog.current?.close();
      onSaved?.();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "改派失败"); }
    finally { setSaving(false); }
  }

  return <><button type="button" title={label} aria-label={label + " · " + (currentName || order.title)}
    aria-haspopup="dialog" className="inline-flex max-w-full items-center gap-1 rounded-full align-middle text-indigo-200 hover:bg-white/10 focus-visible:outline-indigo-300"
    onClick={() => {setArtists(null); setSelected(""); setError(""); setSnapshot(order);}}>
    {children}<span aria-hidden="true" className="pr-1 text-[10px]">▾</span>
  </button>{snapshot && createPortal(<dialog ref={dialog} aria-label={label}
    className={modal.panel + " fixed inset-0 m-auto w-[min(22rem,92vw)] p-0 backdrop:bg-black/65"}
    onClick={event=>event.stopPropagation()} onKeyDown={event=>event.stopPropagation()}
    onCancel={event=>{if (saving) event.preventDefault();}} onClose={()=>setSnapshot(null)}>
    <header className={modal.header}><h2>{label}</h2><button className={modal.close} disabled={saving} onClick={()=>dialog.current?.close()} aria-label="关闭画师选择">×</button></header>
    <div className="space-y-3 px-5 pb-5">
      <p className="break-words text-sm text-white/65">{snapshot.title}</p>
      {artists?.length ? <select autoFocus aria-label="选择接单画师" value={selected} disabled={saving} onChange={e=>setSelected(e.target.value)}
        className="w-full rounded-lg border px-3 py-2 text-sm"><option value="">选择接单画师</option>{artists.map(artist=><option key={artist.id} value={artist.id}>{artist.name}</option>)}</select> :
        !error && <p role="status" className="text-sm text-white/65">{artists ? "暂无其他可接单画师" : "正在加载画师…"}</p>}
      {error && <p role="alert" className="text-sm text-rose-200">{error}</p>}
    </div><footer className={modal.footer + " justify-end"}><button className={modal.primary + " zaomeng-primary-button disabled:opacity-45"}
      disabled={!selected || saving} onClick={()=>void save()}>{saving ? "保存中…" : "确认指派"}</button></footer>
  </dialog>, document.body)}</>;
}
