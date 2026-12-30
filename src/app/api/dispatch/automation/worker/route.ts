import { createHash } from "node:crypto";
import {servicePilot} from '@/lib/servicePilot';
import { NextRequest } from "next/server";
import { maxProductionSlots } from "@/lib/dispatchAutomationArtists";
import { artistUsageSchema } from '@/lib/dispatchArtistUsage';
import { workerStages } from "@/lib/dispatchWorkerStage";
import { z } from "zod";
import { dispatchAutomation } from "@/storage/database/dispatchAutomation";
import { recordStation, stationReport } from "@/storage/database/dispatchStation";
import { activeMaterialFields, isImageOnly, orderTemplatePreset } from "@/lib/dispatchTemplates";
import { assertAliyunOSSObjectExists, getAliyunOSSKeyFromUrl, getAliyunOSSUrl, getDispatchComparisonKey, refreshAliyunOSSUrlsInValue } from "@/lib/aliyunOSS";
import { isPairedWindowsWorker, isWorkerAuthorized, signReviewScreenshot, ReviewInputError, uploadReviewFile, validReviewKey } from "@/lib/dispatchReviewFiles";
import { reviewJson, reviewError } from "@/lib/dispatchReviewApi";
import { readDevelopmentPilot, readDispatchTrial, residentBuyer } from "@/lib/dispatchTrial";
import { isLocalDispatchPreviewRequest } from "@/lib/localPreviewDispatchOrders";

export const runtime = "nodejs";
const identity = z.object({ jobId: z.uuid(), lease: z.string().min(16).max(256) });
const metered = identity.extend({ usage: artistUsageSchema.optional() });
const pilotScope = z.literal('development_pilot').optional();
const briefNoteHash = z.string().regex(/^[a-f0-9]{64}$/).optional();
const schema = z.discriminatedUnion("action", [
  stationReport,
  z.strictObject({ action: z.literal("claim"), slots: z.number().int().min(1).max(maxProductionSlots).optional(),
    twoStage: z.boolean().optional(), singleReview: z.boolean().optional(), layerRevision:z.boolean().optional(), localRepair:z.boolean().optional(), station: z.literal('windows').optional() })
    .refine(input => !(input.layerRevision || input.localRepair) || input.singleReview === true)
    .refine(input => !input.station || input.singleReview === true)
    .refine(input => !input.singleReview || input.twoStage === true),
  z.strictObject({ action: z.literal("claimTrial") }),
  z.strictObject({ action: z.literal("claimDevelopmentPilot") }),
  z.strictObject({ action: z.literal("claimDevelopmentPilotOrder"),
    orderNumber: z.string().regex(/^DP[A-Za-z0-9_-]{1,48}$/), jobId: z.uuid() }),
  z.strictObject({ action: z.literal("claimOrder"), orderNumber: z.string().regex(/^DP[A-Za-z0-9_-]{1,48}$/),
    approvedOnly: z.literal(true).optional(), jobId: z.uuid().optional(), expectedFlatVersion: z.number().int().positive().optional(),
    singleReview: z.boolean().optional(), layerRevision:z.boolean().optional(), localRepair:z.boolean().optional() })
    .refine(input => !(input.layerRevision || input.localRepair) || input.singleReview === true)
    .refine(input => !(input.singleReview && input.approvedOnly))
    .refine(input => input.expectedFlatVersion === undefined || !!(input.approvedOnly && input.jobId)),
  z.object({ action: z.literal("archivedDeliveries"), jobIds: z.array(z.uuid()).min(1).max(100) }),
  identity.extend({ action: z.literal("brief"), version:z.number().int(), briefNoteHash, scope: pilotScope }),
  identity.extend({ action:z.literal('askBuyer'), version:z.number().int(), briefNoteHash:z.string().regex(/^[a-f0-9]{64}$/),
    topics:z.array(z.enum(['finish','copy'])).min(1).max(2),scope:pilotScope }),
  metered.extend({ action: z.literal("renew"), stage: z.enum(workerStages).optional(), scope: pilotScope }),
  metered.extend({ action: z.literal("fail"), reason: z.string().trim().min(1).max(2000),
    briefVersion: z.number().int().nonnegative().optional(), briefNoteHash, scope: pilotScope,
    issue: z.object({nextStep:z.string().trim().min(1).max(500), images:z.array(z.object({
      name:z.string().trim().min(1).max(120), key:z.string().max(200),
    })).max(4)}).optional() }),
  metered.extend({ action: z.literal("submit"), briefVersion:z.number().int().optional(), briefNoteHash, effectKey: z.string(), psdKey: z.string(),
    comparisonKey: z.string().nullish(), checks: z.record(z.string(), z.unknown()).optional(), scope: pilotScope }),
  metered.extend({ action:z.literal("flat"),version:z.number().int().nonnegative(),effectKey:z.string(),comparisonKey:z.string(),
    checks:z.record(z.string(),z.unknown()).optional(), scope: pilotScope }),
]);

