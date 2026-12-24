"use client";

import FileAction from "@/components/ui/FileAction";
import CloseButton from "@/components/ui/CloseButton";
import DispatchReviewerHistory from "./DispatchReviewerHistory";
import DispatchReviewerControl from "@/components/DispatchReviewerControl";
import type { ReviewOwnership } from "@/lib/dispatchReviewer";
import DispatchArtistPicker, {type ArtistAssignment} from "./DispatchArtistPicker";
import Button from "@/components/ui/Button";
import { useEffect, useRef, useState } from "react";
import type { HallStatus } from "@/lib/dispatchPermissions";
import { dispatchTimestamp } from "@/lib/dispatchCardState";
import { getDispatchGroup } from "@/lib/dispatchOrderGroup";
import { formatLabel, isImageOnly, type MaterialTemplate } from "@/lib/dispatchTemplates";
import DiamondAmount from "@/components/DiamondAmount";
import AdminArtworkReviews from "./AdminArtworkReviews";
import DispatchAccount, { type DispatchProfile } from "./DispatchAccount";
import DispatchAfterSaleDialog from "./DispatchAfterSaleDialog";
import { DispatchThumbnails } from "./DispatchImageField";
import { marketSubmissionLabels } from "./DispatchMarketSubmission";
import DispatchMaterialTemplate from "./DispatchMaterialTemplate";
import { DispatchPsdPreview } from "./DispatchReviewPsdPreview";
import FeedbackImagePreview from "./FeedbackImagePreview";
import OrderNumber, { copyOrderNumber } from "./OrderNumber";
import DispatchEffectThumbnail from "./DispatchEffectThumbnail";
import styles from "./AdminDispatchRecord.module.css";
import modal from "./FormDialog.module.css";


export const statusLabels: Record<HallStatus, string> = { all: "全部", pending_assignment: "待接单", in_progress: "制作中", delivered: "待确认", aftersale: "售后中", completed: "已完成", cancelled: "已取消" };

type ImageFile = { url: string; name: string };
type Payment = { paidCents: number; savedCents: number; listCents: number; ordinaryCents: number; vipCents: number; refundCents: number };
export type AdminOrder = ArtistAssignment & {
  id: string; title: string; orderNumber: string; userId: string; buyerName: string; designerName: string | null; designerUserId: string | null;
  assignmentVersion: number | null; assignmentArtist?: DispatchProfile | null; buyerAccount?: DispatchProfile; designerAccount?: DispatchProfile;
  reviewOwnership?:ReviewOwnership;
  canAssign?: boolean; status: Exclude<HallStatus, "all" | "aftersale">; deliveryHours: number;
  marketSubmissions?: {title:string; status:string; version:number|null; artist:string|null; rejectionReason:string|null}[];
  payment: Payment | null; reviewJobId?: string | null; hasAfterSale: boolean; hasOpenTickets?: boolean; revisionAwaitingReview: boolean;
  revisionCount: number; createdAt: string; deliveredAt: string | null; confirmedAt: string | null;
  sourceImageUrl: string; sourcePreviewUrls?: (string | null)[]; sourceImageUrls?: string[] | null; material: string; customMaterial: string | null; materialTemplate: MaterialTemplate | null;
  hollow: boolean; hollowDetails: string | null; note: string | null; noteAttachments: ImageFile[] | null; hollowAttachments: ImageFile[] | null;
  comparisonImageUrl: string | null; deliveryAccess: "original" | "preview" | null;
  deliveryVersions: { version: number; submittedBy?: DispatchProfile; handEdited?: boolean; hollow?: boolean; hasSourceFile: boolean; comparisonImageUrl: string | null; deliveredAt: string | null }[];
};

