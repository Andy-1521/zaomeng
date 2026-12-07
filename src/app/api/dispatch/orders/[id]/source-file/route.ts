import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { uploadToAliyunOSS } from "@/lib/aliyunOSS";
import { getCookieUser } from "@/lib/serverAuth";
import { readDevPreviewUserById } from "@/lib/devPreviewUser";
import { isLocalDispatchPreviewRequest, listPreviewDispatchOrders } from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";
import { userManager } from "@/storage/database";
import { getDispatchActor } from "@/lib/dispatchActor";
import { canDeliverDispatchOrders } from "@/lib/dispatchPermissions";

import { isAfterSaleDelivery } from "@/lib/dispatchAfterSale";
import { canDeliverDispatchOrder } from "@/lib/dispatchTransitions";

const MAX_PSD_BYTES = 120 * 1024 * 1024;

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const actor = getCookieUser(request);
  if (!actor?.id) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  let actorRole;
  try {
    actorRole = await getDispatchActor(request);
  } catch (error) {
    console.error("[Dispatch] 读取源文件上传权限失败", error);
    return NextResponse.json({ success: false, message: "源文件上传失败，请稍后重试" }, { status: 500 });
  }
  if (!actorRole || !canDeliverDispatchOrders(actorRole)) return NextResponse.json({ success: false, message: "只有画师可以上传设计源文件" }, { status: 403 });
  const { id } = await context.params;
  try {
    let username = actor.username || "";
    let order = null;
    try {
      const [databaseUser, databaseOrder] = await Promise.all([
        userManager.getUserById(actor.id),
        dispatchOrderManager.getById(id),
      ]);
      username = databaseUser?.username || username;
      order = databaseOrder;
    } catch (error) {
      if (!isDatabaseUnavailable(error) || !isLocalDispatchPreviewRequest(request.nextUrl)) throw error;
      const previewUser = await readDevPreviewUserById(actor.id, true);
      username = previewUser?.username || username;
      order = (await listPreviewDispatchOrders())?.find((item) => item.id === id) || null;
    }
    if (!order || !canDeliverDispatchOrder(order, { id: actor.id, username }, await isAfterSaleDelivery(order, actorRole.preview))) {
      return NextResponse.json({ success: false, message: "只有接单设计师可以上传源文件" }, { status: 403 });
    }

    const formData = await request.formData();
    const file = formData.get("file");
    if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".psd")) {
      return NextResponse.json({ success: false, message: "请上传 PSD 源文件" }, { status: 400 });
    }
    if (file.size < 12 || file.size > MAX_PSD_BYTES) {
      return NextResponse.json({ success: false, message: "PSD 文件需小于 120MB" }, { status: 400 });
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    if (buffer.toString("ascii", 0, 4) !== "8BPS" || buffer.readUInt16BE(4) !== 1) {
      return NextResponse.json({ success: false, message: "PSD 文件格式无效" }, { status: 400 });
    }
    const key = `dispatch-source/${actor.id}/${Date.now()}_${randomUUID()}.psd`;
    await uploadToAliyunOSS(buffer, key, "application/octet-stream", true);
    return NextResponse.json({ success: true, data: { key, name: file.name, size: file.size } });
  } catch (error) {
    console.error("[Dispatch] 上传设计师源文件失败", error);
    return NextResponse.json({ success: false, message: "源文件上传失败，请稍后重试" }, { status: 500 });
  }
}
