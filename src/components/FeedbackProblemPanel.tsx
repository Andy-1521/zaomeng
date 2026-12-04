"use client";

import Button from "@/components/ui/Button";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import FeedbackImagePreview from "@/components/FeedbackImagePreview";
import WorkspaceSelect from "@/components/WorkspaceSelect";
import modal from "./FormDialog.module.css";
import styles from "./FeedbackProblemPanel.module.css";
import Image from "next/image";
import ContactAdminCard from "@/components/ContactAdminCard";
import { MAX_SUPPORT_ATTACHMENTS, MAX_SUPPORT_ATTACHMENT_BYTES } from "@/lib/supportTicketContent";
import { useUser } from "@/contexts/UserContext";
import { toUserFacingErrorMessage } from "@/lib/userFacingError";

type SupportTicket = {
  id: string;
  type: string;
  title: string;
  description: string;
  attachments?: { name: string; url: string; size: number }[] | null;
  priority: string;
  status: string;
  relatedOrderNumber?: string | null;
  pageUrl?: string | null;
  adminNote?: string | null;
  createdAt: string;
};

type FeedbackAttachment = {
  name: string;
  url: string;
  size: number;
};

type DraftImage = { file: File; preview: string; uploaded?: FeedbackAttachment; error?: string };
type PreviewImage = { url: string; name: string };

type FeedbackProblemPanelProps = {
  defaultOpen?: boolean;
  ticketId?: string | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  showTrigger?: boolean;
  triggerClassName?: string;
  triggerLabel?: string;
  initialPage?: string;
};

const typeOptions = [
  { value: "payment", label: "支付/充值" },
  { value: "points", label: "积分异常" },
  { value: "account", label: "账号登录" },
  { value: "generation", label: "AI功能" },
  { value: "plugin", label: "插件采图" },
  { value: "market", label: "图市素材" },
  { value: "other", label: "其他问题" },
];

const statusLabels: Record<string, string> = {
  pending: "待处理",
  processing: "处理中",
  resolved: "已解决",
  closed: "已关闭",
};

const pageNameByPath: Record<string, string> = {
  "/home": "工作台",
  "/market": "图市",
  "/profile": "个人中心",
  "/profile/security": "安全中心",
  "/profile/transactions": "账户明细",
  "/profile/recharge": "充值中心",
  "/plugin": "插件安装",
  "/login": "登录注册",
  "/support": "反馈问题入口",
  "/dispatch": "外派订单",
  "/admin/generations": "管理后台",
};

const basePageOptions = ["工作台", "图市", "充值中心", "插件安装", "个人中心", "登录注册", "其他页面"];

function readCurrentPageName() {
  if (typeof window === "undefined") return "当前页面";
  const pathname = window.location.pathname || "/home";
  if (pathname === "/profile" && window.location.search.includes("tab=recharge")) return "充值中心";
  return pageNameByPath[pathname] || "当前页面";
}

function normalizeInitialPageName(value: string) {
  if (value === "/profile?tab=recharge") return "充值中心";
  return pageNameByPath[value] || value || "当前页面";
}

function uniquePageOptions(currentPageName: string) {
  const seen = new Set<string>();
  return [currentPageName, ...basePageOptions].filter((item) => {
    if (!item || seen.has(item)) return false;
    seen.add(item);
    return true;
  });
}

