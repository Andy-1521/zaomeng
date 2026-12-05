"use client";

import { useEffect, useState } from "react";
import type { AccountProfile } from "@/lib/accountIdentity";
import { AccountIdentity } from "./AccountIdentity";
import Button from "./ui/Button";

type Entry = {id:number; action:"claim"|"release"|"assign"; at:string; actor:AccountProfile; previous:AccountProfile|null; next:AccountProfile|null};
type ArtistRelease = { id: string; reason: string; at: string | null; artist: AccountProfile };
const titles = {claim:"接手审核",release:"释放审核",assign:"管理员指派"};
export default function DispatchReviewerHistory({orderId}:{orderId:string}) {
  const [entries,setEntries] = useState<Entry[]>([]);
  const [releases,setReleases] = useState<ArtistRelease[]>([]);
  const [error,setError] = useState("");
  const [attempt,setAttempt] = useState(0);
  useEffect(()=>{
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/dispatch/orders/"+encodeURIComponent(orderId)+"/reviewer",{cache:"no-store",signal:controller.signal});
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "审核分配记录加载失败");
        if (!controller.signal.aborted) { setEntries(data.history ?? []); setReleases(data.artistReleases ?? []); setError(""); }
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "审核分配记录加载失败");
      }
    }
    void load();
    return ()=>controller.abort();
  },[orderId,attempt]);
  if (error) return <p role="alert" className="text-xs">{error} <Button onClick={()=>setAttempt(n=>n+1)}>重试</Button></p>;
  if (!entries.length && !releases.length) return null;
  return <>{entries.length > 0 && <section className="space-y-2"><h3 className="text-sm font-semibold">审核分配记录</h3>
    <ol className="divide-y divide-white/10">{entries.map(entry=><li key={entry.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 text-xs">
      <strong>{titles[entry.action]}</strong><AccountIdentity account={entry.actor}/>
      {entry.action==="assign" && <>{entry.previous ? <AccountIdentity account={entry.previous}/> : "待接手"} → {entry.next ? <AccountIdentity account={entry.next}/> : "待接手"}</>}
      <time dateTime={entry.at} className="text-white/60">{new Date(entry.at).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})}</time>
    </li>)}</ol>
  </section>}
    {releases.length > 0 && <section className="space-y-2"><h3 className="text-sm font-semibold">画师放弃接单记录</h3>
      <ol className="divide-y divide-white/10">{releases.map(entry => <li key={entry.id} className="space-y-1 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2"><AccountIdentity account={entry.artist}/>
          {entry.at && <time dateTime={entry.at} className="text-white/60">{new Date(entry.at).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})}</time>}
        </div>{entry.reason && <p className="whitespace-pre-wrap break-words">{entry.reason}</p>}
      </li>)}</ol></section>}
  </>;
}
