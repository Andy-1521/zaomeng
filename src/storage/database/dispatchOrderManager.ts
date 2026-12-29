import { and, asc, inArray, desc, eq, getTableColumns, isNull, or, sql } from "drizzle-orm";
import type { DispatchOrderGroup } from "@/lib/dispatchOrderGroup";
import { dispatchBounds, type DispatchFilters } from "@/lib/dispatchOrderFilters";
import { canReviewDispatchOrders, dispatchDeliveryAccess, type DispatchTask } from "@/lib/dispatchPermissions";
import { MAX_DISPATCH_SOURCE_IMAGES, MAX_DISPATCH_ATTACHMENT_BYTES } from "@/lib/dispatchPublishImages";
import { randomUUID } from "crypto";
import { queueReceivedDelivery } from "./dispatchMarketSubmission";
import { dispatchPricing } from "@/lib/diamondWallet";
import { canCancelPendingOrder, cancellationPending, checkCancellationChange, DispatchCancellationError, type CancellationChange, type CancellationEntry } from "@/lib/dispatchCancellation";
import { dispatchHeld } from './dispatchHolds';
import { currentQuestionSql, latestDeliveryAtSql, pendingTicketReplyAt } from './dispatchTicketReplies';
import type { DispatchActor } from "@/lib/dispatchActor";
import { postDiamonds, payDiamonds, walletBalance } from "./diamondWallet";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { getDb, getMysqlPool } from "./client";
import { dispatchDeliveryVersions, dispatchOrders, dispatchRevisionMessages, users } from "./shared/schema";
import type { DispatchOrder } from "./shared/schema";
import { afterSaleWork, automationApprovals, automationDrafts, automationJobs } from "./shared/dispatchAutomationSchema";
import { DeliveryConflict, deliverySummary, nextDeliveryVersions, type DeliverySubmission, type DeliveryVersion } from "@/lib/dispatchDeliveryHistory";
import { getDispatchClaimError } from "@/lib/dispatchClaim";
import { readDevelopmentPilot } from "@/lib/dispatchTrial";

import { dispatchMaterials, isImageOnly, normalizeMaterialTemplate, type MaterialTemplate } from "@/lib/dispatchTemplates";
export const DISPATCH_MATERIALS = dispatchMaterials;
export const DISPATCH_DELIVERY_HOURS = [24, 9, 3] as const;

// The selected draft may precede the approval. Use the same archive for the order and ticket views.
export async function deliveryArchive(db: Pick<Awaited<ReturnType<typeof getDb>>, 'select'>,
  orders: Pick<DispatchOrder, 'id' | 'userId'>[], actor?: DispatchActor) {
  const staffOrders = new Set(orders.filter(order => actor && canReviewDispatchOrders(actor) && order.userId !== actor.id).map(order => order.id));
  const rows = await db.select({ ...getTableColumns(dispatchDeliveryVersions),
    ticketNo: sql<number | null>`(SELECT MAX(m.ticket_no) FROM dispatch_revision_messages m
      WHERE m.order_id=${dispatchDeliveryVersions.orderId} AND m.ticket_delivery=${dispatchDeliveryVersions.version}
      AND m.ticket_state='resolved' AND m.before_delivery=FALSE)`,
    revisionHollow: sql`JSON_EXTRACT(${automationDrafts.checks}, '$.revisionHollow') = TRUE`.mapWith(dispatchOrders.hollow),
    reviewed: automationApprovals.version, source: automationDrafts.source,
    submitter: {name:users.username,avatar:users.avatar,isDesigner:users.isDesigner,isReviewer:users.isReviewer,isAdmin:users.isAdmin,
      isVip:sql`users.vip_cents > 0`.mapWith(value => Number(value) > 0)},
  }).from(dispatchDeliveryVersions)
    .leftJoin(automationApprovals, and(eq(automationApprovals.orderId, dispatchDeliveryVersions.orderId),
      eq(automationApprovals.deliveryVersion, dispatchDeliveryVersions.version)))
    .leftJoin(automationJobs, eq(automationJobs.orderId, automationApprovals.orderId))
    .leftJoin(automationDrafts, and(eq(automationDrafts.jobId, automationJobs.id), eq(automationDrafts.effectKey, automationApprovals.effectKey),
      eq(automationDrafts.version, sql`COALESCE(${automationApprovals.selectedVersion}, ${automationApprovals.version})`)))
    .leftJoin(users,eq(users.id,automationDrafts.submittedById))
    .where(inArray(dispatchDeliveryVersions.orderId, orders.map(order => order.id))).orderBy(asc(dispatchDeliveryVersions.version));
  return rows.map(({reviewed,source,submitter,...row}) => {
    const staff = staffOrders.has(row.orderId);
    const handEdited = source === 'replacement';
    return {...row, designerName: reviewed === null ? row.designerName : null,
      ...(staff && handEdited && {handEdited:true}),
      ...(staff && submitter?.name && (!handEdited || actor?.isAdmin) && {submittedBy:submitter})};
  });
}
export type DispatchStatus = "pending_assignment" | "in_progress" | "delivered" | "completed" | "cancelled";

export type DispatchAttachment = { name: string; url: string; size: number };
export type NormalizedDispatchOrderInput = {
  title: string;
  sourceImageUrl: string;
  sourceImageUrls: string[];
  material: typeof DISPATCH_MATERIALS[number];
  customMaterial: string | null;
  materialTemplate?: MaterialTemplate | null;
  hollow: boolean;
  hollowDetails: string | null;
  hollowAttachments: DispatchAttachment[];
  note: string;
  noteAttachments: DispatchAttachment[];
  allowMarketListing: boolean;
  deliveryHours: typeof DISPATCH_DELIVERY_HOURS[number];
};

