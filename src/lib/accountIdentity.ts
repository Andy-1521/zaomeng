// Shared display fields for user accounts shown in orders, records and menus.
export type AccountRoles = {
  isDesigner?: boolean;
  isReviewer?: boolean;
  isAdmin?: boolean;
  isVip?: boolean;
  vipCents?: number;
};

export type AccountProfile = AccountRoles & { name: string; avatar?: string | null };

// Older accounts could hold both jobs. Keep the artist job until an admin changes it.
export function accountWorkRole(account: AccountRoles): "designer" | "reviewer" | null {
  if (account.isDesigner) return "designer";
  return account.isReviewer ? "reviewer" : null;
}

export function exclusiveWorkRolePatch<T extends AccountRoles>(patch: T) {
  if (patch.isDesigner && patch.isReviewer) throw new Error("画师和审核员只能选择一个");
  if (patch.isDesigner) return { ...patch, isReviewer: false };
  if (patch.isReviewer) return { ...patch, isDesigner: false };
  return patch;
}
