import { and, asc, inArray, desc, eq, getTableColumns, isNull, or, sql } from "drizzle-orm";
import type { DispatchOrderGroup } from "@/lib/dispatchOrderGroup";
import { MAX_DISPATCH_SOURCE_IMAGES, MAX_DISPATCH_ATTACHMENT_BYTES } from "@/lib/dispatchPublishImages";
import { randomUUID } from "crypto";
import { queueReceivedDelivery } from "./dispatchMarketSubmission";
import { dispatchPricing } from "@/lib/diamondWallet";
import { canCancelPendingOrder, checkCancellationChange, DispatchCancellationError, type CancellationChange, type CancellationEntry } from "@/lib/dispatchCancellation";
import type { DispatchActor } from "@/lib/dispatchActor";
import { postDiamonds, payDiamonds, walletBalance } from "./diamondWallet";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { getDb, getMysqlPool } from "./client";
import { dispatchDeliveryVersions, dispatchOrders } from "./shared/schema";
import type { DispatchOrder } from "./shared/schema";
import { automationJobs } from "./shared/dispatchAutomationSchema";
import { DeliveryConflict, deliverySummary, nextDeliveryVersions, type DeliverySubmission, type DeliveryVersion } from "@/lib/dispatchDeliveryHistory";
import { getDispatchClaimError } from "@/lib/dispatchClaim";

import { dispatchMaterials, normalizeMaterialTemplate, type MaterialTemplate } from "@/lib/dispatchTemplates";
export const DISPATCH_MATERIALS = dispatchMaterials;
export const DISPATCH_DELIVERY_HOURS = [24, 9, 3] as const;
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

type OrderScope = { keyword?: string; userId?: string; designerUserId?: string; designerName?: string; status?: DispatchStatus | "all" };

