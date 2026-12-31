import Button from "@/components/ui/Button";
import { Copy } from 'lucide-react';
import { PageLink as Link } from '@/components/PageNavigation';
import { showToast } from '@/lib/toast';

export async function copyOrderNumber(value: string) {
  try { await navigator.clipboard.writeText(value); showToast('订单号已复制','success'); }
  catch { showToast('请手动复制订单号','error'); }
}

export default function OrderNumber({ orderNumber, href, onCopy, compact = false }: {
  orderNumber: string;
  href?: string;
  onCopy: (value: string) => void;
  compact?: boolean;
}) {
  // Batch order numbers end with a shared fingerprint, not the item index.
  const batch = compact && /^(DPB[\da-f]{32})(-\d{2})[\da-f]{12}$/i.exec(orderNumber);
  const shorten = compact && orderNumber.length > 14;
  const numberClass = 'min-w-0 font-mono font-medium text-white/76 ' + (compact || href ? 'truncate' : 'whitespace-normal [overflow-wrap:anywhere]');
  return <span className="inline-flex max-w-full items-center gap-1.5 align-middle text-[11px]">
    <span className="shrink-0 text-white/50">订单号</span>
    {href
      ? <Link href={href} prefetch={false} title={`查看订单 ${orderNumber}`} className={numberClass + ' underline decoration-white/35 underline-offset-2 hover:text-cyan-200'}>{orderNumber}</Link>
      : shorten ? <span title={orderNumber} className={numberClass + ' inline-flex'}>
        <span className="truncate">{orderNumber.slice(0, 6)}</span>
        <span className="sr-only">{orderNumber.slice(6, batch ? batch[1].length : -4)}</span>
        <span className="shrink-0 before:content-['…']">{batch ? batch[2] : orderNumber.slice(-4)}</span>
        {batch && <span className="sr-only">{orderNumber.slice(-12)}</span>}
      </span> : <span title={orderNumber} className={numberClass}>{orderNumber}</span>}
    <Button variant="icon" type="button" title="复制订单号" aria-label={`复制订单号 ${orderNumber}`} onClick={event => { event.stopPropagation(); onCopy(orderNumber); }}
      className="size-7 shrink-0 text-white/60 hover:text-white">
      <Copy size={15} aria-hidden/>
    </Button>
  </span>;
}
