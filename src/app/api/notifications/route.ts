import { NextRequest, NextResponse } from 'next/server';
import { marketManager, userManager } from '@/storage/database';
import { getCookieUser } from '@/lib/serverAuth';
import { readDevPreviewUserById } from '@/lib/devPreviewUser';
import { isLocalSupportPreviewRequest, listDevPreviewSupportTickets } from '@/lib/devPreviewSupportTickets';
import { readLocalPreviewMarketItems } from '@/lib/localPreviewMarket';
import { listPreviewDispatchOrders } from '@/lib/localPreviewDispatchOrders';
import { supportTicketManager } from '@/storage/database/supportTicketManager';
import { dispatchOrderManager } from '@/storage/database/dispatchOrderManager';
import type { SupportTicket } from '@/storage/database/shared/schema';

type NotificationTone = 'info' | 'success' | 'warning' | 'danger';
type NotificationKind = 'market' | 'support' | 'dispatch' | 'admin-market' | 'admin-support' | 'admin-dispatch';

type NotificationItem = {
  id: string;
  kind: NotificationKind;
  title: string;
  description: string;
  href: string;
  status?: string;
  tone: NotificationTone;
  createdAt?: string | null;
  actionable?: boolean;
};

type MarketNotificationSource = {
  id?: string;
  title?: string | null;
  status?: string | null;
  rejectionReason?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  approvedAt?: string | null;
};

type DispatchNotificationSource = {
  id?: string;
  title?: string | null;
  status?: string | null;
  designerName?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
};

function isDatabaseUnavailable(error: unknown) {
  const message = [
    error instanceof Error ? error.message : '',
    error instanceof Error && error.cause instanceof Error ? error.cause.message : '',
  ].join(' ');
  return message.includes('ECONNREFUSED') || message.includes('ETIMEDOUT') || message.includes('connect ');
}

function ticketStatusLabel(status: string) {
  return ({ pending: '待处理', processing: '处理中', resolved: '已解决', closed: '已关闭' } as Record<string, string>)[status] || status;
}

function marketStatusLabel(status: string) {
  return ({ pending: '待审核', approved: '已通过', rejected: '未通过', delisted: '已下架' } as Record<string, string>)[status] || status;
}

function supportTone(status: string): NotificationTone {
  if (status === 'resolved') return 'success';
  if (status === 'closed') return 'info';
  if (status === 'processing') return 'warning';
  return 'info';
}

function marketTone(status: string): NotificationTone {
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'danger';
  if (status === 'pending') return 'warning';
  return 'info';
}

function dispatchStatusLabel(status: string) {
  return ({ pending_assignment: '待接单', in_progress: '制作中', delivered: '待确认', completed: '已完成' } as Record<string, string>)[status] || status;
}

function dispatchTone(status: string): NotificationTone {
  if (status === 'completed') return 'success';
  if (status === 'delivered') return 'warning';
  if (status === 'in_progress') return 'info';
  return 'info';
}

function toDispatchNotification(order: DispatchNotificationSource): NotificationItem | null {
  const id = String(order.id || '');
  const status = String(order.status || '');
  if (!id || !status) return null;
  const label = dispatchStatusLabel(status);
  const title = typeof order.title === 'string' && order.title.trim() ? order.title.trim() : '手机壳彩绘派单';
  const designer = order.designerName ? `画师：${order.designerName}` : '';
  const description = status === 'delivered'
    ? `${title} 已提交交付，请确认收货${designer ? `，${designer}` : ''}`
    : `${title} 当前${label}${designer ? `，${designer}` : ''}`;
  return {
    id: `dispatch-${id}`,
    kind: 'dispatch',
    title: `派单${label}`,
    description,
    href: '/dispatch?view=mine',
    status: label,
    tone: dispatchTone(status),
    createdAt: order.updatedAt || order.createdAt || null,
    actionable: status === 'delivered',
  };
}

function toSupportNotification(ticket: SupportTicket | Awaited<ReturnType<typeof listDevPreviewSupportTickets>>[number]): NotificationItem {
  const status = String(ticket.status || 'pending');
  const label = ticketStatusLabel(status);
  const note = 'adminNote' in ticket && ticket.adminNote ? `管理员回复：${ticket.adminNote}` : '';
  return {
    id: `support-${ticket.id}`,
    kind: 'support',
    title: `反馈${label}`,
    description: note || ticket.title || '你的反馈有新状态',
    href: '/support',
    status: label,
    tone: supportTone(status),
    createdAt: ticket.updatedAt || ticket.createdAt || null,
    actionable: status === 'processing' || status === 'resolved',
  };
}

