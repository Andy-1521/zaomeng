import { NextRequest, NextResponse } from "next/server";
import { getCookieUser } from "@/lib/serverAuth";
import { getDispatchActor } from "@/lib/dispatchActor";
import { canClaimDispatchOrders } from "@/lib/dispatchPermissions";
import { assertAliyunOSSObjectExists, getAliyunOSSKeyFromUrl } from "@/lib/aliyunOSS";
import { isValidDispatchDeliverySubmission } from "@/lib/dispatchDelivery";
import { isAfterSaleDelivery } from "@/lib/dispatchAfterSale";
import { canDeliverDispatchOrder } from "@/lib/dispatchTransitions";
import { readDevPreviewUserById } from "@/lib/devPreviewUser";
import { isLocalDispatchPreviewRequest, listPreviewDispatchOrders, updatePreviewDispatchOrder } from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

function safeOrder<T extends { sourceFileKey?: unknown }>(order: T) {
  const { sourceFileKey: _sourceFileKey, ...data } = order;
  return data;
}

async function getUsername(userId: string, request: NextRequest, cookieUsername?: string) {
  if (cookieUsername?.trim()) return cookieUsername.trim();
  try {
    const { userManager } = await import("@/storage/database");
    return (await userManager.getUserById(userId))?.username || "";
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalDispatchPreviewRequest(request.nextUrl)) throw error;
    return (await readDevPreviewUserById(userId, true))?.username || "";
  }
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const actor = getCookieUser(request);
  if (!actor?.id) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  let actorRole;
  try {
    actorRole = await getDispatchActor(request);
  } catch (error) {
    console.error("[Dispatch] 读取交付权限失败", error);
    return NextResponse.json({ success: false, message: "提交交付失败，请稍后重试" }, { status: 500 });
  }
  if (!actorRole || !canClaimDispatchOrders(actorRole)) return NextResponse.json({ success: false, message: "只有画师可以提交交付" }, { status: 403 });
  const { id } = await context.params;
  const body = await request.json().catch(() => ({})) as { comparisonImageUrl?: unknown; sourceFileKey?: unknown };
  const comparisonImageUrl = typeof body.comparisonImageUrl === "string" ? body.comparisonImageUrl.trim() : "";
  const sourceFileKey = typeof body.sourceFileKey === "string" ? body.sourceFileKey.trim() : "";
  if (!isValidDispatchDeliverySubmission(actor.id, comparisonImageUrl, sourceFileKey)) {
    return NextResponse.json({ success: false, message: "请提供有效的对比图或 PSD 源文件" }, { status: 400 });
  }

  const comparisonImageKey = comparisonImageUrl ? getAliyunOSSKeyFromUrl(comparisonImageUrl) : null;
  if (comparisonImageUrl && !comparisonImageKey) return NextResponse.json({ success: false, message: "交付对比图无效" }, { status: 400 });
  const fileKeys = [comparisonImageKey, sourceFileKey].filter((key): key is string => Boolean(key));
  const delivery = { comparisonImageUrl: comparisonImageUrl || null, sourceFileKey: sourceFileKey || null, status: "delivered" as const, deliveredAt: new Date().toISOString() };
  try {
    const current = await dispatchOrderManager.getById(id);
    if (!current) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
    const username = await getUsername(actor.id, request, actor.username);
    const revision = await isAfterSaleDelivery(current);
    if (!canDeliverDispatchOrder(current, { id: actor.id, username }, revision)) {
      return NextResponse.json({ success: false, message: "只有接单设计师可以提交交付" }, { status: 403 });
    }
    await Promise.all(fileKeys.map(key => assertAliyunOSSObjectExists(key)));
    const data = await dispatchOrderManager.deliver(id, actor.id, username, delivery, revision);
    if (!data) return NextResponse.json({ success: false, message: "订单状态已更新，请刷新后重试" }, { status: 409 });
    return NextResponse.json({ success: true, data: safeOrder(data) });
  } catch (error) {
    if (isDatabaseUnavailable(error) && isLocalDispatchPreviewRequest(request.nextUrl)) {
      const orders = await listPreviewDispatchOrders();
      const current = orders?.find((order) => order.id === id);
      if (!current) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
      const username = await getUsername(actor.id, request, actor.username);
      const revision = await isAfterSaleDelivery(current, true);
      if (!canDeliverDispatchOrder(current, { id: actor.id, username }, revision)) {
        return NextResponse.json({ success: false, message: "只有接单设计师可以提交交付" }, { status: 403 });
      }
      await Promise.all(fileKeys.map(key => assertAliyunOSSObjectExists(key)));
      const updated = await updatePreviewDispatchOrder(id, {
        status: "delivered", deliveredAt: delivery.deliveredAt,
        ...(sourceFileKey && { sourceFileKey }), ...(comparisonImageUrl && { comparisonImageUrl }),
      }, undefined, {
        status: revision ? "delivered" : "in_progress",
        designer: { id: actor.id, username },
      });
      if (!updated) return NextResponse.json({ success: false, message: "订单状态已更新，请刷新后重试" }, { status: 409 });
      return NextResponse.json({ success: true, data: safeOrder(updated), preview: true });
    }
    console.error("[Dispatch] 设计师提交交付失败", error);
    return NextResponse.json({ success: false, message: "提交交付失败，请稍后重试" }, { status: 500 });
  }
}
