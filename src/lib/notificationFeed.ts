import type { AccountProfile } from "./accountIdentity";
import { dispatchFailure, isWorkerInterruption } from './dispatchFailure';
import { dispatchDraftLabel } from "./dispatchDraftLabel";
import { dispatchReviewsHref } from "./dispatchView";
import { dispatchDeadlineSpan } from './dispatchCardState';

export type NotificationItem = {
  id: string;
  kind: 'wallet' | 'market' | 'support' | 'dispatch' | 'admin-market' | 'admin-support' | 'admin-artwork';
  title: string;
  description: string;
  artist?: AccountProfile;
  href: string;
  status?: string;
  tone: 'info' | 'success' | 'warning' | 'danger';
  createdAt?: string | null;
  actionable?: boolean;
  handled?: boolean;
  deadline?: string;
  alertType?: 'new-claim' | 'design-due' | 'review-ready' | 'revision-ready' | 'review-failed' | 'artist-question' | 'revision-assigned' | 'delivery-ready' | 'chat';
  actionLabel?: string;
  orderId?: string;
  orderTitle?: string;
  deliveryVersion?: number;
  artworkJobId?: string;
  artworkVersion?: number;
  pendingClaim?: boolean;
  reviewDelivery?: boolean;
  chat?: { orderId: string; messageId: string; beforeDelivery?: boolean };
};
export type InboxItem = NotificationItem & { key: string; read: boolean };

// Reading a task acknowledges the reminder. The workflow determines when it is handled.
export function isActiveNotification(item: InboxItem) {
  return !item.handled && (!item.read || item.actionable === true);
}

// A buyer who also reviews the order can receive both the acceptance event
// and the next production task. Only the latter still needs attention.
export function retireEarlierProgress<T extends NotificationItem>(items: T[]): T[] {
  const latest = new Map<string, number>();
  for (const item of items) {
    if (!item.orderId || !item.actionable || item.handled || item.chat) continue;
    const at = notificationTime(item.createdAt);
    if (at > (latest.get(item.orderId) ?? 0)) latest.set(item.orderId, at);
  }
  return items.map(item => {
    if (item.kind !== 'dispatch' || item.actionable || !item.orderId || item.id !== `dispatch-${item.orderId}` || item.status !== '制作中') return item;
    const at = notificationTime(item.createdAt);
    return at && at <= (latest.get(item.orderId) ?? 0) ? { ...item, handled:true } : item;
  });
}

export function artworkReviewNotification(job: {
  failureReason?:string|null; failureStage?:string|null; flatStage?:string|null;
  jobId: string; orderId?: string; deadline?: string; isRevision?: boolean; awaitingReply?:boolean; round?: number | null; fileVersion?: number | null; orderNumber: string; title: string; status: string; version: number; updatedAt: string;
}): NotificationItem | null {
  if (job.status !== 'review' && job.status !== 'failed') return null;
  const failed = job.status === 'failed';
  const draft = job.round == null && job.fileVersion == null
    ? (job.isRevision ? '修改稿' : '稿件') : dispatchDraftLabel(job.round ?? null, job.fileVersion);
  const question = failed && job.awaitingReply && !isWorkerInterruption(job.failureReason);
  const problem = dispatchFailure(job.failureReason,job.failureStage);
  const actionLabel = question ? '回复画师' : failed ? problem.label : job.flatStage === 'preview' ? '审核效果图' : job.flatStage === 'approved' ? '审核 PSD' : job.isRevision ? '复审修改稿' : '打开审稿';
  return {
    id: `artwork-${job.jobId}-${job.status}-${job.version}`, kind: 'admin-artwork',
    title: `${job.orderNumber} · ${job.title}`,
    orderId: job.orderId, orderTitle: job.title, deadline: job.deadline, artworkJobId: job.jobId, artworkVersion: job.version,
    alertType: question ? 'artist-question' : failed ? 'review-failed' : job.isRevision ? 'revision-ready' : 'review-ready',
    description: question ? `${draft}有待确认的问题，请回复画师。` : failed ? problem.advice : job.isRevision ? `${draft}已就绪，请核对修改内容。` : `${draft}已就绪，等待审稿。`,
    href: dispatchReviewsHref(job.jobId),
    actionable: true, actionLabel,
    tone: failed && !question ? 'danger' : 'warning', createdAt: job.updatedAt,
  };
}