function localDevelopmentRequest(request: NextRequest) {
  return request.nextUrl.port === "5001" && isLocalDispatchPreviewRequest(request.nextUrl);
}

async function checkPilotLease(request: NextRequest, input: {jobId:string; lease:string; scope?:'development_pilot'}) {
  const pilotJob = await dispatchAutomation.workerOrderIsDevelopmentPilot(input.jobId, input.lease);
  if (input.scope === 'development_pilot') {
    if (!localDevelopmentRequest(request) || !pilotJob) throw new ReviewInputError('开发画师任务范围不符', 403);
  } else if (pilotJob) {
    throw new ReviewInputError('开发画师任务必须使用限定接口', 403);
  }
}

async function prepareClaimFiles(job: NonNullable<Awaited<ReturnType<typeof dispatchAutomation.claim>>>) {
  const { order } = job;
  const template = order.materialTemplate;
  const preset = orderTemplatePreset(order.material, template);
  const templateKey = template && "key" in template ? template.key : preset && "dispatch-templates/catalog/" + preset.object;
  const signed = (key?: string | null) => key ? getAliyunOSSUrl(key, 1800) : null;
  const deliveredEffect = job.previousDeliveryEffect;
  const effectKey = job.previousEffectKey ?? (deliveredEffect && (getDispatchComparisonKey(deliveredEffect) || getAliyunOSSKeyFromUrl(deliveredEffect)));
  if (job.revisionMode === 'layers') {
    if (!job.previousEffectKey || !job.previousPsdKey) throw new ReviewInputError('分层原稿不完整',409);
    await Promise.all([assertAliyunOSSObjectExists(job.previousEffectKey),assertAliyunOSSObjectExists(job.previousPsdKey)]);
  }
  const [sources, attachments, templateUrl, previousEffectUrl, previousPsdUrl] = await Promise.all([
    refreshAliyunOSSUrlsInValue({ sourceImageUrl: order.sourceImageUrl, sourceImageUrls: order.sourceImageUrls, noteAttachments: order.noteAttachments, hollowAttachments: order.hollowAttachments }),
    Promise.all(job.revisionAttachments.map(image => "key" in image
      ? signReviewScreenshot(job.jobId, image) : refreshAliyunOSSUrlsInValue(image))), signed(templateKey), effectKey ? signed(effectKey) : deliveredEffect, signed(job.previousPsdKey),
  ]);
  const flatReferenceUrl = job.flatReferenceKey && job.flatReferenceKey === effectKey
    ? previousEffectUrl : await signed(job.flatReferenceKey);
  return { template, preset, templateKey, sources, attachments, templateUrl, previousEffectUrl, previousPsdUrl, flatReferenceUrl };
}

