import { NextRequest } from "next/server";
import { z } from "zod";
import { getDispatchActor } from "@/lib/dispatchActor";
import { dispatchAutomation } from "@/storage/database/dispatchAutomation";
import { getAliyunOSSDownloadUrl, getAliyunOSSUrl, refreshAliyunOSSUrlFromUrl } from "@/lib/aliyunOSS";
import { reviewJson, reviewError } from "@/lib/dispatchReviewApi";
import { MAX_DISPATCH_REVISION_ATTACHMENTS } from "@/lib/dispatchRevision";
import { signReviewScreenshot, uploadReviewFile, ReviewInputError } from "@/lib/dispatchReviewFiles";

const pin = z.object({ jobId: z.uuid(), version: z.number().int().min(0) });
const decision = pin.extend({ action: z.enum(["approve", "revise", "retry"]), note: z.string().trim().max(2000).optional() });
export async function GET(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin) return reviewJson({ message: "需要管理员权限" }, 403);
    const id = request.nextUrl.searchParams.get("job");
    const targeted = id === null ? null : await dispatchAutomation.get(z.uuid().parse(id));
    const rows = id === null ? await dispatchAutomation.list() : targeted ? [targeted] : [];
    const history = await dispatchAutomation.reviewHistory(rows.map(row => row.jobId));
    const items = await Promise.all(rows.map(async row => {
      const [sourceImageUrl, sourceImageUrls, effectUrl, psdUrl, comparisonUrl] = await Promise.all([
        refreshAliyunOSSUrlFromUrl(row.sourceImageUrl, 1800),
        Promise.all((row.sourceImageUrls || []).map(url => refreshAliyunOSSUrlFromUrl(url, 1800))),
        row.effectKey && getAliyunOSSUrl(row.effectKey, 1800),
        row.psdKey && getAliyunOSSDownloadUrl(row.psdKey, row.title + ".psd", 1800),
        row.comparisonKey && getAliyunOSSUrl(row.comparisonKey, 1800),
      ]);
      const reviewHistory = await Promise.all((history.get(row.jobId) || []).map(async message => ({
        ...message, attachments: await Promise.all(message.attachments.map(image => signReviewScreenshot(row.jobId, image))),
      })));
      return { reviewHistory, jobId: row.jobId, orderId: row.orderId, orderNumber: row.orderNumber, title: row.title, sourceImageUrl, sourceImageUrls,
        effectUrl, psdUrl, comparisonUrl, deadline: row.deadline, material: row.material, notes: row.note, hollow: row.hollow,
        status: row.status === "failed" ? "intervention" : row.status === "approved" ? "delivered" : row.status,
        version: row.version, attempt: row.attempt, checks: row.checks, reason: row.error, revisionNote: row.revisionNote, updatedAt: row.updatedAt };
    }));
    return reviewJson({ items });
  } catch (error) { return reviewError(error); }
}

export async function POST(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin) return reviewJson({ message: "需要管理员权限" }, 403);
    if (request.headers.get("sec-fetch-site") === "cross-site") return reviewJson({ message: "请在审稿页面执行此操作" }, 403);
    if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
      const data = await request.formData();
      const { jobId, version } = pin.parse({ jobId: data.get("jobId"), version: data.has("version") ? Number(data.get("version")) : null });
      const action = z.enum(["revise", "replace"]).parse(data.get("action"));
      const existing = await dispatchAutomation.get(jobId);
      if (!existing || existing.version !== version || !["review", "failed"].includes(existing.status))
        throw new ReviewInputError("稿件已更新，请刷新后重试", 409);
      if (action === "revise") {
        const note = z.string().trim().max(2000).parse(data.get("note") ?? "");
        const files = data.getAll("files");
        if (files.length > MAX_DISPATCH_REVISION_ATTACHMENTS) throw new ReviewInputError(`最多可添加 ${MAX_DISPATCH_REVISION_ATTACHMENTS} 张截图`);
        const screenshots = await Promise.all(files.map(async file => {
          if (!(file instanceof File)) throw new ReviewInputError("截图文件无效");
          return { key: await uploadReviewFile(jobId, "annotation", file), name: file.name.trim().slice(0,255) || "修改截图", size: file.size };
        }));
        return reviewJson({ success: true, ...await dispatchAutomation.decide(jobId, version, "revise", note, undefined, actor.id, screenshots) });
      }
      const effect = data.get("effect"), psd = data.get("psd");
      if (!effect && !psd) throw new ReviewInputError("请选择要替换的文件");
      const assets: { effectKey?: string; psdKey?: string } = {};
      if (effect) assets.effectKey = await uploadReviewFile(jobId, "effect", effect);
      if (psd) assets.psdKey = await uploadReviewFile(jobId, "psd", psd);
      return reviewJson({ success: true, ...await dispatchAutomation.decide(jobId, version, "replace", undefined, assets) });
    }
    if (!request.headers.get("content-type")?.includes("application/json")) throw new ReviewInputError("请求格式无效", 415);
    const { jobId, version, action, note } = decision.parse(await request.json());
    return reviewJson({ success: true, ...await dispatchAutomation.decide(jobId, version, action, note, undefined, actor.id) });
  } catch (error) { return reviewError(error); }
}
