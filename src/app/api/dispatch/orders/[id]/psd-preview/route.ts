import { deliveredSourceKey } from "@/lib/dispatchDeliveredSource";
import type { NextRequest } from "next/server";
import { dispatchDeliveryAccess } from "@/lib/dispatchPermissions";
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
      ? (await listPreviewDispatchOrders())?.find(item => item.id === id)
      : await dispatchOrderManager.getById(id);
    const access = order && dispatchDeliveryAccess(order, actor);
    if (!order || !access) return reviewJson({ message: "暂无已交付的 PSD" }, 404);
    const version = request.nextUrl.searchParams.get("version");
    if (version !== null && !/^\d{1,9}$/.test(version)) return reviewJson({message:"交付版本无效"},400);
    const key = await deliveredSourceKey(order,version,!!actor.preview);
    if (!key) return reviewJson({message:"这版交付没有 PSD 文件"},404);
    return await respondWithPsdPreview(key, request.nextUrl.searchParams, access === "preview");
  } catch (error) { return reviewError(error); }
}
