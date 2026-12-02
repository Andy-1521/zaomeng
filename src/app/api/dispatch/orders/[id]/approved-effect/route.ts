import { NextRequest, NextResponse } from "next/server";
import { getDispatchActor } from "@/lib/dispatchActor";
import { getAliyunOSSDownloadUrl, getAliyunOSSUrl } from "@/lib/aliyunOSS";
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
    const extension = approved.effectKey.split(".").at(-1);
    const target = request.nextUrl.searchParams.get("download") === "1"
      ? await getAliyunOSSDownloadUrl(approved.effectKey, `交付效果图-v${Number(version) + 1}.${extension}`, 600)
      : await getAliyunOSSUrl(approved.effectKey, 600);
    return NextResponse.redirect(target, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return reviewError(error); }
}
