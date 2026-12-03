import type { DispatchView } from "./dispatchView";

export type DispatchRole = { isAdmin: boolean; isDesigner: boolean; isReviewer?: boolean };

export function canAccessDispatchView(role: DispatchRole, view: DispatchView) {
  if (role.isAdmin || (view === "hall" && role.isReviewer)) return true;
  if (view === "mine") return !role.isDesigner;
  return role.isDesigner;
}

export function canClaimDispatchOrders(role: DispatchRole) {
  return role.isAdmin || role.isDesigner;
}

export const hallStatuses = ["all", "pending_assignment", "in_progress", "delivered", "aftersale", "completed", "cancelled"] as const;
export type HallStatus = typeof hallStatuses[number];

export function getHallStatus(admin: boolean, value: string | null): HallStatus {
  if (!admin) return "pending_assignment";
  return hallStatuses.find(status => status === value) ?? "all";
}

export function isDispatchHallOrder(order: { status: string }, admin = false) {
  return admin || order.status === "pending_assignment";
}
