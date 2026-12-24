import { NextRequest, NextResponse } from 'next/server';
import { marketManager, userManager } from '@/storage/database';
import { accountProfiles } from "@/lib/dispatchAccountBadges";
import type { AccountProfile } from "@/lib/accountIdentity";
import { getCookieUser } from '@/lib/serverAuth';
import { readDevPreviewUserById } from '@/lib/devPreviewUser';
import { isLocalSupportPreviewRequest, listDevPreviewSupportTickets } from '@/lib/devPreviewSupportTickets';
import { readLocalPreviewMarketItems } from '@/lib/localPreviewMarket';
import { listPreviewDispatchOrders, previewDeliverySummaries } from '@/lib/localPreviewDispatchOrders';
import { getOrdersWithAfterSale, listDispatchChatNotifications } from '@/lib/dispatchAfterSale';
import { supportTicketManager } from '@/storage/database/supportTicketManager';
import { listAfterSaleIntake, listArtistRevisionTasks, listArtworkNotifications, listCancellationRequests } from "@/storage/database/dispatchNotificationManager";
import { notificationHeld, pendingCancellationSql } from '@/storage/database/dispatchHolds';
import { dispatchTimestamp } from "@/lib/dispatchCardState";
import { dispatchOrderManager } from '@/storage/database/dispatchOrderManager';
import { cancellationLabels, cancellationPending, type CancellationEntry } from '@/lib/dispatchCancellation';
import type { SupportTicket } from '@/storage/database/shared/schema';

import { getDispatchGroup } from "@/lib/dispatchOrderGroup";
import { formatDiamonds } from "@/lib/diamondWallet";
import { isActiveNotification, renderedChatKeys, sortFeed, type NotificationItem } from '@/lib/notificationFeed';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getMysqlPool } from '@/storage/database/client';
import type { RowDataPacket } from 'mysql2/promise';

type NotificationTone = NotificationItem['tone'];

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
  interventionMessageId?:string|null;
  cancellationHistory?: CancellationEntry[] | null;
  id: string; orderNumber: string; userId: string; title: string; status: string;
  confirmedAt?: string | null; deliveryHours: number; designerUserId?: string | null; designerName: string | null; createdAt: string; updatedAt: string | null;
};

