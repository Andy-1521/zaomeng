import Button from "@/components/ui/Button";
import { formatDiamonds } from "@/lib/diamondWallet";
import DiamondAmount, { OriginalDiamondAmount } from "./DiamondAmount";
import form from "./FormDialog.module.css";
import { VipShield } from "./VipAvatarBadge";

type Props = {
  payable: number;
  listPrice: number;
  label: string;
  actionText?: string;
  partialVipCount?: number;
  vipLabel?: string;
  pendingLabel?: string;
  disabled?: boolean;
  onClick: () => void;
};

export default function DiamondPaymentButton({ payable, listPrice, label, actionText, partialVipCount, vipLabel = '9折', pendingLabel, disabled, onClick }: Props) {
  const discounted = payable < listPrice;
  const discountLabel = partialVipCount ? `${partialVipCount} 单${vipLabel}` : vipLabel;
  const description = discounted ? `${label}，VIP ${discountLabel}，原价 ${formatDiamonds(listPrice)} 钻石` : label;
  return (
    <span className="relative inline-flex">
      <Button variant="primary" type="button" onClick={onClick} disabled={disabled || Boolean(pendingLabel)}
        aria-label={pendingLabel || description} title={description}
        className={form.primary + " min-w-24 gap-1.5 tabular-nums disabled:opacity-45"}>
        {pendingLabel || <>
          {actionText}
          <span className="text-[15px] leading-none"><DiamondAmount cents={payable}/></span>
          {discounted && <OriginalDiamondAmount className="text-[11px] leading-none" cents={listPrice}/>}
        </>}
      </Button>
      {discounted && <span aria-hidden="true" className="pointer-events-none absolute -right-2 -top-3 inline-flex items-center drop-shadow-sm"><span className="relative z-10"><VipShield /></span><b className="-ml-2 rounded-r-md border border-l-0 border-[#aa9db6] bg-[#382f41] py-0.5 pl-2.5 pr-1.5 text-[10px] leading-none text-[#f6effa]">{discountLabel}</b></span>}
    </span>
  );
}