function cleanText(value: unknown, maxLength: number) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, maxLength) : "";
}

function cleanUrl(value: unknown, required = false): string | null {
  if (typeof value !== "string" || !value.trim()) {
    if (required) throw new Error("请先上传彩绘主图");
    return null;
  }
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:") throw new Error();
    return url.toString().slice(0, 2000);
  } catch {
    throw new Error("图片地址无效，请重新上传");
  }
}

function normalizeAttachments(value: unknown): DispatchAttachment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 3) throw new Error("每处最多上传 3 个附件");
  return value.map((entry) => {
    const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    const name = cleanText(record.name, 160);
    const url = cleanUrl(record.url, true);
    const size = Number(record.size);
    if (!name || !url || !Number.isFinite(size) || size <= 0 || size > MAX_DISPATCH_ATTACHMENT_BYTES) {
      throw new Error("附件信息无效，请重新上传");
    }
    return { name, url, size };
  });
}

export function normalizeDispatchOrderInput(value: unknown, userId?: string): NormalizedDispatchOrderInput {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const title = cleanText(record.title, 100);
  if (title.length < 2) throw new Error("请填写彩绘图案名称");
  const material = record.material as typeof DISPATCH_MATERIALS[number];
  if (!DISPATCH_MATERIALS.includes(material)) throw new Error("手机壳材质选项无效");
  const customMaterial = material === "自定义" ? cleanText(record.customMaterial, 60) : "";
  if (material === "自定义" && !customMaterial) throw new Error("请填写自定义材质");
  const hollow = record.hollow === true;
  const hollowDetails = cleanText(record.hollowDetails, 800);
  if (!hollow && (hollowDetails || (Array.isArray(record.hollowAttachments) && record.hollowAttachments.length))) {
    throw new Error("未选择镂空，不能填写镂空位置或附件");
  }
  const deliveryHours = Number(record.deliveryHours) as typeof DISPATCH_DELIVERY_HOURS[number];
  if (!DISPATCH_DELIVERY_HOURS.includes(deliveryHours)) throw new Error("交付时效无效");
  const images = record.sourceImageUrls === undefined ? [record.sourceImageUrl] : record.sourceImageUrls;
  if (!Array.isArray(images) || !images.length || images.length > MAX_DISPATCH_SOURCE_IMAGES) {
    throw new Error(`请上传 1 至 ${MAX_DISPATCH_SOURCE_IMAGES} 张彩绘主图`);
  }
  const sourceImageUrls = images.map((url) => cleanUrl(url, true)!);
  if (typeof record.allowMarketListing !== "boolean") throw new Error("请刷新下单页并确认成品上架选项");
  return {
    allowMarketListing: record.allowMarketListing,
    title,
    sourceImageUrl: sourceImageUrls[0],
    sourceImageUrls,
    material,
    customMaterial: customMaterial || null,
    materialTemplate: normalizeMaterialTemplate(material, record.materialTemplate, userId),
    hollow,
    hollowDetails: hollow && hollowDetails ? hollowDetails : null,
    hollowAttachments: hollow ? normalizeAttachments(record.hollowAttachments) : [],
    note: cleanText(record.note, 2000),
    noteAttachments: normalizeAttachments(record.noteAttachments),
    deliveryHours,
  };
}

// Count requests while the dispatch order is locked for both messages and delivery writes.
export const buyerMessages = sql<number>`((SELECT COUNT(*) FROM dispatch_revision_messages m
  WHERE m.order_id = dispatch_orders.id AND m.before_delivery = FALSE AND m.sender_role = 'buyer') +
  (SELECT COUNT(*) FROM support_tickets t WHERE t.page_url = '/dispatch'
    AND t.related_order_number = dispatch_orders.order_number AND t.user_id = dispatch_orders.user_id))`;

const outstandingTickets = sql<number>`EXISTS (SELECT 1 FROM dispatch_revision_messages m WHERE m.order_id=dispatch_orders.id AND m.ticket_state IN ('open','working'))`;
const numberedTickets = sql<number>`EXISTS (SELECT 1 FROM dispatch_revision_messages m WHERE m.order_id=dispatch_orders.id AND m.ticket_no IS NOT NULL)`;

const hasChat = sql`(EXISTS (SELECT 1 FROM dispatch_revision_messages m WHERE m.order_id = ${dispatchOrders.id} AND m.before_delivery = FALSE)
        OR EXISTS (SELECT 1 FROM support_tickets t WHERE t.page_url = '/dispatch'
          AND t.related_order_number = ${dispatchOrders.orderNumber} AND t.user_id = ${dispatchOrders.userId}))`;
const revised = sql`EXISTS (SELECT 1 FROM dispatch_delivery_versions v
        WHERE v.order_id = ${dispatchOrders.id} AND v.version > 0 AND v.buyer_messages = ${buyerMessages}
        AND v.version = (SELECT MAX(last_v.version) FROM dispatch_delivery_versions last_v WHERE last_v.order_id = v.order_id))`;
const needsRevision = sql`IF(${numberedTickets},${outstandingTickets},(${hasChat} AND NOT ${revised}))`;

export const inAfterSale = sql<number>`((${dispatchOrders.status} = 'delivered' AND ${needsRevision})
  OR (${dispatchOrders.status} = 'completed' AND ${outstandingTickets}))`;

