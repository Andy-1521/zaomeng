"use client";

import { useEffect, useState } from "react";
import { formatDiamonds } from "@/lib/diamondWallet";
import WorkspaceSelect from "./WorkspaceSelect";
import FeedbackImagePreview from "./FeedbackImagePreview";
import OrderNumber from "./OrderNumber";
import { showToast } from "@/lib/toast";

const labels: Record<string, string> = { all: "全部", pending_assignment: "待接单", in_progress: "制作中", delivered: "待确认", completed: "已完成", cancelled: "已取消" };
type Artist = { id:string; name:string };
type Order = { userId:string; designerUserId:string|null; assignmentVersion:number|null; canAssign?:boolean; payment: { paidCents: number; savedCents: number } | null; hasAfterSale: boolean; hasOpenTickets?:boolean; revisionAwaitingReview: boolean; revisionCount: number; id: string; title: string; orderNumber: string; buyerName: string; designerName: string | null; status: string; deliveryHours: number; sourceImageUrl: string; comparisonImageUrl: string | null; createdAt: string };

function AssignArtist({order,onSaved}: {order:Order;onSaved:()=>void}) {
  const [open,setOpen] = useState(false);
  const [artists,setArtists] = useState<Artist[]>([]);
  const [selected,setSelected] = useState("");
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const label = order.status === "pending_assignment" ? "指派画师" : "更换画师";
  async function show() {
    setOpen(true); setBusy(true); setError("");
    try {
      const res = await fetch("/api/admin/dispatch-orders?view=artists",{cache:"no-store"});
      if (!res.ok) throw new Error("画师列表加载失败");
      const {artists} = await res.json();
      setArtists(artists.filter((a:Artist)=>a.id!==order.userId && a.id!==order.designerUserId));
    } catch(e) {setError(e instanceof Error ? e.message : "画师列表加载失败");}
    finally {setBusy(false);}
  }
  async function save() {
    setBusy(true); setError("");
    try {
      const res = await fetch("/api/admin/dispatch-orders",{method:"PATCH",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({orderId:order.id,designerId:selected,expectedStatus:order.status,
          expectedDesignerId:order.designerUserId,expectedVersion:order.assignmentVersion})});
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409) { showToast(data.message,"error"); onSaved(); return; }
        throw new Error(data.message || "指派失败");
      }
      showToast("接单画师已更新","success"); onSaved();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
    } catch(e) {setError(e instanceof Error ? e.message : "指派失败");}
    finally {setBusy(false);}
  }
  if (!open) return <button type="button" onClick={()=>void show()}>{label}</button>;
  return <div className="flex w-full flex-wrap items-center gap-2" aria-label={label}>
    {artists.length > 0 ? <WorkspaceSelect label="选择接单画师" value={selected} disabled={busy} onChange={setSelected}
      options={[{value:"",label:"选择接单画师"},...artists.map(a=>({value:a.id,label:a.name}))]}/> :
      <span className="text-white/60">{busy ? "正在读取画师…" : error || "暂无其他可接单画师"}</span>}
    {!!artists.length && <button type="button" disabled={!selected || busy} className="zaomeng-primary-button rounded-lg px-3 py-1.5 disabled:opacity-40" onClick={()=>void save()}>确认指派</button>}
    <button type="button" disabled={busy} onClick={()=>{setSelected("");setOpen(false);}}>取消</button>
    {error && !!artists.length && <span role="alert">{error}</span>}
  </div>;
}