function toMarketNotification(item: MarketNotificationSource): NotificationItem | null {
  const id = String(item.id || '');
  const status = String(item.status || '');
  if (!id || !status) return null;
  const label = marketStatusLabel(status);
  const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : '上架素材';
  const description = status === 'rejected' && item.rejectionReason
    ? `原因：${item.rejectionReason}`
    : `${title} ${label}`;
  return {
    id: `market-${id}`,
    kind: 'market',
    title: `素材${label}`,
    description,
    href: '/market?tab=mine',
    status: label,
    tone: marketTone(status),
    createdAt: item.updatedAt || item.approvedAt || item.createdAt || null,
    actionable: status === 'pending' || status === 'rejected',
  };
}

async function getCurrentAdminUser(request: NextRequest) {
  const cookieUser = getCookieUser(request);
  if (!cookieUser?.id) return null;

  try {
    const dbUser = await userManager.getUserById(cookieUser.id);
    return dbUser?.isAdmin ? dbUser : null;
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) {
      throw error;
    }
    const previewUser = await readDevPreviewUserById(cookieUser.id, true);
    return previewUser?.isAdmin ? previewUser : null;
  }
}

async function listUserSupportNotifications(request: NextRequest, userId: string) {
  try {
    return (await supportTicketManager.listTickets({ userId, limit: 8 })).map(toSupportNotification);
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    return (await listDevPreviewSupportTickets({ userId, limit: 8 })).map(toSupportNotification);
  }
}

async function listUserMarketNotifications(request: NextRequest, userId: string) {
  try {
    return (await marketManager.listUserItems(userId))
      .slice(0, 8)
      .map(toMarketNotification)
      .filter((item): item is NotificationItem => Boolean(item));
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    const items = await readLocalPreviewMarketItems(true);
    return (items || [])
      .filter((item) => item.sellerId === userId)
      .slice(0, 8)
      .map(toMarketNotification)
      .filter((item): item is NotificationItem => Boolean(item));
  }
}

async function listUserDispatchNotifications(request: NextRequest, userId: string) {
  try {
    return (await dispatchOrderManager.list({ userId, limit: 8 }))
      .map(toDispatchNotification)
      .filter((item): item is NotificationItem => Boolean(item));
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    return ((await listPreviewDispatchOrders(userId)) || [])
      .map(toDispatchNotification)
      .filter((item): item is NotificationItem => Boolean(item));
  }
}

async function getAdminMarketPendingNotification(request: NextRequest): Promise<NotificationItem | null> {
  let pendingCount = 0;
  try {
    pendingCount = await marketManager.countByStatus('pending');
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    const items = await readLocalPreviewMarketItems(true);
    pendingCount = (items || []).filter((item) => item.status === 'pending').length;
  }

  if (pendingCount <= 0) return null;
  return {
    id: 'admin-market-pending',
    kind: 'admin-market',
    title: '图市待审核',
    description: `${pendingCount} 个素材等待审核`,
    href: '/market?tab=pending',
    status: '待审核',
    tone: 'warning',
    createdAt: null,
    actionable: true,
  };
}

async function getAdminSupportPendingNotification(request: NextRequest): Promise<NotificationItem | null> {
  let tickets: Array<{ status: string }> = [];
  try {
    tickets = await supportTicketManager.listTickets({ status: 'pending', limit: 50 });
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    tickets = await listDevPreviewSupportTickets({ status: 'pending', limit: 50 });
  }

  if (tickets.length <= 0) return null;
  return {
    id: 'admin-support-pending',
    kind: 'admin-support',
    title: '用户反馈待处理',
    description: `${tickets.length} 条反馈等待处理`,
    href: '/admin/generations?tab=support-tickets',
    status: '待处理',
    tone: 'danger',
    createdAt: null,
    actionable: true,
  };
}

function sortNotifications(items: NotificationItem[]) {
  return [...items].sort((left, right) => {
    if (left.actionable !== right.actionable) return left.actionable ? -1 : 1;
    return Date.parse(right.createdAt || '') - Date.parse(left.createdAt || '');
  });
}

export async function GET(request: NextRequest) {
  try {
    const cookieUser = getCookieUser(request);
    if (!cookieUser?.id) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }

    const [supportItems, marketItems, dispatchItems, adminUser] = await Promise.all([
      listUserSupportNotifications(request, cookieUser.id),
      listUserMarketNotifications(request, cookieUser.id),
      listUserDispatchNotifications(request, cookieUser.id),
      getCurrentAdminUser(request),
    ]);

    const adminItems = adminUser
      ? (await Promise.all([
          getAdminMarketPendingNotification(request),
          getAdminSupportPendingNotification(request),
        ])).filter((item): item is NotificationItem => Boolean(item))
      : [];

    const items = sortNotifications([...adminItems, ...supportItems, ...marketItems, ...dispatchItems]).slice(0, 16);
    const actionableCount = items.filter((item) => item.actionable).length;

    return NextResponse.json({
      success: true,
      data: {
        items,
        totalCount: items.length,
        actionableCount,
      },
    });
  } catch (error) {
    console.error('[Notifications] 加载失败:', error);
    return NextResponse.json({ success: false, message: '加载通知失败，请稍后重试' }, { status: 500 });
  }
}
