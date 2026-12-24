import type { RowDataPacket } from 'mysql2/promise';
import { getMysqlPool } from './client';
import { notificationHeld, pendingCancellationSql } from './dispatchHolds';
import { currentQuestionSql, latestDeliveryAtSql, pendingTicketReplyAt } from './dispatchTicketReplies';
import { dispatchDraftLabel } from '@/lib/dispatchDraftLabel';
import { dispatchReviewsHref } from '@/lib/dispatchView';
import { dispatchTimestamp } from '@/lib/dispatchCardState';
import { artworkReviewNotification, type NotificationItem } from '@/lib/notificationFeed';

// Project only inbox fields. The artwork manifest, audit checks, PSD keys and marked screenshots stay in the review API.
type Staff = {id:string; isAdmin:boolean};

export function orderDeadline(createdAt: string | Date, hours: number) {
  const start = createdAt instanceof Date ? createdAt.getTime() : dispatchTimestamp(createdAt);
  return Number.isFinite(start) && hours > 0 ? new Date(start + hours * 3600000).toISOString() : undefined;
}

type Pending = { id: string; title: string; createdAt: string; deliveryHours: number };

export function pendingAssignmentNotification(order: Pending): NotificationItem {
  return {
    id: 'dispatch-claim-' + order.id, kind: 'dispatch', pendingClaim: true, orderId: order.id, orderTitle: order.title,
    title: '新订单待指派', status: '待接单', description: '要求 ' + order.deliveryHours + ' 小时内交付',
    actionLabel: '指派画师', actionable: true, tone: 'warning', createdAt: order.createdAt,
    alertType: 'new-claim', deadline: orderDeadline(order.createdAt, order.deliveryHours),
    href: '/dispatch?view=hall&order=' + encodeURIComponent(order.id),
  };
}

export async function listPendingAssignments(userId: string, fromSecond?: number) {
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & Omit<Pending,'createdAt'> & {createdEpoch:number})[]>(
    `SELECT id, title, UNIX_TIMESTAMP(created_at) AS createdEpoch, delivery_hours AS deliveryHours FROM dispatch_orders
     WHERE status = 'pending_assignment' AND user_id <> ?
     ${fromSecond === undefined ? '' : 'AND created_at >= FROM_UNIXTIME(?)'} ORDER BY created_at DESC`,
    fromSecond === undefined ? [userId] : [userId, fromSecond]);
  return rows.map(({createdEpoch, ...order}) => pendingAssignmentNotification({
    ...order, createdAt: new Date(Number(createdEpoch) * 1000).toISOString(),
  }));
}

export async function listCancellationRequests(staff:Staff):Promise<NotificationItem[]> {
  const [rows] = await (await getMysqlPool()).query<RowDataPacket[]>(`
    SELECT d.id,d.title,JSON_LENGTH(d.cancellation_history) AS revision,
      JSON_UNQUOTE(JSON_EXTRACT(d.cancellation_history,'$[last].at')) AS requestedAt
    FROM dispatch_orders d WHERE d.status='in_progress' AND ${pendingCancellationSql('d')}
      AND d.user_id<>? AND (d.reviewer_id IS NULL OR d.reviewer_id=?)`,[staff.id,staff.id]);
  return rows.map(row=>({id:`cancel-request-${row.id}-${row.revision}`,kind:'dispatch',orderId:row.id,orderTitle:row.title,
    title:'买家申请取消订单',description:row.title,status:'待介入',tone:'warning',createdAt:row.requestedAt,
    href:'/dispatch?view=hall&order='+encodeURIComponent(row.id),actionable:true,actionLabel:'处理申请'}));
}

