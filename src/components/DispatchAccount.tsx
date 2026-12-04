"use client";

import VipAvatarBadge from "./VipAvatarBadge";
import badge from "./VipAvatarBadge.module.css";

export type DispatchProfile = { name: string; avatar?: string | null; isVip?: boolean };

export default function DispatchAccount({ profile, compact = true }: { profile: DispatchProfile; compact?: boolean }) {
  return <span title={profile.name} data-vip={!!profile.isVip}
    className={"inline-flex min-w-0 max-w-full items-center gap-2 align-middle " + (compact
      ? badge.account + " rounded-full border border-white/10 bg-white/[.06] py-0.5 pl-0.5 pr-2" : "py-1")}>
    <span className={"relative shrink-0 " + (compact ? "size-5" : "size-7")}>
      <img alt="" src={profile.avatar || "/images/avatar.png"} className="size-full rounded-full object-cover"
        onError={event=>{if (event.currentTarget.getAttribute("src") !== "/images/avatar.png") event.currentTarget.src="/images/avatar.png";}}/>
      <VipAvatarBadge isVip={profile.isVip}/>
    </span><span className={"truncate text-white/85 " + (compact ? "text-xs" : "text-sm")}>{profile.name}</span>
  </span>;
}
