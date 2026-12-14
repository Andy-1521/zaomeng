import { createHash } from "node:crypto";
import { reviewOwnership, mayReviewOrder } from "@/lib/dispatchReviewer";
import { accountProfiles } from "@/lib/dispatchAccountBadges";
import { NextRequest } from "next/server";
import { eq, asc } from "drizzle-orm";
import { getDb } from "@/storage/database/client";
import { users } from "@/storage/database/shared/schema";
import { automationApprovals, artworkFailures, afterSaleWork } from "@/storage/database/shared/dispatchAutomationSchema";
import { z } from "zod";
import { getDispatchActor } from "@/lib/dispatchActor";
import { dispatchAutomation } from "@/storage/database/dispatchAutomation";
import { getAliyunOSSDownloadUrl, getAliyunOSSKeyFromUrl, getAliyunOSSProcessedUrl, getAliyunOSSUrl, refreshAliyunOSSUrlFromUrl } from "@/lib/aliyunOSS";
import { dispatchDraftLabel } from "@/lib/dispatchDraftLabel";
import { deliveryIsoTime } from "@/lib/dispatchDeliveryHistory";
import { reviewJson, reviewError } from "@/lib/dispatchReviewApi";
import { artistCheckIds, artistCheckInstructions } from "@/lib/dispatchArtistChecks";
import { MAX_DISPATCH_REVISION_ATTACHMENTS } from "@/lib/dispatchRevision";
import { signReviewScreenshot, uploadReviewFile, validReviewKey, ReviewInputError } from "@/lib/dispatchReviewFiles";

const pin = z.object({ jobId: z.uuid(), version: z.number().int().min(0) });
const decision = pin.extend({ action: z.enum(["plate", "approve", "revise", "retry"]), note: z.string().trim().max(2000).optional(), selectedVersion:z.number().int().positive().optional() });
function imageFileName(label: string, key: string) {
  const suffix = /\.(png|jpe?g|webp|avif)$/i.exec(key)?.[1]?.toLowerCase();
  return suffix ? label + "." + suffix : label;
}

async function reviewImageDownload(key: string, label: string) {
  const name = imageFileName(label, key);
  return { url: await getAliyunOSSDownloadUrl(key, name, 1800), name };
}

function reviewThumbnail(key: string) {
  // Status polling should reuse the same image URL until the next signing window.
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 1800 - (now % 900);
  return getAliyunOSSProcessedUrl(key, "image/resize,m_lfit,w_960,h_960/quality,q_80/format,webp", expiresIn);
}

async function signedDraft(jobId: string, title: string, files: { effectKey: string | null; psdKey: string | null; comparisonKey: string | null }) {
  const key = (kind: "effect" | "psd" | "comparison", value: string | null) => value && validReviewKey(jobId, kind, value) ? value : null;
  const effect = key("effect", files.effectKey), psd = key("psd", files.psdKey), comparison = key("comparison", files.comparisonKey);
  const [effectUrl,effectDownload,psdUrl,comparisonUrl,effectPreviewUrl] = await Promise.all([effect && getAliyunOSSUrl(effect,1800),
    effect && reviewImageDownload(effect, title + "-效果图"), psd && getAliyunOSSDownloadUrl(psd,title + ".psd",1800),
    comparison && getAliyunOSSUrl(comparison,1800), effect && reviewThumbnail(effect)]);
  return { effectUrl, effectPreviewUrl, effectDownload, psdUrl, comparisonUrl };
}

async function signedReviewPoints(jobId:string,checks:Record<string,unknown>|null) {
  const points=Array.isArray(checks?.reviewPoints) ? checks.reviewPoints.slice(0,8) : [];
  return Promise.all(points.filter(p=>p && typeof p.text === "string").map(async p=>({text:p.text,
    url:typeof p.key === "string" && validReviewKey(jobId,"comparison",p.key) ? await getAliyunOSSUrl(p.key,1800) : null})));
}

async function signIssue(jobId: string, issue?: import("@/storage/database/shared/dispatchAutomationSchema").ArtworkIssue | null) {
  if (!issue) return null;
  const images = await Promise.all(issue.images.filter(image => validReviewKey(jobId, "comparison", image.key))
    .map(async image => ({ name: image.name, url: await getAliyunOSSUrl(image.key, 1800) })));
  return { nextStep: issue.nextStep, images };
}

