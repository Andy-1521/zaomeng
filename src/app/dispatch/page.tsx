"use client";

import FileAction from "@/components/ui/FileAction";
import CloseButton from "@/components/ui/CloseButton";
import Pagination from "@/components/ui/Pagination";
import Button from "@/components/ui/Button";
import WorkspaceSelect from "@/components/WorkspaceSelect";
import { workerStageLabel, type WorkerStage } from "@/lib/dispatchWorkerStage";
import { ticketProgressLabel, type TicketProgress as TicketState } from '@/lib/dispatchTicketProgress';
import dynamic from "next/dynamic";
import type { ReviewOwnership } from "@/lib/dispatchReviewer";
import DispatchArtistPicker, {type ArtistAssignment} from "@/components/DispatchArtistPicker";
import { deliveryThumbnail } from "@/components/DispatchEffectThumbnail";
import DispatchDeliveryComparison from "@/components/DispatchDeliveryComparison";
import DispatchThumbnail from "@/components/DispatchThumbnail";
import NearViewport from "@/components/ui/NearViewport";
import DispatchAutoClaimSwitch from "@/components/DispatchAutoClaimSwitch";
import AdminArtistUsage from '@/components/AdminArtistUsage';
import DispatchMarketSubmission from "@/components/DispatchMarketSubmission";
import DispatchManualRevision from "@/components/DispatchManualRevision";
import { DispatchPsdPreview } from "@/components/DispatchReviewPsdPreview";
import FormDialog, { FormDialogHeader } from "@/components/FormDialog";
import modal from "@/components/FormDialog.module.css";
import dispatchStyle from "./Dispatch.module.css";
import controls from '@/components/DispatchControls.module.css';
import DispatchBadge from '@/components/DispatchBadge';

