import type { RowDataPacket } from 'mysql2/promise';
import { getMysqlPool } from './client';
import { dispatchReviewsHref } from '@/lib/dispatchView';
import { artworkReviewNotification, type NotificationItem } from '@/lib/notificationFeed';

// Project only inbox fields. The artwork manifest, audit checks, PSD keys and marked screenshots stay in the review API.
export async function listArtworkNotifications(reviewerId: string) {
  const db = await getMysqlPool();
  const [active, decisions] = await Promise.all([
    db.query<RowDataPacket[]>(`SELECT j.id AS jobId, d.id AS orderId, d.order_number AS orderNumber, d.title,
      IF(j.status='processing','failed',j.status) AS status, j.version, j.updated_at AS updatedAt,
      DATE_ADD(d.created_at, INTERVAL d.delivery_hours HOUR) AS deadline,
      (EXISTS(SELECT 1 FROM dispatch_automation_review_messages m WHERE m.job_id=j.id)
        OR d.delivered_at IS NOT NULL OR (j.status='review' AND j.lease IS NULL)) AS isRevision
      FROM dispatch_automation_jobs j JOIN dispatch_orders d ON d.id=j.order_id
      WHERE d.status IN ('in_progress','delivered') AND (j.status IN ('review','failed')
        OR (j.status='processing' AND j.lease_round>=3 AND j.lease_expires_at<=UTC_TIMESTAMP(3)))`),
    db.query<RowDataPacket[]>(`SELECT j.id AS jobId,d.id AS orderId,d.title,m.review_version AS version,
        m.created_at AS occurredAt,m.reviewer_id AS reviewerId,'returned' AS decision
      FROM dispatch_automation_review_messages m JOIN dispatch_automation_jobs j ON j.id=m.job_id
      JOIN dispatch_orders d ON d.id=j.order_id
      UNION ALL
      SELECT j.id,d.id,d.title,a.review_version,a.approved_at,a.reviewer_id,'approved'
      FROM dispatch_automation_approvals a JOIN dispatch_orders d ON d.id=a.order_id
      JOIN dispatch_automation_jobs j ON j.order_id=d.id
      ORDER BY occurredAt DESC, version DESC, jobId LIMIT 100`),
  ]);
  const notices = active[0].flatMap(row => {
    const item = artworkReviewNotification({ jobId: row.jobId, orderId: row.orderId, orderNumber: row.orderNumber, title: row.title,
      version: row.version, status: row.status, updatedAt: row.updatedAt.toISOString(), deadline: row.deadline.toISOString(), isRevision: !!row.isRevision });
    return item ? [item] : [];
  });
  const history = decisions[0].map((row): NotificationItem & { ownDecision: boolean } => {
    const approved = row.decision === 'approved';
    return { id: `artwork-history-${row.jobId}-${row.decision}-${row.version}`, kind: 'admin-artwork', orderId: row.orderId,
      orderTitle: row.title, title: approved ? '稿件已审核通过' : '稿件已退回修改', status: approved ? '已交付' : '已退回',
      description: `${row.title} · V${row.version}`, href: dispatchReviewsHref(row.jobId),
      handled: true, ownDecision: row.reviewerId === reviewerId, actionable: false,
      tone: approved ? 'success' : 'info', createdAt: row.occurredAt.toISOString() };
  });
  return [...notices, ...history];
}
