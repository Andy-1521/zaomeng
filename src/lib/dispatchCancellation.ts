export class DispatchCancellationError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function canCancelPendingOrder(order?: {status:string; designerName?:string|null; designerUserId?:string|null} | null) {
  if (!order) throw new DispatchCancellationError("订单不存在", 404);
  if (order.status === "cancelled") return false;
  if (order.status !== "pending_assignment" || order.designerName || order.designerUserId) {
    throw new DispatchCancellationError("订单已被接单，无法取消", 409);
  }
  return true;
}