export function notificationTime(value?: string | null) {
  if (!value) return 0;
  const iso = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  return Date.parse(iso) || 0;
}

// All production and review reminders use the same handover deadline, including urgent orders.
export function deadlineStage(item: Pick<NotificationItem,'actionable'|'deadline'>, now = Date.now()) {
  if (!item.actionable || !item.deadline) return null;
  const remaining = Date.parse(item.deadline) - now;
  if (!Number.isFinite(remaining) || remaining > 2 * 3600000) return null;
  return remaining <= 0 ? 'overdue' : 'soon';
}

export function deadlineLabel(item: Pick<NotificationItem,'actionable'|'deadline'>, now = Date.now()) {
  if (!item.actionable || !item.deadline) return '';
  const time = Date.parse(item.deadline);
  if (!Number.isFinite(time)) return '';
  const span = dispatchDeadlineSpan(time,now);
  if (!span) return '刚到期';
  if (time <= now) return '已超时 ' + span;
  if (deadlineStage(item, now)) return '距交付 ' + span;
  return new Intl.DateTimeFormat('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit',hour12:false,timeZone:'Asia/Shanghai' }).format(time) + ' 前交付';
}

export function compareNotificationPriority(a: NotificationItem, b: NotificationItem, now = Date.now()) {
  const rank = (item: NotificationItem) => {
    const stage = deadlineStage(item, now);
    return stage === 'overdue' ? 0 : stage === 'soon' ? 1 : 2;
  };
  const priority = rank(a) - rank(b);
  if (priority) return priority;
  if (deadlineStage(a, now)) {
    const difference = Date.parse(a.deadline!) - Date.parse(b.deadline!);
    if (difference) return difference;
  }
  return notificationTime(b.createdAt) - notificationTime(a.createdAt) || a.id.localeCompare(b.id);
}

export function sortFeed<T extends NotificationItem>(items: T[]) {
  return [...items].sort((a,b) => notificationTime(b.createdAt) - notificationTime(a.createdAt) || a.id.localeCompare(b.id));
}

export function countUnreadChats(items: InboxItem[]) {
  const counts: Record<string, number> = Object.create(null);
  for (const { chat, read } of items) {
    if (chat && !read) counts[chat.orderId] = (counts[chat.orderId] || 0) + 1;
  }
  return counts;
}

export function renderedChatKeys(items: (Pick<InboxItem, 'chat' | 'key'> & { read?: boolean })[], orderId: string, messageIds: string[]) {
  const rendered = new Set(messageIds);
  return items.filter(item => !item.read && item.chat?.orderId === orderId && rendered.has(item.chat.messageId))
    .map(item => item.key);
}

export type NotificationSection = 'action' | 'chat' | 'updates';

export function groupNotifications(items: InboxItem[], now = Date.now()) {
  const byKey = new Map<string, InboxItem[]>();
  for (const item of sortFeed(items)) {
    const orderId = item.orderId ?? item.chat?.orderId;
    const key = orderId ? 'order-' + orderId : 'event-' + item.key;
    const group = byKey.get(key);
    if (group) group.push(item);
    else byKey.set(key, [item]);
  }
  const groups = Array.from(byKey, ([key, events]) => {
    const action = events.filter(item => item.actionable && !item.handled).sort((a,b)=>compareNotificationPriority(a,b,now))[0];
    const unreadChat = events.find(item => item.chat && !item.read);
    const section: NotificationSection = action ? 'action' : unreadChat ? 'chat' : 'updates';
    const primary = action ?? unreadChat ?? events[0];
    return { key, section, primary, items: events, unreadCount: events.filter(item => !item.read).length };
  });
  const rank = { action: 0, chat: 1, updates: 2 };
  return groups.sort((a, b) => rank[a.section] - rank[b.section] || (a.section === 'action' ? compareNotificationPriority(a.primary,b.primary,now) : 0));
}
