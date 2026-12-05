"use client";

import { accountWorkRole, type AccountRoles } from "@/lib/accountIdentity";
import VipAvatarBadge from "./VipAvatarBadge";
import styles from "./VipAvatarBadge.module.css";

const defaultAvatar = "/images/avatar.png";

export function AccountAvatar({ account, size = 32, square = false }: {
  account: AccountRoles & { avatar?: string | null };
  size?: number;
  square?: boolean;
}) {
  const role = accountWorkRole(account);
  return <span className={styles.avatar} style={{ width: size, height: size }}>
    <img alt="" src={account.avatar || defaultAvatar} className={square ? "size-full rounded-2xl object-cover" : "size-full rounded-full object-cover"}
      onError={event => { if (event.currentTarget.getAttribute("src") !== defaultAvatar) event.currentTarget.src = defaultAvatar; }} />
    <VipAvatarBadge isVip={account.isVip} vipCents={account.vipCents} roundedSquare={square}/>
    {role === "designer" && <span role="img" aria-label="画师" title="画师" className={styles.artistMark}>
      <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="m12.2 2.1 1.7 1.7-6.5 7-2.1-2.1 6.9-6.6ZM4.7 9.5l1.9 1.8c-.3 2.1-2.1 2.7-5 2.5.9-.7 1.2-1.3 1.3-2.2.1-.9.6-1.8 1.8-2.1Z"/></svg>
    </span>}
    {role === "reviewer" && <span role="img" aria-label="审核员" title="审核员" className={styles.reviewMark}>
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3 8 3 3 6.8-7" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
    </span>}
  </span>;
}

export function AccountName({ name, account, singleLine = false }: { name: string; account: AccountRoles; singleLine?: boolean }) {
  const role = accountWorkRole(account);
  return <span className={styles.nameLine} data-single-line={singleLine || undefined}>
    <span className={styles.name} title={name}>{name}</span>
    {role === "designer" && <small className={styles.artistPill}>画师</small>}
    {role === "reviewer" && <small className={styles.reviewPill}>审核员</small>}
    {account.isAdmin && <small className={styles.adminPill}>管理员</small>}
  </span>;
}
