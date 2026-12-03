export const dispatchGroupLabels = {
  all: "全部",
  processing: "处理中",
  review: "待确认",
  aftersale: "售后中",
  completed: "已完成",
  cancelled: "已取消",
} as const;

export type DispatchOrderGroup = keyof typeof dispatchGroupLabels;

export function parseDispatchGroup(value: string | null): DispatchOrderGroup {
  return value && Object.hasOwn(dispatchGroupLabels, value) ? value as DispatchOrderGroup : "all";
}

export function getDispatchGroup(status: string, hasAfterSale: boolean, revisionAwaitingReview = false) {
  if (status === "cancelled") return "cancelled";
  if (status === "completed") return "completed";
  if (status === "delivered") return hasAfterSale && !revisionAwaitingReview ? "aftersale" : "review";
  return "processing";
}
