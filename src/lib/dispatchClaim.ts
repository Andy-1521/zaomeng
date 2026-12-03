type ClaimableDispatch = { userId: string; status: string };

export function getDispatchClaimError(order: ClaimableDispatch, actorId: string) {
  if (order.userId === actorId) return "不能接自己发布的需求";
  if (order.status === "cancelled") return "该需求已由买家取消";
  if (order.status !== "pending_assignment") return "该需求已被其他设计师接单";
  return null;
}
