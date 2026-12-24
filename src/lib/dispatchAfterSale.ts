import type { RowDataPacket } from "mysql2/promise";
import { getMysqlPool } from "@/storage/database/client";
import { pendingCancellationSql } from '@/storage/database/dispatchHolds';
import { listPreviewDispatchOrders } from "./localPreviewDispatchOrders";
import { listLegacyDispatchPreviewTickets } from "./devPreviewSupportTickets";
import { listPreviewRevisionMessages } from "./localPreviewRevisionMessages";
import { sortFeed, type NotificationItem } from "./notificationFeed";

type Order = { id: string; orderNumber: string; userId: string };
type Actor = { id: string; username: string; isDesigner: boolean; isAdmin: boolean; isReviewer?: boolean };

export async function getOrdersWithAfterSale(orders: Order[], preview = false) {
  if (!orders.length) return new Set<string>();
  if (preview) {
    const [messages, tickets] = await Promise.all([listPreviewRevisionMessages(), listLegacyDispatchPreviewTickets()]);
    const numbers = new Set(tickets.map(ticket => ticket.relatedOrderNumber));
    const ids = new Set(messages.filter(message => !message.beforeDelivery).map(message => message.orderId));
    return new Set(orders.filter(order => ids.has(order.id) || numbers.has(order.orderNumber)).map(order => order.id));
  }

  const [rows] = await (await getMysqlPool()).query<RowDataPacket[]>(`
    SELECT d.id FROM dispatch_orders d WHERE d.id IN (?) AND (
      EXISTS (SELECT 1 FROM dispatch_revision_messages m WHERE m.order_id = d.id AND m.before_delivery = FALSE)
      OR EXISTS (SELECT 1 FROM support_tickets t WHERE t.page_url = '/dispatch'
        AND t.related_order_number = d.order_number AND t.user_id = d.user_id)
    )`, [orders.map(order => order.id)]);
  return new Set<string>(rows.map(row => row.id));
}

export async function isAfterSaleDelivery(order: Order & { status: string }, preview = false) {
  return order.status === "delivered" && (await getOrdersWithAfterSale([order], preview)).has(order.id);
}

type Event = {
  id: string;
  orderId: string;
  messageId: string;
  beforeDelivery?: boolean;
  intervention?: boolean;
  title: string;
  view: "mine" | "hall";
  text: string;
  createdAt: string;
};

export function dispatchChatNotification(event: Event): NotificationItem {
  return {
    id: "dispatch-chat-" + event.id,
    kind: "dispatch", alertType: "chat",
    chat: { orderId: event.orderId, messageId: event.messageId, ...(event.beforeDelivery && { beforeDelivery: true }) },
    title: event.intervention ? '买家请求人工介入' : event.beforeDelivery ? "订单沟通新消息" : "订单售后新消息",
    description: event.title + " · " + (event.text.slice(0, 100) || "图片消息"),
    href: "/dispatch?view=" + event.view + "&order=" + encodeURIComponent(event.orderId) + "&chat=1&message=" + encodeURIComponent(event.messageId),
    tone: event.intervention ? 'warning' : 'info',
    createdAt: event.createdAt,
    orderId: event.orderId,
    orderTitle: event.title,
    actionable: !!event.intervention,
    ...(event.intervention && {status:'待介入',actionLabel:'处理留言'}),
  };
}

