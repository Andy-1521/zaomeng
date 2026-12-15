"use client";

import { useEffect, useRef, useState } from "react";
import { PageLink as Link } from "@/components/PageNavigation";
import { usePathname } from "next/navigation";
import { useUser } from "@/contexts/UserContext";
import CloseButton from "./ui/CloseButton";
import Button from "./ui/Button";
import ContactAdminCard from "./ContactAdminCard";
import SupportConversation from "./SupportConversation";
import modal from "./FormDialog.module.css";
import styles from "./FeedbackProblemPanel.module.css";

type Props = { defaultOpen?: boolean; ticketId?: string | null; open?: boolean; onOpenChange?: (open: boolean, ticket: string | null) => void;
  showTrigger?: boolean; triggerClassName?: string; triggerLabel?: string; initialPage?: string };
type Ticket = { id: string; title: string; status: string };
const labels: Record<string,string> = { pending: "待客服回复", processing: "处理中", resolved: "已解决", closed: "已关闭" };

export default function FeedbackProblemPanel({ defaultOpen, ticketId, open, onOpenChange, showTrigger = true,
  triggerClassName, triggerLabel = "在线客服", initialPage }: Props) {
  const { user, isLoading } = useUser();
  const pathname = usePathname();
  const [opened, setOpened] = useState(!!defaultOpen);
  const visible = open ?? opened;
  const [history, setHistory] = useState(false);
  const [ticket, setTicket] = useState(ticketId || null);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    if (!visible || !el) return;
    el.showModal();
    return () => el.close();
  }, [visible]);
  useEffect(() => {
    setTicket(ticketId || null); setTickets([]); setHistory(false);
  }, [user?.id, ticketId]);
  useEffect(() => {
    if (!visible || !user?.id || !history) return;
    const controller = new AbortController();
    setLoading(true); setError("");
    void fetch("/api/support/tickets", { cache:"no-store", signal:controller.signal })
      .then(async response => { if (!response.ok) throw new Error(); return response.json(); })
      .then(result => { if (!controller.signal.aborted) setTickets(result.data); })
      .catch(() => { if (!controller.signal.aborted) setError("会话列表加载失败"); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [visible, user?.id, history, reload]);
  function toggle(value: boolean) { setOpened(value); onOpenChange?.(value, ticket); }
  return <>
    {showTrigger && <Button onClick={() => toggle(true)} type="button" className={triggerClassName} aria-haspopup="dialog">{triggerLabel}</Button>}
    {visible && <dialog ref={dialog} aria-label="在线客服" className={modal.panel + " " + styles.dialog}
      onCancel={event => { event.preventDefault(); toggle(false); }}
      onClick={event => { if (event.target === dialog.current) {
        const box = dialog.current!.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) toggle(false);
      } }}>
      <header className={modal.header}><h2>{history ? "我的会话" : "在线客服"}</h2>
        {user && <Button type="button" className="ml-auto text-xs text-violet-200" onClick={() => {
          if (history) setTicket(null);
          setHistory(!history);
        }}>{history ? "新咨询" : "会话记录"}</Button>}
        <CloseButton className={user ? "" : "ml-auto"} aria-label="关闭在线客服" onClick={() => toggle(false)} /></header>
      {!user ? <div className={styles.guest}><p>{isLoading ? "正在确认登录状态…" : "登录后可发送消息并查看客服回复。"}</p>
        <Link className={modal.primary} href={"/login?next=" + encodeURIComponent((pathname || "/home") + (ticketId ? "?ticket=" + encodeURIComponent(ticketId) : ""))}>登录/注册</Link><ContactAdminCard guest compact /></div> :
        history ? <section className={styles.history} aria-label="会话记录">{loading ? <p>正在加载…</p> : error ? <p role="alert">{error} <Button onClick={() => setReload(v => v+1)}>重试</Button></p> :
          tickets.length ? tickets.map(item => <Button key={item.id} type="button" onClick={() => { setTicket(item.id); setHistory(false); }}>
            <strong>{item.title}</strong><small>{labels[item.status]}</small></Button>) : <p>暂无会话</p>}</section> :
          <SupportConversation key={user.id + (ticket || "")} ticket={ticket} page={initialPage || pathname || "/support"} onSent={setTicket} />}
    </dialog>}
  </>;
}
