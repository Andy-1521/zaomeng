"use client";

import { accountRole, accountRoleLabels, type AccountProfile, type AccountRoles } from "@/lib/accountIdentity";
import VipAvatarBadge from "./VipAvatarBadge";
import styles from "./VipAvatarBadge.module.css";

const defaultAvatar = "/images/avatar.png";
const roleIcons = {
  designer: <path d="m12.2 2.1 1.7 1.7-6.5 7-2.1-2.1 6.9-6.6ZM4.7 9.5l1.9 1.8c-.3 2.1-2.1 2.7-5 2.5.9-.7 1.2-1.3 1.3-2.2.1-.9.6-1.8 1.8-2.1Z" />,
  reviewer: <path d="m3 8 3 3 6.8-7" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />,
  admin: <path d="M8 1 14 3.4v4.1c0 3.7-2.9 6.2-6 7.5-3.1-1.3-6-3.8-6-7.5V3.4L8 1Zm0 3.3L4.6 5.6v2c0 2.3 1.5 4 3.4 5 1.9-1 3.4-2.7 3.4-5v-2L8 4.3Z" />,
};

export function AccountAvatar({ account, size = 32, square = false }: {
  account: AccountRoles & { avatar?: string | null };
  size?: number;
  square?: boolean;
}) {
  const role = accountRole(account);
  return <span className={styles.avatar} style={{ width: size, height: size }}>
    <img alt="" src={account.avatar || defaultAvatar} className={square ? "size-full rounded-2xl object-cover" : "size-full rounded-full object-cover"}
      onError={event => { if (event.currentTarget.getAttribute("src") !== defaultAvatar) event.currentTarget.src = defaultAvatar; }} />
    <VipAvatarBadge isVip={account.isVip} vipCents={account.vipCents} roundedSquare={square}/>
    {role !== "user" && <span role="img" aria-label={accountRoleLabels[role]} title={accountRoleLabels[role]} data-role={role} className={styles.roleMark}>
      <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">{roleIcons[role]}</svg>
    </span>}
  </span>;
}

export function AccountName({ name, singleLine = false }: { name: string; singleLine?: boolean }) {
  return <span className={styles.name} data-single-line={singleLine || undefined} title={name}>{name}</span>;
}

export function AccountIdentity({ account, size = 24 }: { account: AccountProfile; size?: number }) {
  return <span className={styles.inlineIdentity}>
    <AccountAvatar account={account} size={size}/><AccountName name={account.name} singleLine/>
  </span>;
}
