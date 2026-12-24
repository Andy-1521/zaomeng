import { dispatchOrderFields } from "@/lib/dispatchReviewer";
import { NextRequest, NextResponse } from "next/server";
import { getDispatchActor } from "@/lib/dispatchActor";
import { canDeliverDispatchOrders } from "@/lib/dispatchPermissions";
import { assertAliyunOSSObjectExists, getDispatchComparisonKey } from "@/lib/aliyunOSS";
import { isValidDispatchDeliverySubmission } from "@/lib/dispatchDelivery";
import { DeliveryConflict } from "@/lib/dispatchDeliveryHistory";
import { isDispatchTransitionAllowed } from "@/lib/dispatchTransitions";
import { deliverPreviewDispatchOrder, listPreviewDispatchOrders } from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
    if (!canDeliverDispatchOrders(actor)) return NextResponse.json({ success: false, message: "只有画师可以提交交付" }, { status: 403 });
    const { id } = await context.params;
    const body = await request.json().catch(() => null);
    const comparisonImageUrl = typeof body?.comparisonImageUrl === "string" ? body.comparisonImageUrl.trim() : "";
    const sourceFileKey = typeof body?.sourceFileKey === "string" ? body.sourceFileKey.trim() : "";
    const clientId = body?.clientId;
    if (clientId !== undefined && (typeof clientId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(clientId))) {
      return NextResponse.json({ success: false, message: "交付标识无效" }, { status: 400 });
    }
    if (!isValidDispatchDeliverySubmission(actor.id, comparisonImageUrl, sourceFileKey)) {
      return NextResponse.json({ success: false, message: "请提供有效的效果图或 PSD 源文件" }, { status: 400 });
    }
    const current = actor.preview ? (await listPreviewDispatchOrders())?.find(order => order.id === id) : await dispatchOrderManager.getById(id);
    if (!current) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
    if (!isDispatchTransitionAllowed(current, { status: current.status, designer: actor })) {
      return NextResponse.json({ success: false, message: "只有接单设计师可以提交交付" }, { status: 403 });
    }
    const comparisonImageKey = comparisonImageUrl ? getDispatchComparisonKey(comparisonImageUrl) : null;
    if (comparisonImageUrl && !comparisonImageKey?.startsWith(`dispatch-comparisons/${actor.id}/`)) return NextResponse.json({ success: false, message: "交付效果图无效" }, { status: 400 });
    const fileKeys = [comparisonImageKey, sourceFileKey].filter((key): key is string => Boolean(key));
    await Promise.all(fileKeys.map(key => assertAliyunOSSObjectExists(key)));
    // 交付预览按权限重新签名，历史版本不保存上传时的短期签名。
    const image = comparisonImageKey ? new URL(comparisonImageUrl) : null;
    const delivery = { comparisonImageUrl: image ? image.origin + image.pathname : null, sourceFileKey: sourceFileKey || null, clientId,
      requirementsRevision: body?.requirementsRevision };
    const updated = actor.preview ? await deliverPreviewDispatchOrder(id, actor, delivery)
      : await dispatchOrderManager.deliver(id, actor.id, actor.username, delivery);
    if (!updated) return NextResponse.json({ success: false, message: "订单状态已更新，请刷新后重试" }, { status: 409 });
    const data = dispatchOrderFields(updated);
    return NextResponse.json({ success: true, data, preview: actor.preview });
  } catch (error) {
    if (error instanceof DeliveryConflict) return NextResponse.json({ success: false, message: error.message }, { status: 409 });
    console.error("[Dispatch] 设计师提交交付失败", error);
    return NextResponse.json({ success: false, message: "提交交付失败，请稍后重试" }, { status: 500 });
  }
}
