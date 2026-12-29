import { createHash } from "node:crypto";
import { reviewOwnership, mayReviewOrder } from "@/lib/dispatchReviewer";
import { accountProfiles } from "@/lib/dispatchAccountBadges";
import { NextRequest } from "next/server";
import { and, asc, desc, eq, inArray, lte } from "drizzle-orm";
import { getDb } from "@/storage/database/client";
import { dispatchDeliveryVersions as deliveries, dispatchOrders as orders, dispatchRevisionMessages as tickets, users } from "@/storage/database/shared/schema";
import { automationApprovals, artworkFailures, afterSaleWork, afterSaleStarts } from "@/storage/database/shared/dispatchAutomationSchema";
import { z } from "zod";
import { getDispatchActor } from "@/lib/dispatchActor";
import { dispatchAutomation, latestOrderBuyerNote, latestTicketBuyerMessage } from "@/storage/database/dispatchAutomation";
import { assertAliyunOSSObjectExists, getAliyunOSSDownloadUrl, getAliyunOSSKeyFromUrl, getAliyunOSSProcessedUrl, getAliyunOSSUrl, refreshAliyunOSSUrlFromUrl } from "@/lib/aliyunOSS";
import { dispatchDraftLabel } from "@/lib/dispatchDraftLabel";
import { withdrawnRepair } from "@/lib/dispatchReviewRounds";
import { activeMaterialFields, isImageOnly, reviewTemplate } from "@/lib/dispatchTemplates";
import { deliveryIsoTime } from "@/lib/dispatchDeliveryHistory";
import { deliveryImageUrl } from "@/lib/dispatchDeliveryPreview";
import { reviewJson, reviewError } from "@/lib/dispatchReviewApi";
import { artistCheckIds, artistCheckInstructions } from "@/lib/dispatchArtistChecks";
import { MAX_DISPATCH_REVISION_ATTACHMENTS } from "@/lib/dispatchRevision";
import { signReviewScreenshot, uploadManualDraft, uploadReviewFile, validReviewKey, ReviewInputError } from "@/lib/dispatchReviewFiles";

const pin = z.object({ jobId: z.uuid(), version: z.number().int().min(0) });
const revisionMode = z.enum(['artwork','layers']).optional();
const decision = pin.extend({ action: z.enum(["plate", "approve", "revise", "retry"]), revisionMode, note: z.string().trim().max(2000).optional(), selectedVersion:z.number().int().positive().optional(), buyerMessageId:z.string().min(1).max(64).optional() });

async function checkLayerFiles(row:ReviewRow | null, version:number) {
  if (!row?.canReviseLayers || row.version!==version || !row.effectKey || !row.psdKey ||
      !validReviewKey(row.jobId,'effect',row.effectKey) || !validReviewKey(row.jobId,'psd',row.psdKey))
    throw new ReviewInputError('请核对最新整套成稿和分层原件',409);
  try {
    await Promise.all([assertAliyunOSSObjectExists(row.effectKey),assertAliyunOSSObjectExists(row.psdKey)]);
  } catch { throw new ReviewInputError('原效果图或 PSD 不可访问，未启动返修',409); }
}
function imageFileName(label: string, key: string) {
  const suffix = /\.(png|jpe?g|webp|avif)$/i.exec(key)?.[1]?.toLowerCase();
  return suffix ? label + "." + suffix : label;
}

async function reviewImageDownload(key: string, label: string) {
  const name = imageFileName(label, key);
  return { url: await getAliyunOSSDownloadUrl(key, name, 1800), name };
}

// Some orders were delivered manually before a review job (or version history) existed.
async function publishedFiles(orderId: string) {
  const rows = await (await getDb()).select({version:deliveries.version, image:deliveries.comparisonImageUrl,
    at:deliveries.deliveredAt, legacyImage:orders.comparisonImageUrl, legacyAt:orders.deliveredAt})
    .from(orders).leftJoin(deliveries,eq(deliveries.orderId,orders.id))
    .where(eq(orders.id,orderId)).orderBy(asc(deliveries.version));
  return rows.map(row=>({version:row.version ?? 0, at:deliveryIsoTime(row.version == null ? row.legacyAt : row.at),
    url:deliveryImageUrl(orderId,row.version ?? 0,row.version == null ? row.legacyImage : row.image)}));
}

