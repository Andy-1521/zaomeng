"use client";

import Button from "@/components/ui/Button";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { showToast } from "@/lib/toast";
import DispatchAccount, { type DispatchProfile } from "./DispatchAccount";

export type Candidate = DispatchProfile & { id:string };
type PickerProps = {
  title:string; label:string; menuLabel:string; roleLabel:string; profile:DispatchProfile|null;
  candidates:"artists"|"reviewers"; excluded:(string|null|undefined)[];
  save:(id:string)=>Promise<Response>; clear?:()=>Promise<Response>; onSaved?:()=>void;
};

export function DispatchAccountPicker(props:PickerProps) {
  const {label,profile} = props;
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLSpanElement>(null);
  const busy = useRef(false);
  const [snapshot, setSnapshot] = useState<PickerProps | null>(null);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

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
        const response = await fetch("/api/admin/dispatch-orders?view="+current.candidates, { signal: controller.signal, cache:"no-store" });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || current.roleLabel+"列表加载失败");
        if (!controller.signal.aborted) setCandidates(data[current.candidates].filter((person: Candidate) => !current.excluded.includes(person.id)));
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : current.roleLabel+"列表加载失败");
      }
    }
    void load();
    return () => controller.abort();
  }, [snapshot]);

  async function assign(person: Candidate|null) {
    if (!snapshot || busy.current || (!person && !snapshot.clear)) return;
    busy.current = true; setSaving(true); setError("");
    try {
      const response = person ? await snapshot.save(person.id) : await snapshot.clear!();
      const data = await response.json();
      if (!response.ok && response.status !== 409 && response.status !== 403) throw new Error(data.message || "改派失败");
      showToast(response.ok ? (person ? "已指派给" + person.name : "已清空审核员") : data.message || "订单已变化，请重新选择", response.ok ? "success" : "error");
      if (menu.current?.matches(":popover-open")) { menu.current.hidePopover(); trigger.current?.focus({preventScroll:true}); }
      snapshot.onSaved?.();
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
    setCandidates(null); setError(""); setSnapshot(props);
  }
  return <>
    <Button ref={trigger} type="button" title={label} aria-label={label + " · " + (profile?.name || props.title)}
      popoverTarget={id} aria-haspopup="menu" aria-expanded={!!snapshot} aria-controls={id} disabled={saving}
      className="inline-flex max-w-full items-center gap-1 rounded-full align-middle text-indigo-200 hover:bg-white/10 focus-visible:outline-indigo-300"
      onClick={event=>{event.preventDefault(); open();}} onKeyDown={e=>{if(e.key==="ArrowDown"){e.preventDefault();open();}}}>
      {profile ? <DispatchAccount profile={profile}/> : "待指派"}<span aria-hidden="true" className="pr-1 text-[10px]">{snapshot ? "▴" : "▾"}</span>
    </Button>
    <span id={id} ref={menu} popover="auto" role="menu" tabIndex={-1} aria-label={props.menuLabel}
      onToggle={e=>{if (e.newState==="closed") setSnapshot(null);}}
      onKeyDown={navigate} onClick={e=>e.stopPropagation()}
      className="fixed inset-auto m-0 w-56 max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-xl border border-[#40414f] bg-[#191a24] p-1.5 text-left text-white shadow-xl outline-none">
      {snapshot && <>
        <span className="block px-2 py-1 text-[11px] font-medium text-white/55">{label}</span>
        {candidates?.map(artist=><Button key={artist.id} type="button" role="menuitem" disabled={saving} onClick={()=>void assign(artist)}
          className="flex min-h-9 w-full items-center rounded-lg px-2 text-left hover:bg-white/10 focus:bg-white/10 focus:outline-none disabled:opacity-50">
          <DispatchAccount profile={artist} compact={false}/></Button>)}
        {snapshot.clear && <Button role="menuitem" type="button" disabled={saving} onClick={()=>void assign(null)}
          className="block min-h-9 w-full rounded-lg px-2 text-left text-sm text-white/75 hover:bg-white/10">清空审核员</Button>}
        {error ? <span role="alert" className="block px-2 py-2 text-xs text-rose-200">{error}</span> :
          (!candidates?.length || saving) && <span role="status" className="block px-2 py-2 text-xs text-white/60">{saving ? "正在改派…" : candidates ? "暂无其他"+props.roleLabel : "正在加载…"}</span>}
      </>}
    </span>
  </>;
}
