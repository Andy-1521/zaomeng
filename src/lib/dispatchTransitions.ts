type DispatchOrderForDelivery = {
  userId?: string;
  status: string;
  designerName?: string | null;
  designerUserId?: string | null;
};

type DispatchDesigner = { id: string; username: string };

export function isDispatchTransitionAllowed(
  order: DispatchOrderForDelivery,
  expected: { status: string; userId?: string; designer?: DispatchDesigner },
) {
  if (order.status !== expected.status) return false;
  if (expected.userId && order.userId !== expected.userId) return false;
  if (expected.designer && (order.designerUserId
    ? order.designerUserId !== expected.designer.id
    : order.designerName !== expected.designer.username)) return false;
  return true;
}

export function canDeliverDispatchOrder(order: DispatchOrderForDelivery, designer: DispatchDesigner, hasAfterSale = false) {
  return Boolean(order.designerName)
    && isDispatchTransitionAllowed(order, { status: hasAfterSale && order.status === "delivered" ? "delivered" : "in_progress", designer });
}

export function canConfirmDispatchOrder(order: { userId: string; status: string }, userId: string) {
  return isDispatchTransitionAllowed(order, { status: "delivered", userId });
}
