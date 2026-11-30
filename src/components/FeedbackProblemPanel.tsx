"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import ContactAdminCard from "@/components/ContactAdminCard";
import { useUser } from "@/contexts/UserContext";
import { showToast } from "@/lib/toast";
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

const maxAttachmentCount = 3;
const maxAttachmentSize = 8 * 1024 * 1024;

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
  "/profile/transactions": "积分明细",
  "/profile/recharge": "充值中心",
  "/plugin": "插件安装",
  "/login": "登录注册",
  "/support": "反馈问题入口",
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

function buildDescriptionWithAttachments(description: string, attachments: FeedbackAttachment[]) {
  const cleanDescription = description.trim();
  if (attachments.length === 0) return cleanDescription;
  const attachmentText = attachments
    .map((attachment, index) => `${index + 1}. ${attachment.name}：${attachment.url}`)
    .join("\n");
  return `${cleanDescription}\n\n附件：\n${attachmentText}`;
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
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [attachments, setAttachments] = useState<FeedbackAttachment[]>([]);
  const [isLoadingPanelData, setIsLoadingPanelData] = useState(false);
  const [isUploadingAttachment, setIsUploadingAttachment] = useState(false);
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

  const loadPanelData = useCallback(async () => {
    if (!user?.id) return;
    setIsLoadingPanelData(true);
    try {
      const response = await fetch("/api/support/tickets" + (ticketId ? "?ticket=" + encodeURIComponent(ticketId) : ""), { credentials: "include" });
      const result = await response.json().catch(() => ({})) as { success?: boolean; data?: SupportTicket[] };
      if (response.ok && result.success && Array.isArray(result.data)) {
        setTickets(result.data);
      }
    } catch (error) {
      console.error("[FeedbackProblemPanel] 加载反馈数据失败:", error);
    } finally {
      setIsLoadingPanelData(false);
    }
  }, [user?.id, ticketId]);

  useEffect(() => {
    if (!isOpen || !user?.id) return;
    void loadPanelData();
  }, [isOpen, loadPanelData, user?.id]);

  const uploadAttachment = async (file: File) => {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("folder", "support-feedback");
    formData.append("createMaterial", "false");
    formData.append("originalFileName", file.name);

    const response = await fetch("/api/upload/file", {
      method: "POST",
      credentials: "include",
      body: formData,
    });
    const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string; data?: { url?: string } };
    if (!response.ok || !result.success || !result.data?.url) {
      throw new Error(toUserFacingErrorMessage(result.message, "附件上传失败，请稍后重试"));
    }

    return { name: file.name, url: result.data.url, size: file.size } satisfies FeedbackAttachment;
  };

  const handleAttachmentChange = async (files: FileList | null) => {
    const selectedFiles = Array.from(files || []);
    if (selectedFiles.length === 0) return;

    const availableSlots = maxAttachmentCount - attachments.length;
    if (availableSlots <= 0) {
      showToast(`最多上传 ${maxAttachmentCount} 个附件`, "info");
      return;
    }

    const uploadFiles = selectedFiles.slice(0, availableSlots);
    const invalidFile = uploadFiles.find((file) => !file.type.startsWith("image/") || file.size > maxAttachmentSize);
    if (invalidFile) {
      showToast("附件暂支持 8MB 内图片截图", "error");
      return;
    }

    setIsUploadingAttachment(true);
    try {
      const uploaded = await Promise.all(uploadFiles.map(uploadAttachment));
      setAttachments((current) => [...current, ...uploaded].slice(0, maxAttachmentCount));
      showToast("附件已上传", "success");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "附件上传失败，请稍后重试", "error");
    } finally {
      setIsUploadingAttachment(false);
    }
  };

  const submitTicket = async () => {
    if (!user?.id) {
      showToast("请先登录后再提交反馈", "info");
      return;
    }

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
          description: buildDescriptionWithAttachments(form.description, attachments),
          relatedOrderNumber: null,
          pageUrl: form.pageUrl || currentPageName,
        }),
      });
      const result = await response.json() as { success?: boolean; message?: string; data?: SupportTicket };
      if (!response.ok || !result.success || !result.data) {
        showToast(toUserFacingErrorMessage(result.message, "反馈提交失败，请稍后重试"), "error");
        return;
      }

      setTickets((current) => [result.data as SupportTicket, ...current]);
      setForm((current) => ({ ...current, title: "", description: "", pageUrl: currentPageName }));
      setAttachments([]);
      window.dispatchEvent(new Event("supportTicketsChanged"));
      showToast("反馈已提交", "success");
    } catch (error) {
      console.error("[FeedbackProblemPanel] 提交反馈失败:", error);
      showToast("反馈提交失败，请稍后重试", "error");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <>
      {showTrigger ? (
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          className={triggerClassName || "rounded-full px-3 py-1 text-xs text-white/48 transition-colors hover:bg-white/[0.06] hover:text-white"}
          aria-expanded={isOpen}
        >
          {triggerLabel}
        </button>
      ) : null}

      {isOpen && typeof document !== "undefined" ? createPortal(
        <div className="fixed inset-0 z-[180] flex items-center justify-center bg-black/65 px-3 py-4 backdrop-blur-sm sm:px-6" onMouseDown={(event) => { if (event.target === event.currentTarget) setIsOpen(false); }}>
          <section role="dialog" aria-modal="true" aria-labelledby="feedback-panel-title" className="max-h-[min(90vh,760px)] w-full max-w-[480px] overflow-y-auto rounded-2xl border border-white/[0.11] bg-[#07111d]/95 p-4 text-white shadow-[0_24px_72px_rgba(0,0,0,0.5)] backdrop-blur-2xl sm:p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-cyan-100/42">Feedback</p>
                <h2 id="feedback-panel-title" className="mt-1 text-base font-semibold text-white">反馈问题</h2>
                <p className="mt-1 text-xs leading-5 text-white/42">提交后会绑定当前账号，管理员可按页面定位。</p>
              </div>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-white/10 bg-white/[0.04] text-white/55 transition hover:bg-white/[0.09] hover:text-white"
                aria-label="关闭反馈问题"
              >
                ×
              </button>
            </div>

            {!user?.id ? (
              <div className="mt-3 space-y-3">
                <div className="rounded-2xl border border-white/[0.08] bg-white/[0.045] p-3">
                  <h3 className="text-sm font-semibold text-white">登录后提交反馈</h3>
                  <p className="mt-2 text-xs leading-5 text-white/46">
                    {isLoading
                      ? "正在确认登录状态。未登录时可以先查看客服信息。"
                      : "反馈会绑定账号和页面信息，登录后管理员才能更准确定位。"}
                  </p>
                  <Link
                    href={`/login?next=${encodeURIComponent(pathname || "/home")}`}
                    className="mt-3 inline-flex rounded-full bg-white px-4 py-2 text-xs font-semibold text-black transition hover:bg-cyan-50"
                  >
                    登录/注册
                  </Link>
                </div>
                <ContactAdminCard />
              </div>
            ) : (
              <div className="mt-3 space-y-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <label className="space-y-1.5 text-xs text-white/45">
                    <span>问题类型</span>
                    <select
                      value={form.type}
                      onChange={(event) => setForm((current) => ({ ...current, type: event.target.value }))}
                      className="w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-sm text-white outline-none"
                    >
                      {typeOptions.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                    </select>
                  </label>
                  <label className="space-y-1.5 text-xs text-white/45">
                    <span>相关页面</span>
                    <select
                      value={form.pageUrl}
                      onChange={(event) => setForm((current) => ({ ...current, pageUrl: event.target.value }))}
                      className="w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-sm text-white outline-none"
                    >
                      {pageOptions.map((item) => <option key={item} value={item}>{item}</option>)}
                    </select>
                  </label>
                </div>

                <input
                  value={form.title}
                  onChange={(event) => setForm((current) => ({ ...current, title: event.target.value }))}
                  placeholder="问题标题"
                  className="w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-sm text-white outline-none placeholder:text-white/28"
                />
                <textarea
                  value={form.description}
                  onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))}
                  placeholder="请描述发生了什么、你希望得到什么结果"
                  rows={3}
                  className="w-full resize-none rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-sm leading-6 text-white outline-none placeholder:text-white/28"
                />

                <div>
                  <label className="group relative flex min-h-14 items-center gap-3 rounded-xl border border-dashed border-white/20 bg-white/[.015] px-3 py-2 text-white/75 transition hover:border-violet-300/50 hover:bg-violet-400/[.045] focus-within:ring-2 focus-within:ring-violet-300 has-disabled:opacity-50">
                    <input type="file" accept="image/*" multiple aria-label="上传附件" className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
                      onChange={(event) => { void handleAttachmentChange(event.target.files); event.target.value = ""; }}
                      disabled={isUploadingAttachment || attachments.length >= maxAttachmentCount} />
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5 shrink-0 text-violet-200"><path d="m8 13 7-7a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7l9-9" /><path d="m7 14 7-7" /></svg>
                    <span className="min-w-0 flex-1"><span className="block text-xs font-medium">{isUploadingAttachment ? "上传中…" : "添加截图"}</span>
                      <span className="mt-0.5 block text-[11px] text-white/48">每张图片不超过 8 MB</span></span>
                    <span className="text-xs tabular-nums text-white/52">{attachments.length} / {maxAttachmentCount}</span>
                  </label>
                  {attachments.length > 0 ? (
                    <div className="mt-2 space-y-1.5">
                      {attachments.map((attachment) => (
                        <div key={attachment.url} className="flex items-center justify-between gap-2 rounded-xl bg-black/20 px-2 py-1.5 text-[11px] text-white/55">
                          <span className="truncate">{attachment.name} · {formatSize(attachment.size)}</span>
                          <button
                            type="button"
                            onClick={() => setAttachments((current) => current.filter((item) => item.url !== attachment.url))}
                            className="shrink-0 text-white/36 transition hover:text-white"
                          >
                            移除
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>

                <button
                  type="button"
                  onClick={() => void submitTicket()}
                  disabled={isSubmitting || isUploadingAttachment}
                  className="zaomeng-primary-button w-full rounded-xl py-2.5 text-sm font-semibold disabled:opacity-50"
                >
                  {isSubmitting ? "提交中..." : "提交反馈"}
                </button>

                <section className="rounded-2xl border border-white/[0.08] bg-white/[0.04] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-white">我的反馈</h3>
                    {isLoadingPanelData ? <span className="text-[11px] text-white/35">加载中</span> : null}
                  </div>
                  <div className="mt-2 max-h-28 space-y-2 overflow-y-auto pr-1">
                    {tickets.length === 0 ? (
                      <p className="rounded-xl border border-white/8 bg-black/18 px-3 py-3 text-xs text-white/42">暂无反馈记录</p>
                    ) : tickets.map((ticket) => (
                      <article ref={node => { if (ticket.id === ticketId && node) node.scrollIntoView({ block: "nearest" }); }} key={ticket.id} className="rounded-xl border border-white/8 bg-black/18 px-3 py-2">
                        <div className="flex items-center justify-between gap-2">
                          <p className="truncate text-xs font-semibold text-white">{ticket.title}</p>
                          <span className="shrink-0 rounded-full border border-white/10 px-2 py-0.5 text-[10px] text-white/58">{statusLabels[ticket.status] || ticket.status}</span>
                        </div>
                        <p className="mt-1 text-[11px] text-white/36">{typeOptions.find((item) => item.value === ticket.type)?.label || ticket.type}</p>
                        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-5 text-white/55">{ticket.description}</p>
                        {ticket.attachments?.length ? (
                          <div className="mt-2 flex flex-wrap gap-1.5" aria-label="工单图片附件">
                            {ticket.attachments.map((attachment, index) => (
                              <a key={`${ticket.id}-${index}`} href={attachment.url} target="_blank" rel="noreferrer" className="relative h-12 w-12 overflow-hidden rounded-md border border-white/10 bg-black/30" title={attachment.name}>
                                <Image src={attachment.url} alt={attachment.name} fill unoptimized sizes="48px" className="object-cover" />
                              </a>
                            ))}
                          </div>
                        ) : null}
                        {ticket.adminNote && <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-cyan-100/85">客服回复 · {ticket.adminNote}</p>}
                      </article>
                    ))}
                  </div>
                </section>
              </div>
            )}
          </section>
        </div>,
        document.body,
      ) : null}
    </>
  );
}