function isDatabaseUnavailable(error: unknown) {
  const message = [
    error instanceof Error ? error.message : '',
    error instanceof Error && error.cause instanceof Error ? error.cause.message : '',
  ].join(' ');
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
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

function orderDeadline(createdAt: string | Date, hours: number) {
  const start = createdAt instanceof Date ? createdAt.getTime() : dispatchTimestamp(createdAt);
  return Number.isFinite(start) && hours > 0 ? new Date(start + hours * 3600000).toISOString() : undefined;
}

type DispatchNotificationHistory = { revisionAwaitingReview: boolean; revisionCount: number; hasOpenTickets?: boolean };

function toDispatchNotification(order: DispatchNotificationSource, designer: boolean, afterSale: boolean, history?: DispatchNotificationHistory, artist?: AccountProfile): NotificationItem | null {
  const { id, status } = order;
  if (!id || !status || order.interventionMessageId || cancellationPending(order.cancellationHistory) || status === 'pending_assignment' || status === 'cancelled') return null;
  const group = getDispatchGroup(status, history?.hasOpenTickets ?? afterSale, history?.revisionAwaitingReview);
  if (designer && (group === 'review' || group === 'aftersale')) return null;
  const title = order.title?.trim() || '手机壳彩绘派单';
  const label = group === 'aftersale' ? '售后中' : dispatchStatusLabel(status);
  const actionLabel = designer
    ? (status === 'in_progress' ? '交付作品' : undefined)
    : (group === 'review' ? (history?.revisionAwaitingReview ? '确认修改稿' : '确认交付') : undefined);
  const description = group === 'review'
    ? `${title} 已提交交付，请确认收货`
    : `${title} 当前${label}`;
  const href = `/dispatch?view=${designer ? 'accepted' : 'mine'}&order=${encodeURIComponent(id)}`;
  return {
    id: `dispatch-${id}`, kind: 'dispatch', orderId: id, orderTitle: title, artist:artist ?? (order.designerName ? {name:order.designerName} : undefined),
    title: designer ? (status === 'completed' ? '客户已确认收货' : '接单待交付') : (status === 'in_progress' ? '画师已接单' : group === 'review' ? '画师已提交交付' : `派单${label}`),
    description: designer ? title : description,
    href,
    status: label, tone: dispatchTone(status), createdAt: (status === 'completed' && order.confirmedAt) || order.updatedAt || order.createdAt || null,
    alertType: designer && status === 'in_progress' ? 'design-due' : !designer && group === 'review' ? 'delivery-ready' : undefined,
    deadline: designer && status === 'in_progress' ? orderDeadline(order.createdAt, order.deliveryHours) : undefined,
    actionable: Boolean(actionLabel), actionLabel, reviewDelivery: !designer && group === 'review', deliveryVersion: history?.revisionCount,
  };
}

function toSupportNotification(ticket: (SupportTicket & { lastStaffMessage?: string | null }) | Awaited<ReturnType<typeof listDevPreviewSupportTickets>>[number]): NotificationItem {
  const status = String(ticket.status || 'pending');
  const label = ticketStatusLabel(status);
  const note = 'adminNote' in ticket && ticket.adminNote ? `管理员回复：${ticket.adminNote}` : '';
  const reply = "lastStaffMessage" in ticket && ticket.lastStaffMessage !== "legacy" ? ticket.lastStaffMessage : null;
  return {
    id: reply ? `support-${ticket.id}-${reply}` : `support-${ticket.id}`,
    kind: 'support',
    title: note ? "客服回复了你的咨询" : `咨询${label}`,
    description: note || ticket.title || '你的反馈有新状态',
    href: '/support?ticket=' + encodeURIComponent(ticket.id),
    status: reply && status === "pending" ? ticketStatusLabel("processing") : label,
    tone: supportTone(status),
    createdAt: ticket.handledAt || ticket.updatedAt || ticket.createdAt || null,
    actionable: false,
  };
}

function toMarketNotification(item: MarketNotificationSource): NotificationItem | null {
  const id = String(item.id || '');
  const status = String(item.status || '');
  if (!id || !status || status === 'pending' || status === 'archived') return null;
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
    href: '/market?tab=mine&item=' + encodeURIComponent(id),
    status: label,
    tone: marketTone(status),
    createdAt: item.updatedAt || item.approvedAt || item.createdAt || null,
    actionable: false,
  };
}

async function getCurrentUser(request: NextRequest) {
  const cookieUser = getCookieUser(request);
  if (!cookieUser?.id) return null;

  try {
    const dbUser = await userManager.getUserById(cookieUser.id);
    return dbUser?.isActive ? dbUser : null;
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) {
      throw error;
    }
    const previewUser = await readDevPreviewUserById(cookieUser.id, true);
    return previewUser;
  }
}

async function listUserSupportNotifications(request: NextRequest, userId: string) {
  try {
    return (await supportTicketManager.listTickets({ userId, limit: 24, recentUpdates: true })).filter(t => t.status !== 'pending' || t.adminNote).map(toSupportNotification);
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    return (await listDevPreviewSupportTickets({ userId, limit: 100 })).filter(t => t.status !== 'pending' || t.adminNote).map(toSupportNotification);
  }
}

async function listUserMarketNotifications(request: NextRequest, userId: string) {
  try {
    return (await marketManager.listRecentReviews(userId))
      .map(toMarketNotification)
      .filter((item): item is NotificationItem => Boolean(item));
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    const items = await readLocalPreviewMarketItems(true);
    return (items || [])
      .filter((item) => item.sellerId === userId)
      .map(toMarketNotification)
      .filter((item): item is NotificationItem => Boolean(item));
  }
}

