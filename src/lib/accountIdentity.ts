// Shared display fields for user accounts shown in orders, records and menus.
export type AccountRoles = {
  isDesigner?: boolean;
  isReviewer?: boolean;
  isAdmin?: boolean;
  isVip?: boolean;
  vipCents?: number;
};

export type AccountProfile = AccountRoles & { name: string; avatar?: string | null };

export const accountRoleLabels = {user: "用户", admin: "管理员", designer: "画师", reviewer: "审核员"} as const;
export type AccountRole = keyof typeof accountRoleLabels;

// Retain the stored role for identity updates and audit, not as a live work role.
export function storedAccountRole(account: AccountRoles): AccountRole {
  if (account.isAdmin) return "admin";
  if (account.isDesigner) return "designer";
  return account.isReviewer ? "reviewer" : "user";
}

export function accountRole(account: AccountRoles): AccountRole {
  const stored = storedAccountRole(account);
  return stored === "reviewer" ? "user" : stored;
}

export function accountRoleFlags(role: AccountRole) {
  return {isAdmin: role === "admin", isDesigner: role === "designer", isReviewer: role === "reviewer"};
}

export function accountWorkRole(account: AccountRoles): "designer" | "reviewer" | null {
  const role = accountRole(account);
  return role === "designer" || role === "reviewer" ? role : null;
}

export function exclusiveWorkRolePatch<T extends AccountRoles>(patch: T) {
  const flags = [patch.isAdmin, patch.isDesigner, patch.isReviewer];
  if (flags.filter(Boolean).length > 1) throw new Error("只能选择一个身份");
  if (flags.some(Boolean)) return { ...patch, ...accountRoleFlags(storedAccountRole(patch)) };
  return patch;
}

export function ticketAccountName(account: AccountProfile) {
  if (!account.isReviewer) return account.name;
  return account.name.replace(/^审核员[ ·｜:：-]*/, "").trim() || account.name;
}
