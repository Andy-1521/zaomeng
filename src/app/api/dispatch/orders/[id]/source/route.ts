import { NextRequest, NextResponse } from "next/server";
import { getAliyunOSSDownloadUrl } from "@/lib/aliyunOSS";
import { getDispatchActor } from "@/lib/dispatchActor";
import { dispatchDeliveryAccess } from "@/lib/dispatchPermissions";
import { listPreviewDispatchOrders } from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
    const { id } = await context.params;
    const order = actor.preview
      ? (await listPreviewDispatchOrders())?.find(item => item.id === id)
      : await dispatchOrderManager.getById(id);
    if (order?.userId === actor.id && order.status !== "completed")
      return NextResponse.json({ success:false, message:"确认收货后即可下载源文件" },{status:403});
    const access = order && dispatchDeliveryAccess(order, actor);
    if (!access || !order?.sourceFileKey) return NextResponse.json({ success: false, message: "暂无已交付的 PSD" }, { status: 404 });
    return NextResponse.redirect(await getAliyunOSSDownloadUrl(order.sourceFileKey, order.title + ".psd", 600), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    console.error("[Dispatch] 源文件下载授权失败", error);
    return NextResponse.json({ success: false, message: "源文件暂时无法下载" }, { status: 500 });
  }
}