async function listUserDispatchNotifications(request: NextRequest, userId: string, designerName?: string) {
  const designer = designerName !== undefined;
  async function notifications<T extends DispatchNotificationSource>(rows: T[], preview: boolean,
    summaries: (orders: T[]) => Promise<Map<string, DispatchNotificationHistory>>) {
    const orders = designer ? rows.filter(order => order.userId !== userId) : rows;
    const delivered = orders.filter(order => order.status === 'delivered');
    const artistIds = [...new Set(orders.flatMap(order => order.designerUserId ? [order.designerUserId] : []))];
    const [afterSale, histories, artists] = await Promise.all([getOrdersWithAfterSale(delivered, preview), summaries(delivered), accountProfiles(artistIds, preview)]);
    return orders.flatMap(order => {
      const normal = toDispatchNotification(order, designer, afterSale.has(order.id), histories.get(order.id), order.designerUserId ? artists.get(order.designerUserId) : undefined);
      const items: NotificationItem[] = normal ? [normal] : [];
      if (!designer) order.cancellationHistory?.forEach((entry,index) => {
        if (entry.action === 'request') return;
        items.push({id:`dispatch-cancellation-${order.id}-${index}`,kind:'dispatch',orderId:order.id,orderTitle:order.title,title:cancellationLabels[entry.action],
          description:entry.reason,status:cancellationLabels[entry.action],tone:entry.action === 'reject' ? 'warning' : 'info',createdAt:entry.at,
          href:`/dispatch?view=mine&order=${encodeURIComponent(order.id)}`});
      });
      return items;
    });
  }
  try {
    const role = designer ? { designerUserId: userId, designerName } : { userId };
    const recent = await dispatchOrderManager.list({ ...role, limit: 24, recentUpdates: true });
    const byId = new Map(recent.map(order => [order.id, order]));
    const activeFilters = designer ? [{ status: 'in_progress' }, { group: 'aftersale' }] as const : [{ status: 'in_progress' }, { group: 'review' }] as const;
    for (const filter of activeFilters) {
      for (let offset = 0; ; offset += 200) {
        const active = await dispatchOrderManager.list({ ...role, ...filter, limit: 200, offset });
        for (const order of active) byId.set(order.id, order);
        if (active.length < 200) break;
      }
    }
    // Manual workshop tasks have their own per-version reminder until submitted for review.
    if (designer && byId.size) {
      const [managed] = await (await getMysqlPool()).query<RowDataPacket[]>(
        "SELECT order_id FROM dispatch_automation_jobs WHERE production_mode='manual' AND status NOT IN ('approved','closed') AND order_id IN (?)",
        [[...byId.keys()]]);
      for (const row of managed) byId.delete(row.order_id);
    }
    const orders = [...byId.values()];
    return await notifications(orders, false, rows => dispatchOrderManager.deliverySummaries(rows));
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    const orders = designer ? await listPreviewDispatchOrders(undefined, true, { userId, username: designerName! })
      : await listPreviewDispatchOrders(userId, true);
    return notifications(orders || [], true, previewDeliverySummaries);
  }
}

async function listPendingAssignmentNotifications(request: NextRequest, userId: string): Promise<NotificationItem[]> {
  type Pending = { id: string; title: string; createdAt: string; deliveryHours: number };
  let orders: Pending[];
  try {
    const [rows] = await (await getMysqlPool()).query<(RowDataPacket & Omit<Pending,'createdAt'> & {createdEpoch:number})[]>(
      `SELECT id, title, UNIX_TIMESTAMP(created_at) AS createdEpoch, delivery_hours AS deliveryHours FROM dispatch_orders
       WHERE status = 'pending_assignment' AND user_id <> ? ORDER BY created_at DESC`, [userId]);
    orders = rows.map(({createdEpoch, ...order}) => ({...order, createdAt:new Date(Number(createdEpoch) * 1000).toISOString()}));
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    const preview = await listPreviewDispatchOrders(undefined, true);
    orders = (preview || []).filter(order => order.status === 'pending_assignment' && order.userId !== userId);
  }
  return orders.map(order => ({
    id: 'dispatch-claim-' + order.id, kind: 'dispatch', pendingClaim: true, orderId: order.id, orderTitle: order.title,
    title: '新订单待指派', status: '待接单', description: '要求 ' + order.deliveryHours + ' 小时内交付',
    actionLabel: '指派画师', actionable: true, tone: 'warning', createdAt: order.createdAt,
    alertType: 'new-claim', deadline: orderDeadline(order.createdAt, order.deliveryHours),
    href: '/dispatch?view=hall&order=' + encodeURIComponent(order.id),
  }));
}

