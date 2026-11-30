import { NextRequest, NextResponse } from "next/server";
import { getDispatchActor } from "@/lib/dispatchActor";
import { canClaimDispatchOrders } from "@/lib/dispatchPermissions";
import { getDispatchClaimError } from "@/lib/dispatchClaim";
import {
  claimPreviewDispatchOrder,
  isLocalDispatchPreviewRequest,
  listPreviewDispatchOrders,
} from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

function hideSourceFileKey<T extends { sourceFileKey?: unknown }>(order: T) {
  const { sourceFileKey: _sourceFileKey, ...safeOrder } = order;
  return safeOrder;
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  let actor;
  try {
    actor = await getDispatchActor(request);
  } catch (error) {
    console.error("[Dispatch] 读取接单权限失败", error);
    return NextResponse.json({ success: false, message: "接单失败，请稍后重试" }, { status: 500 });
  }
  if (!actor) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  if (!canClaimDispatchOrders(actor)) return NextResponse.json({ success: false, message: "只有画师账号可以接单" }, { status: 403 });
  const { id } = await context.params;
  const designerName = actor.username || "设计师";

  try {
    const order = await dispatchOrderManager.claim(id, actor.id, designerName);
    if (!order) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
    return NextResponse.json({ success: true, data: hideSourceFileKey(order) });
  } catch (error) {
    if (isDatabaseUnavailable(error) && isLocalDispatchPreviewRequest(request.nextUrl)) {
      try {
        const previewOrders = await listPreviewDispatchOrders();
        const current = previewOrders?.find((order) => order.id === id);
        if (!current) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
        const claimError = getDispatchClaimError(current, actor.id);
        if (claimError) return NextResponse.json({ success: false, message: claimError }, { status: 409 });
        const updated = await claimPreviewDispatchOrder(id, actor.id, designerName);
        if (!updated) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
        return NextResponse.json({ success: true, data: hideSourceFileKey(updated), preview: true });
      } catch (previewError) {
        if (previewError instanceof Error && /不能接自己|已被其他设计师/.test(previewError.message)) {
          return NextResponse.json({ success: false, message: previewError.message }, { status: 409 });
        }
      }
    }
    const message = error instanceof Error ? error.message : "接单失败，请稍后重试";
    if (/不能接自己|已被其他设计师/.test(message)) return NextResponse.json({ success: false, message }, { status: 409 });
    if (message === "派单不存在") return NextResponse.json({ success: false, message }, { status: 404 });
    console.error("[Dispatch] 自由接单失败", error);
    return NextResponse.json({ success: false, message: "接单失败，请稍后重试" }, { status: 500 });
  }
}
