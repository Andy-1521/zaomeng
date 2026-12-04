import { deliveredSourceKey } from "@/lib/dispatchDeliveredSource";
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
    if (!access || !order) return NextResponse.json({ success: false, message: "暂无已交付的 PSD" }, { status: 404 });
    const version = request.nextUrl.searchParams.get("version");
    if (version !== null && !/^\d{1,9}$/.test(version)) return NextResponse.json({message:"交付版本无效"},{status:400});
    const key = await deliveredSourceKey(order,version,!!actor.preview);
    if (!key) return NextResponse.json({message:"这版交付没有 PSD 文件"},{status:404});
    return NextResponse.redirect(await getAliyunOSSDownloadUrl(key, order.title + (version === null ? "" : "-V"+(Number(version)+1)) + ".psd", 600), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    console.error("[Dispatch] 源文件下载授权失败", error);
    return NextResponse.json({ success: false, message: "源文件暂时无法下载" }, { status: 500 });
  }
}
