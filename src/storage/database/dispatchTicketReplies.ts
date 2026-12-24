// Receipt confirmation and sending share the order lock. The explicit flag is
// authoritative within the same second; legacy rows have only their timestamp.
export function currentQuestionSql(table:'d'|'dispatch_orders') {
  return `(${table}.status<>'completed' OR ${table}.confirmed_at IS NULL OR m.after_receipt=TRUE
    OR m.created_at>=${table}.confirmed_at + INTERVAL 1 SECOND)`;
}

// A later action on another ticket can hide a still-unanswered message in the
// order-wide timestamps. Only multi-ticket orders need the extra grouped pass.
// Ticket numbers increase on application. A quote affects only that message
// and its immediate reply, never the next unquoted buyer follow-up.
export function pendingTicketReplyAt(table:'d'|'dispatch_orders') {
  return `IF(EXISTS (SELECT 1 FROM dispatch_revision_messages t WHERE t.order_id=${table}.id
      AND t.ticket_no>1 AND t.before_delivery=FALSE),
    ${unansweredTickets(table,'MAX(thread.asked)')},NULL)`;
}

export function pendingReplyTicketsSql() {
  return unansweredTickets('dispatch_orders','JSON_ARRAYAGG(thread.ticket)');
}

function unansweredTickets(table:'d'|'dispatch_orders', aggregate:'MAX(thread.asked)'|'JSON_ARRAYAGG(thread.ticket)') {
  return `(SELECT ${aggregate} FROM (
      SELECT order_id, ticket,
        MAX(IF(sender_role='buyer' AND current_question AND COALESCE(ticket_state,'open')='open',created_at,NULL)) AS asked,
        MAX(IF(sender_role<>'buyer' OR ticket_state IN ('working','resolved'),created_at,NULL)) AS answered,
        MAX(ticket_delivery) AS delivery
      FROM (
        SELECT m.order_id,m.sender_role,m.created_at,m.ticket_state,m.ticket_delivery,${currentQuestionSql(table)} AS current_question,
          COALESCE(m.resolves_ticket,m.quoted_ticket,
            IF(m.sender_role<>'buyer',LAG(IF(m.sender_role='buyer',m.quoted_ticket,NULL)) OVER history,NULL),
            MAX(m.ticket_no) OVER history) AS ticket
        FROM dispatch_revision_messages m WHERE m.order_id=${table}.id AND m.before_delivery=FALSE
          AND (m.client_id IS NULL OR m.client_id NOT LIKE 'requirements:%')
        WINDOW history AS (ORDER BY m.created_at,m.id)
      ) addressed GROUP BY order_id,ticket
    ) thread
    LEFT JOIN dispatch_after_sale_work w ON w.order_id=thread.order_id AND w.ticket_no=thread.ticket AND w.created_at>=thread.asked
    LEFT JOIN dispatch_delivery_versions v ON v.order_id=thread.order_id AND v.version=thread.delivery AND v.delivered_at>=thread.asked
    WHERE thread.ticket IS NOT NULL AND thread.asked IS NOT NULL AND (thread.answered IS NULL OR thread.asked>thread.answered)
      AND w.order_id IS NULL AND v.order_id IS NULL)`;
}

// The order timestamp rounds to seconds. Prefer the version's actual millisecond
// boundary so a message just before or after publication stays on its own side.
export function latestDeliveryAtSql(table:'d'|'dispatch_orders') {
  return `COALESCE((SELECT v.delivered_at FROM dispatch_delivery_versions v WHERE v.order_id=${table}.id
    ORDER BY v.version DESC LIMIT 1),${table}.delivered_at,'1970-01-01')`;
}
