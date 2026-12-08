import type { NextRequest } from "next/server";
import { z } from "zod";
import { getAliyunOSSUrl } from "@/lib/aliyunOSS";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { validReviewKey } from "@/lib/dispatchReviewFiles";
import { mayReviewOrder } from "@/lib/dispatchReviewer";
import { MAX_DISPATCH_REVISION_ATTACHMENT_SIZE } from "@/lib/dispatchRevision";
import { getImageContentType, readLimitedResponseBuffer } from "@/lib/safeRemoteImage";
import { dispatchAutomation } from "@/storage/database/dispatchAutomation";

const nonNegativeInteger = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative());
const query = z.strictObject({
  job: z.uuid(), source: z.enum(["draft", "issue"]), version: nonNegativeInteger, index: nonNegativeInteger,
});

const tooLarge = () => reviewJson({ message: "问题截图超过订单沟通的 8MB 附件限制" }, 413);

export async function GET(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor) return reviewJson({ message: "请先登录" }, 401);
    if (!(actor.isAdmin || actor.isReviewer)) return reviewJson({ message: "需要审稿权限" }, 403);
    const { job, version, source, index } = query.parse(Object.fromEntries(request.nextUrl.searchParams));
    const row = await dispatchAutomation.get(job, true);
    if (!row) return reviewJson({ message: "未找到该稿件" }, 404);
    if (!mayReviewOrder(row, actor)) return reviewJson({ message: "请先接手此订单的审核" }, 403);
    if (row.version !== version || row.status !== (source === "draft" ? "review" : "failed"))
      return reviewJson({ message: "稿件已更新，请刷新后重试" }, 409);

    // Index into the same lists visible to the reviewer, including points that only have text.
    let key: unknown;
    if (source === "draft") {
      const snapshots = await dispatchAutomation.draftHistory([job]);
      const snapshot = snapshots.find(({ draft }) => draft.jobId === job && draft.version === version);
      const points = snapshot?.draft.checks?.reviewPoints;
      if (Array.isArray(points))
        key = points.slice(0, 8).filter(point => point && typeof point.text === "string")[index]?.key;
    } else {
      key = row.issue?.images.filter(image => validReviewKey(job, "comparison", image.key))[index]?.key;
    }
    if (typeof key !== "string" || !validReviewKey(job, "comparison", key))
      return reviewJson({ message: "该问题没有可用的截图" }, 404);

    const response = await fetch(await getAliyunOSSUrl(key, 60), {
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return reviewJson({ message: "暂时无法读取问题截图" }, response.status === 404 ? 404 : 502);
    }
    if (Number(response.headers.get("Content-Length")) > MAX_DISPATCH_REVISION_ATTACHMENT_SIZE) {
      await response.body?.cancel();
      return tooLarge();
    }
    const bytes = await readLimitedResponseBuffer(response, MAX_DISPATCH_REVISION_ATTACHMENT_SIZE);
    if (!bytes.length) return reviewJson({ message: "问题截图文件为空" }, 502);
    return new Response(new Uint8Array(bytes), { headers: {
      "Content-Type": getImageContentType(key.split(".").at(-1)!),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    } });
  } catch (error) {
    if (error instanceof Error && error.message.includes("图片文件过大")) return tooLarge();
    return reviewError(error);
  }
}
