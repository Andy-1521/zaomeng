import { NextRequest } from "next/server";
import { getDispatchActor } from "@/lib/dispatchActor";
import { respondWithDispatchEffect } from "@/lib/dispatchDeliveryPreview";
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
    if (!approved || !(actor.isAdmin || actor.isReviewer || actor.id === approved.userId)) return reviewJson({ message: "交付文件不存在" }, 404);
    const original = approved.status === "completed" || actor.id !== approved.userId;
    return await respondWithDispatchEffect(approved.effectKey, original, request.nextUrl.searchParams.get("download") === "1", Number(version));
  } catch (error) { return reviewError(error); }
}
