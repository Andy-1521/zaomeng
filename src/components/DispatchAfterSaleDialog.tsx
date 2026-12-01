"use client";

import Image from "next/image";
import VipAvatarBadge from "@/components/VipAvatarBadge";
import type { RevisionMessage } from "@/lib/dispatchRevisionConversation";
import { getDispatchStatusLabel } from "@/lib/dispatchCardState";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  DISPATCH_REVISION_UPLOAD_FOLDER, MAX_DISPATCH_REVISION_ATTACHMENTS, MAX_DISPATCH_REVISION_ATTACHMENT_SIZE,
  type DispatchRevisionAttachment as Attachment,
} from "@/lib/dispatchRevision";

type Thread = { messages: RevisionMessage[]; canSend: boolean };
type Props = {
  order: { id: string; title: string; orderNumber: string; status: string; material: string; customMaterial: string | null; deliveryHours: number; sourceImageUrl: string; designerName: string | null; hasAfterSale?: boolean; revisionAwaitingReview?: boolean };
  onMessagesRendered?: (orderId: string, renderedMessageIds: string[]) => void;
  close: () => void;
  onSent: () => void;
  upload: (file: File, folder: string) => Promise<Attachment>;
};
const roleNames = { buyer: "买家", designer: "画师", admin: "客服" };

async function readThread(response: Response) {
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success || !Array.isArray(result.data?.messages)) {
    throw new Error(result?.message || "售后消息暂时无法加载，请重试");
  }
  return result.data as Thread;
}

