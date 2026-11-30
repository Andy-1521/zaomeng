import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import { dispatchPrice } from "@/lib/diamondWallet";
import { payDiamonds, walletBalance } from "./diamondWallet";
import type { RowDataPacket } from "mysql2/promise";
import { getDb, getMysqlPool } from "./client";
import { dispatchOrders } from "./shared/schema";
import type { DispatchOrder } from "./shared/schema";
import { getDispatchClaimError } from "@/lib/dispatchClaim";

export const DISPATCH_MATERIALS = [
  "菲林壳",
  "液态硅胶硅胶壳",
  "透明壳",
  "天生眼手机壳",
  "肤感镜面全屏的",
  "金属漆仿原水凝壳",
  "自定义",
] as const;
export const DISPATCH_DELIVERY_HOURS = [24, 9, 3] as const;
export type DispatchStatus = "pending_assignment" | "in_progress" | "delivered" | "completed";

export type DispatchAttachment = { name: string; url: string; size: number };
export type NormalizedDispatchOrderInput = {
  title: string;
  sourceImageUrl: string;
  material: typeof DISPATCH_MATERIALS[number];
  customMaterial: string | null;
  hollow: boolean;
  hollowDetails: string | null;
  hollowAttachments: DispatchAttachment[];
  note: string;
  noteAttachments: DispatchAttachment[];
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
    if (!name || !url || !Number.isFinite(size) || size <= 0 || size > 8 * 1024 * 1024) {
      throw new Error("附件信息无效，请重新上传");
    }
    return { name, url, size };
  });
}

export function normalizeDispatchOrderInput(value: unknown): NormalizedDispatchOrderInput {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const title = cleanText(record.title, 100);
  if (title.length < 2) throw new Error("请填写彩绘图案名称");
  const material = record.material as typeof DISPATCH_MATERIALS[number];
  if (!DISPATCH_MATERIALS.includes(material)) throw new Error("手机壳材质选项无效");
  const customMaterial = material === "自定义" ? cleanText(record.customMaterial, 60) : "";
  if (material === "自定义" && !customMaterial) throw new Error("请填写自定义材质");
  const hollow = record.hollow === true;
  const hollowDetails = cleanText(record.hollowDetails, 800);
  if (hollow && !hollowDetails) throw new Error("请填写需要镂空的位置");
  if (!hollow && (hollowDetails || (Array.isArray(record.hollowAttachments) && record.hollowAttachments.length))) {
    throw new Error("未选择镂空，不能填写镂空位置或附件");
  }
  const deliveryHours = Number(record.deliveryHours) as typeof DISPATCH_DELIVERY_HOURS[number];
  if (!DISPATCH_DELIVERY_HOURS.includes(deliveryHours)) throw new Error("交付时效无效");
  return {
    title,
    sourceImageUrl: cleanUrl(record.sourceImageUrl, true)!,
    material,
    customMaterial: customMaterial || null,
    hollow,
    hollowDetails: hollow ? hollowDetails : null,
    hollowAttachments: hollow ? normalizeAttachments(record.hollowAttachments) : [],
    note: cleanText(record.note, 2000),
    noteAttachments: normalizeAttachments(record.noteAttachments),
    deliveryHours,
  };
}

