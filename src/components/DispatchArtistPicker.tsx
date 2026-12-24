"use client";

import { DispatchAccountPicker } from "./DispatchAccountPicker";
import type { DispatchProfile } from "./DispatchAccount";

export type ArtistAssignment = {
  assignmentBuyerMessageId?: string;
  assignmentPendingReview?: boolean;
  afterSaleOnly?: boolean;
  canPlanRepair?:boolean;
  afterSaleAssignment?: {artist:DispatchProfile|null;artistId:string;revision:string;autoRepair?:boolean};
};

type AssignmentOrder = ArtistAssignment & { id: string; title: string; userId?: string; designerUserId?: string | null;
  assignmentArtist?: DispatchProfile | null; designerAccount?: DispatchProfile | null; productionArtistId?: string | null;
  assignmentVersion?: number | null; status: string; designerName: string | null };

export default function DispatchArtistPicker({order,onSaved,identityLabel,claimReview=false}:{
  order:AssignmentOrder; onSaved?:()=>void; identityLabel?:string; claimReview?: boolean;
}) {
  const planned = order.afterSaleOnly;
  const selected = order.afterSaleAssignment;
  const current = order.assignmentArtist ?? order.designerAccount ?? (order.designerName ? {name:order.designerName} : null);
  const profile = planned && selected ? selected.artist ?? {name:"画师已不可用"} : current;
  const recipient=selected?.artistId ?? order.productionArtistId ?? order.designerUserId;
  const save=(designerId:string,autoRepair?:boolean)=>fetch("/api/admin/dispatch-orders",{
      method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({
        orderId:order.id,designerId,expectedDesignerId:order.designerUserId ?? null,
        expectedVersion:order.assignmentVersion ?? null,expectedStatus:order.status,
        ...(order.assignmentBuyerMessageId && {buyerMessageId:order.assignmentBuyerMessageId}),
        ...(planned && {afterSaleRevision:selected?.revision ?? null,autoRepair}),
        ...(claimReview && {claimReview:true}),
      }),
    });
  const option=planned && (order.canPlanRepair || selected?.autoRepair) && recipient && profile ? {
    label:'下次售后自动派修',checked:!!selected?.autoRepair,
    hint:order.canPlanRepair ? `仅限明确的整单工艺、补齐镜头遮挡或清白边。由${profile.name}处理，可能产生制作费用。`
      : '自动派修暂不可用，仍可撤销已保存的授权。',
    toggle:()=>save(recipient,!selected?.autoRepair),success:selected?.autoRepair ? '已关闭自动派修' : '仅本单下次售后可自动派修',
  } : undefined;
  const note = planned ? (option ? '更换画师后需重新授权。' : '指定画师不会立即开工或更改已交付稿。')
    : order.assignmentPendingReview ? "改派后重新排队，当前待审稿将转入历史记录。" : undefined;
  return <DispatchAccountPicker title={order.title} label={planned ? "指定后续售后画师" : profile ? "更换画师" : "指派画师"} menuLabel={planned ? "选择后续售后画师" : "选择接单画师"}
    candidates="artists" roleLabel="画师" identityLabel={planned && identityLabel && selected ? "售后画师" : identityLabel}
    excluded={[order.userId,planned ? selected?.artistId : order.productionArtistId ?? order.designerUserId]}
    menuNote={[note,claimReview && (planned ? "保存时同时接手审核。" : "改派将同时接手审核")].filter(Boolean).join(" ") || undefined}
    savedMessage={planned ? person => `后续修稿已指定${person.name}` : undefined}
    profile={profile} onSaved={onSaved} save={save} option={option}/>;
}
