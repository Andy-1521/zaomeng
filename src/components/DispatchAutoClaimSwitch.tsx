"use client";

import Button from "@/components/ui/Button";
import { ChevronDown, Layers, MonitorCheck, MonitorOff, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from "react";
import { describeAutoClaimActivity, type AutoClaimActivity, type ClaimOwner } from "@/lib/dispatchAutoClaimStatus";
import { showToast } from "@/lib/toast";

const endpoint = "/api/admin/dispatch-orders/auto-claim";
const ownerNames = { legacy: '原画师', windows: 'Windows 画师', paused: '已停领' };
const actionStyle = 'min-h-8 whitespace-nowrap text-sky-200 underline underline-offset-4 disabled:text-white/55 disabled:no-underline';

export default function DispatchAutoClaimSwitch() {
  const [enabled,setEnabled] = useState<boolean | null>(null);
  const [busy,setBusy] = useState(false);
  const [failed,setFailed] = useState(false);
  const [expanded,setExpanded] = useState(false);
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

  const status = !failed && sample ? describeAutoClaimActivity(sample.activity, now - sample.startedAt) : null;
  const station = status?.station;
  const control = status?.control;

  async function save(input: { enabled: boolean } | { owner: ClaimOwner; previous: ClaimOwner }) {
    if (writing.current) return;
    writing.current = true;
    invalidateReads();
    setBusy(true);
    try {
      const res = await fetch(endpoint,{method:"PATCH",headers:{"Content-Type":"application/json"},
        body:JSON.stringify(input),signal:AbortSignal.timeout(12_000)});
      const data = await res.json();
      if (!res.ok) {
        showToast(data.message || "保存失败，请重新核对接单设置","error");
        setFailed(true);
        return;
      }
      if ('owner' in input) {
        if (data.owner !== input.owner) throw Error();
        showToast(input.owner === 'paused' ? '已停止取单，在制订单继续处理' : `取单端已设为${ownerNames[input.owner]}`, 'success');
      } else {
        if (data.enabled !== input.enabled) throw Error();
        setEnabled(data.enabled);
        showToast(data.enabled ? control?.owner === 'paused' ? '已开启自动接单设置，取单端仍暂停' : '已开启自动接单'
          : '已暂停接新单，已接订单继续制作','success');
      }
    } catch {
      setFailed(true);
      showToast("保存结果未知，请核对接单设置","error");
    } finally {
      writing.current=false;
      if ('owner' in input) {
        setSample(undefined);
        await refresh();
      }
      setBusy(false);
    }
  }

  function changeOwner(owner: ClaimOwner) {
    if (!control || writing.current || !sample) return;
    const previous = control.owner;
    const prompt = owner === 'paused' ? `确认停止${ownerNames[previous]}取单？在制订单继续处理。` :
      `确认由${ownerNames[owner]}接管制作队列？取单后可能产生生图费用。`;
    if (!window.confirm(`${prompt}\n自动接新单设置不变。`)) return;
    // The confirmation may have been left open past the last heartbeat.
    const current = describeAutoClaimActivity(sample.activity, Date.now() - sample.startedAt)?.control;
    if (!current || (owner === 'windows' && !current.windowsReady)) {
      showToast('取单端状态已过期，请刷新后确认', 'error');
      void refresh();
      return;
    }
    void save({owner,previous});
  }
  const detail = [station?.label, station?.load, station?.detail, status?.leased && '全站有自动单在制'].filter(Boolean).join(' · ');
  const Indicator = station?.warning ? TriangleAlert : station?.load ? MonitorCheck : MonitorOff;
  return <>
    {failed ? <Button type="button" className="text-xs text-amber-200 underline" onClick={refresh}>重新读取接单设置</Button> :
      <Button type="button" role="switch" aria-label="自动接单" aria-checked={enabled === true} disabled={enabled === null || busy}
        title="控制新订单的自动接取；不改变取单端" onClick={()=>void save({enabled:!enabled})}
        className="inline-flex h-8 shrink-0 items-center gap-2 rounded-full border border-white/15 px-3 text-xs text-white/85 disabled:opacity-55">
        <span aria-hidden="true" className={'inline-flex h-4 w-7 items-center rounded-full p-0.5 ' + (enabled ? 'justify-end bg-emerald-500/80' : 'bg-white/20')}>
          <span className="h-3 w-3 rounded-full bg-white" />
        </span>{enabled === null ? "读取接单设置…" : "自动接单"}
      </Button>}
    <div role="group" aria-label="取单状态" className={'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-white/65 tabular-nums' + (expanded ? ' order-1 basis-full' : '')}>
      {status ? <>
        <Button type="button" aria-label="取单详情" aria-expanded={expanded} aria-controls="dispatch-station-details"
          title={detail || '取单详情'} aria-description={detail}
          className={'inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap hover:text-white ' + (station?.warning ? 'text-amber-200' : station?.load ? 'text-emerald-300' : 'text-white/65')}
          onClick={()=>setExpanded(value=>!value)}>
          <Indicator size={17} aria-hidden/>
          {control?.owner === 'paused' ? '已停领' : enabled === false ? '暂停接新单' : control?.owner === 'legacy' ? '原画师取单' : station?.warning ? station.detail || '离线' : !station?.load ? '状态未知' : null}
          {station?.load && <><Layers size={14} aria-hidden/>{station.load.replace(/^在制 /,'')}</>}
          <ChevronDown size={14} aria-hidden className={expanded ? 'rotate-180' : undefined}/>
        </Button>
        {expanded && station && <>
          <span className={station.warning ? 'text-amber-200' : station.load ? 'text-emerald-300' : 'text-white/80'}>
            {station.label}{control?.windowsReady && control.owner !== 'windows' && ' · 待命'}{station.load && ` · ${station.load}`}
          </span>
          {station.detail && <span className="text-amber-200">{station.detail}</span>}
        </>}
        {!expanded && enabled && control?.owner !== 'paused' && !station?.warning && !status.leased && status.ordinary !== '近90秒有轮询' &&
          <span className="text-amber-200">普通：{status.ordinary}</span>}
        {expanded && status.leased && <span className="whitespace-nowrap text-sky-200"
          title="按网站的有效自动制作租约判断，包含普通单和试单，不代表已出图或已完成">全站有自动单在制</span>}
        <div id="dispatch-station-details" hidden={!expanded} className="basis-full">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-white/10 pt-1">
            {control && <div role="group" aria-label="取单端" className="flex flex-wrap items-center gap-x-3 text-white/85">
              <span className="whitespace-nowrap">取单端：{ownerNames[control.owner]}</span>
              {control.owner === 'paused' ? <>
                <Button type="button" className={actionStyle} disabled={busy} onClick={()=>changeOwner('legacy')}>原画师接管</Button>
                <Button type="button" className={actionStyle} disabled={busy || !control.windowsReady}
                  title={control.windowsReady ? undefined : '等待 Windows 画师在线、自检通过且空闲'}
                  onClick={()=>changeOwner('windows')}>Windows 接管</Button>
              </> : <Button type="button" className={actionStyle} disabled={busy} onClick={()=>changeOwner('paused')}>停止取单</Button>}
            </div>}
            <span className="whitespace-nowrap">普通：{status.ordinary}</span>
            <span className="whitespace-nowrap">试单：{status.trial}</span>
            {station?.history && <span>{station.history}</span>}
          </div>
        </div>
      </> : "取单状态未知"}
    </div>
  </>;
}
