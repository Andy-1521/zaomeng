import { NextRequest, NextResponse } from "next/server";
import { getCookieUserId } from "@/lib/serverAuth";
import { readDevPreviewUserById } from "@/lib/devPreviewUser";
import { createDevPreviewSupportTicket } from "@/lib/devPreviewSupportTickets";
import { isLocalDispatchPreviewRequest, listPreviewDispatchOrders } from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";
import { supportTicketManager } from "@/storage/database/supportTicketManager";

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const userId = getCookieUserId(request);
  if (!userId) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  const { id } = await context.params;
  const body = await request.json().catch(() => ({})) as { description?: unknown };
  const description = typeof body.description === "string" ? body.description.trim().slice(0, 3000) : "";
  if (description.length < 8) return NextResponse.json({ success: false, message: "请补充具体的修改内容" }, { status: 400 });

  try {
    const order = await dispatchOrderManager.getById(id);
    if (!order || order.userId !== userId) return NextResponse.json({ success: false, message: "派单不存在" }, { status: 404 });
    if (order.status !== "delivered") return NextResponse.json({ success: false, message: "交付完成后才能申请修改" }, { status: 409 });
    const ticket = await supportTicketManager.createTicket({
      userId,
      type: "other",
      title: `派单修改申请：${order.title}`,
      description,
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
        if (order.status !== "delivered") return NextResponse.json({ success: false, message: "交付完成后才能申请修改" }, { status: 409 });
        const ticket = await createDevPreviewSupportTicket({
          userId,
          username: previewUser?.username,
          userEmail: previewUser?.email,
          type: "other",
          title: `派单修改申请：${order.title}`,
          description,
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
