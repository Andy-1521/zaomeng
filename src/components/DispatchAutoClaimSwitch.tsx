"use client";

import Button from "@/components/ui/Button";
import { useCallback, useEffect, useRef, useState } from "react";
import { describeAutoClaimActivity, type AutoClaimActivity } from "@/lib/dispatchAutoClaimStatus";
import { showToast } from "@/lib/toast";

const endpoint = "/api/admin/dispatch-orders/auto-claim";

export default function DispatchAutoClaimSwitch() {
  const [enabled,setEnabled] = useState<boolean | null>(null);
  const [busy,setBusy] = useState(false);
  const [failed,setFailed] = useState(false);
  const [sample,setSample] = useState<{activity?: AutoClaimActivity; startedAt: number}>();
  const [now,setNow] = useState(0);
  const sequence = useRef(0);
  const writing = useRef(false);
  const invalidateReads = useCallback(() => { sequence.current++; },[]);
  const refresh = useCallback(async () => {
    if (writing.current || document.hidden) return;
    const id = ++sequence.current;
    const startedAt = Date.now();
    try {
      const res = await fetch(endpoint,{cache:"no-store",signal:AbortSignal.timeout(12_000)});
      const data = await res.json();
      if (!res.ok || typeof data.enabled !== "boolean") throw Error();
      if (id !== sequence.current) return;
      setEnabled(data.enabled);
      setSample({activity:data.activity,startedAt});
      setNow(Date.now());
      setFailed(false);
    } catch { if (id === sequence.current) setFailed(true); }
  },[]);
  useEffect(()=>{
    const initial = window.setTimeout(refresh,0);
    const tick = () => { if (!document.hidden) setNow(Date.now()); };
    const resume = () => { tick(); void refresh(); };
    const clock = window.setInterval(tick,1_000);
    const poll = window.setInterval(refresh,30_000);
    window.addEventListener("focus",resume);
    document.addEventListener("visibilitychange",resume);
    return () => {
      invalidateReads();
      window.clearTimeout(initial);
      window.clearInterval(clock);
      window.clearInterval(poll);
      window.removeEventListener("focus",resume);
      document.removeEventListener("visibilitychange",resume);
    };
  },[refresh,invalidateReads]);

  async function toggle() {
    if (writing.current || enabled === null) return;
    writing.current = true;
    invalidateReads();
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
  const status = !failed && sample && describeAutoClaimActivity(sample.activity, now - sample.startedAt);
  return <>
    {failed ? <Button type="button" className="text-xs text-amber-200 underline" onClick={refresh}>重新读取接单设置</Button> :
      <Button type="button" role="switch" aria-label="自动接单" aria-checked={enabled === true} disabled={enabled === null || busy}
        title="控制新订单的自动接取；已接订单继续制作" onClick={toggle}
        className="inline-flex h-8 shrink-0 items-center gap-2 rounded-full border border-white/15 px-3 text-xs text-white/85 disabled:opacity-55">
        <span aria-hidden="true" className={'inline-flex h-4 w-7 items-center rounded-full p-0.5 ' + (enabled ? 'justify-end bg-emerald-500/80' : 'bg-white/20')}>
          <span className="h-3 w-3 rounded-full bg-white" />
        </span>{enabled === null ? "读取接单设置…" : enabled ? "自动接单已开" : "自动接单已关"}
      </Button>}
    <div role="group" aria-label="取单状态" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-white/65 tabular-nums max-[1239px]:order-1 max-[1239px]:basis-full">
      {status ? <>
        <span className="whitespace-nowrap">普通：{status.ordinary}</span>
        <span className="whitespace-nowrap">试单：{status.trial}</span>
        {status.leased && <span className="whitespace-nowrap text-sky-200"
          title="按网站的有效自动制作租约判断，包含普通单和试单，不代表已出图或已完成">有自动单在制</span>}
      </> : "取单状态未知"}
    </div>
  </>;
}
