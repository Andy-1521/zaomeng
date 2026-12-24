import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getDispatchActor } from "@/lib/dispatchActor";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { validReviewKey } from "@/lib/dispatchReviewFiles";
import { respondWithPsdPreview } from "@/lib/dispatchReviewPsd";
import { reviewTemplate } from "@/lib/dispatchTemplates";
import { getDb } from "@/storage/database/client";
import { automationDrafts, automationJobs } from "@/storage/database/shared/dispatchAutomationSchema";
import { dispatchOrders } from "@/storage/database/shared/schema";

const integer = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());
export async function GET(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor || !(actor.isAdmin || actor.isReviewer)) return reviewJson({ message: "当前账号没有审稿权限" }, 403);
    const params = request.nextUrl.searchParams;
    const jobId = z.uuid().parse(params.get("jobId"));
    const version = integer.parse(params.get("version"));
    const db = await getDb();
    if (params.has('template')) {
      const kind = z.enum(['custom','preset']).parse(params.get('template'));
      const [order] = await db.select({ version:automationJobs.version, owner:dispatchOrders.userId,
        material:dispatchOrders.material, selection:dispatchOrders.materialTemplate })
        .from(automationJobs).innerJoin(dispatchOrders, eq(dispatchOrders.id, automationJobs.orderId))
        .where(eq(automationJobs.id, jobId)).limit(1);
      if (!order) return reviewJson({ message: '订单不存在' }, 404);
      const template = reviewTemplate(order.material,order.selection);
      if (order.version !== version || template?.kind !== kind)
        return reviewJson({ message: '订单已更新，请重新打开审稿' }, 409);
      if (template.kind === 'custom') {
        const prefix = `dispatch-templates/users/${order.owner}/`;
        if (!template.key.startsWith(prefix) || !/^[a-f0-9-]{36}\.psd$/.test(template.key.slice(prefix.length)))
          return reviewJson({ message: '模板文件无效' }, 404);
      }
      return await respondWithPsdPreview(template.key,params,'review');
    }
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
    return await respondWithPsdPreview(key, params, 'review');
  } catch (error) { return reviewError(error); }
}
