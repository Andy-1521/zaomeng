import type { NextRequest } from "next/server";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { respondWithPsdPreview } from "@/lib/dispatchReviewPsd";
import { listPreviewDispatchOrders } from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor) return reviewJson({ message: "请先登录" }, 401);
    const { id } = await context.params;
    const order = actor.preview
      ? (await listPreviewDispatchOrders(actor.id))?.find(item => item.id === id)
      : await dispatchOrderManager.getById(id);
    if (!order || order.userId !== actor.id) return reviewJson({ message: "派单不存在" }, 404);
    if (!order.sourceFileKey || (order.status !== "delivered" && order.status !== "completed"))
      return reviewJson({ message: "暂无已交付的 PSD" }, 404);
    return await respondWithPsdPreview(order.sourceFileKey, request.nextUrl.searchParams, order.status !== "completed");
  } catch (error) { return reviewError(error); }
}
