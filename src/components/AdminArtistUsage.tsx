'use client';

import { useEffect, useState } from 'react';
import type { ArtistUsageTotal } from '@/lib/dispatchArtistUsage';

const number = new Intl.NumberFormat('zh-CN');
const dollars = new Intl.NumberFormat('zh-CN', {style: 'currency', currency: 'USD', maximumFractionDigits: 6});

function amount(micros: number, pending: boolean) {
  const price = dollars.format(micros / 1_000_000);
  if (!pending) return price;
  return micros ? `${price}（部分待核）` : '待核';
}

function UsageReport({orderId}: {orderId: string}) {
  const [usage, setUsage] = useState<ArtistUsageTotal | null | 'error'>();
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      try {
        const response = await fetch('/api/admin/dispatch-orders/artist-usage?orderId=' + encodeURIComponent(orderId),
          {cache: 'no-store', signal: controller.signal});
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (!controller.signal.aborted) setUsage(result.usage);
      } catch {
        if (!controller.signal.aborted) setUsage('error');
      }
    }
    void read();
    return () => controller.abort();
  }, [orderId]);

  if (usage === 'error') return <p role="alert">暂时无法读取画师用量</p>;
  if (!usage) return <p role="status">{usage === null ? '暂无画师用量记录' : '正在读取用量…'}</p>;
  const artistPending = !!(usage.unpricedTurns || usage.missingTurns || usage.incompleteAttempts);
  const imagePending = !!(usage.unpricedImages || usage.unknownImages || usage.incompleteAttempts);
  const tokens = usage.inputTokens + usage.outputTokens;
  const n = number.format;
  return <dl className="space-y-2 py-1 leading-5 tabular-nums [overflow-wrap:anywhere] [&_dt]:text-white/85">
    <div><dt>本单成本 · {amount(usage.artistCostMicros + usage.imageCostMicros, artistPending || imagePending)}</dt>
      <dd>画师 {amount(usage.artistCostMicros, artistPending)}</dd>
      <dd>生图 {amount(usage.imageCostMicros, imagePending)}</dd>
      {usage.incompleteAttempts > 0 && <dd className="text-amber-200">{n(usage.incompleteAttempts)} 次制作记录尚不完整</dd>}
    </div>
    <div><dt>画师 Token · {usage.missingTurns ? '已记录 ' : ''}{n(tokens)}</dt>
      <dd>画师调用 {n(usage.turns)} 次</dd>
      <dd>输入 {n(usage.inputTokens)}（含缓存 {n(usage.cachedInputTokens)}）</dd>
      <dd>输出 {n(usage.outputTokens)}（含推理 {n(usage.reasoningOutputTokens)}）</dd>
      {usage.missingTurns > 0 && <dd className="text-amber-200">另有 {n(usage.missingTurns)} 次调用未返回用量</dd>}
    </div>
    <div><dt>生图 · 谷歌 {n(usage.googleImages)} 次 · GPT {n(usage.gptImages)} 次</dt>
      {!!usage.fluxImages && <dd>FLUX {n(usage.fluxImages)} 次</dd>}
      {!!usage.otherRhImages && <dd>RunningHub 其他工具 {n(usage.otherRhImages)} 次</dd>}
      {usage.reusedImages > 0 && <dd>另复用 {n(usage.reusedImages)} 次，不重复计费</dd>}
      {usage.unknownImages > 0 && <dd className="text-amber-200">另有 {n(usage.unknownImages)} 次生图回执待核</dd>}
      {usage.imageTokens > 0 && <dd>生图 Token · 已记录 {n(usage.imageTokens)}</dd>}
    </div>
  </dl>;
}

export default function AdminArtistUsage({orderId}: {orderId: string}) {
  const [open, setOpen] = useState(false);
  return <details className="mt-2 border-t border-white/10 pt-2 text-xs text-white/65" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="w-fit cursor-pointer py-1 text-white/80">画师用量与成本</summary>
    {open && <UsageReport key={orderId} orderId={orderId}/>}
  </details>;
}