async function listDeliveryRevisionNotifications(request: NextRequest, userId: string): Promise<NotificationItem[]> {
  type RevisionEvent = { orderId: string; title: string; version: number; deliveredAt: string; ticketId?: string };
  let events: RevisionEvent[];
  try {
    [events] = await (await getMysqlPool()).query<(RowDataPacket & RevisionEvent)[]>(
      `SELECT d.id AS orderId, d.title, v.version, v.delivered_at AS deliveredAt, t.id AS ticketId
       FROM dispatch_orders d JOIN dispatch_delivery_versions v ON d.id = v.order_id
       LEFT JOIN dispatch_revision_messages t ON t.order_id=d.id AND t.ticket_delivery=v.version AND t.after_receipt=TRUE
       WHERE d.user_id = ? AND v.version > 0 ORDER BY v.delivered_at DESC, v.version DESC LIMIT 24`, [userId]);
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    const orders = await listPreviewDispatchOrders(userId, true) || [];
    const summaries = await previewDeliverySummaries(orders);
    events = orders.flatMap(order => (summaries.get(order.id)?.deliveryVersions ?? []).flatMap((row, version) =>
      version && row.deliveredAt ? [{ orderId: order.id, title: order.title, version, deliveredAt: row.deliveredAt }] : []));
  }
  return events.map(row => ({
    orderId: row.orderId, orderTitle: row.title, deliveryVersion: row.version, id: `dispatch-delivery-${row.orderId}-${row.version}`, kind: 'dispatch', title: '画师已交付修改稿',
    description: `${row.title} · 第 ${row.version} 次修改交付`, href: '/dispatch?view=mine&order=' + encodeURIComponent(row.orderId) +
      (row.ticketId ? '&message=' + encodeURIComponent(row.ticketId) : ''),
    createdAt: new Date(row.deliveredAt).toISOString(), tone: 'info',
  }));
}

async function getAdminMarketPendingNotification(request: NextRequest): Promise<NotificationItem | null> {
  let pendingCount: number;
  let revision: string;
  try {
    const [[row]] = await (await getMysqlPool()).query<RowDataPacket[]>(
      "SELECT COUNT(*) AS total, BIT_XOR(CRC32(id)) AS revision FROM market_items WHERE status='pending'");
    pendingCount = Number(row.total);
    revision = String(row.revision);
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    const pending = (await readLocalPreviewMarketItems(true) || []).filter(item => item.status === 'pending');
    pendingCount = pending.length;
    revision = pending.map(item => item.id).sort().join(',');
  }
  if (pendingCount <= 0) return null;
  return {
    id: 'admin-market-pending-' + createHash('sha256').update(revision).digest('hex').slice(0, 16),
    kind: 'admin-market',
    title: '图市待审核',
    description: `${pendingCount} 个素材等待审核`,
    href: '/market?tab=pending',
    status: '待审核',
    tone: 'warning', actionLabel: '审核素材',
    createdAt: null,
    actionable: true,
  };
}

async function getAdminSupportPendingNotification(request: NextRequest): Promise<NotificationItem | null> {
  let tickets: Array<{ id: string; status: string }> = [];
  try {
    tickets = await supportTicketManager.listTickets({ status: 'pending', limit: 50 });
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    tickets = await listDevPreviewSupportTickets({ status: 'pending', limit: 50 });
  }

  if (tickets.length <= 0) return null;
  return {
    id: 'admin-support-pending-' + createHash('sha256').update(tickets.map(t => t.id).sort().join(',')).digest('hex').slice(0, 16),
    kind: 'admin-support',
    title: '客服会话待回复',
    description: `${tickets.length >= 50 ? '50+' : tickets.length} 条反馈等待处理`,
    href: '/admin/generations?tab=support-tickets&queue=pending',
    status: '待处理',
    tone: 'warning', actionLabel: '处理反馈',
    createdAt: null,
    actionable: true,
  };
}

async function listSales(request: NextRequest, userId: string): Promise<NotificationItem[]> {
  try {
    const [rows] = await (await getMysqlPool()).query<RowDataPacket[]>(
      `SELECT e.reference_id,e.ordinary_delta,e.created_at,i.title
       FROM diamond_entries e
       LEFT JOIN market_purchases p ON p.order_number=e.reference_id COLLATE utf8mb4_unicode_ci AND p.seller_id=e.user_id COLLATE utf8mb4_unicode_ci
       LEFT JOIN market_items i ON i.id=p.item_id
       WHERE e.user_id=? AND e.kind='market-sale' ORDER BY e.created_at DESC LIMIT 24`, [userId]);
    return rows.map(row => ({ id: 'sale-' + row.reference_id, kind: 'wallet', title: '图市收益到账',
      description: (row.title || '素材售出') + ' · +' + formatDiamonds(Number(row.ordinary_delta)) + ' 钻',
      href: '/profile/transactions', tone: 'success', createdAt: row.created_at, actionable: false }));
  } catch (error) {
    if (isDatabaseUnavailable(error) && isLocalSupportPreviewRequest(request.nextUrl)) return [];
    throw error;
  }
}

