import { NextRequest, NextResponse } from "next/server";
import { getCookieUser } from "@/lib/serverAuth";
import { getDispatchActor } from "@/lib/dispatchActor";
import { canClaimDispatchOrders } from "@/lib/dispatchPermissions";
import { assertAliyunOSSObjectExists, getAliyunOSSKeyFromUrl } from "@/lib/aliyunOSS";
import { isValidDispatchDeliverySubmission } from "@/lib/dispatchDelivery";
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
    return NextResponse.json({ success: false, message: "请提供本人上传的对比图和 PSD 源文件" }, { status: 400 });
  }

  try {
    const current = await dispatchOrderManager.getById(id);
    if (!current) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
    const username = await getUsername(actor.id, request, actor.username);
    if (current.status !== "in_progress" || !current.designerName || (current.designerUserId ? current.designerUserId !== actor.id : current.designerName !== username)) {
      return NextResponse.json({ success: false, message: "只有接单设计师可以提交交付" }, { status: 403 });
    }
    const comparisonImageKey = getAliyunOSSKeyFromUrl(comparisonImageUrl);
    if (!comparisonImageKey) return NextResponse.json({ success: false, message: "交付对比图无效" }, { status: 400 });
    await Promise.all([
      assertAliyunOSSObjectExists(comparisonImageKey),
      assertAliyunOSSObjectExists(sourceFileKey),
    ]);
    const data = await dispatchOrderManager.update(id, { comparisonImageUrl, sourceFileKey, status: "delivered", deliveredAt: new Date().toISOString() });
    return NextResponse.json({ success: true, data: safeOrder(data) });
  } catch (error) {
    if (isDatabaseUnavailable(error) && isLocalDispatchPreviewRequest(request.nextUrl)) {
      const orders = await listPreviewDispatchOrders();
      const current = orders?.find((order) => order.id === id);
      if (!current) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
      const username = await getUsername(actor.id, request, actor.username);
      if (current.status !== "in_progress" || !current.designerName || (current.designerUserId ? current.designerUserId !== actor.id : current.designerName !== username)) {
        return NextResponse.json({ success: false, message: "只有接单设计师可以提交交付" }, { status: 403 });
      }
      const comparisonImageKey = getAliyunOSSKeyFromUrl(comparisonImageUrl);
      if (!comparisonImageKey) return NextResponse.json({ success: false, message: "交付对比图无效" }, { status: 400 });
      await Promise.all([
        assertAliyunOSSObjectExists(comparisonImageKey),
        assertAliyunOSSObjectExists(sourceFileKey),
      ]);
      const updated = await updatePreviewDispatchOrder(id, { comparisonImageUrl, sourceFileKey, status: "delivered", deliveredAt: new Date().toISOString() });
      if (!updated) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
      return NextResponse.json({ success: true, data: safeOrder(updated), preview: true });
    }
    console.error("[Dispatch] 设计师提交交付失败", error);
    return NextResponse.json({ success: false, message: "提交交付失败，请稍后重试" }, { status: 500 });
  }
}
