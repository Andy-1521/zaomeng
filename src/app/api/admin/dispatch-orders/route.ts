import { getAliyunOSSThumbnailUrlFromUrl } from "@/lib/aliyunOSS";
import { deliveryPreviewFields } from "@/lib/dispatchDeliveryPreview";
import { reviewOwnership } from "@/lib/dispatchReviewer";
import { activeMaterialFields } from '@/lib/dispatchTemplates';
import { accountBadges } from "@/lib/dispatchAccountBadges";
import { NextRequest, NextResponse } from "next/server";
import { readDevPreviewUsers } from "@/lib/devPreviewUser";
import { assignPreviewDispatchArtist, isLocalDispatchPreviewRequest, listPreviewDispatchOrders, previewAfterSaleAssignmentIds, previewDispatchAssignmentMode, previewDeliverySummaries, previewDispatchArtists, previewWallet } from "@/lib/localPreviewDispatchOrders";
import { z } from "zod";
import { adminDispatchPageSize as pageSize, getDispatchCounts, getDispatchGroup } from "@/lib/dispatchOrderGroup";
import { dispatchDeliveryAccess, hallStatuses, type HallStatus } from "@/lib/dispatchPermissions";
import { getDispatchActor } from "@/lib/dispatchActor";
import { automationArtistIds } from "@/lib/dispatchAutomationArtists";
import { reviewJson, reviewError } from "@/lib/dispatchReviewApi";
import { assignDispatchArtist, assignmentStates } from "@/storage/database/dispatchAssignment";
import type { RowDataPacket } from "mysql2/promise";
import { getMysqlPool } from "@/storage/database/client";
import { getOrdersWithAfterSale } from "@/lib/dispatchAfterSale";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";


function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}


function validStatus(value: string): value is HallStatus {
  return hallStatuses.some(status => status === value);
}

type Charge = { ordinary_delta: number; vip_delta: number; list_cents: number };
function receipt(charge: Charge, refundCents: number) {
  const ordinaryCents = -Number(charge.ordinary_delta);
  const vipCents = -Number(charge.vip_delta);
  const paidCents = ordinaryCents + vipCents;
  const listCents = Number(charge.list_cents);
  return { ordinaryCents, vipCents, paidCents, listCents, refundCents, savedCents: Math.max(0, listCents - paidCents) };
}

async function receipts(ids: string[]) {
  const result = new Map<string, ReturnType<typeof receipt>>();
  if (!ids.length) return result;
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & Charge & { id: string; refunded: number })[]>(
    `SELECT o.id, d.ordinary_delta, d.vip_delta, d.list_cents,
       COALESCE(r.ordinary_delta + r.vip_delta, 0) AS refunded
     FROM dispatch_orders o JOIN diamond_entries d ON d.user_id=o.user_id COLLATE utf8mb4_unicode_ci
       AND d.kind='dispatch' AND d.reference_id IN (o.order_number COLLATE utf8mb4_unicode_ci, SUBSTRING(o.order_number,3) COLLATE utf8mb4_unicode_ci)
     LEFT JOIN diamond_entries r ON r.user_id=d.user_id AND r.kind='dispatch-refund'
       AND r.reference_id=o.order_number COLLATE utf8mb4_unicode_ci
     WHERE o.id IN (?)`, [ids]);
  for (const row of rows) result.set(row.id, receipt(row, Number(row.refunded)));
  return result;
}