export async function listDispatchChatNotifications(actor: Actor, preview = false, { unreadOnly = false, orderId, includeHolds = false }: { unreadOnly?: boolean; orderId?: string; includeHolds?:boolean } = {}) {
  // Administrators can inspect every thread, but the live inbox follows reviewer assignments.
  const allReviewers = actor.isAdmin && !unreadOnly;
  if (preview) {
    const [orders, messages, tickets] = await Promise.all([
      listPreviewDispatchOrders(), listPreviewRevisionMessages(), listLegacyDispatchPreviewTickets(),
    ]);
    const byId = new Map((orders || []).map(order => [order.id, order]));
    const byNumber = new Map((orders || []).map(order => [order.orderNumber, order]));
    const events: Event[] = [];
    function append(order: NonNullable<typeof orders>[number] | undefined, role: string, id: string, messageId: string, text: string, createdAt: string, beforeDelivery = false) {
      if (!order || (orderId && order.id !== orderId)) return;
      const buyer = order.userId === actor.id;
      const ownQueue = order.reviewerId ? order.reviewerId === actor.id : actor.isAdmin || !beforeDelivery;
      const support = allReviewers || ((actor.isAdmin || actor.isReviewer) && ownQueue);
      if ((role === "buyer" && !buyer && support) || (role !== "buyer" && buyer)) {
        events.push({ id, messageId, beforeDelivery, text, createdAt, title: order.title, orderId: order.id, view: role === "buyer" ? "hall" : "mine" });
      }
    }
    for (const message of messages) {
      if (message.senderId !== actor.id) append(byId.get(message.orderId), message.role, message.id, message.id, message.text, message.createdAt, message.beforeDelivery);
    }
    for (const ticket of tickets) {
      const order = byNumber.get(ticket.relatedOrderNumber || "");
      if (ticket.userId !== actor.id) append(order, "buyer", "legacy-" + ticket.id, "ticket-" + ticket.id, ticket.description, ticket.createdAt);
      if (ticket.adminNote?.trim() && ticket.handledBy !== actor.id) append(order, "admin", "legacy-reply-" + ticket.id, "note-" + ticket.id, ticket.adminNote, ticket.handledAt || ticket.updatedAt || ticket.createdAt);
    }
    const sorted = sortFeed(events.map(dispatchChatNotification));
    return sorted;
  }

  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & Event)[]>(`
    WITH scoped AS (
      SELECT id, user_id, order_number, title, status, reviewer_id,
        IF(${pendingCancellationSql('dispatch_orders')},NULL,intervention_message_id) AS intervention_message_id,
        CASE WHEN user_id = ? THEN 'mine' ELSE 'hall' END AS view
      FROM dispatch_orders
      WHERE (user_id = ? OR ? OR (? AND (reviewer_id IS NULL OR reviewer_id=?)))
        ${orderId ? "AND id = ?" : ""}
    ), events AS (
      SELECT m.id, m.id AS messageId, d.id AS orderId, d.title, d.view, m.message_text AS text, m.created_at AS createdAt, m.before_delivery AS beforeDelivery,
        (d.view='hall' AND d.intervention_message_id=m.id AND (d.reviewer_id IS NULL OR d.reviewer_id=?)) AS intervention
      FROM scoped d JOIN dispatch_revision_messages m ON m.order_id = d.id
      WHERE m.sender_id <> ? AND (m.client_id IS NULL OR m.client_id NOT LIKE 'requirements:%')
        AND ((d.view = 'mine' AND m.sender_role IN ('admin','designer')) OR (d.view = 'hall' AND m.sender_role = 'buyer'
        AND (m.before_delivery = FALSE OR ? OR d.reviewer_id = ? OR (d.reviewer_id IS NULL AND d.status='in_progress'))))
      UNION ALL
      SELECT CONCAT('legacy-', t.id), CONCAT('ticket-', t.id), d.id, d.title, d.view, t.description, t.created_at, FALSE, FALSE
      FROM scoped d JOIN support_tickets t ON t.related_order_number = d.order_number AND t.user_id = d.user_id
      WHERE t.page_url = '/dispatch' AND d.view = 'hall'
      UNION ALL
      SELECT CONCAT('legacy-reply-', t.id), CONCAT('note-', t.id), d.id, d.title, d.view, t.admin_note, COALESCE(t.handled_at,t.updated_at,t.created_at), FALSE, FALSE
      FROM scoped d JOIN support_tickets t ON t.related_order_number = d.order_number AND t.user_id = d.user_id
      WHERE t.page_url = '/dispatch' AND d.view = 'mine' AND COALESCE(t.admin_note,'') <> ''
        AND (t.handled_by IS NULL OR t.handled_by <> ?)
    )
    , recent AS (
      SELECT id FROM events ORDER BY createdAt DESC, id LIMIT 24
    )
    SELECT id,messageId,orderId,title,view,text,createdAt,beforeDelivery,intervention FROM events
    WHERE NOT EXISTS (SELECT 1 FROM notification_reads r
      WHERE r.user_id = ? AND r.event_key = SHA2(CONCAT('dispatch-chat-', events.id), 256))
      ${includeHolds ? 'OR intervention=TRUE' : ''}
      ${unreadOnly ? "" : "OR id IN (SELECT id FROM recent)"}
    ORDER BY createdAt DESC, id`,
    [actor.id, actor.id, allReviewers, Boolean(actor.isAdmin || actor.isReviewer), actor.id, ...(orderId ? [orderId] : []), actor.id, actor.id, actor.isAdmin, actor.id, actor.id, actor.id]);
  return rows.map(row => dispatchChatNotification({ ...row, createdAt: new Date(row.createdAt).toISOString() }));
}
