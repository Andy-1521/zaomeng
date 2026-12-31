import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import type { RowDataPacket } from 'mysql2/promise';
import { dispatchChatNotification } from '@/lib/dispatchAfterSale';
import type { PushTopic } from '@/lib/dispatchPushPreferences';
import { toSupportNotification } from '@/lib/supportNotification';
import { notReceipt } from './dispatchTicketReplies';
import {servicePilot} from '@/lib/servicePilot';
import type {ReceptionState} from '@/lib/dispatchReception';
import { deadlineStage, notificationTime, sortFeed, type NotificationItem } from '@/lib/notificationFeed';
import { getDb, getMysqlPool } from './client';
import { supportMessages as messages, supportReception, supportTickets as tickets } from './shared/schema';
import { generalFeedback, supportHandoff } from './supportTicketManager';
import { pendingCancellationSql } from './dispatchHolds';
import { listAfterSaleIntake, listArtworkNotifications, listCancellationRequests, listPendingAssignments } from './dispatchNotificationManager';
import { readNotificationReceipts, receiptKeys, withReceiptKey } from './notificationReceipts';

type Staff = { id: string; isAdmin: boolean; isReviewer?: boolean };
export type DispatchPushEvent = { topic: PushTopic; critical?: boolean; id: string; orderId?: string; title: string; href: string; at: number; secondPrecision?: boolean };
type CurrentOrder = {
  buyer?:string; reception?:ReceptionState;
  id: string; hours: number; status: string; cancelling: number; interventionId: string | null;
  title: string; messageId: string | null; messageAt: Date | null; text: string; beforeDelivery: number;
};

const hour = 3600000;

// Give an open conversation time to acknowledge the latest message before pushing.
export async function listBuyerReplies(users: string[], since: number, now: number) {
  const events = new Map<string, DispatchPushEvent[]>();
  const add = (user: string, event: DispatchPushEvent) => {
    const list = events.get(user) ?? [];
    list.push(event);
    events.set(user, list);
  };
  const [rows] = await (await getMysqlPool()).query<RowDataPacket[]>(`
    SELECT d.user_id,d.id,m.id AS message,m.created_at FROM dispatch_orders d
    JOIN dispatch_revision_messages m ON m.order_id=d.id
    WHERE d.user_id IN (?) AND d.status IN ('in_progress','delivered','completed')
      AND m.created_at BETWEEN ? AND ? AND m.sender_role IN ('admin','designer') AND m.sender_id<>d.user_id
      AND ${notReceipt} AND (m.client_id IS NULL OR m.client_id NOT LIKE 'requirements:%')
      AND (d.status='in_progress' OR NOT m.before_delivery) AND (d.confirmed_at IS NULL OR m.created_at>d.confirmed_at)
      AND m.id=(SELECT r.id FROM dispatch_revision_messages r WHERE r.order_id=d.id ORDER BY r.created_at DESC,r.id DESC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM notification_reads n WHERE n.user_id=BINARY d.user_id AND n.event_key=SHA2(CONCAT('dispatch-chat-',m.id),256))`,
    [users, new Date(since), new Date(now - 5000)]);
  for (const row of rows) add(row.user_id, { topic:'reply', id:`reply:${row.message}`, at:row.created_at.getTime(),
    title:'订单有新回复', href:`/dispatch?view=mine&order=${encodeURIComponent(row.id)}&chat=1&message=${encodeURIComponent(row.message)}` });

  const support = await (await getDb()).select({
    id:tickets.id, user:tickets.userId, title:tickets.title, status:tickets.status, adminNote:tickets.adminNote,
    handledAt:tickets.handledAt, createdAt:tickets.createdAt, lastStaffMessage:messages.clientId,
    at:sql<number>`UNIX_TIMESTAMP(${messages.createdAt}) * 1000`,
  }).from(tickets).innerJoin(messages,eq(messages.ticketId,tickets.id)).where(and(
    generalFeedback, inArray(tickets.userId,users), eq(messages.role,'staff'), ne(messages.clientId,'legacy'),
    ne(tickets.handledBy,tickets.userId), sql`${tickets.handledBy} NOT LIKE 'system:%'`,
    sql`${messages.createdAt} BETWEEN FROM_UNIXTIME(${since/1000}) AND FROM_UNIXTIME(${(now-5000)/1000})`,
    sql`${messages.sequence} = (SELECT MAX(m.sequence) FROM support_messages m WHERE m.ticket_id=${tickets.id})`,
  ));
  await Promise.all(support.map(async row => {
    const item = withReceiptKey(toSupportNotification(row));
    if ((await readNotificationReceipts(row.user,receiptKeys(item))).size) return;
    add(row.user, { topic:'reply', id:`reply:${item.id}`, at:Number(row.at), title:'客服回复了你的咨询', href:item.href });
  }));
  return events;
}

