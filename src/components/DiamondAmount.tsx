import { formatDiamonds } from "@/lib/diamondWallet";
import DiamondIcon from "./DiamondIcon";

export default function DiamondAmount({ cents }: { cents: number }) {
  return <span className="inline-flex items-center gap-1 whitespace-nowrap align-middle tabular-nums"><DiamondIcon className="size-[1.05em] shrink-0" />{formatDiamonds(cents)}<span className="sr-only">钻石</span></span>;
}
