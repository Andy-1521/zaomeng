import { after, NextRequest, NextResponse } from "next/server";
import { eq } from 'drizzle-orm';
import { dispatchOrders } from '@/storage/database/shared/schema';
import { cancellationPending } from '@/lib/dispatchCancellation';
import { deliveryImageUrl, respondWithDispatchEffect, dispatchPreviewResponse } from "@/lib/dispatchDeliveryPreview";
import { respondWithPsdPreview } from "@/lib/dispatchReviewPsd";
import { buildAttachmentContentDisposition } from "@/lib/contentDisposition";
import { getMarketPreviewImage } from "@/lib/marketPreviewImage";
import { getDispatchActor } from "@/lib/dispatchActor";
import { getAliyunOSSDownloadUrl, getAliyunOSSKeyFromUrl, getAliyunOSSUrl, isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";
import { DISPATCH_REVISION_PSD_FOLDER, DISPATCH_REVISION_UPLOAD_FOLDER, isRevisionPsd, normalizeDispatchRevisionSubmission } from "@/lib/dispatchRevision";
import { DispatchAutomationError } from "@/lib/dispatchAutomationError";
import { RevisionAccessError } from "@/lib/dispatchRevisionConversation";
import type { ReviewBuyerMessage } from '@/lib/dispatchTicketMessages';
import { previewRevisionConversation } from "@/lib/localPreviewRevisionMessages";
import { answerServiceQuestion, databaseRevisionConversation } from "@/storage/database/dispatchRevisionManager";
import { dispatchPlannedRepair } from '@/storage/database/dispatchAfterSaleWork';
import { getDb } from '@/storage/database/client';
import { setReception } from '@/storage/database/dispatchReception';
import { latestOrderBuyerNote, latestTicketBuyerMessage } from '@/storage/database/dispatchAutomation';

type Context = { params: Promise<{ id: string }> };

function deferService(run:()=>Promise<unknown>,action:string) {
  // The buyer message is already committed. On any failure it stays in the staff inbox.
  try {
    after(async () => {
      await new Promise(resolve => setTimeout(resolve,3000));
      try { await run(); }
      catch (error) {
        if ((error instanceof RevisionAccessError || error instanceof DispatchAutomationError) && [403,404,409].includes(error.status)) return;
        console.warn(`[Dispatch] ${action}未完成，保留人工待处理`);
      }
    });
  } catch { console.warn(`[Dispatch] 未安排${action}，保留人工待处理`); }
}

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
      if (body?.action==='reception') {
        if (!actor.isAdmin || actor.preview || typeof body.human!=='boolean' || typeof body.revision!=='string')
          throw new RevisionAccessError(403,'仅管理员可切换接待方式');
        await setReception(id,actor.id,body.human,body.revision,body.minutes);
        return NextResponse.json({success:true});
      }
      try {
        submission = normalizeDispatchRevisionSubmission(body, actor.id, isConfiguredAliyunOSSUrl);
      } catch (error) {
        throw new RevisionAccessError(400, error instanceof Error ? error.message : "提交内容无效");
      }
    }
    const messageId = request.nextUrl.searchParams.get("attachment");
    // Staff may also be the buyer. Only the review panel reads in the staff role.
    const reviewRead = request.method === 'GET' && messageId === null && request.nextUrl.searchParams.get('review') === '1';
    const progressRead = request.method === 'GET' && messageId === null && !reviewRead && request.nextUrl.searchParams.get('progress') === '1';
    // An open review can outlive an inbox notification. Compare against the same
    // message used at approval, without rebuilding the entire chat and delivery history.
    const known = reviewRead && !actor.preview && request.headers.get('x-review-brief')?.match(/^(0|[1-9]\d{0,8}):([a-zA-Z0-9-]{0,64})$/);
    if (known) {
      if (!actor.isAdmin) throw new RevisionAccessError(403,'没有审稿权限');
      const ticket = Number(known[1]);
      const db = await getDb();
      const [latest,[order]] = await Promise.all([
        ticket ? latestTicketBuyerMessage(db,id,ticket) : latestOrderBuyerNote(db,id),
        db.select({hold:dispatchOrders.interventionMessageId, history:dispatchOrders.cancellationHistory})
          .from(dispatchOrders).where(eq(dispatchOrders.id,id)).limit(1),
      ]);
      if (!order) throw new RevisionAccessError(404,'派单不存在');
      if ((latest || !ticket) && (latest ?? '') === known[2]) {
        const held = !!order.hold || cancellationPending(order.history);
        return NextResponse.json({success:true,unchanged:true,...(held && {intervention:true})},{headers:{'Cache-Control':'private, no-store'}});
      }
    }
    const { protectDelivery, serviceQuestion, plannedRepair, ...data } = actor.preview
      ? {...await previewRevisionConversation(id, actor, submission, reviewRead),serviceQuestion:undefined,plannedRepair:undefined}
      : await databaseRevisionConversation(id, actor, submission, reviewRead, progressRead);
    if (plannedRepair) deferService(()=>dispatchPlannedRepair(plannedRepair),'自动派修');
    else if (serviceQuestion) deferService(()=>answerServiceQuestion(serviceQuestion),'自动答复');
    if (reviewRead) {
      const messages:ReviewBuyerMessage[] = data.messages.filter(m=>m.role === 'buyer' && (!m.beforeDelivery || m.reviewNote))
        .map(({id,role,text,createdAt,beforeDelivery,reviewNote,ticketNo,quotedTicket,ticketState,attachments})=>
          ({id,role,text,createdAt,beforeDelivery,reviewNote,ticketNo,quotedTicket,ticketState,attachmentCount:attachments.length}));
      const workingTask = 'workingTask' in data ? data.workingTask : null;
      const held = ('intervention' in data && !!data.intervention) || ('cancellationPending' in data && !!data.cancellationPending);
      return NextResponse.json({success:true,data:{messages,workingTask,...(held && {intervention:true})}},{headers:{'Cache-Control':'private, no-store'}});
    }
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