async function collectFeed(request: NextRequest, userId: string, orderId?: string, actor = getCurrentUser(request)) {
  const scope = request.nextUrl.searchParams.get('scope');
  const chatOnly = scope === 'dispatch-chat';
  const activeOnly = scope === 'active';
  const unreadOnly = chatOnly || activeOnly;
  async function chatItems() {
    const user = await actor;
    if (!user) return [];
    try {
      return await listDispatchChatNotifications(user, false, { unreadOnly, orderId, includeHolds:!chatOnly });
    } catch (error) {
      if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
      return listDispatchChatNotifications(user, true, { unreadOnly, orderId });
    }
  }
  if (chatOnly) return { partial: false, items: (await chatItems()).map(withReceiptKey) };
  const sources = await Promise.allSettled([
    (async () => {
      const user = await actor;
      return user?.isAdmin ? listPendingAssignmentNotifications(request, userId) : [];
    })(),
    (async () => {
      const user = await actor;
      return user?.isDesigner || user?.isAdmin ? listArtistRevisionTasks(userId) : [];
    })(),
    listSales(request, userId),
    listUserSupportNotifications(request, userId),
    listUserMarketNotifications(request, userId),
    listUserDispatchNotifications(request, userId),
    listDeliveryRevisionNotifications(request, userId),
    chatItems(),
    (async () => {
      const user = await actor;
      if (!user?.isDesigner && !user?.isAdmin) return [];
      return listUserDispatchNotifications(request, userId, user.username);
    })(),
    (async () => {
      if (!(await actor)?.isAdmin) return [];
      return [await getAdminMarketPendingNotification(request)].filter((n): n is NotificationItem => !!n);
    })(),
    (async () => {
      if (!(await actor)?.isAdmin) return [];
      return [await getAdminSupportPendingNotification(request)].filter((n): n is NotificationItem => !!n);
    })(),
    (async () => {
      const user = await actor;
      if (!(user?.isAdmin || user?.isReviewer)) return [];
      return (await Promise.all([listArtworkNotifications(user, activeOnly), listAfterSaleIntake(user, activeOnly), listCancellationRequests(user)])).flat();
    })(),
  ]);
  for (const [index, source] of sources.entries()) {
    if (source.status === 'rejected') console.warn('[Notifications] source unavailable', index, source.reason?.code || source.reason?.cause?.code || source.reason?.name);
  }
  const partial = sources.some(source => source.status === 'rejected');
  if (sources.every(source => source.status === 'rejected')) throw new Error('通知来源不可用');
  const sorted = sortFeed(sources.flatMap(source => source.status === 'fulfilled' ? sortFeed(source.value).filter((item, index) =>
    item.actionable || item.chat || item.status === '制作中' || item.kind === 'admin-artwork' || item.id.startsWith('after-sale-reply-') || index < 24) : []));
  const eventsById = new Map(sorted.map(item => [item.id, item]));
  const items = sorted.filter(item => {
    if (item.kind !== 'dispatch' || item.status !== '待确认' || !item.deliveryVersion) return true;
    const currentDelivery = eventsById.get(`dispatch-delivery-${item.orderId}-${item.deliveryVersion}`);
    if (!currentDelivery) return true;
    currentDelivery.reviewDelivery = item.reviewDelivery;
    currentDelivery.alertType = item.alertType;
    currentDelivery.actionable = item.actionable;
    currentDelivery.actionLabel = item.actionLabel;
    return false;
  });
  return { partial, items: items.map(withReceiptKey) };
}