// Older handoffs used the staff receipt sequence. Preserve those IDs across upgrades.
export async function listSupportHandoffs(adminId: string, since: number): Promise<DispatchPushEvent[]> {
  const at=sql<number>`COALESCE(CAST(JSON_EXTRACT(${supportReception.state},'$.handoff.at') AS UNSIGNED), UNIX_TIMESTAMP(${tickets.handledAt})*1000)`;
  const rows = await (await getDb()).select({
    id:tickets.id, buyer:tickets.userId, at,
    marker:sql<string>`COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${supportReception.state},'$.handoff.id')),
      (SELECT m.sequence FROM support_messages m WHERE m.ticket_id=${tickets.id} AND m.role='staff' ORDER BY m.sequence DESC LIMIT 1))`,
  }).from(tickets).leftJoin(supportReception,eq(supportReception.ticketId,tickets.id)).where(and(
    generalFeedback, ne(tickets.userId, adminId), eq(tickets.status, 'pending'), eq(tickets.handledBy, supportHandoff),
    sql`${at} >= ${Math.floor(since / 1000)*1000}`,
  ));
  return rows.filter(row=>row.marker).map(row => ({topic:'handoff',id:`support:${row.id}:${row.marker}`, at:Number(row.at), secondPrecision:true,
    title:'在线客服已转人工，请及时回复', href:'/admin/generations?tab=support-tickets&queue=pending'+(servicePilot(row.buyer)?'&ticket='+encodeURIComponent(row.id):'')}));
}

// A fast automatic claim can remove a new order from the inbox between polls.
// Deadline events have their own clocks, independent of inbox reads and assignment.
export async function listDispatchTimeAlerts(adminId: string, now: number): Promise<DispatchPushEvent[]> {
  const [rows] = await (await getMysqlPool()).execute<RowDataPacket[]>(`
    SELECT id,delivery_hours AS hours,UNIX_TIMESTAMP(created_at) AS created
    FROM dispatch_orders WHERE user_id<>? AND status IN ('pending_assignment','in_progress')
      AND delivered_at IS NULL AND created_at >= FROM_UNIXTIME(?) ORDER BY created_at DESC`,
    [adminId, Math.floor((now - 25 * hour) / 1000)]);
  const alerts: DispatchPushEvent[] = [];
  for (const {id, hours, created} of rows) {
    const link = {orderId:id, href:'/dispatch?view=hall&order=' + encodeURIComponent(id)};
    const at = Number(created) * 1000;
    if ((hours === 3 || hours === 9) && at >= now - hour) {
      alerts.push({...link, topic:'urgent', critical:hours===3, id:`urgent:${id}`, at, secondPrecision:true,
        title:`【${hours === 3 ? '特急' : '加急'}】收到新订单，${hours} 小时内交付`});
    }
    const deadline = at + hours * hour;
    const stage = deadlineStage({actionable:true, deadline:new Date(deadline).toISOString()}, now);
    if (stage) alerts.push({...link, topic:'deadline', critical:stage==='overdue', id:`${stage}:${id}`, at:stage === 'soon' ? deadline - 2 * hour : deadline,
      title:stage === 'soon' ? '【紧急】订单距离交付不足 2 小时' : '【超时】订单尚未交付'});
  }
  return alerts;
}

// Version zero is a real first delivery. Legacy snapshots inserted during reassignment
// have no client_id; a completed order can still receive a formal repair version.
export async function listBuyerDeliveries(users: string[], since: number) {
  const events = new Map<string, DispatchPushEvent[]>();
  if (!users.length) return events;
  const [rows] = await (await getMysqlPool()).query<RowDataPacket[]>(`
    SELECT d.user_id,d.id,v.version,v.delivered_at FROM dispatch_orders d
    JOIN dispatch_delivery_versions v ON v.order_id=d.id
    WHERE d.user_id IN (?) AND d.status IN ('delivered','completed')
      AND v.client_id IS NOT NULL AND v.delivered_at>=? ORDER BY v.delivered_at,v.version`, [users, new Date(since)]);
  for (const row of rows) {
    const list = events.get(row.user_id) ?? [];
    list.push({topic:row.version === 0 ? 'delivery' : 'revision', id:`delivery:${row.id}:${row.version}`, orderId:row.id, at:row.delivered_at.getTime(),
      href:'/dispatch?view=mine&order=' + encodeURIComponent(row.id),
      title:row.version === 0 ? '造梦AI · 您的作品已完成，点击查看效果图。' : '造梦AI · 您的修改稿已完成，点击查看最新作品。'});
    events.set(row.user_id, list);
  }
  return events;
}

