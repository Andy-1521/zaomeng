// Shared display fields for user accounts shown in orders, records and menus.
export type AccountRoles = {
  isDesigner?: boolean;
  isReviewer?: boolean;
  isAdmin?: boolean;
  isVip?: boolean;
  vipCents?: number;
};

export type AccountProfile = AccountRoles & { name: string; avatar?: string | null };