function reviewLifetime() {
  // Status polling should reuse the same image URL until the next signing window.
  const now = Math.floor(Date.now() / 1000);
  return 1800 - (now % 900);
}

function reviewThumbnail(key: string) {
  return getAliyunOSSProcessedUrl(key, "image/resize,m_lfit,w_960,h_960/quality,q_80/format,webp", reviewLifetime());
}

async function signedDraft(row: ReviewRow, version: number | null, files: Pick<ReviewRow, 'effectKey' | 'psdKey' | 'comparisonKey'> = row) {
  const {jobId, orderNumber, title} = row;
  // Leave space for the order number, draft version and extension even with long Chinese titles.
  const shortTitle = Array.from(title).slice(0, 40).join('').replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim();
  const name = `${orderNumber}${version === null ? '' : `-V${version}`}-${shortTitle}`;
  const key = (kind: "effect" | "psd" | "comparison", value: string | null) => value && validReviewKey(jobId, kind, value) ? value : null;
  const effect = key("effect", files.effectKey), psd = key("psd", files.psdKey), comparison = key("comparison", files.comparisonKey);
  const [effectUrl,effectDownload,psdUrl,comparisonUrl,effectPreviewUrl] = await Promise.all([effect && getAliyunOSSUrl(effect,reviewLifetime()),
    effect && reviewImageDownload(effect, name + "-效果图"), psd && getAliyunOSSDownloadUrl(psd,name + ".psd",1800),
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

// A text reply can resolve a withdrawn repair without changing the job version.
async function closedRepairTicket(row: ReviewRow) {
  if (row.status !== 'closed' || !['delivered','completed'].includes(row.orderStatus)) return null;
  const [last] = await (await getDb()).select({no:afterSaleWork.ticketNo,state:tickets.ticketState})
    .from(afterSaleWork).leftJoin(tickets,and(eq(tickets.orderId,afterSaleWork.orderId),eq(tickets.ticketNo,afterSaleWork.ticketNo)))
    .where(and(eq(afterSaleWork.orderId,row.orderId),eq(afterSaleWork.jobId,row.jobId),lte(afterSaleWork.jobVersion,row.version)))
    .orderBy(desc(afterSaleWork.jobVersion)).limit(1);
  if (!last?.no) return null;
  return last.state === 'open' ? {latestBuyerMessageId:await latestTicketBuyerMessage(await getDb(),row.orderId,last.no,'open')}
    : last.state === 'resolved' ? {resolvedTicketNo:last.no} : null;
}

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
    if (!actor?.isAdmin) return reviewJson({ message: "需要审稿权限" }, 403);
    const id = request.nextUrl.searchParams.get("job");
    const targeted = id === null ? null : await dispatchAutomation.get(z.uuid().parse(id), request.nextUrl.searchParams.get("archive") === "1");
    if (request.nextUrl.searchParams.get('previews') === '1') {
      if (targeted?.status !== 'review' || !targeted.effectKey || !validReviewKey(targeted.jobId,'effect',targeted.effectKey))
        return reviewJson({previews:[]});
      const source = getAliyunOSSKeyFromUrl(targeted.sourceImageUrl);
      return reviewJson({previews:await Promise.all([source && reviewThumbnail(source), reviewThumbnail(targeted.effectKey)])});
    }
    const closedTicket = targeted ? await closedRepairTicket(targeted) : null;
    let revision: string | undefined;
    if (targeted && ['processing','queued','closed'].includes(targeted.status)) {
      // Keep heartbeat changes out of the version; refresh signed links at least every 10 minutes.
      const { workerStage, workerProgressAt, updatedAt, ...content } = targeted;
      revision = createHash('sha256').update(JSON.stringify([
        actor.id, actor.isAdmin, request.nextUrl.searchParams.get('archive'), content, closedTicket, Math.floor(Date.now() / 600000),
      ])).digest('hex');
      if (request.headers.get('x-review-revision') === revision) {
        return reviewJson({ revision, progress: { jobId: id, worker: workerProgress(targeted), updatedAt } });
      }
    }
    const rows = id === null ? await dispatchAutomation.list() : targeted ? [targeted] : [];
    const jobIds = rows.map(row => row.jobId);
    const approvedOrders = new Map(targeted ? [] : rows.filter(row => row.status === 'approved').map(row => [row.orderId, row.version]));
    const [history, snapshots, failures, work, decisions, published, starts, listApprovals] = await Promise.all([dispatchAutomation.reviewHistory(jobIds),
      id === null ? [] : dispatchAutomation.draftHistory(jobIds),
      targeted ? (await getDb()).select().from(artworkFailures)
        .where(eq(artworkFailures.jobId,targeted.jobId)).orderBy(asc(artworkFailures.version)) : [],
      targeted ? (await getDb()).select({ clientId:afterSaleWork.clientId, version: afterSaleWork.jobVersion, ticketNo: afterSaleWork.ticketNo, deliveryVersion: afterSaleWork.deliveryVersion,
        artistCheck:afterSaleWork.artistCheck, reviewerId:afterSaleWork.actorId, reviewerName: users.username, note: afterSaleWork.note, attachments: afterSaleWork.attachments, createdAt: afterSaleWork.createdAt })
        .from(afterSaleWork).leftJoin(users, eq(users.id, afterSaleWork.actorId))
        .where(and(eq(afterSaleWork.jobId,targeted.jobId),lte(afterSaleWork.jobVersion,targeted.version))).orderBy(asc(afterSaleWork.jobVersion)) : [],
      targeted ? (await getDb()).select({version:automationApprovals.version,deliveryVersion:automationApprovals.deliveryVersion,selected:automationApprovals.selectedVersion,reviewerId:automationApprovals.reviewerId,by:users.username,at:automationApprovals.approvedAt})
        .from(automationApprovals).leftJoin(users,eq(users.id,automationApprovals.reviewerId)).where(eq(automationApprovals.orderId,targeted.orderId)).orderBy(asc(automationApprovals.version)) : [],
      targeted && ['delivered','completed'].includes(targeted.orderStatus) ? publishedFiles(targeted.orderId) : [],
      targeted && ['delivered','completed'].includes(targeted.orderStatus) ? (await getDb()).select().from(afterSaleStarts)
        .where(eq(afterSaleStarts.jobId,targeted.jobId)).orderBy(asc(afterSaleStarts.version)) : [],
      approvedOrders.size ? (await getDb()).select({orderId:automationApprovals.orderId,version:automationApprovals.version,selected:automationApprovals.selectedVersion})
        .from(automationApprovals).where(inArray(automationApprovals.orderId,[...approvedOrders.keys()])).orderBy(asc(automationApprovals.version)) : []]);
    // A reviewer can approve an older draft. Name both files for the selected draft, not the decision.
    const selectedVersions = new Map<string, number>();
    for (const approval of listApprovals) {
      if (approval.version <= (approvedOrders.get(approval.orderId) ?? -1)) selectedVersions.set(approval.orderId, approval.selected ?? approval.version);
    }
    const approved = targeted && decisions.findLast(d => d.version <= targeted.version);
    if (approved) selectedVersions.set(targeted.orderId, approved.selected ?? approved.version);
    const participantIds = new Set<string>();
    for (const start of starts) participantIds.add(start.artistId);
    for (const {draft} of snapshots) {
      if (draft.submittedById && (draft.source !== 'replacement' || actor.isAdmin)) participantIds.add(draft.submittedById);
    }
    for (const row of rows) {
      if (actor.isAdmin && row.reviewerId) participantIds.add(row.reviewerId);
      if (row.artistId) participantIds.add(row.artistId);
    }
    for (const entry of [...Array.from(history.values()).flat(), ...work, ...decisions]) {
      if (actor.isAdmin && entry.reviewerId) participantIds.add(entry.reviewerId);
    }
    const profiles = await accountProfiles([...participantIds]);
    const items = await Promise.all(rows.map(async row => {
      const currentDraftVersion = row.status === 'approved' ? selectedVersions.get(row.orderId) ?? row.version : row.status === 'review' ? row.version : null;
      const sources = [...new Set([row.sourceImageUrl, ...row.sourceImageUrls].filter(Boolean))];
      const [sourceImages, currentFiles] = await Promise.all([
        Promise.all(sources.map(async (source, index) => {
          const key = getAliyunOSSKeyFromUrl(source);
          const label = row.title + "-原照" + (index + 1);
          const localAsset = /^\/assets\/(?:[\w-]+\/)*[\w.-]+\.(?:png|jpe?g|webp)$/i.test(source);
          const download = key ? await reviewImageDownload(key, label)
            : localAsset ? { url: source, name: imageFileName(label, source) } : null;
          return { url: await refreshAliyunOSSUrlFromUrl(source, reviewLifetime()), previewUrl: key ? await reviewThumbnail(key) : null, download };
        })),
        signedDraft(row,currentDraftVersion),
      ]);
      const changedAt = history.get(row.jobId)?.findLast(message=>message.kind === 'buyer')?.version ?? -1;
      const currentWork = work.findLast(entry => entry.version <= row.version);
      const activeTicketNo = row.status === 'approved' || row.status === 'closed' ? null : currentWork?.ticketNo ?? null;
      const latestBuyerMessageId = !targeted || row.status !== 'review' ? closedTicket?.latestBuyerMessageId ?? null
        : activeTicketNo ? await latestTicketBuyerMessage(await getDb(), row.orderId, activeTicketNo)
        : row.orderStatus === 'in_progress' ? await latestOrderBuyerNote(await getDb(),row.orderId) : null;
      const drafts = await Promise.all(snapshots.filter(({draft}) => draft.jobId === row.jobId && draft.version <= row.version).map(async ({draft,returnedAt,returnNote}) => {
        const approved=decisions.filter(d=>(d.selected ?? d.version)===draft.version && d.version<=row.version).at(-1);
        const files = draft.version === currentDraftVersion && row.effectKey === draft.effectKey && row.psdKey === draft.psdKey &&
          row.comparisonKey === draft.comparisonKey ? currentFiles : await signedDraft(row,draft.version,draft);
        const reviewPoints = await signedReviewPoints(row.jobId,draft.checks);
        const plate = (history.get(row.jobId) ?? []).find(message=>message.version === draft.version && message.kind === "plate");
        const obsolete = draft.version <= changedAt || draft.version < (currentWork?.version ?? 0) || draft.checks?.supersededBeforeReview === true;
        return { reviewPoints, obsolete, version:draft.version, round:draft.round, fileVersion:draft.fileVersion, source:draft.source, label:dispatchDraftLabel(draft.round,draft.fileVersion),
          submittedBy:draft.submittedById && (draft.source !== 'replacement' || actor.isAdmin) ? profiles.get(draft.submittedById) : undefined,
          createdAt:deliveryIsoTime(draft.createdAt), checks:draft.checks, ...files,
          flatApprovedAt:plate?.createdAt, status:approved ? "approved" : plate ? "approved" : returnedAt ? "returned" : draft.version === row.version && row.status === "review" ? "review" : "superseded",
          approvedBy:actor.isAdmin ? approved?.by : undefined, decidedAt:deliveryIsoTime(approved?.at || returnedAt), returnNote };
      }));
      const sourceImageUrls = sourceImages.map(image => image.url);
      // Old image-only approvals may have a public delivery but no internal draft snapshot.
      const snapshotsWithImage = new Set(drafts.filter(d=>d.effectUrl).map(d=>d.version));
      const linked = new Set(decisions.filter(d=>snapshotsWithImage.has(d.selected ?? d.version)).map(d=>d.deliveryVersion));
      const priorDeliveries = published.filter(d=>!linked.has(d.version));
      const reviewHistory = await Promise.all((history.get(row.jobId) || []).map(async ({reviewerId,reviewerName,...message}) => ({
        ...message, ...(actor.isAdmin ? {reviewerId,reviewerName,reviewerAccount:profiles.get(reviewerId)} : {reviewerName:message.kind === 'buyer' ? '买家' : '审核员'}), draftVersion: drafts.find(draft => draft.version === message.version)?.version ?? null,
        round: drafts.find(draft => draft.version === message.version)?.round ?? null, attachments: await Promise.all(message.attachments.map(image => signReviewScreenshot(row.jobId, image))),
      })));
      const withdrawn = new Set(reviewHistory.filter(m=>m.version<=row.version).map(m=>withdrawnRepair(work,m)?.version));
      const workHistory = await Promise.all(work.map(async entry => ({
        ...(entry.clientId.startsWith('auto') && {kind:'automatic',withdrawn:withdrawn.has(entry.version)}),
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
      return { activeTicketNo, latestBuyerMessageId, reviewPoints:await signedReviewPoints(row.jobId,row.checks), reviewOwnership:reviewOwnership(row,actor,row.reviewerId ? profiles.get(row.reviewerId) : undefined), decisions:decisions.filter(d=>d.version<=row.version).map(d=>({version:d.version,deliveryVersion:d.deliveryVersion,selected:d.selected??d.version,by:actor.isAdmin ? d.by : "审核员",reviewerAccount:actor.isAdmin ? profiles.get(d.reviewerId) : undefined,at:deliveryIsoTime(d.at)})), artist: {...(row.artistId ? profiles.get(row.artistId) : undefined), name:row.artistName, avatar:row.artistAvatar ? await refreshAliyunOSSUrlFromUrl(row.artistAvatar,1800) : null}, worker, mode:row.mode, failureHistory, workHistory, reviewHistory, drafts, round:row.round, currentDraftVersion:row.effectKey ? currentDraftVersion : null, jobId: row.jobId, orderId: row.orderId, orderNumber: row.orderNumber, orderStatus: row.orderStatus, ...activeMaterialFields(row), deliveryHours: row.deliveryHours, title: row.title, sourceImageUrl: sourceImageUrls[0], sourceImageUrls,
        starts:starts.filter(start=>start.version<=row.version).map(start=>({version:start.version,at:deliveryIsoTime(start.startedAt),plate:start.plate,by:profiles.get(start.artistId)})),
        priorDeliveries, sourcePreviewUrls: sourceImages.map(image => image.previewUrl), sourceDownloads: sourceImages.map(image => image.download), ...currentFiles, deadline: row.deadline, notes: row.note, hollow: row.hollow, originalHollow: row.originalHollow,
        resolvedTicketNo:closedTicket?.resolvedTicketNo ?? null, intervention:row.intervention, status: row.status === "failed" ? "intervention" : row.status === "approved" ? "delivered" : row.status,
        imageOnly:isImageOnly(row.materialTemplate), singleReview:row.singleReview, templateKind:reviewTemplate(row.material,row.materialTemplate)?.kind,
        canReviseLayers:row.canReviseLayers && !!currentFiles.psdUrl && !!currentFiles.effectUrl && !row.intervention &&
          (!targeted || snapshots.some(({draft})=>draft.version===row.version && draft.source==='worker' && draft.effectKey===row.effectKey && draft.psdKey===row.psdKey)),
        revisionMode:row.revisionMode,
        failureStage:row.status === 'failed' ? row.workerStage : undefined, replyUntil:row.replyUntil,
        version: row.version, attempt: row.attempt, checks: row.checks, reason: row.error, issue: targeted ? await signIssue(row.jobId, row.issue) : null, revisionNote: row.revisionNote, updatedAt: row.updatedAt };
    }));
    return reviewJson({ items, revision });
  } catch (error) { return reviewError(error); }
}

export async function POST(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin) return reviewJson({ message: "需要审稿权限" }, 403);
    if (request.headers.get("sec-fetch-site") === "cross-site") return reviewJson({ message: "请在审稿页面执行此操作" }, 403);
    if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
      const data = await request.formData();
      const { jobId, version } = pin.parse({ jobId: data.get("jobId"), version: data.has("version") ? Number(data.get("version")) : null });
      const action = z.enum(["revise", "replace", "supplement"]).parse(data.get("action"));
      const mode = revisionMode.parse(data.get('revisionMode') ?? undefined);
      if (data.getAll('revisionMode').length>1 || (mode && action!=='revise')) throw new ReviewInputError('修改方式无效');
      const existing = await dispatchAutomation.get(jobId);
      if (existing && !mayReviewOrder(existing,actor)) throw new ReviewInputError("请先接手此订单的审核",403);
      if (existing?.intervention) throw new ReviewInputError('订单已暂停，请先处理买家请求',409);
      if (!existing || existing.version !== version || !(action === "supplement" ? ["queued","processing"] : ["review","failed"]).includes(existing.status))
        throw new ReviewInputError("稿件已更新，请刷新后重试", 409);
      if (existing.revisionMode==='layers') throw new ReviewInputError('仅修改分层已锁定原稿，不能补充或替换',409);
      if (action === "revise" || action === "supplement") {
        const note = z.string().trim().max(2000).parse(data.get("note") ?? "");
        const artistCheck = z.enum([...artistCheckIds,'auto'] as const).optional().parse(data.get("artistCheck") ?? undefined);
        const files = data.getAll("files");
        const selectedVersion = data.has('selectedVersion') ? z.number().int().positive().parse(Number(data.get('selectedVersion'))) : version;
        const buyerMessageId = z.string().min(1).max(64).optional().parse(data.get('buyerMessageId') ?? undefined);
        if (mode==='layers') {
          if (!note || artistCheck || selectedVersion!==version || files.length || [...data.values()].some(value=>value instanceof File))
            throw new ReviewInputError('仅修改分层必须选择最新成稿并填写文字说明，不能添加标注或附件');
          await checkLayerFiles(existing,version);
        }
        if (files.length > MAX_DISPATCH_REVISION_ATTACHMENTS) throw new ReviewInputError(`最多可添加 ${MAX_DISPATCH_REVISION_ATTACHMENTS} 个附件`);
        const screenshots = await Promise.all(files.map(async file => {
          if (!(file instanceof File)) throw new ReviewInputError("附件文件无效");
          return { key: await uploadReviewFile(jobId, "annotation", file), name: file.name.trim().slice(0,255) || "修改附件", size: file.size };
        }));
        return reviewJson({ success: true, ...await dispatchAutomation.decide(jobId, version, action, note, undefined, actor.id, screenshots, selectedVersion, artistCheck, buyerMessageId, mode) });
      }
      const effect = data.get("effect"), psd = data.get("psd");
      const imageOnly = isImageOnly(existing.materialTemplate);
      if (psd && imageOnly) throw new ReviewInputError("本单只交付成稿，无需上传 PSD");
      if (!effect && !psd) throw new ReviewInputError("请选择要替换的文件");
      const failedSingleReview = existing.singleReview && existing.status === "failed";
      if (!imageOnly && !failedSingleReview && existing.checks?.flatStage === "preview")
        throw new ReviewInputError("请先确认平面稿",409);
      if (effect && existing.checks?.flatStage === "approved")
        throw new ReviewInputError("画面已确认，请退回修改后重新确认平面稿",409);
      if (!imageOnly && failedSingleReview && (!effect || !psd))
        throw new ReviewInputError("请同时上传效果图和 PSD");
      const {effectKey,psdKey} = await uploadManualDraft(jobId,effect,psd);
      const assets = { ...(effectKey && {effectKey}), ...(psdKey && {psdKey}) };
      return reviewJson({ success: true, ...await dispatchAutomation.decide(jobId, version, "replace", undefined, assets, actor.id) });
    }
    if (!request.headers.get("content-type")?.includes("application/json")) throw new ReviewInputError("请求格式无效", 415);
    const body = await request.json();
    const { jobId, version, action, note, selectedVersion, buyerMessageId, revisionMode:mode } = decision.parse(body);
    if (mode==='layers') {
      decision.strict().parse(body);
      await checkLayerFiles(await dispatchAutomation.get(jobId),version);
    }
    return reviewJson({ success: true, ...await dispatchAutomation.decide(jobId, version, action, note, undefined, actor.id, [], selectedVersion, undefined, buyerMessageId, mode) });
  } catch (error) { return reviewError(error); }
}
