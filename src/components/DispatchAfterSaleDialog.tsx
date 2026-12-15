"use client";

import FileAction from "@/components/ui/FileAction";
import CloseButton from "@/components/ui/CloseButton";
import Button from "@/components/ui/Button";
import Image from "next/image";
import { PageLink as Link } from "@/components/PageNavigation";
import DispatchAfterSaleWork from "./DispatchAfterSaleWork";
import DispatchEffectThumbnail from "./DispatchEffectThumbnail";
import ChatTextarea from "./ChatTextarea";
import DispatchImageField, { PsdAttachment } from "./DispatchImageField";
import FeedbackImagePreview from "./FeedbackImagePreview";
import { ticketAccountName } from "@/lib/accountIdentity";
import { AccountAvatar, AccountName } from "@/components/AccountIdentity";
import type { AfterSaleEvent } from "@/lib/dispatchAfterSaleTimeline";
import type { ReviewOwnership } from "@/lib/dispatchReviewer";
import DispatchReviewerControl from "./DispatchReviewerControl";
import type { RevisionMessage } from "@/lib/dispatchRevisionConversation";
import { getDispatchStatusLabel } from "@/lib/dispatchCardState";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  DISPATCH_REVISION_UPLOAD_FOLDER, MAX_DISPATCH_REVISION_ATTACHMENTS, DISPATCH_REVISION_PSD_FOLDER, isPsdName, isRevisionPsd, revisionFileError,
  type DispatchRevisionAttachment as Attachment,
} from "@/lib/dispatchRevision";

type WorkingTask = {ticketNo:number; jobId:string; jobVersion:number; mode:"automation"|"manual"; status:string};
type Thread = { workingTask?: WorkingTask | null; canApply?: boolean; canHandle: boolean; messages: RevisionMessage[]; canSend: boolean; timeline: AfterSaleEvent[] };
export type ContactPoint = {text:string; preview?:string; image?:string};

type Props = {
  initialText?:string;
  contactPoints?:ContactPoint[];
  order: { reviewOwnership?:ReviewOwnership; id: string; title: string; orderNumber: string; status: string; material: string; customMaterial: string | null; deliveryHours: number; sourceImageUrl: string; hasAfterSale?: boolean; revisionInProgress?: boolean; revisionAwaitingReview?: boolean; productionProgress?: string };
  messageId?: string | null;
  onReview?: (id: string) => void;
  onMessagesRendered?: (orderId: string, renderedMessageIds: string[]) => void;
  close: () => void;
} & ({ readOnly: true; embedded?: boolean; onSent?: never; upload?: never } | {
  readOnly?: false; embedded?: never; onSent: () => void;
  upload: (file: File, folder: string) => Promise<Attachment>;
});

function ticketStatus(message: RevisionMessage) {
  if (message.ticketState === "working") return "修稿中";
  if (message.ticketState === "resolved") return message.ticketDelivery ? `已交付 · 第 ${message.ticketDelivery} 次返稿` : "已解决";
  return "待处理";
}

