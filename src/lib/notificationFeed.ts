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
};
export type InboxItem = NotificationItem & { key: string; read: boolean };

export function notificationTime(value?: string | null) {
  if (!value) return 0;
  const iso = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  return Date.parse(iso) || 0;
}

export function sortFeed(items: NotificationItem[]) {
  return [...items].sort((a,b) => notificationTime(b.createdAt) - notificationTime(a.createdAt) || a.id.localeCompare(b.id));
}
