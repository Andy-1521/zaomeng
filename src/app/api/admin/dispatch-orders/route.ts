import { accountBadges } from "@/lib/dispatchAccountBadges";
import { NextRequest, NextResponse } from "next/server";
import { getCookieUserId } from "@/lib/serverAuth";
import { readDevPreviewUserById, readDevPreviewUsers } from "@/lib/devPreviewUser";
import { isLocalDispatchPreviewRequest, listPreviewDispatchOrders, previewDeliverySummaries, previewWallet } from "@/lib/localPreviewDispatchOrders";
import { z } from "zod";
import { getDispatchCounts, getDispatchGroup } from "@/lib/dispatchOrderGroup";
import { hallStatuses, type HallStatus } from "@/lib/dispatchPermissions";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewJson, reviewError } from "@/lib/dispatchReviewApi";
import { assignDispatchArtist, assignmentStates } from "@/storage/database/dispatchAssignment";
import type { RowDataPacket } from "mysql2/promise";
import { getMysqlPool } from "@/storage/database/client";
import { getOrdersWithAfterSale } from "@/lib/dispatchAfterSale";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";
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

function validStatus(value: string): value is HallStatus {
  return hallStatuses.some(status => status === value);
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
    if (params.get("view") === "artists") {
      const [artists] = await (await getMysqlPool()).query<RowDataPacket[]>(
        "SELECT id,username AS name,avatar,(vip_cents>0) AS isVip FROM users WHERE is_designer=1 AND is_active=1 ORDER BY username,id");
      return reviewJson({ artists: artists.map(artist=>({...artist, isVip:Boolean(artist.isVip)})) });
    }
    const status = params.get("status") || "all";
    const page = Number(params.get("page") || 1);
    const keyword = (params.get("keyword") || "").trim().slice(0, 120);
    if (!validStatus(status) || !Number.isSafeInteger(page) || page < 1 || page > 1000000) {
      return NextResponse.json({ message: "查询条件无效" }, { status: 400 });
    }
    const offset = (page - 1) * pageSize;
    try {
      const filter = status === "delivered" ? { group: "review" as const }
        : status === "aftersale" || status === "completed" ? { group: status } : { status };
      const [rows, countRows] = await Promise.all([
        dispatchOrderManager.list({ keyword, ...filter, limit: pageSize + 1, offset }),
        dispatchOrderManager.statusCounts({ keyword }),
      ]);
      const orders = rows.slice(0, pageSize);
      const [accounts, payments, summaries, afterSale, assignments] = await Promise.all([
        accountBadges(orders, true),
        receipts(orders.map(order => order.id)),
        dispatchOrderManager.deliverySummaries(orders),
        getOrdersWithAfterSale(orders),
        assignmentStates(orders.map(order => order.id)),
      ]);
      const data = orders.map(({ sourceFileKey, ...order }) => ({
        ...order, ...assignments.get(order.id),
        hasSourceFile: !!sourceFileKey, designerAccount: order.designerUserId ? accounts.get(order.designerUserId) : undefined, buyerAccount: accounts.get(order.userId), buyerName: accounts.get(order.userId)?.name || order.userId,
        payment: payments.get(order.id) ?? null, hasAfterSale: afterSale.has(order.id), ...summaries.get(order.id),
      }));
      return NextResponse.json({ success: true, counts: getDispatchCounts(countRows), hasMore: rows.length > pageSize, data });
    } catch (error) {
      if (!isDatabaseUnavailable(error) || !isLocalDispatchPreviewRequest(request.nextUrl)) throw error;
      const [orders, users] = await Promise.all([listPreviewDispatchOrders(), readDevPreviewUsers(true)]);
      const names = new Map(users.map(user => [user.id, user.username]));
      const term = keyword.toLowerCase();
      const matching = (orders || []).filter(order =>
        [order.title, order.orderNumber, order.userId, order.designerName, names.get(order.userId)]
          .some(value => value?.toLowerCase().includes(term)));
      const [summaries, afterSale] = await Promise.all([
        previewDeliverySummaries(matching), getOrdersWithAfterSale(matching, true),
      ]);
      const categories = matching.map(order => {
        const history = summaries.get(order.id);
        const group = getDispatchGroup(order.status, history?.hasOpenTickets ?? afterSale.has(order.id), history?.revisionAwaitingReview);
        return { order, category: group === "aftersale" ? group : order.status, total: 1 } as const;
      });
      const rows = categories.filter(row => status === "all" || row.category === status);
      const batch = rows.slice(offset, offset + pageSize).map(row => row.order);
      const userIds = [...new Set(batch.map(order => order.userId))];
      const wallets = await Promise.all(userIds.map(async id => [id, (await previewWallet(id, Infinity)).entries] as const));
      const byUser = new Map(wallets);
      const data = batch.map(({ sourceFileKey, ...order }) => {
        const charge = byUser.get(order.userId)?.find(entry => entry.kind === "dispatch" &&
          (entry.reference_id === order.orderNumber || "DP" + entry.reference_id === order.orderNumber));
        return { ...order, hasSourceFile: !!sourceFileKey, buyerName: names.get(order.userId) || order.userId,
          payment: charge ? receipt(charge) : null, hasAfterSale: afterSale.has(order.id), ...summaries.get(order.id) };
      });
      return NextResponse.json({ success: true, preview: true, counts: getDispatchCounts(categories), hasMore: rows.length > offset + pageSize, data });
    }
  } catch (error) {
    console.error("[Dispatch] 管理后台读取派单失败", error);
    return NextResponse.json({ success: false, message: "派单订单暂时无法加载" }, { status: 500 });
  }
}

const assignment = z.object({
  orderId:z.string().min(1).max(36), designerId:z.string().min(1).max(96), expectedDesignerId:z.string().max(96).nullable(),
  expectedVersion:z.number().int().nonnegative().nullable(), expectedStatus:z.enum(["pending_assignment","in_progress","delivered","completed"]),
});

export async function PATCH(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin || request.headers.get("sec-fetch-site")==="cross-site") return reviewJson({message:"无权限操作"},403);
    await assignDispatchArtist(actor.id,assignment.parse(await request.json()));
    return reviewJson({success:true});
  } catch(error) {return reviewError(error);}
}
