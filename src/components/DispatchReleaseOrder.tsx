"use client";

import { useRef, useState } from "react";
import Button from "./ui/Button";
import { showToast } from "@/lib/toast";

export default function DispatchReleaseOrder({id, onReleased}: {id: string; onReleased: () => void}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const requestId = useRef("");
  async function release() {
    setBusy(true);
    try {
      const response = await fetch(`/api/dispatch/orders/${encodeURIComponent(id)}/release`, {
        method: "POST", headers: {"Content-Type":"application/json"},
        body: JSON.stringify({reason, requestId: requestId.current}),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "放弃接单失败");
      showToast("已放弃接单，订单已回到待接单列表", "success");
      onReleased();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "连接失败，请重试", "error");
    } finally { setBusy(false); }
  }
  if (!open) return <Button type="button" className="mt-3 text-xs text-white/65" onClick={() => {
    requestId.current = crypto.randomUUID(); setOpen(true);
  }}>放弃接单</Button>;
  return <form className="mt-3 space-y-2 border-t border-white/10 pt-3" onSubmit={event => {event.preventDefault(); void release();}}>
    <p className="text-sm">放弃后，此单将回到待接单列表，其他画师可继续制作。</p>
    <input aria-label="放弃原因" className="zaomeng-input w-full px-3 py-2 text-sm" placeholder="放弃原因（选填）"
      maxLength={300} value={reason} disabled={busy} onChange={event => setReason(event.target.value)}/>
    <div className="flex justify-end gap-2"><Button type="button" variant="secondary" disabled={busy} onClick={() => setOpen(false)}>继续制作</Button>
      <Button type="submit" variant="danger" disabled={busy}>{busy ? "提交中…" : "确认放弃"}</Button></div>
  </form>;
}
