import { formatDiamonds } from "@/lib/diamondWallet";
import DiamondIcon from "./DiamondIcon";

export default function DiamondAmount({ cents }: { cents: number }) {
  return <span className="inline-flex items-center gap-1 whitespace-nowrap align-middle tabular-nums"><DiamondIcon className="size-[1.05em] shrink-0" />{formatDiamonds(cents)}<span className="sr-only">钻石</span></span>;
}

export function OriginalDiamondAmount({ cents, className }: { cents: number; className?: string }) {
  return <del className={className}>
    <span className="sr-only">原价</span>
    <span className="relative inline-flex after:pointer-events-none after:absolute after:inset-x-0 after:top-1/2 after:border-t after:border-current">
      <DiamondAmount cents={cents}/>
    </span>
  </del>;
}