// One job is reused across deliveries. Only its latest brief on the current delivery can have an active ticket.
export async function activeRevisionJobs(db: Pick<Awaited<ReturnType<typeof getDb>>, 'select'>, ids: string[], lock = false) {
  if (!ids.length) return [];
  const j = automationJobs, w = afterSaleWork, m = dispatchRevisionMessages;
  const query = db.select({
    id:j.id, orderId:j.orderId, version:j.version, status:j.status, mode:j.mode, productionArtistId:j.productionArtistId,
    round:j.round, updatedAt:j.updatedAt, error:lock ? j.error : sql<null>`NULL`, issue:lock ? j.issue : sql<null>`NULL`,
    ticketNo:m.ticketNo, workVersion:w.jobVersion, workerStage:j.workerStage, workerProgressAt:j.workerProgressAt,
    staffDraft:sql`${j.status} = 'review' AND EXISTS (SELECT 1 FROM dispatch_automation_drafts d
      WHERE d.job_id = ${j.id} AND d.review_version = ${j.version} AND d.source = 'replacement')`.mapWith(Boolean),
    manualStarted:sql`${j.workerProgressAt} IS NOT NULL`.mapWith(Boolean),
    liveLease:sql`${j.lease} IS NOT NULL AND ${j.leaseExpiresAt} > UTC_TIMESTAMP(3)
      AND ${j.updatedAt} > UTC_TIMESTAMP(3) - INTERVAL 90 SECOND`.mapWith(Boolean),
    reviewCount:sql`IF(${m.ticketNo} IS NULL, 0, (SELECT COUNT(*) FROM dispatch_automation_drafts d
      WHERE d.job_id=${j.id} AND d.review_version BETWEEN ${w.jobVersion} AND ${j.version}
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(d.checks_json, '$.supersededBeforeReview')), 'false') <> 'true'))`.mapWith(Number),
  }).from(j).leftJoin(w, and(eq(w.orderId,j.orderId), eq(w.jobId,j.id),
    eq(w.deliveryVersion,sql`COALESCE((SELECT MAX(v.version) FROM dispatch_delivery_versions v WHERE v.order_id=${j.orderId}),0)`),
    eq(w.jobVersion,sql`(SELECT MAX(b.job_version) FROM dispatch_after_sale_work b
      WHERE b.order_id=${j.orderId} AND b.delivery_version=${w.deliveryVersion})`),
    sql`${w.jobVersion} <= ${j.version}`))
    .leftJoin(m,and(eq(m.orderId,j.orderId),eq(m.ticketNo,w.ticketNo),eq(m.ticketState,'working'),eq(m.beforeDelivery,false)))
    .where(and(inArray(j.orderId,ids),inArray(j.status,['queued','processing','review','failed'])));
  return lock ? await query.for('update') : await query;
}

type OrderScope = {
  keyword?: string; userId?: string; designerUserId?: string; designerName?: string; status?: DispatchStatus | "all";
  includePendingAssignment?: boolean;
  filters?: DispatchFilters; desk?: Pick<DispatchActor, 'id' | 'isAdmin'>;
};

// Use the order-wide timestamps for ordinary chat, then check for parallel tickets.
const pendingReply = sql`GREATEST(
  COALESCE((SELECT MAX(m.created_at) FROM dispatch_revision_messages m WHERE m.order_id=dispatch_orders.id
    AND m.sender_role='buyer' AND COALESCE(m.ticket_state,'open')='open'
    AND ${sql.raw(currentQuestionSql('dispatch_orders'))}
    AND (m.client_id IS NULL OR m.client_id NOT LIKE 'requirements:%')
    AND m.before_delivery=(dispatch_orders.status='in_progress')), '1970-01-01'),
  COALESCE((SELECT MAX(t.created_at) FROM support_tickets t WHERE t.page_url='/dispatch'
    AND t.user_id=dispatch_orders.user_id AND t.related_order_number=dispatch_orders.order_number
    AND (dispatch_orders.confirmed_at IS NULL OR t.created_at>dispatch_orders.confirmed_at)
    AND t.status IN ('pending','processing')), '1970-01-01')
) > GREATEST(
  COALESCE((SELECT MAX(m.created_at) FROM dispatch_revision_messages m WHERE m.order_id=dispatch_orders.id
    AND (m.sender_role<>'buyer' OR m.ticket_state IN ('working','resolved'))), '1970-01-01'),
  COALESCE((SELECT MAX(COALESCE(t.handled_at,t.updated_at,t.created_at)) FROM support_tickets t WHERE t.page_url='/dispatch'
    AND t.user_id=dispatch_orders.user_id AND t.related_order_number=dispatch_orders.order_number
    AND COALESCE(t.admin_note,'')<>''), '1970-01-01'),
  COALESCE((SELECT MAX(w.created_at) FROM dispatch_after_sale_work w WHERE w.order_id=dispatch_orders.id), '1970-01-01'),
  ${sql.raw(latestDeliveryAtSql('dispatch_orders'))}
) OR (dispatch_orders.status IN ('delivered','completed') AND ${sql.raw(pendingTicketReplyAt('dispatch_orders'))} IS NOT NULL)`;