export async function listArtworkNotifications(staff:Staff, activeOnly = false) {
  const db = await getMysqlPool();
  const [active, decisions] = await Promise.all([
    db.query<RowDataPacket[]>(`SELECT j.id AS jobId, d.id AS orderId, d.order_number AS orderNumber, d.title, j.revision_round AS currentRound, snapshot.file_version AS fileVersion,
      (j.status='failed' AND j.issue_json IS NOT NULL) AS awaitingReply,
      IF(j.status='processing','制作端失联',j.error) AS failureReason,j.worker_stage AS failureStage,
      JSON_UNQUOTE(JSON_EXTRACT(j.checks_json,'$.flatStage')) AS flatStage,
      IF(j.status='processing','failed',j.status) AS status, j.version, j.updated_at AS updatedAt,
      d.reviewer_id AS reviewerId,
      CASE WHEN d.status='in_progress' THEN UNIX_TIMESTAMP(d.created_at) + d.delivery_hours * 3600 END AS deadlineEpoch,
      (EXISTS(SELECT 1 FROM dispatch_automation_review_messages m WHERE m.job_id=j.id AND m.message_kind NOT IN ('reassign','plate'))
        OR d.delivered_at IS NOT NULL OR (j.status='review' AND j.lease IS NULL AND j.production_mode='automation')) AS isRevision
      FROM dispatch_automation_jobs j JOIN dispatch_orders d ON d.id=j.order_id
      LEFT JOIN dispatch_automation_drafts snapshot ON snapshot.job_id=j.id AND snapshot.review_version=j.version
      WHERE NOT ${notificationHeld} AND (? OR d.reviewer_id IS NULL OR d.reviewer_id=?) AND d.status IN ('in_progress','delivered','completed')
        AND (j.reply_until IS NULL OR j.reply_until<=UTC_TIMESTAMP(3)) AND (j.status IN ('review','failed')
        OR (j.status='processing' AND j.lease_round>=3 AND j.lease_expires_at<=UTC_TIMESTAMP(3)))`,[staff.isAdmin && !activeOnly,staff.id]),
    activeOnly ? null : db.query<RowDataPacket[]>(`SELECT j.id AS jobId,d.id AS orderId,d.title,m.review_version AS version, snapshot.revision_round AS draftRound, snapshot.file_version AS fileVersion,
        m.created_at AS occurredAt, IF(snapshot.job_id IS NULL,'replied','returned') AS decision
      FROM dispatch_automation_review_messages m JOIN dispatch_automation_jobs j ON j.id=m.job_id
      JOIN dispatch_orders d ON d.id=j.order_id
      LEFT JOIN dispatch_automation_drafts snapshot ON snapshot.job_id=j.id AND snapshot.review_version=m.review_version
      WHERE m.message_kind='revise' AND (? OR d.reviewer_id=? OR m.reviewer_id=?)
      UNION ALL
      SELECT j.id,d.id,d.title,a.review_version,snapshot.revision_round,snapshot.file_version,a.approved_at,'approved'
      FROM dispatch_automation_approvals a JOIN dispatch_orders d ON d.id=a.order_id
      JOIN dispatch_automation_jobs j ON j.order_id=d.id
      LEFT JOIN dispatch_automation_drafts snapshot ON snapshot.job_id=j.id AND snapshot.review_version=COALESCE(a.selected_version,a.review_version)
      WHERE (? OR d.reviewer_id=? OR a.reviewer_id=?)
      ORDER BY occurredAt DESC, version DESC, jobId LIMIT 100`,[staff.isAdmin,staff.id,staff.id,staff.isAdmin,staff.id,staff.id]),
  ]);
  const notices = active[0].flatMap(row => {
    const mine = !row.reviewerId || row.reviewerId === staff.id;
    const item = artworkReviewNotification({ jobId: row.jobId, orderId: row.orderId, orderNumber: row.orderNumber, title: row.title,
      failureReason:row.failureReason, failureStage:row.failureStage, flatStage:row.flatStage,
      version: row.version, round: row.currentRound, fileVersion: row.fileVersion, status: row.status, awaitingReply:Boolean(row.awaitingReply), updatedAt: row.updatedAt.toISOString(),
      deadline: mine && row.deadlineEpoch != null ? new Date(Number(row.deadlineEpoch) * 1000).toISOString() : undefined, isRevision: !!row.isRevision });
    if (!item) return [];
    return [mine ? item : { ...item, actionable: false, actionLabel: '查看审稿' }];
  });
  if (!decisions) return notices;
  const history = decisions[0].map((row): NotificationItem => {
    const approved = row.decision === 'approved';
    const replied = row.decision === 'replied';
    return { id: `artwork-history-${row.jobId}-${replied ? 'returned' : row.decision}-${row.version}`, kind: 'admin-artwork', orderId: row.orderId,
      orderTitle: row.title, title: approved ? '稿件已审核通过' : replied ? '审核员已回复画师' : '稿件已退回修改', status: approved ? '已交付' : replied ? '已回复' : '已退回',
      description: replied ? row.title : `${row.title} · ${dispatchDraftLabel(row.draftRound, row.fileVersion)}`, href: dispatchReviewsHref(row.jobId),
      handled: true, actionable: false,
      tone: approved ? 'success' : 'info', createdAt: row.occurredAt.toISOString() };
  });
  return [...notices, ...history];
}

