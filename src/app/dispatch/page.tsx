"use client";

import { Suspense, useEffect, useRef, useState, type ChangeEvent } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { quoteDiamonds, dispatchPrice, formatDiamonds } from "@/lib/diamondWallet";
import DiamondIcon from "@/components/DiamondIcon";
import DispatchAfterSaleDialog from "@/components/DispatchAfterSaleDialog";
import Navbar from "@/components/Navbar";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { useUser } from "@/contexts/UserContext";
import { showToast } from "@/lib/toast";
import { toUserFacingErrorMessage } from "@/lib/userFacingError";
import { dispatchGroupLabels, getDispatchGroup, parseDispatchGroup, type DispatchOrderGroup } from "@/lib/dispatchOrderGroup";
import { useDispatchChatUnread } from "@/lib/useDispatchChatUnread";
import { DISPATCH_HALL_HINT, getDispatchView, type DispatchView } from "@/lib/dispatchView";
import { canAccessDispatchView } from "@/lib/dispatchPermissions";
import { estimateServerClockOffset, formatDispatchWaitTime, getDispatchStatusLabel } from "@/lib/dispatchCardState";
import { getDispatchDesignerName } from "@/lib/dispatchDesignerAccount";
import { getDispatchCardContentClassName, getDispatchCardDeliveryActionClassName, getDispatchCardHallClaimActionClassName, getDispatchOrderListClassName } from "@/lib/dispatchCardDeliveryActionClassName";
type DispatchAttachment = { name: string; url: string; size: number };

const DISPATCH_MATERIALS = ["菲林壳", "液态硅胶硅胶壳", "透明壳", "天生眼手机壳", "肤感镜面全屏的", "金属漆仿原水凝壳"];

function MaterialPicker({ value, customMaterial, onSelect, onCustomChange }: {
  value: string;
  customMaterial: string;
  onSelect: (value: string) => void;
  onCustomChange: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  return <div ref={root} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={(event) => {
    if (open && event.key === "Escape") {
      event.stopPropagation();
      trigger.current?.focus();
      setOpen(false);
    }
  }}>
    <label htmlFor="dispatch-material" className="mb-1.5 block text-xs font-medium text-white/60">手机壳材质</label>
    <button ref={trigger} id="dispatch-material" type="button" aria-expanded={open} aria-controls={open ? "dispatch-material-options" : undefined}
      onClick={() => setOpen(!open)}
      className="flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border border-white/15 bg-white/[.035] px-3 py-2 text-sm hover:border-white/30 focus-visible:outline-violet-300 aria-expanded:border-violet-300/45">
      <span className={`min-w-0 truncate ${value ? "text-white/90" : "text-white/55"}`}>{value === "自定义" ? customMaterial.trim() || "自定义" : value || "请选择材质"}</span>
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={`h-4 w-4 text-white/50 transition-transform ${open ? "rotate-180" : ""}`}><path d="m4 6 4 4 4-4" /></svg>
    </button>
    {open && <div role="group" aria-label="选择手机壳材质" id="dispatch-material-options"
      className="mt-1.5 grid grid-cols-2 gap-1 rounded-xl border border-white/15 bg-[#16212c] p-1.5 shadow-lg">
      {DISPATCH_MATERIALS.map((material) =>
        <button key={material} type="button" aria-pressed={material === value} onClick={() => {
          onSelect(material);
          trigger.current?.focus();
          setOpen(false);
        }} className="flex min-h-9 items-center justify-between gap-1 rounded-md px-2.5 py-2 text-left text-xs text-white/80 hover:bg-white/[.08] focus-visible:outline-violet-300 aria-pressed:bg-violet-400/15 aria-pressed:text-violet-100">
          {material}{material === value && <span aria-hidden="true">✓</span>}
        </button>
      )}
      <input type="text" aria-label="自定义材质" placeholder="自定义" value={customMaterial} maxLength={60}
        onFocus={() => onSelect("自定义")} onChange={(event) => onCustomChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
            event.preventDefault();
            trigger.current?.focus();
            setOpen(false);
          }
        }}
        className="col-span-2 min-h-9 w-full min-w-0 rounded-md border border-transparent bg-transparent px-2.5 py-2 text-xs text-cyan-100 placeholder:text-white/80 hover:bg-white/[.08] focus:border-cyan-200/35 focus:bg-cyan-200/[.06] focus:outline-none focus:placeholder:text-white/45" />
    </div>}
  </div>;
}

type DeliveryKind = "comparison" | "psd";
type DeliveryFile = { name: string; status: "uploading" | "ready" | "error"; value?: string; error?: string };
type DeliveryDraft = Partial<Record<DeliveryKind, DeliveryFile>>;

type DispatchOrder = {
  hasAfterSale?: boolean;
  revisionCount?: number;
  revisionAwaitingReview?: boolean;
  deliveryVersions?: { comparisonImageUrl: string | null; deliveredAt: string | null }[];
  buyerName?: string;
  id: string;
  orderNumber: string;
  title: string;
  sourceImageUrl: string;
  material: string;
  customMaterial: string | null;
  hollow: boolean;
  hollowDetails: string | null;
  hollowAttachments: DispatchAttachment[] | null;
  note: string | null;
  noteAttachments: DispatchAttachment[] | null;
  deliveryHours: number;
  status: string;
  designerName: string | null;
  designerUserId?: string | null;
  comparisonImageUrl: string | null;
  deliveredAt?: string | null;
  confirmedAt?: string | null;
  hasSourceFile: boolean;
  createdAt: string;
  userId?: string;
};

const MAX_ATTACHMENTS = 3;
const MAX_ATTACHMENT_SIZE = 8 * 1024 * 1024;
function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "刚刚提交";
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(date);
}

function statusClass(status: string) {
  if (status === "pending_assignment") return "border-amber-200/45 bg-amber-300/16 text-amber-50 shadow-[0_0_0_1px_rgba(251,191,36,0.08)]";
  if (status === "completed") return "border-emerald-300/20 bg-emerald-300/10 text-emerald-100";
  if (status === "delivered") return "border-cyan-200/20 bg-cyan-300/10 text-cyan-50";
  if (status === "in_progress") return "border-amber-200/20 bg-amber-300/10 text-amber-50";
  return "border-white/12 bg-white/[0.045] text-white/64";
}

function Icon({ name }: { name: "upload" | "image" | "plus" | "download" | "clock" | "copy" }) {
  const paths = {
    upload: <><path d="M12 16V4m0 0L7 9m5-5 5 5" /><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></>,
    image: <><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="m21 15-5-5L5 21" /></>,
    plus: <path d="M12 5v14m-7-7h14" />,
    download: <><path d="M12 3v12m0 0 5-5m-5 5-5-5" /><path d="M4 17v3h16v-3" /></>,
    clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3 2" /></>,
    copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>,
  };
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">{paths[name]}</svg>;
}

function OrderNumber({ orderNumber, onCopy }: { orderNumber: string; onCopy: (orderNumber: string) => void }) {
  return <span className="inline-flex max-w-full items-center gap-2 text-[11px]">
    <span className="shrink-0 text-white/42">订单号：</span>
    <span className="truncate font-mono font-medium text-white/76">{orderNumber}</span>
    <button type="button" title="复制订单号" aria-label={`复制订单号 ${orderNumber}`} onClick={(event) => { event.stopPropagation(); onCopy(orderNumber); }} className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-white/42 transition hover:bg-white/[0.08] hover:text-white/90"><Icon name="copy" /></button>
  </span>;
}

function DispatchStatusBadge({ status, afterSale = false, revisionAwaitingReview }: { status: string; afterSale?: boolean; revisionAwaitingReview?: boolean }) {
  if (status === "delivered" && revisionAwaitingReview) return <span className="rounded-full border border-cyan-200/25 bg-cyan-300/10 px-2.5 py-1 text-[11px] font-medium text-cyan-100">修改稿待验收</span>;
  if (getDispatchGroup(status, afterSale) === "aftersale") return <span className="rounded-full border border-violet-300/30 bg-violet-400/10 px-2.5 py-1 text-[11px] font-medium text-violet-200">售后中</span>;
  if (status === "in_progress") return <StatusBadge status="处理中" className="border border-blue-300/20 px-2.5 py-1 text-[11px]" />;
  return <span className={`rounded-full border px-2.5 py-1 text-[11px] font-medium ${statusClass(status)}`}>{getDispatchStatusLabel(status)}</span>;
}

function DispatchPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, isLoading, refreshUser } = useUser();
  const [publishOpen, setPublishOpen] = useState(false);
  const [orders, setOrders] = useState<DispatchOrder[]>([]);
  const view = getDispatchView(searchParams.get("view"));
  const group = parseDispatchGroup(searchParams.get("group"));
  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const [hasMore, setHasMore] = useState(false);
  const { unreadByOrder, markRendered } = useDispatchChatUnread(user?.id);
  const unreadOrderIds = Object.keys(unreadByOrder).filter(id => unreadByOrder[id] > 0).sort().join(",");
  const [loadingOrders, setLoadingOrders] = useState(true);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [hollowAttachments, setHollowAttachments] = useState<DispatchAttachment[]>([]);
  const [noteAttachments, setNoteAttachments] = useState<DispatchAttachment[]>([]);
  const [revisionFor, setRevisionFor] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [deliveryOrderId, setDeliveryOrderId] = useState<string | null>(null);
  const [comparisonSelection, setComparisonSelection] = useState<{orderId: string; version: number} | null>(null);
  const [sourceImagePreviewOpen, setSourceImagePreviewOpen] = useState(false);
  const [sourceImageDownloading, setSourceImageDownloading] = useState(false);
  const [claimingOrderId, setClaimingOrderId] = useState<string | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const serverClockOffsetRef = useRef(0);
  const [deliveryDrafts, setDeliveryDrafts] = useState<Record<string, DeliveryDraft>>({});
  const deliveryClientIds = useRef(new Map<string, string>());
  const [deliveryErrors, setDeliveryErrors] = useState<Record<string, string>>({});
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const [sendingDelivery, setSendingDelivery] = useState(false);
  const [form, setForm] = useState({
    title: "",
    sourceImageUrl: "",
    sourceImageName: "",
    material: "",
    customMaterial: "",
    hollow: false,
    hollowDetails: "",
    note: "",
    deliveryHours: 24,
  });
  const quote = quoteDiamonds(dispatchPrice(form.deliveryHours), user?.ordinaryCents || 0, user?.vipCents || 0, true);
  const requestId = useRef("");
  const mainImageRef = useRef<HTMLInputElement | null>(null);
  const hollowFileRef = useRef<HTMLInputElement | null>(null);
  const noteFileRef = useRef<HTMLInputElement | null>(null);
  const selectedOrder = orders.find((order) => order.id === selectedOrderId) || null;
  const linkedOrder = searchParams.get("order");
  const linkedChat = searchParams.get("chat") === "1";
  useEffect(() => {
    setSelectedOrderId(linkedChat ? null : linkedOrder);
    setRevisionFor(linkedChat ? linkedOrder : null);
  }, [linkedOrder, linkedChat]);
  const deliveryOrder = orders.find((order) => order.id === deliveryOrderId) || null;
  const revisionOrder = orders.find((order) => order.id === revisionFor);
  const reviewDelivery = selectedOrder?.status === "delivered" || selectedOrder?.status === "completed";
  const compareImages = Boolean(reviewDelivery && selectedOrder?.comparisonImageUrl);
  const earlierVersions = selectedOrder?.deliveryVersions?.slice(0, -1) ?? [];
  const previousVersionIndex = selectedOrder && comparisonSelection?.orderId === selectedOrder.id ? comparisonSelection.version : -1;
  const previousImage = earlierVersions[previousVersionIndex]?.comparisonImageUrl;
  const previousTitle = previousVersionIndex === 0 ? "首版交付" : `第 ${previousVersionIndex} 次修改`;
  const inheritedImage = Boolean(selectedOrder?.comparisonImageUrl && earlierVersions.at(-1)?.comparisonImageUrl === selectedOrder.comparisonImageUrl);
  const selectedOrderIsMine = selectedOrder?.userId === user?.id;
  const selectedOrderIsClaimedByMe = selectedOrder?.designerUserId
    ? selectedOrder.designerUserId === user?.id
    : selectedOrder?.designerName === user?.username;

  const copyOrderNumber = async (orderNumber: string) => {
    try {
      await navigator.clipboard.writeText(orderNumber);
      showToast("订单号已复制", "success");
    } catch {
      showToast("复制失败，请检查浏览器剪贴板权限", "error");
    }
  };

  const downloadSourceImage = async (order: DispatchOrder) => {
    if (!order.sourceImageUrl.startsWith("http")) {
      showToast("当前图片链接暂不支持下载", "error");
      return;
    }
    const extension = new URL(order.sourceImageUrl).pathname.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() || "jpg";
    const fileName = `dispatch-${order.orderNumber || "order"}-reference.${extension}`;
    setSourceImageDownloading(true);
    try {
      const signedResponse = await fetch(`/api/image/download-url?url=${encodeURIComponent(order.sourceImageUrl)}&filename=${encodeURIComponent(fileName)}`, { credentials: "include" });
      const signedResult = signedResponse.ok ? await signedResponse.json().catch(() => null) as { success?: boolean; data?: { downloadUrl?: string } } | null : null;
      if (signedResult?.success && signedResult.data?.downloadUrl) {
        const link = document.createElement("a");
        link.href = signedResult.data.downloadUrl;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        showToast("下载已开始", "success");
        return;
      }

      const response = await fetch(`/api/image/download?url=${encodeURIComponent(order.sourceImageUrl)}&filename=${encodeURIComponent(fileName)}`, { credentials: "include" });
      if (!response.ok) throw new Error(`下载失败: ${response.status}`);
      const blobUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(blobUrl);
      showToast("下载已开始", "success");
    } catch {
      showToast("下载失败，请重试", "error");
    } finally {
      setSourceImageDownloading(false);
    }
  };

  const [listRevision, setListRevision] = useState(0);
  const refreshOrders = () => setListRevision(revision => revision + 1);
  const isAdmin = Number(user?.isAdmin) === 1;
  const isDesigner = Number(user?.isDesigner) === 1;

  useEffect(() => {
    if (isLoading) return;
    if (!user?.id) {
      router.replace("/login?next=/dispatch");
      return;
    }
    if (!canAccessDispatchView({ isAdmin, isDesigner }, view)) {
      const nextView = isDesigner ? "hall" : "mine";
      window.history.replaceState(null, "", `/dispatch?view=${nextView}`);
      return;
    }
    const controller = new AbortController();
    let fetching = false;
    async function fetchOrders(quiet = false) {
      if (fetching) return;
      fetching = true;
      if (!quiet) {
        setLoadingOrders(true);
        setOrdersError(null);
      }
      const requestStartedAt = Date.now();
      try {
        const orderQuery = linkedOrder ? "&order=" + encodeURIComponent(linkedOrder) : "";
        const filterQuery = view === "hall" ? "" : `&group=${group}&page=${page}`;
        const response = await fetch(`/api/dispatch/orders?view=${view}${filterQuery}${orderQuery}`, { credentials: "include", signal: controller.signal });
        const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string; data?: DispatchOrder[]; hasMore?: boolean; serverTime?: string };
        if (controller.signal.aborted) return;
        if (!response.ok || !result.success) throw new Error(result.message || "加载派单失败");
        const responseReceivedAt = Date.now();
        serverClockOffsetRef.current = estimateServerClockOffset(result.serverTime || "", requestStartedAt, responseReceivedAt);
        setClockNow(responseReceivedAt + serverClockOffsetRef.current);
        setOrdersError(null);
        setHasMore(result.hasMore === true);
        setOrders(Array.isArray(result.data) ? result.data : []);
      } catch (error) {
        if (controller.signal.aborted || quiet) return;
        setOrdersError(toUserFacingErrorMessage(error instanceof Error ? error.message : "", "派单列表加载失败，请稍后重试"));
        showToast(toUserFacingErrorMessage(error instanceof Error ? error.message : "", "派单列表加载失败，请稍后重试"), "error");
      } finally {
        fetching = false;
        if (!controller.signal.aborted && !quiet) setLoadingOrders(false);
      }
    }
    void fetchOrders();
    const refreshVisibleOrders = () => {
      if (document.visibilityState === "visible") void fetchOrders(true);
    };
    const timer = window.setInterval(refreshVisibleOrders, 30000);
    document.addEventListener("visibilitychange", refreshVisibleOrders);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshVisibleOrders);
    };
  }, [isLoading, router, user?.id, isAdmin, isDesigner, view, linkedOrder, listRevision, group, page, unreadOrderIds]);

  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now() + serverClockOffsetRef.current), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!selectedOrderId || revisionFor || sourceImagePreviewOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectedOrderId(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [selectedOrderId, revisionFor, sourceImagePreviewOpen]);

  useEffect(() => {
    if (!deliveryOrderId || busyOrderId === deliveryOrderId) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDeliveryOrderId(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [busyOrderId, deliveryOrderId]);

  useEffect(() => {
    if (!sourceImagePreviewOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSourceImagePreviewOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [sourceImagePreviewOpen]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const imageUrl = params.get("image");
    if (!imageUrl) return;
    setForm((current) => ({
      ...current,
      sourceImageUrl: imageUrl,
      sourceImageName: params.get("name") || "图库素材",
    }));
    setPublishOpen(true);
  }, []);

  useEffect(() => {
    if (!publishOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting && !uploading) setPublishOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [publishOpen, submitting, uploading]);

  const uploadImage = async (file: File, folder: string) => {
    const body = new FormData();
    body.append("file", file);
    body.append("folder", folder);
    body.append("createMaterial", "false");
    body.append("originalFileName", file.name);
    const response = await fetch("/api/upload/file", { method: "POST", credentials: "include", body });
    const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string; data?: { url?: string } };
    if (!response.ok || !result.success || !result.data?.url) throw new Error(result.message || "附件上传失败");
    return { name: file.name, url: result.data.url, size: file.size } satisfies DispatchAttachment;
  };

  const uploadImageGroup = async (event: ChangeEvent<HTMLInputElement>, group: "hollow" | "note") => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (!files.length) return;
    const current = group === "hollow" ? hollowAttachments : noteAttachments;
    if (current.length + files.length > MAX_ATTACHMENTS) {
      showToast(`每处最多上传 ${MAX_ATTACHMENTS} 个附件`, "info");
      return;
    }
    const invalid = files.find((file) => !file.type.startsWith("image/") || file.size > MAX_ATTACHMENT_SIZE);
    if (invalid) {
      showToast("附件仅支持 8MB 内图片", "error");
      return;
    }
    setUploading(true);
    try {
      const uploaded = await Promise.all(files.map((file) => uploadImage(file, "dispatch-attachments")));
      if (group === "hollow") setHollowAttachments((items) => [...items, ...uploaded]);
      else setNoteAttachments((items) => [...items, ...uploaded]);
      showToast("附件已上传", "success");
    } catch (error) {
      showToast(toUserFacingErrorMessage(error instanceof Error ? error.message : "", "附件上传失败，请重试"), "error");
    } finally {
      setUploading(false);
    }
  };

  const uploadMainImage = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/") || file.size > 15 * 1024 * 1024) {
      showToast("主图仅支持 15MB 内图片", "error");
      return;
    }
    setUploading(true);
    try {
      const uploaded = await uploadImage(file, "dispatch-reference");
      setForm((current) => ({ ...current, sourceImageUrl: uploaded.url, sourceImageName: file.name }));
      showToast("主图已上传", "success");
    } catch (error) {
      showToast(toUserFacingErrorMessage(error instanceof Error ? error.message : "", "主图上传失败，请重试"), "error");
    } finally {
      setUploading(false);
    }
  };

  const submitOrder = async () => {
    if (!form.sourceImageUrl) return showToast("请先上传彩绘主图", "error");
    if (!quote.affordable) return showToast("钻石余额不足，请前往充值中心", "error");
    if (!requestId.current) requestId.current = crypto.randomUUID();
    setSubmitting(true);
    try {
      const response = await fetch("/api/dispatch/orders", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedCents: quote.payable, requestId: requestId.current,
          title: form.title,
          sourceImageUrl: form.sourceImageUrl,
          material: form.material,
          customMaterial: form.customMaterial,
          hollow: form.hollow,
          hollowDetails: form.hollowDetails,
          hollowAttachments,
          note: form.note,
          noteAttachments,
          deliveryHours: form.deliveryHours,
        }),
      });
      const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string };
      if (!response.ok || !result.success) { await refreshUser(); throw new Error(result.message || "提交失败"); }
      requestId.current = "";
      await refreshUser();
      setForm({ title: "", sourceImageUrl: "", sourceImageName: "", material: "", customMaterial: "", hollow: false, hollowDetails: "", note: "", deliveryHours: 24 });
      setHollowAttachments([]);
      setNoteAttachments([]);
      refreshOrders();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
      setPublishOpen(false);
      showToast("需求已提交", "success");
    } catch (error) {
      showToast(toUserFacingErrorMessage(error instanceof Error ? error.message : "", "派单提交失败，请稍后重试"), "error");
    } finally {
      setSubmitting(false);
    }
  };

  const confirmDelivery = async (orderId: string) => {
    if (confirmingId) return;
    setConfirmingId(orderId);
    try {
      const response = await fetch(`/api/dispatch/orders/${orderId}/confirm`, { method: "POST", credentials: "include" });
      const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string };
      if (!response.ok || !result.success) throw new Error(result.message || "确认失败");
      setOrders(current => current.map(order => order.id === orderId ? { ...order, status: "completed" } : order));
      refreshOrders();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
      showToast("已确认收货", "success");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "确认失败，请稍后重试", "error");
    } finally {
      setConfirmingId(null);
    }
  };

  function closeTicket() {
    setRevisionFor(null);
    if (linkedChat) {
      const url = new URL(window.location.href);
      url.searchParams.delete("chat");
      url.searchParams.delete("order");
      window.history.replaceState(null, "", url.pathname + url.search);
    }
  }

  function chatAction(order: DispatchOrder, inCard = false) {
    const unread = unreadByOrder[order.id] || 0;
    return <button type="button" onClick={() => setRevisionFor(order.id)}
      className={`zaomeng-ghost-button ${inCard ? getDispatchCardDeliveryActionClassName() : "rounded-full px-3 py-2 text-xs"}`}>
      {unread ? <><span aria-hidden="true" className="mr-1.5 inline-block size-1.5 rounded-full bg-rose-400" /><span className="text-rose-200">售后新消息 · {unread}</span></> : order.hasAfterSale ? "售后沟通" : "申请工单"}
    </button>;
  }

  const claimHallOrder = async (order: DispatchOrder) => {
    setClaimingOrderId(order.id);
    try {
      const response = await fetch(`/api/dispatch/orders/${order.id}/claim`, {
        method: "POST",
        credentials: "include",
      });
      const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string };
      if (response.status === 409 && /已被其他设计师接单/.test(result.message || "")) {
        refreshOrders();
        throw new Error("这条需求刚被其他画师接走，大厅列表已刷新");
      }
      if (!response.ok || !result.success) throw new Error(result.message || "接单失败");
      refreshOrders();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
      setDeliveryOrderId(null);
      showToast("已成功接单", "success");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "接单失败，请稍后重试", "error");
    } finally {
      setClaimingOrderId(null);
    }
  };

  async function uploadDeliveryFile(order: DispatchOrder, kind: DeliveryKind, event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || busyOrderId) return;
    const isImage = kind === "comparison";
    const label = isImage ? "对比图" : "PSD";
    function updateFile(state: DeliveryFile) {
      setDeliveryDrafts(current => ({ ...current, [order.id]: { ...current[order.id], [kind]: state } }));
    }
    deliveryClientIds.current.delete(order.id);
    setBusyOrderId(order.id);
    setDeliveryErrors(current => ({ ...current, [order.id]: "" }));
    updateFile({ status: "uploading", name: file.name });
    try {
      if (isImage && (!file.type.startsWith("image/") || !file.size || file.size > 15 * 1024 * 1024)) throw new Error("请选择 15 MB 内的图片");
      if (!isImage && (!file.name.toLowerCase().endsWith(".psd") || !file.size || file.size > 120 * 1024 * 1024)) throw new Error("请选择 120 MB 内的 PSD 文件");
      const body = new FormData();
      body.append("file", file);
      if (isImage) {
        body.append("folder", "dispatch-comparisons");
        body.append("createMaterial", "false");
        body.append("originalFileName", file.name);
      } else {
        body.append("orderId", order.id);
      }
      const path = isImage ? "/api/upload/file" : `/api/dispatch/orders/${order.id}/source-file`;
      const response = await fetch(path, { method: "POST", credentials: "include", body });
      const result = await response.json().catch(() => ({}));
      const value = isImage ? result.data?.url : result.data?.key;
      if (!response.ok || !result.success || !value) {
        throw new Error(response.status === 413 ? "文件超过服务器上传限制" : result.message || label + "上传失败");
      }
      updateFile({ name: file.name, status: "ready", value });
    } catch (error) {
      updateFile({ name: file.name, status: "error", error: toUserFacingErrorMessage(error instanceof Error ? error.message : "", label + "上传失败，请重试") });
    } finally {
      setBusyOrderId(null);
    }
  }

  const submitHallDelivery = async (order: DispatchOrder) => {
    const draft = deliveryDrafts[order.id];
    if (busyOrderId || (!draft?.comparison?.value && !draft?.psd?.value)) return;
    setSendingDelivery(true);
    setDeliveryErrors(current => ({ ...current, [order.id]: "" }));
    setBusyOrderId(order.id);
    try {
      const clientId = deliveryClientIds.current.get(order.id) ?? crypto.randomUUID();
      deliveryClientIds.current.set(order.id, clientId);
      const response = await fetch(`/api/dispatch/orders/${order.id}/deliver`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          comparisonImageUrl: draft.comparison?.value,
          sourceFileKey: draft.psd?.value,
        }),
      });
      const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string };
      if (!response.ok || !result.success) throw new Error(result.message || "提交交付失败");
      setDeliveryOrderId(null);
      deliveryClientIds.current.delete(order.id);
      setDeliveryDrafts(current => {
        const next = { ...current };
        delete next[order.id];
        return next;
      });
      refreshOrders();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
      showToast(order.status === "delivered" ? "修改稿已提交，等待买家验收" : "交付已提交，等待买家确认", "success");
    } catch (error) {
      setDeliveryErrors(current => ({ ...current, [order.id]: toUserFacingErrorMessage(error instanceof Error ? error.message : "", "提交交付失败，请重试") }));
    } finally {
      setSendingDelivery(false);
      setBusyOrderId(null);
    }
  };

  function deliveryControls(order: DispatchOrder, showCancel = false) {
    const draft = deliveryDrafts[order.id] || {};
    const busy = busyOrderId !== null;
    const ready = Boolean(draft.comparison?.value || draft.psd?.value);
    return <>
      <div className="mt-4 grid gap-2 sm:grid-cols-2">
        {(["comparison", "psd"] as const).map(kind => {
          const asset = draft[kind];
          const image = kind === "comparison";
          const title = image ? "交付对比图" : "PSD 源文件";
          return <div key={kind} className="min-w-0">
            <label className="relative flex min-h-24 cursor-pointer items-center gap-3 rounded-xl border border-dashed border-white/18 bg-white/[.035] px-3 text-white/75 transition hover:border-violet-300/50 focus-within:ring-2 focus-within:ring-violet-300">
              <input type="file" accept={image ? "image/*" : ".psd,application/octet-stream"} aria-label={"上传" + title} disabled={busy}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-wait" onChange={event => void uploadDeliveryFile(order, kind, event)} />
              {image && asset?.value ? <Image src={asset.value} alt="已上传对比图预览" width={56} height={56} unoptimized className="h-14 w-14 shrink-0 rounded-lg bg-black/20 object-contain" /> :
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-white/[.05]"><Icon name={image ? "image" : "upload"} /></span>}
              <span className="min-w-0"><strong className="block text-xs font-medium">{title}</strong>
                <span className="mt-1 block truncate text-xs text-white/65" title={asset?.name}>{asset?.name || (image ? "选择图片 · 最大 15 MB" : "选择文件 · 最大 120 MB")}</span>
                {asset && <span role="status" className="mt-1 block text-[11px] text-violet-200">{asset.status === "ready" ? "已上传 · 点击更换" : asset.status === "uploading" ? "正在上传…" : "点击重新选择"}</span>}
              </span>
            </label>
            {asset?.error && <p role="alert" className="mt-1.5 text-xs text-rose-200">{asset.error}</p>}
          </div>;
        })}
      </div>
      {deliveryErrors[order.id] && <p role="alert" className="mt-3 text-xs text-rose-200">{deliveryErrors[order.id]}</p>}
      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        {showCancel && <button type="button" disabled={busy} onClick={() => setDeliveryOrderId(null)} className="zaomeng-ghost-button rounded-full px-4 py-2 text-xs">取消</button>}
        <button type="button" disabled={busy || !ready} onClick={() => void submitHallDelivery(order)} className="zaomeng-primary-button rounded-full px-4 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-40">{sendingDelivery && busyOrderId === order.id ? "提交中…" : order.status === "delivered" ? "提交修改稿" : "提交交付"}</button>
      </div>
    </>;
  }

  const changeGroup = (nextGroup: DispatchOrderGroup, nextPage = 1) => {
    const params = new URLSearchParams(window.location.search);
    params.set("view", view);
    if (nextGroup === "all") params.delete("group"); else params.set("group", nextGroup);
    if (nextPage === 1) params.delete("page"); else params.set("page", String(nextPage));
    params.delete("chat");
    params.delete("order");
    window.history.replaceState(null, "", `/dispatch?${params}`);
  };
  const personalOrders = orders.filter(order => group === "all" || getDispatchGroup(order.status, !!(order.hasAfterSale || unreadByOrder[order.id]), order.revisionAwaitingReview) === group)
    .sort((left, right) => Number(!!unreadByOrder[right.id]) - Number(!!unreadByOrder[left.id]));
  const changeView = (nextView: DispatchView) => {
    const params = new URLSearchParams(window.location.search);
    params.set("view", nextView);
    if (nextView === view) return;
    params.delete("group");
    params.delete("page");
    params.delete("order");
    params.delete("chat");
    setRevisionFor(null);
    setLoadingOrders(true);
    window.history.replaceState(null, "", `/dispatch?${params.toString()}`);
  };

  if (isLoading || !user?.id) {
    return <><Navbar /><main className="mx-auto max-w-5xl px-4 py-16 text-sm text-white/45">派单加载中…</main></>;
  }

  return (
    <>
      <Navbar />
      <main className="mx-auto max-w-5xl px-4 pb-16 pt-6 sm:px-6 sm:pt-9">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="mt-1 text-2xl font-semibold text-white">{user.isDesigner && !user.isAdmin ? "接单大厅" : "手机壳彩绘派单"}</h1>
          </div>
          {(!user.isDesigner || user.isAdmin) ? <button type="button" onClick={() => setPublishOpen(true)} className="zaomeng-primary-button inline-flex items-center gap-2 rounded-full px-4 py-2.5 text-sm font-semibold">
            <Icon name="plus" /> 发布需求
          </button> : null}
        </div>

        <div className="mb-5 flex items-center justify-between gap-3">
          <div className="inline-flex rounded-full border border-white/[0.08] bg-white/[0.035] p-1" role="tablist" aria-label="派单视图">
            {([
              ...(canAccessDispatchView({ isAdmin, isDesigner }, "mine") ? [["mine", "我的派单"]] : []),
              ...(canAccessDispatchView({ isAdmin, isDesigner }, "accepted") ? [["hall", "接单大厅"], ["accepted", "我接的单"]] : []),
            ] as [DispatchView, string][]).map(([value, label]) => (
              <button key={value} type="button" role="tab" aria-selected={view === value} onClick={() => changeView(value)} className={`rounded-full px-3 py-2 text-xs font-medium transition sm:px-3.5 ${view === value ? "bg-white/[0.12] text-white" : "text-white/45 hover:text-white/75"}`}>
                {label}
              </button>
            ))}
          </div>
          {view === "hall" ? <span className="text-[11px] text-white/34">{DISPATCH_HALL_HINT}</span> : null}
        </div>

        {view !== "hall" ? <section aria-label={view === "mine" ? "我的派单" : "我接的单"} className={getDispatchOrderListClassName()}>
          <div role="group" aria-label="订单状态" className="mb-4 flex flex-wrap gap-x-1 gap-y-2 border-b border-white/10 pb-3">
            {(Object.entries(dispatchGroupLabels) as [DispatchOrderGroup, string][]).map(([key,label]) =>
              <button key={key} type="button" aria-pressed={group === key} onClick={() => changeGroup(key)}
                className={`rounded-lg px-3 py-1.5 text-xs transition focus-visible:outline-2 focus-visible:outline-violet-300 ${group === key ? "bg-violet-300/12 font-medium text-violet-100" : "text-white/55 hover:bg-white/5 hover:text-white"}`}>{label}</button>)}
          </div>
          {loadingOrders ? <div className="py-16 text-center text-sm text-white/38">正在加载{view === "accepted" ? "接单记录" : "派单"}…</div> : ordersError ? <div className="zaomeng-glass-panel rounded-2xl px-5 py-12 text-center"><p className="text-sm text-white/65">{ordersError}</p><button type="button" onClick={refreshOrders} className="zaomeng-ghost-button mt-4 rounded-full px-3.5 py-2 text-xs">重新加载</button></div> : personalOrders.length === 0 ? (
            <div className="zaomeng-glass-panel rounded-2xl px-5 py-14 text-center">
              <p className="text-sm font-medium text-white/78">{group !== "all" ? `暂无${dispatchGroupLabels[group]}订单` : view === "accepted" ? "还没有接单记录" : "还没有派单需求"}</p>
              {group !== "all" ? <button onClick={() => changeGroup("all")} className="mt-3 text-xs text-cyan-200">查看全部订单</button> : <p className="mt-1 text-xs text-white/38">{view === "accepted" ? "接单后可在这里跟进交付。" : "发布需求后，可在这里查看进度。"}</p>}
            </div>
          ) : <div className="space-y-2">
            {personalOrders.map((order) => <article
              key={order.id}
              role="button"
              tabIndex={0}
              aria-expanded={selectedOrderId === order.id}
              aria-controls={`dispatch-order-details-${order.id}`}
              onClick={(event) => { if ((event.target as HTMLElement).closest("a,button,input,textarea,select,label")) return; setSelectedOrderId(order.id); }}
              onKeyDown={(event) => { if ((event.key === "Enter" || event.key === " ") && !(event.target as HTMLElement).closest("a,button,input,textarea,select,label")) { event.preventDefault(); setSelectedOrderId(order.id); } }}
              className="zaomeng-glass-panel relative cursor-pointer overflow-hidden rounded-2xl p-2.5 outline-none transition hover:border-cyan-200/20 hover:bg-white/[0.055] focus-visible:ring-2 focus-visible:ring-cyan-200/35 sm:p-3"
            >
              <div className={getDispatchCardContentClassName()}>
                <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-xl border border-white/10 bg-black/20 sm:h-24 sm:w-24">
                  <Image src={order.sourceImageUrl} alt={`${order.title}主图`} fill unoptimized sizes="112px" className="object-cover" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0"><div className="flex min-w-0 flex-wrap items-center gap-1.5"><h2 className="max-w-full truncate text-sm font-semibold text-white sm:text-base">{order.title}</h2><span className="shrink-0 rounded-md bg-white/[0.07] px-2 py-1 text-[10px] text-white/55">{order.material === "自定义" ? order.customMaterial : order.material}</span></div><div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">{order.hollow ? <span className="rounded-md bg-white/[0.07] px-2 py-1 text-white/55">镂空</span> : null}<span className="rounded-md bg-white/[0.07] px-2 py-1 text-white/62">要求 {order.deliveryHours} 小时内交付</span></div></div>
                    <div className="flex shrink-0 flex-col items-end gap-1.5"><DispatchStatusBadge status={order.status} revisionAwaitingReview={order.revisionAwaitingReview} afterSale={!!(order.hasAfterSale || unreadByOrder[order.id])} />{order.status === "pending_assignment" ? <span className="text-[10px] leading-4 text-amber-100/65">{formatDispatchWaitTime(order.createdAt, clockNow)}</span> : null}</div>
                  </div>
                  <p className={`mt-2 truncate text-[11px] text-white/50 ${view === "accepted" && (order.hasAfterSale || order.status === "in_progress") ? "pr-20" : ""}`}>{isAdmin && <span className="mr-2" title={order.buyerName || order.userId}>下单用户 · {order.buyerName || order.userId}</span>}{order.confirmedAt ? `收货于 ${formatDate(order.confirmedAt)}` : order.deliveredAt ? `交付于 ${formatDate(order.deliveredAt)}` : `发布于 ${formatDate(order.createdAt)}`}</p>
                  {view !== "accepted" && order.designerName ? <p className="mt-0.5 text-[11px] text-white/68">接单设计师：<span className="font-medium text-cyan-100">{order.designerName}</span></p> : null}
                </div>
              </div>
              {view === "accepted" && (order.hasAfterSale || unreadByOrder[order.id] > 0) && order.status !== "in_progress" && chatAction(order, true)}
              {view === "accepted" && order.status === "in_progress" && (order.designerUserId ? order.designerUserId === user.id : order.designerName === user.username) ? <button type="button" title="提交交付" aria-label={`提交交付 ${order.orderNumber}`} onClick={(event) => { event.stopPropagation(); setDeliveryOrderId(order.id); }} className={`zaomeng-primary-button ${getDispatchCardDeliveryActionClassName()}`}>交付</button> : null}
              {view === "mine" && order.userId === user.id && (order.status === "delivered" || order.status === "completed") ? <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.07] pt-3">
                {order.comparisonImageUrl ? <button type="button" onClick={(event) => { event.stopPropagation(); setSelectedOrderId(order.id); }} className="group flex min-w-0 items-center gap-2 text-left" aria-label="查看交付效果图和原图对比">
                  <span className="relative h-12 w-16 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-black/25"><Image src={order.comparisonImageUrl} alt={`${order.title}交付效果图缩略图`} fill unoptimized sizes="64px" className="object-cover transition group-hover:scale-105" /></span>
                  <span className="text-xs text-white/55">{order.revisionAwaitingReview ? "查看修改稿" : "查看交付效果"}</span>
                </button> : <span className="text-xs text-white/42">PSD 源文件已交付</span>}
                <div className="ml-auto flex shrink-0 items-center gap-2">
                  {(order.hasAfterSale || order.status === "delivered") && chatAction(order)}
                  {order.status === "delivered" && <button type="button" disabled={Boolean(confirmingId)} onClick={() => void confirmDelivery(order.id)} className="zaomeng-primary-button rounded-full px-3.5 py-2 text-xs font-semibold">确认收货</button>}
                </div>
              </div> : null}
            </article>)}
          </div>}
          {!loadingOrders && !ordersError && (page > 1 || hasMore) && <nav aria-label="订单分页" className="mt-4 flex items-center justify-center gap-5 text-xs text-white/65">
            <button disabled={page <= 1} className="disabled:opacity-30" onClick={() => changeGroup(group, page - 1)}>上一页</button>
            <span>第 {page} 页</span><button disabled={!hasMore} className="disabled:opacity-30" onClick={() => changeGroup(group, page + 1)}>下一页</button>
          </nav>}
        </section> : <section aria-label="接单大厅" className={getDispatchOrderListClassName()}>
          {loadingOrders ? <div className="py-16 text-center text-sm text-white/38">正在加载接单大厅…</div> : ordersError ? <div className="zaomeng-glass-panel rounded-2xl px-5 py-12 text-center"><p className="text-sm text-white/65">{ordersError}</p><button type="button" onClick={refreshOrders} className="zaomeng-ghost-button mt-4 rounded-full px-3.5 py-2 text-xs">重新加载</button></div> : orders.length === 0 ? (
            <div className="zaomeng-glass-panel rounded-2xl px-5 py-14 text-center">
              <p className="text-sm font-medium text-white/78">暂时没有可接的派单</p>
              <p className="mt-1 text-xs text-white/38">用户发布需求后，会出现在这里，由设计师自由接单。</p>
            </div>
          ) : <div className="space-y-2">
            {orders.map((order) => <article
              key={order.id}
              role="button"
              tabIndex={0}
              aria-expanded={selectedOrderId === order.id}
              aria-controls={`dispatch-order-details-${order.id}`}
              onClick={(event) => { if ((event.target as HTMLElement).closest("a,button,input,textarea,select,label")) return; setSelectedOrderId(order.id); }}
              onKeyDown={(event) => { if ((event.key === "Enter" || event.key === " ") && !(event.target as HTMLElement).closest("a,button,input,textarea,select,label")) { event.preventDefault(); setSelectedOrderId(order.id); } }}
              className="zaomeng-glass-panel cursor-pointer overflow-hidden rounded-2xl p-2.5 outline-none transition hover:border-cyan-200/20 hover:bg-white/[0.055] focus-visible:ring-2 focus-visible:ring-cyan-200/35 sm:p-3"
            >
              <div className={getDispatchCardContentClassName()}>
                <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-xl border border-white/10 bg-black/20 sm:h-24 sm:w-24">
                  <Image src={order.sourceImageUrl} alt={`${order.title}主图`} fill unoptimized sizes="112px" className="object-cover" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0"><div className="flex min-w-0 flex-wrap items-center gap-1.5"><h2 className="max-w-full truncate text-sm font-semibold text-white sm:text-base">{order.title}</h2><span className="shrink-0 rounded-md bg-white/[0.07] px-2 py-1 text-[10px] text-white/55">{order.material === "自定义" ? order.customMaterial : order.material}</span></div><div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">{order.hollow ? <span className="rounded-md bg-white/[0.07] px-2 py-1 text-white/55">镂空</span> : null}<span className="rounded-md bg-white/[0.07] px-2 py-1 text-white/62">要求 {order.deliveryHours} 小时内交付</span></div></div>
                    <div className="flex shrink-0 flex-col items-end gap-1.5"><DispatchStatusBadge status={order.status} />{order.status === "pending_assignment" ? <span className="text-[10px] leading-4 text-amber-100/65">{formatDispatchWaitTime(order.createdAt, clockNow)}</span> : null}</div>
                  </div>
                  <div className="mt-1.5 flex flex-col items-start gap-0.5 text-[11px]"><OrderNumber orderNumber={order.orderNumber} onCopy={(value) => void copyOrderNumber(value)} /><span className="pl-1 text-white/36">{isAdmin && <span className="mr-2">下单用户 · {order.buyerName || order.userId}</span>}发布于 {formatDate(order.createdAt)}</span></div>
                  {order.userId === user.id ? <p className="mt-2 text-xs text-white/48">你发布的需求</p> : order.designerName ? <p className="mt-2 text-xs text-white/68">接单设计师：<span className="font-medium text-cyan-100">{order.designerName}</span></p> : null}
                </div>
              </div>
              {order.status === "pending_assignment" && order.userId !== user.id ? <button type="button" disabled={claimingOrderId === order.id} onClick={(event) => { event.stopPropagation(); void claimHallOrder(order); }} className={`zaomeng-primary-button disabled:cursor-not-allowed disabled:opacity-50 ${getDispatchCardHallClaimActionClassName()}`}>{claimingOrderId === order.id ? "接单中…" : "我要接单"}</button> : null}
            </article>)}
          </div>}
        </section>}

        {selectedOrder && !revisionFor ? <div className="fixed inset-0 z-[160] flex items-center justify-center bg-black/75 px-3 py-4 backdrop-blur-sm sm:px-5" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelectedOrderId(null); }}>
          <section id={`dispatch-order-details-${selectedOrder.id}`} role="dialog" aria-modal="true" aria-labelledby="dispatch-order-detail-title" className="zaomeng-glass-panel max-h-[min(92vh,820px)] w-full max-w-4xl overflow-y-auto rounded-2xl p-4 sm:p-6">
            <header className="mb-4 flex items-start justify-between gap-4 border-b border-white/[0.08] pb-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2"><DispatchStatusBadge status={selectedOrder.status} revisionAwaitingReview={selectedOrder.revisionAwaitingReview} afterSale={!!(selectedOrder.hasAfterSale || unreadByOrder[selectedOrder.id])} /></div>
                <h2 id="dispatch-order-detail-title" className="mt-2 truncate text-lg font-semibold text-white sm:text-xl">{selectedOrder.title}</h2>
                <div className="mt-1 text-xs text-white/55">{selectedOrder.confirmedAt ? `收货于 ${formatDate(selectedOrder.confirmedAt)}` : selectedOrder.deliveredAt ? `交付于 ${formatDate(selectedOrder.deliveredAt)}` : `发布于 ${formatDate(selectedOrder.createdAt)}`}</div>
              </div>
              <button type="button" aria-label="关闭订单详情" onClick={() => setSelectedOrderId(null)} className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-white/10 bg-white/[0.05] text-lg text-white/55 transition hover:bg-white/[0.1] hover:text-white">×</button>
            </header>

            {compareImages && earlierVersions.some(v => v.comparisonImageUrl) && <label className="mb-2 inline-flex items-center gap-2 text-xs text-white/65">
              左侧对照
              <select value={previousImage ? previousVersionIndex : -1} onChange={event => setComparisonSelection({ orderId: selectedOrder.id, version: Number(event.target.value) })} className="max-w-full rounded-lg border border-white/15 bg-[#191c27] px-2 py-1.5 text-white">
                <option value={-1}>需求原图</option>
                {earlierVersions.map((v, i) => v.comparisonImageUrl && <option key={i} value={i}>{i === 0 ? "首版交付" : `第 ${i} 次修改`}{v.deliveredAt ? ` · ${formatDate(v.deliveredAt)}` : ""}</option>)}
              </select>
            </label>}
            <div className={compareImages ? "grid grid-cols-2 gap-2 sm:gap-3" : "grid gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(290px,0.9fr)]"}>
              <div className="group relative w-full aspect-square max-h-[36vh] overflow-hidden sm:aspect-[4/3] rounded-xl border border-white/[0.09] bg-black/25">
                <Image src={previousImage || selectedOrder.sourceImageUrl} alt={`${selectedOrder.title}${previousImage ? previousTitle : "主图"}`} fill unoptimized sizes="(max-width: 1024px) 100vw, 58vw" className="object-contain" />
                <span className="absolute bottom-2 left-2 rounded-md bg-black/60 px-2 py-1 text-[11px] text-white/75">{previousImage ? previousTitle : "需求原图"}</span>
                {previousImage ? <a href={previousImage} target="_blank" rel="noreferrer" className="absolute inset-0" aria-label={`打开${previousTitle}`}/> : <div className="absolute right-1.5 top-1.5 flex items-center gap-0.5 rounded-full border border-white/15 bg-black/65 p-1 opacity-90 shadow-lg backdrop-blur-md transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100">
                  <button type="button" title="查看主图" aria-label="查看主图" onClick={() => setSourceImagePreviewOpen(true)} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-1.5 py-1.5 text-xs font-medium text-white/90 transition hover:bg-white/15 sm:px-3.5"><Icon name="image" /><span className="hidden sm:inline">查看</span></button>
                  <span aria-hidden="true" className="h-5 w-px bg-white/20" />
                  <button type="button" title="下载主图" aria-label={sourceImageDownloading ? "正在准备下载主图" : "下载主图"} disabled={sourceImageDownloading} onClick={() => void downloadSourceImage(selectedOrder)} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-1.5 py-1.5 text-xs font-medium text-white/90 transition hover:bg-white/15 disabled:opacity-50 sm:px-3.5"><Icon name="download" /><span className="hidden sm:inline">{sourceImageDownloading ? "准备中…" : "下载"}</span></button>
                </div>}
              </div>

              {compareImages && selectedOrder.comparisonImageUrl ? <a href={selectedOrder.comparisonImageUrl} target="_blank" rel="noreferrer" className="group relative block w-full aspect-square max-h-[36vh] overflow-hidden sm:aspect-[4/3] rounded-xl border border-white/[0.09] bg-black/25" aria-label="打开交付效果图">
                <Image src={selectedOrder.comparisonImageUrl} alt={`${selectedOrder.title}交付效果图`} fill unoptimized sizes="(max-width: 640px) 50vw, 800px" className="object-contain" />
                <span className="absolute bottom-2 left-2 rounded-md bg-black/60 px-2 py-1 text-[11px] text-white/75">{inheritedImage ? "沿用上一版效果图" : selectedOrder.revisionCount ? `第 ${selectedOrder.revisionCount} 次修改` : "交付效果"}</span>
              </a> : null}

              <details open={reviewDelivery ? undefined : true} className={compareImages ? "col-span-2 min-w-0" : "min-w-0"}>
                <summary className="cursor-pointer py-2 text-xs font-medium text-white/65">需求与订单信息</summary>
                <div className="space-y-2">
                  <OrderNumber orderNumber={selectedOrder.orderNumber} onCopy={(value) => void copyOrderNumber(value)} />
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 rounded-xl border border-white/[0.08] bg-white/[0.025] p-3">
                  {isAdmin && <div><p className="text-[10px] text-white/38">下单用户</p><p className="mt-1 break-all text-sm text-white/82">{selectedOrder.buyerName || selectedOrder.userId}</p></div>}
                  <div><p className="text-[10px] text-white/38">手机壳材质</p><p className="mt-1 truncate text-sm font-medium text-white/82">{selectedOrder.material === "自定义" ? selectedOrder.customMaterial : selectedOrder.material}</p></div>
                  <div><p className="text-[10px] text-white/38">期望交付</p><p className="mt-1 text-sm font-medium text-white/82">{selectedOrder.deliveryHours} 小时内</p></div>
                  {selectedOrder.status === "pending_assignment" ? <div><p className="text-[10px] text-white/38">已等待</p><p className="mt-1 text-sm font-medium text-amber-100">{formatDispatchWaitTime(selectedOrder.createdAt, clockNow)}</p></div> : null}
                  <div><p className="text-[10px] text-white/38">接单设计师</p><div className="mt-1 inline-flex max-w-full items-center gap-2 rounded-lg border border-white/[0.09] bg-black/20 px-2.5 py-1.5">{selectedOrder.designerName && <span className="shrink-0 rounded-md border border-purple-300/20 bg-purple-400/[0.12] px-1.5 py-0.5 text-[10px] font-medium text-purple-100/85">账号</span>}<p className="truncate text-sm font-medium text-white/82">{getDispatchDesignerName(selectedOrder.designerName)}</p></div></div>
                  {selectedOrder.hollow ? <div><p className="text-[10px] text-white/38">工艺</p><p className="mt-1 text-sm font-medium text-white/82">需要镂空</p></div> : null}
                </div>

                {selectedOrder.hollow ? <div className="rounded-xl border border-white/[0.08] px-3 py-2.5"><p className="text-[10px] font-medium text-white/38">镂空位置</p><p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-white/72">{selectedOrder.hollowDetails || "已勾选镂空"}</p>{selectedOrder.hollowAttachments?.length ? <div className="mt-2 flex flex-wrap gap-2">{selectedOrder.hollowAttachments.map((file) => <a key={file.url} href={file.url} target="_blank" rel="noreferrer" className="rounded-lg border border-white/10 px-2 py-1 text-[11px] text-white/58 transition hover:bg-white/[0.06]">查看附件 · {file.name}</a>)}</div> : null}</div> : null}

                {(selectedOrder.note || selectedOrder.noteAttachments?.length) ? <div className="rounded-xl border border-white/[0.08] px-3 py-2.5"><p className="text-[10px] font-medium text-white/38">需求备注</p><p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-white/72">{selectedOrder.note}</p>{selectedOrder.noteAttachments?.length ? <div className="mt-2 flex flex-wrap gap-2">{selectedOrder.noteAttachments.map((file) => <a key={file.url} href={file.url} target="_blank" rel="noreferrer" className="rounded-lg border border-white/10 px-2 py-1 text-[11px] text-white/58 transition hover:bg-white/[0.06]">查看附件 · {file.name}</a>)}</div> : null}</div> : null}
                </div>
              </details>
            </div>

            {selectedOrder.status === "in_progress" && selectedOrderIsClaimedByMe ? <section className="mt-4 border-t border-white/[0.08] pt-4"><div className="flex items-center justify-between gap-3"><div><h3 className="text-sm font-semibold text-white/82">交付文件</h3></div></div>{deliveryControls(selectedOrder)}</section> : null}

            {reviewDelivery && (selectedOrderIsMine || selectedOrderIsClaimedByMe) && (
              <footer className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4">
                <p className="text-xs text-white/60">
                  {selectedOrder.hasSourceFile ? (selectedOrder.status === "delivered" && selectedOrderIsMine ? "确认收货后可下载 PSD 源文件" : "已交付 PSD 源文件") :
                    (selectedOrderIsClaimedByMe && selectedOrder.status === "delivered" ? "等待买家确认收货" : "已交付效果图")}
                </p>
                <div className="ml-auto flex gap-2">
                  {selectedOrder.hasAfterSale && selectedOrder.status === "delivered" && selectedOrderIsClaimedByMe &&
                    <button type="button" onClick={() => { setSelectedOrderId(null); setDeliveryOrderId(selectedOrder.id); }} className="zaomeng-primary-button rounded-full px-4 py-2 text-xs font-semibold">提交修改稿</button>}
                  {(selectedOrder.hasAfterSale || (selectedOrderIsMine && selectedOrder.status === "delivered")) && chatAction(selectedOrder)}
                  {selectedOrderIsMine && selectedOrder.status === "delivered" &&
                    <button type="button" disabled={Boolean(confirmingId)} onClick={() => void confirmDelivery(selectedOrder.id)} className="zaomeng-primary-button rounded-full px-4 py-2 text-xs font-semibold">确认收货</button>}
                </div>
                {selectedOrderIsMine && selectedOrder.status === "completed" && selectedOrder.hasSourceFile &&
                  <a href={`/api/dispatch/orders/${selectedOrder.id}/source`} className="zaomeng-primary-button inline-flex items-center gap-2 rounded-full px-4 py-2 text-xs font-semibold"><Icon name="download" />下载 PSD 源文件</a>}
              </footer>
            )}

            {view === "hall" && selectedOrder.status === "pending_assignment" && !selectedOrderIsMine ? <div className="mt-4 flex items-center justify-between gap-3 border-t border-white/[0.08] pt-4"><div><p className="text-sm font-medium text-white/82">自由接单</p><p className="mt-1 text-xs text-white/42">接单后即可开始制作，用户会看到你的画师用户名。</p></div><button type="button" disabled={claimingOrderId === selectedOrder.id} onClick={() => void claimHallOrder(selectedOrder)} className="zaomeng-primary-button shrink-0 rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-50">{claimingOrderId === selectedOrder.id ? "接单中…" : "我要接单"}</button></div> : null}
          </section>
        </div> : null}

        {revisionOrder && <DispatchAfterSaleDialog key={revisionOrder.id} order={revisionOrder}
          onMessagesRendered={markRendered} close={closeTicket} upload={uploadImage}
          onSent={() => {
            setOrders(items => items.map(item => item.id === revisionOrder.id ? { ...item, hasAfterSale: true, revisionAwaitingReview: revisionOrder.userId === user?.id ? false : item.revisionAwaitingReview } : item));
            window.dispatchEvent(new Event("dispatchOrdersChanged"));
          }} />}

        {deliveryOrder ? <div className="fixed inset-0 z-[175] flex items-center justify-center bg-black/75 px-3 py-4 backdrop-blur-sm sm:px-5" onMouseDown={(event) => { if (event.target === event.currentTarget && busyOrderId !== deliveryOrder.id) setDeliveryOrderId(null); }}>
          <section role="dialog" aria-modal="true" aria-labelledby="dispatch-delivery-title" className="zaomeng-glass-panel w-full max-w-lg rounded-2xl p-4 sm:p-5">
            <div className="flex items-start justify-between gap-4"><div className="min-w-0"><h2 id="dispatch-delivery-title" className="mt-1 truncate text-base font-semibold text-white">{deliveryOrder.status === "delivered" ? "提交修改稿" : "提交交付"} · {deliveryOrder.title}</h2></div><button type="button" aria-label="关闭交付窗口" disabled={busyOrderId === deliveryOrder.id} onClick={() => setDeliveryOrderId(null)} className="grid h-8 w-8 shrink-0 place-items-center rounded-full border border-white/10 bg-white/[0.05] text-lg text-white/55 hover:bg-white/[0.1] disabled:opacity-40">×</button></div>
            {deliveryControls(deliveryOrder, true)}
          </section>
        </div> : null}

        {sourceImagePreviewOpen && selectedOrder ? <div role="dialog" aria-modal="true" aria-label="需求主图预览" className="fixed inset-0 z-[180] flex items-center justify-center bg-black/90 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) setSourceImagePreviewOpen(false); }}>
          <button type="button" aria-label="关闭主图预览" onClick={() => setSourceImagePreviewOpen(false)} className="absolute right-4 top-4 z-10 grid h-10 w-10 place-items-center rounded-full border border-white/15 bg-black/45 text-xl text-white/75 hover:bg-white/10">×</button>
          <div className="relative h-[88vh] w-[94vw] max-w-6xl"><Image src={selectedOrder.sourceImageUrl} alt={`${selectedOrder.title}主图大图`} fill unoptimized sizes="94vw" className="object-contain" /></div>
        </div> : null}

        {publishOpen ? <div className="fixed inset-0 z-[170] flex items-center justify-center bg-black/72 px-3 py-4 backdrop-blur-sm sm:px-5" onMouseDown={(event) => { if (event.target === event.currentTarget && !submitting && !uploading) setPublishOpen(false); }}>
          <section role="dialog" aria-modal="true" aria-labelledby="dispatch-publish-title" aria-label="发布手机壳彩绘需求" className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-[22px] border border-white/15 bg-[#0d141e] text-white shadow-2xl">
            <div className="flex shrink-0 items-center justify-between gap-4 border-b border-white/[.08] px-5 py-3 sm:px-6">
              <div><h2 id="dispatch-publish-title" className="text-lg font-semibold tracking-tight text-white">发布彩绘需求</h2></div>
              <button type="button" aria-label="关闭发布需求窗口" onClick={() => setPublishOpen(false)} disabled={submitting || uploading} className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-white/10 bg-white/[0.05] text-lg text-white/55 transition hover:bg-white/[0.1] hover:text-white disabled:opacity-40">×</button>
            </div>

            <div className="min-h-0 overflow-y-auto px-5 py-4 sm:px-6">
              <div className="space-y-4">
                <label className="block">
                  <span className="mb-1.5 block text-xs font-medium text-white/60">彩绘图案名称</span>
                  <input value={form.title} onChange={(event) => setForm((value) => ({ ...value, title: event.target.value }))} maxLength={100} placeholder="例如：海浪蓝鲸" className="zaomeng-input w-full rounded-xl px-3 py-2.5 text-sm" />
                </label>

                <div>
                  <div className="mb-1.5 flex items-center justify-between"><span className="text-xs font-medium text-white/60">彩绘主图 <span className="text-rose-200">必填</span></span><span className="text-[11px] text-white/32">JPG / PNG / WebP，15MB 内</span></div>
                  {form.sourceImageUrl ? <div className="flex items-center gap-3 rounded-xl border border-white/10 bg-black/15 p-2">
                    <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-lg"><Image src={form.sourceImageUrl} alt="彩绘主图预览" fill unoptimized sizes="64px" className="object-cover" /></div>
                    <span className="min-w-0 flex-1 truncate text-xs text-white/70">{form.sourceImageName || "已上传主图"}</span>
                    <button type="button" onClick={() => setForm((value) => ({ ...value, sourceImageUrl: "", sourceImageName: "" }))} className="zaomeng-ghost-button rounded-full px-3 py-1.5 text-xs">移除</button>
                  </div> : <button type="button" onClick={() => mainImageRef.current?.click()} disabled={uploading} className="flex min-h-20 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-white/16 bg-white/[0.025] text-white/42 transition hover:border-cyan-200/30 hover:bg-white/[0.04] hover:text-white/70 disabled:opacity-50"><Icon name="image" /><span className="text-sm">{uploading ? "正在上传…" : "上传彩绘主图"}</span></button>}
                  <input ref={mainImageRef} type="file" accept="image/*" className="hidden" onChange={uploadMainImage} />
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  <MaterialPicker value={form.material} customMaterial={form.customMaterial}
                    onCustomChange={(customMaterial) => setForm((current) => ({ ...current, customMaterial }))}
                    onSelect={(material) => setForm((current) =>
                    current.material === material ? current : { ...current, material, customMaterial: "" }
                  )} />
                  <fieldset><legend className="mb-1.5 text-xs font-medium text-white/60">期望交付</legend><div className="grid grid-cols-3 gap-1.5">
                    {[24, 9, 3].map((hours) => <button key={hours} type="button" aria-pressed={form.deliveryHours === hours} aria-label={`${hours}小时内交付`} onClick={() => setForm((value) => ({ ...value, deliveryHours: hours }))} className={`flex min-h-10 items-center justify-center gap-1.5 rounded-lg border px-2 py-2.5 text-xs transition ${form.deliveryHours === hours ? "border-violet-300/50 bg-violet-400/15 text-violet-100" : "border-white/10 bg-white/[0.035] text-white/50 hover:bg-white/[0.07]"}`}><Icon name="clock" />{hours} 小时</button>)}
                  </div></fieldset>
                </div>

                <div className="border-t border-white/[0.08] pt-3">
                  <label className="flex w-fit cursor-pointer items-center gap-2 text-sm text-white/75"><input type="checkbox" checked={form.hollow} onChange={(event) => setForm((value) => ({ ...value, hollow: event.target.checked }))} className="h-4 w-4 accent-violet-400" /><span>镂空</span></label>
                  {form.hollow ? <div className="mt-3">
                    <div className="relative">
                      <textarea value={form.hollowDetails} onChange={(event) => setForm((value) => ({ ...value, hollowDetails: event.target.value }))} rows={2} maxLength={800} placeholder="填写需要镂空的位置，例如摄像头孔、按键位…" className="zaomeng-input w-full resize-y rounded-xl px-3 pb-11 pt-3 text-sm" />
                      <div className="absolute bottom-2.5 right-2.5 flex items-center gap-2">
                        <span className="text-[10px] text-white/28">{form.hollowDetails.length}/800</span>
                        <button type="button" title="上传镂空位置参考图" aria-label="上传镂空位置参考图" disabled={uploading} onClick={() => hollowFileRef.current?.click()} className="grid h-8 w-8 place-items-center rounded-lg border border-white/10 bg-white/[0.06] text-white/56 transition hover:bg-white/[0.12] hover:text-white disabled:opacity-50"><Icon name="upload" /></button>
                      </div>
                      <input ref={hollowFileRef} type="file" accept="image/*" multiple className="hidden" onChange={(event) => void uploadImageGroup(event, "hollow")} />
                    </div>
                    {hollowAttachments.length ? <div className="mt-2 flex flex-wrap gap-2">{hollowAttachments.map((file, index) => <span key={file.url} className="inline-flex max-w-full items-center gap-2 rounded-lg border border-white/10 bg-black/15 px-2 py-1 text-[11px] text-white/55"><span className="max-w-40 truncate">{file.name}</span><button type="button" aria-label={`移除${file.name}`} onClick={() => setHollowAttachments((items) => items.filter((_, itemIndex) => itemIndex !== index))} className="text-white/40 hover:text-white">×</button></span>)}</div> : null}
                  </div> : null}
                </div>

                <label className="block"><span className="mb-1.5 block text-xs font-medium text-white/60">备注 <span className="font-normal text-white/30">（选填）</span></span>
                  <div className="relative"><textarea value={form.note} onChange={(event) => setForm((value) => ({ ...value, note: event.target.value }))} rows={2} maxLength={2000} placeholder="补充绘制细节、颜色或其他要求…" className="zaomeng-input w-full resize-y rounded-xl px-3 pb-11 pt-3 text-sm" />
                    <div className="absolute bottom-2.5 right-2.5 flex items-center gap-2"><span className="text-[10px] text-white/28">{form.note.length}/2000</span><button type="button" title="上传备注附件" aria-label="上传备注附件" disabled={uploading} onClick={() => noteFileRef.current?.click()} className="grid h-8 w-8 place-items-center rounded-lg border border-white/10 bg-white/[0.06] text-white/56 transition hover:bg-white/[0.12] hover:text-white disabled:opacity-50"><Icon name="upload" /></button></div>
                    <input ref={noteFileRef} type="file" accept="image/*" multiple className="hidden" onChange={(event) => void uploadImageGroup(event, "note")} />
                  </div>
                  {noteAttachments.length ? <div className="mt-2 flex flex-wrap gap-2">{noteAttachments.map((file, index) => <span key={file.url} className="inline-flex max-w-full items-center gap-2 rounded-lg border border-white/10 bg-black/15 px-2 py-1 text-[11px] text-white/55"><span className="max-w-40 truncate">{file.name}</span><button type="button" aria-label={`移除${file.name}`} onClick={() => setNoteAttachments((items) => items.filter((_, itemIndex) => itemIndex !== index))} className="text-white/40 hover:text-white">×</button></span>)}</div> : null}
                </label>
              </div>

            </div>

            <div className="flex shrink-0 items-center justify-end gap-3 border-t border-white/[.08] bg-[#101923] px-5 py-3 sm:px-6">
              <button type="button" onClick={() => setPublishOpen(false)} disabled={submitting || uploading} className="zaomeng-ghost-button rounded-full px-4 py-2.5 text-sm disabled:opacity-40">取消</button>
              <button type="button" onClick={() => void submitOrder()} disabled={submitting || uploading} title={`确认发布，实付 ${formatDiamonds(quote.payable)} 钻`} aria-label={`确认发布，实付 ${formatDiamonds(quote.payable)} 钻`} className="zaomeng-primary-button inline-flex min-w-24 items-center justify-center gap-2 rounded-full px-5 py-2.5 text-sm font-semibold tabular-nums disabled:opacity-45">{submitting ? "提交中…" : <><DiamondIcon className="h-4 w-4" />{formatDiamonds(quote.payable)}</>}</button>
            </div>
          </section>
        </div> : null}
        <div className="mt-5 text-center"><Link href="/profile" className="text-xs text-white/32 transition hover:text-white/62">返回个人中心</Link></div>
      </main>
    </>
  );
}

export default function DispatchPage() {
  return <Suspense fallback={<><Navbar /><main className="mx-auto max-w-5xl px-4 py-16 text-sm text-white/45">派单加载中…</main></>}><DispatchPageContent /></Suspense>;
}