export default function DispatchAfterSaleDialog({ order, close, onSent, onMessagesRendered, upload }: Props) {
  const endpoint = `/api/dispatch/orders/${encodeURIComponent(order.id)}/revision`;
  const dialog = useRef<HTMLDialogElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const picker = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const busy = useRef(false);
  const loadSequence = useRef(0);
  const retry = useRef({ payload: "", id: "" });
  const [thread, setThread] = useState<Thread | null>(null);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Attachment[]>([]);
  const [action, setAction] = useState<"" | "upload" | "send">("");
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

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

  const inChat = Boolean(thread?.messages.length || order.hasAfterSale);
  const headerStatus = order.status === "delivered" && order.revisionAwaitingReview ? "修改稿待验收"
    : inChat && order.status === "delivered" ? "售后中" : getDispatchStatusLabel(order.status);
  const latest = thread?.messages.at(-1)?.id;
  useLayoutEffect(() => {
    if (followLatest.current && history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [latest]);

  useEffect(() => {
    if (!onMessagesRendered || !thread?.messages.length) return;
    const incoming = thread.messages.filter(message => !message.isOwn).map(message => message.id);
    if (!incoming.length) return;
    const markVisible = () => {
      if (document.visibilityState === "visible" && dialog.current?.open && history.current) {
        onMessagesRendered(order.id, incoming);
      }
    };
    markVisible();
    document.addEventListener("visibilitychange", markVisible);
    return () => document.removeEventListener("visibilitychange", markVisible);
  }, [thread, order.id, onMessagesRendered]);

  async function addFiles(selection: File[]) {
    if (busy.current || !selection.length) return;
    if (files.length + selection.length > MAX_DISPATCH_REVISION_ATTACHMENTS) {
      setActionError("每条消息最多添加 3 张图片"); return;
    }
    if (selection.some(f => !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(f.type) || !f.size || f.size > MAX_DISPATCH_REVISION_ATTACHMENT_SIZE)) {
      setActionError("请选择 8MB 内的 JPG、PNG、WebP 或 GIF 图片"); return;
    }
    busy.current = true;
    setAction("upload");
    setActionError("");
    try {
      for (const file of selection) {
        const attachment = await upload(file, DISPATCH_REVISION_UPLOAD_FOLDER);
        setFiles(previous => [...previous, attachment]);
      }
    } catch { setActionError("图片上传失败，请重新添加"); }
    finally { busy.current = false; setAction(""); }
  }

  async function send() {
    if (busy.current || !thread?.canSend || (!text.trim() && !(inChat && files.length))) return;
    busy.current = true;
    ++loadSequence.current;
    setAction("send");
    setActionError("");
    const body = { description: text.trim(), attachments: files };
    const payload = JSON.stringify(body);
    if (retry.current.payload !== payload) retry.current = { payload, id: crypto.randomUUID() };
    try {
      const next = await readThread(await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, clientId: retry.current.id }),
      }));
      followLatest.current = true;
      setThread(next);
      setText("");
      setFiles([]);
      retry.current = { payload: "", id: "" };
      setLoadError("");
      onSent();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "发送失败，请重试");
    } finally { busy.current = false; setAction(""); }
  }

  return <dialog ref={dialog} aria-labelledby="dispatch-after-sale-title"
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
      event.dataTransfer.dropEffect = thread?.canSend && !busy.current ? "copy" : "none";
    }}
    onDrop={event => {
      dragDepth.current = 0;
      setDraggingFiles(false);
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      if (thread?.canSend) void addFiles(Array.from(event.dataTransfer.files));
    }}
    onCancel={event => { event.preventDefault(); if (!busy.current) close(); }}
    onClick={event => { if (event.target === dialog.current && !busy.current) {
      const rect = dialog.current.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
    } }}
    className="fixed inset-0 m-auto max-h-[90dvh] w-[calc(100%_-_1.5rem)] max-w-[34rem] overflow-hidden rounded-2xl border border-white/15 bg-[#101522] p-0 text-white shadow-2xl backdrop:bg-black/70 backdrop:backdrop-blur-sm">
    {draggingFiles && thread?.canSend && !action &&
      <div className="pointer-events-none absolute inset-1 z-10 grid place-items-center rounded-xl border-2 border-dashed border-indigo-300 bg-[#101522]/90 text-sm font-medium text-indigo-100">
        松开即可添加图片
      </div>}
    <div className="flex max-h-[90dvh] flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b border-white/10 px-5 py-4">
        <Image src={order.sourceImageUrl} alt="" width={44} height={44} unoptimized className="h-11 w-11 rounded-lg border border-white/10 object-cover" />
        <div className="min-w-0 grow">
          <h2 id="dispatch-after-sale-title" className="text-base font-semibold">{inChat ? "订单售后" : "申请售后工单"}</h2>
          <p className="mt-0.5 truncate text-sm text-white/85">{order.title}</p>
          <details className="mt-1 text-xs text-white/55">
            <summary className="cursor-pointer">{headerStatus} · {order.material === "自定义" ? order.customMaterial : order.material} · {order.deliveryHours} 小时内交付</summary>
            <p className="mt-1.5 select-all break-all">订单号 {order.orderNumber}</p>
          </details>
        </div>
        <button type="button" aria-label="关闭工单窗口" disabled={!!action} onClick={close} title="关闭" className="grid size-9 shrink-0 place-items-center rounded-full border border-white/10 text-white/65 hover:bg-white/10 focus-visible:outline-indigo-300"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="m4 4 8 8m0-8-8 8" /></svg></button>
      </header>
      {inChat && thread && <div ref={history} role="log" tabIndex={0} aria-label="售后消息" aria-live="polite"
        onScroll={event => { const el = event.currentTarget; followLatest.current = el.scrollHeight - el.clientHeight - el.scrollTop < 72; }}
        className="min-h-0 grow space-y-4 overflow-y-auto bg-[#0b101a] px-4 py-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-indigo-300 sm:px-5" style={{height:"min(42dvh, 340px)"}}>
        {thread.messages.map(message => {
          const own = message.isOwn;
          const roleLabel = roleNames[message.role];
          const date = new Date(message.createdAt);
          return <article key={message.id} className={`flex items-start gap-2.5 ${own ? "flex-row-reverse" : ""}`}>
            <div className="relative mt-0.5 size-8 shrink-0">
              <Image src={message.sender.avatar || "/images/avatar.png"} alt="" width={32} height={32} unoptimized
                onError={event => {
                  if (event.currentTarget.getAttribute("src") !== "/images/avatar.png") event.currentTarget.src = "/images/avatar.png";
                }}
                className="size-8 rounded-full bg-white/10 object-cover" />
              <VipAvatarBadge isVip={message.sender.isVip} />
            </div>
            <div className={`flex min-w-0 max-w-[calc(100%_-_3rem)] flex-col ${own ? "items-end" : "items-start"}`}>
              <div className={`mb-1 flex max-w-full items-baseline gap-1.5 text-xs text-white/65 ${own ? "flex-row-reverse text-right" : ""}`}>
                <span className="min-w-0 break-all font-medium text-white/90">{message.sender.name}</span>
                {(own || message.sender.name !== roleLabel) && <span className="shrink-0 whitespace-nowrap">{own ? `我 · ${roleLabel}` : roleLabel}</span>}
                {!Number.isNaN(date.getTime()) && <time className="shrink-0 whitespace-nowrap" dateTime={message.createdAt}>{date.toLocaleString("zh-CN", {month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})}</time>}
              </div>
              <div className={`min-w-0 max-w-full space-y-2 rounded-xl px-3 py-2 ${own ? "rounded-tr-sm bg-indigo-400/20" : "rounded-tl-sm bg-white/[.08]"}`}>
                {message.text && <p className="whitespace-pre-wrap break-words text-sm leading-6">{message.text}</p>}
                {!!message.attachments?.length && <div className="flex flex-wrap gap-2">{message.attachments.map((item, i) =>
                  <a key={i} href={item.url} target="_blank" rel="noreferrer" aria-label={`查看图片 ${item.name}`}>
                    <Image src={item.url} alt={item.name} width={104} height={96} unoptimized className="h-24 w-24 rounded-lg object-contain" />
                  </a>)}</div>}
              </div>
            </div>
          </article>;
        })}
      </div>}
      {!thread && !loadError && <p role="status" className="p-5 text-sm text-white/60">正在加载工单…</p>}
      {loadError && <div role="status" className="flex items-center justify-between gap-3 px-5 py-2 text-xs text-amber-200">{loadError}<button type="button" onClick={() => void refresh()} className="underline">重试</button></div>}
      {thread?.canSend && <form onSubmit={e => { e.preventDefault(); void send(); }} className="shrink-0 space-y-2 overflow-y-auto border-t border-white/[.07] px-4 py-3 sm:px-5">
        <label htmlFor="dispatch-message-text" className={inChat ? "sr-only" : "text-xs text-white/70"}>{inChat ? "消息" : "问题描述"}</label>
        <div className="rounded-xl border border-white/15 bg-black/20 focus-within:border-indigo-300/60">
        {!!files.length && <div className="flex flex-wrap gap-2 px-3 pt-3">{files.map((f, i) => <div key={i} className="relative">
          <Image src={f.url} alt={f.name} width={52} height={52} unoptimized className="h-13 w-13 rounded-md object-cover" />
          <button type="button" aria-label={`移除图片 ${f.name}`} disabled={!!action} onClick={() => setFiles(items => items.filter((_, n) => n !== i))} className="absolute right-0 top-0 rounded-full bg-black/85 px-1 text-xs">×</button>
        </div>)}</div>}
        <textarea id="dispatch-message-text" value={text} disabled={action === "send"} onChange={e => setText(e.target.value)} rows={inChat ? 2 : 4}
          onKeyDown={e => {
            if (!inChat || e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            e.preventDefault();
            if (!e.repeat) void send();
          }}
          title={inChat ? "回车发送，Shift + 回车换行" : undefined}
          onPaste={e => { const images = Array.from(e.clipboardData.files); if (images.length) { e.preventDefault(); void addFiles(images); } }}
          maxLength={3000} placeholder={inChat ? "写消息，或拖入、粘贴图片…" : "描述需要处理的地方，可拖入或粘贴图片…"}
          className="block w-full resize-none rounded-xl border-0 bg-transparent px-3 py-2 text-sm leading-6 outline-none" />
        </div>
        {actionError && <p role="alert" className="text-xs text-rose-200">{actionError}</p>}
        <div className="flex items-center justify-between gap-3">
          <button type="button" aria-label={action === "upload" ? "正在上传附件" : "上传附件"}
            title="上传附件 · 最多 3 张图片，每张 8MB 以内"
            disabled={!!action || files.length >= MAX_DISPATCH_REVISION_ATTACHMENTS}
            onClick={() => picker.current?.click()}
            className="inline-grid size-11 place-items-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-indigo-300 disabled:opacity-40">
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
              strokeLinecap="round" strokeLinejoin="round" className={action === "upload" ? "size-5 motion-safe:animate-spin" : "size-5"}>
              {action === "upload" ? <path d="M20 12a8 8 0 1 1-8-8" /> :
                <path d="m21.4 11.6-9.2 9.2a6 6 0 0 1-8.5-8.5l10-10a4 4 0 0 1 5.7 5.7l-10 10a2 2 0 0 1-2.8-2.8l9.2-9.2" />}
            </svg>
          </button>
          <input ref={picker} aria-label="上传工单图片" type="file" hidden multiple accept="image/jpeg,image/png,image/webp,image/gif" onChange={e => {
            const selected = Array.from(e.target.files || []); e.target.value = ""; void addFiles(selected);
          }} />
          <button type="submit" disabled={!!action || (!text.trim() && !(inChat && files.length))} className="zaomeng-primary-button rounded-full px-5 py-2 text-xs font-semibold disabled:opacity-40">{action === "send" ? "发送中…" : (inChat ? "发送" : "提交工单")}</button>
        </div>
      </form>}
      {thread && !thread.canSend && <p className="border-t border-white/10 px-5 py-3 text-center text-xs text-white/55">当前会话仅供查看</p>}
    </div>
  </dialog>;
}
