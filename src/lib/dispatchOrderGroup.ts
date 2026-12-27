import { dispatchTasks, type DispatchTask } from './dispatchPermissions';

export const dispatchGroupLabels = {
  all: "全部",
  processing: "处理中",
  review: "待确认",
  aftersale: "售后中",
  completed: "已完成",
  cancelled: "已取消",
} as const;

export type DispatchOrderGroup = keyof typeof dispatchGroupLabels;

export const dispatchPageSize = 20;
export const adminDispatchPageSize = 25;

export function dispatchPages(total: number | undefined, pageSize: number) {
  return total == null ? undefined : Math.max(1, Math.ceil(total / pageSize));
}

export function parseDispatchGroup(value: string | null): DispatchOrderGroup {
  return value && Object.hasOwn(dispatchGroupLabels, value) ? value as DispatchOrderGroup : "all";
}

export function getDispatchGroup(status: string, hasAfterSale: boolean, revisionAwaitingReview = false) {
  if (status === "cancelled") return "cancelled";
  if (status === "completed") return hasAfterSale ? "aftersale" : "completed";
  if (status === "delivered") return hasAfterSale && !revisionAwaitingReview ? "aftersale" : "review";
  return "processing";
}

type OrderCategory = "pending_assignment" | "in_progress" | "delivered" | "aftersale" | "completed" | "cancelled";

type CountRow = { category: OrderCategory; total: number } & Partial<Record<DispatchTask, number>>;

export function getDispatchCounts(rows: CountRow[]) {
  const counts = { all: 0, pending_assignment: 0, in_progress: 0, delivered: 0, aftersale: 0, completed: 0, cancelled: 0, processing: 0, review: 0,
    producing: 0, artwork: 0, reply: 0, intervention: 0, resolved: 0 };
  for (const row of rows) {
    counts[row.category] += row.total;
    counts.all += row.total;
    // Only first deliveries leave the production queue on submission. A repair may still be under review.
    if (row.category === 'in_progress') counts.producing += row.total - (row.artwork ?? 0);
    for (const task of dispatchTasks) if (task !== 'producing') counts[task] += row[task] ?? 0;
  }
  counts.processing = counts.pending_assignment + counts.in_progress;
  counts.review = counts.delivered;
  return counts;
}

export type DispatchCounts = ReturnType<typeof getDispatchCounts>;
