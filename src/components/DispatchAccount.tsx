"use client";

import { AccountAvatar, AccountName } from "./AccountIdentity";
import type { AccountProfile } from "@/lib/accountIdentity";
import badge from "./VipAvatarBadge.module.css";

export type DispatchProfile = AccountProfile;

export default function DispatchAccount({ profile, compact = true }: { profile: DispatchProfile; compact?: boolean }) {
  return <span title={profile.name} data-vip={!!profile.isVip}
    className={"inline-flex min-w-0 max-w-full items-center gap-2 align-middle " + (compact
      ? badge.account + " rounded-2xl border border-white/10 bg-white/[.06] py-1 pl-1.5 pr-2 text-xs" : "py-1 text-sm")}>
    <AccountAvatar account={profile} size={compact ? 24 : 30}/>
    <AccountName name={profile.name} account={profile}/>
  </span>;
}
