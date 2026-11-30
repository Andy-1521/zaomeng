import { NextRequest, NextResponse } from "next/server";
import { getCookieUserId } from "@/lib/serverAuth";
import { readDevPreviewUserById } from "@/lib/devPreviewUser";
import { createDevPreviewSupportTicket } from "@/lib/devPreviewSupportTickets";
import { isLocalDispatchPreviewRequest, listPreviewDispatchOrders } from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";
import { supportTicketManager } from "@/storage/database/supportTicketManager";
import { isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";
import { normalizeDispatchRevisionSubmission } from "@/lib/dispatchRevision";

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const userId = getCookieUserId(request);
  if (!userId) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  const { id } = await context.params;
  const body = await request.json().catch(() => ({}));
  let submission;
  try {
    submission = normalizeDispatchRevisionSubmission(body, userId, isConfiguredAliyunOSSUrl);
  } catch (error) {
    return NextResponse.json({ success: false, message: error instanceof Error ? error.message : "提交内容无效" }, { status: 400 });
  }

  try {
    const order = await dispatchOrderManager.getById(id);
    if (!order || order.userId !== userId) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
    if (order.status !== "delivered") return NextResponse.json({ success: false, message: "仅待确认的订单可以申请售后工单" }, { status: 409 });
    const ticket = await supportTicketManager.createTicket({
      userId,
      type: "other",
      title: `派单售后：${order.title}`,
      description: submission.description,
      attachments: submission.attachments,
      priority: "normal",
      relatedOrderNumber: order.orderNumber,
      pageUrl: "/dispatch",
    });
    return NextResponse.json({ success: true, data: ticket });
  } catch (error) {
    if (isDatabaseUnavailable(error) && isLocalDispatchPreviewRequest(request.nextUrl)) {
      try {
        const previewUser = await readDevPreviewUserById(userId, true);
        const orders = await listPreviewDispatchOrders(userId) || [];
        const order = orders.find((item) => item.id === id);
        if (!order) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
        if (order.status !== "delivered") return NextResponse.json({ success: false, message: "仅待确认的订单可以申请售后工单" }, { status: 409 });
        const ticket = await createDevPreviewSupportTicket({
          userId,
          username: previewUser?.username,
          userEmail: previewUser?.email,
          type: "other",
          title: `派单售后：${order.title}`,
          description: submission.description,
          attachments: submission.attachments,
          priority: "normal",
          relatedOrderNumber: order.orderNumber,
          pageUrl: "/dispatch",
        });
        return NextResponse.json({ success: true, data: ticket, preview: true });
      } catch (previewError) {
        console.error("[Dispatch] 创建本地修改工单失败", previewError);
      }
    }
    console.error("[Dispatch] 创建修改工单失败", error);
    return NextResponse.json({ success: false, message: "工单提交失败，请稍后重试" }, { status: 500 });
  }
}