export class DispatchOrderManager {
  async create(userId: string, input: NormalizedDispatchOrderInput, expectedCents: number, requestId: string) {
    const connection = await (await getMysqlPool()).getConnection();
    const orderNumber = "DP" + requestId;
    let id = randomUUID() as string;
    try {
      await connection.beginTransaction();
      await walletBalance(userId, connection);
      const [existing] = await connection.execute<RowDataPacket[]>(
        'SELECT id, user_id FROM dispatch_orders WHERE order_number = ? FOR UPDATE', [orderNumber]);
      if (existing.length) {
        if (existing[0].user_id !== userId) throw new Error('请重新提交');
        id = existing[0].id;
      } else {
        await payDiamonds(connection, userId, orderNumber, 'dispatch', dispatchPrice(input.deliveryHours), expectedCents);
        await connection.execute(
          `INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,custom_material,hollow,
          hollow_details,hollow_attachments,note,note_attachments,delivery_hours,status)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'pending_assignment')`,
          [id,orderNumber,userId,input.title,input.sourceImageUrl,input.material,input.customMaterial,input.hollow,
           input.hollowDetails,JSON.stringify(input.hollowAttachments),input.note,JSON.stringify(input.noteAttachments),input.deliveryHours]);
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally { connection.release(); }
    return this.getById(id);
  }

  async getById(id: string): Promise<DispatchOrder | null> {
    const db = await getDb();
    const [order] = await db.select().from(dispatchOrders).where(eq(dispatchOrders.id, id)).limit(1);
    return order ?? null;
  }

  async list(options: { userId?: string; designerUserId?: string; designerName?: string; status?: DispatchStatus | "all"; limit?: number; recentUpdates?: boolean } = {}) {
    const db = await getDb();
    const filters = [];
    if (options.userId) filters.push(eq(dispatchOrders.userId, options.userId));
    if (options.designerUserId) {
      filters.push(options.designerName
        ? or(eq(dispatchOrders.designerUserId, options.designerUserId), and(isNull(dispatchOrders.designerUserId), eq(dispatchOrders.designerName, options.designerName)))!
        : eq(dispatchOrders.designerUserId, options.designerUserId));
    }
    if (options.status && options.status !== "all") filters.push(eq(dispatchOrders.status, options.status));
    if (options.recentUpdates) filters.push(sql`${dispatchOrders.status} <> 'pending_assignment'`);
    const query = db.select().from(dispatchOrders);
    return (filters.length ? query.where(and(...filters)) : query)
      .orderBy(options.recentUpdates ? desc(sql`COALESCE(${dispatchOrders.updatedAt},${dispatchOrders.createdAt})`) : desc(dispatchOrders.createdAt))
      .limit(Math.max(1, Math.min(200, options.limit || 80)));
  }

  async deliver(id: string, designerId: string, designerName: string, delivery: Pick<DispatchOrder,
    "comparisonImageUrl" | "sourceFileKey"
  >, revision = false) {
    const db = await getDb();
    const result = await db.update(dispatchOrders).set({
      comparisonImageUrl: delivery.comparisonImageUrl ?? undefined,
      sourceFileKey: delivery.sourceFileKey ?? undefined,
      deliveredAt: sql`UTC_TIMESTAMP()`,
      status: "delivered",
      updatedAt: sql`UTC_TIMESTAMP()` as unknown as string,
    }).where(and(
      eq(dispatchOrders.id, id),
      eq(dispatchOrders.status, revision ? "delivered" : "in_progress"),
      or(
        eq(dispatchOrders.designerUserId, designerId),
        and(isNull(dispatchOrders.designerUserId), eq(dispatchOrders.designerName, designerName)),
      ),
    ));
    if (!result[0]?.affectedRows) return null;
    return this.getById(id);
  }

  async confirm(id: string, userId: string) {
    const db = await getDb();
    const result = await db.update(dispatchOrders).set({
      status: "completed",
      confirmedAt: sql`UTC_TIMESTAMP()`,
      updatedAt: sql`UTC_TIMESTAMP()` as unknown as string,
    }).where(and(
      eq(dispatchOrders.id, id),
      eq(dispatchOrders.userId, userId),
      eq(dispatchOrders.status, "delivered"),
    ));
    if (!result[0]?.affectedRows) return null;
    return this.getById(id);
  }

  async claim(id: string, actorId: string, designerName: string) {
    const current = await this.getById(id);
    if (!current) throw new Error("派单不存在");
    const claimError = getDispatchClaimError(current, actorId);
    if (claimError) throw new Error(claimError);
    const db = await getDb();
    const result = await db.update(dispatchOrders).set({
      status: "in_progress",
      designerName: designerName.trim().slice(0, 80),
      designerUserId: actorId,
      updatedAt: sql`UTC_TIMESTAMP()` as unknown as string,
    }).where(and(
      eq(dispatchOrders.id, id),
      eq(dispatchOrders.status, "pending_assignment"),
      sql`${dispatchOrders.userId} <> ${actorId}`,
    ));
    if (!result[0]?.affectedRows) {
      const latest = await this.getById(id);
      if (!latest) throw new Error("派单不存在");
      const latestError = getDispatchClaimError(latest, actorId);
      throw new Error(latestError || "该需求已被其他设计师接单");
    }
    return this.getById(id);
  }
}

export const dispatchOrderManager = new DispatchOrderManager();
