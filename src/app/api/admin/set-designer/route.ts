import { NextRequest, NextResponse } from "next/server";
import { getCookieUserId } from "@/lib/serverAuth";
import { isLocalDispatchPreviewRequest } from "@/lib/localPreviewDispatchOrders";
import { readDevPreviewUserById, updateDevPreviewUser } from "@/lib/devPreviewUser";
import { userManager } from "@/storage/database/userManager";

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

export async function POST(request: NextRequest) {
  const actorId = getCookieUserId(request);
  if (!actorId) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });

  if (request.headers.get("sec-fetch-site") === "cross-site") return NextResponse.json({ success: false, message: "无权限执行此操作" }, { status: 403 });

  const body = await request.json().catch(() => ({})) as { targetUserId?: unknown; isDesigner?: unknown };
  if (typeof body.targetUserId !== "string" || !body.targetUserId.trim() || typeof body.isDesigner !== "boolean") {
    return NextResponse.json({ success: false, message: "参数错误" }, { status: 400 });
  }

  try {
    const admin = await userManager.getUserById(actorId);
    if (!admin?.isActive || !admin.isAdmin) return NextResponse.json({ success: false, message: "无权限执行此操作" }, { status: 403 });
    const target = await userManager.getUserById(body.targetUserId);
    if (!target) return NextResponse.json({ success: false, message: "目标用户不存在" }, { status: 404 });
    const updated = await userManager.updateUser(target.id, { isDesigner: body.isDesigner });
    if (!updated) return NextResponse.json({ success: false, message: "更新失败" }, { status: 500 });
    console.log(`[Admin] ${admin.username}(${admin.id}) ${body.isDesigner ? "设置" : "取消"} ${target.username}(${target.id}) 的画师身份`);
    return NextResponse.json({ success: true, message: body.isDesigner ? "已设置为画师" : "已取消画师身份", data: { id: updated.id, isReviewer: updated.isReviewer, isDesigner: updated.isDesigner } });
  } catch (error) {
    if (isDatabaseUnavailable(error) && isLocalDispatchPreviewRequest(request.nextUrl)) {
      const admin = await readDevPreviewUserById(actorId, true);
      if (!admin?.isAdmin) return NextResponse.json({ success: false, message: "无权限执行此操作" }, { status: 403 });
      const target = await readDevPreviewUserById(body.targetUserId, true);
      if (!target) return NextResponse.json({ success: false, message: "本地预览账号不存在" }, { status: 404 });
      try {
        const updated = await updateDevPreviewUser(target.id, { isDesigner: body.isDesigner });
        return NextResponse.json({ success: true, message: body.isDesigner ? "已设置为画师" : "已取消画师身份", data: { id: updated.id, isReviewer: updated.isReviewer, isDesigner: updated.isDesigner }, preview: true });
      } catch {
        return NextResponse.json({ success: false, message: "更新失败" }, { status: 500 });
      }
    }
    console.error("[Admin] 设置画师身份失败", error);
    return NextResponse.json({ success: false, message: "操作失败，请稍后重试" }, { status: 500 });
  }
}
