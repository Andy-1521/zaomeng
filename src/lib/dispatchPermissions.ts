import { accountWorkRole } from "./accountIdentity";
import type { DispatchView } from "./dispatchView";

export type DispatchRole = { isAdmin?: boolean; isDesigner?: boolean; isReviewer?: boolean };

export function canAccessDispatchView(role: DispatchRole, view: DispatchView) {
  if (role.isAdmin || (view === "hall" && role.isReviewer)) return true;
  if (view === "mine") return !role.isDesigner;
  return !!role.isDesigner;
}

export function canDeliverDispatchOrders(role: DispatchRole) {
  return !!(role.isAdmin || role.isDesigner);
}

export function canReviewDispatchOrders(role: DispatchRole) {
  return !!(role.isAdmin || accountWorkRole(role) === "reviewer");
}

export function dispatchLandingView(role: DispatchRole): DispatchView {
  return canAccessDispatchView(role, "hall") ? "hall" : "mine";
}

export function dispatchWorkLinks(role: DispatchRole) {
  const links = [];
  if (canAccessDispatchView(role, "hall")) links.push({href:"/dispatch?view=hall", label:"接单大厅"});
  if (canReviewDispatchOrders(role)) links.push({href:"/dispatch?view=hall&status=in_progress", label:"制作与审稿"},
    {href:"/dispatch?view=hall&status=aftersale", label:"售后工单"});
  if (canAccessDispatchView(role, "accepted")) links.push({href:"/dispatch?view=accepted", label:"我接的单"});
  if (canAccessDispatchView(role, "mine")) links.push({href:"/dispatch?view=mine", label:"我的派单"});
  return links;
}

export const hallStatuses = ["all", "pending_assignment", "in_progress", "delivered", "aftersale", "completed", "cancelled"] as const;
export type HallStatus = typeof hallStatuses[number];

export const dispatchTasks = ['artwork', 'reply', 'intervention', 'resolved'] as const;
export type DispatchTask = typeof dispatchTasks[number];
export type DispatchHallFilter = HallStatus | DispatchTask;

export function isDispatchTask(value: string | null): value is DispatchTask {
  return dispatchTasks.some(task => task === value);
}

export function getDispatchHallFilter(staff: boolean, value: string | null): DispatchHallFilter {
  return staff && isDispatchTask(value) ? value : getHallStatus(staff, value);
}

export function getHallStatus(admin: boolean, value: string | null): HallStatus {
  if (!admin) return "pending_assignment";
  return hallStatuses.find(status => status === value) ?? "all";
}

export function isDispatchHallOrder(order: { status: string }, admin = false) {
  return admin || order.status === "pending_assignment";
}

type DeliveryParticipant = {
  id: string; username: string; isAdmin?: boolean; isDesigner?: boolean; isReviewer?: boolean;
};
type DeliveredOrder = {
  status: string; userId?: string; designerUserId?: string | null; designerName?: string | null;
};

export function dispatchDeliveryAccess(order: DeliveredOrder, actor: DeliveryParticipant) {
  if (order.status !== "delivered" && order.status !== "completed") return null;
  if (order.userId === actor.id) return order.status === "completed" ? "original" : "preview";
  if (canReviewDispatchOrders(actor)) return "original";
  const assigned = order.designerUserId ? order.designerUserId === actor.id :
    Boolean(order.designerName && order.designerName === actor.username);
  return actor.isDesigner && assigned ? "original" : null;
}
