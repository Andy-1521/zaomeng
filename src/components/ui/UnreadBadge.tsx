type UnreadBadgeProps = {
  count?: number;
  className?: string;
  variant?: 'badge' | 'text';
  decorative?: boolean;
};

export function UnreadBadge({ count, className = '', variant = 'badge', decorative }: UnreadBadgeProps) {
  if (count !== undefined && count <= 0) return null;
  const label = count === undefined ? '未读' : `${count} 条未读`;

  if (variant === 'text') {
    return <span title={label} className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium text-rose-300 tabular-nums ${className}`}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />{label}
    </span>;
  }

  return (
    <span aria-hidden={decorative} title={decorative ? undefined : label} className={`inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center whitespace-nowrap rounded-full bg-[#cc3048] px-1.5 text-[10px] font-bold leading-none text-white tabular-nums ${className}`}>
      <span aria-hidden="true">{count === undefined ? '未读' : count > 99 ? '99+' : count}</span>
      {!decorative && <span className="sr-only">{label}</span>}
    </span>
  );
}
