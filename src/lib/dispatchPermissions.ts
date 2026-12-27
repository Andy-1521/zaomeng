import { DISPATCH_TITLE, type DispatchView } from "./dispatchView";

export type DispatchRole = { isAdmin?: boolean; isDesigner?: boolean; isReviewer?: boolean };

export function canAccessDispatchView(role: DispatchRole, view: DispatchView) {
  if (role.isAdmin) return true;
  if (view === "mine") return !role.isDesigner;
  return !!role.isDesigner;
}

export function canDeliverDispatchOrders(role: DispatchRole) {
  return !!(role.isAdmin || role.isDesigner);
}

export function canReviewDispatchOrders(role: DispatchRole) {
  return !!role.isAdmin;
}

export function dispatchLandingView(role: DispatchRole): DispatchView {
  return canAccessDispatchView(role, "hall") ? "hall" : "mine";
}

export function dispatchWorkLinks(role: DispatchRole) {
  const view = dispatchLandingView(role);
  return [{ href: `/dispatch?view=${view}`, label: DISPATCH_TITLE }];
}

export const hallStatuses = ["all", "pending_assignment", "in_progress", "delivered", "aftersale", "completed", "cancelled"] as const;
export type HallStatus = typeof hallStatuses[number];

export const dispatchTasks = ['producing', 'artwork', 'reply', 'intervention', 'resolved'] as const;
export type DispatchTask = typeof dispatchTasks[number];
export type DispatchHallFilter = HallStatus | DispatchTask;

export function isDispatchTask(value: string | null): value is DispatchTask {
  return dispatchTasks.some(task => task === value);
}

export function getDispatchHallFilter(staff: boolean, value: string | null): DispatchHallFilter {
  return staff && isDispatchTask(value) ? value : getHallStatus(staff, value);
}

export function getHallStatus(_admin: boolean, value: string | null): HallStatus {
  return hallStatuses.find(status => status === value) ?? "all";
}

type DeliveryParticipant = DispatchRole & { id: string; username: string };
type ArtistAssignment = { designerUserId?: string | null; designerName?: string | null };
type DeliveredOrder = ArtistAssignment & { status: string; userId?: string };

export function isAssignedDispatchArtist(order: ArtistAssignment, actor: DeliveryParticipant) {
  return canDeliverDispatchOrders(actor) && (order.designerUserId
    ? order.designerUserId === actor.id
    : Boolean(order.designerName && order.designerName === actor.username));
}

export function isDispatchHallOrder(order: DeliveredOrder, actor: DeliveryParticipant) {
  return canReviewDispatchOrders(actor) || (canAccessDispatchView(actor, "hall") &&
    (order.status === "pending_assignment" || isAssignedDispatchArtist(order, actor)));
}

export function dispatchDeliveryAccess(order: DeliveredOrder, actor: DeliveryParticipant) {
  if (order.status !== "delivered" && order.status !== "completed") return null;
  if (order.userId === actor.id) return order.status === "completed" ? "original" : "preview";
  if (canReviewDispatchOrders(actor)) return "original";
  return isAssignedDispatchArtist(order, actor) ? "original" : null;
}