function scopeFilters(options: OrderScope) {
  const filters = [];
  if (options.userId) filters.push(eq(dispatchOrders.userId, options.userId));
  if (options.designerUserId) {
    filters.push(options.designerName
      ? or(eq(dispatchOrders.designerUserId, options.designerUserId), and(isNull(dispatchOrders.designerUserId), eq(dispatchOrders.designerName, options.designerName)))!
      : eq(dispatchOrders.designerUserId, options.designerUserId));
  }
  if (options.status && options.status !== "all") filters.push(eq(dispatchOrders.status, options.status));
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

async function insertPaidOrder(connection: PoolConnection, userId: string, id: string, orderNumber: string, input: NormalizedDispatchOrderInput, expectedCents: number) {
  const price = dispatchPricing(input.deliveryHours, input.allowMarketListing);
  await payDiamonds(connection, userId, orderNumber, 'dispatch', price.list, expectedCents, price.vip);
  await connection.execute(
    `INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,source_image_urls,material,custom_material,material_template,hollow,
    hollow_details,hollow_attachments,note,note_attachments,delivery_hours,allow_market_listing,status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending_assignment')`,
    [id,orderNumber,userId,input.title,input.sourceImageUrl,JSON.stringify(input.sourceImageUrls),input.material,input.customMaterial,JSON.stringify(input.materialTemplate ?? null),input.hollow,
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
        'SELECT id, user_id, allow_market_listing FROM dispatch_orders WHERE order_number = ? FOR UPDATE', [orderNumber]);
      if (existing.length) {
        if (existing[0].user_id !== userId) throw new Error('请重新提交');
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
        const [actors] = await connection.execute<(RowDataPacket & DispatchActor)[]>('SELECT id,is_admin AS isAdmin,is_reviewer AS isReviewer FROM users WHERE id=? AND is_active=1 FOR SHARE',[actorId]);
        if (!actors[0]) throw new DispatchCancellationError('账号已停用',403);
        const history:CancellationEntry[] = typeof order.history === 'string' ? JSON.parse(order.history) : order.history ?? [];
        checkCancellationChange(order,history,actors[0],change);
        history.push({action:change.action,reason:change.reason,actorId,at:new Date().toISOString()});
        await connection.execute('UPDATE dispatch_orders SET cancellation_history=?,updated_at=UTC_TIMESTAMP() WHERE id=?',[JSON.stringify(history),id]);
        if (change.action === 'request' || change.action === 'reject') { await connection.commit(); return 0; }
        await connection.execute(`UPDATE dispatch_automation_jobs SET status='closed',version=version+1,production_artist_id=NULL,
          lease=NULL,lease_expires_at=NULL,worker_stage=NULL,worker_progress_at=NULL,updated_at=UTC_TIMESTAMP(3) WHERE order_id=?`,[id]);
      } else if (!canCancelPendingOrder(order)) { await connection.commit(); return 0; }
      const [charges] = await connection.execute<RowDataPacket[]>(
        "SELECT ordinary_delta,vip_delta,list_cents FROM diamond_entries WHERE user_id=? AND kind='dispatch' AND reference_id IN (?,?)",
        [userId,order.orderNumber,order.orderNumber.slice(2)]);
      const charge = charges[0];
      if (charges.length > 1 || Number(charge?.ordinary_delta) > 0 || Number(charge?.vip_delta) > 0) throw new Error("派单扣款记录异常");
      const ordinary = -Number(charge?.ordinary_delta ?? 0);
      const vip = -Number(charge?.vip_delta ?? 0);
      if (ordinary || vip) await postDiamonds(connection, userId, order.orderNumber, "dispatch-refund", ordinary, vip, Number(charge.list_cents));
      await connection.execute("UPDATE dispatch_orders SET status='cancelled',updated_at=UTC_TIMESTAMP() WHERE id=?", [id]);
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
    const category = sql<DispatchStatus | "aftersale">`CASE WHEN ${inAfterSale}
      THEN 'aftersale' ELSE ${dispatchOrders.status} END`.as("category");
    return db.select({ category, total: sql<number>`COUNT(*)`.mapWith(Number) }).from(dispatchOrders)
      .where(and(...scopeFilters(scope))).groupBy(sql`category`);
  }

  async list(options: OrderScope & { limit?: number; recentUpdates?: boolean; group?: DispatchOrderGroup; offset?: number } = {}) {
    const db = await getDb();
    const filters = scopeFilters(options);
    if (options.group === "cancelled") filters.push(eq(dispatchOrders.status, "cancelled"));
    if (options.group === "completed") filters.push(eq(dispatchOrders.status, "completed"), sql`NOT ${outstandingTickets}`);
    if (options.group === "processing") filters.push(or(eq(dispatchOrders.status, "in_progress"), eq(dispatchOrders.status, "pending_assignment"))!);
    if (options.group === "review") filters.push(eq(dispatchOrders.status,"delivered"), sql`NOT ${needsRevision}`);
    if (options.group === "aftersale") filters.push(inAfterSale);
    if (options.recentUpdates) filters.push(sql`${dispatchOrders.status} <> 'pending_assignment'`);
    const query = db.select(orderFields).from(dispatchOrders);
    return (filters.length ? query.where(and(...filters)) : query)
      .orderBy(options.recentUpdates ? desc(sql`COALESCE(${dispatchOrders.updatedAt},${dispatchOrders.createdAt})`) : desc(dispatchOrders.createdAt), desc(dispatchOrders.id))
      .limit(Math.max(1, Math.min(200, options.limit || 80))).offset(options.offset || 0);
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

  async deliverySummaries(orders: DispatchOrder[]) {
    const result = new Map<string, ReturnType<typeof deliverySummary> & {hasOpenTickets?:boolean; hasOrderConversation:boolean}>();
    if (!orders.length) return result;
    const ids = orders.map(order => order.id);
    const db = await getDb();
    const [versions, counts] = await Promise.all([
      db.select().from(dispatchDeliveryVersions).where(inArray(dispatchDeliveryVersions.orderId, ids)).orderBy(asc(dispatchDeliveryVersions.version)),
      db.select({ id: dispatchOrders.id, count: buyerMessages, open:outstandingTickets, numbered:numberedTickets,
        conversation:sql<number>`EXISTS (SELECT 1 FROM dispatch_revision_messages m WHERE m.order_id = dispatch_orders.id AND m.before_delivery = TRUE)` }).from(dispatchOrders).where(inArray(dispatchOrders.id, ids)),
    ]);
    const countsById = new Map(counts.map(row => [row.id, row]));
    const byOrder = new Map<string, DeliveryVersion[]>();
    for (const row of versions) {
      const history = byOrder.get(row.orderId) ?? [];
      history.push(row);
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
      const [automation] = await tx.select({ id: automationJobs.id }).from(automationJobs)
        .where(eq(automationJobs.orderId, id)).limit(1);
      if (automation) throw new DeliveryConflict("修稿文件须先提交审核，再由审核人交付");
      const history = await tx.select().from(dispatchDeliveryVersions).where(eq(dispatchDeliveryVersions.orderId, id)).orderBy(asc(dispatchDeliveryVersions.version));
      const [count] = await tx.select({ total: buyerMessages }).from(dispatchOrders).where(eq(dispatchOrders.id, id));
      const added = nextDeliveryVersions(order, history, { id: designerId, username: designerName }, submission, Number(count.total));
      if (!added.length) return order;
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
      if (!order) return null;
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
