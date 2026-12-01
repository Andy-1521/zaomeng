import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { uploadToAliyunOSS } from "@/lib/aliyunOSS";
import { getCookieUser, getCookieUserId } from "@/lib/serverAuth";
import { readDevPreviewUserById } from "@/lib/devPreviewUser";
import { isLocalDispatchPreviewRequest, listPreviewDispatchOrders } from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";
import { userManager } from "@/storage/database";

const MAX_PSD_BYTES = 120 * 1024 * 1024;

function isDatabaseUnavailable(error: unknown) {
  const message = [error instanceof Error ? error.message : "", error instanceof Error && error.cause instanceof Error ? error.cause.message : ""].join(" ");
  return /ECONNREFUSED|ETIMEDOUT|connect |缺少 MYSQL_URL/i.test(message);
}

export async function POST(request: NextRequest) {
  const cookieUser = getCookieUser(request);
  const userId = getCookieUserId(request);
  if (!userId) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
  try {
    let admin = false;
    let username = cookieUser?.username || "";
    try {
      const databaseUser = await userManager.getUserById(userId);
      admin = Boolean(databaseUser?.isAdmin);
      username = databaseUser?.username || username;
    } catch (error) {
      if (!isDatabaseUnavailable(error) || !isLocalDispatchPreviewRequest(request.nextUrl)) throw error;
      const previewUser = await readDevPreviewUserById(userId, true);
      admin = Boolean(previewUser?.isAdmin);
      username = previewUser?.username || username;
    }

    const formData = await request.formData();
    const file = formData.get("file");
    const orderId = typeof formData.get("orderId") === "string" ? String(formData.get("orderId")).trim() : "";
    if (!orderId && !admin) return NextResponse.json({ success: false, message: "缺少派单编号" }, { status: 400 });
    if (orderId && !admin) {
      let order = null;
      try {
        order = await dispatchOrderManager.getById(orderId);
      } catch (error) {
        if (!isDatabaseUnavailable(error) || !isLocalDispatchPreviewRequest(request.nextUrl)) throw error;
        order = (await listPreviewDispatchOrders())?.find((item) => item.id === orderId) || null;
      }
      if (!order || order.designerName !== username) return NextResponse.json({ success: false, message: "只有接单设计师可以上传源文件" }, { status: 403 });
    }
    if (!admin && !username) return NextResponse.json({ success: false, message: "无权限上传源文件" }, { status: 403 });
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
    const key = `dispatch-source/${userId}/${Date.now()}_${randomUUID()}.psd`;
    await uploadToAliyunOSS(buffer, key, "application/octet-stream");
    return NextResponse.json({ success: true, data: { key, name: file.name, size: file.size } });
  } catch (error) {
    console.error("[Dispatch] 上传源文件失败", error);
    return NextResponse.json({ success: false, message: "源文件上传失败，请稍后重试" }, { status: 500 });
  }
}
