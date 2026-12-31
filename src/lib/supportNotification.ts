import type { NotificationItem } from './notificationFeed';

// The inbox and the push worker must derive the same receipt from a staff reply.
export function toSupportNotification(ticket: {
  id: string; status: string; title: string; adminNote?: string | null; lastStaffMessage?: string | null;
  handledAt?: string | null; updatedAt?: string | null; createdAt: string;
}): NotificationItem {
  const status = String(ticket.status || 'pending');
  const label = ({ pending: '待处理', processing: '处理中', resolved: '已解决', closed: '已关闭' } as Record<string, string>)[status] || status;
  const note = ticket.adminNote ? `管理员回复：${ticket.adminNote}` : '';
  const reply = ticket.lastStaffMessage !== 'legacy' ? ticket.lastStaffMessage : null;
  return {
    id: reply ? `support-${ticket.id}-${reply}` : `support-${ticket.id}`,
    kind: 'support', title: note ? '客服回复了你的咨询' : `咨询${label}`,
    description: note || ticket.title || '你的反馈有新状态',
    href: '/support?ticket=' + encodeURIComponent(ticket.id),
    status: reply && status === 'pending' ? '处理中' : label,
    tone: status === 'resolved' ? 'success' : status === 'processing' ? 'warning' : 'info',
    createdAt: ticket.handledAt || ticket.updatedAt || ticket.createdAt || null,
    actionable: false,
  };
}
