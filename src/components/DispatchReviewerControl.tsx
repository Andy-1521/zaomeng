"use client";

import { useState } from "react";
import { showToast } from "@/lib/toast";
import type { AccountProfile } from "@/lib/accountIdentity";
import type { ReviewOwnership } from "@/lib/dispatchReviewer";
import Button from "./ui/Button";
import { DispatchAccountPicker } from "./DispatchAccountPicker";

export default function DispatchReviewerControl({orderId,title,state,onSaved,displayName}:{
  orderId:string; title:string; state:ReviewOwnership; onSaved?:()=>void; displayName?:(account:AccountProfile)=>string;
}) {
  const [busy,setBusy] = useState(false);
  const {reviewer} = state;
  function change(body:object) {
    return fetch("/api/dispatch/orders/"+encodeURIComponent(orderId)+"/reviewer",{
      method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),
    });
  }
  async function claim() {
    if (busy) return;
    setBusy(true);
    try {
      const response = await change({action:"claim"});
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "操作失败");
      showToast("已接手审核","success");
    } catch(error) {
      showToast(error instanceof Error ? error.message : "操作失败","error");
    } finally {
      setBusy(false);
      onSaved?.();
      window.dispatchEvent(new Event("dispatchOrdersChanged"));
    }
  }
  return <span className="inline-flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-white/65">
    {state.canReassign ? <DispatchAccountPicker title={title} label={reviewer ? "更换审核员" : "指派审核员"}
      menuLabel="选择审核员" roleLabel="审核员" candidates="reviewers" profile={reviewer && displayName ? {...reviewer,name:displayName(reviewer)} : reviewer} excluded={[reviewer?.id]}
      onSaved={onSaved} clear={reviewer ? ()=>change({action:"assign",expectedReviewerId:reviewer.id,reviewerId:null}) : undefined} save={reviewerId=>change({action:"assign",expectedReviewerId:reviewer?.id ?? null,reviewerId})}/>
      : null}
    {state.canClaim ? <Button type="button" className="rounded-md px-2 py-1 text-violet-200 hover:bg-white/10"
      disabled={busy} onClick={event=>{ event.stopPropagation(); void claim(); }}>接手审核</Button>
      : !state.canWrite ? "已接手 · 只读" : state.canReassign ? null : "我已接手"}
  </span>;
}
