import { NextRequest } from "next/server";
import { dispatchDeliveryAccess } from "@/lib/dispatchPermissions";
import { getDispatchActor } from "@/lib/dispatchActor";
import { respondWithDispatchEffect } from "@/lib/dispatchDeliveryPreview";
import { dispatchBackingPreview } from "@/lib/dispatchBackingPreview";
import { dispatchAutomation } from "@/storage/database/dispatchAutomation";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";

export async function GET(request: NextRequest, context: { params: Promise<{id: string}> }) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor) return reviewJson({ message: "请先登录" }, 401);
    const { id } = await context.params;
    const version = request.nextUrl.searchParams.get("version");
    if (!version || !/^\d{1,9}$/.test(version)) return reviewJson({ message: "交付版本无效" }, 400);
    const approved = await dispatchAutomation.approvedEffect(id, Number(version));
    const access = approved && dispatchDeliveryAccess(approved, actor);
    if (!approved || !access) return reviewJson({ message: "交付文件不存在" }, 404);
    if (request.nextUrl.searchParams.get("backings") === "1") {
      if (request.nextUrl.searchParams.has("download")) return reviewJson({message:"对比图仅供预览"},403);
      return await dispatchBackingPreview(await dispatchAutomation.approvedBackings(id, Number(version)), access === "preview");
    }
    const original = access === "original";
    return await respondWithDispatchEffect(approved.effectKey, original, request.nextUrl.searchParams.get("download") === "1", Number(version), request.nextUrl.searchParams.get("preview") === "1");
  } catch (error) { return reviewError(error); }
}
