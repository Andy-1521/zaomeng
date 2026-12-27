"use client";

import { ChevronDown, UserRound } from "lucide-react";
import { AccountAvatar, AccountName } from "./AccountIdentity";
import type { AccountProfile } from "@/lib/accountIdentity";
import badge from "./VipAvatarBadge.module.css";
import styles from "./DispatchAccount.module.css";

export type DispatchProfile = AccountProfile;

export default function DispatchAccount({ profile, compact = true, identityLabel, expandable = false }: {
  profile: DispatchProfile | null; compact?: boolean; identityLabel?: string; expandable?: boolean;
}) {
  const name = profile ? profile.name?.trim() || "未命名" : "待指派";
  const vip = profile?.isVip ?? (profile?.vipCents ?? 0) > 0;
  const chip = <span title={expandable ? undefined : name} data-vip={vip} data-compact={compact} className={`${badge.account} ${styles.chip}`}>
    {profile ? <AccountAvatar account={profile} size={compact ? 16 : 18}/> : <UserRound aria-hidden size={compact ? 14 : 15} className="shrink-0"/>}
    <AccountName name={name} singleLine={compact}/>
    {expandable && <ChevronDown aria-hidden className={styles.chevron} size={14}/>}
  </span>;
  return identityLabel ? <span className={styles.identity}>
    <span className={styles.role}>{identityLabel}</span>
    {chip}
  </span> : chip;
}