type ReviewRow = NonNullable<Awaited<ReturnType<typeof dispatchAutomation.get>>>;

function workerProgress(row: ReviewRow) {
  if (row.mode !== "automation" || row.status !== "processing") return null;
  return {
    stage: row.workerStage, progressAt: row.workerProgressAt, contactAt: row.updatedAt,
    quiet: row.workerProgressAt !== null && Date.now() - Date.parse(row.workerProgressAt) >= 120000,
    stale: Date.now() - Date.parse(row.updatedAt) >= 90000,
  };
}

export async function GET(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor || !(actor.isAdmin || actor.isReviewer)) return reviewJson({ message: "需要审稿权限" }, 403);
    const id = request.nextUrl.searchParams.get("job");
    const targeted = id === null ? null : await dispatchAutomation.get(z.uuid().parse(id), request.nextUrl.searchParams.get("archive") === "1");
    const queue = targeted?.mode === "automation" && targeted.status === "queued" ? await dispatchAutomation.queueContact() : null;
    let revision: string | undefined;
    if (targeted && (targeted.status === 'processing' || targeted.status === 'queued')) {
      // Keep heartbeat changes out of the version; refresh signed links at least every 10 minutes.
      const { workerStage, workerProgressAt, updatedAt, ...content } = targeted;
      revision = createHash('sha256').update(JSON.stringify([
        actor.id, actor.isAdmin, actor.isReviewer, request.nextUrl.searchParams.get('archive'), content, Math.floor(Date.now() / 600000),
      ])).digest('hex');
      if (request.headers.get('x-review-revision') === revision) {
        return reviewJson({ revision, progress: { jobId: id, worker: workerProgress(targeted), updatedAt, queue } });
      }
    }
    const rows = id === null ? await dispatchAutomation.list() : targeted ? [targeted] : [];
    const jobIds = rows.map(row => row.jobId);
    const [history, snapshots, failures, work, decisions] = await Promise.all([dispatchAutomation.reviewHistory(jobIds),
      id === null ? [] : dispatchAutomation.draftHistory(jobIds),
      targeted ? (await getDb()).select().from(artworkFailures)
        .where(eq(artworkFailures.jobId,targeted.jobId)).orderBy(asc(artworkFailures.version)) : [],
      targeted ? (await getDb()).select({ version: afterSaleWork.jobVersion, ticketNo: afterSaleWork.ticketNo, deliveryVersion: afterSaleWork.deliveryVersion,
        artistCheck:afterSaleWork.artistCheck, reviewerId:afterSaleWork.actorId, reviewerName: users.username, note: afterSaleWork.note, attachments: afterSaleWork.attachments, createdAt: afterSaleWork.createdAt })
        .from(afterSaleWork).leftJoin(users, eq(users.id, afterSaleWork.actorId))
        .where(eq(afterSaleWork.jobId, targeted.jobId)).orderBy(asc(afterSaleWork.jobVersion)) : [],
      targeted ? (await getDb()).select({version:automationApprovals.version,selected:automationApprovals.selectedVersion,reviewerId:automationApprovals.reviewerId,by:users.username,at:automationApprovals.approvedAt})
        .from(automationApprovals).leftJoin(users,eq(users.id,automationApprovals.reviewerId)).where(eq(automationApprovals.orderId,targeted.orderId)).orderBy(asc(automationApprovals.version)) : []]);
    const participantIds = new Set<string>();
    for (const row of rows) {
      if (actor.isAdmin && row.reviewerId) participantIds.add(row.reviewerId);
      if (row.artistId) participantIds.add(row.artistId);
    }
    for (const entry of [...Array.from(history.values()).flat(), ...work, ...decisions]) {
      if (actor.isAdmin && entry.reviewerId) participantIds.add(entry.reviewerId);
    }
    const profiles = await accountProfiles([...participantIds]);
    const items = await Promise.all(rows.map(async row => {
      const sources = [...new Set([row.sourceImageUrl, ...row.sourceImageUrls].filter(Boolean))];
      const [sourceImages, currentFiles] = await Promise.all([
        Promise.all(sources.map(async (source, index) => {
          const key = getAliyunOSSKeyFromUrl(source);
          const label = row.title + "-原照" + (index + 1);
          const localAsset = /^\/assets\/(?:[\w-]+\/)*[\w.-]+\.(?:png|jpe?g|webp)$/i.test(source);
          const download = key ? await reviewImageDownload(key, label)
            : localAsset ? { url: source, name: imageFileName(label, source) } : null;
          return { url: await refreshAliyunOSSUrlFromUrl(source, 1800), previewUrl: key ? await reviewThumbnail(key) : null, download };
        })),
        signedDraft(row.jobId,row.title,row),
      ]);
      const drafts = await Promise.all(snapshots.filter(({draft}) => draft.jobId === row.jobId && draft.version <= row.version).map(async ({draft,returnedAt,returnNote}) => {
        const approved=decisions.filter(d=>(d.selected ?? d.version)===draft.version && d.version<=row.version).at(-1);
        const files = draft.version === row.version && row.effectKey === draft.effectKey && row.psdKey === draft.psdKey &&
          row.comparisonKey === draft.comparisonKey ? currentFiles : await signedDraft(row.jobId,row.title,draft);
        const reviewPoints = await signedReviewPoints(row.jobId,draft.checks);
        const plate = (history.get(row.jobId) ?? []).find(message=>message.version === draft.version && message.kind === "plate");
        return { reviewPoints, version:draft.version, round:draft.round, fileVersion:draft.fileVersion, source:draft.source, label:dispatchDraftLabel(draft.round,draft.fileVersion),
          createdAt:deliveryIsoTime(draft.createdAt), checks:draft.checks, ...files,
          flatApprovedAt:plate?.createdAt, status:approved ? "approved" : plate ? "approved" : returnedAt ? "returned" : draft.version === row.version && row.status === "review" ? "review" : "superseded",
          approvedBy:actor.isAdmin ? approved?.by : undefined, decidedAt:deliveryIsoTime(approved?.at || returnedAt), returnNote };
      }));
      const sourceImageUrls = sourceImages.map(image => image.url);
      const reviewHistory = await Promise.all((history.get(row.jobId) || []).map(async ({reviewerId,reviewerName,...message}) => ({
        ...message, ...(actor.isAdmin ? {reviewerId,reviewerName,reviewerAccount:profiles.get(reviewerId)} : {reviewerName:"审核员"}), draftVersion: drafts.find(draft => draft.version === message.version)?.version ?? null,
        round: drafts.find(draft => draft.version === message.version)?.round ?? null, attachments: await Promise.all(message.attachments.map(image => signReviewScreenshot(row.jobId, image))),
      })));
      const workHistory = await Promise.all(work.map(async entry => ({
        reviewerAccount:actor.isAdmin ? profiles.get(entry.reviewerId) : undefined, version: entry.version, ticketNo:entry.ticketNo, deliveryVersion: entry.deliveryVersion, reviewerName: actor.isAdmin && entry.reviewerName || "客服",
        artistCheck:entry.artistCheck ? artistCheckInstructions[entry.artistCheck] : undefined, note: entry.note, createdAt: deliveryIsoTime(entry.createdAt),
        attachments: await Promise.all(entry.attachments.map(image => signReviewScreenshot(row.jobId, image))),
      })));
      const failureHistory = await Promise.all(failures.filter(f => f.version < row.version).map(async f => ({
        issue:await signIssue(row.jobId, f.issue),
        version:f.version, round:f.round, reason:f.reason, failedAt:deliveryIsoTime(f.failedAt),
        action:f.action, handledAt:deliveryIsoTime(f.handledAt),
      })));
      const worker = workerProgress(row);
      const approved=decisions.filter(d=>d.version<=row.version).at(-1);
      const currentDraftVersion = row.status === "approved" ? approved?.selected ?? approved?.version ?? row.version : row.status === "review" ? row.version : null;
      return { reviewPoints:await signedReviewPoints(row.jobId,row.checks), reviewOwnership:reviewOwnership(row,actor,row.reviewerId ? profiles.get(row.reviewerId) : undefined), decisions:decisions.filter(d=>d.version<=row.version).map(d=>({version:d.version,selected:d.selected??d.version,by:actor.isAdmin ? d.by : "审核员",reviewerAccount:actor.isAdmin ? profiles.get(d.reviewerId) : undefined,at:deliveryIsoTime(d.at)})), artist: {...(row.artistId ? profiles.get(row.artistId) : undefined), name:row.artistName, avatar:row.artistAvatar ? await refreshAliyunOSSUrlFromUrl(row.artistAvatar,1800) : null}, queue, worker, mode:row.mode, failureHistory, workHistory, reviewHistory, drafts, round:row.round, currentDraftVersion:row.effectKey ? currentDraftVersion : null, jobId: row.jobId, orderId: row.orderId, orderNumber: row.orderNumber, orderStatus: row.orderStatus, customMaterial: row.customMaterial, deliveryHours: row.deliveryHours, title: row.title, sourceImageUrl: sourceImageUrls[0], sourceImageUrls,
        sourcePreviewUrls: sourceImages.map(image => image.previewUrl), sourceDownloads: sourceImages.map(image => image.download), ...currentFiles, deadline: row.deadline, material: row.material, notes: row.note, hollow: row.hollow,
        status: row.status === "failed" ? "intervention" : row.status === "approved" ? "delivered" : row.status,
        failureStage:row.status === 'failed' ? row.workerStage : undefined,
        version: row.version, attempt: row.attempt, checks: row.checks, reason: row.error, issue: targeted ? await signIssue(row.jobId, row.issue) : null, revisionNote: row.revisionNote, updatedAt: row.updatedAt };
    }));
    return reviewJson({ items, revision });
  } catch (error) { return reviewError(error); }
}

