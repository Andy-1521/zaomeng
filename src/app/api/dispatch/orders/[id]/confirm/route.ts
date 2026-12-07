import { ReviewInputError } from "@/lib/dispatchReviewFiles";
import { dispatchOrderFields } from "@/lib/dispatchReviewer";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getCookieUserId } from "@/lib/serverAuth";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";
import { isLocalDispatchPreviewRequest, listPreviewDispatchOrders, updatePreviewDispatchOrder } from "@/lib/localPreviewDispatchOrders";
import { canConfirmDispatchOrder } from "@/lib/dispatchTransitions";

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

const receipt = z.object({ deliveryVersion: z.number().int().nonnegative().default(0) });
const receiptConflictMessage = "订单已更新，请查看最新交付并确认工单已处理后再收货";

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const userId = getCookieUserId(request);
  if (!userId) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  const parsed = receipt.safeParse(request.body ? await request.json().catch(() => null) : {});
  if (!parsed.success) return NextResponse.json({ success: false, message: "交付版本无效，请刷新后重试" }, { status: 400 });
  const { deliveryVersion } = parsed.data;
  const { id } = await context.params;
  try {
    const order = await dispatchOrderManager.getById(id);
    if (!order || order.userId !== userId) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
    if (!canConfirmDispatchOrder(order, userId)) return NextResponse.json({ success: false, message: "当前订单还不能确认收货" }, { status: 409 });
    const updated = await dispatchOrderManager.confirm(id, userId, deliveryVersion);
    if (!updated) return NextResponse.json({ success: false, message: receiptConflictMessage }, { status: 409 });
    const data = dispatchOrderFields(updated);
    return NextResponse.json({ success: true, data });
  } catch (error) {
    if (error instanceof ReviewInputError) return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    if (isDatabaseUnavailable(error) && isLocalDispatchPreviewRequest(request.nextUrl)) {
      const orders = await listPreviewDispatchOrders(userId) || [];
      const order = orders.find((item) => item.id === id);
      if (!order) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
      if (!canConfirmDispatchOrder(order, userId)) return NextResponse.json({ success: false, message: "当前订单还不能确认收货" }, { status: 409 });
      const updated = await updatePreviewDispatchOrder(id, { status: "completed", confirmedAt: new Date().toISOString() }, undefined, {
        status: "delivered",
        userId,
        deliveryVersion,
      });
      if (!updated) return NextResponse.json({ success: false, message: receiptConflictMessage }, { status: 409 });
      const data = dispatchOrderFields(updated);
      return NextResponse.json({ success: true, data, preview: true });
    }
    console.error("[Dispatch] 确认交付失败", error);
    return NextResponse.json({ success: false, message: "确认失败，请稍后重试" }, { status: 500 });
  }
}
