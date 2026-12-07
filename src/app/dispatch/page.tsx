"use client";

import FileAction from "@/components/ui/FileAction";
import CloseButton from "@/components/ui/CloseButton";
import Pagination from "@/components/ui/Pagination";
import Button from "@/components/ui/Button";
import WorkspaceSelect from "@/components/WorkspaceSelect";
import { workerStageLabel, type WorkerStage } from "@/lib/dispatchWorkerStage";
import dynamic from "next/dynamic";
import DispatchReviewerControl from "@/components/DispatchReviewerControl";
import type { ReviewOwnership } from "@/lib/dispatchReviewer";
import DispatchArtistPicker from "@/components/DispatchArtistPicker";
import { deliveryThumbnail } from "@/components/DispatchEffectThumbnail";
import DispatchThumbnail from "@/components/DispatchThumbnail";
import DispatchAutoClaimSwitch from "@/components/DispatchAutoClaimSwitch";
import DispatchMarketSubmission from "@/components/DispatchMarketSubmission";
import DispatchManualRevision from "@/components/DispatchManualRevision";
import { DispatchPsdPreview } from "@/components/DispatchReviewPsdPreview";
import modal from "@/components/FormDialog.module.css";
import dispatchStyle from "./Dispatch.module.css";

import { Suspense, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { quoteDiamonds, dispatchPricing, formatDiamonds } from "@/lib/diamondWallet";
import DispatchImageField, { DispatchThumbnails } from "@/components/DispatchImageField";
import { MAX_DISPATCH_SOURCE_IMAGES, MAX_DISPATCH_SOURCE_BYTES, MAX_DISPATCH_ATTACHMENT_BYTES, DISPATCH_SOURCE_FOLDER, DISPATCH_ATTACHMENT_FOLDER } from "@/lib/dispatchPublishImages";
import DiamondPaymentButton from "@/components/DiamondPaymentButton";
import OrderImageActions from "@/components/OrderImageActions";
import DispatchReleaseOrder from "@/components/DispatchReleaseOrder";
import DispatchCancelOrder from "@/components/DispatchCancelOrder";
import OrderNumber from "@/components/OrderNumber";
import DispatchAfterSaleDialog from "@/components/DispatchAfterSaleDialog";
import Navbar from "@/components/Navbar";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { UnreadBadge } from "@/components/ui/UnreadBadge";
import { useUser } from "@/contexts/UserContext";
import { showToast } from "@/lib/toast";
import { toUserFacingErrorMessage } from "@/lib/userFacingError";
import { dispatchGroupLabels, getDispatchGroup, parseDispatchGroup, type DispatchCounts, type DispatchOrderGroup } from "@/lib/dispatchOrderGroup";
import { useDispatchChatUnread } from "@/lib/useDispatchChatUnread";
import { DISPATCH_HALL_HINT, getDispatchView, type DispatchView } from "@/lib/dispatchView";
import { canAccessDispatchView, dispatchLandingView, canReviewDispatchOrders, dispatchDeliveryAccess, getHallStatus, hallStatuses, type HallStatus } from "@/lib/dispatchPermissions";
import { dispatchTimestamp, estimateServerClockOffset, formatDispatchWaitTime, getDispatchStatusLabel } from "@/lib/dispatchCardState";
import DispatchAccount, { type DispatchProfile } from "@/components/DispatchAccount";
import { getDispatchDesignerName } from "@/lib/dispatchDesignerAccount";
import { getDispatchCardContentClassName, getDispatchCardDeliveryActionClassName, getDispatchCardHallClaimActionClassName, getDispatchOrderListClassName } from "@/lib/dispatchCardDeliveryActionClassName";
type DispatchAttachment = { name: string; url: string; size: number };

import DispatchMaterialTemplate from "@/components/DispatchMaterialTemplate";
import { standardMaterialTemplate, dispatchMaterials, maxTemplateBytes, type MaterialTemplate } from "@/lib/dispatchTemplates";

const ArtworkReviews = dynamic(() => import("@/components/AdminArtworkReviews"), {
  loading: () => <p role="status" className="py-8 text-sm text-white/55">正在加载审稿工作区…</p>,
});

function UsageScopeHint() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [open]);

  return <span ref={root} className="inline-flex"
    onPointerEnter={event => { if (event.pointerType === "mouse") setOpen(true); }}
    onPointerLeave={event => { if (event.pointerType === "mouse") setOpen(false); }}>
    <Button type="button" aria-label="查看成品使用范围" aria-describedby={open ? "dispatch-usage-scope" : undefined}
      onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onClick={() => setOpen(true)}
      className="grid size-7 place-items-center rounded-full text-white/60 hover:text-white focus-visible:text-white">
      <span aria-hidden="true" className="grid size-4 place-items-center rounded-full border border-current text-[10px]">?</span>
    </Button>
    {open && <span id="dispatch-usage-scope" role="tooltip"
      className="absolute bottom-[calc(50%+0.875rem)] left-0 z-10 w-60 max-w-[calc(100vw-5rem)] rounded-lg border border-white/15 bg-[#222735] px-3 py-2 text-xs leading-5 text-white/85 shadow-lg">
      授权后，平台可从交付的素材和稿件（含 PSD，如有）中选稿，在图市展示、出售。
    </span>}
  </span>;
}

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
    <label htmlFor="dispatch-material" className="mb-1.5 block text-xs font-medium text-white/60">手机壳材质 <span className="text-rose-200">必填</span></label>
    <Button ref={trigger} id="dispatch-material" type="button" aria-expanded={open} aria-controls={open ? "dispatch-material-options" : undefined}
      onClick={() => setOpen(!open)}
      className="flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border border-white/15 bg-white/[.035] px-3 py-2 text-sm hover:border-white/30 focus-visible:outline-violet-300 aria-expanded:border-violet-300/45">
      <span className={`min-w-0 truncate ${value ? "text-white/90" : "text-white/55"}`}>{value === "自定义" ? customMaterial.trim() || "自定义" : value || "请选择材质"}</span>
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={`h-4 w-4 text-white/50 transition-transform ${open ? "rotate-180" : ""}`}><path d="m4 6 4 4 4-4" /></svg>
    </Button>
    {open && <div role="group" aria-label="选择手机壳材质" id="dispatch-material-options"
      className="mt-1.5 grid max-h-52 grid-cols-2 gap-1 overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-[#16212c] p-1.5 shadow-lg">
      {dispatchMaterials.map((material) =>
        <Button key={material} type="button" aria-pressed={material === value} onClick={() => {
          onSelect(material);
          trigger.current?.focus();
          setOpen(false);
        }} className="flex min-h-9 items-center justify-between gap-1 rounded-md px-2.5 py-2 text-left text-xs text-white/80 hover:bg-white/[.08] focus-visible:outline-violet-300 aria-pressed:bg-violet-400/15 aria-pressed:text-violet-100">
          {material}{material === value && <span aria-hidden="true">✓</span>}
        </Button>
      )}
    </div>}
    {value === "自定义" && <input aria-label="自定义材质" placeholder="填写材质名称" maxLength={60} value={customMaterial}
      onChange={event => onCustomChange(event.target.value)} className="mt-2 w-full rounded-lg border border-white/15 bg-transparent px-3 py-2 text-sm" />}
  </div>;
}

type DeliveryKind = "comparison" | "psd";
type DeliveryFile = { name: string; status: "uploading" | "ready" | "error"; value?: string; error?: string };
type DeliveryDraft = Partial<Record<DeliveryKind, DeliveryFile>>;

type DispatchOrder = {
  assignmentArtist?: DispatchProfile | null;
  reviewOwnership?:ReviewOwnership;
  canAssign?: boolean; assignmentVersion?: number | null; productionArtistId?: string | null;
  artworkReview?: { id: string; status: "queued" | "processing" | "review" | "failed" | "approved"; connectionWarning?: string | null; stage?: WorkerStage | null; isRevision?: boolean; awaitingReply?:boolean; round?: number | null };
  revisionInProgress?: boolean;
  managedProduction?: boolean;
  manualRevision?: "queued" | "failed" | "review";
  hasAfterSale?: boolean;
  revisionCount?: number;
  revisionAwaitingReview?: boolean;
  hasOpenTickets?: boolean;
  deliveryVersions?: { version:number; hasSourceFile:boolean; comparisonImageUrl: string | null; deliveredAt: string | null }[];
  buyerAccount?: DispatchProfile; buyerName?: string;
  id: string;
  orderNumber: string;
  title: string;
  sourceImageUrl: string;
  sourceThumbnailUrl?: string | null;
  sourcePreviewUrls?: (string | null)[];
  sourceImageUrls?: string[] | null;
  material: string;
  customMaterial: string | null;
  materialTemplate?: MaterialTemplate | null;
  hollow: boolean;
  hollowDetails: string | null;
  hollowAttachments: DispatchAttachment[] | null;
  note: string | null;
  noteAttachments: DispatchAttachment[] | null;
  allowMarketListing?: boolean | null;
  deliveryHours: number;
  status: string;
  designerName: string | null;
  designerAccount?: DispatchProfile;
  designerUserId?: string | null;
  comparisonImageUrl: string | null;
  deliveredAt?: string | null;
  confirmedAt?: string | null;
  hasSourceFile: boolean;
  createdAt: string;
  userId?: string;
};

