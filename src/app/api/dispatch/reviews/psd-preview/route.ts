import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { validReviewKey } from "@/lib/dispatchReviewFiles";
import { readReviewPsd } from "@/lib/dispatchReviewPsd";
import { getDb } from "@/storage/database/client";
import { automationJobs } from "@/storage/database/shared/dispatchAutomationSchema";

const integer = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());
export async function GET(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin) return reviewJson({ message: "当前账号没有审稿权限" }, 403);
    const params = request.nextUrl.searchParams;
    const jobId = z.uuid().parse(params.get("jobId"));
    const version = integer.parse(params.get("version"));
    const layer = integer.nullable().parse(params.get("layer"));
    const db = await getDb();
    const [job] = await db.select({ version: automationJobs.version, key: automationJobs.psdKey })
      .from(automationJobs).where(eq(automationJobs.id, jobId)).limit(1);
    if (!job?.key || !validReviewKey(jobId, "psd", job.key)) return reviewJson({ message: "当前稿件暂无 PSD" }, 404);
    if (job.version !== version) return reviewJson({ message: "稿件版本已更新，请刷新审稿队列" }, 409);
    const data = await readReviewPsd(job.key, layer);
    if (!Buffer.isBuffer(data)) return reviewJson(data);
    return new Response(new Uint8Array(data), { headers: {
      "Content-Type": "image/webp", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    } });
  } catch (error) { return reviewError(error); }
}
