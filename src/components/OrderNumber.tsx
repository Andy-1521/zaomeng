import Button from "@/components/ui/Button";
import { PageLink as Link } from '@/components/PageNavigation';

export default function OrderNumber({ orderNumber, href, onCopy }: {
  orderNumber: string;
  href?: string;
  onCopy: (value: string) => void;
}) {
  const numberClass = 'min-w-0 truncate font-mono font-medium text-white/76';
  return <span className="inline-flex max-w-full items-center gap-1.5 align-middle text-[11px]">
    <span className="shrink-0 text-white/50">订单号</span>
    {href
      ? <Link href={href} prefetch={false} title={`查看订单 ${orderNumber}`} className={numberClass + ' underline decoration-white/35 underline-offset-2 hover:text-cyan-200'}>{orderNumber}</Link>
      : <span title={orderNumber} className={numberClass}>{orderNumber}</span>}
    <Button type="button" title="复制订单号" aria-label={`复制订单号 ${orderNumber}`} onClick={event => { event.stopPropagation(); onCopy(orderNumber); }}
      className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-white/55 transition hover:bg-white/[0.08] hover:text-white focus-visible:outline-cyan-300">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
      </svg>
    </Button>
  </span>;
}