function taskPredicates(staff: NonNullable<OrderScope['desk']>, { reviewJobJoined = false } = {}) {
  const visible = sql`(${staff.isAdmin})`;
  const active = sql`dispatch_orders.status IN ('in_progress','delivered','completed') AND ${visible}`;
  const ready = sql`dispatch_automation_jobs.status='review' AND
    (dispatch_automation_jobs.reply_until IS NULL OR dispatch_automation_jobs.reply_until<=UTC_TIMESTAMP(3))`;
  const review = reviewJobJoined ? ready : sql`EXISTS (SELECT 1 FROM dispatch_automation_jobs
    WHERE dispatch_automation_jobs.order_id=dispatch_orders.id AND ${ready})`;
  const artwork = sql`${active} AND NOT ${dispatchHeld} AND ${review}`;
  return {
    producing: sql`dispatch_orders.status='in_progress' AND ${visible} AND NOT (${artwork})`,
    artwork,
    intervention: sql`${active} AND (${dispatchHeld} OR EXISTS (SELECT 1 FROM dispatch_automation_jobs j WHERE j.order_id=dispatch_orders.id
      AND (j.status='failed' OR (j.status='processing' AND j.lease_round>=3 AND j.lease_expires_at<=UTC_TIMESTAMP(3)))))`,
    reply: sql`${active} AND NOT ${dispatchHeld} AND dispatch_orders.user_id<>${staff.id} AND (${pendingReply})`,
    // Archive a resolved ticket even when a later ticket is still open.
    resolved: sql`dispatch_orders.status IN ('delivered','completed') AND ${visible} AND
      EXISTS (SELECT 1 FROM dispatch_revision_messages m
        WHERE m.order_id=dispatch_orders.id AND m.ticket_no IS NOT NULL AND m.before_delivery=FALSE AND m.ticket_state='resolved')`,
  };
}

function scopeFilters(options: OrderScope) {
  const filters = [];
  if (options.userId) filters.push(eq(dispatchOrders.userId, options.userId));
  if (options.designerUserId) {
    // Keep the hall's visibility predicate independent of the requested status and pagination.
    const assigned = eq(dispatchOrders.designerUserId, options.designerUserId);
    const legacy = options.designerName ? and(
      or(isNull(dispatchOrders.designerUserId), eq(dispatchOrders.designerUserId, "")),
      sql`${dispatchOrders.designerName} = CAST(${options.designerName} AS BINARY)`,
    ) : undefined;
    const pending = options.includePendingAssignment ? eq(dispatchOrders.status, "pending_assignment") : undefined;
    filters.push(or(assigned, legacy, pending)!);
  }
  if (options.status && options.status !== "all") filters.push(eq(dispatchOrders.status, options.status));
  const query = options.filters?.q;
  if (query) {
    // Buyer searches must never be an oracle for a third party's account name.
    const content = sql`(LOCATE(${query}, ${dispatchOrders.orderNumber}) OR LOCATE(${query}, ${dispatchOrders.title}))`;
    filters.push(!options.desk ? content : sql`(${content} OR LOCATE(${query}, ${dispatchOrders.designerName})
      OR EXISTS (SELECT 1 FROM users u WHERE u.id=dispatch_orders.user_id AND LOCATE(${query},u.username))
      OR EXISTS (SELECT 1 FROM users u WHERE u.id=dispatch_orders.designer_user_id AND LOCATE(${query},u.username))
      OR EXISTS (SELECT 1 FROM dispatch_automation_jobs j JOIN users artist ON artist.id=j.production_artist_id
        WHERE j.order_id=dispatch_orders.id AND LOCATE(${query},artist.username)))`);
  }
  const range = options.filters && dispatchBounds(options.filters);
  if (range) {
    // Created timestamps use the DB session zone; delivery writes use UTC wall time.
    const utc = (value: number) => new Date(value).toISOString().slice(0,19).replace('T',' ');
    filters.push(options.filters?.by === 'delivery'
      ? sql`${dispatchOrders.deliveredAt} >= ${utc(range.start)} AND ${dispatchOrders.deliveredAt} < ${utc(range.end)}`
      : sql`${dispatchOrders.createdAt} >= FROM_UNIXTIME(${range.start / 1000}) AND ${dispatchOrders.createdAt} < FROM_UNIXTIME(${range.end / 1000})`);
  }
  if (options.keyword) {
    const pattern = `%${options.keyword}%`;
    filters.push(sql`(${dispatchOrders.orderNumber} LIKE ${pattern} OR ${dispatchOrders.title} LIKE ${pattern}
      OR ${dispatchOrders.designerName} LIKE ${pattern} OR ${dispatchOrders.userId} = ${options.keyword}
      OR EXISTS (SELECT 1 FROM users buyer WHERE buyer.id=${dispatchOrders.userId} AND buyer.username LIKE ${pattern})
      OR EXISTS (SELECT 1 FROM dispatch_automation_jobs j JOIN users artist ON artist.id=j.production_artist_id
        WHERE j.order_id=${dispatchOrders.id} AND artist.username LIKE ${pattern}))`);
  }
  return filters;
}

// MySQL renders this CURRENT_TIMESTAMP in its session zone. Read the instant
// directly, like the artwork review queue, without shifting UTC delivery fields.
const orderFields = {
  ...getTableColumns(dispatchOrders),
  createdAt: sql`UNIX_TIMESTAMP(${dispatchOrders.createdAt})`.mapWith(epoch => new Date(Number(epoch) * 1000).toISOString()),
};

type ListedOrder = DispatchOrder & {resolvedTicketCount?: number; resolvedTicketNo?: number | null};

