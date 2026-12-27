"use client";

import Button from "@/components/ui/Button";
import { Check } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { showToast } from "@/lib/toast";
import DispatchAccount, { type DispatchProfile } from "./DispatchAccount";
import styles from "./DispatchAccount.module.css";

export type Candidate = DispatchProfile & { id:string; isSelf?:boolean; isAutomation?:boolean };
type PickerProps = {
  title:string; label:string; menuLabel:string; roleLabel:string; profile:DispatchProfile|null; identityLabel?:string;
  menuNote?:string; savedMessage?:(person: Candidate)=>string;
  candidates:"artists"|"reviewers"; excluded:(string|null|undefined)[];
  option?:{label:string;hint:string;checked:boolean;toggle:()=>Promise<Response>;success:string};
  save:(id:string)=>Promise<Response>; clear?:()=>Promise<Response>; onSaved?:()=>void;
};

export function DispatchAccountPicker(props:PickerProps) {
  const {label,profile,identityLabel} = props;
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

  async function assign(person: Candidate|null,option?:PickerProps['option']) {
    if (!snapshot || busy.current || (!person && !option && !snapshot.clear)) return;
    busy.current = true; setSaving(true); setError("");
    try {
      const response = option ? await option.toggle() : person ? await snapshot.save(person.id) : await snapshot.clear!();
      const data = await response.json();
      if (!response.ok && response.status !== 409 && response.status !== 403) throw new Error(data.message || "改派失败");
      const success=option?.success ?? (person ? snapshot.savedMessage?.(person) ?? "已指派给" + person.name : "已清空审核员");
      showToast(response.ok ? success : data.message || "订单已变化，请重新选择", response.ok ? "success" : "error");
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
    <Button ref={trigger} type="button" title={profile ? `${label} · ${profile.name}` : label} aria-label={label + " · " + (profile?.name || props.title)}
      popoverTarget={id} aria-haspopup="menu" aria-expanded={!!snapshot} aria-controls={id} disabled={saving}
      className={styles.trigger}
      onClick={event=>{event.preventDefault(); open();}} onKeyDown={e=>{if(e.key==="ArrowDown"){e.preventDefault();open();}}}>
      <DispatchAccount profile={profile} identityLabel={identityLabel} expandable/>
    </Button>
    <span id={id} ref={menu} popover="auto" role="menu" tabIndex={-1} aria-label={props.menuLabel}
      onToggle={e=>{if (e.newState==="closed") setSnapshot(null);}}
      onKeyDown={navigate} onClick={e=>e.stopPropagation()}
      className="fixed inset-auto m-0 w-56 max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-lg border border-[#40414f] bg-[#191a24] p-1.5 text-left whitespace-normal break-words text-white shadow-xl outline-none">
      {snapshot && <>
        <span className="block px-2 py-1 text-[11px] font-medium text-white/55">{snapshot.label}</span>
        {snapshot.option && <Button role="menuitemcheckbox" aria-checked={snapshot.option.checked} aria-label={snapshot.option.label}
          type="button" disabled={saving} onClick={()=>void assign(null,snapshot.option)}
          className="mb-1 block w-full rounded-md px-2 py-2 text-left hover:bg-white/10 focus:bg-white/10 focus:outline-none">
          <span className="flex items-center gap-2 text-sm font-medium">
            <span className={`flex size-4 shrink-0 items-center justify-center rounded border ${snapshot.option.checked ? 'border-emerald-400 bg-emerald-400 text-black' : 'border-white/45'}`}>
              {snapshot.option.checked && <Check size={13} strokeWidth={3} aria-hidden/>}
            </span>{snapshot.option.label}
          </span>
          <span className="mt-1 block text-xs leading-5 text-white/70">{snapshot.option.hint}</span>
        </Button>}
        {snapshot.menuNote && <span className="block px-2 pb-1 text-xs text-amber-200">{snapshot.menuNote}</span>}
        {candidates?.map(artist=><Button key={artist.id} type="button" role="menuitem" disabled={saving} onClick={()=>void assign(artist)}
          className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-white/10 focus:bg-white/10 focus:outline-none disabled:opacity-50">
          <DispatchAccount profile={artist} compact={false}/>
          {snapshot.candidates === "artists" && (artist.isSelf || artist.isAutomation !== undefined) &&
            <span className="ml-auto shrink-0 text-xs text-white/65">{artist.isSelf ? "我 · 人工" : artist.isAutomation ? "自动" : "人工"}</span>}
        </Button>)}
        {snapshot.clear && <Button role="menuitem" type="button" disabled={saving} onClick={()=>void assign(null)}
          className="block min-h-9 w-full rounded-lg px-2 text-left text-sm text-white/75 hover:bg-white/10">清空审核员</Button>}
        {error ? <span role="alert" className="block px-2 py-2 text-xs text-rose-200">{error}</span> :
          (!candidates?.length || saving) && <span role="status" className="block px-2 py-2 text-xs text-white/60">{saving ? "正在保存…" : candidates ? "暂无其他"+props.roleLabel : "正在加载…"}</span>}
      </>}
    </span>
  </>;
}
