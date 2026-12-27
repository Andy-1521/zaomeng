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

export function buyerProgress(status: string, job?: {status: string}) {
  if (!job || !["in_progress", "delivered", "completed"].includes(status)) return;
  switch (job.status) {
    case "queued":
    case "processing":
    case "review": return "处理中";
    case "failed": return "待平台跟进";
  }
}

export function dispatchTimestamp(value: string) {
  const sqlUtc = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value);
  return Date.parse(sqlUtc ? value.replace(" ", "T") + "Z" : value);
}

// Round time left up and elapsed time down, including at the deadline itself.
export function dispatchDeadlineSpan(due:number, now:number, compact=false) {
  const minutes = Math.abs(Math.ceil((due-now)/60_000));
  if (!minutes) return '';
  const hours = Math.floor(minutes/60);
  const space = compact ? '' : ' ';
  const part = (n:number, unit:string) => n ? `${n}${space}${unit}` : '';
  if (due <= now && hours >= 24) return [part(Math.floor(hours/24),'天'),part(hours%24,'小时')].filter(Boolean).join(space);
  return [part(hours,'小时'),part(minutes%60,hours || compact ? '分' : '分钟')].filter(Boolean).join(space);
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
