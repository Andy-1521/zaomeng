export class DispatchCancellationError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export type CancellationAction = 'request' | 'approve' | 'reject' | 'direct';
export type CancellationEntry = { action: CancellationAction; reason: string; actorId: string; at: string };
export type CancellationChange = {action: CancellationAction; reason: string; version: number};
export const cancellationLabels = {request:'已申请取消', approve:'取消申请已通过', reject:'取消申请未通过', direct:'订单已取消'};

export function cancellationPending(history:unknown) {
  return Array.isArray(history) && history.at(-1)?.action === 'request';
}

export function parseCancellationChange(value: unknown): CancellationChange {
  const body = value as Partial<CancellationChange> | null;
  if (!body || !Object.hasOwn(cancellationLabels, String(body.action)) || !Number.isSafeInteger(body.version) ||
    typeof body.reason !== 'string' || !body.reason.trim() || body.reason.trim().length > 300) {
    throw new DispatchCancellationError('请填写 1 至 300 字的原因并刷新订单状态', 400);
  }
  return {action:body.action!, reason:body.reason.trim(), version:body.version!};
}

export function checkCancellationChange(order: {status:string; userId:string; reviewerId?:string|null; deliveredAt?:unknown; confirmedAt?:unknown},
  history:CancellationEntry[], actor:{id:string; isAdmin:boolean; isReviewer?:boolean}, change:CancellationChange) {
  if (change.action === 'request' ? order.userId !== actor.id : !(actor.isAdmin || actor.isReviewer && order.reviewerId === actor.id))
    throw new DispatchCancellationError('无权操作此订单',403);
  if (order.status !== 'in_progress' || order.deliveredAt || order.confirmedAt) throw new DispatchCancellationError('仅可取消制作中且尚未交付的订单',409);
  const pending = cancellationPending(history);
  if (history.length !== change.version || (change.action === 'request' && pending) || (['approve','reject'].includes(change.action) && !pending))
    throw new DispatchCancellationError('申请状态已变化，请刷新订单',409);
}

export function canCancelPendingOrder(order?: {status:string; designerName?:string|null; designerUserId?:string|null} | null) {
  if (!order) throw new DispatchCancellationError("订单不存在", 404);
  if (order.status === "cancelled") return false;
  if (order.status !== "pending_assignment" || order.designerName || order.designerUserId) {
    throw new DispatchCancellationError("订单已被接单，无法取消", 409);
  }
  return true;
}
