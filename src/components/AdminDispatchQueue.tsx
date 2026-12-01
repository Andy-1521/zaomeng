"use client";

import { useEffect, useState } from "react";
import { formatDiamonds } from "@/lib/diamondWallet";
import WorkspaceSelect from "./WorkspaceSelect";
import OrderNumber from "./OrderNumber";
import { showToast } from "@/lib/toast";

const labels: Record<string, string> = { all: "全部", pending_assignment: "待接单", in_progress: "制作中", delivered: "待确认", completed: "已完成" };
type Order = { payment: { paidCents: number; savedCents: number } | null; hasAfterSale: boolean; revisionAwaitingReview: boolean; revisionCount: number; id: string; title: string; orderNumber: string; buyerName: string; designerName: string | null; status: string; deliveryHours: number; sourceImageUrl: string; comparisonImageUrl: string | null; createdAt: string };

export default function AdminDispatchQueue() {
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
  return <section aria-label="派单订单" className="min-h-0 overflow-y-auto">
    <form className="mb-3 flex flex-wrap gap-2 rounded-xl border border-white/10 bg-white/[.025] p-3" onSubmit={e => { e.preventDefault(); setSearch(keyword.trim()); setPage(1); }}>
      <input type="search" aria-label="搜索派单" placeholder="订单号、图案名称、买家或画师" value={keyword} onChange={e => setKeyword(e.target.value)} className="zaomeng-input min-w-44 flex-1 rounded-lg px-3 py-2 text-sm" />
      <button className="zaomeng-ghost-button rounded-lg px-3 text-sm">搜索</button>
      <WorkspaceSelect label="派单状态" value={status} onChange={value => {setStatus(value); setPage(1);}}
        options={Object.entries(labels).map(([value,label]) => ({value,label}))} />
    </form>
    {state === "error" ? <button onClick={()=>setAttempt(n=>n+1)}>订单加载失败，点此重试</button> : state === "loading" ? <p role="status">正在加载订单…</p> : <>
      {!rows.length && <p className="p-5 text-center text-sm text-white/60">没有符合条件的订单</p>}
      {rows.map(order => <article key={order.id} className="mb-2 rounded-xl border border-white/10 bg-[#181820] p-4 text-sm">
        <div className="flex items-baseline justify-between gap-2"><h3 className="break-all font-semibold">{order.title}</h3><span className="shrink-0 rounded-md bg-violet-300/10 px-2 py-1 text-xs text-violet-200">{order.status === "delivered" && order.hasAfterSale ? (order.revisionAwaitingReview ? "修改稿待确认" : "售后中") : labels[order.status]}</span></div>
        <p className="my-1 flex flex-wrap gap-x-4 text-xs leading-6 text-white/65"><span>买家 · {order.buyerName}</span><span>画师 · {order.designerName || "待接单"}</span><span>{order.deliveryHours} 小时</span><time>{new Date(order.createdAt).toLocaleString("zh-CN")}</time></p>
        <p className="mb-2 flex flex-wrap gap-x-3 text-xs text-white/70">
          {order.payment ? <><span>实付 {formatDiamonds(order.payment.paidCents)} 钻</span>
            {order.payment.savedCents > 0 && <span className="text-amber-200">VIP 已省 {formatDiamonds(order.payment.savedCents)} 钻</span>}</> : <span>暂无扣款记录</span>}
          {order.revisionCount > 0 && <span>已交付 {order.revisionCount} 次修改稿</span>}
        </p>
        <OrderNumber orderNumber={order.orderNumber} onCopy={async value=>{try {await navigator.clipboard.writeText(value); showToast("订单号已复制","success");} catch {showToast("请手动复制订单号","error");}}}/>
        <div className="mt-2 flex gap-4 border-t border-white/10 pt-2 text-xs text-violet-200">
          <a href={order.sourceImageUrl} target="_blank" rel="noreferrer">查看需求原图</a>
          {order.comparisonImageUrl && <a href={order.comparisonImageUrl} target="_blank" rel="noreferrer">查看交付图</a>}
        </div>
      </article>)}
      {(page>1 || more) && <div className="flex justify-center gap-4 py-3 text-xs"><button disabled={page===1} onClick={()=>setPage(n=>n-1)}>上一页</button>第 {page} 页<button disabled={!more} onClick={()=>setPage(n=>n+1)}>下一页</button></div>}
    </>}
  </section>;
}
