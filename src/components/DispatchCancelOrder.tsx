'use client';

import Button from "@/components/ui/Button";
import { useState } from 'react';
import { formatDiamonds } from '@/lib/diamondWallet';
import { showToast } from '@/lib/toast';

export default function DispatchCancelOrder({id, onChanged}: {id:string; onChanged:(cancelled:boolean)=>void}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  async function cancel() {
    setBusy(true);
    try {
      const response = await fetch(`/api/dispatch/orders/${id}/cancel`, { method:'POST' });
      const result = await response.json();
      if (!response.ok) {
        if (response.status === 409) onChanged(false);
        throw new Error(result.message || '取消订单失败');
      }
      const refund = result.refundedCents;
      showToast(refund > 0 ? '订单已取消，已退回 ' + formatDiamonds(refund) + ' 钻石' : '订单已取消', 'success');
      onChanged(true);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '取消订单失败，请稍后重试', 'error');
    } finally { setBusy(false); }
  }
  return <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-white/10 pt-3">
    {confirming && <>
      <p className="mr-auto text-xs text-white/65">确认取消这笔订单？已支付的钻石将原路退回。</p>
      <Button variant="secondary" type="button" disabled={busy} onClick={()=>setConfirming(false)} className="rounded-full px-3 py-1.5 text-xs">保留订单</Button>
    </>}
    <Button type="button" disabled={busy} onClick={()=>confirming ? void cancel() : setConfirming(true)}
      className="rounded-full border border-rose-300/30 bg-rose-300/5 px-3 py-1.5 text-xs text-rose-100 hover:bg-rose-300/10 disabled:opacity-50">
      {busy ? '正在取消…' : confirming ? '确认取消订单' : '取消订单'}
    </Button>
  </div>;
}