// Read the latest turn, not every unread message. A later reply (including an
// automated one) retires a question; only an explicit resume clears a hold.
async function currentOrders(staff: Staff, candidates: NotificationItem[]) {
  const ids = [...new Set(candidates.map(n => n.orderId).filter(Boolean))];
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & CurrentOrder)[]>(`
    SELECT d.id,d.title,d.status,d.user_id AS buyer,d.service_state AS reception,d.delivery_hours AS hours,d.intervention_message_id AS interventionId,${pendingCancellationSql('d')} AS cancelling,
      m.id AS messageId,m.message_text AS text,m.created_at AS messageAt,m.before_delivery AS beforeDelivery
    FROM dispatch_orders d JOIN users u ON u.id=? AND u.is_active AND u.is_admin
    LEFT JOIN dispatch_revision_messages m ON m.order_id=d.id AND m.sender_role='buyer' AND m.sender_id=d.user_id
      AND m.id=(SELECT r.id FROM dispatch_revision_messages r WHERE r.order_id=d.id
        AND (r.client_id IS NULL OR r.client_id NOT LIKE 'requirements:%')
        AND (d.intervention_message_id IS NULL OR r.sender_role='buyer')
        ORDER BY r.created_at DESC,r.id DESC LIMIT 1)
    WHERE d.user_id<>u.id AND d.status IN ('pending_assignment','in_progress','delivered','completed')
      AND (d.status='in_progress' OR d.intervention_message_id IS NOT NULL OR d.id IN (?) OR JSON_EXTRACT(d.service_state,'$.handoff.id') IS NOT NULL)`,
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
function label(item: NotificationItem, order: CurrentOrder): [PushTopic, string] | undefined {
  if (item.handled || (!item.actionable && !item.chat)) return;
  if (order.status === 'pending_assignment') return item.pendingClaim && order.hours === 24 ? ['assignment','有新订单待指派'] : undefined;
  if (order.cancelling) return item.id.startsWith('cancel-request-') ? ['sale','买家申请取消订单'] : undefined;
  if (order.reception?.phase && servicePilot(order.buyer||'') && (item.chat || item.id.startsWith('after-sale-reply-'))) return;
  if (order.interventionId) return item.chat ? ['handoff','买家请求人工介入'] : undefined;
  if (item.chat?.beforeDelivery && order.status === 'in_progress') return ['message','买家有新消息'];
  if (item.id.startsWith('after-sale-reply-') && ['delivered','completed'].includes(order.status)) return ['sale','有新的售后工单待处理'];
  if (item.kind !== 'admin-artwork') return;
  if (item.alertType==='revision-ready' && servicePilot(order.buyer||'') && order.reception?.freeRepair &&
      (order.reception.pending?.hold || order.reception.blockDelivery)) return;
  switch (item.alertType) {
    case 'review-ready': return ['review','首稿已完成，请及时审核'];
    case 'revision-ready': return ['review','修改稿已完成，请复审'];
    case 'artist-question': return ['question','画师正在等待你的回复'];
    case 'review-failed': return ['failure','画师制作异常，需要处理'];
  }
}

function pushCandidates(orders: CurrentOrder[], items: NotificationItem[], now: number) {
  const byId = new Map(orders.map(order => [order.id, order]));
  const chats = orders.flatMap(order => chatFor(order) ?? []);
  const messages = new Map(chats.map(chat => [chat.orderId, chat]));
  const result = new Map<string, { event: DispatchPushEvent; keys: string[] }>();
  for (const order of orders) {
    const handoff=order.reception?.handoff;
    if (!handoff || order.cancelling || !servicePilot(order.buyer||'')) continue;
    result.set(`${order.id}:service`,{keys:[],event:{topic:'handoff',id:`handoff:${order.id}:${handoff.id}`,orderId:order.id,at:handoff.at,
      title:'订单客服需要人工介入',href:`/dispatch?view=hall&order=${encodeURIComponent(order.id)}&chat=1&message=${encodeURIComponent(handoff.id)}`}});
  }
  for (const item of sortFeed([...items, ...chats])) {
    const order = item.orderId && byId.get(item.orderId);
    if (!order) continue;
    const notice = label(item, order);
    const category = `${order.id}:${item.kind === 'admin-artwork' ? 'review' : 'service'}`;
    if (result.has(category)) continue;
    const at = notificationTime(item.createdAt);
    if (!notice || !at) continue;
    const [topic, title] = notice;
    // Allow the 3-second service reply / automatic repair callback to settle.
    const sale = item.id.startsWith('after-sale-reply-');
    if (!order.interventionId && (sale || item.chat) && now - at < 5000) continue;
    const receipt = withReceiptKey(item);
    const keys = receiptKeys(receipt);
    const chat = messages.get(order.id);
    if (sale && chat && chat.createdAt === item.createdAt) keys.push(...receiptKeys(withReceiptKey(chat)));
    const event = { topic, id: receipt.key, orderId: order.id, title, href: item.href, at, secondPrecision: item.pendingClaim };
    result.set(category, { event, keys });
  }
  return [...result.values()];
}

export async function listDispatchPushEvents(staff: Staff): Promise<DispatchPushEvent[]> {
  if (!staff.id || !staff.isAdmin) return [];
  const sources = await Promise.all([
    listArtworkNotifications(staff, true), listAfterSaleIntake(staff), listCancellationRequests(staff),
    listPendingAssignments(staff.id),
  ]);
  const items = sources.flat();
  const candidates = pushCandidates(await currentOrders(staff, items), items, Date.now());
  const receipts = await readNotificationReceipts(staff.id, candidates.flatMap(row => row.keys));
  return candidates.filter(({keys}) => !keys.some(key => receipts.has(key))).map(({event}) => event);
}
