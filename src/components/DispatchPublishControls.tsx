"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatDiamonds } from "@/lib/diamondWallet";
import { orderFormats } from "@/lib/dispatchTemplates";
import WorkspaceSelect from "./WorkspaceSelect";
import Button from "./ui/Button";

const templates = orderFormats.map(value => ({ value, label: value === '全屏图' ? '全屏图（菲林壳）' : value }));
const withCustom = [...templates, { value: '自定义', label: '自定义' }];

export function TemplateField({ value, onChange, disabled, allowCustom, children }: {
  value: string; onChange: (value: string) => void; disabled: boolean; allowCustom?: boolean; children?: ReactNode;
}) {
  return <fieldset disabled={disabled} className="min-w-0">
    <legend className="mb-1.5 text-xs font-medium text-white/60">PSD 模板</legend>
    <div className="grid [&>span]:w-full">
      <WorkspaceSelect label="PSD 模板" options={allowCustom ? withCustom : templates} value={value}
        disabled={disabled} onChange={onChange} className="sm:h-12" />
      {children}
    </div>
  </fieldset>;
}

export const deliveryTiers = [
  { hours: 24, name: "标准", color: "border-sky-300/30 bg-sky-400/12 text-sky-100", selected: "border-sky-300 bg-sky-400/30 ring-1 ring-sky-300" },
  { hours: 9, name: "加急", color: "border-amber-300/40 bg-amber-400/16 text-amber-100", selected: "border-amber-300 bg-amber-400/30 ring-1 ring-amber-300" },
  { hours: 3, name: "特急", color: "border-rose-300/40 bg-rose-400/18 text-rose-100", selected: "border-rose-300 bg-rose-400/30 ring-1 ring-rose-300" },
];

export function DeliveryTierField({ hours, onChange }: { hours: number; onChange: (hours: number) => void }) {
  return (
    <fieldset><legend className="mb-1.5 text-xs font-medium text-white/60">期望交付</legend><div className="grid grid-cols-3 gap-1.5">
      {deliveryTiers.map(tier => {
        const active = hours === tier.hours;
        return <Button key={tier.hours} type="button" aria-pressed={active} aria-label={`${tier.hours}小时内交付`}
          onClick={() => onChange(tier.hours)}
          className={`flex min-h-12 flex-col items-center justify-center rounded-lg border px-1 py-1.5 text-xs transition ${active ? tier.selected + " text-white" : "border-white/15 bg-white/[0.035] text-white/60 hover:bg-white/[0.08] hover:text-white/85"}`}>
          <span className="text-[10px]">{tier.name}</span><span className="font-semibold">{tier.hours} 小时</span>
        </Button>;
      })}
    </div></fieldset>
  );
}

export function ListingField({ checked, onChange, savings, disabled }: {
  checked: boolean; onChange: (checked: boolean) => void; savings: number; disabled: boolean;
}) {
  return <div className="relative mr-auto flex items-center gap-1">
    <label className="flex min-h-9 cursor-pointer items-center gap-2 text-xs text-white/80">
      <input type="checkbox" className="size-4 shrink-0 accent-violet-400" checked={checked} disabled={disabled}
        onChange={event => onChange(event.target.checked)} />
      允许平台使用成品{savings > 0 && `（${checked ? '已省' : '可省'} ${formatDiamonds(savings)} 钻）`}
    </label>
    <UsageScopeHint />
  </div>;
}

function UsageScopeHint() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [open]);

  return <span ref={root} className="inline-flex"
    onPointerEnter={event => { if (event.pointerType === "mouse") setOpen(true); }}
    onPointerLeave={event => { if (event.pointerType === "mouse") setOpen(false); }}>
    <Button type="button" aria-label="查看成品使用范围" aria-describedby={open ? "dispatch-usage-scope" : undefined}
      onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onClick={() => setOpen(true)}
      className="grid size-7 place-items-center rounded-full text-white/60 hover:text-white focus-visible:text-white">
      <span aria-hidden="true" className="grid size-4 place-items-center rounded-full border border-current text-[10px]">?</span>
    </Button>
    {open && <span id="dispatch-usage-scope" role="tooltip"
      className="absolute bottom-[calc(50%+0.875rem)] left-0 z-10 w-60 max-w-[calc(100vw-5rem)] rounded-lg border border-white/15 bg-[#222735] px-3 py-2 text-xs leading-5 text-white/85 shadow-lg">
      授权后，平台可从交付的素材和稿件（含 PSD，如有）中选稿，在图市展示、出售。
    </span>}
  </span>;
}
