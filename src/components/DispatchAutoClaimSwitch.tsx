"use client";

import Button from "@/components/ui/Button";
import { useCallback, useEffect, useRef, useState } from "react";
import { showToast } from "@/lib/toast";

const endpoint = "/api/admin/dispatch-orders/auto-claim";

export default function DispatchAutoClaimSwitch() {
  const [enabled,setEnabled] = useState<boolean | null>(null);
  const [busy,setBusy] = useState(false);
  const [failed,setFailed] = useState(false);
  const sequence = useRef(0);
  const writing = useRef(false);
  const refresh = useCallback(async () => {
    if (writing.current) return;
    const id = ++sequence.current;
    try {
      const res = await fetch(endpoint,{cache:"no-store"});
      const data = await res.json();
      if (!res.ok || typeof data.enabled !== "boolean") throw Error();
      if (id === sequence.current) { setEnabled(data.enabled); setFailed(false); }
    } catch { if (id === sequence.current) setFailed(true); }
  },[]);
  useEffect(()=>{
    void refresh();
    window.addEventListener("focus",refresh);
    return () => { sequence.current++; window.removeEventListener("focus",refresh); };
  },[refresh]);

  async function toggle() {
    if (writing.current || enabled === null) return;
    writing.current = true;
    sequence.current++;
    setBusy(true);
    try {
      const res = await fetch(endpoint,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({enabled:!enabled})});
      const data = await res.json();
      if (!res.ok || typeof data.enabled !== "boolean") throw Error(data.message || "保存失败");
      setEnabled(data.enabled);
      showToast(data.enabled ? "已开启自动接单" : "已暂停接新单，已接订单继续制作","success");
    } catch (e) {
      setFailed(true);
      showToast(e instanceof Error ? e.message : "自动接单设置保存失败","error");
    } finally { writing.current=false; setBusy(false); }
  }
  if (failed) return <Button type="button" className="text-xs text-amber-200 underline" onClick={refresh}>重新读取接单设置</Button>;
  return <Button type="button" role="switch" aria-label="自动接单" aria-checked={enabled === true} disabled={enabled === null || busy}
    title="控制新订单的自动接取；已接订单继续制作" onClick={toggle}
    className="inline-flex h-8 shrink-0 items-center gap-2 rounded-full border border-white/15 px-3 text-xs text-white/85 disabled:opacity-55">
    <span aria-hidden="true" className={'inline-flex h-4 w-7 items-center rounded-full p-0.5 ' + (enabled ? 'justify-end bg-emerald-500/80' : 'bg-white/20')}>
      <span className="h-3 w-3 rounded-full bg-white" />
    </span>{enabled === null ? "读取接单设置…" : enabled ? "自动接单已开" : "自动接单已关"}
  </Button>;
}
