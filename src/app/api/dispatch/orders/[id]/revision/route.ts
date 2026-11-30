import { NextRequest, NextResponse } from "next/server";
import { getDispatchActor } from "@/lib/dispatchActor";
import { isConfiguredAliyunOSSUrl } from "@/lib/aliyunOSS";
import { normalizeDispatchRevisionSubmission } from "@/lib/dispatchRevision";
import { RevisionAccessError } from "@/lib/dispatchRevisionConversation";
import { previewRevisionConversation } from "@/lib/localPreviewRevisionMessages";
import { databaseRevisionConversation } from "@/storage/database/dispatchRevisionManager";

type Context = { params: Promise<{ id: string }> };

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