export default function AdminDispatchQueue() {
  const [preview, setPreview] = useState<{url:string; name:string} | null>(null);
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Order[]>([]);
  const [more, setMore] = useState(false);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState("loading");
    async function load() {
      try {
        const params = new URLSearchParams({ status, page: String(page), keyword: search });
        const res = await fetch("/api/admin/dispatch-orders?" + params, { signal: controller.signal, cache: "no-store" });
        if (!res.ok) throw new Error();
        const json = await res.json();
        if (controller.signal.aborted) return;
        setRows(json.data);
        setMore(json.hasMore);
        setState("ready");
      } catch {
        if (!controller.signal.aborted) setState("error");
      }
    }
    void load();
    return () => controller.abort();
  }, [status, page, search, attempt]);
  return <section aria-label="外派订单" className="min-h-0 overflow-y-auto">
    <form className="mb-3 flex flex-wrap gap-2 rounded-xl border border-white/10 bg-white/[.025] p-3" onSubmit={e => { e.preventDefault(); setSearch(keyword.trim()); setPage(1); }}>
      <input type="search" aria-label="搜索派单" placeholder="订单号、图案名称、买家或画师" value={keyword} onChange={e => setKeyword(e.target.value)} className="zaomeng-input min-w-44 flex-1 rounded-lg px-3 py-2 text-sm" />
      <button className="zaomeng-ghost-button rounded-lg px-3 text-sm">搜索</button>
      <WorkspaceSelect label="派单状态" value={status} onChange={value => {setStatus(value); setPage(1);}}
        options={Object.entries(labels).map(([value,label]) => ({value,label}))} />
    </form>
    {state === "error" ? <button onClick={()=>setAttempt(n=>n+1)}>订单加载失败，点此重试</button> : state === "loading" ? <p role="status">正在加载订单…</p> : <>
      {!rows.length && <p className="p-5 text-center text-sm text-white/60">没有符合条件的订单</p>}
      {rows.map(order => <article key={order.id} className="mb-2 rounded-xl border border-white/10 bg-[#181820] p-4 text-sm">
        <div className="flex items-baseline justify-between gap-2"><h3 className="break-all font-semibold">{order.title}</h3><span className="shrink-0 rounded-md bg-violet-300/10 px-2 py-1 text-xs text-violet-200">{order.status === "delivered" && order.revisionAwaitingReview ? "修改稿待确认" : order.status === "delivered" && (order.hasOpenTickets ?? order.hasAfterSale) ? "售后中" : labels[order.status]}</span></div>
        <p className="my-1 flex flex-wrap gap-x-4 text-xs leading-6 text-white/65"><span>买家 · {order.buyerName}</span><span>画师 · {order.designerName || (order.status === "cancelled" ? "未接单" : "待接单")}</span><span>{order.deliveryHours} 小时</span><time>{new Date(order.createdAt).toLocaleString("zh-CN")}</time></p>
        <p className="mb-2 flex flex-wrap gap-x-3 text-xs text-white/70">
          {order.payment ? <><span>{order.status === "cancelled" ? "已退" : "实付"} {formatDiamonds(order.payment.paidCents)} 钻</span>
            {order.payment.savedCents > 0 && <span className="text-amber-200">VIP 已省 {formatDiamonds(order.payment.savedCents)} 钻</span>}</> : <span>暂无扣款记录</span>}
          {order.revisionCount > 0 && <span>已交付 {order.revisionCount} 次修改稿</span>}
        </p>
        <OrderNumber orderNumber={order.orderNumber} onCopy={async value=>{try {await navigator.clipboard.writeText(value); showToast("订单号已复制","success");} catch {showToast("请手动复制订单号","error");}}}/>
        <div className="mt-2 flex flex-wrap items-center gap-4 border-t border-white/10 pt-2 text-xs text-violet-200">
          {order.canAssign && <AssignArtist order={order} onSaved={()=>setAttempt(n=>n+1)} />}
          <button type="button" onClick={() => setPreview({url:order.sourceImageUrl, name:order.title + " · 需求原图"})}>查看需求原图</button>
          {order.comparisonImageUrl && <button type="button" onClick={() => setPreview({url:order.comparisonImageUrl!, name:order.title + " · 交付图"})}>查看交付图</button>}
        </div>
      </article>)}
      {(page>1 || more) && <div className="flex justify-center gap-4 py-3 text-xs"><button disabled={page===1} onClick={()=>setPage(n=>n-1)}>上一页</button>第 {page} 页<button disabled={!more} onClick={()=>setPage(n=>n+1)}>下一页</button></div>}
    </>}
    {preview && <FeedbackImagePreview image={preview} zoomable close={()=>setPreview(null)}/>}
  </section>;
}
