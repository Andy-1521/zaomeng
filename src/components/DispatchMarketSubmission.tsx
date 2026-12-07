'use client';

import { defaultDispatchMarketPriceCents } from "@/lib/dispatchMarketFiles";
import Button from "@/components/ui/Button";
import { useEffect, useState } from 'react';

type Submission = { id: string; status: string; rejectionReason: string | null };
export const marketSubmissionLabels: Record<string, string> = {
  pending: '图市审核中', approved: '图市已上架', rejected: '图市审核未通过', delisted: '图市已下架', archived: '图市已删除',
};

export default function DispatchMarketSubmission({ orderId, orderTitle, version, confirmed }: {
  orderId: string; orderTitle: string; version: number; confirmed: boolean;
}) {
  const endpoint = '/api/dispatch/orders/' + encodeURIComponent(orderId) + '/market-submission';
  const [entry, setEntry] = useState<Submission | null>(null);
  const [title, setTitle] = useState(orderTitle);
  const [price, setPrice] = useState(String(defaultDispatchMarketPriceCents / 100));
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || '图市投稿状态读取失败');
      if (!controller.signal.aborted) setEntry(result.data);
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [endpoint, version, confirmed]);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim(), priceCents: Math.round(Number(price) * 100), deliveryVersion: version }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || '图市投稿失败');
      setEntry(result.data);
      window.dispatchEvent(new Event('marketPendingChanged'));
    } catch (err) { setError(err instanceof Error ? err.message : '图市投稿失败'); }
    finally { setBusy(false); }
  }
  return <section aria-label="图市投稿" className="mt-4 border-t border-white/10 pt-4 text-xs">
    {entry ? <p role="status" className="text-cyan-100">{marketSubmissionLabels[entry.status] || entry.status}{entry.rejectionReason && ' · ' + entry.rejectionReason}</p>
      : !open ? <Button variant="secondary" className="rounded-full px-4 py-2" onClick={() => setOpen(true)}>提交图市审核</Button>
      : <form onSubmit={submit} className="grid gap-3">
        <h3 className="font-semibold text-white">提交图市审核</h3>
        <p className="text-white/60">{confirmed ? '审核通过后将以你的画师账号上架交付文件。' : '买家确认收货后，管理员可将最终交付稿上架至你的画师账号。'}</p>
        <label className="grid gap-1 text-white/75">素材标题<input required maxLength={120} value={title} onChange={e => setTitle(e.target.value)} className="rounded-lg bg-white/10 px-3 py-2 text-white" /></label>
        <label className="grid gap-1 text-white/75">售价（钻）<input required type="number" min="0.01" max="9999" step="0.01" value={price} onChange={e => setPrice(e.target.value)} className="rounded-lg bg-white/10 px-3 py-2 text-white" /></label>
        <div className="flex gap-2"><Button variant="primary" type="submit" disabled={busy} className="rounded-full px-4 py-2 disabled:opacity-50">{busy ? '提交中…' : '确认送审'}</Button>
          <Button variant="secondary" type="button" disabled={busy} onClick={() => setOpen(false)} className="rounded-full px-4 py-2">取消</Button></div>
      </form>}
    {error && <p role="alert" className="mt-2 text-rose-200">{error}</p>}
  </section>;
}