function withReceiptKey(item: NotificationItem) {
  const versionKey = createHash('sha256').update(JSON.stringify([item.id, item.status, item.createdAt, item.description])).digest('hex');
  // An immutable chat message stays read even if its order title changes. Honor previously stored version keys.
  const key = item.chat ? createHash('sha256').update(item.id).digest('hex') : versionKey;
  // Keep persisted receipt keys stable when showing the customer-facing support label.
  const description = item.kind === "support" ? item.description.replace(/^管理员回复：/, "客服回复：") : item.description;
  return { ...item, description, key, versionKey };
}

function ignoredKey(key: string) {
  return createHash("sha256").update("ignored:" + key).digest("hex");
}

// Receipt keys identify an observed version. A later status change remains unread.
async function receipts(request: NextRequest, userId: string, keys: string[], mark: boolean) {
  if (!keys.length) return new Set<string>();
  try {
    const pool = await getMysqlPool();
    if (mark) {
      await pool.query('INSERT IGNORE INTO notification_reads (user_id,event_key) VALUES ?', [keys.map(key => [userId,key])]);
      return new Set(keys);
    }
    const [rows] = await pool.query<RowDataPacket[]>('SELECT event_key FROM notification_reads WHERE user_id=? AND event_key IN (?)', [userId,keys]);
    return new Set(rows.map(row => String(row.event_key)));
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    const dir = join(process.cwd(), '.cache', 'notification-reads', createHash('sha256').update(userId).digest('hex'));
    if (mark) await mkdir(dir, { recursive: true });
    const found = await Promise.all(keys.map(async key => {
      if (mark) { await writeFile(join(dir,key), '1'); return key; }
      try { await readFile(join(dir,key)); return key; } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
        throw e;
      }
    }));
    return new Set(found);
  }
}

// This is polled alongside chat. Only identifiers, statuses and versions can change its value.
async function deliverySignal(request: NextRequest, actor: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>) {
  const claim = Boolean(actor.isAdmin || actor.isDesigner);
  let versions: unknown;
  try {
    const [rows] = await (await getMysqlPool()).query<RowDataPacket[]>(
      `SELECT 'order' AS source,d.id,IF(${notificationHeld},'held',d.status) AS status,
         CASE WHEN d.status IN ('delivered','completed') THEN COALESCE((SELECT MAX(v.version) FROM dispatch_delivery_versions v
            WHERE v.order_id=d.id),0) ELSE 0 END AS version
       FROM dispatch_orders d WHERE (d.user_id=? AND (d.status IN ('in_progress','delivered')
          OR (d.status='completed' AND EXISTS (SELECT 1 FROM dispatch_revision_messages m WHERE m.order_id=d.id AND m.after_receipt=TRUE))))
        ${claim ? `OR (d.status='pending_assignment' AND d.user_id<>?)
          OR (d.status IN ('in_progress','delivered') AND (d.designer_user_id=? OR (d.designer_user_id IS NULL AND BINARY d.designer_name=BINARY ?)))` : ''}
       ${claim ? `UNION ALL SELECT 'manual',j.id,j.status,j.version FROM dispatch_automation_jobs j
         JOIN dispatch_orders d ON d.id=j.order_id WHERE j.production_mode='manual' AND d.designer_user_id=? AND d.status IN ('in_progress','delivered','completed') AND j.status IN ('queued','failed','review')` : ''}
       ${actor.isAdmin || actor.isReviewer ? `UNION ALL SELECT 'hold',d.id,IF(${pendingCancellationSql('d')},'cancelling','held'),COALESCE(JSON_LENGTH(d.cancellation_history),0) FROM dispatch_orders d
         WHERE ${notificationHeld} AND (? OR d.reviewer_id IS NULL OR d.reviewer_id=?)
         UNION ALL SELECT 'artwork',j.id,j.status,j.version FROM dispatch_automation_jobs j JOIN dispatch_orders d ON d.id=j.order_id
         WHERE NOT ${notificationHeld} AND j.status IN ('review','failed') AND (j.reply_until IS NULL OR j.reply_until<=UTC_TIMESTAMP(3))
          AND (? OR d.reviewer_id IS NULL OR d.reviewer_id=?)` : ''}
       ORDER BY source,id`, [actor.id,...(claim ? [actor.id,actor.id,actor.username,actor.id] : []), ...(actor.isAdmin || actor.isReviewer ? [actor.isAdmin,actor.id,actor.isAdmin,actor.id] : [])]);
    versions = rows.map(row => [row.source, row.id, row.status, Number(row.version)]);
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalSupportPreviewRequest(request.nextUrl)) throw error;
    const orders = (await listPreviewDispatchOrders(undefined, true) || []).filter(row =>
      row.status === 'pending_assignment' ? claim && row.userId !== actor.id :
        ['in_progress','delivered','completed'].includes(row.status) && (row.userId === actor.id || claim &&
          (row.designerUserId === actor.id || !row.designerUserId && row.designerName === actor.username)));
    const summaries = await previewDeliverySummaries(orders.filter(row => row.status === 'delivered' || row.status === 'completed'));
    versions = orders.map(row => [row.id, row.status, summaries.get(row.id)?.revisionCount ?? 0]).sort();
  }
  return createHash('sha256').update(JSON.stringify(versions)).digest('hex');
}

