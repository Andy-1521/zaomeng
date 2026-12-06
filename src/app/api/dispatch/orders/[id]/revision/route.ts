import { NextRequest, NextResponse } from "next/server";
import { deliveryImageUrl, respondWithDispatchEffect, dispatchPreviewResponse } from "@/lib/dispatchDeliveryPreview";
import { respondWithPsdPreview } from "@/lib/dispatchReviewPsd";
import { buildAttachmentContentDisposition } from "@/lib/contentDisposition";
import { getMarketPreviewImage } from "@/lib/marketPreviewImage";
import { getDispatchActor } from "@/lib/dispatchActor";
import { getAliyunOSSDownloadUrl, getAliyunOSSKeyFromUrl, getAliyunOSSUrl, isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";
import { DISPATCH_REVISION_PSD_FOLDER, DISPATCH_REVISION_UPLOAD_FOLDER, isRevisionPsd, normalizeDispatchRevisionSubmission } from "@/lib/dispatchRevision";
import { DispatchAutomationError } from "@/lib/dispatchAutomationError";
import { RevisionAccessError } from "@/lib/dispatchRevisionConversation";
import { previewRevisionConversation } from "@/lib/localPreviewRevisionMessages";
import { databaseRevisionConversation } from "@/storage/database/dispatchRevisionManager";

type Context = { params: Promise<{ id: string }> };

async function refreshExpiredImage(url: string): Promise<string> {
  const key = getAliyunOSSKeyFromUrl(url);
  if (!key || !/^uploads\/support-feedback\/.+\.(?:png|jpe?g|webp|gif)$/i.test(key)) return url;
  const expires = Number(new URL(url).searchParams.get("Expires") || 0);
  if (expires > Date.now() / 1000 + 60) return url;
  // Keep the returned URL stable across chat polling until the next hour.
  const seconds = 7200 - Math.floor(Date.now() / 1000) % 3600;
  return getAliyunOSSUrl(key, seconds);
}

async function handleConversation(request: NextRequest, context: Context) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor) return NextResponse.json({ success: false, message: "请先登录" }, { status: 401 });
    const { id } = await context.params;
    let submission;
    if (request.method === "POST") {
      if (request.headers.get("sec-fetch-site")==="cross-site") throw new RevisionAccessError(403,"请在站内操作");
      const body = await request.json().catch(() => null);
      try {
        submission = normalizeDispatchRevisionSubmission(body, actor.id, isConfiguredAliyunOSSUrl);
      } catch (error) {
        throw new RevisionAccessError(400, error instanceof Error ? error.message : "提交内容无效");
      }
    }
    const { protectDelivery, ...data } = actor.preview
      ? await previewRevisionConversation(id, actor, submission)
      : await databaseRevisionConversation(id, actor, submission);
    const messageId = request.nextUrl.searchParams.get("attachment");
    if (request.method === "GET" && messageId !== null) {
      const index = request.nextUrl.searchParams.get("index") ?? "";
      const message = data.messages.find(row => row.id === messageId && row.role !== "buyer");
      const file = /^\d{1,2}$/.test(index) && message?.attachments[Number(index)];
      if (!file) throw new RevisionAccessError(404, "附件不存在");
      const psd = isRevisionPsd(file);
      const key = getAliyunOSSKeyFromUrl(file.url, psd);
      const imageType = key?.startsWith(DISPATCH_REVISION_UPLOAD_FOLDER + "/") && /\.(png|jpe?g|gif|webp)$/i.exec(key)?.[1].toLowerCase();
      if (!protectDelivery && key && (psd && key.startsWith(DISPATCH_REVISION_PSD_FOLDER + "/") || imageType)) {
        // Stream the original through the authorized thread so uploader IDs in object keys stay private.
        const source = await fetch(await getAliyunOSSUrl(key,120), {cache:"no-store",redirect:"error",signal:AbortSignal.timeout(120_000)});
        if (!source.ok) throw new RevisionAccessError(502,"附件暂时无法读取");
        const headers = new Headers({"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff",
          "Content-Type":psd ? "application/octet-stream" : "image/" + (imageType === "jpg" ? "jpeg" : imageType)});
        if (psd) headers.set("Content-Disposition", buildAttachmentContentDisposition(file.name));
        return new Response(source.body,{headers});
      }
      if (psd) {
        if (!key?.startsWith(DISPATCH_REVISION_PSD_FOLDER + "/")) throw new RevisionAccessError(404, "附件不存在");
        return await respondWithPsdPreview(key, new URLSearchParams({layer:"0"}), true);
      }
      if (key) return await respondWithDispatchEffect(key, false, false, 0);
      return dispatchPreviewResponse(await getMarketPreviewImage(file.url, "image", messageId, !!actor.preview, undefined, "dispatch"));
    }
    for (const event of data.timeline) {
      if (event.kind === "delivery" && event.image) event.image = deliveryImageUrl(id, event.version, event.image);
    }
    await Promise.all(data.messages.flatMap(message => message.attachments.map(async (image, index) => {
        if (message.role !== "buyer" && (protectDelivery || !actor.isAdmin && message.role === "admin" &&
          getAliyunOSSKeyFromUrl(image.url, true))) {
          if (!protectDelivery && isRevisionPsd(image)) image.kind = "psd";
          image.url = "/api/dispatch/orders/" + encodeURIComponent(id) + "/revision?" +
            new URLSearchParams({ attachment: message.id, index: String(index) });
          return;
        }
        const key = isRevisionPsd(image) && getAliyunOSSKeyFromUrl(image.url, true);
        image.url = key && key.startsWith(DISPATCH_REVISION_PSD_FOLDER + "/")
          ? await getAliyunOSSDownloadUrl(key, image.name, 1800)
          : await refreshExpiredImage(image.url);
      })));
    return NextResponse.json({ success: true, data }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof RevisionAccessError || error instanceof DispatchAutomationError) {
      return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    }
    console.error("[Dispatch] 处理售后对话失败", error);
    return NextResponse.json({ success: false, message: "处理售后对话失败，请稍后重试" }, { status: 500 });
  }
}

export const GET = handleConversation;
export const POST = handleConversation;
