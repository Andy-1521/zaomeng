export type NotificationItem = {
  id: string;
  kind: 'wallet' | 'market' | 'support' | 'dispatch' | 'admin-market' | 'admin-support';
  title: string;
  description: string;
  href: string;
  status?: string;
  tone: 'info' | 'success' | 'warning' | 'danger';
  createdAt?: string | null;
  actionable?: boolean;
  chat?: { orderId: string; messageId: string };
};
export type InboxItem = NotificationItem & { key: string; read: boolean };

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
