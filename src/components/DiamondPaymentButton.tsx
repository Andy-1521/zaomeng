import { formatDiamonds } from "@/lib/diamondWallet";
import DiamondIcon from "./DiamondIcon";
import form from "./FormDialog.module.css";
import { VipShield } from "./VipAvatarBadge";

type Props = {
  payable: number;
  listPrice: number;
  showOriginal?: boolean;
  label: string;
  pendingLabel?: string;
  disabled?: boolean;
  onClick: () => void;
};

export default function DiamondPaymentButton({ payable, listPrice, showOriginal, label, pendingLabel, disabled, onClick }: Props) {
  const discounted = payable < listPrice;
  const description = discounted ? `${label}，VIP 九折，原价 ${formatDiamonds(listPrice)} 钻石` : label;
  return (
    <span className="relative inline-flex">
      <button type="button" onClick={onClick} disabled={disabled || Boolean(pendingLabel)}
        aria-label={pendingLabel || description} title={description}
        className={form.primary + " zaomeng-primary-button min-w-24 gap-1.5 tabular-nums disabled:opacity-45"}>
        {pendingLabel || <>
          <DiamondIcon className="size-[19px]" />
          <span className="text-[15px] leading-none">{formatDiamonds(payable)}</span>
          {discounted && showOriginal && <del className="text-[11px] leading-none text-white/80">{formatDiamonds(listPrice)}</del>}
        </>}
      </button>
      {discounted && <span aria-hidden="true" className="pointer-events-none absolute -right-2 -top-3 inline-flex items-center drop-shadow-sm"><span className="relative z-10"><VipShield /></span><b className="-ml-2 rounded-r-md border border-l-0 border-[#aa9db6] bg-[#382f41] py-0.5 pl-2.5 pr-1.5 text-[10px] leading-none text-[#f6effa]">9折</b></span>}
    </span>
  );
}
