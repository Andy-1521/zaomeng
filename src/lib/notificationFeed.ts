import { dispatchReviewsHref } from "./dispatchView";

export type NotificationItem = {
  id: string;
  kind: 'wallet' | 'market' | 'support' | 'dispatch' | 'admin-market' | 'admin-support' | 'admin-artwork';
  title: string;
  description: string;
  href: string;
  status?: string;
  tone: 'info' | 'success' | 'warning' | 'danger';
  createdAt?: string | null;
  actionable?: boolean;
  actionLabel?: string;
  orderId?: string;
  orderTitle?: string;
  deliveryVersion?: number;
  pendingClaim?: boolean;
  reviewDelivery?: boolean;
  chat?: { orderId: string; messageId: string };
};
export type InboxItem = NotificationItem & { key: string; read: boolean };

export function artworkReviewNotification(job: {
  jobId: string; orderNumber: string; title: string; status: string; version: number; updatedAt: string;
}): NotificationItem | null {
  if (job.status !== 'review' && job.status !== 'failed') return null;
  const failed = job.status === 'failed';
  return {
    id: `artwork-${job.jobId}-${job.status}-${job.version}`, kind: 'admin-artwork',
    title: `${job.orderNumber} · ${job.title}`,
    description: failed ? '自动制作遇到问题，需要管理员介入。' : `V${job.version} 已就绪，等待管理员审稿。`,
    href: dispatchReviewsHref(job.jobId),
    actionable: true, actionLabel: failed ? '查看介入原因' : '打开审稿',
    tone: failed ? 'danger' : 'warning', createdAt: job.updatedAt,
  };
}

export function notificationTime(value?: string | null) {
  if (!value) return 0;
  const iso = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  return Date.parse(iso) || 0;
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

export function groupNotifications(items: InboxItem[]) {
  const byKey = new Map<string, InboxItem[]>();
  for (const item of sortFeed(items)) {
    const orderId = item.orderId ?? item.chat?.orderId;
    const key = orderId ? 'order-' + orderId : 'event-' + item.key;
    const group = byKey.get(key);
    if (group) group.push(item);
    else byKey.set(key, [item]);
  }
  const groups = Array.from(byKey, ([key, events]) => {
    const action = events.find(item => item.actionable);
    const unreadChat = events.find(item => item.chat && !item.read);
    const section: NotificationSection = action ? 'action' : unreadChat ? 'chat' : 'updates';
    const primary = action ?? unreadChat ?? events[0];
    return { key, section, primary, items: events, unreadCount: events.filter(item => !item.read).length };
  });
  const rank = { action: 0, chat: 1, updates: 2 };
  return groups.sort((a, b) => rank[a.section] - rank[b.section]);
}
