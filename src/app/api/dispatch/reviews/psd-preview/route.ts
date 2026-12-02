import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { validReviewKey } from "@/lib/dispatchReviewFiles";
import { readReviewPsd } from "@/lib/dispatchReviewPsd";
import { getDb } from "@/storage/database/client";
import { automationDrafts, automationJobs } from "@/storage/database/shared/dispatchAutomationSchema";

const integer = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());
export async function GET(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor || !(actor.isAdmin || actor.isReviewer)) return reviewJson({ message: "当前账号没有审稿权限" }, 403);
    const params = request.nextUrl.searchParams;
    const jobId = z.uuid().parse(params.get("jobId"));
    const version = integer.parse(params.get("version"));
    const layer = integer.nullable().parse(params.get("layer"));
    const db = await getDb();
    const [draft] = await db.select({ key: automationDrafts.psdKey }).from(automationDrafts)
      .where(and(eq(automationDrafts.jobId, jobId),eq(automationDrafts.version, version))).limit(1);
    let key = draft?.key;
    if (!key) {
      const [job] = await db.select({ version: automationJobs.version, status: automationJobs.status, key: automationJobs.psdKey })
        .from(automationJobs).where(eq(automationJobs.id, jobId)).limit(1);
      if (!job?.key) return reviewJson({ message: "当前稿件暂无 PSD" }, 404);
      if (job.version !== version || !["review","approved"].includes(job.status))
        return reviewJson({ message: "该版本的 PSD 尚未留档" }, 409);
      key = job.key;
    }
    if (!validReviewKey(jobId,"psd",key)) return reviewJson({ message: "稿件文件无效" }, 404);
    const data = await readReviewPsd(key, layer);
    if (!Buffer.isBuffer(data)) return reviewJson(data);
    return new Response(new Uint8Array(data), { headers: {
      "Content-Type": "image/webp", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    } });
  } catch (error) { return reviewError(error); }
}
