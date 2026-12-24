import type { RowDataPacket } from 'mysql2/promise';
import { dispatchChatNotification } from '@/lib/dispatchAfterSale';
import { notificationTime, sortFeed, type NotificationItem } from '@/lib/notificationFeed';
import { getMysqlPool } from './client';
import { pendingCancellationSql } from './dispatchHolds';
import { listAfterSaleIntake, listArtworkNotifications, listCancellationRequests, listPendingAssignments } from './dispatchNotificationManager';
import { readNotificationReceipts, receiptKeys, withReceiptKey } from './notificationReceipts';

type Staff = { id: string; isAdmin: boolean; isReviewer: boolean };
export type DispatchPushEvent = { id: string; orderId: string; title: string; href: string; at: number; pendingClaim?: boolean };
type CurrentOrder = {
  id: string; status: string; cancelling: number; interventionId: string | null;
  title: string; messageId: string | null; messageAt: Date | null; text: string; beforeDelivery: number;
};

// Read the latest turn, not every unread message. A later reply (including an
// automated one) retires a question; only an explicit resume clears a hold.
async function currentOrders(staff: Staff, candidates: NotificationItem[]) {
  const ids = [...new Set(candidates.map(n => n.orderId).filter(Boolean))];
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & CurrentOrder)[]>(`
    SELECT d.id,d.title,d.status,d.intervention_message_id AS interventionId,${pendingCancellationSql('d')} AS cancelling,
      m.id AS messageId,m.message_text AS text,m.created_at AS messageAt,m.before_delivery AS beforeDelivery
    FROM dispatch_orders d JOIN users u ON u.id=? AND u.is_active AND (u.is_admin OR u.is_reviewer)
    LEFT JOIN dispatch_revision_messages m ON m.order_id=d.id AND m.sender_role='buyer' AND m.sender_id=d.user_id
      AND m.id=(SELECT r.id FROM dispatch_revision_messages r WHERE r.order_id=d.id
        AND (r.client_id IS NULL OR r.client_id NOT LIKE 'requirements:%')
        AND (d.intervention_message_id IS NULL OR r.sender_role='buyer')
        ORDER BY r.created_at DESC,r.id DESC LIMIT 1)
    WHERE d.user_id<>u.id AND (d.reviewer_id IS NULL OR d.reviewer_id=u.id)
      AND (d.status IN ('in_progress','delivered','completed') OR (u.is_admin AND d.status='pending_assignment'))
      AND (d.status='in_progress' OR d.intervention_message_id IS NOT NULL OR d.id IN (?))`,
    [staff.id, ids.length ? ids : [null]]);
  return rows;
}

function chatFor(order: CurrentOrder) {
  if (!order.messageId || !order.messageAt) return;
  return dispatchChatNotification({
    id: order.messageId, messageId: order.messageId, orderId: order.id, title: order.title, view: 'hall',
    intervention: order.interventionId === order.messageId, beforeDelivery: !!order.beforeDelivery,
    text: order.text, createdAt: order.messageAt.toISOString(),
  });
}

// Only fixed labels may reach the lock screen. The title, text and attachments
// of the order stay inside the authenticated order view.
function label(item: NotificationItem, order: CurrentOrder) {
  if (item.handled || (!item.actionable && !item.chat)) return;
  if (order.status === 'pending_assignment') return item.pendingClaim ? '新订单待指派' : undefined;
  if (order.cancelling) return item.id.startsWith('cancel-request-') ? '买家申请取消订单' : undefined;
  if (order.interventionId) return item.chat ? '买家请求人工介入' : undefined;
  if (item.chat?.beforeDelivery && order.status === 'in_progress') return '买家有新消息';
  if (item.id.startsWith('after-sale-reply-') && ['delivered','completed'].includes(order.status)) return '售后待处理';
  if (item.kind !== 'admin-artwork') return;
  switch (item.alertType) {
    case 'review-ready': return '首稿待审核';
    case 'revision-ready': return '修改稿待复审';
    case 'artist-question': return '画师等你回复';
    case 'review-failed': return '制作异常待处理';
  }
}

function pushCandidates(orders: CurrentOrder[], items: NotificationItem[], now: number) {
  const byId = new Map(orders.map(order => [order.id, order]));
  const chats = orders.flatMap(order => chatFor(order) ?? []);
  const messages = new Map(chats.map(chat => [chat.orderId, chat]));
  const result = new Map<string, { event: DispatchPushEvent; keys: string[] }>();
  for (const item of sortFeed([...items, ...chats])) {
    const order = item.orderId && byId.get(item.orderId);
    if (!order || result.has(order.id)) continue;
    const title = label(item, order);
    const at = notificationTime(item.createdAt);
    if (!title || !at) continue;
    // Allow the 3-second service reply / automatic repair callback to settle.
    const sale = item.id.startsWith('after-sale-reply-');
    if (!order.interventionId && (sale || item.chat) && now - at < 5000) continue;
    const receipt = withReceiptKey(item);
    const keys = receiptKeys(receipt);
    const chat = messages.get(order.id);
    if (sale && chat && chat.createdAt === item.createdAt) keys.push(...receiptKeys(withReceiptKey(chat)));
    const event = { id: receipt.key, orderId: order.id, title, href: item.href, at, pendingClaim: item.pendingClaim };
    result.set(order.id, { event, keys });
  }
  return [...result.values()];
}

export async function listDispatchPushEvents(staff: Staff): Promise<DispatchPushEvent[]> {
  if (!staff.id || !(staff.isAdmin || staff.isReviewer)) return [];
  const sources = await Promise.all([
    listArtworkNotifications(staff, true), listAfterSaleIntake(staff, true), listCancellationRequests(staff),
    staff.isAdmin ? listPendingAssignments(staff.id) : [],
  ]);
  const items = sources.flat();
  const candidates = pushCandidates(await currentOrders(staff, items), items, Date.now());
  const receipts = await readNotificationReceipts(staff.id, candidates.flatMap(row => row.keys));
  return candidates.filter(({keys}) => !keys.some(key => receipts.has(key))).map(({event}) => event);
}