export async function GET(request: NextRequest) {
  const userId = getCookieUser(request)?.id;
  if (!userId) return NextResponse.json({ message: '请先登录' }, { status: 401 });
  try {
    const actor = getCurrentUser(request);
    const [feed, signal] = await Promise.all([
      collectFeed(request, userId, undefined, actor),
      request.nextUrl.searchParams.get('scope') === 'dispatch-chat' && request.nextUrl.searchParams.has('deliveries')
        ? actor.then(user => user ? deliverySignal(request, user) : undefined).catch(() => undefined) : undefined,
    ]);
    const { items, partial } = feed;
    const read = await receipts(request, userId, items.flatMap(n => n.key === n.versionKey
      ? [n.key, ignoredKey(n.key)] : [n.key, n.versionKey, ignoredKey(n.key)]), false);
    const scope = request.nextUrl.searchParams.get('scope');
    const messages = items.filter(item => !read.has(ignoredKey(item.key))).map(({ versionKey, ...item }) => ({ ...item, read: !!item.handled || read.has(item.key) || read.has(versionKey) }))
      .filter(item => scope === 'active' ? isActiveNotification(item) : scope !== 'dispatch-chat' || !item.read);
    const payload = JSON.stringify({ success: true, data: { userId, deliverySignal: signal, items: messages, partial, totalCount: messages.length,
      actionableCount: messages.filter(n => n.actionable).length, unreadCount: messages.filter(n => !n.read).length } });
    const headers = new Headers({ 'Cache-Control': 'private, no-store', 'Content-Type': 'application/json' });
    if (!partial) {
      const tag = `"${createHash('sha256').update(payload).digest('hex')}"`;
      headers.set('ETag', tag);
      if (request.headers.get('if-none-match') === tag) return new NextResponse(null, {status:304, headers});
    }
    return new NextResponse(payload, {headers});
  } catch {
    return NextResponse.json({ message: '通知暂时无法加载' }, { status: 503 });
  }
}

export async function PATCH(request: NextRequest) {
  const userId = getCookieUser(request)?.id;
  if (!userId) return NextResponse.json({ message: '请先登录' }, { status: 401 });
  const body = await request.json().catch(() => null);
  const rendered = request.nextUrl.searchParams.get('scope') === 'dispatch-chat'
    && typeof body?.orderId === 'string' && body.orderId.length > 0 && body.orderId.length <= 100
    && Array.isArray(body.messageIds) && body.messageIds.length <= 200
    && body.messageIds.every((id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 100);
  const byKey = Array.isArray(body?.keys) && body.keys.length <= 200
    && body.keys.every((key: unknown) => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key));
  if (!rendered && !byKey) {
    return NextResponse.json({ message: '无效的通知' }, { status: 400 });
  }
  try {
    const { items, partial } = await collectFeed(request, userId, rendered ? body.orderId : undefined);
    const requested = new Set<string>(body.keys);
    const keys = rendered ? renderedChatKeys(items, body.orderId, body.messageIds)
      : items.filter(n => requested.has(n.key) || requested.has(n.versionKey)).map(n => n.key);
    if (partial && keys.length < requested.size) return NextResponse.json({ message: '请稍后重试' }, { status: 503 });
    await receipts(request, userId, body.action === "ignore" && byKey && !rendered ? keys.map(ignoredKey) : keys, true);
    return NextResponse.json({ success: true, keys });
  } catch {
    return NextResponse.json({ message: '已读状态保存失败' }, { status: 503 });
  }
}