function formatSize(size: number) {
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(size / 1024))}KB`;
}

export default function FeedbackProblemPanel({
  defaultOpen = false,
  ticketId,
  open,
  onOpenChange,
  showTrigger = true,
  triggerClassName,
  triggerLabel = "反馈问题",
  initialPage = "当前页面",
}: FeedbackProblemPanelProps) {
  const { user, isLoading } = useUser();
  const pathname = usePathname();
  const [currentPageName, setCurrentPageName] = useState(() => normalizeInitialPageName(initialPage));
  const pageOptions = useMemo(() => uniquePageOptions(currentPageName), [currentPageName]);

  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isOpen = open ?? internalOpen;
  const setIsOpen = (next: boolean) => {
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [view, setView] = useState<"form" | "history">(ticketId ? "history" : "form");
  const [message, setMessage] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [reloadHistory, setReloadHistory] = useState(0);
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [attachments, setAttachments] = useState<DraftImage[]>([]);
  const uploads = useRef(new Map<string, AbortController>());
  const [preview, setPreview] = useState<PreviewImage | null>(null);
  const attachmentsIncomplete = attachments.some((item) => !item.uploaded);
  useEffect(() => {
    const active = uploads.current;
    return () => {
      active.forEach((controller, url) => { controller.abort(); URL.revokeObjectURL(url); });
      active.clear();
    };
  }, []);
  const [isLoadingPanelData, setIsLoadingPanelData] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [form, setForm] = useState({
    type: "payment",
    title: "",
    description: "",
    pageUrl: normalizeInitialPageName(initialPage),
  });

  useEffect(() => {
    const pageName = readCurrentPageName();
    setCurrentPageName(pageName);
    setForm((current) => ({
      ...current,
      pageUrl: current.pageUrl === normalizeInitialPageName(initialPage) ? pageName : current.pageUrl,
    }));
    if (open === undefined && !defaultOpen) setInternalOpen(false);
  }, [defaultOpen, initialPage, pathname, open]);

  useEffect(() => {
    const element = dialog.current;
    if (!isOpen || !element) return;
    element.showModal();
    return () => element.close();
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !user?.id || view !== "history") return;
    const controller = new AbortController();
    async function loadTickets() {
      setIsLoadingPanelData(true);
      setHistoryError("");
      try {
        const response = await fetch("/api/support/tickets" + (ticketId ? "?ticket=" + encodeURIComponent(ticketId) : ""), {
          credentials: "include", signal: controller.signal, cache: "no-store",
        });
        const result = await response.json();
        if (!response.ok || !result.success || !Array.isArray(result.data)) throw new Error("加载反馈记录失败，请重试。");
        if (!controller.signal.aborted) setTickets(result.data);
      } catch {
        if (!controller.signal.aborted) setHistoryError("加载反馈记录失败，请重试。");
      } finally {
        if (!controller.signal.aborted) setIsLoadingPanelData(false);
      }
    }
    void loadTickets();
    return () => controller.abort();
  }, [isOpen, view, user?.id, ticketId, reloadHistory]);

  const uploadImage = async (item: DraftImage) => {
    const controller = uploads.current.get(item.preview);
    if (!controller) return;
    function update(change: Partial<DraftImage>) {
      if (!controller?.signal.aborted) {
        setAttachments((current) => current.map((image) => image.preview === item.preview ? { ...image, ...change } : image));
      }
    }
    update({ error: undefined });
    const data = new FormData();
    data.append("file", item.file);
    data.append("folder", "uploads/support-feedback");
    data.append("createMaterial", "false");
    data.append("originalFileName", item.file.name);
    try {
      const response = await fetch("/api/upload/file", { method: "POST", credentials: "include", body: data, signal: controller.signal });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.success || !result.data?.url) {
        throw new Error(toUserFacingErrorMessage(result.message, "图片上传失败，请重试"));
      }
      update({ uploaded: { name: item.file.name, size: item.file.size, url: result.data.url } });
    } catch (error) {
      update({ error: error instanceof Error ? toUserFacingErrorMessage(error.message, "图片上传失败，请重试") : "图片上传失败，请重试" });
    }
  };

  const releaseImage = (previewUrl: string) => {
    uploads.current.get(previewUrl)?.abort();
    uploads.current.delete(previewUrl);
    URL.revokeObjectURL(previewUrl);
  };

  const handleAttachmentChange = (files: FileList | null) => {
    const selected = Array.from(files || []);
    if (!selected.length) return;
    const available = Math.max(0, MAX_SUPPORT_ATTACHMENTS - uploads.current.size);
    const valid = selected.filter((file) => file.type.startsWith("image/") && file.size > 0 && file.size <= MAX_SUPPORT_ATTACHMENT_BYTES);
    const added = valid.slice(0, available).map((file) => {
      const preview = URL.createObjectURL(file);
      uploads.current.set(preview, new AbortController());
      return { file, preview };
    });
    const notices: string[] = [];
    if (valid.length < selected.length) notices.push("请选择 8 MB 以内的图片。");
    if (valid.length > available) notices.push(`最多可添加 ${MAX_SUPPORT_ATTACHMENTS} 张截图。`);
    setMessage(notices.join(" "));
    setAttachments((current) => [...current, ...added]);
    added.forEach((item) => void uploadImage(item));
  };

  const removeImage = (item: DraftImage) => {
    releaseImage(item.preview);
    setAttachments((current) => current.filter((image) => image.preview !== item.preview));
    setMessage("");
  };

  const submitTicket = async () => {
    if (!user?.id || isSubmitting || attachmentsIncomplete) return;
    if (form.title.trim().replace(/\s+/g, " ").length < 3) {
      setMessage("请填写至少 3 个字的问题标题。");
      dialog.current?.querySelector("input[type=text]")?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (form.description.trim().replace(/\s+/g, " ").length < 8) {
      setMessage("请补充至少 8 个字的问题描述。");
      return;
    }
    setMessage("");
    setIsSubmitting(true);
    try {
      const response = await fetch("/api/support/tickets", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: form.type,
          priority: "normal",
          title: form.title,
          description: form.description.trim(),
          attachments: attachments.flatMap((item) => item.uploaded ? [item.uploaded] : []),
          relatedOrderNumber: null,
          pageUrl: form.pageUrl || currentPageName,
        }),
      });
      const result = await response.json() as { success?: boolean; message?: string; data?: SupportTicket };
      if (!response.ok || !result.success || !result.data) {
        setMessage(toUserFacingErrorMessage(result.message, "反馈提交失败，请稍后重试"));
        return;
      }

      setTickets((current) => [result.data as SupportTicket, ...current]);
      setForm((current) => ({ ...current, title: "", description: "", pageUrl: currentPageName }));
      attachments.forEach((item) => releaseImage(item.preview));
      setAttachments([]);
      window.dispatchEvent(new Event("supportTicketsChanged"));
      setView("history");
      setMessage("反馈已提交");
    } catch (error) {
      console.error("[FeedbackProblemPanel] 提交反馈失败:", error);
      setMessage("反馈提交失败，请稍后重试");
    } finally {
      setIsSubmitting(false);
    }
  };

  const selectView = (next: "form" | "history") => {
    setMessage("");
    setView(next);
  };

  return (
    <>
      {showTrigger && (
        <Button type="button" onClick={() => setIsOpen(!isOpen)} aria-haspopup="dialog" aria-expanded={isOpen}
          className={triggerClassName || "rounded-full px-3 py-1 text-xs text-white/60 hover:bg-white/5 hover:text-white"}>
          {triggerLabel}
        </Button>
      )}
      {isOpen && (
        <dialog ref={dialog} aria-labelledby={headingId} className={modal.panel + " " + styles.dialog}
          onCancel={(event) => { event.preventDefault(); setIsOpen(false); }}
          onClick={(event) => {
            if (event.target !== event.currentTarget) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) setIsOpen(false);
          }}>
          <header className={modal.header}>
            <span className={modal.icon} aria-hidden="true">
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5.5 4.5h13a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8L5 21v-3.5a2 2 0 0 1-1.5-2v-9a2 2 0 0 1 2-2Z"/><path d="M8 9h8m-8 4h5"/></svg>
            </span>
            <h2 id={headingId}>反馈问题</h2>
            <Button type="button" aria-label="关闭反馈问题" className={modal.close} onClick={() => setIsOpen(false)}>
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>
            </Button>
          </header>
          {!user?.id ? (
            <div className={styles.guest + " " + modal.body}>
              <p>{isLoading ? "正在确认登录状态…" : "登录后可提交问题，并在这里查看客服回复。"}</p>
              <Link href={`/login?next=${encodeURIComponent(pathname || "/home")}`} className={modal.primary + " zaomeng-primary-button disabled:opacity-50"}>登录/注册</Link>
              <ContactAdminCard compact className={styles.contact} />
            </div>
          ) : (
            <>
              <nav className={styles.tabs} aria-label="反馈视图">
                <Button type="button" aria-pressed={view === "form"} onClick={() => selectView("form")}>提交问题</Button>
                <Button type="button" aria-pressed={view === "history"} onClick={() => selectView("history")}>我的反馈</Button>
              </nav>
              {view === "form" ? (
                <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void submitTicket(); }}>
                  <div className={styles.fields + " " + modal.body}>
                    <div className={styles.columns}>
                      <label className={styles.field}><span>问题类型</span>
                        <WorkspaceSelect label="问题类型" value={form.type} options={typeOptions} disabled={isSubmitting}
                          onChange={(type) => setForm((current) => ({ ...current, type }))} />
                      </label>
                      <label className={styles.field}><span>相关页面</span>
                        <WorkspaceSelect label="相关页面" value={form.pageUrl} options={pageOptions.map((item) => ({ value: item, label: item }))} disabled={isSubmitting}
                          onChange={(pageUrl) => setForm((current) => ({ ...current, pageUrl }))} />
                      </label>
                    </div>
                    <label className={styles.field}><span>问题标题</span>
                      <input type="text" required minLength={3} maxLength={120} value={form.title} disabled={isSubmitting} placeholder="用一句话概括问题"
                        onChange={(event) => setForm((current) => ({ ...current, title: event.target.value }))} />
                    </label>
                    <label className={styles.field}><span>问题描述</span>
                      <textarea required minLength={8} maxLength={4000} value={form.description} disabled={isSubmitting} rows={3}
                        placeholder="你做了哪些操作？页面出现了什么情况？"
                        onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))} />
                    </label>
                    <div className={styles.attachmentField}>
                      <div className={styles.label}>附件 <span>选填</span></div>
                      {attachments.length > 0 && <ul className={styles.files} aria-label="已选截图">
                        {attachments.map((item) => <li key={item.preview}>
                          <Button type="button" className={styles.thumbButton} aria-label={`预览 ${item.file.name}`}
                            onClick={() => setPreview({ url: item.preview, name: item.file.name })}>
                            <Image src={item.preview} alt={item.file.name} width={150} height={90} unoptimized />
                          </Button>
                          <Button type="button" className={styles.remove} disabled={isSubmitting} aria-label={`移除 ${item.file.name}`} onClick={() => removeImage(item)}>
                            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8"/></svg>
                          </Button>
                          <div className={styles.caption}>
                            <span title={item.file.name}>{item.file.name}</span>
                            {item.error ? <Button type="button" className={styles.retry} title={item.error} aria-label={`重新上传 ${item.file.name}`} onClick={() => void uploadImage(item)}>失败 · 重试</Button>
                              : <small>{item.uploaded ? formatSize(item.file.size) : "上传中…"}</small>}
                          </div>
                        </li>)}
                      </ul>}
                      <label className={styles.upload}>
                        <input type="file" accept="image/*" multiple aria-label="上传附件" disabled={isSubmitting || attachments.length >= MAX_SUPPORT_ATTACHMENTS}
                          onChange={(event) => { handleAttachmentChange(event.target.files); event.target.value = ""; }} />
                        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 15V3m-4 4 4-4 4 4M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>
                        <span className={styles.uploadText}><strong>{attachments.length >= MAX_SUPPORT_ATTACHMENTS ? "已达到截图上限" : "上传附件"}</strong><small>支持图片，最多 {MAX_SUPPORT_ATTACHMENTS} 张，每张不超过 8 MB</small></span>
                        <span className={styles.count}>{attachments.length} / {MAX_SUPPORT_ATTACHMENTS}</span>
                      </label>
                    </div>
                    {message && <p role="status" className={styles.notice}>{message}</p>}
                  </div>
                  <footer className={modal.footer + " " + styles.footer}>
                    <span>反馈将关联当前账号</span>
                    <Button variant="primary" className={modal.primary + " disabled:opacity-50"} disabled={isSubmitting || attachmentsIncomplete} type="submit">{isSubmitting ? "提交中…" : "提交反馈"}</Button>
                  </footer>
                </form>
              ) : (
                <section className={styles.history + " " + modal.body} aria-label="我的反馈">
                  {message && <p role="status" className={styles.notice}>{message}</p>}
                  {historyError && <div className={styles.notice} role="alert">{historyError}<Button type="button" onClick={() => setReloadHistory((current) => current + 1)}>重新加载</Button></div>}
                  {isLoadingPanelData && <p role="status" className={styles.historyState}>正在加载反馈记录…</p>}
                  {tickets.length === 0 && !isLoadingPanelData && !historyError && <div className={styles.empty}>
                    <h3>暂无反馈记录</h3><Button type="button" onClick={() => selectView("form")}>提交第一个问题</Button>
                  </div>}
                  {tickets.map((ticket) => <TicketEntry key={ticket.id} ticket={ticket} targeted={ticket.id === ticketId} onPreview={setPreview} />)}
                </section>
              )}
            </>
          )}
          {preview && <FeedbackImagePreview image={preview} close={() => setPreview(null)} />}
        </dialog>
      )}
    </>
  );
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

function TicketEntry({ ticket, targeted, onPreview }: { ticket: SupportTicket; targeted: boolean; onPreview: (image: PreviewImage) => void }) {
  const entry = useRef<HTMLElement>(null);
  useEffect(() => { if (targeted) entry.current?.scrollIntoView({ block: "nearest" }); }, [targeted]);
  const createdAt = new Date(ticket.createdAt);
  return (
    <article ref={entry} data-targeted={targeted || undefined} className={styles.ticket}>
      <div className={styles.ticketMeta}>
        <span className={styles.status} data-status={ticket.status}>{statusLabels[ticket.status] || ticket.status}</span>
        {!Number.isNaN(createdAt.getTime()) && <time dateTime={ticket.createdAt}>{dateFormat.format(createdAt)}</time>}
      </div>
      <h3>{ticket.title}</h3>
      <div className={styles.ticketDetails}>{typeOptions.find((item) => item.value === ticket.type)?.label || ticket.type}{ticket.pageUrl && <> · {ticket.pageUrl}</>}</div>
      <p className={styles.description}>{ticket.description}</p>
      {ticket.attachments && ticket.attachments.length > 0 && <div className={styles.thumbnails} aria-label="工单图片附件">
        {ticket.attachments.map((file, index) => <Button type="button" key={index} aria-label={`预览 ${file.name}`} onClick={() => onPreview(file)}>
          <Image src={file.url} alt={file.name} width={90} height={66} unoptimized />
        </Button>)}
      </div>}
      {ticket.adminNote && <div className={styles.reply}><strong>客服回复</strong><p>{ticket.adminNote}</p></div>}
    </article>
  );
}