import { Activity, Suspense, useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import Image from "next/image";
import { useRouter, useSearchParams } from "next/navigation";
import { DispatchThumbnails } from "@/components/DispatchImageField";
import DispatchPublishDialog from '@/components/DispatchPublishDialog';
import DispatchPushSettings from '@/components/DispatchPushSettings';
import type { BatchRetries } from '@/components/DispatchBatchDialog';
import { DeliveryTimeBadge } from '@/components/DispatchPublishControls';
import DispatchOrderFilters from '@/components/DispatchOrderFilters';
import { dispatchDay, readDispatchFilters, writeDispatchFilters, type DispatchFilters } from '@/lib/dispatchOrderFilters';
import { ChevronLeft, ChevronRight, ClipboardCheck, Clock3, History, Plus, ImageIcon, MessageCircle, Upload } from 'lucide-react';
import OrderImageActions from "@/components/OrderImageActions";
import DispatchReleaseOrder from "@/components/DispatchReleaseOrder";
import DispatchCancelOrder from "@/components/DispatchCancelOrder";
import DispatchCancellationReview from '@/components/DispatchCancellationReview';
import {cancellationPending,type CancellationEntry} from '@/lib/dispatchCancellation';
import OrderNumber, { copyOrderNumber } from "@/components/OrderNumber";
import FeedbackImagePreview from "@/components/FeedbackImagePreview";
import DispatchAfterSaleDialog from "@/components/DispatchAfterSaleDialog";
import Navbar from "@/components/Navbar";
import Sidebar from "@/components/Sidebar";
import { fetchWorkspaceList } from "@/lib/workspaceNavigation";
import { UnreadBadge } from "@/components/ui/UnreadBadge";
import { useUserOnPageEntry } from "@/contexts/UserContext";
import { showToast } from "@/lib/toast";
import { toUserFacingErrorMessage } from "@/lib/userFacingError";
import { dispatchGroupLabels, dispatchPages, dispatchPageSize, getDispatchGroup, parseDispatchGroup, type DispatchCounts, type DispatchOrderGroup } from "@/lib/dispatchOrderGroup";
import { useDispatchChatUnread } from "@/lib/useDispatchChatUnread";
import { DISPATCH_HALL_HINT, DISPATCH_REVIEW_TITLE, DISPATCH_TITLE, dispatchListParams } from "@/lib/dispatchView";
import { dispatchLandingView, canReviewDispatchOrders, dispatchDeliveryAccess, getDispatchHallFilter, isAssignedDispatchArtist, type DispatchHallFilter } from "@/lib/dispatchPermissions";
import { DISPATCH_COMPARISON_FOLDER, MAX_DISPATCH_COMPARISON_BYTES } from "@/lib/dispatchPublishImages";
import { dispatchDeadlineSpan, dispatchTimestamp, estimateServerClockOffset, formatDispatchWaitTime, getDispatchStatusLabel } from "@/lib/dispatchCardState";
import DispatchAccount, { type DispatchProfile } from "@/components/DispatchAccount";
import { getDispatchDesignerName } from "@/lib/dispatchDesignerAccount";
import { getDispatchCardContentClassName, getDispatchOrderListClassName } from "@/lib/dispatchCardDeliveryActionClassName";
type DispatchAttachment = { name: string; url: string; size: number };

import DispatchMaterialTemplate from "@/components/DispatchMaterialTemplate";
import DispatchRequirements from "@/components/DispatchRequirements";
import { activeMaterialFields, formatLabel, isImageOnly, orderFormats, requiresInitialPsdPair, type MaterialTemplate } from "@/lib/dispatchTemplates";

const deskFilters: [DispatchHallFilter,string][] = [
  ['all','全部订单'], ['pending_assignment','待接单'], ['producing','制作中'], ['artwork','待审稿'], ['delivered','待确认'], ['aftersale','售后'],
];
const artistFilters: [DispatchHallFilter,string][] = [
  ['all','全部订单'], ['pending_assignment','待接单'], ['in_progress','制作中'], ['delivered','已交付'], ['aftersale','售后'],
];
const taskFilters = [['reply','待回复'], ['intervention','异常']] as const;
const otherStatuses: [DispatchHallFilter,string][] = [['completed','已完成'], ['cancelled','已取消'], ['in_progress','制作及待审']];
const serviceFilters = [['aftersale','处理中'],['resolved','已解决']] as const;

const ArtworkReviews = dynamic(() => import("@/components/AdminArtworkReviews"), {
  loading: () => <p role="status" className="py-8 text-sm text-white/55">正在加载审稿工作区…</p>,
});
const DispatchGalleryPicker = dynamic(() => import('@/components/DispatchGalleryPicker'));

type DeliveryKind = "comparison" | "psd";
type DeliveryFile = { name: string; status: "uploading" | "ready" | "error"; value?: string; error?: string };
type DeliveryDraft = Partial<Record<DeliveryKind, DeliveryFile>> & { requirementsRevision?: string };

type DispatchOrder = ArtistAssignment & {
  cancellationHistory?:Omit<CancellationEntry,'actorId'>[]|null;
  assignmentArtist?: DispatchProfile | null;
  reviewOwnership?:ReviewOwnership;
  canAssign?: boolean; assignmentVersion?: number | null; productionArtistId?: string | null;
  reviewJobId?: string | null;
  artworkReview?: { id: string; status: "queued" | "processing" | "review" | "failed" | "approved"; waitingForBuyer?:boolean; progressAt?: string; failureLabel?:string; flatStage?: 'preview' | 'approved'; connectionWarning?: string | null; stage?: WorkerStage | null; isRevision?: boolean; awaitingReply?:boolean; round?: number | null };
  intervention?: boolean;
  needsBuyerReply?: boolean;
  revisionInProgress?: boolean;
  managedProduction?: boolean;
  productionProgress?: string;
  manualRevision?: "queued" | "processing" | "failed" | "review";
  ticketProgress?: TicketState | null;
  hasAfterSale?: boolean;
  revisionCount?: number;
  revisionAwaitingReview?: boolean;
  hasOpenTickets?: boolean;
  resolvedTicketNo?: number;
  resolvedTicketCount?: number;
  deliveryVersions?: { version:number; ticketNo?:number|null; submittedBy?:DispatchProfile; handEdited?:boolean; hollow?:boolean; hasSourceFile:boolean; comparisonImageUrl: string | null; deliveredAt: string | null }[];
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
  requirementsRevision?: string;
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

function latestHollow(order: DispatchOrder) {
  return order.deliveryVersions?.at(-1)?.hollow ?? order.hollow;
}

function deliveryTitle(version: number) {
  return version ? `第 ${version} 次返稿` : '首次交付';
}

function pendingRevision(order: DispatchOrder) {
  return !!(order.revisionInProgress || order.ticketProgress);
}

function deliveryReady(order: DispatchOrder, draft: DeliveryDraft) {
  if (draft.requirementsRevision !== order.requirementsRevision) return false;
  const image = !!draft.comparison?.value;
  const psd = !!draft.psd?.value;
  if (isImageOnly(order.materialTemplate)) return image;
  if (order.status === 'in_progress' && requiresInitialPsdPair(order.materialTemplate)) return image && psd;
  return image || psd;
}

function formatDate(value: string) {
  const date = new Date(dispatchTimestamp(value));
  if (Number.isNaN(date.getTime())) return "刚刚提交";
  return new Intl.DateTimeFormat("zh-CN", { timeZone:'Asia/Shanghai', year:'numeric', month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(date);
}

function OrderTiming({order,now,showDelivery=true}: {order:DispatchOrder;now:number;showDelivery?:boolean}) {
  const due=dispatchTimestamp(order.createdAt)+order.deliveryHours*3600000;
  const minutes=Math.ceil((due-now)/60000);
  const timed=['in_progress','pending_assignment'].includes(order.status) && !order.deliveredAt && Number.isFinite(due);
  const duration = dispatchDeadlineSpan(due,now,true);
  return <div className={dispatchStyle.timing}>
    <DeliveryTimeBadge hours={order.deliveryHours} muted={order.status === 'completed' || order.status === 'cancelled'}/>
    {timed && <time dateTime={new Date(due).toISOString()} title={`截止 ${formatDate(new Date(due).toISOString())}`}
      className={minutes<=0 ? 'text-rose-200' : minutes<=60 ? 'text-amber-200' : ''}><Clock3 size={14} aria-hidden/>{!duration ? '刚到期' : `${minutes<=0?'超时':'剩'}${duration}`}</time>}
    {showDelivery && order.deliveredAt && <span>{pendingRevision(order) ? '上次交付' : deliveryTitle(order.deliveryVersions?.at(-1)?.version ?? order.revisionCount ?? 0)}</span>}
  </div>;
}

function DesignerBadge({order, identityLabel}: {order:DispatchOrder; identityLabel?:string}) {
  const planned = order.afterSaleOnly && order.afterSaleAssignment;
  const profile = order.assignmentArtist ?? order.designerAccount;
  // 账号标签只展示账号本身；角色由列表列和详情字段表达，避免标签内重复显示。
  if (!order.intervention && order.canAssign) return <DispatchArtistPicker order={order} identityLabel={identityLabel}/>;
  if (!profile && !order.designerName) return order.status === "cancelled" ? "未接单" : "等待画师接单";
  return <DispatchAccount identityLabel={identityLabel} profile={planned ? planned.artist ?? {name:'画师已不可用'} : profile ?? {name:getDispatchDesignerName(order.designerName)}}/>;
}

function DeliveryCredit({order, history}: {order:DispatchOrder; history:boolean}) {
  const last = history && order.deliveryVersions?.at(-1);
  if (!last || (!last.submittedBy && !last.handEdited)) return <DesignerBadge order={order}/>;
  return <>
    {last.submittedBy ? <DispatchAccount identityLabel="交稿" profile={last.submittedBy}/> : <span>手改稿</span>}
    {(order.canAssign || order.afterSaleAssignment) && <DesignerBadge order={order} identityLabel="售后"/>}
  </>;
}

function BuyerBadge({order}: {order:DispatchOrder}) {
  return <DispatchAccount profile={order.buyerAccount ?? {name:order.buyerName || order.userId || "买家"}}/>;
}

function hasActiveTicket(order: DispatchOrder) {
  return (order.status === 'completed' || order.status === 'delivered') &&
    (order.hasOpenTickets ?? (!!order.hasAfterSale && !order.revisionAwaitingReview));
}

function TicketProgress({order, now, staff}: {order: DispatchOrder; now: number; staff:boolean}) {
  if (order.intervention || !hasActiveTicket(order)) return null;
  const job = order.artworkReview;
  const ticket = order.ticketProgress;
  if (!staff && ticket) return <div role="group" aria-label="售后进度" className="mt-2 flex flex-wrap items-center gap-2 text-xs">
    <DispatchBadge tone="active">{ticketProgressLabel(ticket,true)}</DispatchBadge>
    <span className={dispatchStyle.statusMeta}>工单 #{ticket.ticketNo}</span>
  </div>;
  const active = job && job.status !== 'approved' ? job : undefined;
  const minutes = active?.progressAt ? Math.max(0, Math.floor((now - Date.parse(active.progressAt)) / 60000)) : NaN;
  const tone = active?.connectionWarning || active?.status === 'failed' || ticket?.stage === 'paused' ? 'danger'
    : (!active && !ticket) || active?.status === 'review' || ticket?.stage === 'review' ? 'attention' : 'active';
  const status = !active ? (order.revisionInProgress ? '返修处理中' : '待跟进工单')
    : active.status === 'failed' ? (active.awaitingReply ? '待回复画师' : active.failureLabel || '返修中断')
    : active.status === 'review' ? (active.flatStage === 'preview' ? '效果图待审核' : active.flatStage === 'approved' ? 'PSD 待审核' : '修改稿待审核')
    : active.status === 'queued' ? (active.flatStage === 'approved' ? '等待 PSD 分层' : '等待画师返修')
    : active.connectionWarning || (active.stage && workerStageLabel[active.stage]) || '画师返修中';
  const label = ticket && active?.status !== 'failed' && !active?.connectionWarning && active?.status !== 'review' && active?.flatStage !== 'approved'
    ? ticketProgressLabel(ticket)
    : !ticket && active?.round != null ? `第 ${active.round} 次修改 · ${status}` : status;
  return <div role="group" aria-label="售后进度" className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5">
    <DispatchBadge tone={tone}>{label}</DispatchBadge>
    {ticket && <span className={dispatchStyle.statusMeta}>工单 #{ticket.ticketNo}{ticket.reviewCount > 0
      ? ` · ${ticket.stage === 'review' ? `第 ${ticket.reviewCount} 次提审` : `已提审 ${ticket.reviewCount} 次`}` : ''}</span>}
    {active?.progressAt && Number.isFinite(minutes) && <time className="text-white/60" dateTime={active.progressAt} title={formatDate(active.progressAt)}>
      {minutes < 1 ? '刚刚更新' : minutes < 60 ? `${minutes} 分钟前更新` : `${formatDate(active.progressAt)} 更新`}
    </time>}
  </div>;
}

function HallReviewButton({job, open, records = false, compact = false}: {records?: boolean; compact?: boolean; job: NonNullable<DispatchOrder["artworkReview"]>; open: (id: string) => void}) {
  const labels = { approved: "查看审稿记录", review: job.isRevision ? '审核修改稿' : '审核交付稿', failed: job.awaitingReply ? "待回复画师" : job.failureLabel || "查看中断原因", queued: job.isRevision ? "等待返修" : "等待制作", processing: job.isRevision ? "正在返修" : "查看制作进度" };
  if (job.flatStage === 'preview') labels.review = '分层前审图';
  if (job.flatStage === 'approved') {
    labels.queued = '等待 PSD 分层';
    labels.processing = '正在制作 PSD';
    labels.review = '审核分层 PSD';
  }
  const action = job.connectionWarning ? 'error' : job.status === 'review' ? 'review'
    : job.status === 'failed' ? (job.awaitingReply ? 'active' : 'error') : undefined;
  if (records) return <Button variant="icon" className="size-9" type="button" aria-label="审核记录" title="审核记录" aria-haspopup="dialog" onClick={()=>open(job.id)}><ClipboardCheck size={16}/></Button>;
  return <Button variant={action === 'error' ? 'danger' : action ? 'accent' : 'secondary'} size="compact" type="button" aria-haspopup="dialog" onClick={() => open(job.id)}>
    {job.waitingForBuyer ? '等买家回复' : compact ? (job.status === 'failed' ? (job.awaitingReply ? '回复画师' : '查看中断原因') : job.status === 'review' ? '去审核' : '查看制作进度') : <>
    {job.round != null && job.round > 0 && job.status !== "approved" && job.status !== "review" ? `第 ${job.round} 次修改 · ` : ""}{job.connectionWarning || (job.stage && workerStageLabel[job.stage]) || labels[job.status]}</>}
  </Button>;
}

function OrderImage({ url, preview, label, caption, onView, onDownload, effect }: {
  url: string; preview?: string | null; label: string; caption?: React.ReactNode; effect?: boolean; onView: (url: string, label: string) => void; onDownload?: () => Promise<void>;
}) {
  return <figure aria-label={label} className="min-w-0">
    <div className="relative">
      <div className="relative aspect-square max-h-[36vh] w-full overflow-hidden rounded-lg border border-white/10 bg-black/25 sm:aspect-[4/3]">
        <DispatchThumbnail original={url} preview={preview ?? deliveryThumbnail(url)} alt={label} className="absolute inset-0 size-full object-contain"/>
      </div>
      <OrderImageActions effect={effect} label={label} onView={() => onView(url, label)} onDownload={onDownload} />
    </div>
    <figcaption className="mt-1.5 px-1 text-xs leading-5 text-white/70">{caption ?? label}</figcaption>
  </figure>;
}

function OrderInformation({children}: {children:React.ReactNode}) {
  // A collapsed delivery must not fetch the customer's PSD until the first expansion.
  const [visited, setVisited] = useState(false);
  return <details className={dispatchStyle.information}
    onToggle={event=>{if (event.currentTarget.open) setVisited(true);}}>
    <summary className="cursor-pointer py-3 text-sm font-medium text-white/80">需求与订单信息</summary>
    {visited && children}
  </details>;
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

function replaceReviewJob(jobId: string) {
  const url = new URL(window.location.href);
  url.searchParams.set('job',jobId);
  window.history.replaceState({dispatchOverlay:window.history.state?.dispatchOverlay},'',url);
}

function ArtworkReviewDialog({ jobId, orders, loadingOrders, listRevision, now, close, upload, continuous }: {
  loadingOrders: boolean; listRevision: number; continuous: boolean;
  jobId: string; orders: DispatchOrder[]; now: number; close: () => void; upload: (file: File, folder: string) => Promise<DispatchAttachment>;
}) {
  const content = useRef<HTMLDivElement>(null);
  const [reviewTarget, setReviewTarget] = useState<{ jobId: string; orderId: string; version: number }>();
  const [outsideList, setOutsideList] = useState<{ jobId: string; orderId: string; order?: DispatchOrder; error?: boolean }>();
  const [retry, setRetry] = useState(0);
  const target = reviewTarget?.jobId === jobId ? reviewTarget : undefined;
  const targetId = target?.orderId;
  const version = target?.version;
  const listed = orders.find(order => targetId ? order.id === targetId : order.artworkReview?.id === jobId || order.reviewJobId === jobId);
  const lookupId = listed || loadingOrders ? undefined : targetId;
  const extra = outsideList?.jobId === jobId && outsideList.orderId === targetId ? outsideList : undefined;
  const current = listed ?? extra?.order;
  const identifyOrder = useCallback((resolvedJob: string, orderId: string, version: number) => {
    setReviewTarget(target => target?.jobId === resolvedJob && target.orderId === orderId && target.version === version ? target : { jobId: resolvedJob, orderId, version });
  }, []);
  useEffect(() => {
    if (!lookupId) return;
    // Keep the review target independent of the underlying list and its open detail or ticket.
    const controller = new AbortController();
    async function loadOrder(orderId: string) {
      try {
        const params = new URLSearchParams({ view: 'hall', order: orderId, pageSize: '1' });
        const response = await fetch('/api/dispatch/orders?' + params, { credentials: 'include', cache: 'no-store', signal: controller.signal });
        const data = await response.json() as { success?: boolean; data?: DispatchOrder[] };
        const order = data.data?.find(candidate => candidate.id === orderId);
        if (!response.ok || !data.success || !order) throw new Error('找不到关联订单');
        if (!controller.signal.aborted) setOutsideList({ jobId, orderId, order });
      } catch {
        if (!controller.signal.aborted) setOutsideList({ jobId, orderId, error: true });
      }
    }
    void loadOrder(lookupId);
    return () => controller.abort();
  }, [jobId, lookupId, version, listRevision, retry]);
  const queue = orders.filter(order => !order.intervention && order.artworkReview?.status === 'review');
  const index = queue.findIndex(order => order.artworkReview?.id === jobId);
  const available = (order:DispatchOrder)=>!order.artworkReview?.waitingForBuyer && order.reviewOwnership?.canWrite;
  const nextAvailable = queue.slice(index+1).find(available);
  const showQueue = index >= 0 ? queue.length > 1 : !!nextAvailable && !!target;
  const pending = useRef<{href:string; after:Set<string>; notice:string; expires:number} | null>(null);
  const [advance,setAdvance] = useState<{jobId:string; notice:string; guarded:boolean}>();
  function decided(orderId: string, version: number, action:'approve'|'revise') {
    const from = queue[index];
    const editing = action==='revise' ? '[data-review-editing=true]:not([data-review-composer=true])' : '[data-review-editing=true]';
    if (!continuous || from?.id !== orderId || !from.reviewOwnership?.canWrite || index === queue.length-1 ||
        window.history.state?.dispatchOverlay !== 'review' || content.current?.querySelector(editing)) return;
    // Keep the original page boundary and recheck access after the decision.
    pending.current = {href:window.location.href, after:new Set(queue.slice(index+1).map(order=>order.artworkReview!.id)),
      notice:`上一单已${action==='revise'?'退回修改':'交付'} · ${from.orderNumber} · V${version} · ${from.title}`, expires:Date.now()+10000};
  }
  useEffect(()=>{
    const request = pending.current;
    if (!request) return;
    pending.current = null;
    if (!continuous || request.href !== window.location.href || Date.now() > request.expires ||
        orders.some(order=>order.artworkReview?.id === jobId && order.artworkReview.status === 'review')) return;
    const next = orders.find(order=>!order.intervention && order.artworkReview?.status === 'review' && request.after.has(order.artworkReview.id) &&
      !order.artworkReview.waitingForBuyer && order.reviewOwnership?.canWrite)?.artworkReview;
    if (!next) return;
    setAdvance({jobId:next.id,notice:request.notice,guarded:true});
    replaceReviewJob(next.id);
  },[orders,jobId,continuous]);
  useEffect(()=>{
    if (!advance?.guarded || advance.jobId !== jobId) return;
    const timer = window.setTimeout(()=>setAdvance({...advance,guarded:false}),500);
    return ()=>window.clearTimeout(timer);
  },[advance,jobId]);
  function canLeave(action: string) {
    if (content.current?.querySelector('[aria-busy=true]')) {
      showToast(`正在提交，请稍后${action}`, 'info');
      return false;
    }
    return !content.current?.querySelector('[data-review-editing=true]') || window.confirm(`有未保存的审稿内容，放弃并${action}？`);
  }
  function dismiss() { if (canLeave('关闭审稿')) close(); }
  function switchTo(order: DispatchOrder) {
    if (!order?.artworkReview || order.artworkReview.id === jobId) return;
    if (!canLeave('切换稿件')) return;
    setAdvance(undefined);
    replaceReviewJob(order.artworkReview.id);
  }
  return <FormDialog titleId="artwork-review-title" close={dismiss}
    className={`${modal.panel} ${modal.reviewPanel} ${dispatchStyle.review}`}>
    <header className={dispatchStyle.reviewHead}>
      <div className="sr-only" id="artwork-review-title">彩绘审稿</div>
      <h2 title={current?.title}>{current?.title || '彩绘审稿'}</h2>
      {current && <><OrderNumber compact orderNumber={current.orderNumber} onCopy={copyOrderNumber}/><OrderTiming order={current} now={now} showDelivery={false}/></>}
      {showQueue && <nav aria-label="本页待审稿件">
        <Button variant="icon" type="button" title="上一张" aria-label="上一张" disabled={index<=0} onClick={()=>switchTo(queue[index-1])}><ChevronLeft size={18}/></Button>
        {index<0 ? `待审 ${queue.length}` : `${index+1} / ${queue.length}`}
        <Button variant="icon" type="button" title="下一张" aria-label="下一张" disabled={index===queue.length-1} onClick={()=>switchTo(index<0 ? nextAvailable! : queue[index+1])}><ChevronRight size={18}/></Button>
      </nav>}
      <CloseButton aria-label="关闭审稿" title="关闭审稿" onClick={dismiss}/>
    </header>
    {advance?.jobId === jobId && index >= 0 && <p role="status" className="shrink-0 truncate bg-emerald-950 px-4 py-1.5 text-xs text-emerald-100" title={advance.notice}>{advance.notice}</p>}
    <div className={dispatchStyle.reviewBody}>
      {showQueue && <aside aria-label="本页待审队列">待审{queue.map(order=><Button key={order.id} type="button" aria-current={order===current ? 'true' : undefined}
        title={order.title} aria-label={`审阅 ${order.title}`} onClick={()=>switchTo(order)}>
        <DispatchThumbnail original={order.sourceImageUrl} preview={order.sourceThumbnailUrl} alt="" className="size-full object-contain"/>
      </Button>)}</aside>}
      <div ref={content} key={jobId} className={modal.body} inert={advance?.jobId === jobId && advance.guarded}>
        {!listed && extra?.error && <p role="status" className="px-4 py-2 text-xs text-amber-200">关联订单未能加载 <Button type="button" onClick={()=>setRetry(value=>value+1)}>重试</Button></p>}
        <ArtworkReviews jobId={jobId} upload={upload} order={current} onOrderResolved={identifyOrder} onDecision={decided}
          nextJob={continuous && index>=0 ? nextAvailable?.artworkReview?.id : undefined}/>
      </div>
    </div>
  </FormDialog>;
}

function DispatchStatusBadge({ status, afterSale = false, revisionAwaitingReview, progress, intervention }: { status: string; afterSale?: boolean; revisionAwaitingReview?: boolean; progress?: string; intervention?:boolean }) {
  let label = getDispatchStatusLabel(status);
  let tone: 'active' | 'attention' | 'success' | 'info' | 'service' | 'neutral' = 'neutral';
  if (intervention) { label = '待跟进'; tone = 'attention'; }
  else if (progress === '待平台跟进') { label = progress; tone = 'attention'; }
  else if (progress || status === 'in_progress') { label = '处理中'; tone = 'active'; }
  else if (status === 'delivered' && revisionAwaitingReview) { label = '修改稿待验收'; tone = 'info'; }
  else if (getDispatchGroup(status, afterSale) === 'aftersale') { label = '售后中'; tone = 'service'; }
  else if (status === 'completed') tone = 'success';
  else if (status === 'delivered') tone = 'info';
  else if (status === 'pending_assignment') tone = 'attention';
  return <DispatchBadge tone={tone}>{label}</DispatchBadge>;
}

function clearOrderLink(params: URLSearchParams) {
  for (const key of ['order', 'files', 'chat', 'message', 'detail', 'delivery']) params.delete(key);
}

function DispatchPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, workspaceIdentity, isLoading, refreshUser } = useUserOnPageEntry();
  const [alertHost,setAlertHost] = useState<HTMLDivElement | null>(null);
  const [notifyBuyer, setNotifyBuyer] = useState<string>();
  const view = dispatchLandingView(user ?? {}, searchParams);
  const publishOpen = view === 'mine' && (searchParams.get("compose") === "1" || !!searchParams.get("image"));
  const [orderRows, setOrders] = useState<DispatchOrder[]>([]);
  const listParams = dispatchListParams(searchParams.toString(), view);
  const batchOpen = view === 'mine' && !publishOpen && searchParams.get('batch')==='1';
  const batchRetries = useState<BatchRetries>(() => new Map());
  const isAdmin = Number(user?.isAdmin) === 1;
  const isDesigner = Number(user?.isDesigner) === 1;
  const reviewStaff = view === 'hall' && canReviewDispatchOrders({isAdmin});
  const reviewJob = reviewStaff && searchParams.get("panel") === "reviews" ? searchParams.get("job") : null;
  const hallStatus = getDispatchHallFilter(reviewStaff, listParams.get("status") ?? (searchParams.get('panel')==='reviews' ? 'artwork' : null));
  const reviewing = reviewStaff && hallStatus==='artwork';
  const filters = readDispatchFilters(searchParams);
  const filterParams = new URLSearchParams();
  writeDispatchFilters(filterParams, filters);
  const filterSuffix = filterParams.size ? '&'+filterParams.toString() : '';
  const group = parseDispatchGroup(searchParams.get("group"));
  const requestedPage = Number(searchParams.get("page"));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 && requestedPage <= 1_000_000 ? requestedPage : 1;
  const [hasMore, setHasMore] = useState(false);
  const [detailOnlyId, setDetailOnlyId] = useState<string>();
  const countsScope = [user?.id, view, isAdmin, isDesigner, filterSuffix].join("/");
  const [countsResult, setCountsResult] = useState<{ scope: string; counts: DispatchCounts; missingTarget?: string }>();
  const counts = countsResult?.scope === countsScope ? countsResult.counts : undefined;
  const orders = countsResult?.scope === countsScope ? orderRows : [];
  const filter = view === "hall" ? hallStatus : group;
  const pages = dispatchPages(counts?.[filter], dispatchPageSize);
  const { unreadByOrder, markRendered } = useDispatchChatUnread(user?.id);
  const unreadOrderIds = Object.keys(unreadByOrder).filter(id => unreadByOrder[id] > 0).sort().join(",");
  const [loadingOrders, setLoadingOrders] = useState(true);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const linkedOrder = searchParams.get("order");
  const linkedChat = searchParams.get("chat") === "1";
  const revisionFor = linkedChat ? linkedOrder : null;
  const [receiptOrder, setReceiptOrder] = useState<DispatchOrder | null>(null);
  const receiptPaused = !!receiptOrder && orders.some(order=>order.id === receiptOrder.id && order.intervention);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const showDeliveryHistory = searchParams.get("files") === "1";
  const selectedOrderId = !linkedChat || searchParams.get("detail") === "1" ? linkedOrder : null;
  const deliveryOrderId = searchParams.get("delivery");
  const [comparisonSelection, setComparisonSelection] = useState<{orderId: string; version: number} | null>(null);
  const [imagePreview, setImagePreview] = useState<{ url: string; name: string } | null>(null);
  const [sourceSelection, setSourceSelection] = useState<{ orderId: string; url: string } | null>(null);
  const openImagePreview = (url: string, name: string) => setImagePreview({ url, name });
  const [clockNow, setClockNow] = useState(() => Date.now());
  const serverClockOffsetRef = useRef(0);
  const [deliveryDrafts, setDeliveryDrafts] = useState<Record<string, DeliveryDraft>>({});
  const deliveryClientIds = useRef(new Map<string, string>());
  const [deliveryErrors, setDeliveryErrors] = useState<Record<string, string>>({});
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const [sendingDelivery, setSendingDelivery] = useState(false);
  const selectedOrder = orders.find((order) => order.id === selectedOrderId) || null;
  const selectedMaterial = selectedOrder && activeMaterialFields(selectedOrder);
  const deliveryOrder = orders.find(order => order.id === deliveryOrderId && order.status === "in_progress" &&
    !order.intervention && !order.managedProduction && user && isAssignedDispatchArtist(order, user)) || null;
  const revisionOrder = orders.find(order => order.id === revisionFor && (reviewStaff || order.userId === user?.id) &&
    ["in_progress","delivered","completed"].includes(order.status));
  const reviewDelivery = selectedOrder?.status === "delivered" || selectedOrder?.status === "completed";
  const fileAccess = selectedOrder && user && dispatchDeliveryAccess(selectedOrder, user);
  const latestDelivery = selectedOrder?.deliveryVersions?.at(-1);
  const effectUrl = latestDelivery ? latestDelivery.comparisonImageUrl : selectedOrder?.comparisonImageUrl;
  const compareImages = Boolean(fileAccess && effectUrl);
  const earlierVersions = selectedOrder?.deliveryVersions?.slice(0, -1) ?? [];
  const previousVersionIndex = selectedOrder && comparisonSelection?.orderId === selectedOrder.id ? comparisonSelection.version : -1;
  const previousImage = earlierVersions[previousVersionIndex]?.comparisonImageUrl;
  const sourceImages = selectedOrder ? [...new Set([selectedOrder.sourceImageUrl, ...(selectedOrder.sourceImageUrls ?? [])])] : [];
  const sourceIndex = sourceSelection?.orderId === selectedOrder?.id && sourceSelection ? Math.max(0, sourceImages.indexOf(sourceSelection.url)) : 0;
  const sourceLabel = sourceImages.length > 1 ? `需求原图 ${sourceIndex + 1}` : "需求原图";
  const previousVersion = earlierVersions[previousVersionIndex]?.version ?? previousVersionIndex;
  const previousTitle = previousVersion === 0 ? '首版交付' : deliveryTitle(previousVersion);
  const inheritedImage = !!effectUrl && earlierVersions.at(-1)?.comparisonImageUrl === effectUrl;
  const deliveryVersion = latestDelivery?.version ?? selectedOrder?.revisionCount ?? 0;
  const awaitingRevision = selectedOrder && pendingRevision(selectedOrder);
  const latestLabel = awaitingRevision ? '上次交付' : '最新交付';
  const latestPsd = selectedOrder && !isImageOnly(selectedOrder.materialTemplate) && (latestDelivery?.hasSourceFile ?? selectedOrder.hasSourceFile);
  const versionQuery = latestDelivery?.version != null ? `?version=${deliveryVersion}` : '';
  const deliveryHollow = selectedOrder && latestHollow(selectedOrder);
  const selectedOrderIsMine = selectedOrder?.userId === user?.id;
  const selectedOrderIsClaimedByMe = view === 'hall' && !!(selectedOrder && user && isAssignedDispatchArtist(selectedOrder, user));

  const deliveryFilesButton = (order: DispatchOrder) => {
    if (!user || !(order.hasSourceFile || order.comparisonImageUrl) || !dispatchDeliveryAccess(order, user)) return null;
    return <Button variant="secondary" type="button" onClick={() => openOverlay("order", { order: order.id, files: "1" })}
      size="compact">查看交付文件</Button>;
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

  const lastList = useRef<{ scope: string; revision: number; unread: string; target: string | null; time: number } | null>(null);
  const [listRevision, setListRevision] = useState(0);
  const refreshOrders = () => setListRevision(revision => revision + 1);
  const activeOrder = linkedOrder || deliveryOrderId;
  const missingOrder = activeOrder && !reviewJob && !loadingOrders && !ordersError &&
    countsResult?.scope === countsScope && countsResult.missingTarget === activeOrder;

  useEffect(() => {
    if (isLoading || !user?.id || !searchParams.has('view') || searchParams.get('view') === view) return;
    const url = new URL(window.location.href);
    url.search = dispatchListParams(url.search, view).toString();
    window.history.replaceState({ dispatchOverlay: window.history.state?.dispatchOverlay }, '', url);
  }, [isLoading, user?.id, searchParams, view]);

  useEffect(() => {
    if (isLoading) return;
    if (!user?.id) {
      lastList.current = null;
      router.replace("/login?next=" + encodeURIComponent(window.location.pathname + window.location.search));
      return;
    }
    const controller = new AbortController();
    const listScope = [countsScope, filter, page].join("/");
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
        const orderQuery = activeOrder ? "&order=" + encodeURIComponent(activeOrder) : "";
        const filterQuery = `&${view === "hall" ? "status" : "group"}=${filter}&page=${page}${filterSuffix}`;
        const response = await fetchWorkspaceList(`/api/dispatch/orders?view=${view}${filterQuery}&pageSize=${dispatchPageSize}${orderQuery}`, workspaceIdentity, controller.signal);
        const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string; data?: DispatchOrder[]; counts: DispatchCounts; detailOnlyId?: string; hasMore?: boolean; serverTime?: string };
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          lastList.current = null;
          setOrders([]); setCountsResult(undefined); setDetailOnlyId(undefined);
          await refreshUser();
        }
        if (!response.ok || !result.success || !Array.isArray(result.data)) throw new Error(result.message || "加载派单失败");
        const lastPage = dispatchPages(result.counts?.[filter], dispatchPageSize);
        if (lastPage && page > lastPage) {
          const url = new URL(window.location.href);
          if (lastPage === 1) url.searchParams.delete("page"); else url.searchParams.set("page", String(lastPage));
          window.history.replaceState({dispatchOverlay: window.history.state?.dispatchOverlay}, "", url);
          return;
        }
        const responseReceivedAt = Date.now();
        serverClockOffsetRef.current = estimateServerClockOffset(result.serverTime || "", requestStartedAt, responseReceivedAt);
        lastList.current = { scope: listScope, revision: listRevision, unread: unreadOrderIds, target: activeOrder, time: responseReceivedAt };
        setLoadingOrders(false);
        setClockNow(responseReceivedAt + serverClockOffsetRef.current);
        setOrdersError(null);
        setHasMore(result.hasMore === true);
        setDetailOnlyId(result.detailOnlyId);
        // Only a response requested with this target can rule out a valid off-page order.
        const missingTarget = activeOrder && !result.data.some(order => order.id === activeOrder) ? activeOrder : undefined;
        setCountsResult({ scope: countsScope, counts: result.counts, missingTarget });
        setOrders(result.data);
      } catch (error) {
        if (controller.signal.aborted || (quiet && lastList.current?.scope === listScope)) return;
        setOrdersError(toUserFacingErrorMessage(error instanceof Error ? error.message : "", "派单列表加载失败，请稍后重试"));
        showToast(toUserFacingErrorMessage(error instanceof Error ? error.message : "", "派单列表加载失败，请稍后重试"), "error");
      } finally {
        fetching = false;
        if (!controller.signal.aborted) setLoadingOrders(false);
      }
    }
    // A detail response already includes this page. Reuse it on close and quick re-open.
    const previous = lastList.current;
    const sameList = previous?.scope === listScope;
    if (sameList) {
      // A cancelled tab change may have left the loading or error state from a different list.
      setLoadingOrders(false);
      setOrdersError(null);
    }
    if (!sameList || previous.revision !== listRevision || previous.unread !== unreadOrderIds ||
        (activeOrder && previous.target !== activeOrder) || Date.now() - previous.time >= 10_000) {
      void fetchOrders(sameList);
    }
    const refreshVisibleOrders = () => {
      if (document.visibilityState === "visible") void fetchOrders(true);
    };
    const timer = window.setInterval(refreshVisibleOrders, 30000);
    const invalidate = () => setListRevision(revision => revision + 1);
    window.addEventListener("dispatchOrdersChanged", invalidate);
    window.addEventListener("dispatchDeliveriesChanged", invalidate);
    document.addEventListener("visibilitychange", refreshVisibleOrders);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("dispatchOrdersChanged", invalidate);
      window.removeEventListener("dispatchDeliveriesChanged", invalidate);
      document.removeEventListener("visibilitychange", refreshVisibleOrders);
    };
  }, [isLoading, router, user?.id, workspaceIdentity, isAdmin, isDesigner, view, activeOrder, listRevision, filter, filterSuffix, page, unreadOrderIds, countsScope, refreshUser]);

  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now() + serverClockOffsetRef.current), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const overlayVisible = !!(selectedOrder || revisionOrder || deliveryOrder || publishOpen || batchOpen || reviewJob);
  useEffect(() => {
    if (!overlayVisible) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [overlayVisible]);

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

  const confirmDelivery = async (order: DispatchOrder) => {
    const orderId = order.id;
    if (confirmingId || receiptPaused) return;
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

  function dismissMissingOrder() {
    const url = new URL(window.location.href);
    clearOrderLink(url.searchParams);
    window.history.replaceState(null, '', url);
  }

  function openOverlay(kind: string, values: Record<string, string>) {
    if (missingOrder) dismissMissingOrder();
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
  const closeOrderDetail = () => {
    setComparisonSelection(null);
    closeOverlay("order", ["order", "files", "message"]);
  };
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

  function chatAction(order: DispatchOrder, label?: string, placement: 'row' | 'icon' | 'detail' = 'row') {
    if (order.userId !== user?.id && !reviewStaff) return null;
    const compact = placement === 'icon';
    const unread = view==='hall' && hallStatus==='resolved' ? 0 : unreadByOrder[order.id] || 0;
    return <Button variant={compact ? 'icon' : unread ? 'accent' : 'secondary'} size={compact ? undefined : placement === 'detail' ? 'standard' : 'compact'} type="button" title={compact ? label : undefined} data-chat={compact || undefined} onClick={event => {
      ticketTrigger.current = event.currentTarget;
      openOverlay("ticket", selectedOrderId === order.id ? { order: order.id, chat: "1", detail: "1" } : { order: order.id, chat: "1" });
    }}>
      {placement !== 'row' && <MessageCircle size={16} aria-hidden/>}
      {unread ? <span className={compact ? dispatchStyle.chatBadge : 'inline-flex items-center gap-1.5'}><span className={compact ? 'sr-only' : undefined}>{order.intervention && label ? label : order.status === "in_progress" ? "订单新消息" : "售后新消息"}</span><UnreadBadge count={unread} /></span> : <span className={compact ? 'sr-only' : undefined}>{label ?? (order.hasAfterSale ? "售后工单" : reviewStaff && order.userId !== user?.id ? "订单工单" : "申请售后工单")}</span>}
    </Button>;
  }

  async function uploadDeliveryFile(order: DispatchOrder, kind: DeliveryKind, event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || busyOrderId || (kind==='psd' && isImageOnly(order.materialTemplate))) return;
    const isImage = kind === "comparison";
    const label = isImage ? "效果图" : "PSD";
    function updateFile(state: DeliveryFile) {
      setDeliveryDrafts(current => ({ ...current, [order.id]: {
        ...(current[order.id]?.requirementsRevision === order.requirementsRevision && current[order.id]),
        requirementsRevision:order.requirementsRevision, [kind]: state,
      } }));
    }
    deliveryClientIds.current.delete(order.id);
    setBusyOrderId(order.id);
    setDeliveryErrors(current => ({ ...current, [order.id]: "" }));
    updateFile({ status: "uploading", name: file.name });
    try {
      if (isImage && (!file.type.startsWith("image/") || !file.size || file.size > MAX_DISPATCH_COMPARISON_BYTES)) throw new Error("请选择 15 MB 内的图片");
      if (!isImage && (!file.name.toLowerCase().endsWith(".psd") || !file.size || file.size > 120 * 1024 * 1024)) throw new Error("请选择 120 MB 内的 PSD 文件");
      const body = new FormData();
      body.append("file", file);
      if (isImage) {
        body.append("folder", DISPATCH_COMPARISON_FOLDER);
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
    if (busyOrderId || !draft || !deliveryReady(order,draft)) return;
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
          requirementsRevision:draft.requirementsRevision,
          comparisonImageUrl: draft.comparison?.value,
          sourceFileKey: isImageOnly(order.materialTemplate) ? undefined : draft.psd?.value,
        }),
      });
      const result = await response.json().catch(() => ({})) as { success?: boolean; message?: string };
      if (response.status === 409) window.dispatchEvent(new Event('dispatchOrdersChanged'));
      if (!response.ok || !result.success) throw new Error(result.message || "提交交付失败");
      if (new URLSearchParams(window.location.search).get("delivery") === order.id) closeDelivery();
      deliveryClientIds.current.delete(order.id);
      setDeliveryDrafts(current => {
        const next = { ...current };
        delete next[order.id];
        return next;
      });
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
    const saved = deliveryDrafts[order.id];
    const stale = saved && saved.requirementsRevision !== order.requirementsRevision;
    const draft = stale ? {} : saved || {};
    const busy = busyOrderId !== null;
    const imageOnly = isImageOnly(order.materialTemplate);
    const ready = deliveryReady(order,draft);
    const kinds: DeliveryKind[] = imageOnly ? ['comparison'] : ['comparison','psd'];
    return <>
      {stale && <p role="alert" className="mt-3 text-sm text-amber-200">买家已更新要求，请核对后重新上传文件。</p>}
      <div className={`mt-4 grid gap-2 ${imageOnly ? '' : 'sm:grid-cols-2'}`}>
        {kinds.map(kind => {
          const asset = draft[kind];
          const image = kind === "comparison";
          const title = image ? "交付效果图" : "PSD 源文件";
          return <div key={kind} className="min-w-0">
            <label className="relative flex min-h-24 cursor-pointer items-center gap-3 rounded-[var(--zm-control-radius)] border border-dashed border-white/20 bg-[var(--dialog-field)] px-3 text-white/75 transition hover:border-violet-300/50 focus-within:ring-2 focus-within:ring-violet-300">
              <input type="file" accept={image ? "image/*" : ".psd,application/octet-stream"} aria-label={"上传" + title} disabled={busy}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-wait" onChange={event => void uploadDeliveryFile(order, kind, event)} />
              {image && asset?.value ? <Image src={asset.value} alt="已上传效果图预览" width={56} height={56} unoptimized className="h-14 w-14 shrink-0 rounded-lg bg-black/20 object-contain" /> :
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-white/[.05]">{image ? <ImageIcon size={16}/> : <Upload size={16}/>}</span>}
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
        {showCancel && <Button variant="secondary" type="button" disabled={busy} onClick={() => closeDelivery()}>取消</Button>}
        <Button variant="primary" type="button" disabled={busy || !ready} onClick={() => void submitHallDelivery(order)}>{sendingDelivery && busyOrderId === order.id ? "提交中…" : order.status === "delivered" ? "提交修改稿" : "提交交付"}</Button>
      </div>
    </>;
  }

  const changeFilters = (next:DispatchFilters) => {
    const url = new URL(window.location.href);
    if (missingOrder) clearOrderLink(url.searchParams);
    writeDispatchFilters(url.searchParams,next);
    url.searchParams.delete('page');
    window.history.replaceState({dispatchOverlay:window.history.state?.dispatchOverlay},'',url);
  };
  const changeGroup = (nextGroup: DispatchOrderGroup | DispatchHallFilter, nextPage = 1) => {
    const params = new URLSearchParams(window.location.search);
    params.set("view", view);
    params.delete('panel');
    params.delete('job');
    const key = view === "hall" ? "status" : "group";
    if (nextGroup === "all") params.delete(key); else params.set(key, nextGroup);
    if (nextPage === 1) params.delete("page"); else params.set("page", String(nextPage));
    clearOrderLink(params);
    window.history.replaceState(null, "", `/dispatch?${params}`);
  };
  const visibleOrders = orders.filter(order => order.id !== detailOnlyId);
  const groups = view==='hall' ? reviewStaff ? deskFilters : artistFilters
    : Object.entries(dispatchGroupLabels) as [DispatchOrderGroup,string][];
  const desk = reviewStaff;
  const moreStatuses = desk ? otherStatuses.filter(([value])=>value!=='in_progress' || filter===value)
    : otherStatuses.filter(([value])=>value==='completed' || value==='cancelled');
  const service = desk && (filter==='aftersale' || filter==='resolved');
  const secondary = view==='hall' && moreStatuses.find(([status])=>status===filter);
  const filterName = reviewing ? '待审核' : filter==='resolved' ? '已解决的售后' : secondary ? secondary[1] : [...groups,...taskFilters].find(([key])=>key===filter)?.[1];
  const setReviewJob = (jobId: string | null) => {
    if (jobId) openOverlay("review", { panel: "reviews", job: jobId });
    else closeOverlay("review", ["panel", "job"]);
  };
  function hallAction(order: DispatchOrder) {
    const job = order.artworkReview;
    if (cancellationPending(order.cancellationHistory)) return <Button variant="secondary" size="compact" onClick={()=>openOrder(order.id)}>取消申请</Button>;
    if (order.intervention) return chatAction(order, '处理留言');
    if (hallStatus==='reply') {
      if (job?.awaitingReply && !job.waitingForBuyer) return <>
        <HallReviewButton job={job} compact open={setReviewJob}/>
        {order.needsBuyerReply && chatAction(order, '回复买家')}
      </>;
      return chatAction(order, '回复买家');
    }
    if (hallStatus==='resolved') return chatAction(order, '查看工单');
    if (job?.status==='review' && reviewing) return <HallReviewButton job={job} open={setReviewJob}/>;
    if (order.manualRevision && order.manualRevision !== 'review' && user && isAssignedDispatchArtist(order, user))
      return artistAction(order);
    if (hasActiveTicket(order)) return <>
      {job && job.status !== 'approved' && job.status !== 'review' && <HallReviewButton job={job} compact open={setReviewJob}/>}
      {chatAction(order, '处理工单')}
    </>;
    if (job?.status==='review') return <HallReviewButton job={job} open={setReviewJob}/>;
    if (job?.status==='failed') return <HallReviewButton job={job} open={setReviewJob}/>;
    if (unreadByOrder[order.id] || order.hasOpenTickets || (order.hasOpenTickets == null && order.hasAfterSale && !order.revisionAwaitingReview))
      return chatAction(order, "处理工单");
    if (job && job.status !== "approved") return <HallReviewButton job={job} open={setReviewJob}/>;
    if (user && isAssignedDispatchArtist(order, user) && order.status === 'in_progress' && !order.managedProduction)
      return deliveryButton(order);
    return deliveryFilesButton(order) ?? <Button variant="secondary" size="compact" type="button" onClick={()=>openOrder(order.id)}>查看详情</Button>;
  }

  function deliveryButton(order: DispatchOrder) {
    return <Button variant="accent" size="compact" aria-label={`提交交付 ${order.orderNumber}`} onClick={()=>openOverlay('delivery',{delivery:order.id})}>交付</Button>;
  }

  function artistAction(order: DispatchOrder) {
    const detail = (label: string) => <Button variant="secondary" size="compact" type="button" onClick={()=>openOrder(order.id)}>{label}</Button>;
    if (!user || !isAssignedDispatchArtist(order, user)) return detail('查看需求');
    if (order.intervention) return detail('查看详情');
    if (order.manualRevision) return detail(order.manualRevision==='review' ? '稿件待审' : order.manualRevision==='processing' && order.deliveredAt ? '修稿中' : '查看制作任务');
    if (order.status === 'in_progress' && !order.managedProduction) return deliveryButton(order);
    return deliveryFilesButton(order) ?? detail('查看详情');
  }

  if (isLoading || !user?.id) {
    return <><Navbar /><main className="mx-auto max-w-5xl px-4 py-16 text-sm text-white/45">派单加载中…</main></>;
  }

  return (
    <>
      <Navbar alertHost={!filterSuffix && filter==='all' ? alertHost : null} alertView={view} />
      <Sidebar activeTab={desk ? null : 'dispatch'} />
      <main onKeyDown={cycleDialogFocus} className={`${controls.scope} ${dispatchStyle.workspace}`}>
        <div className={getDispatchOrderListClassName()}>
          <div className={dispatchStyle.toolbar}>
            <h1>{desk ? DISPATCH_REVIEW_TITLE : DISPATCH_TITLE}</h1>
            {view === "hall" && (desk ? <DispatchAutoClaimSwitch/> : <span className="text-xs text-white/55">{DISPATCH_HALL_HINT}</span>)}
            <div className={`${controls.filters} ${dispatchStyle.filters}`}>
              <DispatchOrderFilters key={view} value={filters} staff={desk} completed={filter==="completed"} onChange={changeFilters}/>
              {view==='hall' && <div className={dispatchStyle.more} data-active={!!secondary}>
                <WorkspaceSelect label="更多订单状态" value={secondary ? secondary[0] : ''}
                  options={[{value:'',label:'更多状态',disabled:true},...moreStatuses
                    .map(([value,name])=>({value,label:counts?.[value] ? `${name} ${counts[value]}` : name}))]}
                  onChange={value=>{ const next=otherStatuses.find(([status])=>status===value); if (next) changeGroup(next[0]); }}/>
              </div>}
            </div>
            {view === 'mine' && <div className={dispatchStyle.publishActions}>
              <Button variant="primary" type="button" onClick={()=>openOverlay("publish",{compose:"1"})}><Plus size={16}/>发布需求</Button>
            </div>}
          </div>
          <div ref={setAlertHost}/>
          {view === 'mine' && (searchParams.get('phoneNotify') === '1'
            ? <DispatchPushSettings key={'setup:'+user.id} accountId={user.id} placement="setup" dismiss={()=>closeOverlay('phoneNotify',['phoneNotify'])}/>
            : notifyBuyer === user.id && <DispatchPushSettings key={user.id} accountId={user.id} placement="order" dismiss={()=>setNotifyBuyer(undefined)}/>)}
          {missingOrder && <div role="alert" className="mb-2 flex items-center justify-between gap-2 border-b border-white/10 pb-2 text-sm text-amber-200">
            订单不存在或当前账号无权查看
            <CloseButton aria-label="关闭订单提示" onClick={dismissMissingOrder}/>
          </div>}
          <section data-desk={desk} className={dispatchStyle.list} aria-label={desk ? DISPATCH_REVIEW_TITLE : DISPATCH_TITLE}>
            <div className={dispatchStyle.tabRow}>
            <div role="group" aria-label={view==="hall" ? "大厅订单状态" : "订单状态"} className={dispatchStyle.tabs}>
              {groups.map(([key,label])=><Button key={key} type="button" aria-pressed={filter===key || (service && key==='aftersale')} onClick={()=>changeGroup(key)}>
                {label}{!!counts?.[key] && <span>{counts[key]}</span>}
              </Button>)}
            </div>
            {desk && <div className={dispatchStyle.tasks} role="group" aria-label="订单提醒">
              {taskFilters.map(([key,label])=><Button key={key} type="button" aria-pressed={filter===key} data-active={!!counts?.[key]}
                onClick={()=>changeGroup(filter===key ? 'all' : key)}>{label}{!!counts?.[key] && ` ${counts[key]}`}</Button>)}
            </div>}
            </div>
            {service && <div className={dispatchStyle.service} role="group" aria-label="售后进度筛选">
              {serviceFilters.map(([key,name])=><Button variant="segment" key={key} type="button" aria-pressed={filter===key} onClick={()=>changeGroup(key)}>{name}{!!counts?.[key] && ` ${counts[key]}`}</Button>)}
            </div>}
            {loadingOrders ? <p role="status" className={dispatchStyle.empty}>正在加载订单…</p> : ordersError ?
              <div role="alert" className={dispatchStyle.empty}>{ordersError}<Button variant="secondary" type="button" onClick={refreshOrders}>重新加载</Button></div> :
              !visibleOrders.length ? <div className={dispatchStyle.empty}>
                {filterSuffix ? "没有符合筛选条件的订单" : filter!=="all" ? `暂无${filterName ?? "符合条件的"}订单` : "暂无订单"}
                {filterSuffix && filter!=='all' && !!counts?.all && groups.length>1 && <Button type="button" variant="secondary" onClick={()=>changeGroup('all')}>全部订单中查看 {counts.all} 条</Button>}
                {filterSuffix ? <Button type="button" variant="secondary" onClick={()=>changeFilters({q:"",from:"",to:"",by:"order"})}>清除筛选</Button> :
                  filter!=="all" && groups.length>1 && <Button type="button" variant="secondary" onClick={()=>changeGroup("all")}>查看全部订单</Button>}
              </div> : <div>
                <div className={dispatchStyle.columns} aria-hidden>
                  <span>订单</span>{desk && <span>账号</span>}
                  <span>{!desk ? '进度' : service ? '售后进度' : hallStatus==='reply' ? '沟通状态' : '客户要求'}</span><span>下单时效</span><span>操作</span>
                </div>
                {visibleOrders.map((order,index)=>{
                  const staff = desk;
                  const delivered = order.status==="completed" || order.status==="delivered";
                  const deliveryDate = order.deliveredAt && (filters.from ? filters.by==="delivery" : !desk || hallStatus==='completed');
                  const openRow = () => {
                    if (cancellationPending(order.cancellationHistory)) return openOrder(order.id);
                    if (order.intervention && (staff || order.userId === user.id)) return openOverlay('ticket',{order:order.id,chat:'1'});
                    if (staff && hallStatus==='reply' && order.artworkReview?.awaitingReply && !order.artworkReview.waitingForBuyer) return setReviewJob(order.artworkReview.id);
                    if (staff && (hallStatus==='reply' || service)) return openOverlay('ticket',{order:order.id,chat:'1'});
                    if (staff && ((reviewing && order.artworkReview?.status==='review') || order.artworkReview?.status==='failed')) return setReviewJob(order.artworkReview.id);
                    if (staff && hasActiveTicket(order)) return openOverlay('ticket',{order:order.id,chat:'1'});
                    openOrder(order.id);
                  };
                  const date = deliveryDate ? order.deliveredAt! : order.createdAt;
                  const imageOnly = isImageOnly(order.materialTemplate);
                  const format = imageOnly ? '仅高清成稿' : `${formatLabel(activeMaterialFields(order).material)} · PSD`;
                  return <article key={order.id} className={dispatchStyle.row}
                    onClick={event=>{if(!(event.target as Element).closest("a,button,input,textarea,select,label,dialog,[role=menu]")) openRow();}}>
                    <div className={`${dispatchStyle.identity} ${getDispatchCardContentClassName()}`}>
                      <Button type="button" className={dispatchStyle.thumb} aria-label={`查看需求原图 ${order.title}`} onClick={()=>openImagePreview(order.sourceImageUrl,order.title)}>
                        <NearViewport eager={index<2}><DispatchThumbnail original={order.sourceImageUrl} preview={order.sourceThumbnailUrl} alt={`${order.title}主图`}
                          loading={index<2 ? "eager":"lazy"} className="absolute inset-0 size-full object-contain"/></NearViewport>
                      </Button>
                      <div className="min-w-0 flex-1">
                        <h2><Button type="button" aria-expanded={order.id===selectedOrderId} aria-controls={`dispatch-order-details-${order.id}`} title={order.title} onClick={()=>openOrder(order.id)}>{order.title}</Button></h2>
                        <OrderNumber compact orderNumber={order.orderNumber} onCopy={copyOrderNumber}/>
                        <time dateTime={date} title={formatDate(date)}>{deliveryDate ? "交付" : "下单"} {Number.isFinite(dispatchTimestamp(date)) ? dispatchDay(dispatchTimestamp(date)) : formatDate(date)}</time>
                      </div>
                    </div>
                    {staff && <div className={dispatchStyle.people}>
                      <BuyerBadge order={order}/>
                      <DeliveryCredit order={order} history={hallStatus==='completed' || hallStatus==='resolved' || (delivered && !hasActiveTicket(order))}/>
                    </div>}
                    <div className={dispatchStyle.summary}>
                      {(order.intervention || (!(staff && (service || (order.artworkReview && order.artworkReview.status!=="approved") || hasActiveTicket(order))) && !order.ticketProgress)) &&
                        <DispatchStatusBadge status={order.status} intervention={order.intervention} progress={order.productionProgress} afterSale={order.hasOpenTickets ?? order.hasAfterSale} revisionAwaitingReview={order.revisionAwaitingReview}/>}
                      {cancellationPending(order.cancellationHistory) && <span className="text-xs text-amber-200">申请取消</span>}
                      {staff && !order.intervention && hallStatus!=='resolved' && !!unreadByOrder[order.id] && <UnreadBadge count={unreadByOrder[order.id]} variant="text"/>}
                      {!staff && order.note && <small className="ml-2 text-xs text-white/60">{format} · {latestHollow(order) ? '镂空' : '实底'}</small>}
                      {staff && hallStatus==='resolved' ? <>
                        <span>{order.resolvedTicketNo ? `工单 #${order.resolvedTicketNo} 已解决` : '售后已解决'}</span>
                        {(order.resolvedTicketCount ?? 0)>1 && <span> · 共 {order.resolvedTicketCount} 张已解决</span>}
                        {hasActiveTicket(order) && <p>{order.intervention ? '另有工单未结' : '另有工单处理中'}</p>}
                      </> : (staff || order.ticketProgress) && hasActiveTicket(order) ? <TicketProgress order={order} now={clockNow} staff={!!staff}/> :
                        <p className={dispatchStyle.brief} title={order.note || undefined}>{order.note || <>{format} · {latestHollow(order) ? "镂空" : "实底"}</>}</p>}
                    </div>
                    <OrderTiming order={order} now={clockNow}/>
                    <div className={dispatchStyle.actions}>
                      {staff && hallAction(order)}
                      {view==='hall' && !staff && artistAction(order)}
                      {view==="mine" && order.status==="in_progress" && chatAction(order,"订单沟通",'icon')}
                      {view==="mine" && !delivered && <Button variant="secondary" size="compact" type="button" onClick={()=>openOrder(order.id)}>{order.status==="cancelled" ? "查看详情" : "查看进度"}</Button>}
                      {view==="mine" && delivered && order.userId===user.id && <>
                        {chatAction(order,order.hasAfterSale ? '售后工单' : '申请售后','icon')}
                        <Button type="button" variant="accent" size="compact" aria-label={pendingRevision(order) ? '查看上次交付' : order.status==="completed" ? "下载文件" : order.comparisonImageUrl ? "查看交付效果图和原图对比" : "查看交付文件"}
                          onClick={()=>openOrder(order.id)}>{pendingRevision(order) ? '查看上次交付' : order.status==="completed" ? "下载文件" : order.revisionAwaitingReview ? "查看修改稿" : "查看交付"}</Button>
                      </>}
                    </div>
                  </article>;
                })}
              </div>}
          </section>
        </div>
        {!loadingOrders && !ordersError && ((pages ?? 1) > 1 || page > 1 || hasMore) && <Pagination label="订单分页" page={page} pages={pages} hasNext={pages ? page < pages : hasMore} onPage={next => changeGroup(filter, next)}/>}

        {selectedOrder && <FormDialog id={`dispatch-order-details-${selectedOrder.id}`} titleId="dispatch-order-detail-title" close={closeOrderDetail}
          className={`${modal.panel} ${modal.workspace} ${dispatchStyle.detail} w-[calc(100%-1.5rem)] max-w-4xl`}>
            <header className="flex shrink-0 items-center gap-3 border-b border-white/10 px-[var(--dialog-inset)] py-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h2 id="dispatch-order-detail-title" title={selectedOrder.title} className="truncate text-base font-semibold text-white sm:text-lg">{selectedOrder.title}</h2>
                  <DispatchStatusBadge status={selectedOrder.status} intervention={selectedOrder.intervention} progress={selectedOrder.productionProgress} revisionAwaitingReview={selectedOrder.revisionAwaitingReview} afterSale={selectedOrder.hasOpenTickets ?? selectedOrder.hasAfterSale} />
                </div>
                <div className="mt-1 text-xs text-white/55">{reviewDelivery && selectedOrder.deliveredAt && (deliveryVersion > 0 || awaitingRevision) ? `${latestLabel}于 ${formatDate(selectedOrder.deliveredAt)}` : selectedOrder.confirmedAt ? `收货于 ${formatDate(selectedOrder.confirmedAt)}` : selectedOrder.deliveredAt ? `交付于 ${formatDate(selectedOrder.deliveredAt)}` : `发布于 ${formatDate(selectedOrder.createdAt)}`}</div>
              </div>
              <CloseButton aria-label="关闭订单详情" title="关闭订单详情" onClick={closeOrderDetail} />
            </header>
            <div className={`${modal.body} ${dispatchStyle.detailBody}`}>
            {selectedOrderIsMine && !selectedOrder.intervention && <DispatchRequirements key={selectedOrder.id + '-requirements'} order={selectedOrder} images={sourceImages} />}
            {((reviewStaff && view === 'hall') || !!selectedOrder.ticketProgress) && <TicketProgress order={selectedOrder} now={clockNow} staff={!!reviewStaff && view==='hall'}/>}
            {compareImages && earlierVersions.some(v => v.comparisonImageUrl) && <label className={dispatchStyle.compareSource}>
              左侧对照
              <WorkspaceSelect label="左侧对照" value={String(previousImage ? previousVersionIndex : -1)}
                onChange={value => setComparisonSelection({orderId:selectedOrder.id, version:Number(value)})}
                options={[{value:"-1", label:"需求原图"}, ...earlierVersions.flatMap((v, i) => v.comparisonImageUrl ? [{
                  value:String(i), label:deliveryTitle(v.version ?? i) + (v.deliveredAt ? ` · ${formatDate(v.deliveredAt)}` : ""),
                }] : [])]} />
            </label>}
            <div className={compareImages ? "grid grid-cols-2 gap-2 sm:gap-3" : "grid grid-cols-1"}>
              <div className="min-w-0">
                <OrderImage effect={Boolean(previousImage)} url={previousImage || sourceImages[sourceIndex]} preview={previousImage ? deliveryThumbnail(previousImage) : selectedOrder.sourcePreviewUrls?.[sourceIndex] ?? (sourceIndex === 0 ? selectedOrder.sourceThumbnailUrl : undefined)} label={previousImage ? previousTitle : sourceLabel} onView={openImagePreview}
                  caption={previousImage ? `历史 · ${deliveryTitle(previousVersion)}` : undefined}
                  onDownload={previousImage && fileAccess !== "original" ? undefined : () => downloadOrderImage(previousImage || sourceImages[sourceIndex], `dispatch-${selectedOrder.orderNumber}-${previousImage ? "version-" + (previousVersion + 1) : "reference-" + (sourceIndex + 1)}`)} />
                {!previousImage && sourceImages.length > 1 && <div role="group" aria-label="选择需求原图" className="mt-2 flex flex-wrap gap-1.5">
                  {sourceImages.map((url, index) => <Button key={url} type="button" aria-label={`切换到需求原图 ${index + 1}`} aria-pressed={sourceIndex === index}
                    onClick={() => setSourceSelection({ orderId: selectedOrder.id, url })} className={`relative h-10 w-10 overflow-hidden rounded-md border-2 ${sourceIndex === index ? "border-cyan-200" : "border-white/15"}`}>
                    <Image src={url} alt="" fill unoptimized sizes="40px" className="object-cover" />
                  </Button>)}
                </div>}
              </div>
              {compareImages && effectUrl && <div className="min-w-0">
                <OrderImage effect url={effectUrl}
                  label={awaitingRevision ? `上次交付 · ${deliveryTitle(deliveryVersion)}效果图` : inheritedImage ? "沿用上一版效果图" : deliveryVersion ? `第 ${deliveryVersion} 次修改效果图` : "交付效果图"}
                  caption={<>
                    <strong className={awaitingRevision ? 'text-amber-200' : 'text-emerald-200'}>{latestLabel}</strong>
                    {deliveryVersion > 0 && <span className="whitespace-nowrap"> · {deliveryTitle(deliveryVersion)}</span>}
                    {latestDelivery?.ticketNo && <span className="whitespace-nowrap"> · 工单 #{latestDelivery.ticketNo}</span>}
                    {inheritedImage && <span className="block">沿用上一版效果图</span>}
                  </>}
                  onView={openImagePreview} onDownload={fileAccess !== "original" ? undefined : () => downloadOrderImage(effectUrl, `dispatch-${selectedOrder.orderNumber}-version-${deliveryVersion + 1}`)} />
                {deliveryHollow && <DispatchDeliveryComparison key={deliveryVersion} hollow source={sourceImages[sourceIndex]}
                  sourcePreview={selectedOrder.sourcePreviewUrls?.[sourceIndex]} effect={effectUrl} version={deliveryVersion} />}
              </div>}

            </div>
              <OrderInformation key={selectedOrder.id + '-information'}>
                <div className="space-y-2">
                  <OrderNumber orderNumber={selectedOrder.orderNumber} onCopy={(value) => void copyOrderNumber(value)} />
                <dl className={dispatchStyle.facts}>
                  {reviewStaff && <div><dt>下单用户</dt><dd><BuyerBadge order={selectedOrder}/></dd></div>}
                  <div><dt>{selectedOrder.afterSaleAssignment || selectedOrder.afterSaleOnly ? '售后画师' : '画师'}</dt><dd><DesignerBadge order={selectedOrder}/></dd></div>
                  {reviewStaff && selectedOrder.deliveryVersions?.at(-1)?.submittedBy && <div><dt>最近交稿</dt><dd><DispatchAccount profile={selectedOrder.deliveryVersions.at(-1)!.submittedBy!}/></dd></div>}
                  {isImageOnly(selectedOrder.materialTemplate) ? <div><dt>交付内容</dt><dd>仅高清成稿</dd></div> :
                    <div><dt>{orderFormats.some(name => name === selectedOrder.material) || selectedOrder.material==='自定义' ? "PSD 模板" : "手机壳材质"}</dt><dd className="[overflow-wrap:anywhere]">{selectedMaterial?.customMaterial || formatLabel(selectedOrder.material)}</dd></div>}
                  <div><dt>期望交付</dt><dd><DeliveryTimeBadge hours={selectedOrder.deliveryHours} /></dd></div>
                  {selectedOrder.status === "pending_assignment" && <div><dt>接单进度</dt><dd><span className="text-amber-100">{formatDispatchWaitTime(selectedOrder.createdAt, clockNow)}</span></dd></div>}
                  <div><dt>{reviewDelivery ? '交付工艺' : '工艺'}</dt><dd>{deliveryHollow ? '镂空' : '实底'}
                    {deliveryHollow !== selectedOrder.hollow && `（下单时为${selectedOrder.hollow ? '镂空' : '实底'}）`}</dd></div>
                </dl>

                {desk && <AdminArtistUsage orderId={selectedOrder.id}/>}
                <DispatchMaterialTemplate key={selectedOrder.requirementsRevision} images={sourceImages} material={selectedOrder.material} value={selectedOrder.materialTemplate} orderId={selectedOrder.id}
                  allowDownload={reviewStaff || selectedOrderIsMine || selectedOrderIsClaimedByMe} onPreview={openImagePreview} />
                  {selectedOrder.hollow && (selectedOrder.hollowDetails || !!selectedOrder.hollowAttachments?.length) ? <div className={dispatchStyle.note}><h3>下单时的镂空说明</h3>{selectedOrder.hollowDetails && <p>{selectedOrder.hollowDetails}</p>}{selectedOrder.hollowAttachments?.length ? <div className="mt-2 flex flex-wrap gap-2"><DispatchThumbnails files={selectedOrder.hollowAttachments} onPreview={openImagePreview} /></div> : null}</div> : null}

                {(selectedOrder.note || selectedOrder.noteAttachments?.length) ? <div className={dispatchStyle.note}><h3>需求备注</h3><p>{selectedOrder.note}</p>{selectedOrder.noteAttachments?.length ? <div className="mt-2 flex flex-wrap gap-2"><DispatchThumbnails files={selectedOrder.noteAttachments} onPreview={openImagePreview} /></div> : null}</div> : null}
                </div>
              </OrderInformation>
            {!selectedOrder.intervention && (isDesigner || isAdmin) && selectedOrder.status === "in_progress" && selectedOrderIsClaimedByMe &&
              <DispatchReleaseOrder key={selectedOrder.id+'-release'} id={selectedOrder.id} onReleased={() => {
                closeOrderDetail(); window.dispatchEvent(new Event("dispatchOrdersChanged"));
              }} />}
            {(selectedOrderIsMine || isAdmin) && <DispatchCancellationReview key={selectedOrder.id + '-review'} id={selectedOrder.id}
              history={selectedOrder.cancellationHistory} active={selectedOrder.status === 'in_progress' && !selectedOrder.deliveredAt && !selectedOrder.confirmedAt}
              buyer={!!selectedOrderIsMine} staff={desk} onChanged={()=>{void refreshUser();window.dispatchEvent(new Event('dispatchOrdersChanged'));}} />}
            {selectedOrder.status === "pending_assignment" && selectedOrderIsMine && !selectedOrder.designerName && !selectedOrder.designerUserId &&
              <DispatchCancelOrder key={selectedOrder.id} id={selectedOrder.id} onChanged={cancelled => {
                if (cancelled) {
                  setOrders(current => current.map(order => order.id === selectedOrder.id ? {...order, status:"cancelled"} : order));
                  void refreshUser();
                }
                window.dispatchEvent(new Event("dispatchOrdersChanged"));
              }} />}
            {!selectedOrder.intervention && !selectedOrder.managedProduction && selectedOrder.status === "in_progress" && selectedOrderIsClaimedByMe ? <section className="mt-4 border-t border-white/[0.08] pt-4"><div className="flex items-center justify-between gap-3"><div><h3 className="text-sm font-semibold text-white/82">交付文件</h3></div></div>{deliveryControls(selectedOrder)}</section> : null}

            {!selectedOrder.intervention && selectedOrder.manualRevision && selectedOrderIsClaimedByMe &&
              <DispatchManualRevision key={selectedOrder.id+'-manual-'+selectedOrder.requirementsRevision} orderId={selectedOrder.id} status={selectedOrder.manualRevision} onSubmitted={refreshOrders} />}
            {fileAccess && <section className={dispatchStyle.deliveryTools} aria-label="交付文件与状态">
              <div className="min-w-0 text-xs leading-5 text-white/65">
                {awaitingRevision && <p className="text-amber-200">本次修改尚未交付</p>}
                {selectedOrderIsClaimedByMe && selectedOrder.status === 'delivered' && !awaitingRevision && !selectedOrder.hasOpenTickets && <p>等待买家确认收货</p>}
                {latestPsd ? (fileAccess === 'preview' ? '确认收货后可下载 PSD 源文件' : `${latestLabel} · PSD 源文件`) :
                  !selectedOrderIsClaimedByMe || selectedOrder.status !== 'delivered' ? '已交付效果图' : null}
              </div>
              {latestPsd &&
              <DispatchPsdPreview key={`${selectedOrder.id}-${selectedOrder.revisionCount ?? 0}-${selectedOrder.deliveredAt ?? ""}`}
                endpoint={`/api/dispatch/orders/${encodeURIComponent(selectedOrder.id)}/psd-preview${versionQuery}`}>
                {fileAccess === "original" && <FileAction action="psd" compact href={`/api/dispatch/orders/${selectedOrder.id}/source${versionQuery}`} />}
              </DispatchPsdPreview>}
              {!selectedOrder.intervention && reviewDelivery && selectedOrder.allowMarketListing !== false && selectedOrderIsClaimedByMe && !selectedOrder.revisionInProgress &&
                <DispatchMarketSubmission key={selectedOrder.id + "-" + selectedOrder.revisionCount} orderId={selectedOrder.id}
                  orderTitle={selectedOrder.title} version={selectedOrder.revisionCount ?? 0} confirmed={selectedOrder.status === "completed"} />}
            </section>}
            <nav aria-label="本单操作与记录" className={dispatchStyle.recordNav}>
              {fileAccess && !!selectedOrder.deliveryVersions?.length && <Button variant="secondary" type="button" aria-label={`交付记录 ${selectedOrder.deliveryVersions.length} 版`} title="交付记录" aria-expanded={showDeliveryHistory}
                onClick={() => {
                  const url = new URL(window.location.href);
                  if (showDeliveryHistory) url.searchParams.delete("files");
                  else url.searchParams.set("files", "1");
                  window.history.replaceState({ dispatchOverlay: window.history.state?.dispatchOverlay }, "", url);
                }}><History size={16}/><span>{selectedOrder.deliveryVersions.length} 版</span></Button>}
              {reviewStaff && view === "hall" && !selectedOrder.intervention && selectedOrder.artworkReview && <HallReviewButton records job={selectedOrder.artworkReview} open={setReviewJob}/>}
              {selectedOrder.status === "in_progress" && chatAction(selectedOrder,selectedOrder.intervention && !selectedOrderIsMine ? "处理留言" : "订单沟通",'detail')}
              {reviewDelivery && chatAction(selectedOrder, !selectedOrderIsMine && selectedOrder.intervention ? "处理留言" : !selectedOrderIsMine && selectedOrder.hasAfterSale ? "买家工单" : undefined,'detail')}
                  {fileAccess && selectedOrderIsMine && selectedOrder.status === "delivered" &&
                    <Button variant="primary" type="button" disabled={Boolean(confirmingId) || selectedOrder.intervention || selectedOrder.revisionInProgress || selectedOrder.hasOpenTickets} onClick={() => setReceiptOrder(selectedOrder)}>{selectedOrder.intervention ? "已暂停" : selectedOrder.revisionInProgress ? "修稿处理中" : selectedOrder.hasOpenTickets ? "工单处理中" : "确认收货"}</Button>}
            </nav>
            {showDeliveryHistory && fileAccess && !!selectedOrder.deliveryVersions?.length && <section aria-label="交付版本记录" className="mt-3 border-t border-white/10">
              <ol className="divide-y divide-white/10">{[...selectedOrder.deliveryVersions].reverse().map((row,index,rows) => {
                const title = deliveryTitle(row.version);
                const inherited = !!row.comparisonImageUrl && row.comparisonImageUrl === rows[index+1]?.comparisonImageUrl;
                const showHistoricalPsd = index > 0 && row.hasSourceFile && !isImageOnly(selectedOrder.materialTemplate);
                const base = "/api/dispatch/orders/" + encodeURIComponent(selectedOrder.id);
                const query = "?version=" + row.version;
                return <li key={row.version} aria-current={index === 0 ? 'true' : undefined} className="flex flex-wrap items-center gap-x-1 gap-y-1 py-2 text-xs">
                  <div className="flex min-w-0 basis-full flex-wrap items-baseline gap-x-2 gap-y-1 leading-5 md:flex-1">
                    <span className={index ? 'text-white/50' : awaitingRevision ? 'text-amber-200' : 'text-emerald-200'}>{index ? '历史' : latestLabel}</span>
                    <strong>{title}</strong>{row.ticketNo && <span>工单 #{row.ticketNo}</span>}
                    {row.handEdited && <span>手改稿</span>}
                    {row.submittedBy && <DispatchAccount profile={row.submittedBy} compact/>}
                    <span>{(row.hollow ?? selectedOrder.hollow) ? '镂空' : '实底'}</span>
                    {inherited && <span className="text-white/65">沿用上一版效果图</span>}
                    {row.deliveredAt && <time className="text-white/55">{formatDate(row.deliveredAt)}</time>}
                  </div>
                  {row.comparisonImageUrl && <DispatchDeliveryComparison iconOnly hollow={row.hollow ?? selectedOrder.hollow} source={sourceImages[sourceIndex]}
                    sourcePreview={selectedOrder.sourcePreviewUrls?.[sourceIndex]} effect={row.comparisonImageUrl} version={row.version} />}
                  {row.comparisonImageUrl && <FileAction action="view" compact onClick={() => openImagePreview(row.comparisonImageUrl!, title+"效果图")} />}
                  {row.comparisonImageUrl && fileAccess === "original" && <FileAction action="effect" compact onClick={() => void downloadOrderImage(row.comparisonImageUrl!, selectedOrder.orderNumber+"-"+title)} />}
                  {showHistoricalPsd && <DispatchPsdPreview endpoint={base+"/psd-preview"+query} compact>
                    {fileAccess === "original" && <FileAction action="psd" compact href={base+"/source"+query} />}
                  </DispatchPsdPreview>}
                </li>;
              })}</ol>
            </section>}
            </div>
          </FormDialog>}

        {receiptOrder && <FormDialog titleId="dispatch-receipt-title" close={() => { if (!confirmingId) setReceiptOrder(null); }}
          className={`${modal.panel} ${modal.workspace} w-[calc(100%-2rem)] max-w-sm`}>
          <header className={modal.header}><h2 id="dispatch-receipt-title">确认收货？</h2></header>
          <div className={modal.body + " space-y-2 px-[var(--dialog-inset)] pb-4 text-sm"}>
            <p className="break-words font-medium">{receiptOrder.title} · {receiptOrder.revisionCount ? `第 ${receiptOrder.revisionCount} 次返稿` : "首次交付"}</p>
            {receiptPaused ? <p role="alert" className="leading-6 text-amber-200">订单已暂停，暂不能确认收货。</p>
              : <p className="leading-6 text-white/65">收货后可下载交付原件，仍可申请售后。</p>}
          </div>
          <footer className={modal.footer + " justify-end"}>
            <Button variant="secondary" type="button" autoFocus disabled={!!confirmingId} onClick={() => setReceiptOrder(null)}>暂不收货</Button>
            <Button variant="primary" type="button" disabled={!!confirmingId || receiptPaused} onClick={() => void confirmDelivery(receiptOrder)}>{confirmingId ? "提交中…" : "确认收货"}</Button>
          </footer>
        </FormDialog>}

        {/* Keep the draft, but stop the underlying ticket's polling and read receipts during review. */}
        {revisionOrder && <Activity mode={reviewJob ? 'hidden' : 'visible'}>
          <DispatchAfterSaleDialog onReview={desk ? setReviewJob : undefined} key={`${view}:${revisionOrder.id}`} order={revisionOrder}
            selfDesk={desk && revisionOrder.userId===user.id && ['delivered','completed'].includes(revisionOrder.status)}
            initialTab={!desk || revisionOrder.intervention || hallStatus==='reply' || searchParams.get('message') ? 'chat'
              : hallStatus==='resolved' ? 'progress' : hasActiveTicket(revisionOrder) ? 'ticket' : 'chat'}
            preferResolved={service && hallStatus==='resolved' && !searchParams.get('message')}
            messageId={linkedChat && linkedOrder === revisionOrder.id ? searchParams.get("message") : null}
            onMessagesRendered={markRendered} close={closeTicket} upload={uploadImage}
            onSent={() => {
              if (revisionOrder.status !== 'in_progress') setOrders(items => items.map(item => item.id === revisionOrder.id ? { ...item, hasAfterSale: true, revisionAwaitingReview: revisionOrder.userId === user?.id ? false : item.revisionAwaitingReview } : item));
              window.dispatchEvent(new Event("dispatchOrdersChanged"));
            }} />
        </Activity>}

        {deliveryOrder && <FormDialog titleId="dispatch-delivery-title" close={() => { if (busyOrderId !== deliveryOrder.id) closeDelivery(); }}
          className={`${modal.panel} ${modal.workspace} ${dispatchStyle.delivery} w-[calc(100%-1.5rem)] max-w-lg p-0`}>
            <FormDialogHeader titleId="dispatch-delivery-title" title={`${deliveryOrder.status === 'delivered' ? '提交修改稿' : '提交交付'} · ${deliveryOrder.title}`}
              closeLabel="关闭交付窗口" disabled={busyOrderId === deliveryOrder.id} close={() => closeDelivery()}/>
            <div className="px-[var(--dialog-inset)] pb-4">{deliveryControls(deliveryOrder, true)}</div>
          </FormDialog>}

        {reviewJob && (!linkedOrder || !loadingOrders) && <ArtworkReviewDialog key={`review:${user.id}`} jobId={reviewJob} orders={orders} loadingOrders={loadingOrders} listRevision={listRevision}
          continuous={desk && (hallStatus==='artwork' || hallStatus==='all') && !linkedOrder && !linkedChat && !deliveryOrderId && !showDeliveryHistory && !searchParams.has('message')}
          now={clockNow} upload={uploadImage} close={() => setReviewJob(null)} />}
        {imagePreview && <FeedbackImagePreview image={imagePreview} zoomable closeLabel="关闭图片预览" close={() => setImagePreview(null)} />}

        {batchOpen && <DispatchGalleryPicker retries={batchRetries} close={()=>closeOverlay('batch',['batch'])}/>}
        {view === 'mine' && <DispatchPublishDialog key={user.id} open={!!publishOpen} close={closePublish} onPublished={()=>setNotifyBuyer(user.id)}
          initialImage={searchParams.get('image')} initialName={searchParams.get('name')} upload={uploadImage}/>}
      </main>
    </>
  );
}

export default function DispatchPage() {
  return <Suspense fallback={<><Navbar /><main className="mx-auto max-w-5xl px-4 py-16 text-sm text-white/45">派单加载中…</main></>}><DispatchPageContent /></Suspense>;
}