const MAX_ATTACHMENTS = 3;
function formatDate(value: string) {
  const date = new Date(dispatchTimestamp(value));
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

function Icon({ name }: { name: "upload" | "image" | "plus" | "clock" }) {
  const paths = {
    upload: <><path d="M12 16V4m0 0L7 9m5-5 5 5" /><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></>,
    image: <><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="m21 15-5-5L5 21" /></>,
    plus: <path d="M12 5v14m-7-7h14" />,
    clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3 2" /></>,
  };
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">{paths[name]}</svg>;
}

const deliveryTiers = [
  { hours: 24, name: "标准", color: "border-sky-300/30 bg-sky-400/12 text-sky-100", selected: "border-sky-300 bg-sky-400/30 ring-1 ring-sky-300" },
  { hours: 9, name: "加急", color: "border-amber-300/40 bg-amber-400/16 text-amber-100", selected: "border-amber-300 bg-amber-400/30 ring-1 ring-amber-300" },
  { hours: 3, name: "特急", color: "border-rose-300/40 bg-rose-400/18 text-rose-100", selected: "border-rose-300 bg-rose-400/30 ring-1 ring-rose-300" },
];

function DesignerBadge({order}: {order:DispatchOrder}) {
  const profile = order.assignmentArtist ?? order.designerAccount;
  if (order.canAssign) return <DispatchArtistPicker order={order}/>;
  if (!profile && !order.designerName) return order.status === "cancelled" ? "未接单" : "等待画师接单";
  return <DispatchAccount profile={profile ?? {name:getDispatchDesignerName(order.designerName)}}/>;
}

function BuyerBadge({order}: {order:DispatchOrder}) {
  return <DispatchAccount profile={order.buyerAccount ?? {name:order.buyerName || order.userId || "买家"}}/>;
}

function DeliveryTimeBadge({ hours }: { hours: number }) {
  const tier = deliveryTiers.find(tier => tier.hours === hours) ?? deliveryTiers[0];
  return <span className={`inline-flex items-center whitespace-nowrap rounded-md border px-2 py-1 text-[11px] font-semibold ${tier.color}`} title={`${hours} 小时内交付`}>{tier.name} · {hours} 小时</span>;
}

function HallReviewButton({job, open, records = false}: {records?: boolean; job: NonNullable<DispatchOrder["artworkReview"]>; open: (id: string) => void}) {
  const labels = { approved: "查看审稿记录", review: "待审核", failed: job.awaitingReply ? "等待审核员回复" : job.isRevision ? "返修异常" : "处理制作异常", queued: job.isRevision ? "等待返修" : "等待制作", processing: job.isRevision ? "正在返修" : "查看制作进度" };
  return <Button variant="secondary" type="button" aria-haspopup="dialog" onClick={() => open(job.id)}>
    {records ? "审核记录" : <>
    {job.round != null && job.round > 0 && job.status !== "approved" && job.status !== "review" ? `第 ${job.round} 次修改 · ` : ""}{job.connectionWarning || (job.stage && workerStageLabel[job.stage]) || labels[job.status]}</>}
  </Button>;
}

function OrderImage({ url, preview, label, onView, onDownload, effect }: {
  url: string; preview?: string | null; label: string; effect?: boolean; onView: (url: string, label: string) => void; onDownload?: () => Promise<void>;
}) {
  return <figure aria-label={label} className="min-w-0">
    <div className="group relative grid aspect-square max-h-[36vh] w-full place-items-center overflow-hidden rounded-xl border border-white/10 bg-black/25 sm:aspect-[4/3]">
      <DispatchThumbnail original={url} preview={preview ?? deliveryThumbnail(url)} alt={label} className="absolute inset-0 size-full object-contain"/>
      <OrderImageActions effect={effect} label={label} onView={() => onView(url, label)} onDownload={onDownload} />
    </div>
    <figcaption className="mt-1 px-1 text-[11px] text-white/65">{label}</figcaption>
  </figure>;
}

function ImagePreview({ image, close }: { image: { url: string; title: string }; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} aria-label={image.title + "预览"} onCancel={event => { event.preventDefault(); close(); }}
    className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none bg-black/90 p-4 text-white backdrop:bg-black/50"
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <CloseButton type="button" aria-label="关闭图片预览" onClick={close} className="absolute right-4 top-4 z-10" />
    <Image src={image.url} alt={image.title} width={1600} height={1600} unoptimized className="pointer-events-none h-full w-full object-contain" />
  </dialog>;
}

function DispatchDialog({ id, titleId, className, children, close }: {
  id?: string; titleId: string; className: string; children: ReactNode; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    const trigger = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return <dialog id={id} ref={dialog} aria-labelledby={titleId} onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) close();
    }}
    className={className + " fixed inset-0 m-auto text-white backdrop:bg-black/75 backdrop:backdrop-blur-sm"}>
    {children}
  </dialog>;
}

