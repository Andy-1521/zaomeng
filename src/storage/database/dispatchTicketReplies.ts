// Receipt confirmation and sending share the order lock. The explicit flag is
// authoritative within the same second; legacy rows have only their timestamp.
export function currentQuestionSql(table:'d'|'dispatch_orders') {
  return `(${table}.status<>'completed' OR ${table}.confirmed_at IS NULL OR m.after_receipt=TRUE
    OR m.created_at>=${table}.confirmed_at + INTERVAL 1 SECOND)`;
}

type Orders = 'd'|'dispatch_orders';

// An automatic acknowledgement stays in the conversation, not in either inbox.
export const notReceipt = `NOT (m.sender_id='system:dispatch-service' AND COALESCE(m.client_id,'') LIKE 'service:ack:%')`;

// Only standalone acknowledgements after delivery are silent. An image, a new
// ticket, a production confirmation or a message with more text needs attention.
export const needsAnswer = `(m.before_delivery OR m.ticket_no IS NOT NULL OR COALESCE(JSON_LENGTH(m.attachments),0)>0
  OR TRIM(m.message_text) NOT REGEXP '^(谢谢[您你]?|多谢|辛苦了|收到[了]?|好的|知道了|明白了|已解决|没问题了)[。！!~～ ]*$')`;

export function replyTimes(table:Orders) {
  const support=`t.page_url='/dispatch' AND t.user_id=${table}.user_id AND t.related_order_number=${table}.order_number`;
  const asked=`GREATEST(
    COALESCE((SELECT MAX(m.created_at) FROM dispatch_revision_messages m WHERE m.order_id=${table}.id
      AND m.sender_role='buyer' AND COALESCE(m.ticket_state,'open')='open' AND ${currentQuestionSql(table)} AND ${needsAnswer}
      AND (m.client_id IS NULL OR m.client_id NOT LIKE 'requirements:%') AND m.before_delivery=(${table}.status='in_progress')), '1970-01-01'),
    COALESCE((SELECT MAX(t.created_at) FROM support_tickets t WHERE ${support}
      AND (${table}.confirmed_at IS NULL OR t.created_at>${table}.confirmed_at) AND t.status IN ('pending','processing')
      AND COALESCE(t.admin_note,'')=''), '1970-01-01'))`;
  // A production clarification is consumed only when the current submitted
  // version includes the exact buyer answer. A later question stays pending.
  const acceptedAnswer=`IF(${table}.status='in_progress', (SELECT MAX(a.created_at)
    FROM dispatch_automation_jobs j JOIN dispatch_revision_messages q ON q.order_id=j.order_id AND q.id=j.question_id
    JOIN dispatch_revision_messages a ON a.order_id=j.order_id AND a.sender_role='buyer' AND a.before_delivery
      AND a.created_at>q.created_at AND SHA2(a.id,256)=${table}.requirements_revision
    JOIN dispatch_automation_drafts draft ON draft.job_id=j.id AND draft.review_version=j.version
    WHERE j.order_id=${table}.id AND j.status='review' AND j.reply_until IS NULL AND q.wait_minutes IS NOT NULL
      AND draft.created_at>=a.created_at AND a.message_text NOT REGEXP '[?？]|退款|投诉|取消|多久|什么时候'),NULL)`;
  const handled=`GREATEST(
    COALESCE(${acceptedAnswer}, '1970-01-01'),
    COALESCE((SELECT MAX(m.created_at) FROM dispatch_revision_messages m WHERE m.order_id=${table}.id
      AND ${notReceipt} AND (m.sender_role<>'buyer' OR m.ticket_state IN ('working','resolved'))), '1970-01-01'),
    COALESCE((SELECT MAX(COALESCE(t.handled_at,t.updated_at,t.created_at)) FROM support_tickets t WHERE ${support}
      AND COALESCE(t.admin_note,'')<>''), '1970-01-01'),
    COALESCE((SELECT MAX(w.created_at) FROM dispatch_after_sale_work w WHERE w.order_id=${table}.id), '1970-01-01'),
    ${latestDeliveryAtSql(table)})`;
  const ticketAsked=`IF(${table}.status IN ('delivered','completed') AND EXISTS (SELECT 1 FROM dispatch_revision_messages t
    WHERE t.order_id=${table}.id AND t.ticket_no>1 AND t.before_delivery=FALSE),${unansweredTickets(table,'MAX(thread.asked)')},NULL)`;
  return {asked,handled,ticketAsked};
}

export function pendingReplyTicketsSql() {
  return unansweredTickets('dispatch_orders','JSON_ARRAYAGG(thread.ticket)');
}

function unansweredTickets(table:'d'|'dispatch_orders', aggregate:'MAX(thread.asked)'|'JSON_ARRAYAGG(thread.ticket)') {
  // A buyer can describe the next repair in chat before opening its ticket.
  // Retire that gap only between two delivered tickets, never an explicit quote.
  const coveredGap = `m.quoted_ticket IS NULL AND m.ticket_no IS NULL AND EXISTS (
    SELECT 1 FROM dispatch_revision_messages prior
    JOIN dispatch_delivery_versions pv ON pv.order_id=prior.order_id AND pv.version=prior.ticket_delivery
    JOIN dispatch_revision_messages following ON following.order_id=prior.order_id AND following.ticket_no=prior.ticket_no+1
    JOIN dispatch_delivery_versions fv ON fv.order_id=following.order_id AND fv.version=following.ticket_delivery
    WHERE prior.order_id=m.order_id AND prior.ticket_state='resolved' AND following.ticket_state='resolved'
      AND pv.delivered_at<m.created_at AND m.created_at<following.created_at AND following.created_at<=fv.delivered_at)`;
  return `(SELECT ${aggregate} FROM (
      SELECT order_id, ticket,
        MAX(IF(sender_role='buyer' AND current_question AND COALESCE(ticket_state,'open')='open',created_at,NULL)) AS asked,
        MAX(IF(sender_role<>'buyer' OR ticket_state IN ('working','resolved'),created_at,NULL)) AS answered,
        MAX(ticket_delivery) AS delivery
      FROM (
        SELECT m.order_id,m.sender_role,m.created_at,m.ticket_state,m.ticket_delivery,
          (${currentQuestionSql(table)} AND ${needsAnswer} AND NOT (${coveredGap})) AS current_question,
          COALESCE(m.resolves_ticket,m.quoted_ticket,
            IF(m.sender_role<>'buyer',LAG(IF(m.sender_role='buyer',m.quoted_ticket,NULL)) OVER history,NULL),
            MAX(m.ticket_no) OVER history) AS ticket
        FROM dispatch_revision_messages m WHERE m.order_id=${table}.id AND m.before_delivery=FALSE
          AND ${notReceipt}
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