export async function POST(request: NextRequest) {
  const authorization = request.headers.get('authorization');
  const windows = isPairedWindowsWorker(authorization);
  if (!windows && !isWorkerAuthorized(authorization)) return reviewJson({ message: "制作端未授权" }, 401);
  const wrongStation = () => reviewJson({message:'画师与取单端不匹配'},403);
  try {
    if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
      const data = await request.formData();
      const { jobId, lease } = identity.parse({ jobId: data.get("jobId"), lease: data.get("lease") });
      const { scope } = z.object({ scope: pilotScope }).parse({ scope: data.get("scope") || undefined });
      if (windows && scope) return wrongStation();
      const kind = z.enum(["effect", "psd", "comparison"]).parse(data.get("kind"));
      await checkPilotLease(request, { jobId, lease, scope });
      await dispatchAutomation.renew(jobId, lease);
      return reviewJson({ key: await uploadReviewFile(jobId, kind, data.get("file")) });
    }
    const input = schema.parse(await request.json());
    if (process.env.DISPATCH_WINDOWS_TOKEN_SHA256) {
      if (input.action === 'claim' && windows !== (input.station === 'windows')) return wrongStation();
      if (input.action === 'station' && !input.scope && !windows) return wrongStation();
      if (windows && (('scope' in input && input.scope) ||
          (input.action.startsWith('claim') && input.action !== 'claim'))) return wrongStation();
    }
    if (input.action === "station") {
      if (request.nextUrl.search) return reviewJson({ message: "制作端状态仅允许在请求正文中传递" }, 400);
      if (input.scope === "trial" && (request.nextUrl.port !== "5001" || !isLocalDispatchPreviewRequest(request.nextUrl))) {
        return reviewJson({ message: "试单画师状态仅限本机开发站" }, 403);
      }
      if (input.scope === "development_pilot") {
        if (!localDevelopmentRequest(request) || !readDevelopmentPilot())
          return reviewJson({ message: "开发画师状态仅限已配置的本机开发站" }, 403);
        await recordStation(input);
        return reviewJson({ success: true, pilot: await dispatchAutomation.developmentPilotEnabled() });
      }
      const resident = !input.scope && input.capacity === 1 && request.nextUrl.port === '5016' &&
        ['127.0.0.1', 'localhost'].includes(request.nextUrl.hostname);
      let verified = false;
      if (resident) {
        try { verified = !!residentBuyer(); }
        catch { return reviewJson({message:'常驻验收站配置不符，已拒绝接单'},403); }
      }
      await recordStation(input);
      if (verified) return reviewJson({ success: true, residentTest: true });
      return reviewJson(input.scope === "trial" ? { success: true, trial: !!readDispatchTrial() } : { success: true });
    }
    if (input.action === "archivedDeliveries") {
      return reviewJson({ deliveries: await dispatchAutomation.archivedDeliveries(input.jobIds) });
    }
    if (input.action === "claim" || input.action === "claimOrder" || input.action === "claimTrial" ||
        input.action === "claimDevelopmentPilot" || input.action === "claimDevelopmentPilotOrder") {
      if (request.nextUrl.search) return reviewJson({ message: "接单参数仅允许在请求正文中传递" }, 400);
      if (input.action !== "claim" && !localDevelopmentRequest(request)) {
        return reviewJson({ message: "限定范围制作仅限本机开发站" }, 403);
      }
      const pilotClaim = input.action === "claimDevelopmentPilot" || input.action === "claimDevelopmentPilotOrder";
      if (pilotClaim && !readDevelopmentPilot())
        return reviewJson({ message: "开发画师试点配置无效" }, 403);
      const trial = input.action === "claimTrial" ? {trial:true} : {};
      const result: {pilot?:boolean; exhausted?:boolean; job: Awaited<ReturnType<typeof dispatchAutomation.claim>>} = pilotClaim
        ? input.action === "claimDevelopmentPilotOrder"
          ? await dispatchAutomation.claimDevelopmentPilotOrder(input.orderNumber,input.jobId)
          : await dispatchAutomation.claimDevelopmentPilot()
        : input.action === "claimTrial" ? await dispatchAutomation.claimTrial() : {job: input.action === "claimOrder"
          ? await dispatchAutomation.claimOrder(input.orderNumber, input.approvedOnly, input.jobId, input.expectedFlatVersion, input.singleReview === true, input.layerRevision === true,input.localRepair===true)
          : await dispatchAutomation.claim(input.slots, input.twoStage === true, input.singleReview === true, input.station, input.layerRevision === true,input.localRepair===true)};
      const { job } = result;
      if (!job) return reviewJson(pilotClaim ? { pilot: result.pilot === true, job: null } : { ...trial, ...result, job: null });
      const pilotJob = await dispatchAutomation.workerOrderIsDevelopmentPilot(job.jobId, job.lease);
      if (pilotClaim ? !pilotJob : pilotJob) {
        const message = "订单领取范围与请求不符，已停止向制作端发送";
        await dispatchAutomation.failUnsentClaim(job, message);
        return reviewJson({ message }, 403);
      }
      const { order } = job;
      let files;
      try {
        files = await prepareClaimFiles(job);
      } catch {
        // Only this pre-response stage is known not to have reached the worker.
        const message = "订单素材链接准备失败，任务未发给制作端";
        await dispatchAutomation.failUnsentClaim(job, message);
        return reviewJson({ message }, 503);
      }
      const { template, preset, templateKey, sources, attachments, templateUrl, previousEffectUrl, previousPsdUrl, flatReferenceUrl } = files;
      const jobResponse = { jobId: job.jobId, lease: job.lease, attempt: job.attempt, version: job.version,
        ...(servicePilot(order.userId) && order.status==='in_progress' && job.singleReview && !order.serviceState?.human && {askBuyer:true}),
        singleReview:job.singleReview,revisionMode:job.revisionMode,
        requirements:job.requirements,noPaidGeneration:job.noPaidGeneration,
        flatStage:job.flatStage,flatReferenceKey:job.flatReferenceKey,flatReferenceUrl,templateChanged:job.templateChanged,
        flatComparisonKey:job.flatComparisonKey,flatVersion:job.flatVersion,flatSha256:job.flatSha256,
        order: { id: order.id, orderNumber: order.orderNumber, title: order.title, ...activeMaterialFields(order),
          customTemplate: Boolean(template && "key" in template), imageOnly:isImageOnly(template),
          templateRequired: Boolean(templateKey), templateName: template && "key" in template ? template.name : preset?.filename,
          hollow: order.hollow, revisionHollow: order.revisionHollow, hollowDetails: order.hollowDetails, note: order.note,
          createdAt: order.createdAt, deliveryHours: order.deliveryHours, ...(sources as Pick<typeof order,
            "sourceImageUrl" | "sourceImageUrls" | "noteAttachments" | "hollowAttachments">) },
        artistChecks: job.artistChecks, revisionNote: job.revisionNote, roundRevisionNote: job.roundRevisionNote, revisionAttachments: attachments,
        templateUrl, previousEffectUrl, previousPsdUrl };
      return reviewJson(pilotClaim ? { pilot: true, job: jobResponse } : { ...trial, job: jobResponse });
    }
    if ("jobId" in input && "lease" in input) await checkPilotLease(request, input);
    if (input.action==='askBuyer') return reviewJson(await dispatchAutomation.askBuyer(input.jobId,input.lease,input.version,input.briefNoteHash,input.topics));
    if (input.action === "brief") {
      const brief = await dispatchAutomation.workerBrief(input.jobId,input.lease);
      const policy={requirements:brief.requirements,noPaidGeneration:brief.noPaidGeneration};
      if (brief.version===input.version) {
        // A matching finish changes the note, not the validity of an in-flight flat.
        const changed = brief.flatStage === 'preview' && input.briefNoteHash &&
          input.briefNoteHash !== createHash('sha256').update(brief.note).digest('hex');
        return reviewJson({...policy,version:brief.version,revisionMode:brief.revisionMode,flatStage:brief.flatStage,singleReview:brief.singleReview,...(changed && {note:brief.note})});
      }
      const attachments=await Promise.all((brief.attachments ?? []).map(image=>"key" in image
        ? signReviewScreenshot(input.jobId,image) : refreshAliyunOSSUrlsInValue(image)));
      return reviewJson({...policy,version:brief.version,revisionMode:brief.revisionMode,note:brief.note,attachments,flatStage:brief.flatStage,singleReview:brief.singleReview});
    }
    if (input.action === "renew") await dispatchAutomation.renew(input.jobId, input.lease, input.stage, input.usage);
    if (input.action === "fail") {
      for (const image of input.issue?.images ?? []) {
        if (!validReviewKey(input.jobId, "comparison", image.key)) throw new ReviewInputError("问题截图与本单不匹配");
        await assertAliyunOSSObjectExists(image.key);
      }
      await dispatchAutomation.fail(input.jobId, input.lease, input.reason, input.issue, input.briefVersion, input.briefNoteHash, input.usage);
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
        const result=await dispatchAutomation.submitFlat(input.jobId,input.lease,input.version,input.effectKey,input.comparisonKey,input.checks,input.usage);
        return reviewJson({success:true,...result});
      }
      const result = await dispatchAutomation.submit(input.jobId, input.lease, { effectKey: input.effectKey, psdKey: input.psdKey,
        comparisonKey: input.comparisonKey ?? undefined, checks: input.checks }, input.briefVersion, input.briefNoteHash, input.usage);
      return reviewJson({success:true,...result});
    }
    return reviewJson({ success: true });
  } catch (error) { return reviewError(error); }
}