function cycleDialogFocus(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.key !== "Tab" || event.defaultPrevented || !(event.target instanceof HTMLElement)) return;
  const dialog = event.target.closest("dialog[open]");
  if (!dialog) return;
  const controls = Array.from(dialog.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, summary, [tabindex]"))
    .filter(element => element.tabIndex >= 0 && !element.matches(":disabled") && element.checkVisibility() &&
      element.closest("dialog") === dialog);
  const first = controls[0], last = controls.at(-1);
  if (first && last && ((event.shiftKey && event.target === first) || (!event.shiftKey && event.target === last))) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

function ArtworkReviewDialog({ jobId, close, upload }: { jobId: string; close: () => void; upload: (file: File, folder: string) => Promise<DispatchAttachment> }) {
  return <DispatchDialog titleId="artwork-review-title" close={close}
    className={modal.panel + " " + modal.reviewPanel + " w-[min(940px,calc(100%-1.5rem))] max-w-none p-0 [--line:#323745] [--surface:#181d28]"}>
      <header className={`${modal.header} border-b border-white/10`}>
        <h2 id="artwork-review-title">彩绘审稿</h2>
        <CloseButton type="button" aria-label="关闭审稿" onClick={close} className="ml-auto" />
      </header>
      <div className={`${modal.body} px-4 py-4 sm:px-6`}><ArtworkReviews jobId={jobId} upload={upload} /></div>
  </DispatchDialog>;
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
  const [mobileAlertHost,setMobileAlertHost] = useState<HTMLDivElement | null>(null);
  const publishOpen = user && canAccessDispatchView(user, "mine") && (searchParams.get("compose") === "1" || !!searchParams.get("image"));
  const [orders, setOrders] = useState<DispatchOrder[]>([]);
  const view = searchParams.has("view") ? getDispatchView(searchParams.get("view")) : dispatchLandingView(user ?? {});
  const isAdmin = Number(user?.isAdmin) === 1;
  const isReviewer = Number(user?.isReviewer) === 1;
  const reviewStaff = canReviewDispatchOrders({isAdmin, isReviewer});
  const reviewJob = reviewStaff && searchParams.get("panel") === "reviews" ? searchParams.get("job") : null;
  const hallStatus = getHallStatus(reviewStaff, searchParams.get("status"));
  const group = parseDispatchGroup(searchParams.get("group"));
  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const [hasMore, setHasMore] = useState(false);
  const [detailOnlyId, setDetailOnlyId] = useState<string>();
  const countsScope = [user?.id, view, reviewStaff].join("/");
  const [countsResult, setCountsResult] = useState<{ scope: string; counts: DispatchCounts }>();
  const counts = countsResult?.scope === countsScope ? countsResult.counts : undefined;
  const { unreadByOrder, markRendered } = useDispatchChatUnread(user?.id);
  const unreadOrderIds = Object.keys(unreadByOrder).filter(id => unreadByOrder[id] > 0).sort().join(",");
  const [loadingOrders, setLoadingOrders] = useState(true);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [materialTemplate, setMaterialTemplate] = useState<MaterialTemplate | null>(null);
  const [hollowAttachments, setHollowAttachments] = useState<DispatchAttachment[]>([]);
  const [noteAttachments, setNoteAttachments] = useState<DispatchAttachment[]>([]);
  const linkedOrder = searchParams.get("order");
  const linkedChat = searchParams.get("chat") === "1";
  const revisionFor = linkedChat ? linkedOrder : null;
  const [receiptOrder, setReceiptOrder] = useState<DispatchOrder | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const showDeliveryHistory = searchParams.get("files") === "1";
  const selectedOrderId = !linkedChat || searchParams.get("detail") === "1" ? linkedOrder : null;
  const deliveryOrderId = searchParams.get("delivery");
  const [comparisonSelection, setComparisonSelection] = useState<{orderId: string; version: number} | null>(null);
  const [imagePreview, setImagePreview] = useState<{ url: string; title: string } | null>(null);
  const [sourceSelection, setSourceSelection] = useState<{ orderId: string; url: string } | null>(null);
  const openImagePreview = (url: string, title: string) => setImagePreview({ url, title });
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

    material: "",
    customMaterial: "",
    hollow: false,
    hollowDetails: "",
    note: "",
    deliveryHours: 24,
    allowMarketListing: true,
  });
  const { list: listPrice, vip: vipPrice } = dispatchPricing(form.deliveryHours, form.allowMarketListing);
  const quote = quoteDiamonds(listPrice, user?.ordinaryCents || 0, user?.vipCents || 0, true, vipPrice);
  const paymentLabel = `确认发布，实付 ${formatDiamonds(quote.payable)} 钻`;

  const requestId = useRef("");
  const [mainImages, setMainImages] = useState<DispatchAttachment[]>([]);
  const uploadInFlight = useRef(false);
  const selectedOrder = orders.find((order) => order.id === selectedOrderId) || null;
  const deliveryOrder = orders.find(order => view === "accepted" && order.id === deliveryOrderId && order.status === "in_progress" &&
    !order.managedProduction && (order.designerUserId ? order.designerUserId === user?.id : order.designerName === user?.username)) || null;
  const revisionOrder = orders.find(order => order.id === revisionFor && (reviewStaff || order.userId === user?.id) &&
    (order.status === "delivered" || order.status === "completed"));
  const reviewDelivery = selectedOrder?.status === "delivered" || selectedOrder?.status === "completed";
  const fileAccess = selectedOrder && user && dispatchDeliveryAccess(selectedOrder, user);
  const compareImages = Boolean(fileAccess && selectedOrder?.comparisonImageUrl);
  const earlierVersions = selectedOrder?.deliveryVersions?.slice(0, -1) ?? [];
  const previousVersionIndex = selectedOrder && comparisonSelection?.orderId === selectedOrder.id ? comparisonSelection.version : -1;
  const previousImage = earlierVersions[previousVersionIndex]?.comparisonImageUrl;
  const sourceImages = selectedOrder ? [...new Set([selectedOrder.sourceImageUrl, ...(selectedOrder.sourceImageUrls ?? [])])] : [];
  const sourceIndex = sourceSelection?.orderId === selectedOrder?.id && sourceSelection ? Math.max(0, sourceImages.indexOf(sourceSelection.url)) : 0;
  const sourceLabel = sourceImages.length > 1 ? `需求原图 ${sourceIndex + 1}` : "需求原图";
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

  const deliveryFilesButton = (order: DispatchOrder) => {
    if (!user || !(order.hasSourceFile || order.comparisonImageUrl) || !dispatchDeliveryAccess(order, user)) return null;
    return <Button variant="secondary" type="button" onClick={() => openOverlay("order", { order: order.id, files: "1" })}
      className="shrink-0 rounded-full px-3 py-1.5 text-xs font-semibold">查看交付文件</Button>;
  };

  const downloadOrderImage = async (rawUrl: string, fileStem: string) => {
    const resolved = URL.parse(rawUrl, window.location.href);
    if (!resolved || !["http:", "https:"].includes(resolved.protocol)) {
      showToast("当前图片链接暂不支持下载", "error");
      return;
    }
    if (resolved.origin === window.location.origin && /^\/api\/dispatch\/orders\/[^/]+\/(?:approved-effect|delivery-image)$/.test(resolved.pathname)) {
      resolved.searchParams.set("download", "1");
      const link = document.createElement("a");
      link.href = resolved.href;
      link.click();
      return;
    }
    const extension = resolved.pathname.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() || "jpg";
    const fileName = fileStem + "." + extension;
    try {
      const signedResponse = await fetch(`/api/image/download-url?url=${encodeURIComponent(resolved.href)}&filename=${encodeURIComponent(fileName)}`, { credentials: "include" });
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

      const response = await fetch(`/api/image/download?url=${encodeURIComponent(resolved.href)}&filename=${encodeURIComponent(fileName)}`, { credentials: "include" });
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
    }
  };

  const loadedScope = useRef("");
  const [listRevision, setListRevision] = useState(0);
  const refreshOrders = () => setListRevision(revision => revision + 1);
  const isDesigner = Number(user?.isDesigner) === 1;

  useEffect(() => {
    if (isLoading) return;
    if (!user?.id) {
      router.replace("/login?next=" + encodeURIComponent(window.location.pathname + window.location.search));
      return;
    }
    if (!canAccessDispatchView({ isAdmin, isDesigner, isReviewer }, view)) {
      const nextView = dispatchLandingView({isDesigner, isAdmin, isReviewer});
      window.history.replaceState(null, "", `/dispatch?view=${nextView}`);
      return;
    }
    const controller = new AbortController();
    const listScope = [countsScope, group, hallStatus, page].join("/");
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
        const activeOrder = linkedOrder || deliveryOrderId;
        const orderQuery = activeOrder ? "&order=" + encodeURIComponent(activeOrder) : "";
        const filterQuery = view === "hall" ? `&status=${hallStatus}&page=${page}` : `&group=${group}&page=${page}`;
        const response = await fetch(`/api/dispatch/orders?view=${view}${filterQuery}${orderQuery}`, { credentials: "include", signal: controller.signal });
        const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string; data?: DispatchOrder[]; counts: DispatchCounts; detailOnlyId?: string; hasMore?: boolean; serverTime?: string };
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          loadedScope.current = "";
          setOrders([]); setCountsResult(undefined); setDetailOnlyId(undefined);
          await refreshUser();
        }
        if (!response.ok || !result.success) throw new Error(result.message || "加载派单失败");
        const responseReceivedAt = Date.now();
        serverClockOffsetRef.current = estimateServerClockOffset(result.serverTime || "", requestStartedAt, responseReceivedAt);
        loadedScope.current = listScope;
        setLoadingOrders(false);
        setClockNow(responseReceivedAt + serverClockOffsetRef.current);
        setOrdersError(null);
        setHasMore(result.hasMore === true);
        setDetailOnlyId(result.detailOnlyId);
        setCountsResult({ scope: countsScope, counts: result.counts });
        setOrders(Array.isArray(result.data) ? result.data : []);
      } catch (error) {
        if (controller.signal.aborted || (quiet && loadedScope.current === listScope)) return;
        setOrdersError(toUserFacingErrorMessage(error instanceof Error ? error.message : "", "派单列表加载失败，请稍后重试"));
        showToast(toUserFacingErrorMessage(error instanceof Error ? error.message : "", "派单列表加载失败，请稍后重试"), "error");
      } finally {
        fetching = false;
        if (!controller.signal.aborted && !quiet) setLoadingOrders(false);
      }
    }
    void fetchOrders(loadedScope.current === listScope);
    const refreshVisibleOrders = () => {
      if (document.visibilityState === "visible") void fetchOrders(true);
    };
    const timer = window.setInterval(refreshVisibleOrders, 30000);
    window.addEventListener("dispatchOrdersChanged", refreshVisibleOrders);
    window.addEventListener("dispatchDeliveriesChanged", refreshVisibleOrders);
    document.addEventListener("visibilitychange", refreshVisibleOrders);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("dispatchOrdersChanged", refreshVisibleOrders);
      window.removeEventListener("dispatchDeliveriesChanged", refreshVisibleOrders);
      document.removeEventListener("visibilitychange", refreshVisibleOrders);
    };
  }, [isLoading, router, user?.id, isAdmin, isDesigner, isReviewer, view, linkedOrder, deliveryOrderId, listRevision, group, hallStatus, page, unreadOrderIds, countsScope, refreshUser]);

  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now() + serverClockOffsetRef.current), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const overlayVisible = !!(selectedOrder || revisionOrder || deliveryOrder || publishOpen || reviewJob);
  useEffect(() => {
    if (!overlayVisible) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [overlayVisible]);

  const initialImage = searchParams.get("image");
  const initialImageName = searchParams.get("name");
  useEffect(() => {
    if (initialImage) setMainImages([{ url: initialImage, name: initialImageName || "图库素材", size: 0 }]);
  }, [initialImage, initialImageName]);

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

  const uploadImageGroup = async (files: File[], group: "main" | "hollow" | "note") => {
    if (!files.length || uploadInFlight.current || submitting) return;
    const main = group === "main";
    const limit = main ? MAX_DISPATCH_SOURCE_IMAGES : MAX_ATTACHMENTS;
    const items = main ? mainImages : group === "hollow" ? hollowAttachments : noteAttachments;
    if (items.length + files.length > limit) return showToast(`最多上传 ${limit} 张${main ? "主图" : "附图"}`, "info");
    const maxSize = main ? MAX_DISPATCH_SOURCE_BYTES : MAX_DISPATCH_ATTACHMENT_BYTES;
    if (files.some(file => !file.type.startsWith("image/") || !file.size || file.size > maxSize)) {
      return showToast(`请选择 ${maxSize / 1024 / 1024} MB 内的图片`, "error");
    }
    uploadInFlight.current = true;
    setUploading(true);
    try {
      const results = await Promise.allSettled(files.map(file => uploadImage(file, main ? DISPATCH_SOURCE_FOLDER : DISPATCH_ATTACHMENT_FOLDER)));
      const uploaded = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
      const setItems = main ? setMainImages : group === "hollow" ? setHollowAttachments : setNoteAttachments;
      setItems(current => [...current, ...uploaded]);
      const failed = results.length - uploaded.length;
      if (failed) showToast(`已上传 ${uploaded.length} 张，${failed} 张失败，请重新选择失败的图片`, "error");
    } finally {
      uploadInFlight.current = false;
      setUploading(false);
    }
  };

  const submitOrder = async () => {
    if (form.title.trim().length < 2) return showToast("请填写至少两个字的彩绘图案名称", "error");
    if (!mainImages.length) return showToast("请先上传彩绘主图", "error");
    if (!form.material) return showToast("请选择手机壳材质", "error");
    if (form.material === "自定义" && !form.customMaterial.trim()) return showToast("请填写自定义材质", "error");
    if (form.hollow && !form.hollowDetails.trim()) return showToast("请填写需要镂空的位置", "error");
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
          sourceImageUrls: mainImages.map(file => file.url),
          material: form.material, materialTemplate,
          customMaterial: form.customMaterial,
          hollow: form.hollow,
          hollowDetails: form.hollow ? form.hollowDetails : "",
          hollowAttachments: form.hollow ? hollowAttachments : [],
          note: form.note,
          noteAttachments,
          deliveryHours: form.deliveryHours,
          allowMarketListing: form.allowMarketListing,
        }),
      });
      const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string };
      if (!response.ok || !result.success) { await refreshUser(); throw new Error(result.message || "提交失败"); }
      requestId.current = "";
      await refreshUser();
      setMaterialTemplate(null);
      setMainImages([]);
      setForm({ title: "", material: "", customMaterial: "", hollow: false, hollowDetails: "", note: "", deliveryHours: 24, allowMarketListing: true });
      setHollowAttachments([]);
      setNoteAttachments([]);
      refreshOrders();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
      closePublish();
      showToast("需求已提交", "success");
    } catch (error) {
      showToast(toUserFacingErrorMessage(error instanceof Error ? error.message : "", "派单提交失败，请稍后重试"), "error");
    } finally {
      setSubmitting(false);
    }
  };

  const confirmDelivery = async (order: DispatchOrder) => {
    const orderId = order.id;
    if (confirmingId) return;
    setConfirmingId(orderId);
    try {
      const response = await fetch(`/api/dispatch/orders/${orderId}/confirm`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deliveryVersion: order.revisionCount ?? 0 }),
      });
      const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string };
      if (response.status === 409) {
        setReceiptOrder(null);
        refreshOrders();
      }
      if (!response.ok || !result.success) throw new Error(result.message || "确认失败");
      setReceiptOrder(null);
      window.dispatchEvent(new Event("marketPendingChanged"));
      setOrders(current => current.map(order => order.id === orderId ? { ...order, status: "completed" } : order));
      refreshOrders();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
      const url = new URL(window.location.href);
      url.searchParams.set("order", orderId);
      if (view === "mine") url.searchParams.set("group", "completed");
      url.searchParams.delete("page");
      if (window.location.pathname === "/dispatch" && new URLSearchParams(window.location.search).get("order") === orderId) {
        window.history.replaceState({ dispatchOverlay: window.history.state?.dispatchOverlay }, "", url);
      } else {
        window.history.pushState({ dispatchOverlay: "order" }, "", url);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "确认失败，请稍后重试", "error");
    } finally {
      setConfirmingId(null);
    }
  };

  function openOverlay(kind: string, values: Record<string, string>) {
    const url = new URL(window.location.href);
    for (const [name, value] of Object.entries(values)) url.searchParams.set(name, value);
    if (url.href !== window.location.href) window.history.pushState({ dispatchOverlay: kind }, "", url);
  }

  function closeOverlay(kind: string, keys: string[]) {
    // An in-app entry can go back to the exact source, including its page and filter.
    // A shared or bookmarked URL has no matching list entry in this tab.
    if (window.history.state?.dispatchOverlay === kind) {
      window.history.back();
      return;
    }
    const url = new URL(window.location.href);
    for (const key of keys) url.searchParams.delete(key);
    window.history.replaceState(null, "", url);
  }

  const openOrder = (id: string) => openOverlay("order", { order: id });
  const closeOrderDetail = () => closeOverlay("order", ["order", "files"]);
  const closeTicket = () => closeOverlay("ticket", selectedOrderId ? ["chat", "message", "detail"] : ["order", "chat", "message"]);
  const closePublish = () => closeOverlay("publish", ["compose", "image", "name"]);
  const closeDelivery = () => closeOverlay("delivery", ["delivery"]);

  const ticketTrigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (revisionFor || !ticketTrigger.current) return;
    const trigger = ticketTrigger.current;
    ticketTrigger.current = null;
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  }, [revisionFor]);

  function chatAction(order: DispatchOrder, inCard = false, label?: string) {
    if (order.userId !== user?.id && !reviewStaff) return null;
    const unread = unreadByOrder[order.id] || 0;
    return <Button variant="secondary" type="button" onClick={event => {
      ticketTrigger.current = event.currentTarget;
      openOverlay("ticket", selectedOrderId === order.id ? { order: order.id, chat: "1", detail: "1" } : { order: order.id, chat: "1" });
    }}
      className={inCard ? getDispatchCardDeliveryActionClassName() : undefined}>
      {unread ? <span className="inline-flex items-center gap-1.5">售后新消息<UnreadBadge count={unread} /></span> : label ?? (order.hasAfterSale ? "售后工单" : reviewStaff && order.userId !== user?.id ? "订单工单" : "申请售后工单")}
    </Button>;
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
      showToast("已成功接单", "success");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "接单失败，请稍后重试", "error");
    } finally {
      setClaimingOrderId(null);
    }
  };

  async function uploadTemplate(file: File) {
    if (uploading || submitting) return;
    if (!/\.psd$/i.test(file.name) || file.size > maxTemplateBytes) return showToast("请选择 120 MB 内的 PSD 文件", "error");
    setUploading(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const response = await fetch("/api/dispatch/templates", { method: "POST", body });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.key) throw new Error(result.message || "模板上传失败，请重试");
      setMaterialTemplate({ key: result.key, name: result.name });
    } catch (error) {
      showToast(error instanceof Error ? error.message : "模板上传失败，请重试", "error");
    } finally { setUploading(false); }
  }

  async function uploadDeliveryFile(order: DispatchOrder, kind: DeliveryKind, event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || busyOrderId) return;
    const isImage = kind === "comparison";
    const label = isImage ? "效果图" : "PSD";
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
      if (new URLSearchParams(window.location.search).get("delivery") === order.id) closeDelivery();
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
          const title = image ? "交付效果图" : "PSD 源文件";
          return <div key={kind} className="min-w-0">
            <label className="relative flex min-h-24 cursor-pointer items-center gap-3 rounded-xl border border-dashed border-white/18 bg-white/[.035] px-3 text-white/75 transition hover:border-violet-300/50 focus-within:ring-2 focus-within:ring-violet-300">
              <input type="file" accept={image ? "image/*" : ".psd,application/octet-stream"} aria-label={"上传" + title} disabled={busy}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-wait" onChange={event => void uploadDeliveryFile(order, kind, event)} />
              {image && asset?.value ? <Image src={asset.value} alt="已上传效果图预览" width={56} height={56} unoptimized className="h-14 w-14 shrink-0 rounded-lg bg-black/20 object-contain" /> :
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
        {showCancel && <Button variant="secondary" type="button" disabled={busy} onClick={() => closeDelivery()} className="rounded-full px-4 py-2 text-xs">取消</Button>}
        <Button variant="primary" type="button" disabled={busy || !ready} onClick={() => void submitHallDelivery(order)} className="rounded-full px-4 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-40">{sendingDelivery && busyOrderId === order.id ? "提交中…" : order.status === "delivered" ? "提交修改稿" : "提交交付"}</Button>
      </div>
    </>;
  }

  const changeGroup = (nextGroup: DispatchOrderGroup | HallStatus, nextPage = 1) => {
    const params = new URLSearchParams(window.location.search);
    params.set("view", view);
    const key = view === "hall" ? "status" : "group";
    if (nextGroup === "all") params.delete(key); else params.set(key, nextGroup);
    if (nextPage === 1) params.delete("page"); else params.set("page", String(nextPage));
    params.delete("chat");
    params.delete("message");
    params.delete("order");
    window.history.replaceState(null, "", `/dispatch?${params}`);
  };
  const listedOrders = orders.filter(order => order.id !== detailOnlyId);
  const personalOrders = listedOrders.filter(order => group === "all" || getDispatchGroup(order.status, order.hasOpenTickets ?? !!order.hasAfterSale, order.revisionAwaitingReview) === group)
    .sort((left, right) => Number(!!unreadByOrder[right.id]) - Number(!!unreadByOrder[left.id]));
  const setReviewJob = (jobId: string | null) => {
    if (jobId) openOverlay("review", { panel: "reviews", job: jobId });
    else closeOverlay("review", ["panel", "job"]);
  };
  function hallAction(order: DispatchOrder) {
    const job = order.artworkReview;
    if (job && (job.status === "review" || job.status === "failed")) return <HallReviewButton job={job} open={setReviewJob}/>;
    if (unreadByOrder[order.id] || order.hasOpenTickets || (order.hasOpenTickets == null && order.hasAfterSale && !order.revisionAwaitingReview))
      return chatAction(order, false, "处理工单");
    if (job && job.status !== "approved") return <HallReviewButton job={job} open={setReviewJob}/>;
    return deliveryFilesButton(order);
  }
  const changeView = (nextView: DispatchView) => {
    const params = new URLSearchParams(window.location.search);
    params.set("view", nextView);
    if (nextView === view && !reviewJob) return;
    params.delete("panel");
    params.delete("job");
    params.delete("group");
    params.delete("status");
    params.delete("page");
    params.delete("order");
    params.delete("chat");
    params.delete("message");
    setLoadingOrders(true);
    window.history.replaceState(null, "", `/dispatch?${params.toString()}`);
  };

  if (isLoading || !user?.id) {
    return <><Navbar /><main className="mx-auto max-w-5xl px-4 py-16 text-sm text-white/45">派单加载中…</main></>;
  }

  return (
    <>
      <Navbar mobileAlertHost={mobileAlertHost} />
      <main onKeyDown={cycleDialogFocus} className="mx-auto max-w-5xl px-4 pb-16 pt-6 sm:px-6 sm:pt-9">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="mt-1 text-2xl font-semibold text-white">{view === "hall" ? "接单大厅" : view === "accepted" ? "我接的单" : "手机壳彩绘派单"}</h1>
          </div>
          {view === "mine" && canAccessDispatchView(user, "mine") ? <Button variant="primary" type="button" onClick={() => openOverlay("publish", { compose: "1" })} className="inline-flex items-center gap-2 rounded-full px-4 py-2.5 text-sm font-semibold">
            <Icon name="plus" /> 发布需求
          </Button> : null}
        </div>

        <div ref={setMobileAlertHost} />
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex rounded-full border border-white/[0.08] bg-white/[0.035] p-1" role="tablist" aria-label="派单视图">
            {([
              ...(canAccessDispatchView({ isAdmin, isDesigner, isReviewer }, "hall") ? [["hall", "接单大厅"]] : []),
              ...(canAccessDispatchView({ isAdmin, isDesigner, isReviewer }, "mine") ? [["mine", "我的派单"]] : []),
              ...(canAccessDispatchView({ isAdmin, isDesigner, isReviewer }, "accepted") ? [["accepted", "我接的单"]] : []),
            ] as [DispatchView, string][]).map(([value, label]) => (
              <Button key={value} type="button" role="tab" aria-selected={view === value} onClick={() => changeView(value)} className={`rounded-full px-3 py-2 text-xs font-medium transition sm:px-3.5 ${view === value ? "bg-white/[0.12] text-white" : "text-white/45 hover:text-white/75"}`}>
                {label}
              </Button>
            ))}
          </div>
          {view === "hall" && (isAdmin ? <DispatchAutoClaimSwitch/> : <span className="text-[11px] text-white/45">{isReviewer ? "审核员 · 全部用户的订单" : DISPATCH_HALL_HINT}</span>)}
        </div>

        {view !== "hall" ? <section aria-label={view === "mine" ? "我的派单" : "我接的单"} className={getDispatchOrderListClassName()}>
          <div role="group" aria-label="订单状态" className="mb-4 flex flex-wrap gap-x-1 gap-y-2 border-b border-white/10 pb-3">
            {(Object.entries(dispatchGroupLabels) as [DispatchOrderGroup, string][]).filter(([key]) => key !== "cancelled" || view === "mine").map(([key,label]) =>
              <Button key={key} type="button" aria-pressed={group === key} onClick={() => changeGroup(key)}
                className={`rounded-lg px-3 py-1.5 text-xs transition focus-visible:outline-2 focus-visible:outline-violet-300 ${group === key ? "bg-violet-300/12 font-medium text-violet-100" : "text-white/55 hover:bg-white/5 hover:text-white"}`}>{label}{counts && <span className="ml-1.5 tabular-nums opacity-75">{counts[key]}</span>}</Button>)}
          </div>
          {loadingOrders ? <div className="py-16 text-center text-sm text-white/38">正在加载{view === "accepted" ? "接单记录" : "派单"}…</div> : ordersError ? <div className="zaomeng-glass-panel rounded-2xl px-5 py-12 text-center"><p className="text-sm text-white/65">{ordersError}</p><Button variant="secondary" type="button" onClick={refreshOrders} className="mt-4 rounded-full px-3.5 py-2 text-xs">重新加载</Button></div> : personalOrders.length === 0 ? (
            <div className="zaomeng-glass-panel rounded-2xl px-5 py-14 text-center">
              <p className="text-sm font-medium text-white/78">{group !== "all" ? `暂无${dispatchGroupLabels[group]}订单` : view === "accepted" ? "还没有接单记录" : "还没有派单需求"}</p>
              {group !== "all" ? <Button onClick={() => changeGroup("all")} className="mt-3 text-xs text-cyan-200">查看全部订单</Button> : <p className="mt-1 text-xs text-white/38">{view === "accepted" ? "接单后可在这里跟进交付。" : "发布需求后，可在这里查看进度。"}</p>}
            </div>
          ) : <div className="space-y-2">
            {personalOrders.map((order) => <article
              key={order.id}
              role="button"
              tabIndex={0}
              aria-expanded={selectedOrderId === order.id}
              aria-controls={`dispatch-order-details-${order.id}`}
              onClick={(event) => { if ((event.target as HTMLElement).closest("a,button,input,textarea,select,label")) return; openOrder(order.id); }}
              onKeyDown={(event) => { if ((event.key === "Enter" || event.key === " ") && !(event.target as HTMLElement).closest("a,button,input,textarea,select,label")) { event.preventDefault(); openOrder(order.id); } }}
              className="zaomeng-glass-panel relative cursor-pointer overflow-hidden rounded-2xl p-2.5 outline-none transition hover:border-cyan-200/20 hover:bg-white/[0.055] focus-visible:ring-2 focus-visible:ring-cyan-200/35 sm:p-3"
            >
              <div className={getDispatchCardContentClassName()}>
                <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-xl border border-white/10 bg-black/20 sm:h-24 sm:w-24">
                  <DispatchThumbnail preview={order.sourceThumbnailUrl} original={order.sourceImageUrl} alt={`${order.title}主图`} loading="lazy" className="absolute inset-0 h-full w-full object-cover" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0"><div className="flex min-w-0 flex-wrap items-center gap-1.5"><h2 className="max-w-full truncate text-sm font-semibold text-white sm:text-base">{order.title}</h2><span className="shrink-0 rounded-md bg-white/[0.07] px-2 py-1 text-[10px] text-white/55">{order.material === "自定义" ? order.customMaterial : order.material}</span></div><div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">{order.hollow ? <span className="rounded-md bg-white/[0.07] px-2 py-1 text-white/55">镂空</span> : null}<DeliveryTimeBadge hours={order.deliveryHours} /></div></div>
                    <div className="flex shrink-0 flex-col items-end gap-1.5"><DispatchStatusBadge status={order.status} revisionAwaitingReview={order.revisionAwaitingReview} afterSale={order.hasOpenTickets ?? !!(order.hasAfterSale || unreadByOrder[order.id])} />{order.status === "pending_assignment" ? <span className="text-[10px] leading-4 text-amber-100/65">{formatDispatchWaitTime(order.createdAt, clockNow)}</span> : null}</div>
                  </div>
                  <p className={`mt-2 truncate text-[11px] text-white/50 ${view === "accepted" && (order.manualRevision || order.status === "in_progress") ? "pr-20" : ""}`}>{reviewStaff && <span className="mr-2" title={order.buyerName || order.userId}>下单用户 <BuyerBadge order={order}/></span>}{order.confirmedAt ? `收货于 ${formatDate(order.confirmedAt)}` : order.deliveredAt ? `交付于 ${formatDate(order.deliveredAt)}` : `发布于 ${formatDate(order.createdAt)}`}</p>
                  {view !== "accepted" && order.designerName ? <p className="mt-0.5 text-[11px] text-white/68">接单设计师：<DesignerBadge order={order}/></p> : order.userId === user.id ? <p className="mt-2 text-xs text-white/48">你发布的需求</p> : null}
                </div>
              </div>
              {view === "accepted" && order.manualRevision && <Button variant="secondary" type="button" onClick={() => openOrder(order.id)} className={`${getDispatchCardDeliveryActionClassName()}`}>{order.manualRevision === "review" ? "稿件待审" : "查看制作任务"}</Button>}
              {view === "accepted" && !order.manualRevision && (order.status === "completed" || order.status === "delivered") && chatAction(order, true)}
              {view === "accepted" && !order.managedProduction && order.status === "in_progress" && (order.designerUserId ? order.designerUserId === user.id : order.designerName === user.username) ? <Button variant="primary" type="button" title="提交交付" aria-label={`提交交付 ${order.orderNumber}`} onClick={(event) => { event.stopPropagation(); openOverlay("delivery", { delivery: order.id }); }} className={`${getDispatchCardDeliveryActionClassName()}`}>交付</Button> : null}
              {view === "accepted" && (order.hasSourceFile || order.comparisonImageUrl) &&
                <div className="mt-2">{deliveryFilesButton(order)}</div>}
              {view === "mine" && order.userId === user.id && (order.status === "delivered" || order.status === "completed") ? <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.07] pt-3">
                {order.comparisonImageUrl ? <Button type="button" onClick={(event) => { event.stopPropagation(); openOrder(order.id); }} className="group flex min-w-0 items-center gap-2 text-left" aria-label="查看交付效果图和原图对比">
                  <span className="relative h-12 w-16 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-black/25"><Image src={deliveryThumbnail(order.comparisonImageUrl)} alt={`${order.title}交付效果图缩略图`} fill unoptimized sizes="64px" className="object-cover transition group-hover:scale-105" /></span>
                  <span className="text-xs text-white/55">{order.revisionAwaitingReview ? "查看修改稿" : "查看交付效果"}</span>
                </Button> : <span className="text-xs text-white/42">PSD 源文件已交付</span>}
                <div className="ml-auto flex shrink-0 items-center gap-2">
                  {chatAction(order)}
                  {order.status === "completed" && <Button variant="primary" type="button" className="rounded-full px-3.5 py-2 text-xs font-semibold" onClick={() => openOrder(order.id)}>下载文件</Button>}
                  {order.status === "delivered" && <Button variant="primary" type="button" disabled={Boolean(confirmingId) || order.revisionInProgress || order.hasOpenTickets} onClick={() => setReceiptOrder(order)} className="rounded-full px-3.5 py-2 text-xs font-semibold disabled:opacity-55">{order.revisionInProgress ? "修稿处理中" : order.hasOpenTickets ? "工单处理中" : "确认收货"}</Button>}
                </div>
              </div> : null}
            </article>)}
          </div>}
        </section> : <section aria-label="接单大厅" className={getDispatchOrderListClassName()}>
          <div role="group" aria-label="大厅订单状态" className="mb-4 flex flex-wrap gap-1 border-b border-white/10 pb-3">
            {hallStatuses.filter(status => reviewStaff || status === "pending_assignment").map(status => <Button key={status} type="button" aria-pressed={hallStatus === status} onClick={() => changeGroup(status)}
              className={`rounded-lg px-3 py-1.5 text-xs transition focus-visible:outline-2 focus-visible:outline-violet-300 ${hallStatus === status ? "bg-violet-300/12 font-medium text-violet-100" : "text-white/55 hover:bg-white/5 hover:text-white"}`}>{status === "all" ? "全部" : getDispatchStatusLabel(status)}{counts && <span className="ml-1.5 tabular-nums opacity-75">{counts[status]}</span>}</Button>)}
          </div>
          {loadingOrders ? <div className="py-16 text-center text-sm text-white/38">正在加载接单大厅…</div> : ordersError ? <div className="zaomeng-glass-panel rounded-2xl px-5 py-12 text-center"><p className="text-sm text-white/65">{ordersError}</p><Button variant="secondary" type="button" onClick={refreshOrders} className="mt-4 rounded-full px-3.5 py-2 text-xs">重新加载</Button></div> : listedOrders.length === 0 ? (
            <div className="zaomeng-glass-panel rounded-2xl px-5 py-14 text-center">
              <p className="text-sm font-medium text-white/78">{reviewStaff ? "当前没有符合条件的订单" : "暂时没有可接的派单"}</p>
              {reviewStaff && hallStatus !== "all" ? <Button onClick={() => changeGroup("all")} className="mt-3 text-xs text-cyan-200">查看全部订单</Button> : null}
            </div>
          ) : <div className="space-y-3">
            {listedOrders.map((order) => <article
              key={order.id}
              role="button"
              tabIndex={0}
              aria-expanded={selectedOrderId === order.id}
              aria-controls={`dispatch-order-details-${order.id}`}
              onClick={(event) => { if ((event.target as HTMLElement).closest("a,button,input,textarea,select,label")) return; openOrder(order.id); }}
              onKeyDown={(event) => { if ((event.key === "Enter" || event.key === " ") && !(event.target as HTMLElement).closest("a,button,input,textarea,select,label")) { event.preventDefault(); openOrder(order.id); } }}
              className="zaomeng-glass-panel cursor-pointer overflow-hidden rounded-2xl p-3.5 outline-none transition hover:border-cyan-200/20 hover:bg-white/[0.055] focus-visible:ring-2 focus-visible:ring-cyan-200/35 sm:p-5"
            >
              <div className={dispatchStyle.hallCard}>
                <div className="relative h-[72px] w-[72px] shrink-0 overflow-hidden rounded-xl border border-white/10 bg-black/20 sm:h-24 sm:w-24">
                  <DispatchThumbnail preview={order.sourceThumbnailUrl} original={order.sourceImageUrl} alt={`${order.title}主图`} loading="lazy" className="absolute inset-0 h-full w-full object-cover" />
                </div>
                <div className="min-w-0 flex-1">
                  <h2 className="break-words text-sm font-semibold leading-snug text-white sm:text-base">{order.title}</h2>
                  <p className="mt-1 flex flex-wrap items-baseline gap-x-2 text-xs text-white/65"><span>{order.material === "自定义" ? order.customMaterial : order.material}{order.hollow && " · 镂空"}</span><DeliveryTimeBadge hours={order.deliveryHours}/></p>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <time className="text-[11px] text-white/50">{formatDate(order.createdAt)}</time>
                    <OrderNumber orderNumber={order.orderNumber} onCopy={value => void copyOrderNumber(value)} />
                  </div>
                  <div className={dispatchStyle.people}>{reviewStaff && <span>买家 <BuyerBadge order={order}/></span>}
                  {(order.designerName || order.canAssign) && <span>画师 <DesignerBadge order={order}/></span>}
                  {order.reviewOwnership && <span>审核员 <DispatchReviewerControl orderId={order.id} title={order.title} state={order.reviewOwnership}/></span>}
                  </div>
                </div>
                <div className={dispatchStyle.hallActions}><DispatchStatusBadge status={order.status} afterSale={order.hasOpenTickets ?? order.hasAfterSale} revisionAwaitingReview={order.revisionAwaitingReview} />
                  {reviewStaff && order.status !== "pending_assignment" && hallAction(order)}
                  {order.status === "pending_assignment" ? <span className="text-[10px] leading-4 text-amber-100/65">{formatDispatchWaitTime(order.createdAt, clockNow)}</span> : null}
                  {(isAdmin || isDesigner) && order.status === "pending_assignment" && order.userId !== user.id ? <Button variant="primary" type="button" disabled={claimingOrderId === order.id} onClick={(event) => { event.stopPropagation(); void claimHallOrder(order); }} className={`disabled:cursor-not-allowed disabled:opacity-50 ${getDispatchCardHallClaimActionClassName()}`}>{claimingOrderId === order.id ? "接单中…" : "我要接单"}</Button> : null}
                </div>
              </div>
            </article>)}
          </div>}
        </section>}
        {!loadingOrders && !ordersError && (page > 1 || hasMore) && <Pagination label="订单分页" page={page} hasNext={hasMore} onPage={next => changeGroup(view === "hall" ? hallStatus : group, next)}/>}

        {selectedOrder && <DispatchDialog id={`dispatch-order-details-${selectedOrder.id}`} titleId="dispatch-order-detail-title" close={closeOrderDetail}
          className="zaomeng-glass-panel max-h-[min(92dvh,820px)] w-[calc(100%-1.5rem)] max-w-4xl overflow-y-auto overscroll-contain rounded-2xl p-4 sm:p-6">
            <header className="mb-4 flex items-start justify-between gap-4 border-b border-white/[0.08] pb-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2"><DispatchStatusBadge status={selectedOrder.status} revisionAwaitingReview={selectedOrder.revisionAwaitingReview} afterSale={selectedOrder.hasOpenTickets ?? !!(selectedOrder.hasAfterSale || unreadByOrder[selectedOrder.id])} /></div>
                <h2 id="dispatch-order-detail-title" className="mt-2 break-words text-lg font-semibold text-white sm:text-xl">{selectedOrder.title}</h2>
                <div className="mt-1 text-xs text-white/55">{selectedOrder.confirmedAt ? `收货于 ${formatDate(selectedOrder.confirmedAt)}` : selectedOrder.deliveredAt ? `交付于 ${formatDate(selectedOrder.deliveredAt)}` : `发布于 ${formatDate(selectedOrder.createdAt)}`}</div>
              </div>
              <CloseButton type="button" aria-label="关闭订单详情" onClick={closeOrderDetail} />
            </header>

            {compareImages && earlierVersions.some(v => v.comparisonImageUrl) && <label className="mb-2 inline-flex items-center gap-2 text-xs text-white/65">
              左侧对照
              <WorkspaceSelect label="左侧对照" value={String(previousImage ? previousVersionIndex : -1)}
                onChange={value => setComparisonSelection({orderId:selectedOrder.id, version:Number(value)})}
                options={[{value:"-1", label:"需求原图"}, ...earlierVersions.flatMap((v, i) => v.comparisonImageUrl ? [{
                  value:String(i), label:(i === 0 ? "首版交付" : `第 ${i} 次修改`) + (v.deliveredAt ? ` · ${formatDate(v.deliveredAt)}` : ""),
                }] : [])]} />
            </label>}
            <div className={compareImages ? "grid grid-cols-2 gap-2 sm:gap-3" : "grid gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(290px,0.9fr)]"}>
              <div className="min-w-0">
                <OrderImage effect={Boolean(previousImage)} url={previousImage || sourceImages[sourceIndex]} preview={previousImage ? deliveryThumbnail(previousImage) : selectedOrder.sourcePreviewUrls?.[sourceIndex] ?? (sourceIndex === 0 ? selectedOrder.sourceThumbnailUrl : undefined)} label={previousImage ? previousTitle : sourceLabel} onView={openImagePreview}
                  onDownload={previousImage && fileAccess !== "original" ? undefined : () => downloadOrderImage(previousImage || sourceImages[sourceIndex], `dispatch-${selectedOrder.orderNumber}-${previousImage ? "version-" + (previousVersionIndex + 1) : "reference-" + (sourceIndex + 1)}`)} />
                {!previousImage && sourceImages.length > 1 && <div role="group" aria-label="选择需求原图" className="mt-2 flex flex-wrap gap-1.5">
                  {sourceImages.map((url, index) => <Button key={url} type="button" aria-label={`切换到需求原图 ${index + 1}`} aria-pressed={sourceIndex === index}
                    onClick={() => setSourceSelection({ orderId: selectedOrder.id, url })} className={`relative h-10 w-10 overflow-hidden rounded-md border-2 ${sourceIndex === index ? "border-cyan-200" : "border-white/15"}`}>
                    <Image src={url} alt="" fill unoptimized sizes="40px" className="object-cover" />
                  </Button>)}
                </div>}
              </div>
              {compareImages && selectedOrder.comparisonImageUrl && <OrderImage effect url={selectedOrder.comparisonImageUrl}
                label={inheritedImage ? "沿用上一版效果图" : selectedOrder.revisionCount ? `第 ${selectedOrder.revisionCount} 次修改效果图` : "交付效果图"}
                onView={openImagePreview} onDownload={fileAccess !== "original" ? undefined : () => downloadOrderImage(selectedOrder.comparisonImageUrl!, `dispatch-${selectedOrder.orderNumber}-delivery`)} />}

              <details open={reviewDelivery ? undefined : true} className={compareImages ? "col-span-2 min-w-0" : "min-w-0"}>
                <summary className="cursor-pointer py-2 text-xs font-medium text-white/65">需求与订单信息</summary>
                <div className="space-y-2">
                  <OrderNumber orderNumber={selectedOrder.orderNumber} onCopy={(value) => void copyOrderNumber(value)} />
                <dl className="rounded-xl border border-white/[0.08] bg-white/[0.025] px-3.5 divide-y divide-white/[0.06] [&>div]:grid [&>div]:grid-cols-[5rem_minmax(0,1fr)] [&>div]:items-center [&>div]:gap-3 [&>div]:py-2 [&_dt]:text-xs [&_dt]:text-white/50 [&_dd]:text-sm [&_dd]:text-white/85 [&_dd]:break-words">
                  {reviewStaff && <div><dt>下单用户</dt><dd><BuyerBadge order={selectedOrder}/></dd></div>}
                  <div><dt>接单设计师</dt><dd><DesignerBadge order={selectedOrder}/></dd></div>
                  {selectedOrder.reviewOwnership && <div><dt>审核员</dt><dd><DispatchReviewerControl orderId={selectedOrder.id} title={selectedOrder.title} state={selectedOrder.reviewOwnership}/></dd></div>}
                  <div><dt>手机壳材质</dt><dd>{selectedOrder.material === "自定义" ? selectedOrder.customMaterial : selectedOrder.material}</dd></div>
                  <div><dt>期望交付</dt><dd><DeliveryTimeBadge hours={selectedOrder.deliveryHours} /></dd></div>
                  {selectedOrder.status === "pending_assignment" && <div><dt>接单进度</dt><dd><span className="text-amber-100">{formatDispatchWaitTime(selectedOrder.createdAt, clockNow)}</span></dd></div>}
                  {selectedOrder.hollow && <div><dt>工艺</dt><dd>需要镂空</dd></div>}
                </dl>

                <DispatchMaterialTemplate material={selectedOrder.material} value={selectedOrder.materialTemplate} orderId={selectedOrder.id}
                  allowDownload={view !== "hall" || reviewStaff || selectedOrder.userId === user.id || selectedOrder.designerUserId === user.id} onPreview={openImagePreview} />
                {selectedOrder.hollow ? <div className="rounded-xl border border-white/[0.08] px-3 py-2.5"><p className="text-[10px] font-medium text-white/38">镂空位置</p><p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-white/72">{selectedOrder.hollowDetails || "已勾选镂空"}</p>{selectedOrder.hollowAttachments?.length ? <div className="mt-2 flex flex-wrap gap-2"><DispatchThumbnails files={selectedOrder.hollowAttachments} onPreview={openImagePreview} /></div> : null}</div> : null}

                {(selectedOrder.note || selectedOrder.noteAttachments?.length) ? <div className="rounded-xl border border-white/[0.08] px-3 py-2.5"><p className="text-[10px] font-medium text-white/38">需求备注</p><p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-white/72">{selectedOrder.note}</p>{selectedOrder.noteAttachments?.length ? <div className="mt-2 flex flex-wrap gap-2"><DispatchThumbnails files={selectedOrder.noteAttachments} onPreview={openImagePreview} /></div> : null}</div> : null}
                </div>
              </details>
            </div>

            {(isDesigner || isAdmin) && selectedOrder.status === "in_progress" && selectedOrderIsClaimedByMe &&
              <DispatchReleaseOrder key={selectedOrder.id} id={selectedOrder.id} onReleased={() => {
                closeOrderDetail(); window.dispatchEvent(new Event("dispatchOrdersChanged"));
              }} />}
            {selectedOrder.status === "pending_assignment" && selectedOrderIsMine && !selectedOrder.designerName && !selectedOrder.designerUserId &&
              <DispatchCancelOrder key={selectedOrder.id} id={selectedOrder.id} onChanged={cancelled => {
                if (cancelled) {
                  setOrders(current => current.map(order => order.id === selectedOrder.id ? {...order, status:"cancelled"} : order));
                  void refreshUser();
                }
                refreshOrders();
                window.dispatchEvent(new Event("dispatchOrdersChanged"));
              }} />}
            {!selectedOrder.managedProduction && selectedOrder.status === "in_progress" && selectedOrderIsClaimedByMe ? <section className="mt-4 border-t border-white/[0.08] pt-4"><div className="flex items-center justify-between gap-3"><div><h3 className="text-sm font-semibold text-white/82">交付文件</h3></div></div>{deliveryControls(selectedOrder)}</section> : null}

            {view === "accepted" && selectedOrder.manualRevision && selectedOrderIsClaimedByMe &&
              <DispatchManualRevision key={selectedOrder.id} orderId={selectedOrder.id} status={selectedOrder.manualRevision} onSubmitted={refreshOrders} />}
            {view === "accepted" && reviewDelivery && selectedOrder.allowMarketListing !== false && selectedOrderIsClaimedByMe && !selectedOrder.revisionInProgress &&
              <DispatchMarketSubmission key={selectedOrder.id + "-" + selectedOrder.revisionCount} orderId={selectedOrder.id}
                orderTitle={selectedOrder.title} version={selectedOrder.revisionCount ?? 0} confirmed={selectedOrder.status === "completed"} />}
            {fileAccess && selectedOrder.hasSourceFile &&
              <DispatchPsdPreview key={`${selectedOrder.id}-${selectedOrder.revisionCount ?? 0}-${selectedOrder.deliveredAt ?? ""}`}
                endpoint={`/api/dispatch/orders/${encodeURIComponent(selectedOrder.id)}/psd-preview`}>
                {fileAccess === "original" && <FileAction action="psd" href={`/api/dispatch/orders/${selectedOrder.id}/source`} />}
              </DispatchPsdPreview>}
              {fileAccess && <p className="text-xs text-white/60">
                  {selectedOrder.hasSourceFile ? (fileAccess === "preview" ? "确认收货后可下载 PSD 源文件" : "已交付 PSD 源文件") :
                    (selectedOrderIsClaimedByMe && selectedOrder.status === "delivered" ? "等待买家确认收货" : "已交付效果图")}
                </p>}
            <nav aria-label="本单操作与记录" className={dispatchStyle.recordNav}>
              {fileAccess && !!selectedOrder.deliveryVersions?.length && <Button variant="secondary" type="button" aria-expanded={showDeliveryHistory}
                onClick={() => {
                  const url = new URL(window.location.href);
                  if (showDeliveryHistory) url.searchParams.delete("files");
                  else url.searchParams.set("files", "1");
                  window.history.replaceState({ dispatchOverlay: window.history.state?.dispatchOverlay }, "", url);
                }}>交付记录 <span>{selectedOrder.deliveryVersions.length} 版</span></Button>}
              {reviewStaff && view === "hall" && selectedOrder.artworkReview && <HallReviewButton records job={selectedOrder.artworkReview} open={setReviewJob}/>}
              {reviewDelivery && chatAction(selectedOrder, false, selectedOrderIsMine ? "联系客服" : selectedOrder.hasAfterSale ? "买家工单" : undefined)}
                  {fileAccess && selectedOrderIsMine && selectedOrder.status === "delivered" &&
                    <Button variant="primary" type="button" disabled={Boolean(confirmingId) || selectedOrder.revisionInProgress || selectedOrder.hasOpenTickets} onClick={() => setReceiptOrder(selectedOrder)} className="rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-55">{selectedOrder.revisionInProgress ? "修稿处理中" : selectedOrder.hasOpenTickets ? "工单处理中" : "确认收货"}</Button>}
            </nav>
            {showDeliveryHistory && fileAccess && !!selectedOrder.deliveryVersions?.length && <section aria-label="交付版本记录" className="mt-3 rounded-xl border border-white/10 px-3 py-2">
              <ol className="divide-y divide-white/10">{[...selectedOrder.deliveryVersions].reverse().map(row => {
                const title = row.version === 0 ? "首次交付" : "第 " + row.version + " 次返稿";
                const base = "/api/dispatch/orders/" + encodeURIComponent(selectedOrder.id);
                const query = "?version=" + row.version;
                return <li key={row.version} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2 text-xs">
                  <div className="mr-auto"><strong>{title}</strong>{row.deliveredAt && <time className="ml-2 text-white/55">{formatDate(row.deliveredAt)}</time>}</div>
                  {row.comparisonImageUrl && <FileAction action="view" onClick={() => openImagePreview(row.comparisonImageUrl!, title+"效果图")} />}
                  {row.comparisonImageUrl && fileAccess === "original" && <FileAction action="effect" onClick={() => void downloadOrderImage(row.comparisonImageUrl!, selectedOrder.orderNumber+"-"+title)} />}
                  {row.hasSourceFile && fileAccess === "original" && <FileAction action="psd" href={base+"/source"+query} />}
                  {row.hasSourceFile && <div className="w-full"><DispatchPsdPreview endpoint={base+"/psd-preview"+query} compact /></div>}
                </li>;
              })}</ol>
            </section>}
            {(isAdmin || isDesigner) && view === "hall" && selectedOrder.status === "pending_assignment" && !selectedOrderIsMine ? <div className="mt-4 flex items-center justify-between gap-3 border-t border-white/[0.08] pt-4"><div><p className="text-sm font-medium text-white/82">自由接单</p><p className="mt-1 text-xs text-white/42">接单后即可开始制作，用户会看到你的画师用户名。</p></div><Button variant="primary" type="button" disabled={claimingOrderId === selectedOrder.id} onClick={() => void claimHallOrder(selectedOrder)} className="shrink-0 rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-50">{claimingOrderId === selectedOrder.id ? "接单中…" : "我要接单"}</Button></div> : null}
          </DispatchDialog>}

        {receiptOrder && <DispatchDialog titleId="dispatch-receipt-title" close={() => { if (!confirmingId) setReceiptOrder(null); }}
          className={modal.panel + " w-[calc(100%-2rem)] max-w-sm"}>
          <header className={modal.header}><h2 id="dispatch-receipt-title">确认收货？</h2></header>
          <div className={modal.body + " space-y-2 px-[var(--dialog-inset)] pb-4 text-sm"}>
            <p className="break-words font-medium">{receiptOrder.title} · {receiptOrder.revisionCount ? `第 ${receiptOrder.revisionCount} 次返稿` : "首次交付"}</p>
            <p className="leading-6 text-white/65">收货后可下载交付原件，仍可申请售后。</p>
          </div>
          <footer className={modal.footer + " justify-end"}>
            <Button variant="secondary" type="button" autoFocus disabled={!!confirmingId} onClick={() => setReceiptOrder(null)}>暂不收货</Button>
            <Button variant="primary" type="button" disabled={!!confirmingId} onClick={() => void confirmDelivery(receiptOrder)}>{confirmingId ? "提交中…" : "确认收货"}</Button>
          </footer>
        </DispatchDialog>}

        {revisionOrder && <DispatchAfterSaleDialog onReview={setReviewJob} key={revisionOrder.id} order={revisionOrder}
          messageId={linkedChat && linkedOrder === revisionOrder.id ? searchParams.get("message") : null}
          onMessagesRendered={markRendered} close={closeTicket} upload={uploadImage}
          onSent={() => {
            setOrders(items => items.map(item => item.id === revisionOrder.id ? { ...item, hasAfterSale: true, revisionAwaitingReview: revisionOrder.userId === user?.id ? false : item.revisionAwaitingReview } : item));
            window.dispatchEvent(new Event("dispatchOrdersChanged"));
          }} />}

        {deliveryOrder && <DispatchDialog titleId="dispatch-delivery-title" close={() => { if (busyOrderId !== deliveryOrder.id) closeDelivery(); }}
          className="zaomeng-glass-panel max-h-[92dvh] w-[calc(100%-1.5rem)] max-w-lg overflow-y-auto rounded-2xl p-4 sm:p-5">
            <div className="flex items-start justify-between gap-4"><div className="min-w-0"><h2 id="dispatch-delivery-title" className="mt-1 truncate text-base font-semibold text-white">{deliveryOrder.status === "delivered" ? "提交修改稿" : "提交交付"} · {deliveryOrder.title}</h2></div><CloseButton type="button" aria-label="关闭交付窗口" disabled={busyOrderId === deliveryOrder.id} onClick={() => closeDelivery()} /></div>
            {deliveryControls(deliveryOrder, true)}
          </DispatchDialog>}

        {reviewJob && (!linkedOrder || !loadingOrders) && <ArtworkReviewDialog key={reviewJob} jobId={reviewJob} upload={uploadImage} close={() => setReviewJob(null)} />}
        {imagePreview && <ImagePreview image={imagePreview} close={() => setImagePreview(null)} />}

        {publishOpen && <DispatchDialog titleId="dispatch-publish-title" close={() => { if (!submitting && !uploading) closePublish(); }}
          className={modal.panel + " flex w-[calc(100%-1.5rem)] max-w-2xl flex-col"}>
            <header className={modal.header + " border-b border-white/10"}>
              <span className={modal.icon} aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m14 5 5 5M4 20l4.5-1 12-12a2.1 2.1 0 0 0-4.5-4.5l-12 12z"/></svg></span>
              <h2 id="dispatch-publish-title">发布彩绘需求</h2>
              <CloseButton type="button" aria-label="关闭发布需求窗口" onClick={() => closePublish()} disabled={submitting || uploading} className="ml-auto" />
            </header>

            <div className={modal.body + " px-[var(--dialog-inset)] py-4"}>
              <div className="space-y-4">
                <label className="block">
                  <span className="mb-1.5 block text-xs font-medium text-white/60">彩绘图案名称 <span className="text-rose-200">必填</span></span>
                  <input required minLength={2} value={form.title} onChange={(event) => setForm((value) => ({ ...value, title: event.target.value }))} maxLength={100} placeholder="例如：海浪蓝鲸" className="zaomeng-input w-full rounded-xl px-3 py-2.5 text-sm" />
                </label>

                <div>
                  <div className="mb-1.5 flex items-center justify-between"><span className="text-xs font-medium text-white/60">彩绘主图 <span className="text-rose-200">必填</span></span><span className="text-[11px] text-white/45">{mainImages.length}/{MAX_DISPATCH_SOURCE_IMAGES} 张 · 每张 15 MB 内</span></div>
                  <DispatchImageField label="彩绘主图" files={mainImages} limit={MAX_DISPATCH_SOURCE_IMAGES} busy={uploading || submitting}
                    onUpload={files => void uploadImageGroup(files, "main")} onPreview={openImagePreview}
                    onMove={(from, to) => setMainImages(current => {
                      const next = [...current];
                      const [image] = next.splice(from, 1);
                      next.splice(to, 0, image);
                      return next;
                    })}
                    onRemove={index => setMainImages(items => items.filter((_, i) => i !== index))} />
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  <fieldset disabled={uploading || submitting} className="min-w-0"><MaterialPicker value={form.material} customMaterial={form.customMaterial}
                    onCustomChange={(customMaterial) => setForm(current => ({ ...current, customMaterial }))}
                    onSelect={material => {
                      if (form.material === material) return;
                      const preset = standardMaterialTemplate(material);
                      setMaterialTemplate(preset ? { id: preset.id } : null);
                      setForm(current => ({ ...current, material, customMaterial: "" }));
                    }} /></fieldset>
                  <fieldset><legend className="mb-1.5 text-xs font-medium text-white/60">期望交付</legend><div className="grid grid-cols-3 gap-1.5">
                    {deliveryTiers.map(tier => {
                      const active = form.deliveryHours === tier.hours;
                      return <Button key={tier.hours} type="button" aria-pressed={active} aria-label={`${tier.hours}小时内交付`}
                        onClick={() => setForm(current => ({ ...current, deliveryHours: tier.hours }))}
                        className={`flex min-h-10 flex-col items-center justify-center rounded-lg border px-1 py-1.5 text-xs transition ${active ? tier.selected + " text-white" : "border-white/15 bg-white/[0.035] text-white/60 hover:bg-white/[0.08] hover:text-white/85"}`}>
                        <span className="text-[10px]">{tier.name}</span><span className="font-semibold">{tier.hours} 小时</span>
                      </Button>;
                    })}
                  </div></fieldset>
                </div>

                <DispatchMaterialTemplate material={form.material} value={materialTemplate} busy={uploading || submitting}
                  onSelect={setMaterialTemplate} onUpload={uploadTemplate} onPreview={openImagePreview} />

                <div className="border-t border-white/[0.08] pt-3">
                  <label className="flex w-fit cursor-pointer items-center gap-2 text-sm text-white/75"><input type="checkbox" checked={form.hollow} onChange={(event) => setForm((value) => ({ ...value, hollow: event.target.checked }))} className="h-4 w-4 accent-violet-400" /><span>镂空</span></label>
                  {form.hollow ? <div className="mt-3">
                    <DispatchImageField label="镂空位置参考图" files={hollowAttachments} limit={MAX_ATTACHMENTS} busy={uploading || submitting}
                      onUpload={files => void uploadImageGroup(files, "hollow")} onPreview={openImagePreview}
                      onRemove={index => setHollowAttachments(items => items.filter((_, i) => i !== index))} counter={`${form.hollowDetails.length}/800`}>
                      <textarea aria-label="镂空位置" value={form.hollowDetails} onChange={event => setForm(value => ({ ...value, hollowDetails: event.target.value }))}
                        rows={2} maxLength={800} placeholder="填写需要镂空的位置，例如摄像头孔、按键位…" className="block w-full resize-y bg-transparent text-sm outline-none placeholder:text-white/40" />
                    </DispatchImageField>
                  </div> : null}
                </div>

                <div><label htmlFor="dispatch-note" className="mb-1.5 block text-xs font-medium text-white/60">备注 <span className="font-normal text-white/40">（选填）</span></label>
                  <DispatchImageField label="备注附件" files={noteAttachments} limit={MAX_ATTACHMENTS} busy={uploading || submitting}
                    onUpload={files => void uploadImageGroup(files, "note")} onPreview={openImagePreview}
                    onRemove={index => setNoteAttachments(items => items.filter((_, i) => i !== index))} counter={`${form.note.length}/2000`}>
                    <textarea id="dispatch-note" value={form.note} onChange={event => setForm(value => ({ ...value, note: event.target.value }))}
                      rows={2} maxLength={2000} placeholder="补充绘制细节、颜色或其他要求…" className="block w-full resize-y bg-transparent text-sm outline-none placeholder:text-white/40" />
                  </DispatchImageField>
                </div>
              </div>

            </div>

            <div className={modal.footer + " flex-wrap justify-end"}>
              <div className="relative mr-auto flex items-center gap-1">
              <label className="flex min-h-9 cursor-pointer items-center gap-2 text-xs text-white/80">
                <input type="checkbox" className="size-4 shrink-0 accent-violet-400" checked={form.allowMarketListing} disabled={submitting}
                  onChange={event => setForm(current => ({ ...current, allowMarketListing: event.target.checked }))}/>
                授权平台使用成品
              </label>
              <UsageScopeHint />
              </div>
              <Button variant="secondary" type="button" onClick={() => closePublish()} disabled={submitting || uploading} className="rounded-lg px-4 py-2 text-sm disabled:opacity-40">取消</Button>
              <DiamondPaymentButton payable={quote.payable} listPrice={listPrice} label={paymentLabel}
                pendingLabel={submitting ? "提交中…" : undefined} disabled={uploading} onClick={() => void submitOrder()} />
            </div>
          </DispatchDialog>}
        <div className="mt-5 text-center"><Link href="/profile" className="text-xs text-white/32 transition hover:text-white/62">返回个人中心</Link></div>
      </main>
    </>
  );
}

export default function DispatchPage() {
  return <Suspense fallback={<><Navbar /><main className="mx-auto max-w-5xl px-4 py-16 text-sm text-white/45">派单加载中…</main></>}><DispatchPageContent /></Suspense>;
}
