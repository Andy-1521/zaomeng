'use client';

import {useState} from 'react';
import {cancellationLabels,type CancellationAction,type CancellationEntry} from '@/lib/dispatchCancellation';
import {showToast} from '@/lib/toast';
import Button from './ui/Button';

const actions = {request:'申请取消订单',approve:'同意取消并退款',reject:'拒绝取消',direct:'取消订单并退款'};

export default function DispatchCancellationReview({id,history=[],buyer,staff,active,onChanged}:{id:string;history?:Omit<CancellationEntry,'actorId'>[]|null;
  buyer:boolean;staff:boolean;active:boolean;onChanged:()=>void}) {
  const [action,setAction] = useState<CancellationAction|null>(null);
  const [reason,setReason] = useState('');
  const [busy,setBusy] = useState(false);
  const entries = history ?? [];
  const latest = entries.at(-1);
  const pending = latest?.action === 'request';
  const choices:CancellationAction[] = [];
  if (active && buyer && !pending) choices.push('request');
  if (active && staff) choices.push(...(pending ? ['approve','reject'] as const : ['direct'] as const));
  if (!choices.length && !latest) return null;
  async function submit() {
    if (!action || !reason.trim() || busy) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/dispatch/orders/${id}/cancel`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,reason,version:entries.length})});
      const result = await response.json();
      if (!response.ok) {if (response.status===409) onChanged(); throw new Error(result.message || '操作失败');}
      setAction(null); setReason(''); onChanged(); showToast(cancellationLabels[action],'success');
    } catch(error) {showToast(error instanceof Error ? error.message : '操作失败','error');} finally {setBusy(false);}
  }
  return <section aria-label="订单取消" className="mt-4 space-y-2 border-t border-white/10 pt-3 text-xs">
    {entries.map((entry,i)=><p key={i} className="break-words text-white/70"><strong>{cancellationLabels[entry.action]}</strong> · {entry.reason}</p>)}
    {action && choices.includes(action) ? <><label className="block text-white/75">{actions[action]}原因<textarea maxLength={300} value={reason} onChange={e=>setReason(e.target.value)} className="mt-2 block w-full rounded-lg border border-white/15 bg-white/5 p-2 text-white" rows={2}/></label>
      <div className="flex justify-end gap-2"><Button variant="secondary" disabled={busy} onClick={()=>setAction(null)}>返回</Button><Button disabled={busy || !reason.trim()} onClick={()=>void submit()}>确认{actions[action]}</Button></div></> :
      <div className="flex flex-wrap justify-end gap-2">{choices.map(choice=><Button variant="secondary" key={choice} className="px-3 py-1.5 text-xs" onClick={()=>{setAction(choice);setReason('');}}>{actions[choice]}</Button>)}</div>}
  </section>;
}
