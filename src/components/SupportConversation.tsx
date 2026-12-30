"use client";

import { useEffect, useRef, useState } from "react";
import { useNotificationInbox } from "@/lib/useDispatchChatUnread";
import ChatTextarea from "./ChatTextarea";
import DispatchImageField from "./DispatchImageField";
import WorkspaceSelect from "./WorkspaceSelect";
import Button from "./ui/Button";
import FeedbackImagePreview from "./FeedbackImagePreview";
import { MAX_SUPPORT_ATTACHMENTS, MAX_SUPPORT_ATTACHMENT_BYTES } from "@/lib/supportTicketContent";
import styles from "./FeedbackProblemPanel.module.css";
import {servicePhases,type ServicePhase,type Handoff} from '@/lib/dispatchReception';
import ServiceHandoff from './ServiceHandoff';

type Attachment = { name: string; url: string; size: number };
type Message = { id: string; role: "customer" | "staff"; body: string; attachments: Attachment[]; createdAt: string };

function formatTime(value: string) {
  const utc = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(" ", "T") + "Z" : value;
  return new Date(utc).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export default function SupportConversation({ ticket, staff = false, page, onSent }: {
  ticket: string | null; staff?: boolean; page?: string; onSent: (id: string) => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [reception,setReception]=useState<{revision:string;phase:ServicePhase;handoff?:Handoff;orderId?:string;choices:{id:string;number:string;thumbnail:string|null}[]}>();
  const [topic, setTopic] = useState("other");
  const [text, setText] = useState("");
  const [files, setFiles] = useState<{ file: File; url: string; name: string }[]>([]);
  const [preview, setPreview] = useState<Pick<Attachment, "url" | "name"> | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const inbox = useNotificationInbox();
  const marking = useRef(new Set<string>());
  useEffect(() => {
    if (!ticket || staff || !messages.length || document.hidden) return;
    const latest = messages.filter(item => item.role === "staff").at(-1);
    if (!latest) return;
    const id = latest.id === "legacy" ? "support-" + ticket : "support-" + ticket + "-" + latest.id;
    const item = inbox.items.find(row => row.id === id && !row.read);
    if (item && !marking.current.has(item.key)) {
      marking.current.add(item.key);
      void inbox.markRead([item.key]).catch(() => marking.current.delete(item.key));
    }
  }, [inbox.items, inbox.markRead, messages, ticket, staff]);
  const cursor = useRef<number | null>(null);
  const request = useRef("");
  const uploaded = useRef(new Map<File, Attachment>());
  const previewUrls = useRef(new Set<string>());
  const busy = useRef(false);
  const mounted = useRef(false);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const params = new URLSearchParams();
  if (staff) params.set("desk", "1");
  if (ticket) params.set("ticket", ticket);
  const url = "/api/support/chat?" + params;
  useEffect(() => {
    mounted.current = true;
    const urls = previewUrls.current;
    return () => {
      mounted.current = false;
      urls.forEach(url => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);
  useEffect(() => {
    if (!ticket) return;
    const controller = new AbortController();
    let waiting = false;
    async function refresh() {
      if (waiting || document.hidden) return;
      waiting = true;
      try {
        const response = await fetch(url + (cursor.current === null ? "" : "&after=" + cursor.current), { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (!controller.signal.aborted) {
          const incoming: Message[] = result.messages;
          if (incoming.length) setMessages(current => {
            const ids = new Set(current.map(item => item.id));
            return [...current, ...incoming.filter(item => !ids.has(item.id))];
          });
          cursor.current = result.cursor;
          setReception(result.reception);
          setLoadError("");
        }
      } catch { if (!controller.signal.aborted) setLoadError("暂时无法读取会话"); }
      finally { waiting = false; }
    }
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    document.addEventListener("visibilitychange", refresh);
    return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [ticket, url, revision]);
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [messages.length,reception?.choices.length]);

  async function act(orderId?:string) {
    if (!reception || busy.current) return;
    busy.current=true;setSending(true);setError('');
    try {
      const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
        revision:reception.revision,action:orderId?'link':'reception',orderId,human:reception.phase!=='human',
      })});
      const result=await response.json();
      if (!response.ok) throw new Error(result.message||'请刷新会话');
      if (result.href) window.location.assign(result.href);
      else onSent(result.ticket);
    } catch (e) {setError(e instanceof Error?e.message:'操作失败');}
    finally {busy.current=false;setSending(false);setRevision(value=>value+1);}
  }

  function attach(selected: File[]) {
    if (busy.current) return;
    if (selected.some(file => !file.type.startsWith("image/") || !file.size || file.size > MAX_SUPPORT_ATTACHMENT_BYTES)) {
      setError("请选择 8 MB 以内的图片"); return;
    }
    if (files.length + selected.length > MAX_SUPPORT_ATTACHMENTS) { setError("每条消息最多 6 张图片"); return; }
    const added = selected.map(file => {
      const url = URL.createObjectURL(file);
      previewUrls.current.add(url);
      return { file, url, name: file.name };
    });
    request.current = ""; setError(""); setFiles(current => [...current, ...added]);
  }

  function remove(index: number) {
    const { file, url } = files[index];
    URL.revokeObjectURL(url);
    previewUrls.current.delete(url);
    uploaded.current.delete(file);
    request.current = "";
    setError("");
    setFiles(current => current.filter((_, i) => i !== index));
  }

  async function send() {
    if (busy.current || (!text.trim() && !files.length)) return;
    busy.current = true; setSending(true); setError("");
    request.current ||= crypto.randomUUID();
    try {
      const attachments: Attachment[] = [];
      for (const { file } of files) {
        let attachment = uploaded.current.get(file);
        if (!attachment) {
          const data = new FormData();
          data.append("file", file); data.append("folder", "uploads/support-feedback");
          data.append("createMaterial", "false"); data.append("originalFileName", file.name);
          const response = await fetch("/api/upload/file", { method: "POST", body: data });
          const result = await response.json();
          if (!response.ok || !result.data?.url) throw new Error("图片上传失败，请重试");
          attachment = { name: file.name, url: result.data.url, size: file.size };
          uploaded.current.set(file, attachment);
        }
        attachments.push(attachment);
      }
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, attachments, page, type: topic, clientId: request.current }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "发送失败，请重试");
      window.dispatchEvent(new Event("supportTicketsChanged"));
      if (mounted.current) {
        request.current = ""; uploaded.current.clear(); follow.current = true;
        previewUrls.current.forEach(url => URL.revokeObjectURL(url));
        previewUrls.current.clear();
        setText(""); setFiles([]); setRevision(value => value + 1); onSent(result.ticket);
      }
    } catch (err) {
      if (mounted.current) setError(err instanceof Error && !(err instanceof SyntaxError) ? err.message : "发送失败，请重试");
    } finally { busy.current = false; if (mounted.current) setSending(false); }
  }

  return <section className={styles.conversation} aria-label="客服会话">
    {staff && reception && <div className="shrink-0 px-3 py-1">
      <div className="flex items-center justify-between gap-2 text-xs"><span>{servicePhases[reception.phase]}</span>
        <Button type="button" disabled={sending} onClick={()=>void act()}>{reception.phase==='human'?'恢复智能接待':'人工接管'}</Button></div>
      {reception.handoff && <ServiceHandoff info={reception.handoff}/>}
    </div>}
    <div ref={log} role="log" aria-label="会话消息" className={styles.log} onScroll={() => {
      const el = log.current;
      if (el) follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 50;
    }}>
      {!ticket && <p className={styles.empty}>有什么可以帮你？</p>}
      {ticket && !messages.length && !loadError && <p role="status">正在读取会话…</p>}
      {messages.map(message => <article key={message.id} className={styles.bubble} data-own={(message.role === "staff") === staff}>
        <small>{message.role === "staff" ? "客服" : staff ? "用户" : "我"} · {formatTime(message.createdAt)}</small>
        {message.body && <p>{message.body}</p>}
        {!!message.attachments.length && <div className={styles.thumbnails}>{message.attachments.map((file,i) =>
          <Button type="button" key={i} aria-label={"查看 " + file.name} onClick={() => setPreview(file)}><img src={file.url} alt={file.name} loading="lazy" /></Button>)}</div>}
      </article>)}
      {!!reception?.choices.length && <div className="flex shrink-0 gap-2 overflow-x-auto py-1" aria-label="近期订单">{reception.choices.map(order=>
        <button key={order.id} type="button" disabled={sending} className="flex w-28 shrink-0 flex-col items-center gap-1 rounded-md bg-white/5 p-2 text-xs hover:bg-white/10" onClick={()=>void act(order.id)}>
          {order.thumbnail && <img className="h-20 w-full object-contain" src={order.thumbnail} alt="订单原图"/>}<span className="break-all">{order.number}</span>
        </button>)}</div>}
      {reception?.orderId && <a className="text-sm underline" href={`/dispatch?view=${staff?'hall':'mine'}&order=${encodeURIComponent(reception.orderId)}&chat=1`}>查看订单沟通</a>}
      {loadError && <p role="alert">{loadError} <Button onClick={() => setRevision(value => value + 1)}>重试</Button></p>}
    </div>
    <form className={styles.composer} onSubmit={event => { event.preventDefault(); void send(); }}>
      <DispatchImageField pasteFiles label="图片" files={files} limit={MAX_SUPPORT_ATTACHMENTS} busy={sending}
        onUpload={attach} onRemove={remove} onPreview={(url, name) => setPreview({url, name})}
        footerAction={<div className="flex items-center gap-2">{!ticket && <WorkspaceSelect label="咨询类型" value={topic} onChange={setTopic} disabled={sending} options={[{value:"other",label:"普通咨询"},{value:"payment",label:"支付充值"},{value:"points",label:"积分钻石"},{value:"market",label:"图市素材"},{value:"account",label:"账号登录"},{value:"plugin",label:"插件采图"},{value:"generation",label:"图片生成"}]} />}
          <Button variant="primary" type="submit" disabled={sending || (!text.trim() && !files.length)}>{sending ? "发送中…" : "发送"}</Button></div>}>
        <ChatTextarea aria-label="客服消息" rows={2} maxLength={4000} placeholder="输入消息，粘贴截图或拖入图片…" value={text} disabled={sending}
          onChange={event => { request.current = ""; setText(event.target.value); }} />
      </DispatchImageField>
      {error && <p role="alert">{error}</p>}
    </form>
    {preview && <FeedbackImagePreview image={preview} close={() => setPreview(null)} />}
  </section>;
}
