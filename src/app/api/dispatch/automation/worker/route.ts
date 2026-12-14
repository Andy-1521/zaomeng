import { NextRequest } from "next/server";
import { maxProductionSlots } from "@/lib/dispatchAutomationArtists";
import { workerStages } from "@/lib/dispatchWorkerStage";
import { z } from "zod";
import { dispatchAutomation } from "@/storage/database/dispatchAutomation";
import { orderTemplatePreset } from "@/lib/dispatchTemplates";
import { assertAliyunOSSObjectExists, getAliyunOSSKeyFromUrl, getAliyunOSSUrl, getDispatchComparisonKey, refreshAliyunOSSUrlsInValue } from "@/lib/aliyunOSS";
import { isWorkerAuthorized, signReviewScreenshot, ReviewInputError, uploadReviewFile, validReviewKey } from "@/lib/dispatchReviewFiles";
import { reviewJson, reviewError } from "@/lib/dispatchReviewApi";

export const runtime = "nodejs";
const identity = z.object({ jobId: z.uuid(), lease: z.string().min(16).max(256) });
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("claim"), slots: z.number().int().min(1).max(maxProductionSlots).optional(),twoStage:z.boolean().optional() }),
  z.object({ action: z.literal("archivedDeliveries"), jobIds: z.array(z.uuid()).min(1).max(100) }),
  identity.extend({ action: z.literal("brief"), version:z.number().int() }),
  identity.extend({ action: z.literal("renew"), stage: z.enum(workerStages).optional() }),
  identity.extend({ action: z.literal("fail"), reason: z.string().trim().min(1).max(2000),
    issue: z.object({nextStep:z.string().trim().min(1).max(500), images:z.array(z.object({
      name:z.string().trim().min(1).max(120), key:z.string().max(200),
    })).max(4)}).optional() }),
  identity.extend({ action: z.literal("submit"), briefVersion:z.number().int().optional(), effectKey: z.string(), psdKey: z.string(),
    comparisonKey: z.string().nullish(), checks: z.record(z.string(), z.unknown()).optional() }),
  identity.extend({ action:z.literal("flat"),version:z.number().int().nonnegative(),effectKey:z.string(),comparisonKey:z.string(),
    checks:z.record(z.string(),z.unknown()).optional() }),
]);