async function insertPaidOrder(connection: PoolConnection, userId: string, id: string, orderNumber: string, input: NormalizedDispatchOrderInput, expectedCents: number) {
  const price = dispatchPricing(input.deliveryHours, input.allowMarketListing);
  await payDiamonds(connection, userId, orderNumber, 'dispatch', price.list, expectedCents, price.vip);
  const pilot = readDevelopmentPilot();
  const workerScope = pilot?.buyerId === userId ? 'development_pilot' : 'normal';
  await connection.execute(
    `INSERT INTO dispatch_orders (id,order_number,user_id,worker_scope,title,source_image_url,source_image_urls,material,custom_material,material_template,hollow,
    hollow_details,hollow_attachments,note,note_attachments,delivery_hours,allow_market_listing,status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending_assignment')`,
    [id,orderNumber,userId,workerScope,input.title,input.sourceImageUrl,JSON.stringify(input.sourceImageUrls),input.material,input.customMaterial,JSON.stringify(input.materialTemplate ?? null),input.hollow,
     input.hollowDetails,JSON.stringify(input.hollowAttachments),input.note,JSON.stringify(input.noteAttachments),input.deliveryHours,input.allowMarketListing]);
}

export type BatchOrder = { input: NormalizedDispatchOrderInput; expectedCents: number; requestId: string; repeat?: boolean };

