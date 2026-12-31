"use client";

import Pagination from "@/components/ui/Pagination";
import Button from "@/components/ui/Button";
import { Search } from 'lucide-react';
import controls from './DispatchControls.module.css';
import { useEffect, useState } from "react";
import { adminDispatchPageSize, dispatchPages, type DispatchCounts } from "@/lib/dispatchOrderGroup";
import { hallStatuses, type HallStatus } from "@/lib/dispatchPermissions";
import DispatchAccount from "./DispatchAccount";
import DispatchArtistPicker from "./DispatchArtistPicker";
import DiamondAmount from "@/components/DiamondAmount";
import WorkspaceSelect from "./WorkspaceSelect";
import OrderNumber from "./OrderNumber";
import AdminDispatchRecord, { type AdminOrder, copyOrderNumber, OrderStatus, orderTime, statusLabels } from "./AdminDispatchRecord";

export default function AdminDispatchQueue() {
  const [selected, setSelected] = useState<AdminOrder | null>(null);
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<HallStatus>("all");
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<AdminOrder[]>([]);
  const [counts, setCounts] = useState<DispatchCounts | null>(null);
  const pages = dispatchPages(counts?.[status], adminDispatchPageSize);
  const [more, setMore] = useState(false);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const changed = () => setAttempt(n=>n+1);
    window.addEventListener("dispatchOrdersChanged",changed);
    return () => window.removeEventListener("dispatchOrdersChanged",changed);
  },[]);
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
        const lastPage = dispatchPages(json.counts?.[status], adminDispatchPageSize);
        if (lastPage && page > lastPage) { setPage(lastPage); return; }
        setRows(json.data);
        setSelected(old=>old ? json.data.find((row:AdminOrder)=>row.id===old.id) ?? old : null);
        setMore(json.hasMore);
        setCounts(json.counts);
        setState("ready");
      } catch {
        if (!controller.signal.aborted) setState("error");
      }
    }
    void load();
    return () => controller.abort();
  }, [status, page, search, attempt]);
  return <section aria-label="临摹画图" className={`${controls.scope} min-h-0 overflow-y-auto`}>
    <form className={`${controls.filters} mb-3 flex-wrap p-1`} onSubmit={e => { e.preventDefault(); setSearch(keyword.trim()); setPage(1); }}>
      <div className="relative min-w-36 flex-1">
        <input type="search" aria-label="搜索派单" placeholder="搜索订单" title="订单号、图案名称、买家或画师" value={keyword} onChange={e => setKeyword(e.target.value)} className="zaomeng-input w-full pl-9 pr-2" />
        <Button type="submit" variant="icon" aria-label="搜索" title="搜索" className="absolute top-1/2 left-0 size-9 -translate-y-1/2 text-white/65"><Search size={16} aria-hidden/></Button>
      </div>
      <WorkspaceSelect label="派单状态" value={status} onChange={value => {setStatus(value as HallStatus); setPage(1);}}
        options={hallStatuses.map(value => ({value, label: counts?.[value] ? `${statusLabels[value]} ${counts[value]}` : statusLabels[value]}))} />
    </form>
    {state === "error" ? <Button onClick={()=>setAttempt(n=>n+1)}>订单加载失败，点此重试</Button> : state === "loading" ? <p role="status">正在加载订单…</p> : <>
      {!rows.length && <p className="p-5 text-center text-sm text-white/60">没有符合条件的订单</p>}
      {rows.map(order => <article key={order.id} className="border-t border-white/10 px-2 py-4 text-sm hover:bg-white/[.025]">
        <div className="flex items-start justify-between gap-3">
          <h3 className="min-w-0 break-words font-semibold"><Button type="button" className="text-left hover:text-violet-200" onClick={() => setSelected(order)}>{order.title}</Button></h3>
          <OrderStatus order={order}/>
        </div>
        <p className="my-1 flex flex-wrap gap-x-4 text-xs leading-6 text-white/65"><span>买家 <DispatchAccount profile={order.buyerAccount ?? {name:order.buyerName}}/></span><span>画师 {order.canAssign ? <DispatchArtistPicker order={order}/> : (order.assignmentArtist || order.designerName) ? <DispatchAccount profile={order.assignmentArtist ?? order.designerAccount ?? {name:order.designerName || "画师"}}/> : "未接单"}</span><span>{order.deliveryHours} 小时</span><time>下单 {orderTime(order.createdAt)}</time></p>
        <p className="mb-2 flex flex-wrap gap-x-3 text-xs text-white/70">
          {order.payment ? <><span>实付 <DiamondAmount cents={order.payment.paidCents}/></span>
            {order.payment.refundCents > 0 && <span>已退 <DiamondAmount cents={order.payment.refundCents}/></span>}
            {order.payment.savedCents > 0 && <span className="text-amber-200">VIP 已省 <DiamondAmount cents={order.payment.savedCents}/></span>}</> : <span>暂无扣款记录</span>}
          {order.revisionCount > 0 && <span>已交付 {order.revisionCount} 次修改稿</span>}
        </p>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <OrderNumber compact orderNumber={order.orderNumber} onCopy={copyOrderNumber}/>
          <Button type="button" onClick={() => setSelected(order)} variant="secondary" size="compact">查看订单档案</Button>
        </div>
      </article>)}
      {(rows.length > 0 || page > 1 || more) && <Pagination label="临摹画图分页" page={page} pages={pages} hasNext={pages ? page < pages : more} onPage={setPage}/>}
    </>}
    {selected && <AdminDispatchRecord key={selected.id} order={selected} onClose={() => setSelected(null)}/>}
  </section>;
}
