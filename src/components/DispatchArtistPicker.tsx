"use client";

import Button from "@/components/ui/Button";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useUser } from "@/contexts/UserContext";
import { showToast } from "@/lib/toast";
import DispatchAccount, { type DispatchProfile } from "./DispatchAccount";

type Artist = DispatchProfile & { id: string; isSelf: boolean };
type AssignmentOrder = { id: string; title: string; userId?: string; designerUserId?: string | null;
  assignmentArtist?: DispatchProfile | null; designerAccount?: DispatchProfile | null; productionArtistId?: string | null;
  assignmentVersion?: number | null; status: string; designerName: string | null };

export default function DispatchArtistPicker({ order, onSaved }: { order: AssignmentOrder; onSaved?: () => void }) {
  const { user } = useUser();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLSpanElement>(null);
  const busy = useRef(false);
  const [snapshot, setSnapshot] = useState<AssignmentOrder | null>(null);
  const [artists, setArtists] = useState<Artist[] | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const profile = order.assignmentArtist ?? order.designerAccount ?? (order.designerName ? {name:order.designerName} : null);
  const assignedToMe = !!user && (order.productionArtistId ?? order.designerUserId) === user.id;
  const label = profile ? "更换画师" : "指派画师";

  useLayoutEffect(() => {
    if (!snapshot) return;
    const popup = menu.current!;
    const anchor = trigger.current!;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 10;
      const above = rect.top - 10;
      const flip = below < Math.min(popup.scrollHeight, 272) && above > below;
      popup.style.maxHeight = Math.min(272, Math.max(44, flip ? above : below)) + "px";
      popup.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - popup.offsetWidth - 8)) + "px";
      popup.style.top = (flip ? rect.top - popup.offsetHeight - 4 : rect.bottom + 4) + "px";
    };
    popup.showPopover();
    place();
    popup.focus({preventScroll:true});
    const observer = new ResizeObserver(place);
    observer.observe(popup);
    window.addEventListener("scroll",place,true);
    window.addEventListener("resize",place);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll",place,true);
      window.removeEventListener("resize",place);
    };
  }, [snapshot]);

  useEffect(() => {
    if (!snapshot) return;
    const controller = new AbortController();
    const current = snapshot;
    async function load() {
      try {
        const response = await fetch("/api/admin/dispatch-orders?view=artists", { signal: controller.signal, cache:"no-store" });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "画师列表加载失败");
        if (!controller.signal.aborted) setArtists(data.artists.filter((artist: Artist) =>
          artist.id !== current.userId && artist.id !== (current.productionArtistId ?? current.designerUserId)));
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "画师列表加载失败");
      }
    }
    void load();
    return () => controller.abort();
  }, [snapshot]);

  async function assign(artist: Artist) {
    if (!snapshot || busy.current) return;
    busy.current = true; setSaving(true); setError("");
    try {
      const response = await fetch("/api/admin/dispatch-orders", { method:"PATCH", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({ orderId:snapshot.id, designerId:artist.id, expectedDesignerId:snapshot.designerUserId ?? null,
          expectedVersion:snapshot.assignmentVersion ?? null, expectedStatus:snapshot.status }) });
      const data = await response.json();
      if (!response.ok && response.status !== 409) throw new Error(data.message || "改派失败");
      showToast(response.ok ? (artist.isSelf ? "已指派给你，可在「我接的单」中制作" : "已指派给" + artist.name) : data.message || "订单已变化，请重新选择画师", response.ok ? "success" : "error");
      if (menu.current?.matches(":popover-open")) { menu.current.hidePopover(); trigger.current?.focus({preventScroll:true}); }
      onSaved?.();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "改派失败";
      setError(message);
      if (!menu.current?.matches(":popover-open")) showToast(message,"error");
    } finally {busy.current = false; setSaving(false);}
  }

  function navigate(event: KeyboardEvent<HTMLSpanElement>) {
    event.stopPropagation();
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      menu.current?.hidePopover();
      trigger.current?.focus({preventScroll:true});
      return;
    }
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    if (!options.length) return;
    const index = options.indexOf(document.activeElement as HTMLButtonElement);
    const target = {ArrowDown:(index+1)%options.length, ArrowUp:index<=0 ? options.length-1 : index-1, Home:0, End:options.length-1}[event.key];
    if (target !== undefined) {event.preventDefault(); options[target].focus();}
  }

  function open() {
    if (busy.current) return;
    if (menu.current?.matches(":popover-open")) {menu.current.hidePopover(); return;}
    setArtists(null); setError(""); setSnapshot({...order});
  }
  return <>
    <Button ref={trigger} type="button" title={label} aria-label={label + " · " + (profile?.name || order.title) + (assignedToMe ? "（本人）" : "")}
      popoverTarget={id} aria-haspopup="menu" aria-expanded={!!snapshot} aria-controls={id} disabled={saving}
      className="inline-flex max-w-full items-center gap-1 rounded-full align-middle text-indigo-200 hover:bg-white/10 focus-visible:outline-indigo-300"
      onClick={event=>{event.preventDefault(); open();}} onKeyDown={e=>{if(e.key==="ArrowDown"){e.preventDefault();open();}}}>
      {profile ? <DispatchAccount profile={profile}/> : "待指派"}{assignedToMe && <span className="shrink-0 text-xs">本人</span>}<span aria-hidden="true" className="pr-1 text-[10px]">{snapshot ? "▴" : "▾"}</span>
    </Button>
    <span id={id} ref={menu} popover="auto" role="menu" tabIndex={-1} aria-label="选择接单画师"
      onToggle={e=>{if (e.newState==="closed") setSnapshot(null);}}
      onKeyDown={navigate} onClick={e=>e.stopPropagation()}
      className="fixed inset-auto m-0 w-56 max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-xl border border-[#40414f] bg-[#191a24] p-1.5 text-left text-white shadow-xl outline-none">
      {snapshot && <>
        <span className="block px-2 py-1 text-[11px] font-medium text-white/55">{label}</span>
        {artists?.map(artist=><Button key={artist.id} type="button" role="menuitem" disabled={saving} onClick={()=>void assign(artist)}
          className="flex min-h-9 w-full items-center rounded-lg px-2 text-left hover:bg-white/10 focus:bg-white/10 focus:outline-none disabled:opacity-50">
          <DispatchAccount profile={artist} compact={false}/>{artist.isSelf && <span className="ml-auto shrink-0 pl-2 text-xs text-indigo-200">指派给我</span>}</Button>)}
        {error ? <span role="alert" className="block px-2 py-2 text-xs text-rose-200">{error}</span> :
          (!artists?.length || saving) && <span role="status" className="block px-2 py-2 text-xs text-white/60">{saving ? "正在改派…" : artists ? "暂无其他可接单画师" : "正在加载画师…"}</span>}
      </>}
    </span>
  </>;
}