export async function POST(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor || !(actor.isAdmin || actor.isReviewer)) return reviewJson({ message: "需要审稿权限" }, 403);
    if (request.headers.get("sec-fetch-site") === "cross-site") return reviewJson({ message: "请在审稿页面执行此操作" }, 403);
    if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
      const data = await request.formData();
      const { jobId, version } = pin.parse({ jobId: data.get("jobId"), version: data.has("version") ? Number(data.get("version")) : null });
      const action = z.enum(["revise", "replace", "supplement"]).parse(data.get("action"));
      const existing = await dispatchAutomation.get(jobId);
      if (existing && !mayReviewOrder(existing,actor)) throw new ReviewInputError("请先接手此订单的审核",403);
      if (!existing || existing.version !== version || !(action === "supplement" ? ["queued","processing"] : ["review","failed"]).includes(existing.status))
        throw new ReviewInputError("稿件已更新，请刷新后重试", 409);
      if (action === "revise" || action === "supplement") {
        const note = z.string().trim().max(2000).parse(data.get("note") ?? "");
        const artistCheck = z.enum(artistCheckIds).optional().parse(data.get("artistCheck") ?? undefined);
        const files = data.getAll("files");
        if (files.length > MAX_DISPATCH_REVISION_ATTACHMENTS) throw new ReviewInputError(`最多可添加 ${MAX_DISPATCH_REVISION_ATTACHMENTS} 个附件`);
        const screenshots = await Promise.all(files.map(async file => {
          if (!(file instanceof File)) throw new ReviewInputError("附件文件无效");
          return { key: await uploadReviewFile(jobId, "annotation", file), name: file.name.trim().slice(0,255) || "修改附件", size: file.size };
        }));
        return reviewJson({ success: true, ...await dispatchAutomation.decide(jobId, version, action, note, undefined, actor.id, screenshots, version, artistCheck) });
      }
      const effect = data.get("effect"), psd = data.get("psd");
      if (!effect && !psd) throw new ReviewInputError("请选择要替换的文件");
      const assets: { effectKey?: string; psdKey?: string } = {};
      if (effect) assets.effectKey = await uploadReviewFile(jobId, "effect", effect);
      if (psd) assets.psdKey = await uploadReviewFile(jobId, "psd", psd);
      return reviewJson({ success: true, ...await dispatchAutomation.decide(jobId, version, "replace", undefined, assets, actor.id) });
    }
    if (!request.headers.get("content-type")?.includes("application/json")) throw new ReviewInputError("请求格式无效", 415);
    const { jobId, version, action, note, selectedVersion } = decision.parse(await request.json());
    return reviewJson({ success: true, ...await dispatchAutomation.decide(jobId, version, action, note, undefined, actor.id, [], selectedVersion) });
  } catch (error) { return reviewError(error); }
}