async function marketSubmissions(ids: string[]) {
  type Submission = { title: string; status: string; version: number | null; artist: string | null; rejectionReason: string | null };
  const entries = new Map<string, Submission[]>();
  if (!ids.length) return entries;
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & Submission & { orderId:string })[]>(
    `SELECT o.id AS orderId, m.title, m.status, m.dispatch_delivery_version AS version, u.username AS artist, m.rejection_reason AS rejectionReason
     FROM dispatch_orders o JOIN market_items m ON (m.dispatch_order_id=o.id COLLATE utf8mb4_unicode_ci OR
       (m.dispatch_order_id IS NULL AND m.source_order_number=o.order_number COLLATE utf8mb4_unicode_ci))
     LEFT JOIN users u ON u.id=m.seller_id COLLATE utf8mb4_unicode_ci
     WHERE o.id IN (?) ORDER BY m.created_at DESC, m.id`, [ids]);
  for (const {orderId, title, status, version, artist, rejectionReason} of rows) {
    const list = entries.get(orderId) ?? [];
    list.push({title, status, version, artist, rejectionReason});
    entries.set(orderId, list);
  }
  return entries;
}

export async function GET(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!(actor?.isAdmin || actor?.isReviewer)) return NextResponse.json({ message: "无权限访问" }, { status: 403 });
    const params = request.nextUrl.searchParams;
    if (params.get("view") === "artists") {
      try {
        const [artists] = await (await getMysqlPool()).query<RowDataPacket[]>(
          `SELECT id,username AS name,avatar,is_designer AS isDesigner,is_reviewer AS isReviewer,is_admin AS isAdmin,(vip_cents>0) AS isVip,(id=?) AS isSelf
           FROM users WHERE is_active=1 AND (is_designer=1 OR (id=? AND is_admin=1))
           ORDER BY isSelf DESC,username,id`, [actor.id,actor.id]);
        const automatic = new Set(automationArtistIds());
        return reviewJson({ artists: artists.map(artist=>({...artist, isDesigner:!!artist.isDesigner, isReviewer:!!artist.isReviewer, isAdmin:!!artist.isAdmin,
          isVip:Boolean(artist.isVip), isSelf:Boolean(artist.isSelf), isAutomation:!artist.isSelf && automatic.has(artist.id)})) });
      } catch (error) {
        if (!isDatabaseUnavailable(error) || !actor.preview || !isLocalDispatchPreviewRequest(request.nextUrl)) throw error;
        return reviewJson({ preview: true, artists: await previewDispatchArtists(actor.id) });
      }
    }
    if (!actor.isAdmin) return reviewJson({message:"无权限访问"},403);
    if (params.get("view") === "reviewers") {
      const [rows] = await (await getMysqlPool()).query<RowDataPacket[]>(
        "SELECT id,username AS name,avatar,(vip_cents>0) AS isVip FROM users WHERE is_active=1 AND is_reviewer=1 ORDER BY username,id");
      return reviewJson({reviewers:rows.map(row=>({...row,isReviewer:true,isVip:!!row.isVip}))});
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
      const [accounts, payments, summaries, afterSale, assignments, submissions] = await Promise.all([
        accountBadges(orders, true),
        receipts(orders.map(order => order.id)),
        dispatchOrderManager.deliverySummaries(orders,actor),
        getOrdersWithAfterSale(orders),
        assignmentStates(orders.map(order => order.id)),
        marketSubmissions(orders.map(order => order.id)),
      ]);
      const expiry = 1800 - Math.floor(Date.now() / 1000) % 900;
      const data = await Promise.all(orders.map(async ({ sourceFileKey, afterSalePreference: _preference, ...order }) => ({
        sourcePreviewUrls: await Promise.all([...new Set([order.sourceImageUrl, ...(order.sourceImageUrls ?? [])])].map(url => getAliyunOSSThumbnailUrlFromUrl(url, 960, expiry))),
        ...order, ...activeMaterialFields(order), ...assignments.get(order.id), reviewOwnership:reviewOwnership(order,actor,accounts.get(order.reviewerId || "")), marketSubmissions: submissions.get(order.id) ?? [],
        hasSourceFile: !!sourceFileKey, designerAccount: order.designerUserId ? accounts.get(order.designerUserId) : undefined, buyerAccount: accounts.get(order.userId), buyerName: accounts.get(order.userId)?.name || order.userId,
        payment: payments.get(order.id) ?? null, hasAfterSale: afterSale.has(order.id), ...deliveryPreviewFields(order, summaries.get(order.id)), deliveryAccess: dispatchDeliveryAccess(order, actor),
      })));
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
      const accountRows = batch.flatMap(order => [order, ...(order.afterSalePreference ? [{userId:order.userId,designerUserId:order.afterSalePreference.artistId}] : [])]);
      const [accounts, afterSalePlans] = await Promise.all([accountBadges(accountRows, true, true), previewAfterSaleAssignmentIds(batch)]);
      const data = batch.map(({ sourceFileKey, ...order }) => {
        const charge = byUser.get(order.userId)?.find(entry => entry.kind === "dispatch" &&
          (entry.reference_id === order.orderNumber || "DP" + entry.reference_id === order.orderNumber));
        const refund = byUser.get(order.userId)?.find(entry => entry.kind === "dispatch-refund" && entry.reference_id === order.orderNumber);
        const assignmentMode = previewDispatchAssignmentMode(order, afterSalePlans.has(order.id));
        const { afterSalePreference, ...visibleOrder } = order;
        return { ...visibleOrder, ...activeMaterialFields(order), ...assignmentMode, assignmentVersion: order.assignmentVersion ?? 0,
          ...(assignmentMode.afterSaleOnly && afterSalePreference && {afterSaleAssignment:{...afterSalePreference,artist:accounts.get(afterSalePreference.artistId) ?? null}}),
          assignmentArtist: order.designerUserId ? accounts.get(order.designerUserId) ?? null : null,
          hasSourceFile: !!sourceFileKey, buyerAccount: accounts.get(order.userId), designerAccount: order.designerUserId ? accounts.get(order.designerUserId) : undefined, buyerName: names.get(order.userId) || order.userId,
          reviewOwnership: reviewOwnership({reviewerId:order.reviewerId ?? null,reviewerClaimedAt:order.reviewerClaimedAt ?? null},actor,order.reviewerId ? accounts.get(order.reviewerId) : undefined),
          payment: charge ? receipt(charge, refund ? Number(refund.ordinary_delta) + Number(refund.vip_delta) : 0) : null, hasAfterSale: afterSale.has(order.id), ...deliveryPreviewFields(order, summaries.get(order.id)), deliveryAccess: dispatchDeliveryAccess(order, actor) };
      });
      return NextResponse.json({ success: true, preview: true, counts: getDispatchCounts(categories), hasMore: rows.length > offset + pageSize, data });
    }
  } catch (error) {
    console.error("[Dispatch] 管理后台读取派单失败", error);
    return NextResponse.json({ success: false, message: "派单订单暂时无法加载" }, { status: 500 });
  }
}

const assignment = z.object({
  autoRepair:z.boolean().optional(),
  claimReview:z.boolean().optional(),
  buyerMessageId:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
  afterSaleRevision:z.string().uuid().nullable().optional(),
  orderId:z.string().min(1).max(36), designerId:z.string().min(1).max(96), expectedDesignerId:z.string().max(96).nullable(),
  expectedVersion:z.number().int().nonnegative().nullable(), expectedStatus:z.enum(["pending_assignment","in_progress","delivered","completed"]),
});

export async function PATCH(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!(actor?.isAdmin || actor?.isReviewer) || request.headers.get("sec-fetch-site")==="cross-site") return reviewJson({message:"无权限操作"},403);
    const input = assignment.parse(await request.json());
    if (actor.preview && isLocalDispatchPreviewRequest(request.nextUrl)) {
      if (input.autoRepair) return reviewJson({message:'离线预览不能预约自动派修'},409);
      await assignPreviewDispatchArtist(actor, input);
    } else {
      await assignDispatchArtist(actor.id, input);
    }
    return reviewJson({success:true});
  } catch(error) {return reviewError(error);}
}