export class DispatchOrderManager {
  async createBatch(userId: string, prefix: string, orders: BatchOrder[]) {
    const connection = await (await getMysqlPool()).getConnection();
    try {
      await connection.beginTransaction();
      await walletBalance(userId, connection);
      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT user_id,order_number FROM dispatch_orders WHERE order_number LIKE ? ORDER BY order_number', ['DP'+prefix+'%']);
      if (existing.length) {
        if (existing.length !== orders.length || existing.some((row,i) => row.user_id !== userId || row.order_number !== 'DP'+orders[i].requestId))
          throw new Error('请核对已发布的订单，本批次内容已变化');
      } else {
        // Recheck after the wallet lock so two open tabs cannot silently order the same image.
        const fresh = orders.filter(row => !row.repeat);
        if (fresh.length) {
          const [prior] = await connection.query<RowDataPacket[]>(
            `SELECT id FROM dispatch_orders WHERE user_id=? AND status<>'cancelled' AND SUBSTRING_INDEX(source_image_url,'?',1) IN (?) LIMIT 1`,
            [userId, fresh.map(row => row.input.sourceImageUrl.split('?')[0])]);
          if (prior.length) throw new Error('请重新核对素材，已有同图订单');
        }
        for (const row of orders) await insertPaidOrder(connection, userId, randomUUID(), 'DP'+row.requestId, row.input, row.expectedCents);
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally { connection.release(); }
  }

  async create(userId: string, input: NormalizedDispatchOrderInput, expectedCents: number, requestId: string) {
    const connection = await (await getMysqlPool()).getConnection();
    const orderNumber = "DP" + requestId;
    let id = randomUUID() as string;
    try {
      await connection.beginTransaction();
      await walletBalance(userId, connection);
      const [existing] = await connection.execute<RowDataPacket[]>(
        'SELECT id, user_id, allow_market_listing, material_template FROM dispatch_orders WHERE order_number = ? FOR UPDATE', [orderNumber]);
      if (existing.length) {
        if (existing[0].user_id !== userId) throw new Error('请重新提交');
        const template = existing[0].material_template;
        if (isImageOnly(typeof template === 'string' ? JSON.parse(template) : template) !== isImageOnly(input.materialTemplate))
          throw new Error('请查看已提交的订单，交付格式已按首次提交保存');
        if (existing[0].allow_market_listing !== null && Boolean(existing[0].allow_market_listing) !== input.allowMarketListing)
          throw new Error('请查看已提交的订单，上架选项已按首次提交保存');
        id = existing[0].id;
      } else {
        await insertPaidOrder(connection, userId, id, orderNumber, input, expectedCents);
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally { connection.release(); }
    return this.getById(id);
  }

  async cancel(id: string, actorId: string, change?: CancellationChange) {
    const connection = await (await getMysqlPool()).getConnection();
    try {
      await connection.beginTransaction();
      // Publishing takes the buyer wallet lock before the order lock as well.
      const [owners] = await connection.execute<RowDataPacket[]>('SELECT user_id FROM dispatch_orders WHERE id=?',[id]);
      const userId = owners[0]?.user_id;
      if (!userId || ((!change || change.action === 'request') && actorId !== userId)) throw new DispatchCancellationError('订单不存在',404);
      await walletBalance(userId, connection);
      const [orders] = await connection.execute<(RowDataPacket & {status:string; userId:string; orderNumber:string; designerName:string|null; designerUserId:string|null})[]>(
        `SELECT status,user_id AS userId,order_number AS orderNumber,designer_name AS designerName,designer_user_id AS designerUserId,
          reviewer_id AS reviewerId,delivered_at AS deliveredAt,confirmed_at AS confirmedAt,cancellation_history AS history FROM dispatch_orders WHERE id=? AND user_id=? FOR UPDATE`, [id,userId]);
      const order = orders[0];
      if (!order) throw new DispatchCancellationError('订单不存在',404);
      if (change) {
        const [actors] = await connection.execute<(RowDataPacket & DispatchActor)[]>('SELECT id,is_admin AS isAdmin FROM users WHERE id=? AND is_active=1 FOR SHARE',[actorId]);
        if (!actors[0]) throw new DispatchCancellationError('账号已停用',403);
        const history:CancellationEntry[] = typeof order.history === 'string' ? JSON.parse(order.history) : order.history ?? [];
        checkCancellationChange(order,history,actors[0],change);
        history.push({action:change.action,reason:change.reason,actorId,at:new Date().toISOString()});
        await connection.execute('UPDATE dispatch_orders SET cancellation_history=?,updated_at=UTC_TIMESTAMP() WHERE id=?',[JSON.stringify(history),id]);
        if (change.action === 'request') {
          // Revoke only a running lease. A rejection can reuse the current flat,
          // and must never retry an unrelated failure or erase a pending review.
          await connection.execute(`UPDATE dispatch_automation_jobs SET status='queued',version=version+1,
            lease=NULL,lease_expires_at=NULL,lease_round=0,worker_stage=NULL,worker_progress_at=NULL,updated_at=UTC_TIMESTAMP(3)
            WHERE order_id=? AND production_mode='automation' AND status='processing'`,[id]);
        }
        if (change.action === 'request' || change.action === 'reject') { await connection.commit(); return 0; }
        await connection.execute(`UPDATE dispatch_automation_jobs SET status='closed',version=version+1,production_artist_id=NULL,
          question_id=NULL,reply_until=NULL,lease=NULL,lease_expires_at=NULL,worker_stage=NULL,worker_progress_at=NULL,
          updated_at=UTC_TIMESTAMP(3) WHERE order_id=?`,[id]);
      } else if (!canCancelPendingOrder(order)) { await connection.commit(); return 0; }
      const [charges] = await connection.execute<RowDataPacket[]>(
        "SELECT ordinary_delta,vip_delta,list_cents FROM diamond_entries WHERE user_id=? AND kind='dispatch' AND reference_id IN (?,?)",
        [userId,order.orderNumber,order.orderNumber.slice(2)]);
      const charge = charges[0];
      if (charges.length > 1 || Number(charge?.ordinary_delta) > 0 || Number(charge?.vip_delta) > 0) throw new Error("派单扣款记录异常");
      const ordinary = -Number(charge?.ordinary_delta ?? 0);
      const vip = -Number(charge?.vip_delta ?? 0);
      if (ordinary || vip) await postDiamonds(connection, userId, order.orderNumber, "dispatch-refund", ordinary, vip, Number(charge.list_cents));
      await connection.execute("UPDATE dispatch_orders SET status='cancelled',intervention_message_id=NULL,updated_at=UTC_TIMESTAMP() WHERE id=?", [id]);
      await connection.commit();
      return ordinary + vip;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally { connection.release(); }
  }

  async getById(id: string): Promise<DispatchOrder | null> {
    const db = await getDb();
    const [order] = await db.select(orderFields).from(dispatchOrders).where(eq(dispatchOrders.id, id)).limit(1);
    return order ?? null;
  }

  async statusCounts(scope: OrderScope) {
    const db = await getDb();
    const tasks = scope.desk && taskPredicates(scope.desk);
    const category = sql<DispatchStatus | "aftersale">`CASE WHEN ${inAfterSale}
      THEN 'aftersale' ELSE ${dispatchOrders.status} END`.as("category");
    return db.select({ category, total: sql<number>`COUNT(*)`.mapWith(Number), ...(tasks && {
      artwork: sql<number>`SUM(IF(${tasks.artwork},1,0))`.mapWith(Number),
      intervention: sql<number>`SUM(IF(${tasks.intervention},1,0))`.mapWith(Number),
      reply: sql<number>`SUM(IF(${tasks.reply},1,0))`.mapWith(Number),
      resolved: sql<number>`SUM(IF(${tasks.resolved},1,0))`.mapWith(Number),
    }) }).from(dispatchOrders)
      .where(and(...scopeFilters(scope))).groupBy(sql`category`);
  }

  async list(options: OrderScope & { limit?: number; recentUpdates?: boolean; group?: DispatchOrderGroup; task?: DispatchTask; offset?: number } = {}): Promise<ListedOrder[]> {
    const db = await getDb();
    const filters = scopeFilters(options);
    if (options.task) {
      if (!options.desk) throw new Error('需要审稿权限');
      filters.push(taskPredicates(options.desk, { reviewJobJoined: options.task === 'artwork' })[options.task]);
    }
    if (options.group === "cancelled") filters.push(eq(dispatchOrders.status, "cancelled"));
    if (options.group === "completed") filters.push(eq(dispatchOrders.status, "completed"), sql`NOT ${outstandingTickets}`);
    if (options.group === "processing") filters.push(or(eq(dispatchOrders.status, "in_progress"), eq(dispatchOrders.status, "pending_assignment"))!);
    if (options.group === "review") filters.push(eq(dispatchOrders.status,"delivered"), sql`NOT ${needsRevision}`);
    if (options.group === "aftersale") filters.push(inAfterSale);
    if (options.recentUpdates) filters.push(sql`${dispatchOrders.status} <> 'pending_assignment'`);
    const limit = Math.max(1, Math.min(200, options.limit || 80)), offset = options.offset || 0;
    if (options.task === 'resolved') {
      // Pick one ticket per visible order before paginating. Ticket numbers record creation, not resolution.
      const resolvedAt = sql`COALESCE(v.delivered_at, MAX(reply.created_at), ticket.created_at)`;
      const recent = db.$with('resolved_tickets').as(db.select({
        orderId: sql<string>`ticket.order_id`.as('order_id'),
        ticketNo: sql<number>`ticket.ticket_no`.mapWith(Number).as('ticket_no'),
        total: sql<number>`COUNT(*) OVER (PARTITION BY ticket.order_id)`.mapWith(Number).as('total'),
        rank: sql<number>`ROW_NUMBER() OVER (PARTITION BY ticket.order_id ORDER BY ${resolvedAt} DESC, ticket.ticket_no DESC)`.as('ticket_rank'),
        at: resolvedAt.as('resolved_at'),
      }).from(dispatchOrders)
        .innerJoin(sql`dispatch_revision_messages ticket`,sql`ticket.order_id=dispatch_orders.id AND ticket.ticket_no IS NOT NULL
          AND ticket.before_delivery=FALSE AND ticket.ticket_state='resolved'`)
        .leftJoin(sql`dispatch_delivery_versions v`,sql`v.order_id=ticket.order_id AND v.version=ticket.ticket_delivery AND v.version>0`)
        .leftJoin(sql`dispatch_revision_messages reply`,sql`reply.order_id=ticket.order_id AND reply.resolves_ticket=ticket.ticket_no AND reply.before_delivery=FALSE`)
        .where(and(...filters)).groupBy(sql`ticket.order_id, ticket.ticket_no, ticket.created_at, v.delivered_at`));
      return db.with(recent).select({...orderFields, resolvedTicketCount:recent.total, resolvedTicketNo:recent.ticketNo})
        .from(dispatchOrders).innerJoin(recent,and(eq(recent.orderId,dispatchOrders.id),eq(recent.rank,1)))
        .orderBy(desc(recent.at),desc(dispatchOrders.createdAt),desc(dispatchOrders.id)).limit(limit).offset(offset);
    }
    if (options.task === 'artwork') {
      // Preserve the arrival slots of revisions. Only first deliveries have a deadline;
      // match their deadline rank to the corresponding arrival slot before pagination.
      const timed = sql`${dispatchOrders.status} = 'in_progress'`;
      const arrival = sql`${automationJobs.updatedAt}, ${dispatchOrders.id} DESC`;
      const deadline = sql`UNIX_TIMESTAMP(${dispatchOrders.createdAt}) + ${dispatchOrders.deliveryHours} * 3600`;
      const queue = db.$with('review_queue').as(db.select({
        id: dispatchOrders.id, updatedAt: automationJobs.updatedAt, timed: timed.as('timed'),
        slot: sql`ROW_NUMBER() OVER (PARTITION BY ${timed} ORDER BY ${arrival})`.as('arrival_rank'),
        priority: sql`ROW_NUMBER() OVER (PARTITION BY ${timed} ORDER BY IF(${timed}, ${deadline}, NULL), ${arrival})`.as('priority_rank'),
      }).from(dispatchOrders).innerJoin(automationJobs,eq(automationJobs.orderId,dispatchOrders.id)).where(and(...filters)));
      return db.with(queue).select(orderFields).from(dispatchOrders).innerJoin(queue,eq(queue.id,dispatchOrders.id))
        .innerJoin(sql`review_queue AS slot`, sql`slot.timed = review_queue.timed AND slot.arrival_rank = review_queue.priority_rank`)
        .orderBy(sql`slot.updated_at, slot.id DESC`).limit(limit).offset(offset);
    }
    const query = db.select(orderFields).from(dispatchOrders);
    const sort = options.recentUpdates ? desc(sql`COALESCE(${dispatchOrders.updatedAt},${dispatchOrders.createdAt})`) : desc(dispatchOrders.createdAt);
    return (filters.length ? query.where(and(...filters)) : query)
      .orderBy(sort, desc(dispatchOrders.id)).limit(limit).offset(offset);
  }

  async deliverySources(id: string) {
    const db = await getDb();
    return db.select({ version: dispatchDeliveryVersions.version, sourceFileKey: dispatchDeliveryVersions.sourceFileKey })
      .from(dispatchDeliveryVersions).where(eq(dispatchDeliveryVersions.orderId, id));
  }

  async deliveryImages(id: string) {
    const db = await getDb();
    return db.select({ version: dispatchDeliveryVersions.version, comparisonImageUrl: dispatchDeliveryVersions.comparisonImageUrl })
      .from(dispatchDeliveryVersions).where(eq(dispatchDeliveryVersions.orderId, id));
  }

  async deliverySummaries(orders: DispatchOrder[], actor?: DispatchActor) {
    const result = new Map<string, ReturnType<typeof deliverySummary> & {hasOpenTickets?:boolean; hasOrderConversation:boolean}>();
    if (!orders.length) return result;
    const ids = orders.map(order => order.id);
    const readable = new Set(orders.filter(order => actor && dispatchDeliveryAccess(order,actor)).map(order => order.id));
    const db = await getDb();
    const [versions, counts] = await Promise.all([
      deliveryArchive(db,orders,actor),
      db.select({ id: dispatchOrders.id, count: buyerMessages, open:outstandingTickets, numbered:numberedTickets,
        conversation:sql<number>`EXISTS (SELECT 1 FROM dispatch_revision_messages m WHERE m.order_id = dispatch_orders.id AND m.before_delivery = TRUE)` }).from(dispatchOrders).where(inArray(dispatchOrders.id, ids)),
    ]);
    const countsById = new Map(counts.map(row => [row.id, row]));
    const byOrder = new Map<string, DeliveryVersion[]>();
    for (const row of versions) {
      const history = byOrder.get(row.orderId) ?? [];
      history.push(readable.has(row.orderId) ? row : {...row,ticketNo:null});
      byOrder.set(row.orderId, history);
    }
    for (const order of orders) {
      const count = countsById.get(order.id);
      const summary = deliverySummary(order, byOrder.get(order.id) ?? [], Number(count?.count ?? 0));
      if (Number(count?.numbered) && order.status === "delivered") summary.revisionAwaitingReview = summary.revisionCount > 0 && !Number(count?.open);
      result.set(order.id, { ...summary, hasOrderConversation:Boolean(Number(count?.conversation)), hasOpenTickets:order.status === "completed" || Number(count?.numbered) ? Boolean(Number(count?.open)) : undefined });
    }
    return result;
  }

  async deliver(id: string, designerId: string, designerName: string, submission: DeliverySubmission) {
    const db = await getDb();
    return db.transaction(async tx => {
      const [order] = await tx.select().from(dispatchOrders).where(eq(dispatchOrders.id, id)).for("update");
      if (!order) return null;
      if (order.serviceState?.pending?.hold || order.interventionMessageId || cancellationPending(order.cancellationHistory)) throw new DeliveryConflict('订单已暂停，请先联系接待人');
      const [automation] = await tx.select({ id: automationJobs.id }).from(automationJobs)
        .where(eq(automationJobs.orderId, id)).limit(1);
      if (automation) throw new DeliveryConflict("修稿文件须先提交审核，再由审核人交付");
      const history = await tx.select().from(dispatchDeliveryVersions).where(eq(dispatchDeliveryVersions.orderId, id)).orderBy(asc(dispatchDeliveryVersions.version));
      const [count] = await tx.select({ total: buyerMessages }).from(dispatchOrders).where(eq(dispatchOrders.id, id));
      const added = nextDeliveryVersions(order, history, { id: designerId, username: designerName }, submission, Number(count.total));
      if (!added.length) return order;
      if ((submission.requirementsRevision ?? '0') !== order.requirementsRevision)
        throw new DeliveryConflict('买家已更新要求，请刷新订单并重新核对文件');
      if (order.status !== "in_progress") throw new DeliveryConflict("售后修稿须由接待人提交内部工单，审核通过后交付");
      await tx.insert(dispatchDeliveryVersions).values(added.map(version => ({
        ...version, orderId: id, deliveredAt: version.deliveredAt?.replace("T", " ").replace("Z", "") ?? null,
      })));
      const latest = added[added.length - 1];
      await tx.update(dispatchOrders).set({
        comparisonImageUrl: latest.comparisonImageUrl, sourceFileKey: latest.sourceFileKey,
        deliveredAt: sql`UTC_TIMESTAMP()`, updatedAt: sql`UTC_TIMESTAMP()` as unknown as string, status: "delivered",
      }).where(eq(dispatchOrders.id, id));
      const [updated] = await tx.select().from(dispatchOrders).where(eq(dispatchOrders.id, id));
      return updated;
    });
  }

  async confirm(id: string, userId: string, deliveryVersion: number) {
    const db = await getDb();
    return db.transaction(async tx => {
      const [order] = await tx.select().from(dispatchOrders).where(and(
        eq(dispatchOrders.id, id), eq(dispatchOrders.userId, userId), eq(dispatchOrders.status, "delivered"),
      )).for("update");
      if (!order || order.interventionMessageId) return null;
      const [latest] = await tx.select({ version: dispatchDeliveryVersions.version, designerId: dispatchDeliveryVersions.designerId }).from(dispatchDeliveryVersions)
        .where(eq(dispatchDeliveryVersions.orderId, id)).orderBy(desc(dispatchDeliveryVersions.version)).limit(1);
      if ((latest?.version ?? 0) !== deliveryVersion) return null;
      const [pending] = await tx.select({ open:outstandingTickets }).from(dispatchOrders).where(eq(dispatchOrders.id,id));
      if (Number(pending.open)) return null;
      const [job] = await tx.select({ status: automationJobs.status }).from(automationJobs).where(eq(automationJobs.orderId, id));
      if (job && !["approved","closed"].includes(job.status)) return null;
      await queueReceivedDelivery(tx, order, deliveryVersion, latest?.designerId);
      await tx.update(dispatchOrders).set({ status: "completed", confirmedAt: sql`UTC_TIMESTAMP()`,
        updatedAt: sql`UTC_TIMESTAMP()` as unknown as string }).where(eq(dispatchOrders.id, id));
      const [updated] = await tx.select().from(dispatchOrders).where(eq(dispatchOrders.id, id));
      return updated;
    });
  }

  async claim(id: string, actorId: string, designerName: string) {
    return (await getDb()).transaction(async tx => {
      const [order] = await tx.select().from(dispatchOrders).where(eq(dispatchOrders.id, id)).for("update");
      if (!order) throw new Error("派单不存在");
      const error = getDispatchClaimError(order, actorId);
      if (error) throw new Error(error);
      const assignment = { status: "in_progress" as const, designerUserId: actorId, designerName: designerName.trim().slice(0, 80) };
      await tx.update(dispatchOrders).set({ ...assignment, updatedAt: sql`UTC_TIMESTAMP()` }).where(eq(dispatchOrders.id, id));
      await tx.update(automationJobs).set({ status: "queued", mode: "manual", productionArtistId: null, leaseRound: 0,
        version: sql`${automationJobs.version} + 1`, error: null, issue: null, updatedAt: sql`UTC_TIMESTAMP(3)` })
        .where(and(eq(automationJobs.orderId, id), eq(automationJobs.status, "closed")));
      return { ...order, ...assignment };
    });
  }
}

export const dispatchOrderManager = new DispatchOrderManager();
