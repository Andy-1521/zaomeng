import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { canAccessDispatchView, canReviewDispatchOrders } from "@/lib/dispatchPermissions";
import { getDispatchActor } from "@/lib/dispatchActor";
import { readReviewPsd } from "@/lib/dispatchReviewPsd";
import { reviewError } from "@/lib/dispatchReviewApi";
import { caseTemplates, maxTemplateBytes } from "@/lib/dispatchTemplates";
import { getAliyunOSSDownloadUrl, uploadToAliyunOSS } from "@/lib/aliyunOSS";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";
import { listPreviewDispatchOrders } from "@/lib/localPreviewDispatchOrders";

export async function POST(request: NextRequest) {
  const actor = await getDispatchActor(request);
  if (!actor || !canAccessDispatchView(actor, "mine")) return NextResponse.json({ message: "需要派单用户账号" }, { status: 403 });
  try {
    const file = (await request.formData()).get("file");
    if (!(file instanceof File) || !/^.{1,150}\.psd$/i.test(file.name) || file.size < 26 || file.size > maxTemplateBytes) {
      return NextResponse.json({ message: "请选择 120 MB 内的 PSD 文件" }, { status: 400 });
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.toString("ascii", 0, 4) !== "8BPS" || bytes.readUInt16BE(4) !== 1) {
      return NextResponse.json({ message: "文件格式与 PSD 不符" }, { status: 400 });
    }
    const key = `dispatch-templates/users/${actor.id}/${randomUUID()}.psd`;
    await uploadToAliyunOSS(bytes, key, "application/octet-stream", true);
    return NextResponse.json({ key, name: file.name });
  } catch {
    return NextResponse.json({ message: "模板上传失败，请重试" }, { status: 503 });
  }
}

export async function GET(request: NextRequest) {
  const actor = await getDispatchActor(request);
  if (!actor) return NextResponse.json({ message: "请先登录" }, { status: 401 });
  const params = request.nextUrl.searchParams;
  let key: string;
  let name: string;
  const preset = caseTemplates.find(item => item.id === params.get("id"));
  const draftFile = params.get("file");
  const preview = params.get("preview") === "1";
  if (draftFile !== null) {
    if (!preview || !canAccessDispatchView(actor, "mine") || !/^[a-f0-9-]{36}\.psd$/.test(draftFile))
      return new Response(null, { status: 404 });
    key = `dispatch-templates/users/${actor.id}/${draftFile}`;
    name = draftFile;
  } else if (preset) {
    key = "dispatch-templates/catalog/" + preset.object;
    name = preset.filename;
  } else {
    const id = params.get("order");
    if (!id) return new Response(null, { status: 404 });
    const order = actor.preview ? (await listPreviewDispatchOrders())?.find(row => row.id === id) : await dispatchOrderManager.getById(id);
    const assigned = order?.designerUserId ? order.designerUserId === actor.id : actor.isDesigner && order?.designerName === actor.username;
    if (!order || !(canReviewDispatchOrders(actor) || order.userId === actor.id || (actor.isDesigner && assigned))) return new Response(null, { status: 404 });
    const template = order.materialTemplate;
    if (!template || !("key" in template)) return new Response(null, { status: 404 });
    ({ key, name } = template);
  }
  if (preview) {
    try {
      const info = await readReviewPsd(key, null);
      const image = await readReviewPsd(key, 0);
      if (Buffer.isBuffer(info) || !Buffer.isBuffer(image)) throw new Error("Invalid PSD preview");
      return new Response(new Uint8Array(image), { headers: {
        "Content-Type": "image/webp", "Cache-Control": "private, no-store",
        "X-Canvas-Width": String(info.width), "X-Canvas-Height": String(info.height),
      } });
    } catch (error) { return reviewError(error); }
  }
  return NextResponse.redirect(await getAliyunOSSDownloadUrl(key, name), { headers: { "Cache-Control": "private, no-store" } });
}
