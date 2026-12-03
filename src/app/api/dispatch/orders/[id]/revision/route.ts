import { NextRequest, NextResponse } from "next/server";
import { getDispatchActor } from "@/lib/dispatchActor";
import { getAliyunOSSDownloadUrl, getAliyunOSSKeyFromUrl, getAliyunOSSUrl, isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";
import { DISPATCH_REVISION_PSD_FOLDER, isRevisionPsd, normalizeDispatchRevisionSubmission } from "@/lib/dispatchRevision";
import { RevisionAccessError } from "@/lib/dispatchRevisionConversation";
import { previewRevisionConversation } from "@/lib/localPreviewRevisionMessages";
import { databaseRevisionConversation } from "@/storage/database/dispatchRevisionManager";

type Context = { params: Promise<{ id: string }> };

async function refreshExpiredImage(url: string): Promise<string> {
  const key = getAliyunOSSKeyFromUrl(url);
  if (!key || !/^(?:dispatch-comparisons|uploads\/support-feedback)\/.+\.(?:png|jpe?g|webp|gif)$/i.test(key)) return url;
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
      const body = await request.json().catch(() => null);
      try {
        submission = normalizeDispatchRevisionSubmission(body, actor.id, isConfiguredAliyunOSSUrl);
      } catch (error) {
        throw new RevisionAccessError(400, error instanceof Error ? error.message : "提交内容无效");
      }
    }
    const data = actor.preview
      ? await previewRevisionConversation(id, actor, submission)
      : await databaseRevisionConversation(id, actor, submission);
    await Promise.all([
      ...data.timeline.map(async event => {
        if (event.kind === "delivery" && event.image) event.image = await refreshExpiredImage(event.image);
      }),
      ...data.messages.flatMap(message => message.attachments.map(async image => {
        const key = isRevisionPsd(image) && getAliyunOSSKeyFromUrl(image.url, true);
        image.url = key && key.startsWith(DISPATCH_REVISION_PSD_FOLDER + "/")
          ? await getAliyunOSSDownloadUrl(key, image.name, 1800)
          : await refreshExpiredImage(image.url);
      })),
    ]);
    return NextResponse.json({ success: true, data }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof RevisionAccessError) {
      return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    }
    console.error("[Dispatch] 处理售后对话失败", error);
    return NextResponse.json({ success: false, message: "处理售后对话失败，请稍后重试" }, { status: 500 });
  }
}

export const GET = handleConversation;
export const POST = handleConversation;
