"use client";

import Button from "@/components/ui/Button";
import Image from "next/image";
import { useState } from "react";
import FeedbackImagePreview from "@/components/FeedbackImagePreview";
import WorkspaceSelect from "@/components/WorkspaceSelect";

export type SupportTicketRecord = {
  id: string;
  userId: string;
  username?: string | null;
  userEmail?: string | null;
  type: string;
  title: string;
  description: string;
  attachments?: { name: string; url: string; size: number }[] | null;
  priority: "normal" | "urgent";
  status: "pending" | "processing" | "resolved" | "closed";
  relatedOrderNumber: string | null;
  pageUrl: string | null;
  contact: string | null;
  adminNote: string | null;
  handledAt?: string | null;
  handlerName?: string | null;
  updatedAt?: string | null;
  createdAt: string;
};

export type SupportTicketStatusFilter = "all" | "pending" | "processing" | "resolved" | "closed";
export type SupportTicketPriorityFilter = "all" | "normal" | "urgent";
export type SupportTicketTypeFilter =
  | "all"
  | "payment"
  | "points"
  | "account"
  | "generation"
  | "plugin"
  | "market"
  | "other";

function elapsedSupportTime(timestamp: string) {
  const utc = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(timestamp) ? timestamp.replace(" ","T") + "Z" : timestamp;
  const minutes = Math.max(0,Math.floor((Date.now() - Date.parse(utc)) / 60000));
  if (!Number.isFinite(minutes)) return "—";
  if (minutes < 60) return minutes + " 分钟";
  if (minutes < 1440) return Math.floor(minutes/60) + " 小时";
  return Math.floor(minutes/1440) + " 天";
}

const supportTicketStatusLabels: Record<SupportTicketRecord["status"], string> = {
  pending: "待处理",
  processing: "处理中",
  resolved: "已解决",
  closed: "已关闭",
};

const supportTicketPriorityLabels: Record<SupportTicketRecord["priority"], string> = {
  normal: "普通",
  urgent: "紧急",
};

const supportTicketTypeLabels: Record<string, string> = {
  payment: "支付/充值",
  points: "积分异常",
  account: "账号登录",
  generation: "AI功能",
  plugin: "插件采图",
  market: "图市素材",
  other: "其他问题",
};

const getSupportTicketSummary = (ticket: SupportTicketRecord) => {
  return [
    `工单编号: ${ticket.id}`,
    `用户: ${ticket.username || "未知用户"} / ${ticket.userEmail || ticket.userId}`,
    `类型: ${supportTicketTypeLabels[ticket.type] || ticket.type}`,
    `优先级: ${supportTicketPriorityLabels[ticket.priority]}`,
    `状态: ${supportTicketStatusLabels[ticket.status]}`,
    `标题: ${ticket.title}`,
    ticket.relatedOrderNumber ? `订单: ${ticket.relatedOrderNumber}` : "",
    ticket.handlerName ? `处理人: ${ticket.handlerName}` : "",
    ticket.contact ? `联系方式: ${ticket.contact}` : "",
    ticket.pageUrl ? `页面: ${ticket.pageUrl}` : "",
    `描述: ${ticket.description}`,
    ticket.adminNote ? `处理备注: ${ticket.adminNote}` : "",
  ].filter(Boolean).join("\n");
};

type TicketPatch = Partial<Pick<SupportTicketRecord, "priority" | "status" | "adminNote">>;
type Filters = { status: SupportTicketStatusFilter; priority: SupportTicketPriorityFilter; type: SupportTicketTypeFilter };
type DeskProps = {
  tickets: SupportTicketRecord[];
  counts: Record<SupportTicketStatusFilter | "urgent", number>;
  matched: number;
  page: number;
  pages: number;
  loading: boolean;
  filters: Filters;
  keyword: string;
  onKeyword: (value: string) => void;
  onStatus: (value: Filters["status"]) => void;
  onPriority: (value: Filters["priority"]) => void;
  onType: (value: Filters["type"]) => void;
  onReset: () => void;
  onRefresh: () => void;
  onPage: (page: number) => void;
  drafts: Record<string, string>;
  onDraft: (id: string, value: string) => void;
  updatingId: string | null;
  onUpdate: (ticket: SupportTicketRecord, patch: TicketPatch) => void;
  copyText: (value: string, message: string) => void;
  formatTime: (value: string) => string;
};

