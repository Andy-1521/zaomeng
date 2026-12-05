"use client";

import { DispatchAccountPicker } from "./DispatchAccountPicker";
import type { DispatchProfile } from "./DispatchAccount";

type AssignmentOrder = { id: string; title: string; userId?: string; designerUserId?: string | null;
  assignmentArtist?: DispatchProfile | null; designerAccount?: DispatchProfile | null; productionArtistId?: string | null;
  assignmentVersion?: number | null; status: string; designerName: string | null };

export default function DispatchArtistPicker({order,onSaved}:{order:AssignmentOrder; onSaved?:()=>void}) {
  const profile = order.assignmentArtist ?? order.designerAccount ?? (order.designerName ? {name:order.designerName} : null);
  return <DispatchAccountPicker title={order.title} label={profile ? "更换画师" : "指派画师"} menuLabel="选择接单画师"
    candidates="artists" roleLabel="画师" excluded={[order.userId,order.productionArtistId ?? order.designerUserId]}
    profile={profile} onSaved={onSaved} save={designerId=>fetch("/api/admin/dispatch-orders",{
      method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({
        orderId:order.id,designerId,expectedDesignerId:order.designerUserId ?? null,
        expectedVersion:order.assignmentVersion ?? null,expectedStatus:order.status,
      }),
    })}/>;
}
