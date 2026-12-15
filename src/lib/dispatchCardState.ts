export function toggleDispatchCard(currentId: string | null, nextId: string): string | null {
  return currentId === nextId ? null : nextId;
}

const dispatchStatusLabels: Record<string, string> = {
  pending_assignment: "待接单",
  in_progress: "处理中",
  delivered: "待确认",
  aftersale: "售后中",
  completed: "已完成",
  cancelled: "已取消",
};

export function getDispatchStatusLabel(status: string) {
  return dispatchStatusLabels[status] || "处理中";
}

export function buyerProgress(status: string, job?: {status: string; flatStage: string | null; round: number}) {
  if (!job || !["in_progress", "delivered", "completed"].includes(status)) return;
  const revision = status !== "in_progress" || job.round > 0;
  const plate = job.flatStage === "approved";
  switch (job.status) {
    case "queued": return plate ? "等待分层" : revision ? "等待修稿" : "等待制作";
    case "processing": return plate ? "PSD 分层中" : revision ? "画师修稿中" : "画师制作中";
    case "review": return plate ? "PSD 复核中" : revision ? "修改稿审核中" : job.flatStage === "preview" ? "效果图审核中" : "稿件审核中";
    case "failed": return "待平台跟进";
  }
}

export function dispatchTimestamp(value: string) {
  const sqlUtc = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value);
  return Date.parse(sqlUtc ? value.replace(" ", "T") + "Z" : value);
}

export function formatDispatchWaitTime(createdAt: string, now = Date.now()) {
  const created = dispatchTimestamp(createdAt);
  if (!Number.isFinite(created)) return "刚刚发布";

  const elapsedMs = Math.max(0, now - created);
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return "刚刚发布";
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  const remainingMinutes = minutes % 60;
  const duration = `${days ? `${days}天` : ""}${hours ? `${hours}小时` : ""}${remainingMinutes ? `${remainingMinutes}分` : ""}`;
  return `已等${duration}`;
}

export function estimateServerClockOffset(serverTime: string, requestStartedAt: number, responseReceivedAt: number) {
  const serverTimestamp = Date.parse(serverTime);
  if (!Number.isFinite(serverTimestamp) || !Number.isFinite(requestStartedAt) || !Number.isFinite(responseReceivedAt)) return 0;
  return Math.round(serverTimestamp - (requestStartedAt + responseReceivedAt) / 2);
}