const statusOptions = Object.entries(supportTicketStatusLabels).map(([value, label]) => ({ value, label }));
const priorityOptions = Object.entries(supportTicketPriorityLabels).map(([value, label]) => ({ value, label }));
const typeOptions = [{ value: "all", label: "全部类型" }, ...Object.entries(supportTicketTypeLabels).map(([value, label]) => ({ value, label }))];
const statusTabs = ["all", "pending", "processing", "resolved", "closed"] as const;
const statusDot = { pending: "bg-amber-300", processing: "bg-violet-300", resolved: "bg-emerald-300", closed: "bg-zinc-500" };

function DeskIcon({ name }: { name: "search" | "refresh" | "copy" | "back" | "inbox" }) {
  const paths = {
    search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" /></>,
    refresh: <><path d="M20 6v5h-5" /><path d="M19.5 10a7.6 7.6 0 1 0-.9 6.5" /></>,
    copy: <><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3"/></>,
    back: <path d="m14 5-7 7 7 7" />,
    inbox: <><path d="m3 14 3-9h12l3 9v5H3z"/><path d="M3 14h5l2 3h4l2-3h5"/></>,
  };
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}

function TicketDetails({ ticket, drafts, updatingId, onDraft, onUpdate, formatTime, copyText, onBack }: Pick<DeskProps,
  "drafts" | "updatingId" | "onDraft" | "onUpdate" | "formatTime" | "copyText"> & { ticket: SupportTicketRecord; onBack: () => void }) {
  const [preview, setPreview] = useState<{ name: string; url: string } | null>(null);
  const attachments = ticket.attachments || [];
  const note = drafts[ticket.id] ?? ticket.adminNote ?? "";
  const updating = updatingId !== null;
  const type = supportTicketTypeLabels[ticket.type] || ticket.type;
  const meta = [
    { label: "工单编号", text: ticket.id, value: ticket.id, hint: "复制工单编号", feedback: "工单编号已复制" },
    { label: "提交用户", text: [ticket.username || "未知用户", ticket.userEmail].filter(Boolean).join(" · "), value: ticket.userId, hint: "复制用户 ID", feedback: "用户 ID 已复制" },
    { label: "来源页面", text: ticket.pageUrl || "未提供", value: ticket.pageUrl, hint: "复制来源页面", feedback: "页面已复制" },
    { label: "关联订单", text: ticket.relatedOrderNumber, value: ticket.relatedOrderNumber, hint: "复制订单号", feedback: "订单号已复制" },
    { label: "联系方式", text: ticket.contact, value: ticket.contact, hint: "复制联系方式", feedback: "联系方式已复制" },
  ].filter(item => item.text);

  return <section aria-label="反馈详情" className="min-w-0 space-y-5 p-4 sm:p-5 lg:p-6">
    <div>
      <Button type="button" onClick={onBack} className="mb-4 flex items-center gap-1 text-xs text-violet-200 md:hidden"><DeskIcon name="back" /> 返回列表</Button>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-white/55">{type} <span className="px-1 text-white/25">/</span> {formatTime(ticket.createdAt)}</span>
        <Button type="button" onClick={() => copyText(getSupportTicketSummary(ticket), "反馈摘要已复制")} className="flex items-center gap-1.5 text-white/55 hover:text-white"><DeskIcon name="copy" />复制摘要</Button>
      </div>
      <h2 className="mt-2 break-words text-lg font-semibold leading-snug tracking-tight text-white sm:text-xl">{ticket.title}</h2>
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-white/55">
        {(ticket.status === "pending" || ticket.status === "processing") && <span>已等待 {elapsedSupportTime(ticket.createdAt)}</span>}
        <span>{supportTicketStatusLabels[ticket.status]} · {supportTicketPriorityLabels[ticket.priority]}</span>
        <span>{ticket.handlerName ? "处理人 " + ticket.handlerName : "尚无处理人"}</span>
        {ticket.handledAt && <span>上次处理 {formatTime(ticket.handledAt)}</span>}
      </div>
    </div>
    <div className="space-y-3 border-t border-white/10 pt-4">
      <p className="whitespace-pre-wrap break-words text-sm leading-6 text-zinc-200">{ticket.description}</p>
      {attachments.length > 0 && <div aria-label="工单图片附件" className="flex flex-wrap gap-2">
        {attachments.map((file, index) => <Button type="button" key={file.url} onClick={() => setPreview(file)} aria-label={"预览 " + (file.name || "截图 " + (index + 1))} title={file.name} className="group w-[70px] min-w-0 text-center">
          <span className="relative block aspect-square overflow-hidden rounded-lg border border-white/15 bg-black/30 group-hover:border-violet-300/60">
            <Image src={file.url} alt={file.name} fill unoptimized sizes="70px" referrerPolicy="no-referrer" className="object-cover" />
          </span>
          <span className="mt-1 block truncate text-[10px] text-white/52">{file.name || "截图 " + (index + 1)}</span>
        </Button>)}
      </div>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1 text-xs leading-5">
        {meta.map(item => <div className="contents" key={item.label}><dt className="text-white/46">{item.label}</dt>
          <dd className="min-w-0 break-all text-white/72">{item.value ? <Button type="button" title={item.hint} aria-label={item.hint + "，" + item.text} className="text-left hover:text-violet-200" onClick={() => copyText(item.value!, item.feedback)}>{item.text}</Button> : item.text}</dd></div>)}
      </dl>
    </div>
    <div className="grid grid-cols-2 gap-3 border-t border-white/10 pt-4">
      <div className="min-w-0"><p className="mb-1.5 text-xs text-white/54">处理状态</p>
        <WorkspaceSelect label="处理状态" value={ticket.status} options={statusOptions} disabled={updating} onChange={status => onUpdate(ticket, { status: status as SupportTicketRecord["status"] })} className="w-full" /></div>
      <div className="min-w-0"><p className="mb-1.5 text-xs text-white/54">优先级</p>
        <WorkspaceSelect label="处理优先级" value={ticket.priority} options={priorityOptions} disabled={updating} onChange={priority => onUpdate(ticket, { priority: priority as SupportTicketRecord["priority"] })} className="w-full" /></div>
    </div>
    <form onSubmit={event => { event.preventDefault(); if (!updating) onUpdate(ticket, { adminNote: note }); }} className="space-y-2">
      <label htmlFor="support-desk-note" className="text-sm font-medium text-white/85">回复内容</label>
      <textarea id="support-desk-note" rows={3} maxLength={4000} className="block w-full resize-y rounded-lg border border-white/12 bg-black/20 px-3 py-2.5 text-sm leading-6 text-white outline-none placeholder:text-white/35 focus:border-violet-300/55" value={note} onChange={e => onDraft(ticket.id, e.target.value)} placeholder="填写处理结果或需要用户补充的信息" />
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-white/46">用户可在反馈记录中查看</span>
        <Button type="submit" disabled={updating || note === (ticket.adminNote ?? "")} className="shrink-0 rounded-lg bg-[#d3c4fa] px-4 py-2 text-sm font-semibold text-[#251a38] transition hover:bg-[#e4d9ff] disabled:opacity-50">{updatingId === ticket.id ? "保存中…" : "保存回复"}</Button>
      </div>
    </form>
    {preview && <FeedbackImagePreview image={preview} close={() => setPreview(null)} />}
  </section>;
}

export default function AdminSupportDesk(props: DeskProps) {
  const { tickets, counts, filters, formatTime } = props;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const selected = tickets.find(ticket => ticket.id === selectedId);
  const mobileDetail = detailOpen && Boolean(selected);
  const active = selected || tickets[0];
  const filtered = filters.status !== "all" || filters.priority !== "all" || filters.type !== "all" || !!props.keyword;
  return <div className="min-w-0 text-white">
    <div className={(mobileDetail ? "hidden md:block " : "") + "mb-4 space-y-3"}>
      <div role="group" aria-label="反馈状态" className="flex flex-wrap gap-1">
        {statusTabs.map(status => <Button type="button" key={status} aria-pressed={filters.status === status} onClick={() => props.onStatus(status)} className={"flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition sm:px-3 " + (filters.status === status ? "bg-violet-300/15 text-violet-200" : "text-white/60 hover:bg-white/5 hover:text-white")}>
          {status === "all" ? "全部" : supportTicketStatusLabels[status]}<span className="tabular-nums opacity-70">{counts[status]}</span>
        </Button>)}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 basis-full items-center gap-2 rounded-lg border border-white/12 bg-white/[.025] px-3 text-white/45 focus-within:border-violet-300/55 sm:basis-48 sm:flex-1"><DeskIcon name="search" />
          <input aria-label="搜索反馈" type="search" maxLength={120} value={props.keyword} onChange={e => props.onKeyword(e.target.value)} placeholder="搜索标题、描述或订单号" className="h-9 w-full min-w-0 bg-transparent text-sm text-white outline-none placeholder:text-white/42" /></label>
        <WorkspaceSelect label="反馈优先级" value={filters.priority} options={[{value:"all", label:"全部优先级"}, {value:"urgent",label:"紧急 " + counts.urgent}, {value:"normal",label:"普通"}]} onChange={value => props.onPriority(value as Filters["priority"])} />
        <WorkspaceSelect label="反馈类型" value={filters.type} options={typeOptions} onChange={value => props.onType(value as Filters["type"])} />
        {filtered && <Button type="button" className="px-1 py-2 text-xs text-violet-200 hover:text-white" onClick={props.onReset}>重置</Button>}
        <Button type="button" onClick={props.onRefresh} aria-label="刷新反馈" title="刷新反馈" className="ml-auto grid size-9 place-items-center rounded-lg border border-white/12 text-white/65 hover:text-white"><DeskIcon name="refresh"/></Button>
      </div>
    </div>
    {active ? <div className="grid min-w-0 items-start rounded-xl border border-white/10 bg-[#141319] md:grid-cols-[minmax(220px,0.76fr)_minmax(0,1.24fr)]">
      <section aria-label="反馈列表" className={(mobileDetail ? "hidden md:flex " : "flex ") + "min-w-0 flex-col self-stretch md:border-r md:border-white/10"}>
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <h2 className="text-sm font-semibold">反馈列表</h2><span className="text-xs tabular-nums text-white/50">{props.matched} 条</span>
        </div>
        <div className="md:max-h-[65vh] md:overflow-y-auto">
          {tickets.map(ticket => <Button key={ticket.id} type="button" aria-pressed={active.id === ticket.id} onClick={() => { setSelectedId(ticket.id); setDetailOpen(true); }} className={"relative block w-full border-b border-white/[.07] px-4 py-3 text-left transition hover:bg-white/[.04] " + (active.id === ticket.id ? "md:bg-violet-300/[.065] md:before:absolute md:before:inset-y-2 md:before:left-0 md:before:w-0.5 md:before:rounded-full md:before:bg-violet-300" : "")}>
            <span className="flex items-center justify-between gap-2 text-xs">
              <span className="flex min-w-0 items-center gap-1.5"><span className={"size-1.5 shrink-0 rounded-full " + statusDot[ticket.status]} /><span className="text-white/72">{supportTicketStatusLabels[ticket.status]}</span>
                {ticket.priority === "urgent" && <span className="rounded bg-rose-300/10 px-1.5 py-px text-[10px] text-rose-200">紧急</span>}</span>
              <span className="shrink-0 tabular-nums text-white/45">{formatTime(ticket.createdAt)}</span></span>
            <span className="mt-1.5 block truncate text-sm font-medium text-white/90">{ticket.title}</span>
            <span className="mt-1 block truncate text-xs text-white/50">{ticket.username || "未知用户"} · {supportTicketTypeLabels[ticket.type] || ticket.type}{ticket.handlerName && " · " + ticket.handlerName}</span>
          </Button>)}
        </div>
        {props.pages > 1 && <div className="flex items-center justify-between px-4 py-3 text-xs text-white/62">
          <Button disabled={props.loading || props.page <= 1} className="disabled:opacity-40" onClick={() => props.onPage(props.page-1)}>上一页</Button>
          <span>{props.page} / {props.pages} 页</span>
          <Button disabled={props.loading || props.page >= props.pages} className="disabled:opacity-40" onClick={() => props.onPage(props.page+1)}>下一页</Button></div>}
      </section>
      <div className={(mobileDetail ? "block" : "hidden md:block") + " min-w-0"}><TicketDetails key={active.id} {...props} ticket={active} onBack={() => setDetailOpen(false)}/></div>
    </div> : <div role="status" className="grid min-h-52 place-content-center justify-items-center gap-3 rounded-xl border border-white/10 text-sm text-white/58">
      <DeskIcon name="inbox"/><p>{props.loading ? "正在加载反馈…" : filtered ? "暂无符合条件的反馈" : "暂无用户反馈"}</p>
      {filtered && !props.loading && <Button type="button" onClick={props.onReset} className="text-xs text-violet-200">清除筛选</Button>}
    </div>}
  </div>;
}