export async function listArtistRevisionTasks(artistId: string): Promise<NotificationItem[]> {
  const db = await getMysqlPool();
  const [rows] = await db.query<RowDataPacket[]>(`
    SELECT j.id,j.version,j.updated_at,d.id AS orderId,d.title,d.status AS orderStatus
    FROM dispatch_automation_jobs j JOIN dispatch_orders d ON d.id=j.order_id
    WHERE NOT ${notificationHeld} AND j.production_mode='manual' AND j.status IN ('queued','failed') AND d.status IN ('in_progress','delivered','completed')
      AND d.designer_user_id=? AND d.user_id<>?`, [artistId, artistId]);
  return rows.map(row => ({
    id: `manual-revision-${row.id}-${row.version}`, kind: 'dispatch', title: row.orderStatus !== 'in_progress' ? '收到内部修稿要求' : '收到制作任务',
    description: row.title, orderTitle: row.title, orderId: row.orderId, status: row.orderStatus !== 'in_progress' ? '待修稿' : '待制作',
    href: '/dispatch?view=accepted&order=' + encodeURIComponent(row.orderId), tone: 'warning',
    createdAt: row.updated_at.toISOString(), actionable: true, alertType: 'revision-assigned', actionLabel: row.orderStatus !== 'in_progress' ? '查看修稿要求' : '查看制作要求',
  }));
}

export async function listAfterSaleIntake(staff:Staff, activeOnly = false): Promise<NotificationItem[]> {
  const db = await getMysqlPool();
  const [rows] = await db.query<RowDataPacket[]>(`
    WITH conversation AS (
      SELECT d.id,d.title,d.reviewer_id AS reviewerId,(SELECT COUNT(*) FROM dispatch_revision_messages m WHERE m.order_id=d.id AND m.ticket_state='open'
        AND ${currentQuestionSql('d')}) AS pendingTickets, GREATEST(
        COALESCE((SELECT MAX(m.created_at) FROM dispatch_revision_messages m WHERE m.order_id=d.id AND m.before_delivery=FALSE AND m.sender_role='buyer'
          AND ${currentQuestionSql('d')}),'1970-01-01'),
        COALESCE((SELECT MAX(t.created_at) FROM support_tickets t WHERE t.page_url='/dispatch' AND t.related_order_number=d.order_number AND t.user_id=d.user_id
          AND (d.confirmed_at IS NULL OR t.created_at>d.confirmed_at)),'1970-01-01')
      ) AS asked, GREATEST(
        COALESCE((SELECT MAX(m.created_at) FROM dispatch_revision_messages m WHERE m.order_id=d.id AND m.before_delivery=FALSE AND m.sender_role IN ('admin','designer')),'1970-01-01'),
        COALESCE((SELECT MAX(COALESCE(t.handled_at,t.updated_at)) FROM support_tickets t WHERE t.page_url='/dispatch' AND t.related_order_number=d.order_number AND t.user_id=d.user_id AND COALESCE(t.admin_note,'')<>''),'1970-01-01'),
        COALESCE((SELECT MAX(w.created_at) FROM dispatch_after_sale_work w WHERE w.order_id=d.id),'1970-01-01'),
        ${latestDeliveryAtSql('d')}
      ) AS handled, ${pendingTicketReplyAt('d')} AS ticketAsked FROM dispatch_orders d WHERE d.intervention_message_id IS NULL AND d.user_id<>? AND (? OR d.reviewer_id IS NULL OR d.reviewer_id=?) AND (d.status='delivered'
        OR (d.status='completed' AND EXISTS (SELECT 1 FROM dispatch_revision_messages m WHERE m.order_id=d.id AND m.before_delivery=FALSE
          AND m.sender_role='buyer' AND ${currentQuestionSql('d')})))
    ) SELECT id,title,reviewerId,pendingTickets,CAST(IF(asked>handled OR pendingTickets>0,asked,ticketAsked) AS DATETIME(3)) AS askedAt
      FROM conversation WHERE asked>handled OR pendingTickets>0 OR ticketAsked IS NOT NULL`, [staff.id,staff.isAdmin && !activeOnly,staff.id]);
  return rows.map(row => {
    const mine = !row.reviewerId || row.reviewerId === staff.id;
    return {
      id: `after-sale-reply-${row.id}-${row.askedAt.getTime()}`, kind: 'dispatch', title: row.pendingTickets ? `${row.pendingTickets} 张售后工单待处理` : '买家售后待回复',
      description: row.title, orderId: row.id, orderTitle: row.title, status: '待接待', actionable: mine,
      href: '/dispatch?view=hall&order=' + encodeURIComponent(row.id) + '&chat=1', tone: 'warning',
      actionLabel: mine ? '接待买家' : '查看工单', createdAt: row.askedAt.toISOString(),
    };
  });
}