const statusColors = {
  pending_assignment: "bg-amber-300/10 text-amber-200", in_progress: "bg-sky-300/10 text-sky-200",
  delivered: "bg-indigo-300/10 text-indigo-200", aftersale: "bg-orange-300/10 text-orange-200",
  completed: "bg-emerald-300/10 text-emerald-200", cancelled: "bg-white/6 text-white/55",
};
export function OrderStatus({order}: {order: AdminOrder}) {
  const group = getDispatchGroup(order.status, order.hasOpenTickets ?? order.hasAfterSale, order.revisionAwaitingReview);
  const status = group === "aftersale" ? group : order.status;
  const label = order.status === "delivered" && order.revisionAwaitingReview ? "修改稿待确认" : statusLabels[status];
  return <span className={"shrink-0 rounded-md px-2 py-1 text-xs " + statusColors[status]}>{label}</span>;
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
export function orderTime(value: string) {
  const time = dispatchTimestamp(value);
  return Number.isFinite(time) ? dateFormat.format(time) : "时间未记录";
}

export { copyOrderNumber };

const sections = ["订单详情", "交付文件", "审核记录", "买家工单"] as const;
const heading = "mb-3 text-sm font-semibold text-white/90";
const facts = "grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2 [&_dt]:mb-1 [&_dt]:text-xs [&_dt]:text-white/55 [&_dd]:break-words";
const empty = "rounded-xl border border-dashed border-white/15 px-4 py-9 text-center text-sm text-white/60";
export default function AdminDispatchRecord({order, onClose}: {order: AdminOrder; onClose: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [section, setSection] = useState<typeof sections[number]>("订单详情");
  const [preview, setPreview] = useState<ImageFile | null>(null);
  const showImage = (url: string, name: string) => setPreview({url, name});
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  const images = [...new Set([order.sourceImageUrl, ...(order.sourceImageUrls ?? [])].filter(Boolean))];
  const versions = order.deliveryVersions ?? [];
  const deliveredHollow = versions.at(-1)?.hollow ?? order.hollow;
  const artist = order.assignmentArtist ?? order.designerAccount ?? (order.designerName ? {name:order.designerName} : null);
  const payment = order.payment;
  const deadline = dispatchTimestamp(order.createdAt) + order.deliveryHours * 3_600_000;
  const base = "/api/dispatch/orders/" + encodeURIComponent(order.id);
  const original = order.deliveryAccess === "original";
  return <dialog ref={dialog} aria-label="订单档案" onCancel={event => {event.preventDefault(); onClose();}}
    className={`${modal.panel} ${modal.workspace} fixed inset-0 m-auto w-[calc(100%-1.5rem)] max-w-3xl p-0 backdrop:bg-black/75 backdrop:backdrop-blur-sm`}>
    <div className="flex max-h-[92dvh] flex-col">
      <header className="flex items-start justify-between gap-3 px-4 pt-5 sm:px-6">
        <div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><span className="text-xs text-white/55">订单档案</span><OrderStatus order={order}/></div>
          <h2 className="mt-2 break-words text-lg font-semibold">{order.title}</h2>
          <OrderNumber orderNumber={order.orderNumber} onCopy={copyOrderNumber}/>
        </div>
        <CloseButton type="button" onClick={onClose} aria-label="关闭订单档案" />
      </header>
      <nav aria-label="订单档案栏目" className="mt-3 grid grid-cols-4 border-b border-white/10 px-2 sm:flex sm:gap-4 sm:px-6">
        {sections.map(item => <Button type="button" aria-pressed={section === item} onClick={() => setSection(item)} key={item}
          className="border-b-2 border-transparent px-1 py-3 text-xs text-white/60 hover:text-white aria-pressed:border-violet-300 aria-pressed:text-violet-200 sm:px-2 sm:text-sm">{item}</Button>)}
      </nav>
      <div key={section} className="min-h-0 overflow-y-auto p-4 sm:p-6">
        {section === "订单详情" && <div className="space-y-5">
          <section aria-label="制作需求" className={styles.brief}>
            <header className={styles.briefHead}><h3>制作需求</h3><span className="min-w-0 [overflow-wrap:anywhere]">{isImageOnly(order.materialTemplate) ? "仅高清成稿" : order.customMaterial || formatLabel(order.material)} · {order.hollow ? "镂空" : "实底"}
              {deliveredHollow !== order.hollow && ` · 最近交付${deliveredHollow ? "镂空" : "实底"}`}</span></header>
            {order.hollow && (order.hollowDetails || !!order.hollowAttachments?.length) && <div className={styles.instruction}><h4>镂空位置</h4>
              {order.hollowDetails && <p>{order.hollowDetails}</p>}
              <DispatchThumbnails files={order.hollowAttachments ?? []} onPreview={showImage}/>
            </div>}
            {(order.note || !!order.noteAttachments?.length) && <div className={styles.instruction}><h4>需求备注</h4>
              {order.note && <p>{order.note}</p>}<DispatchThumbnails files={order.noteAttachments ?? []} onPreview={showImage}/>
            </div>}
            {images.length > 0 && <div className={styles.references}><h4>需求原图</h4>
              <DispatchThumbnails files={images.map((url,index) => ({url,previewUrl:order.sourcePreviewUrls?.[index],name:"需求原图 " + (index + 1)}))} onPreview={showImage}/>
            </div>}
            <DispatchMaterialTemplate images={images} orderId={order.id} material={order.material} value={order.materialTemplate} allowDownload onPreview={showImage}/>
          </section>
          <section className="border-b border-white/10 pb-5"><h3 className={heading}>订单信息</h3>
            <dl className={facts}>
              <div><dt>下单用户</dt><dd><DispatchAccount profile={order.buyerAccount ?? {name:order.buyerName}}/></dd></div>
              <div><dt>{order.afterSaleAssignment ? '售后画师' : '当前画师'}</dt><dd>{order.canAssign ? <DispatchArtistPicker order={order}/> : artist ? <DispatchAccount profile={artist}/> : "未接单"}</dd></div>
              {order.afterSaleAssignment && artist && <div><dt>交付画师</dt><dd><DispatchAccount profile={artist}/></dd></div>}
              {order.reviewOwnership && <div><dt>当前审核员</dt><dd><DispatchReviewerControl orderId={order.id} title={order.title} state={order.reviewOwnership}/></dd></div>}
              <div><dt>下单时间</dt><dd>{orderTime(order.createdAt)}</dd></div>
              <div><dt>交付期限</dt><dd>{Number.isFinite(deadline) && dateFormat.format(deadline)} <span className="text-xs text-white/55">（{order.deliveryHours} 小时）</span></dd></div>
              {order.deliveredAt && <div><dt>最近交付</dt><dd>{orderTime(order.deliveredAt)}</dd></div>}
              {order.confirmedAt && <div><dt>买家确认收货</dt><dd>{orderTime(order.confirmedAt)}</dd></div>}
            </dl>
          </section>
          <section className="border-b border-white/10 pb-5"><h3 className={heading}>支付明细</h3>
            {payment ? <><dl className={facts}>
              <div><dt>实付金额</dt><dd className="font-semibold"><DiamondAmount cents={payment.paidCents}/></dd></div>
              <div><dt>原价</dt><dd><DiamondAmount cents={payment.listCents}/>{payment.savedCents > 0 && <span className="ml-2 text-xs text-amber-200">VIP 已省 <DiamondAmount cents={payment.savedCents}/></span>}</dd></div>
              {(payment.refundCents > 0 || order.status === "cancelled") && <div><dt>退款</dt><dd>{payment.refundCents > 0 ? <>已退 <DiamondAmount cents={payment.refundCents}/></> : "暂无退款记录"}</dd></div>}
            </dl>
              {payment.ordinaryCents > 0 && payment.vipCents > 0 && <details className="mt-3 text-xs text-white/65">
                <summary className="w-fit cursor-pointer py-1">查看分账户扣款</summary>
                <p className="mt-1 flex flex-wrap gap-x-4 gap-y-2"><span>普通余额 <DiamondAmount cents={payment.ordinaryCents}/></span><span>VIP 余额 <DiamondAmount cents={payment.vipCents}/></span></p>
              </details>}
            </> : <p className="text-sm text-white/60">暂无扣款记录</p>}
          </section>
          {!!order.marketSubmissions?.length && <section className="border-b border-white/10 pb-5"><h3 className={heading}>图市投稿</h3>
            <ul className="space-y-2">{order.marketSubmissions.map((entry,index) => <li key={index} className="rounded-lg bg-white/[.035] px-3 py-2 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2"><strong className="break-words">{entry.title}</strong><span className="text-xs text-violet-200">{marketSubmissionLabels[entry.status] ?? "状态待核对"}</span></div>
              <p className="mt-1 text-xs text-white/65">投稿画师 {entry.artist ?? "未记录"}{entry.version != null && (entry.version === 0 ? " · 首次交付" : ` · 第 ${entry.version} 次返稿`)}</p>
              {entry.rejectionReason && <p className="mt-1 break-words text-xs text-amber-200">退回原因 {entry.rejectionReason}</p>}
            </li>)}</ul>
          </section>}
        </div>}
        {section === "交付文件" && <section aria-label="交付版本记录">
          {versions.length ? <ol className="divide-y divide-white/10">{[...versions].reverse().map(version => {
            const label = version.version === 0 ? "首次交付" : `第 ${version.version} 次返稿`;
            const query = "?version=" + version.version;
            const url = version.comparisonImageUrl;
            return <li key={version.version} className={styles.delivery + (url ? "" : " " + styles.withoutImage)}>
              {url && <DispatchEffectThumbnail key={url} url={url} name={label + "效果图"} onPreview={showImage}/>}
              <div className={styles.deliveryHeader}><h3 className="text-sm font-semibold">{label} · {(version.hollow ?? order.hollow) ? '镂空' : '实底'}</h3>
                {version.handEdited && <span className="text-xs">审核员手改稿</span>}
                {version.submittedBy && <DispatchAccount profile={version.submittedBy} compact/>}
                {version.deliveredAt && <time dateTime={version.deliveredAt} className="mt-1 block text-xs text-white/60">{orderTime(version.deliveredAt)}</time>}
              </div>
              {(url || (original && version.hasSourceFile)) && <div className={styles.downloads}>
                {url && <FileAction action="view" onClick={() => showImage(url, label + "效果图")} />}
                {original && url && <FileAction action="effect" href={url + (url.includes("?") ? "&" : "?") + "download=1"} />}
                {original && version.hasSourceFile && <FileAction action="psd" href={base + "/source" + query} />}
              </div>}
              {version.hasSourceFile && <DispatchPsdPreview endpoint={base + "/psd-preview" + query} compact/>}
              {!url && !version.hasSourceFile && <span className="text-xs text-white/55">此版本未记录交付文件</span>}
            </li>;
          })}</ol> : <p className={empty}>暂无交付版本</p>}
        </section>}
        {section === "审核记录" && <div className="space-y-3">
          {order.reviewOwnership && <DispatchReviewerHistory orderId={order.id}/>}
          {order.reviewJobId ? <AdminArtworkReviews jobId={order.reviewJobId} archive/> : <p className={empty}>暂无稿件审核记录</p>}
        </div>}
        {section === "买家工单" && <DispatchAfterSaleDialog order={order} readOnly embedded close={onClose}/>}
      </div>
    </div>
    {preview && <FeedbackImagePreview image={preview} zoomable close={() => setPreview(null)}/>}
  </dialog>;
}
