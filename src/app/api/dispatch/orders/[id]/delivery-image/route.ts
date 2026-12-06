import type { NextRequest } from "next/server";
import sharp from "sharp";
import { getAliyunOSSKeyFromUrl, getDispatchComparisonKey } from "@/lib/aliyunOSS";
import { dispatchDeliveryAccess } from "@/lib/dispatchPermissions";
import { getDispatchActor } from "@/lib/dispatchActor";
import { respondWithDispatchEffect, dispatchPreviewResponse } from "@/lib/dispatchDeliveryPreview";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { listPreviewDispatchOrders, previewPublishedVersions } from "@/lib/localPreviewDispatchOrders";
import { getMarketPreviewImage, readMarketPreviewSource } from "@/lib/marketPreviewImage";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor) return reviewJson({ message: "请先登录" }, 401);
    const { id } = await context.params;
    const value = request.nextUrl.searchParams.get("version") ?? "";
    if (!/^\d{1,9}$/.test(value)) return reviewJson({ message: "交付版本无效" }, 400);
    const version = Number(value);
    const order = actor.preview ? (await listPreviewDispatchOrders())?.find(row => row.id === id) : await dispatchOrderManager.getById(id);
    const access = order && dispatchDeliveryAccess(order, actor);
    if (!order || !access) return reviewJson({ message: "交付文件不存在" }, 404);
    const versions = actor.preview ? await previewPublishedVersions(id) : await dispatchOrderManager.deliveryImages(id);
    const image = versions.length ? versions.find(row => row.version === version)?.comparisonImageUrl : version === 0 && order.comparisonImageUrl;
    if (!image || image.startsWith("/api/dispatch/")) return reviewJson({ message: "交付文件不存在" }, 404);
    const download = request.nextUrl.searchParams.get("download") === "1";
    const original = access === "original";
    if (download && !original) return reviewJson({ message: "确认收货后即可下载效果图" }, 403);
    const key = getDispatchComparisonKey(image) || getAliyunOSSKeyFromUrl(image);
    if (key) return await respondWithDispatchEffect(key, original, download, version, request.nextUrl.searchParams.get("preview") === "1");

    // Legacy files on the previous project bucket and local preview fixtures.
    if (!original) return dispatchPreviewResponse(await getMarketPreviewImage(image, "image", String(version), !!actor.preview, undefined, "dispatch"));
    if (!download && request.nextUrl.searchParams.get("preview") === "1")
      return dispatchPreviewResponse(await getMarketPreviewImage(image, "image", String(version), !!actor.preview, undefined, false));
    const bytes = await readMarketPreviewSource(image, null, !!actor.preview);
    const format = (await sharp(bytes).metadata()).format;
    if (!["jpeg", "webp", "png", "gif"].includes(format)) return reviewJson({ message: "交付文件格式无效" }, 422);
    return new Response(new Uint8Array(bytes), { headers: {
      "Cache-Control": "private, no-store", "Content-Type": "image/" + format, "X-Content-Type-Options": "nosniff",
      ...(download ? { "Content-Disposition": 'attachment; filename="delivery-v' + (version + 1) + "." + format + '"' } : {}),
    } });
  } catch (error) { return reviewError(error); }
}
