import type { RowDataPacket } from 'mysql2/promise';
import { getMysqlPool } from './client';
import { dispatchDraftLabel } from '@/lib/dispatchDraftLabel';
import { dispatchReviewsHref } from '@/lib/dispatchView';
import { artworkReviewNotification, type NotificationItem } from '@/lib/notificationFeed';

// Project only inbox fields. The artwork manifest, audit checks, PSD keys and marked screenshots stay in the review API.
type Staff = {id:string; isAdmin:boolean};

export async function listArtworkNotifications(staff:Staff, activeOnly = false) {
  const db = await getMysqlPool();
  const [active, decisions] = await Promise.all([
    db.query<RowDataPacket[]>(`SELECT j.id AS jobId, d.id AS orderId, d.order_number AS orderNumber, d.title, j.revision_round AS currentRound, snapshot.file_version AS fileVersion,
      (j.status='failed' AND j.issue_json IS NOT NULL) AS awaitingReply,
      IF(j.status='processing','制作端失联',j.error) AS failureReason,j.worker_stage AS failureStage,
      JSON_UNQUOTE(JSON_EXTRACT(j.checks_json,'$.flatStage')) AS flatStage,
      IF(j.status='processing','failed',j.status) AS status, j.version, j.updated_at AS updatedAt,
      UNIX_TIMESTAMP(d.created_at) + d.delivery_hours * 3600 AS deadlineEpoch,
      (EXISTS(SELECT 1 FROM dispatch_automation_review_messages m WHERE m.job_id=j.id AND m.message_kind NOT IN ('reassign','plate'))
        OR d.delivered_at IS NOT NULL OR (j.status='review' AND j.lease IS NULL AND j.production_mode='automation')) AS isRevision
      FROM dispatch_automation_jobs j JOIN dispatch_orders d ON d.id=j.order_id
      LEFT JOIN dispatch_automation_drafts snapshot ON snapshot.job_id=j.id AND snapshot.review_version=j.version
      WHERE (? OR d.reviewer_id IS NULL OR d.reviewer_id=?) AND d.status IN ('in_progress','delivered','completed') AND (j.status IN ('review','failed')
        OR (j.status='processing' AND j.lease_round>=3 AND j.lease_expires_at<=UTC_TIMESTAMP(3)))`,[staff.isAdmin,staff.id]),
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
    const item = artworkReviewNotification({ jobId: row.jobId, orderId: row.orderId, orderNumber: row.orderNumber, title: row.title,
      failureReason:row.failureReason, failureStage:row.failureStage, flatStage:row.flatStage,
      version: row.version, round: row.currentRound, fileVersion: row.fileVersion, status: row.status, awaitingReply:Boolean(row.awaitingReply), updatedAt: row.updatedAt.toISOString(), deadline: new Date(Number(row.deadlineEpoch) * 1000).toISOString(), isRevision: !!row.isRevision });
    return item ? [item] : [];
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
    WHERE j.production_mode='manual' AND j.status IN ('queued','failed') AND d.status IN ('in_progress','delivered','completed')
      AND d.designer_user_id=? AND d.user_id<>?`, [artistId, artistId]);
  return rows.map(row => ({
    id: `manual-revision-${row.id}-${row.version}`, kind: 'dispatch', title: row.orderStatus !== 'in_progress' ? '收到内部修稿要求' : '收到制作任务',
    description: row.title, orderTitle: row.title, orderId: row.orderId, status: row.orderStatus !== 'in_progress' ? '待修稿' : '待制作',
    href: '/dispatch?view=accepted&order=' + encodeURIComponent(row.orderId), tone: 'warning',
    createdAt: row.updated_at.toISOString(), actionable: true, alertType: 'revision-assigned', actionLabel: row.orderStatus !== 'in_progress' ? '查看修稿要求' : '查看制作要求',
  }));
}

export async function listAfterSaleIntake(staff:Staff): Promise<NotificationItem[]> {
  const db = await getMysqlPool();
  const [rows] = await db.query<RowDataPacket[]>(`
    WITH conversation AS (
      SELECT d.id,d.title,(SELECT COUNT(*) FROM dispatch_revision_messages m WHERE m.order_id=d.id AND m.ticket_state='open') AS pendingTickets, GREATEST(
        COALESCE((SELECT MAX(m.created_at) FROM dispatch_revision_messages m WHERE m.order_id=d.id AND m.before_delivery=FALSE AND m.sender_role='buyer'),'1970-01-01'),
        COALESCE((SELECT MAX(t.created_at) FROM support_tickets t WHERE t.page_url='/dispatch' AND t.related_order_number=d.order_number AND t.user_id=d.user_id),'1970-01-01')
      ) AS asked, GREATEST(
        COALESCE((SELECT MAX(m.created_at) FROM dispatch_revision_messages m WHERE m.order_id=d.id AND m.before_delivery=FALSE AND m.sender_role IN ('admin','designer')),'1970-01-01'),
        COALESCE((SELECT MAX(COALESCE(t.handled_at,t.updated_at)) FROM support_tickets t WHERE t.page_url='/dispatch' AND t.related_order_number=d.order_number AND t.user_id=d.user_id AND COALESCE(t.admin_note,'')<>''),'1970-01-01'),
        COALESCE((SELECT MAX(w.created_at) FROM dispatch_after_sale_work w WHERE w.order_id=d.id),'1970-01-01'),
        COALESCE(d.delivered_at,'1970-01-01'), COALESCE(d.confirmed_at,'1970-01-01')
      ) AS handled FROM dispatch_orders d WHERE d.user_id<>? AND (? OR d.reviewer_id IS NULL OR d.reviewer_id=?) AND (d.status='delivered'
        OR (d.status='completed' AND EXISTS (SELECT 1 FROM dispatch_revision_messages m WHERE m.order_id=d.id AND m.after_receipt=TRUE)))
    ) SELECT id,title,pendingTickets,CAST(asked AS DATETIME(3)) AS askedAt FROM conversation WHERE asked>handled OR pendingTickets>0`, [staff.id,staff.isAdmin,staff.id]);
  return rows.map(row => ({
    id: `after-sale-reply-${row.id}-${row.askedAt.getTime()}`, kind: 'dispatch', title: row.pendingTickets ? `${row.pendingTickets} 张售后工单待处理` : '买家售后待回复',
    description: row.title, orderId: row.id, orderTitle: row.title, status: '待接待', actionable: true,
    href: '/dispatch?view=hall&order=' + encodeURIComponent(row.id) + '&chat=1', tone: 'warning',
    actionLabel: '接待买家', createdAt: row.askedAt.toISOString(),
  }));
}