export async function POST(request: NextRequest) {
  if (!isWorkerAuthorized(request.headers.get("authorization"))) return reviewJson({ message: "制作端未授权" }, 401);
  try {
    if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
      const data = await request.formData();
      const { jobId, lease } = identity.parse({ jobId: data.get("jobId"), lease: data.get("lease") });
      const kind = z.enum(["effect", "psd", "comparison"]).parse(data.get("kind"));
      await dispatchAutomation.renew(jobId, lease);
      return reviewJson({ key: await uploadReviewFile(jobId, kind, data.get("file")) });
    }
    const input = schema.parse(await request.json());
    if (input.action === "archivedDeliveries") {
      return reviewJson({ deliveries: await dispatchAutomation.archivedDeliveries(input.jobIds) });
    }
    if (input.action === "claim") {
      const job = await dispatchAutomation.claim(input.slots,input.twoStage===true);
      if (!job) return reviewJson({ job: null });
      const { order } = job;
      const template = order.materialTemplate;
      const preset = orderTemplatePreset(order.material, template);
      const templateKey = template && "key" in template ? template.key : preset && "dispatch-templates/catalog/" + preset.object;
      const signed = (key?: string | null) => key ? getAliyunOSSUrl(key, 1800) : null;
      const deliveredEffect = job.previousDeliveryEffect;
      const effectKey = job.previousEffectKey ?? (deliveredEffect && (getDispatchComparisonKey(deliveredEffect) || getAliyunOSSKeyFromUrl(deliveredEffect)));
      const [sources, attachments, templateUrl, previousEffectUrl, previousPsdUrl] = await Promise.all([
        refreshAliyunOSSUrlsInValue({ sourceImageUrl: order.sourceImageUrl, sourceImageUrls: order.sourceImageUrls, noteAttachments: order.noteAttachments, hollowAttachments: order.hollowAttachments }),
        Promise.all(job.revisionAttachments.map(image => "key" in image
          ? signReviewScreenshot(job.jobId, image) : refreshAliyunOSSUrlsInValue(image))), signed(templateKey), effectKey ? signed(effectKey) : deliveredEffect, signed(job.previousPsdKey),
      ]);
      const flatReferenceUrl = job.flatReferenceKey && job.flatReferenceKey === effectKey
        ? previousEffectUrl : await signed(job.flatReferenceKey);
      return reviewJson({ job: { jobId: job.jobId, lease: job.lease, attempt: job.attempt, version: job.version,
        flatStage:job.flatStage,flatReferenceKey:job.flatReferenceKey,flatReferenceUrl,
        flatComparisonKey:job.flatComparisonKey,flatVersion:job.flatVersion,flatSha256:job.flatSha256,
        order: { id: order.id, orderNumber: order.orderNumber, title: order.title, material: order.material,
          customMaterial: order.customMaterial, customTemplate: Boolean(template && "key" in template),
          templateRequired: Boolean(templateKey), templateName: template && "key" in template ? template.name : preset?.filename, hollow: order.hollow, hollowDetails: order.hollowDetails, note: order.note,
          createdAt: order.createdAt, deliveryHours: order.deliveryHours, ...(sources as Pick<typeof order,
            "sourceImageUrl" | "sourceImageUrls" | "noteAttachments" | "hollowAttachments">) },
        artistChecks: job.artistChecks, revisionNote: job.revisionNote, revisionAttachments: attachments,
        templateUrl, previousEffectUrl, previousPsdUrl } });
    }
    if (input.action === "brief") {
      const brief = await dispatchAutomation.workerBrief(input.jobId,input.lease);
      if (brief.version===input.version) return reviewJson({version:brief.version,flatStage:brief.flatStage});
      const attachments=await Promise.all((brief.attachments ?? []).map(image=>"key" in image
        ? signReviewScreenshot(input.jobId,image) : refreshAliyunOSSUrlsInValue(image)));
      return reviewJson({version:brief.version,note:brief.note,attachments,flatStage:brief.flatStage});
    }
    if (input.action === "renew") await dispatchAutomation.renew(input.jobId, input.lease, input.stage);
    if (input.action === "fail") {
      for (const image of input.issue?.images ?? []) {
        if (!validReviewKey(input.jobId, "comparison", image.key)) throw new ReviewInputError("问题截图与本单不匹配");
        await assertAliyunOSSObjectExists(image.key);
      }
      await dispatchAutomation.fail(input.jobId, input.lease, input.reason, input.issue);
    }
    if (input.action === "submit" || input.action === "flat") {
      const assets = { effect: input.effectKey, psd: input.action === "submit" ? input.psdKey : null, comparison: input.comparisonKey };
      if (JSON.stringify(input.checks || {}).length > 32000) throw new ReviewInputError("检查记录过长");
      if (input.checks?.reviewPoints !== undefined) {
        const points = z.array(z.object({text:z.string().trim().min(1).max(120),key:z.string().max(200).optional()})).max(8).parse(input.checks.reviewPoints);
        for (const point of points) {
          if (!point.key) continue;
          if (!validReviewKey(input.jobId, "comparison", point.key)) throw new ReviewInputError("局部图与本单不匹配");
          await assertAliyunOSSObjectExists(point.key);
        }
        input.checks.reviewPoints = points;
      }
      for (const kind of ["effect", "psd", "comparison"] as const) {
        if (kind === "psd" && input.action === "flat") continue;
        const key = assets[kind];
        if (kind === "comparison" && !key) continue;
        if (!key || !validReviewKey(input.jobId, kind, key)) throw new ReviewInputError("文件与本次制作任务不匹配");
        await assertAliyunOSSObjectExists(key);
      }
      if (input.action === "flat") {
        const result=await dispatchAutomation.submitFlat(input.jobId,input.lease,input.version,input.effectKey,input.comparisonKey,input.checks);
        return reviewJson({success:true,...result});
      }
      const result = await dispatchAutomation.submit(input.jobId, input.lease, { effectKey: input.effectKey, psdKey: input.psdKey,
        comparisonKey: input.comparisonKey ?? undefined, checks: input.checks }, input.briefVersion);
      return reviewJson({success:true,...result});
    }
    return reviewJson({ success: true });
  } catch (error) { return reviewError(error); }
}
