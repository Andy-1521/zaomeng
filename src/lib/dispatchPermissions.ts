import type { DispatchView } from "./dispatchView";

export type DispatchRole = { isAdmin: boolean; isDesigner: boolean };

export function canAccessDispatchView(role: DispatchRole, view: DispatchView) {
  if (role.isAdmin) return true;
  if (view === "mine") return !role.isDesigner;
  return role.isDesigner;
}

export function canClaimDispatchOrders(role: DispatchRole) {
  return role.isAdmin || role.isDesigner;
}

export function isDispatchHallOrder(order: { status: string }) {
  return order.status === "pending_assignment";
}
