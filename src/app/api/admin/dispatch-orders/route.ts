import { NextRequest, NextResponse } from "next/server";
import { getCookieUserId } from "@/lib/serverAuth";
import { readDevPreviewUserById, readDevPreviewUsers } from "@/lib/devPreviewUser";
import { isLocalDispatchPreviewRequest, listPreviewDispatchOrders, previewDeliverySummaries, previewWallet } from "@/lib/localPreviewDispatchOrders";
import type { RowDataPacket } from "mysql2/promise";
import { getMysqlPool } from "@/storage/database/client";
import { getOrdersWithAfterSale } from "@/lib/dispatchAfterSale";
import { dispatchOrderManager, type DispatchStatus } from "@/storage/database/dispatchOrderManager";
import { userManager } from "@/storage/database";


function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

async function isAdmin(request: NextRequest) {
  const userId = getCookieUserId(request);
  if (!userId) return false;
  try {
    return Boolean((await userManager.getUserById(userId))?.isAdmin);
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalDispatchPreviewRequest(request.nextUrl)) throw error;
    return Boolean((await readDevPreviewUserById(userId, true))?.isAdmin);
  }
}

const pageSize = 25;

function validStatus(value: string): value is DispatchStatus | "all" {
  return ["all", "pending_assignment", "in_progress", "delivered", "completed"].includes(value);
}

type Receipt = { paidCents: number; savedCents: number };
type Charge = { ordinary_delta: number; vip_delta: number; list_cents: number };

function receipt(charge: Charge): Receipt {
  const paidCents = -Number(charge.ordinary_delta) - Number(charge.vip_delta);
  return { paidCents, savedCents: Math.max(0, Number(charge.list_cents) - paidCents) };
}

async function receipts(ids: string[]) {
  const result = new Map<string, Receipt>();
  if (!ids.length) return result;
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & Charge & { id: string })[]>(
    `SELECT o.id, d.ordinary_delta, d.vip_delta, d.list_cents
     FROM dispatch_orders o JOIN diamond_entries d ON d.user_id=o.user_id COLLATE utf8mb4_unicode_ci
       AND d.kind='dispatch' AND d.reference_id IN (o.order_number COLLATE utf8mb4_unicode_ci, SUBSTRING(o.order_number,3) COLLATE utf8mb4_unicode_ci)
     WHERE o.id IN (?)`, [ids]);
  for (const row of rows) result.set(row.id, receipt(row));
  return result;
}

export async function GET(request: NextRequest) {
  try {
    if (!await isAdmin(request)) return NextResponse.json({ message: "无权限访问" }, { status: 403 });
    const params = request.nextUrl.searchParams;
    const status = params.get("status") || "all";
    const page = Number(params.get("page") || 1);
    const keyword = (params.get("keyword") || "").trim().slice(0, 120);
    if (!validStatus(status) || !Number.isSafeInteger(page) || page < 1 || page > 1000000) {
      return NextResponse.json({ message: "查询条件无效" }, { status: 400 });
    }
    const offset = (page - 1) * pageSize;
    try {
      const rows = await dispatchOrderManager.list({ keyword, status, limit: pageSize + 1, offset });
      const orders = rows.slice(0, pageSize);
      const [buyers, payments, summaries, afterSale] = await Promise.all([
        userManager.getUsersByIds(orders.map(order => order.userId)),
        receipts(orders.map(order => order.id)),
        dispatchOrderManager.deliverySummaries(orders),
        getOrdersWithAfterSale(orders),
      ]);
      const data = orders.map(({ sourceFileKey, ...order }) => ({
        ...order, hasSourceFile: !!sourceFileKey, buyerName: buyers.get(order.userId)?.username || order.userId,
        payment: payments.get(order.id) ?? null, hasAfterSale: afterSale.has(order.id), ...summaries.get(order.id),
      }));
      return NextResponse.json({ success: true, hasMore: rows.length > pageSize, data });
    } catch (error) {
      if (!isDatabaseUnavailable(error) || !isLocalDispatchPreviewRequest(request.nextUrl)) throw error;
      const [orders, users] = await Promise.all([listPreviewDispatchOrders(), readDevPreviewUsers(true)]);
      const names = new Map(users.map(user => [user.id, user.username]));
      const term = keyword.toLowerCase();
      const rows = (orders || []).filter(order =>
        (status === "all" || order.status === status) &&
        [order.title, order.orderNumber, order.userId, order.designerName, names.get(order.userId)]
          .some(value => value?.toLowerCase().includes(term)));
      const batch = rows.slice(offset, offset + pageSize);
      const userIds = [...new Set(batch.map(order => order.userId))];
      const [summaries, afterSale, wallets] = await Promise.all([
        previewDeliverySummaries(batch), getOrdersWithAfterSale(batch, true),
        Promise.all(userIds.map(async id => [id, (await previewWallet(id, Infinity)).entries] as const)),
      ]);
      const byUser = new Map(wallets);
      const data = batch.map(({ sourceFileKey, ...order }) => {
        const charge = byUser.get(order.userId)?.find(entry => entry.kind === "dispatch" &&
          (entry.reference_id === order.orderNumber || "DP" + entry.reference_id === order.orderNumber));
        return { ...order, hasSourceFile: !!sourceFileKey, buyerName: names.get(order.userId) || order.userId,
          payment: charge ? receipt(charge) : null, hasAfterSale: afterSale.has(order.id), ...summaries.get(order.id) };
      });
      return NextResponse.json({ success: true, preview: true, hasMore: rows.length > offset + pageSize, data });
    }
  } catch (error) {
    console.error("[Dispatch] 管理后台读取派单失败", error);
    return NextResponse.json({ success: false, message: "派单订单暂时无法加载" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  if (!await isAdmin(request)) return NextResponse.json({ success: false, message: "无权限操作" }, { status: 403 });
  return NextResponse.json({ success: false, message: "派单由设计师在接单大厅自主接取和提交交付" }, { status: 409 });
}
