import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { uploadToAliyunOSS } from "@/lib/aliyunOSS";
import { listPreviewDispatchOrders } from "@/lib/localPreviewDispatchOrders";
import { getDispatchActor } from "@/lib/dispatchActor";
import { canDeliverDispatchOrders } from "@/lib/dispatchPermissions";
import { isImageOnly } from "@/lib/dispatchTemplates";
import { readDispatchPsd, ReviewInputError } from "@/lib/dispatchReviewFiles";
import { isDispatchTransitionAllowed } from "@/lib/dispatchTransitions";
import { getDb } from "@/storage/database/client";
import { automationJobs } from "@/storage/database/shared/dispatchAutomationSchema";
import { dispatchOrders } from "@/storage/database/shared/schema";

async function uploadOrder(id: string, preview = false) {
  if (preview) {
    const order = (await listPreviewDispatchOrders())?.find(item => item.id === id);
    return order && { ...order, jobId: null };
  }
  const [order] = await (await getDb()).select({
    status: dispatchOrders.status, designerUserId: dispatchOrders.designerUserId, designerName: dispatchOrders.designerName,
    materialTemplate: dispatchOrders.materialTemplate, jobId: automationJobs.id,
  }).from(dispatchOrders).leftJoin(automationJobs, eq(automationJobs.orderId, dispatchOrders.id))
    .where(eq(dispatchOrders.id, id)).limit(1);
  return order;
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
    if (!canDeliverDispatchOrders(actor)) return NextResponse.json({ success: false, message: "只有画师可以上传设计源文件" }, { status: 403 });
    const { id } = await context.params;
    const order = await uploadOrder(id, actor.preview);
    if (!order || !isDispatchTransitionAllowed(order, { status: order.status, designer: actor })) {
      return NextResponse.json({ success: false, message: "只有接单设计师可以上传源文件" }, { status: 403 });
    }
    if (order.status === "delivered" || order.status === "completed") {
      return NextResponse.json({ success: false, message: "订单已交付，请从售后工单提交修稿" }, { status: 409 });
    }
    if (order.status !== "in_progress") return NextResponse.json({ success: false, message: "订单状态已更新，请刷新后重试" }, { status: 409 });
    if (order.jobId !== null) return NextResponse.json({ success: false, message: "请从画师制作任务提交稿件审核" }, { status: 409 });
    if (isImageOnly(order.materialTemplate)) return NextResponse.json({success:false, message:"本单只交付成稿，无需上传 PSD"}, {status:400});
    const formData = await request.formData();
    const file = formData.get("file");
    if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".psd")) {
      return NextResponse.json({ success: false, message: "请上传 PSD 源文件" }, { status: 400 });
    }
    const buffer = await readDispatchPsd(file);
    const key = `dispatch-source/${actor.id}/${Date.now()}_${randomUUID()}.psd`;
    await uploadToAliyunOSS(buffer, key, "application/octet-stream", true);
    return NextResponse.json({ success: true, data: { key, name: file.name, size: file.size } });
  } catch (error) {
    if (error instanceof ReviewInputError) return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    console.error("[Dispatch] 上传设计师源文件失败", error);
    return NextResponse.json({ success: false, message: "源文件上传失败，请稍后重试" }, { status: 500 });
  }
}
