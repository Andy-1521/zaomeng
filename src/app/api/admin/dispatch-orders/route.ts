import { NextRequest, NextResponse } from "next/server";
import { getCookieUser, getCookieUserId } from "@/lib/serverAuth";
import { readDevPreviewUserById } from "@/lib/devPreviewUser";
import { isLocalDispatchPreviewRequest, listPreviewDispatchOrders, updatePreviewDispatchOrder } from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";
import { userManager } from "@/storage/database";
import { isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

async function isAdmin(request: NextRequest) {
  const userId = getCookieUserId(request);
  if (!userId) return false;
  try {
    return Boolean((await userManager.getUserById(userId))?.isAdmin);
  } catch (error) {
    if (!isDatabaseUnavailable(error) || !isLocalDispatchPreviewRequest(request.nextUrl)) throw error;
    return Boolean((await readDevPreviewUserById(userId, true))?.isAdmin || getCookieUser(request)?.isAdmin);
  }
}

export async function GET(request: NextRequest) {
  try {
    if (!await isAdmin(request)) return NextResponse.json({ success: false, message: "无权限访问" }, { status: 403 });
    const status = request.nextUrl.searchParams.get("status") || "all";
    const data = await dispatchOrderManager.list({ status: status as never, limit: 200 });
    return NextResponse.json({ success: true, data });
  } catch (error) {
    if (isDatabaseUnavailable(error) && isLocalDispatchPreviewRequest(request.nextUrl)) {
      return NextResponse.json({ success: true, data: await listPreviewDispatchOrders() || [], preview: true });
    }
    console.error("[Dispatch] 管理后台读取派单失败", error);
    return NextResponse.json({ success: false, message: "派单大厅暂时无法加载" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  if (!await isAdmin(request)) return NextResponse.json({ success: false, message: "无权限操作" }, { status: 403 });
  return NextResponse.json({ success: false, message: "派单由设计师在接单大厅自主接取和提交交付" }, { status: 409 });
}