function TicketStatus({ message }: { message: RevisionMessage }) {
  const tone = message.ticketState === "resolved" ? "bg-emerald-300/10 text-emerald-200"
    : message.ticketState === "working" ? "bg-indigo-300/15 text-indigo-200" : "bg-amber-300/10 text-amber-200";
  return <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${tone}`}>{ticketStatus(message)}</span>;
}

function EventTime({ value }: { value: string }) {
  return <time dateTime={value}>{new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time>;
}

function CopyMessage({ message }: { message: RevisionMessage }) {
  const [feedback, setFeedback] = useState("");
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timeout.current), []);
  const label = message.text ? "复制消息" : "复制附件名称";
  async function copy() {
    try {
      await navigator.clipboard.writeText(message.text || message.attachments.map(file => file.name).join("\n"));
      setFeedback("已复制");
    } catch { setFeedback("复制失败，请手动复制"); }
    clearTimeout(timeout.current);
    timeout.current = setTimeout(() => setFeedback(""), 2200);
  }
  return <span className="relative mb-0.5 inline-flex shrink-0 items-center">
    <Button type="button" onClick={copy} title={label} aria-label={label}
      className="grid size-7 place-items-center rounded-md text-white/60 hover:bg-white/10 hover:text-white focus-visible:outline-indigo-300">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className="size-4">
        <rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>
      </svg>
    </Button>
    <span role="status" className="pointer-events-none absolute bottom-full right-0 z-10 whitespace-nowrap rounded bg-slate-800 px-1.5 text-xs text-indigo-100 empty:hidden">{feedback}</span>
  </span>;
}

async function readThread(response: Response) {
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success || !Array.isArray(result.data?.messages) || !Array.isArray(result.data?.timeline)) {
    throw new Error(result?.message || "售后消息暂时无法加载，请重试");
  }
  return result.data as Thread;
}

export default function DispatchAfterSaleDialog({ order, close, onSent, onMessagesRendered, messageId, upload, readOnly, embedded, onReview, contactPoints, initialText }: Props) {
  const dialogId = useId();
  const titleId = dialogId + "-title";
  const messageFieldId = dialogId + "-message";
  const endpoint = `/api/dispatch/orders/${encodeURIComponent(order.id)}/revision`;
  const dialog = useRef<HTMLDialogElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const [preview, setPreview] = useState<{url: string; name: string} | null>(null);
  const dragDepth = useRef(0);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const busy = useRef(false);
  const loadSequence = useRef(0);
  const retry = useRef({ payload: "", id: "" });
  const [thread, setThread] = useState<Thread | null>(null);
  const [newTicket, setNewTicket] = useState(false);
  const [quote, setQuote] = useState<number | null>(null);
  const [resolve, setResolve] = useState<number | null>(null);
  const [resolveVersion,setResolveVersion] = useState<number>();
  const [workSnapshot,setWorkSnapshot] = useState<WorkingTask|null>(null);
  const [workTicket, setWorkTicket] = useState<number>();
  const field = useRef<HTMLTextAreaElement>(null);
  const [workMode,setWorkMode] = useState<"upload"|"artist"|"automation">("artist");
  const [workOpen, setWorkOpen] = useState(false);
  const [text, setText] = useState(initialText ?? "");
  const [files, setFiles] = useState<Attachment[]>([]);
  const [action, setAction] = useState<"" | "upload" | "send">("");
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    const el = dialog.current;
    if (!el || embedded) return;
    el.showModal();
    return () => el.close();
  }, [embedded]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (busy.current) return;
    const sequence = ++loadSequence.current;
    try {
      const data = await readThread(await fetch(endpoint, { cache: "no-store", signal }));
      if (!signal?.aborted && sequence === loadSequence.current) {
        setThread(data);
        setLoadError("");
      }
    } catch (error) {
      if (!signal?.aborted && sequence === loadSequence.current)
        setLoadError(error instanceof Error ? error.message : "连接失败，请重试");
    }
  }, [endpoint]);

  useEffect(() => {
    const controller = new AbortController();
    const update = () => { if (document.visibilityState === "visible") void refresh(controller.signal); };
    queueMicrotask(() => { if (!controller.signal.aborted) void refresh(controller.signal); });
    const timer = window.setInterval(update, 4000);
    document.addEventListener("visibilitychange", update);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [refresh]);

  const canSend = !readOnly && thread?.canSend;
  const preDelivery = order.status === "in_progress";
  const hasAfterSale = thread ? thread.messages.some(message => !message.beforeDelivery) : !!order.hasAfterSale;
  const inChat = preDelivery || hasAfterSale;
  const tickets = thread?.messages.filter(m => m.ticketNo) ?? [];
  const task = thread?.workingTask;
  const working = tickets.find(m => m.ticketState === "working");
  const outstanding = tickets.filter(m => m.ticketState !== "resolved").length;
  const headerStatus = order.revisionInProgress ? "修稿处理中" : order.status === "delivered" && order.revisionAwaitingReview ? "修改稿待验收"
    : (tickets.length ? outstanding > 0 : inChat) && order.status === "delivered" ? "售后中" : getDispatchStatusLabel(order.status);
  const messages = new Map(thread?.messages.map(message => [message.id, message]));
  const applying = !!thread?.canApply && (newTicket || !hasAfterSale);
  const quoted = tickets.find(m=>m.ticketNo===quote);
  const summary = (m:RevisionMessage) => m.text || m.attachments[0]?.name || "图片问题";
  const jump = (no:number) => {
    const card = document.getElementById(dialogId + "-ticket-" + no);
    card?.focus({preventScroll:true});
    card?.scrollIntoView({block:"center"});
  };
  function openWork(no:number|undefined, mode:"upload"|"artist"|"automation") {
    setWorkSnapshot(task && task.ticketNo === no ? task : null);
    setWorkTicket(no); setWorkMode(mode); setWorkOpen(true);
  }
  function reference(no:number, closing=false) {
    setResolveVersion(closing && task?.ticketNo === no ? task.jobVersion : undefined);
    setNewTicket(false);setQuote(no);setResolve(closing ? no : null);field.current?.focus();
  }
  const [highlight, setHighlight] = useState<string | null>(null);
  const located = useRef<string | null>(null);
  const latest = thread?.timeline.length;
  useLayoutEffect(() => {
    if (followLatest.current && history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [latest]);

  useLayoutEffect(() => {
    if (!messageId || !latest || located.current === messageId) return;
    const row = Array.from(history.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])
      .find(el => el.dataset.messageId === messageId);
    if (!row) return;
    located.current = messageId;
    followLatest.current = false;
    row.scrollIntoView({block:"center"});
    row.focus({preventScroll:true});
    setHighlight(messageId);
  }, [messageId, latest]);
  useEffect(() => {
    if (!highlight) return;
    const timer = window.setTimeout(() => setHighlight(null), 2500);
    return () => window.clearTimeout(timer);
  }, [highlight]);

  useEffect(() => {
    const root = history.current;
    if (!root || !onMessagesRendered || workOpen || preview) return;
    const visible = new Set<string>();
    const markVisible = () => {
      if (visible.size && !document.hidden && document.hasFocus() && dialog.current?.open)
        onMessagesRendered(order.id, Array.from(visible));
    };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.incomingId!;
        if (entry.isIntersecting && entry.intersectionRect.height > 0) visible.add(id);
        else visible.delete(id);
      }
      markVisible();
    }, {root});
    root.querySelectorAll("[data-incoming-id]").forEach(el => observer.observe(el));
    document.addEventListener("visibilitychange", markVisible);
    window.addEventListener("focus", markVisible);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", markVisible);
      window.removeEventListener("focus", markVisible);
    };
  }, [thread, order.id, onMessagesRendered, workOpen, preview]);

  async function addFiles(selection: File[]) {
    if (readOnly || busy.current || !selection.length) return;
    if (files.length + selection.length > MAX_DISPATCH_REVISION_ATTACHMENTS) {
      setActionError("每条消息最多添加 3 个附件"); return;
    }
    const invalid = selection.map(revisionFileError).find(Boolean);
    if (invalid) { setActionError(invalid); return; }
    busy.current = true;
    setAction("upload");
    setActionError("");
    try {
      for (const file of selection) {
        const attachment = await upload(file, isPsdName(file.name) ? DISPATCH_REVISION_PSD_FOLDER : DISPATCH_REVISION_UPLOAD_FOLDER);
        setFiles(previous => [...previous, attachment]);
      }
    } catch (error) { setActionError(error instanceof Error ? error.message : "附件上传失败，请重新添加"); }
    finally { busy.current = false; setAction(""); }
  }

  async function includePoint(point: ContactPoint) {
    if (readOnly || !canSend || busy.current) return;
    const note = text.trim() ? text.trimEnd() + "\n" + point.text : point.text;
    if (note.length > 3000) { setActionError("消息超过 3000 字，请先精简文字"); return; }
    if (point.image && files.length >= MAX_DISPATCH_REVISION_ATTACHMENTS) {
      setActionError("每条消息最多 3 个附件，可以分条发送"); return;
    }
    setActionError("");
    busy.current = true;
    setAction("upload");
    try {
      if (point.image) {
        const response = await fetch(point.image, {cache:"no-store"});
        if (!response.ok) throw new Error((await response.json().catch(()=>null))?.message || "局部图暂时无法读取");
        const blob = await response.blob();
        const extension = {"image/png":"png","image/jpeg":"jpg","image/webp":"webp"}[blob.type];
        if (!extension) throw new Error("局部图格式不受支持");
        const file = new File([blob], "问题局部." + extension, {type:blob.type});
        const error = revisionFileError(file);
        if (error) throw new Error(error);
        const attachment = await upload(file, DISPATCH_REVISION_UPLOAD_FOLDER);
        setFiles(previous=>[...previous,attachment]);
      }
      setText(note);
      requestAnimationFrame(()=>field.current?.focus());
    } catch (error) { setActionError(error instanceof Error ? error.message : "添加疑点失败，请重试"); }
    finally { busy.current=false; setAction(""); }
  }

  async function send() {
    if (readOnly || busy.current || !thread?.canSend || (!text.trim() && !files.length)) return;
    busy.current = true;
    ++loadSequence.current;
    setAction("send");
    setActionError("");
    const body = { description: text.trim(), attachments: files, ...(applying ? {newTicket:true} : {}), ...(quote ? {quotedTicket:quote} : {}), ...(resolve ? {resolvesTicket:resolve,jobVersion:resolveVersion} : {}) };
    const payload = JSON.stringify(body);
    if (retry.current.payload !== payload) retry.current = { payload, id: crypto.randomUUID() };
    try {
      const next = await readThread(await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, clientId: retry.current.id }),
      }));
      followLatest.current = true;
      setThread(next);setNewTicket(false);setResolve(null);setQuote(null);
      setText("");
      setFiles([]);
      retry.current = { payload: "", id: "" };
      setLoadError("");
      onSent();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "发送失败，请重试");
    } finally { busy.current = false; setAction(""); }
  }

  const conversation = (
    <div className="flex max-h-[90dvh] flex-col">
      {!embedded && <header className="flex shrink-0 items-center gap-3 border-b border-white/10 px-5 py-4">
        <Image src={order.sourceImageUrl} alt="" width={44} height={44} unoptimized className="h-11 w-11 rounded-lg border border-white/10 object-cover" />
        <div className="min-w-0 grow">
          <h2 id={titleId} className="text-base font-semibold">{preDelivery ? "订单沟通" : readOnly ? "买家工单记录" : inChat ? "售后工单" : "申请售后工单"}</h2>
          <p className="mt-0.5 truncate text-sm text-white/85">{order.title}</p>
          <details className="mt-1 text-xs text-white/55">
            <summary className="cursor-pointer">{order.productionProgress ?? headerStatus} · {order.material === "自定义" ? order.customMaterial : order.material} · {order.deliveryHours} 小时内交付</summary>
            <p className="mt-1.5 select-all break-all">订单号 {order.orderNumber}</p>
          </details>
        </div>
        {readOnly && thread?.canHandle && ["delivered", "completed"].includes(order.status) && <Link href={"/dispatch?view=hall&chat=1&order="+encodeURIComponent(order.id)}
          className="shrink-0 rounded-lg border border-indigo-300/30 px-3 py-1.5 text-xs text-indigo-200">处理工单</Link>}
        {!readOnly && thread?.canHandle && !tickets.length && <Button type="button" onClick={() => openWork(undefined,"artist")} variant="secondary" className="shrink-0">发起修稿</Button>}
        <CloseButton type="button" aria-label="关闭工单窗口" disabled={!!action} onClick={close} title="关闭" />
      </header>}
      {!readOnly && order.reviewOwnership && <div className="flex items-center gap-2 border-b border-white/10 px-5 py-2 text-xs text-white/65">
        <DispatchReviewerControl orderId={order.id} title={order.title} state={order.reviewOwnership} displayName={ticketAccountName} onSaved={()=>void refresh()}/>
      </div>}
      {(tickets.length > 0 || (!readOnly && thread?.canApply && inChat)) && <div className="flex flex-wrap items-start justify-between gap-2 border-b border-white/10 px-4 py-2 text-xs">
        {tickets.length > 0 && <details className="min-w-0 grow"><summary className="cursor-pointer py-1.5">工单记录 · {tickets.length}{outstanding > 0 && <span className="ml-2 text-amber-200">{outstanding} 张未结</span>}</summary>
          <ol className="max-h-36 space-y-1 overflow-y-auto">{tickets.map(m=><li key={m.id}><Button type="button" className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-white/5" onClick={e=>{e.currentTarget.closest("details")?.removeAttribute("open");jump(m.ticketNo!);}}><span className="min-w-0 flex-1 truncate">#{m.ticketNo} · {summary(m)}</span><TicketStatus message={m}/></Button></li>)}</ol></details>}
        {!readOnly && thread?.canApply && inChat && <Button type="button" disabled={!!action} variant="secondary" className="ml-auto" onClick={()=>{setNewTicket(true);setQuote(null);setResolve(null);field.current?.focus();}}>申请新工单</Button>}
      </div>}
      {!!thread?.timeline.length && <div ref={history} role="log" tabIndex={0} aria-label="交付与售后时间线" aria-live="polite"
        onScroll={event => { const el = event.currentTarget; followLatest.current = el.scrollHeight - el.clientHeight - el.scrollTop < 72; }}
        className={"min-h-0 grow space-y-4 overflow-y-auto px-4 py-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-indigo-300 sm:px-5 " + (embedded ? "bg-transparent" : "bg-[#0b101a]")} style={{maxHeight:"min(42dvh, 340px)"}}>
        {thread.timeline.map(event => {
          if (event.kind === "receipt") return <article key="receipt" className="border-t border-white/10 pt-3 text-center text-xs text-white/65">
            {event.buyer || "买家"} 已确认收货 {event.at && <EventTime value={event.at} />}
          </article>;
          if (event.kind === "delivery") {
            const title = event.version === 0 ? "首次交付" : `第 ${event.version} 次返稿`;
            return <article key={"delivery-" + event.version} className="flex items-center gap-3 rounded-xl border border-indigo-300/20 bg-indigo-200/[.045] p-3">
              {event.image && <DispatchEffectThumbnail key={event.image} url={event.image} name={title + "效果图"} compact
                onPreview={(url, name) => setPreview({ url, name })} />}
              <div className="min-w-0 grow"><h3 className="text-sm font-medium text-indigo-100">{title}</h3>{tickets.filter(ticket => ticket.ticketDelivery === event.version).map(ticket => <Button key={ticket.id} type="button" onClick={() => jump(ticket.ticketNo!)} className="mt-1 text-xs text-indigo-200">查看工单 #{ticket.ticketNo}</Button>)}
                <p className="mt-1 flex flex-wrap gap-x-2 text-xs text-white/60">{event.designer && <span>{event.designer} 交付</span>}{event.at && <EventTime value={event.at} />}</p>
              </div>
              {event.image && <FileAction action="view" onClick={() => setPreview({url:event.image!, name:title + "效果图"})} />}
            </article>;
          }
          const message = messages.get(event.id);
          if (!message) return null;
          const own = message.isOwn;
          const alignRight = embedded ? message.role !== "buyer" : own;
          const roleLabel = message.role === "buyer" ? "买家" : undefined;
          const origin = tickets.find(m=>m.ticketNo === message.quotedTicket);
          return <article key={message.id} data-message-id={message.id} data-incoming-id={own ? undefined : message.id} id={message.ticketNo ? dialogId + "-ticket-" + message.ticketNo : undefined} tabIndex={-1} className={`flex items-start gap-2.5 ${alignRight ? "flex-row-reverse" : ""}`}>
            <AccountAvatar account={message.sender} size={32}/>
            <div className={`flex min-w-0 max-w-[calc(100%_-_3rem)] flex-col ${alignRight ? "items-end" : "items-start"}`}>
              <div className={`mb-1 flex max-w-full flex-wrap items-baseline gap-1.5 text-xs text-white/65 ${alignRight ? "flex-row-reverse text-right" : ""}`}>
                <span className="min-w-0 break-all font-medium text-white/90"><AccountName name={ticketAccountName(message.sender)}/></span>
                {(own || (roleLabel && message.sender.name !== roleLabel)) && <span className="shrink-0 whitespace-nowrap">{own ? "我" : roleLabel}</span>}
                <EventTime value={message.createdAt} />
              </div>
              <div className="flex max-w-full items-end gap-1">
              <div className={`min-w-0 space-y-2 rounded-xl px-3 py-2 ${highlight === message.id ? "ring-2 ring-indigo-300" : ""} ${alignRight ? "rounded-tr-sm bg-indigo-400/20" : "rounded-tl-sm bg-white/[.08]"}`}>
                {message.id.startsWith("ticket-") && <p className="text-xs font-medium text-indigo-100">历史售后申请</p>}
                {message.role === "buyer" && event.version !== null && <p className="text-[11px] text-indigo-200/75">{event.version === 0 ? "首次交付反馈" : `第 ${event.version} 次返稿反馈`}</p>}
                {message.ticketNo && <div className="mb-1 flex flex-wrap items-baseline gap-2 border-b border-white/15 pb-1.5 text-xs">
                  <strong>售后工单 #{message.ticketNo}</strong><TicketStatus message={message}/></div>}
                {origin && <Button type="button" className="block max-w-full truncate border-l-2 border-indigo-300/65 pl-2 text-xs text-indigo-200" onClick={()=>jump(origin.ticketNo!)}>引用 #{origin.ticketNo} · {summary(origin)}</Button>}
                {message.resolvesTicket && <p className="text-xs text-emerald-200">已解决工单 #{message.resolvesTicket}</p>}
                {message.text && <p className="whitespace-pre-wrap break-words text-sm leading-6">{message.text}</p>}
                {!!message.attachments?.length && <div className="flex flex-wrap gap-2">{message.attachments.map((item, i) => isRevisionPsd(item) ? <PsdAttachment key={i} file={item} /> :
                  <Button key={i} type="button" onClick={() => setPreview(item)} aria-label={`查看图片 ${item.name}`}>
                    <Image src={item.url} alt={item.name} width={104} height={96} unoptimized className="h-24 w-24 rounded-lg object-contain" />
                  </Button>)}</div>}
                {message.ticketNo && canSend && <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <Button variant="secondary" type="button" disabled={!!action} onClick={()=>reference(message.ticketNo!)}>引用工单</Button>
                  {thread?.canHandle && task && task.ticketNo === message.ticketNo && message.ticketState === "working" && <>
                    {task.mode === "manual" && ["queued","failed"].includes(task.status) && <>
                      <Button variant="secondary" type="button" disabled={!!action} onClick={()=>openWork(message.ticketNo!,"upload")}>上传手改稿</Button>
                      {task.status === "queued" && <Button variant="secondary" type="button" disabled={!!action} onClick={()=>openWork(message.ticketNo!,"automation")}>转交自动画师</Button>}
                      <Button variant="secondary" type="button" disabled={!!action} onClick={()=>reference(message.ticketNo!,true)}>解决工单</Button>
                    </>}
                    {task.status === "review" ? <Button variant="secondary" type="button" onClick={()=>onReview?.(task.jobId)}>审核并交付</Button>
                      : task.mode === "automation" && <Button variant="secondary" type="button" onClick={()=>onReview?.(task.jobId)}>查看画师进度</Button>}
                  </>}
                  {thread?.canHandle && message.ticketState === "open" && <>
                    {working?.ticketNo ? <Button variant="secondary" type="button" onClick={()=>jump(working.ticketNo!)}>等待工单 #{working.ticketNo} 返稿</Button> : order.revisionInProgress ? <span className="text-white/55">等待当前修稿交付</span> :
                      <>
                        <Button variant="primary" type="button" disabled={!!action} onClick={()=>openWork(message.ticketNo!,"artist")}>安排修稿</Button></>}
                    <Button variant="secondary" type="button" disabled={!!action} onClick={()=>reference(message.ticketNo!,true)}>解决工单</Button></>}
                </div>}
              </div>
              <CopyMessage message={message} />
              </div>
            </div>
          </article>;
        })}
      </div>}
      {!thread && !loadError && <p role="status" className="p-5 text-sm text-white/60">正在加载工单…</p>}
      {loadError && <div role="status" className="flex items-center justify-between gap-3 px-5 py-2 text-xs text-amber-200">{loadError}<Button type="button" onClick={() => void refresh()} className="underline">重试</Button></div>}
      {canSend && <form onSubmit={e => { e.preventDefault(); void send(); }} className="shrink-0 space-y-2 overflow-y-auto border-t border-white/[.07] px-4 py-3 sm:px-5">
        {(newTicket || quoted) && <div className="flex items-center gap-2 text-xs text-indigo-200"><span className="min-w-0 flex-1 truncate">{newTicket ? "申请新工单" : resolve ? `填写 #${resolve} 的解决说明` : `引用 #${quote} · ${summary(quoted!)}`}</span>
          <Button variant="secondary" type="button" disabled={!!action} onClick={()=>{setNewTicket(false);setQuote(null);setResolve(null);}}>取消</Button></div>}
        {!!contactPoints?.length && <details className="text-xs text-white/70" open={!text && !files.length || undefined}>
          <summary className="w-fit cursor-pointer py-1">引用待核对项</summary>
          <ul className="mt-1 grid max-h-36 gap-1 overflow-y-auto">{contactPoints.map((point,index) => <li key={index}>
            <Button type="button" disabled={!!action} onClick={()=>void includePoint(point)} aria-label={"引用 " + point.text}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-white/[.07]">
              {point.preview && <img src={point.preview} alt="" className="h-8 w-12 shrink-0 rounded object-contain"/>}
              <span>{point.text}</span>
            </Button>
          </li>)}</ul>
        </details>}
        <label htmlFor={messageFieldId} className="sr-only">{inChat ? "消息" : "问题描述"}</label>
        <DispatchImageField revisionFiles label="附件" files={files} limit={MAX_DISPATCH_REVISION_ATTACHMENTS}
          busy={!!action} onUpload={selection => void addFiles(selection)}
          onPreview={(url, name) => setPreview({url, name})}
          onRemove={index => setFiles(current => current.filter((_, i) => i !== index))}
          counter={`${text.length}/3000`}
          footerAction={<Button variant="primary" type="submit" disabled={!!action || (!text.trim() && !files.length)} >{action === "send" ? "发送中…" : (applying ? "提交工单" : resolve ? `回复并解决 #${resolve}` : "发送")}</Button>}>
        <ChatTextarea ref={field} id={messageFieldId} value={text} disabled={!!action} onChange={e => setText(e.target.value)} rows={inChat ? 2 : 4}
          enterToSend={inChat && !applying && !resolve}
          maxLength={3000} placeholder={applying ? "哪里需要修改？可附截图或 PSD…" : resolve ? "填写解决说明给买家…" : preDelivery ? "补充订单要求或回复消息…" : thread?.canApply ? "补充当前问题，其他问题请申请新工单…" : "回复买家，可附图片或 PSD…"}
          />
        </DispatchImageField>
        {actionError && <p role="alert" className="text-xs text-rose-200">{actionError}</p>}
      </form>}
      {readOnly && thread && !thread.messages.length && <p className="px-5 py-5 text-center text-sm text-white/65">这张订单还没有买家工单消息</p>}
      {thread && !readOnly && !thread.canSend && <p className="border-t border-white/10 px-5 py-3 text-center text-xs text-white/55">{preDelivery && !thread.messages.length ? "收到订单消息后，可以在这里回复。" : "当前会话仅供查看"}</p>}
    </div>
  );
  if (embedded) return <section aria-label="买家工单记录">{conversation}
    {preview && <FeedbackImagePreview zoomable image={preview} close={() => setPreview(null)} />}
  </section>;

  return <dialog ref={dialog} aria-labelledby={titleId}
    onDragEnter={event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      dragDepth.current++;
      setDraggingFiles(true);
    }}
    onDragLeave={() => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDraggingFiles(false);
    }}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = canSend && !busy.current ? "copy" : "none";
    }}
    onDrop={event => {
      dragDepth.current = 0;
      setDraggingFiles(false);
      if (event.defaultPrevented || !event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      if (canSend) void addFiles(Array.from(event.dataTransfer.files));
    }}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!busy.current) close(); }}
    onClick={event => { if (event.target === dialog.current && !busy.current) {
      const rect = dialog.current.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
    } }}
    className="fixed inset-0 m-auto max-h-[90dvh] w-[calc(100%_-_1.5rem)] max-w-[34rem] overflow-hidden rounded-2xl border border-white/15 bg-[#101522] p-0 text-white shadow-2xl backdrop:bg-black/70 backdrop:backdrop-blur-sm">
    {draggingFiles && canSend && !action &&
      <div className="pointer-events-none absolute inset-1 z-10 grid place-items-center rounded-xl border-2 border-dashed border-indigo-300 bg-[#101522]/90 text-sm font-medium text-indigo-100">
        松开即可添加图片或 PSD
      </div>}
    {conversation}
    {!readOnly && workOpen && <DispatchAfterSaleWork onReview={id=>{setWorkOpen(false); onReview?.(id);}} initialMode={workMode} activeTask={workSnapshot} orderId={order.id} ticketNo={workTicket} onClose={() => setWorkOpen(false)} onSent={() => {
      window.dispatchEvent(new Event("dispatchOrdersChanged")); void refresh();
    }} />}
    {preview && <FeedbackImagePreview zoomable image={preview} close={() => setPreview(null)} />}
  </dialog>;
}
