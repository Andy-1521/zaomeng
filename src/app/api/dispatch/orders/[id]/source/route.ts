import { NextRequest, NextResponse } from "next/server";
import { getCookieUserId } from "@/lib/serverAuth";
import { getAliyunOSSDownloadUrl } from "@/lib/aliyunOSS";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";
import { isLocalDispatchPreviewRequest, listPreviewDispatchOrders } from "@/lib/localPreviewDispatchOrders";

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const userId = getCookieUserId(request);
  if (!userId) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  const { id } = await context.params;
  try {
    const order = await dispatchOrderManager.getById(id);
    if (!order || order.userId !== userId) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
    if (order.status !== "completed" || !order.sourceFileKey) {
      return NextResponse.json({ success: false, message: "确认收货后即可下载源文件" }, { status: 403 });
    }
    return NextResponse.redirect(await getAliyunOSSDownloadUrl(order.sourceFileKey, `${order.title}.psd`, 10 * 60));
  } catch (error) {
    if (isDatabaseUnavailable(error) && isLocalDispatchPreviewRequest(request.nextUrl)) {
      const order = (await listPreviewDispatchOrders(userId) || []).find((item) => item.id === id);
      if (!order) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
      if (order.status !== "completed" || !order.sourceFileKey) return NextResponse.json({ success: false, message: "确认收货后即可下载源文件" }, { status: 403 });
      return NextResponse.redirect(await getAliyunOSSDownloadUrl(order.sourceFileKey, `${order.title}.psd`, 10 * 60));
    }
    console.error("[Dispatch] 源文件下载授权失败", error);
    return NextResponse.json({ success: false, message: "源文件暂时无法下载" }, { status: 500 });
  }
}
