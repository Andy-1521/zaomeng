import { DispatchAutomationError, requireNoIntervention } from "@/lib/dispatchAutomationError";
import { requestedHollow, revisionFinish, revisionHollow } from "@/lib/dispatchRevisionFinish";
import { buyerTicketMessages, isBuyerChatNote } from '@/lib/dispatchTicketMessages';
import { inferArtistCheck } from '@/lib/dispatchArtistLearning';
import { cancellationPending } from '@/lib/dispatchCancellation';
import { dispatchHeld } from './dispatchHolds';
import {requirementSummary} from '@/lib/dispatchReception';
import {servicePilot} from '@/lib/servicePilot';
import {revisionConversation} from '@/lib/dispatchRevisionConversation';
import { queueReceivedDelivery } from "./dispatchMarketSubmission";
import { requireReviewOwner } from "./dispatchReviewer";
import type { WorkerStage } from "@/lib/dispatchWorkerStage";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { and, asc, desc, eq, exists, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { artistCheckIds, artistCheckInstructions, type ArtistCheckId } from "@/lib/dispatchArtistChecks";
import { automationArtistIds, maxProductionSlots } from "@/lib/dispatchAutomationArtists";
import { readDevelopmentPilot, readDispatchTrial, readResidentTest, type DispatchTrial } from "@/lib/dispatchTrial";
import { readResidentRecovery } from '@/lib/dispatchResidentRecovery';
import { dispatchPricing } from '@/lib/diamondWallet';
import { caseTemplates, isImageOnly, requiresInitialPsdPair } from "@/lib/dispatchTemplates";
import { getDispatchDesignerName } from "@/lib/dispatchDesignerAccount";
import { deliveryIsoTime, nextDeliveryVersions } from "@/lib/dispatchDeliveryHistory";
import { getDb } from "./client";
import { marketItems, dispatchRevisionMessages as chat, dispatchOrders as orders, dispatchDeliveryVersions as deliveries, users } from "./shared/schema";
import { artworkFailures, afterSaleWork, afterSaleStarts, automationSettings, automationJobs as jobs, automationApprovals as approvals, automationReviewMessages as messages, automationDrafts as drafts, type ArtworkIssue, type ReviewScreenshot } from "./shared/dispatchAutomationSchema";
import { buyerMessages } from "./dispatchOrderManager";
import type { ArtistUsage } from '@/lib/dispatchArtistUsage';
import { saveArtistUsage } from './dispatchArtistUsage';

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0];
type Job = typeof jobs.$inferSelect;
type Draft = typeof drafts.$inferSelect;
type RevisionMode = 'artwork' | 'layers';
type Order = typeof orders.$inferSelect;

// Only a later adopted worker draft can turn an opted-in finding into a
// reusable check. A buyer edit or reassignment starts a different brief.
async function learnFromRevision(tx:Transaction, chosen:Draft, fromVersion:number) {
  if (chosen.source!=='worker' || !chosen.submittedById) return;
  const events=await tx.select({kind:messages.kind,version:messages.version,note:messages.note,
    checkArtistId:messages.checkArtistId,artistCheck:messages.artistCheck,
    draft:{source:drafts.source,submittedById:drafts.submittedById,version:drafts.version,checks:drafts.checks}})
    .from(messages).leftJoin(drafts,and(eq(drafts.jobId,messages.jobId),eq(drafts.version,messages.version)))
    .where(and(eq(messages.jobId,chosen.jobId),sql`${messages.version} >= ${fromVersion} AND ${messages.version} < ${chosen.version}`,
      or(inArray(messages.kind,['buyer','reassign']),and(eq(messages.kind,'revise'),eq(messages.checkArtistId,chosen.submittedById),isNull(messages.artistCheck)))))
    .orderBy(desc(messages.version));
  for (const feedback of events) {
    if (feedback.kind!=='revise') break;
    const artistCheck=inferArtistCheck(feedback,feedback.draft,chosen);
    if (artistCheck) await tx.update(messages).set({artistCheck})
      .where(and(eq(messages.jobId,chosen.jobId),eq(messages.version,feedback.version),isNull(messages.artistCheck)));
  }
  // A buyer preference is not a defect. Learn only a known edge correction on
  // the same artist's delivered original and a different, human-adopted result.
  if (!fromVersion || !chosen.checks?.visualPassed || !chosen.checks.photoshopReopened || chosen.checks.supersededBeforeReview) return;
  const [repair]=await tx.select().from(afterSaleWork).where(and(eq(afterSaleWork.jobId,chosen.jobId),
    eq(afterSaleWork.jobVersion,fromVersion),eq(afterSaleWork.actorId,'system:dispatch-service')));
  if (!repair || repair.note!=='清理图案边缘的白边，保留原有白色图案和细线，其他区域不变。' || events.some(e=>e.kind!=='revise')) return;
  const [prior]=await tx.select().from(drafts).where(and(eq(drafts.jobId,chosen.jobId),eq(drafts.version,fromVersion-1)));
  if (prior?.source==='worker' && prior.submittedById===chosen.submittedById && prior.checks?.flatSha256 && chosen.checks.flatSha256 &&
      prior.checks.flatSha256!==chosen.checks.flatSha256 && chosen.version>fromVersion)
    await tx.update(afterSaleWork).set({artistCheck:'edges',checkArtistId:chosen.submittedById})
      .where(and(eq(afterSaleWork.jobId,chosen.jobId),eq(afterSaleWork.jobVersion,fromVersion),isNull(afterSaleWork.artistCheck)));
}
export async function latestOrderBuyerNote(db: Pick<Transaction, 'select'>, orderId: string) {
  const rows = await db.select({id:chat.id, text:chat.text, attachments:chat.attachments, clientId:chat.clientId})
    .from(chat).where(and(eq(chat.orderId,orderId),eq(chat.beforeDelivery,true),eq(chat.role,'buyer')))
    .orderBy(desc(chat.createdAt),desc(chat.id));
  return rows.find(isBuyerChatNote)?.id ?? null;
}

export async function currentTicketBuyerMessages(db: Pick<Transaction, 'select'>, orderId: string, ticketNo: number,
    state: 'open' | 'working' = 'working') {
  const rows = await db.select({id:chat.id, role:chat.role, ticketNo:chat.ticketNo, ticketState:chat.ticketState, quotedTicket:chat.quotedTicket})
    .from(chat).where(and(eq(chat.orderId, orderId), eq(chat.role, 'buyer'), eq(chat.beforeDelivery, false)))
    .orderBy(asc(chat.createdAt), asc(chat.id));
  const messages = buyerTicketMessages(rows, ticketNo);
  return messages[0]?.ticketState === state ? messages : [];
}

export async function latestTicketBuyerMessage(db: Pick<Transaction, 'select'>, orderId: string, ticketNo: number,
    state: 'open' | 'working' = 'working') {
  return (await currentTicketBuyerMessages(db, orderId, ticketNo, state)).at(-1)?.id ?? null;
}
export type DraftAssets = { effectKey: string; psdKey: string; comparisonKey?: string | null; checks?: Record<string, unknown> | null };
export type ArchivedAssets = Omit<DraftAssets, "psdKey"> & { psdKey: string | null };
// These fields describe a server-owned review decision, never worker assertions.
const flatApprovalFields = ["flatStage", "flatEffect", "flatComparison", "flatReviewer", "flatVersion", "flatApprovedAt", "flatSha256"];
const reviewFields = new Set([...flatApprovalFields, "singleReview", "retryRevision", "repairBaseVersion", "revisionHollow", "templateChanged", "supersededBeforeReview", "psdReplaced", "psdChecks", "revisionMode", "layerRevision", "layersOnlyRevision", "layerUploadDigest"]);
function workerChecks(checks?: Record<string, unknown> | null) {
  return Object.fromEntries(Object.entries(checks ?? {}).filter(([key]) => !reviewFields.has(key)));
}

// The worker merges PSD results over the flat report, including dimensions and visual checks.
// Only the approved preview snapshot can supply those fields after a manual PSD change.
const pictureFields = new Set(["width", "height", "hollow", "proposedHollow", "finishBasis", "visualReview", "buyerReview",
  "visualPassed", "requiresVisualAttention", "revisionRegions", "revisionException"]);
function replacedPsdChecks(checks:Job['checks'], flat?:Draft) {
  const approved = checks?.flatStage === "approved";
  const preview = approved && flat && !flat.psdKey && flat.version === checks.flatVersion && flat.checks?.flatStage === "preview" &&
    flat.effectKey === checks.flatEffect && flat.comparisonKey === checks.flatComparison ? flat.checks : null;
  const approval = Object.entries(checks ?? {}).filter(([key]) => key === "reviewPoints" || (approved && flatApprovalFields.includes(key)));
  return { ...Object.fromEntries(approval), ...revisionFinish(checks), psdReplaced:true,
    ...Object.fromEntries(Object.entries(preview ?? {}).filter(([key]) => pictureFields.has(key))) };
}

async function loadReplacementChecks(tx:Transaction, jobId:string, checks:Job['checks']) {
  const [flat] = checks?.flatStage === "approved" && typeof checks.flatVersion === "number"
    ? await tx.select().from(drafts).where(and(eq(drafts.jobId,jobId),eq(drafts.version,checks.flatVersion))) : [];
  return replacedPsdChecks(checks,flat);
}

// A replacement artist may resume the approved plate, not inherit the previous
// artist's PSD or its checks. The submitted file pair stays in the draft archive.
async function archivedPlate(tx:Transaction, job:Job, confirmedFinish?:boolean) {
  const checks = job.checks;
  if (checks?.flatStage !== 'approved' || typeof checks.flatVersion !== 'number' || !checks.flatReviewer) return;
  const [flat] = await tx.select().from(drafts).where(and(eq(drafts.jobId,job.id),eq(drafts.version,checks.flatVersion)));
  if (!flat || flat.psdKey || flat.checks?.flatStage !== 'preview' ||
      flat.checks.supersededBeforeReview || !flat.comparisonKey || flat.effectKey !== checks.flatEffect ||
      flat.comparisonKey !== checks.flatComparison || job.effectKey !== flat.effectKey || job.comparisonKey !== flat.comparisonKey) return;
  const finish = revisionHollow(checks) ?? confirmedFinish;
  if (job.status === 'closed') {
    // Re-entering the public queue is not an explicit reviewer handoff. Require
    // the original approval event as well as the matching, unmodified proof.
    if (checks.templateChanged || flat.checks.flatEffect !== flat.effectKey || flat.checks.flatComparison !== flat.comparisonKey ||
        flat.checks.flatSha256 !== checks.flatSha256 || (finish !== undefined && flat.checks.hollow !== finish)) return;
    const [approval] = await tx.select({reviewer:messages.reviewerId}).from(messages)
      .where(and(eq(messages.jobId,job.id),eq(messages.version,flat.version),eq(messages.kind,'plate')));
    if (approval?.reviewer !== checks.flatReviewer) return;
  }
  return {psdKey:null,checks:{...flat.checks,...(finish !== undefined && {revisionHollow:finish}),templateChanged:undefined,flatStage:'approved',
    flatReviewer:checks.flatReviewer,flatVersion:flat.version,flatApprovedAt:checks.flatApprovedAt}};
}

export async function restartApprovedPlate(tx:Transaction, job:Job) {
  if (job.checks?.flatStage !== 'approved' || !job.psdKey) return;
  const plate = await archivedPlate(tx,job);
  if (!plate) throw new DispatchAutomationError(409,'未能核对已确认的平面稿，请退回修改后再改派');
  return plate;
}

function legacyPsdReport(checks:Job['checks']) {
  return checks?.flatStage === "approved" && (checks.psdReplaced !== true || checks.psdChecks !== undefined);
}
function verifyFinish(job: Job, checks?: DraftAssets['checks']) {
  const expected = revisionHollow(job.checks);
  if (expected !== undefined && checks?.hollow !== expected)
    throw new DispatchAutomationError(409, `本轮要求${expected ? '镂空' : '实底'}，请按最新要求重新核对稿件`);
}
function productionFinish(order: typeof orders.$inferSelect, checks: Job['checks']) {
  const hollow = revisionHollow(checks) ?? order.hollow;
  return { ...revisionFinish(checks), hollow, hollowDetails: hollow ? order.hollowDetails : null,
    hollowAttachments: hollow ? order.hollowAttachments : [] };
}
export function resetFlatApproval(checks: Job['checks'], note?: string) {
  requireUnlockedArtwork(checks);
  const finish = {...revisionFinish(checks, note), ...(checks?.templateChanged === true && {templateChanged:true}),
    ...(checks?.revisionMode === 'artwork' && {revisionMode:'artwork'})};
  if (checks?.singleReview === true || finish.revisionHollow !== revisionHollow(checks)) return {...finish, flatStage:"preview"};
  return checks?.flatStage ? {...workerChecks(checks), ...finish, flatStage:"preview"} : checks;
}
export { DispatchAutomationError } from "@/lib/dispatchAutomationError";

const now = sql`UTC_TIMESTAMP(3)`;
const leaseExpiry = sql`DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 10 MINUTE)`;
const leaseExpired = sql`${jobs.leaseExpiresAt} <= UTC_TIMESTAMP(3)`;
const readyQueued = and(eq(jobs.status, "queued"), or(isNull(jobs.replyUntil), sql`${jobs.replyUntil} <= UTC_TIMESTAMP(3)`));
const reclaimable = or(readyQueued, and(eq(jobs.status, "processing"), leaseExpired,
  sql`${jobs.leaseRound} < 3`));
const conflict = () => new DispatchAutomationError(409, "任务状态或版本已更新，请刷新后重试");
const trialUnavailable = () => new DispatchAutomationError(403, '开发试单未启用或不在有效期内');

type Resident = NonNullable<ReturnType<typeof readResidentTest>>;
type Recovery = NonNullable<ReturnType<typeof readResidentRecovery>>;
const residentOrder = (resident:Resident) => and(sql`CAST(${orders.userId} AS BINARY) = ${resident.buyerId}`,
  sql`UNIX_TIMESTAMP(${orders.createdAt}) * 1000 >= ${resident.from}`,
  eq(orders.workerScope,'normal'),eq(orders.allowMarketListing,false));
const modelFailure = '未获得可验证的生图回执，请核对上游';

// Lock the original order and job before admitting either the single continuation or
// the next image-only order. A queued status alone is not an authorization to spend.
async function verifiedResidentRecovery(tx:Transaction, resident:Resident, proof:Recovery, state:'failed'|'queued'|'review') {
  const reviewed = state === 'review';
  const [locked] = await tx.select({job:jobs,order:orders}).from(orders).innerJoin(jobs,eq(jobs.orderId,orders.id))
    .where(and(residentOrder(resident),eq(orders.id,proof.orderId),eq(jobs.id,proof.jobId),eq(orders.status,'in_progress'),
      sql`NOT ${dispatchHeld}`,eq(orders.deliveryHours,24),sql`UNIX_TIMESTAMP(${orders.createdAt}) + 86400 >= UNIX_TIMESTAMP()`,
      sql`(SELECT COUNT(*) FROM dispatch_automation_jobs) = 1`,
      sql`(SELECT COUNT(*) FROM dispatch_automation_drafts) = ${reviewed ? 1 : 0}`,
      sql`NOT EXISTS (SELECT 1 FROM dispatch_automation_approvals)`,sql`NOT EXISTS (SELECT 1 FROM dispatch_delivery_versions)`,
      sql`NOT EXISTS (SELECT 1 FROM dispatch_automation_review_messages)`)).for('update',{skipLocked:true});
  if (!locked) return false;
  const {order,job} = locked;
  if (order.id !== proof.orderId || order.orderNumber !== proof.orderNumber || isImageOnly(order.materialTemplate) ||
      !order.designerUserId || order.deliveredAt || job.id !== proof.jobId || job.orderId !== order.id || !job.singleReview ||
      job.mode !== 'automation' || job.productionArtistId || job.status !== state || job.round !== 0 || job.leaseRound !== 1 ||
      job.attempt !== (reviewed ? 2 : 1) || job.version !== (reviewed ? 5 : state === 'queued' ? 3 : 2) ||
      job.leaseExpiresAt || job.questionId || job.replyUntil || job.issue || job.revisionNote || job.revisionAttachments?.length) return false;
  if (reviewed) {
    if (!job.lease || job.error || !job.effectKey || !job.psdKey || !job.comparisonKey || job.checks?.singleReview !== true ||
        job.checks.visualPassed !== true || job.checks.photoshopReopened !== true) return false;
  } else if (job.lease || job.effectKey || job.psdKey || job.comparisonKey || job.workerStage !== 'model' ||
      job.checks?.flatStage !== 'preview' || Object.keys(job.checks).length !== 1 ||
      (state === 'failed' ? !job.error?.startsWith(modelFailure) : job.error !== null)) return false;
  const [admin] = await tx.select({id:users.id}).from(users)
    .where(and(eq(users.id,proof.adminId),eq(users.isAdmin,true),eq(users.isActive,true))).for('share');
  if (admin?.id !== proof.adminId) return false;
  // An existing 24-hour private order may predate the reduction. Require its exact full ordinary debit.
  const currentPrice = dispatchPricing(24, false).list;
  const [charge,duplicate] = await tx.select({valid:sql<number>`kind='dispatch' AND CAST(reference_id AS BINARY) = ${order.orderNumber}
    AND ordinary_delta=-list_cents AND vip_delta=0 AND list_cents IN (${currentPrice},540)`}).from(sql`diamond_entries`)
    .where(sql`CAST(user_id AS BINARY) = ${order.userId} AND CAST(reference_id AS BINARY) IN
      (${order.orderNumber}, ${order.orderNumber.slice(2)}, ${order.id}) AND kind IN ('dispatch','dispatch-refund')`).limit(2).for('share');
  if (!charge?.valid || duplicate) return false;
  const [failure,extra] = await tx.select().from(artworkFailures).limit(2).for('share');
  if (Date.now() >= proof.until) return false;
  return state === 'failed' ? !failure : !!failure && !extra && failure.jobId === job.id && failure.version === 2 &&
    failure.round === 0 && failure.action === 'retry' && !failure.issue && failure.reason.startsWith(modelFailure) &&
    failure.reason.endsWith(proof.audit) && failure.failedAt <= failure.handledAt;
}

// Internal scheduling estimates only. Reserve one ten-minute lease per remaining stage.
const stageSeconds = 10 * 60;
const afterSale = sql`${orders.status} IN ('delivered','completed')`;
const elapsed = sql`GREATEST(0, TIMESTAMPDIFF(SECOND, ${orders.createdAt}, CURRENT_TIMESTAMP))`;
const remaining = sql`(${orders.deliveryHours} * 3600 - ${elapsed})`;
// Keep the full lead through an after-sale PSD so a fresh ticket cannot jump its approved correction.
const productionLead = sql`CASE WHEN JSON_EXTRACT(${orders.materialTemplate}, '$.imageOnly') = TRUE
  OR (${orders.status} = 'in_progress' AND EXISTS (SELECT 1 FROM ${jobs}
    WHERE ${jobs.orderId} = ${orders.id} AND JSON_UNQUOTE(JSON_EXTRACT(${jobs.checks}, '$.flatStage')) = 'approved'))
  THEN ${stageSeconds} ELSE ${2 * stageSeconds} END`;
// Use the active ticket's wait, falling back to its handoff or a legacy job, never the original sale date.
const ticketWait = sql`TIMESTAMPDIFF(SECOND, COALESCE(
  (SELECT COALESCE(m.created_at, w.created_at) FROM dispatch_after_sale_work w
    LEFT JOIN dispatch_revision_messages m ON m.order_id = w.order_id AND m.ticket_no = w.ticket_no
      AND m.sender_role = 'buyer' AND m.ticket_state = 'working' AND m.before_delivery = FALSE
    WHERE w.order_id = ${orders.id} ORDER BY w.delivery_version DESC, w.job_version DESC LIMIT 1),
  (SELECT ${jobs.updatedAt} FROM ${jobs} WHERE ${jobs.orderId} = ${orders.id})), UTC_TIMESTAMP(3))`;
const generalQueuePriority = [
  // Inside the final two stages of a real deadline, protect earliest delivery first.
  asc(sql`CASE WHEN ${afterSale} THEN ${2 * stageSeconds} ELSE LEAST(${remaining}, ${2 * stageSeconds}) END`),
  // Weigh after-sales against the shortest tier. Credit other waits up to one hour per day.
  asc(sql`(CASE WHEN ${afterSale} THEN 3 * 3600 - ${ticketWait}
    ELSE ${remaining} - LEAST(3600, ${elapsed} / 24) END) - ${productionLead}`),
];

async function orderSelection(tx: Transaction, orderId: string) {
  const [order] = await tx.select({selection:orders.materialTemplate}).from(orders).where(eq(orders.id, orderId));
  if (!order) throw conflict();
  return order.selection;
}

const standardTemplates = caseTemplates.filter(template => !template.archived);
const validTemplateSelection = or(
  isNull(orders.materialTemplate),
  sql`${orders.materialTemplate} = JSON_OBJECT('none', TRUE)`,
  sql`JSON_TYPE(${orders.materialTemplate}) = 'NULL'`,
  ...standardTemplates.map(template => and(eq(orders.material, template.material),
    sql`JSON_UNQUOTE(JSON_EXTRACT(${orders.materialTemplate}, '$.id')) = ${template.id}
        AND JSON_EXTRACT(${orders.materialTemplate}, '$.key') IS NULL`)),
);

function verifyAssetKey(jobId:string, kind:"effect"|"psd"|"comparison",key:unknown) {
  const prefix = `dispatch-review/${jobId}/${kind}-`;
  const suffix = kind === "psd" ? /\.psd$/ : /\.(?:png|jpg|webp)$/;
  const file = typeof key === "string" && key.startsWith(prefix) ? key.slice(prefix.length) : "";
  if (!/^[0-9a-f-]{36}\.[a-z]+$/i.test(file) || !suffix.test(file)) {
    throw new DispatchAutomationError(400, "稿件文件无效，请重新上传");
  }
}

export function verifyAssets(jobId: string, assets: Partial<ArchivedAssets>, imageOnly = false) {
  if (imageOnly && assets.psdKey) throw new DispatchAutomationError(400, "本单只交付成稿，无需上传 PSD");
  for (const [kind, key] of [["effect", assets.effectKey], ["psd", assets.psdKey], ["comparison", assets.comparisonKey]] as const) {
    if ((kind === "comparison" || (kind === "psd" && imageOnly)) && key == null) continue;
    verifyAssetKey(jobId,kind,key);
  }
  if (!assets.effectKey || (!imageOnly && !assets.psdKey)) throw new DispatchAutomationError(400, imageOnly ? "请提供效果图" : "请提供效果图和 PSD 文件");
  return { effectKey: assets.effectKey, psdKey: assets.psdKey ?? null, comparisonKey: assets.comparisonKey ?? null, checks: assets.checks ?? null };
}

export async function archiveDraft(tx: Transaction, job: Pick<Job, "id" | "round">, version: number, source: "worker" | "replacement" | "artist", assets: ArchivedAssets, submittedById: string | null, request?:{clientId:string; fingerprint:string}) {
  const [previous] = job.round === null ? [] : await tx.select({ fileVersion: drafts.fileVersion }).from(drafts)
    .where(and(eq(drafts.jobId, job.id), eq(drafts.round, job.round))).orderBy(desc(drafts.fileVersion)).limit(1);
  await tx.insert(drafts).values({ ...assets, ...request, jobId: job.id, version, round: job.round, submittedById,
    fileVersion: job.round === null ? null : (previous?.fileVersion ?? 0) + 1, source, createdAt: now });
}

// A handoff changes the production artist, not the original order's settlement owner.
async function submittingArtist(tx: Transaction, job: Job) {
  if (job.productionArtistId) return job.productionArtistId;
  const [order] = await tx.select({id:orders.designerUserId}).from(orders).where(eq(orders.id,job.orderId));
  return order?.id ?? null;
}

// Older installations can gain a live draft after initialization (e.g. restored test data).
// Freeze it before its job state is overwritten. Do not assign an unverified round or submission date.
export async function preserveLiveDraft(tx: Transaction, job: Job) {
  if (!["approved","review"].includes(job.status) || !job.effectKey || (!job.psdKey && job.checks?.flatStage !== "preview")) return;
  const [existing] = await tx.select({ version: drafts.version }).from(drafts)
    .where(and(eq(drafts.jobId, job.id), eq(drafts.version, job.version))).limit(1);
  if (!existing && job.status === "approved" && job.psdKey) {
    // Reassigning an open after-sale ticket can advance the job version without producing a draft.
    const [archived] = await tx.select({ version: drafts.version }).from(drafts)
      .where(and(eq(drafts.jobId, job.id), eq(drafts.effectKey, job.effectKey), eq(drafts.psdKey, job.psdKey))).limit(1);
    if (archived) return;
  }
  if (!existing) await tx.insert(drafts).values({ jobId:job.id, version:job.version, round:job.round, fileVersion:null,
    source:"legacy", effectKey:job.effectKey, psdKey:job.psdKey, checks:job.checks, comparisonKey:job.comparisonKey,
    createdAt: job.status === "review" ? job.updatedAt : null });
}

// Internal drafts and buyer deliveries are independent archives. Always use both files from the same version.
export async function revisionBaseFiles(tx: Transaction, order: Pick<typeof orders.$inferSelect,"id"|"sourceFileKey"|"comparisonImageUrl">,
    job: Pick<Job,"psdKey"|"effectKey"> | undefined, deliveryVersion?:number) {
  if (job?.effectKey || job?.psdKey || deliveryVersion === undefined)
    return {previousEffectKey:job?.effectKey ?? null, previousPsdKey:job?.psdKey ?? null, previousDeliveryEffect:null};
  const [delivery] = await tx.select({sourceFileKey:deliveries.sourceFileKey,comparisonImageUrl:deliveries.comparisonImageUrl})
    .from(deliveries).where(and(eq(deliveries.orderId,order.id),eq(deliveries.version,deliveryVersion)));
  const base = delivery ?? (deliveryVersion===0 ? order : null);
  const [approval] = await tx.select({effectKey:approvals.effectKey}).from(approvals)
    .where(and(eq(approvals.orderId,order.id),eq(approvals.deliveryVersion,deliveryVersion)));
  const previousDeliveryEffect = base?.comparisonImageUrl;
  return {previousEffectKey:approval?.effectKey ?? null, previousPsdKey:base?.sourceFileKey ?? null,
    previousDeliveryEffect:previousDeliveryEffect && !previousDeliveryEffect.startsWith("/api/dispatch/") ? previousDeliveryEffect : null};
}

function activeLease(jobId: string, lease: string) {
  return and(eq(jobs.id, jobId), eq(jobs.status, "processing"), eq(jobs.lease, lease),
    sql`${jobs.leaseExpiresAt} > UTC_TIMESTAMP(3)`);
}

function joinNotes(previous: string, note?: string) {
  return [previous, note?.trim()].filter(Boolean).join("\n").slice(-16000);
}

export function requireUnlockedArtwork(checks: Job['checks']) {
  if (checks?.revisionMode === 'layers' || checks?.layerRevision)
    throw new DispatchAutomationError(409,'本轮仅修改分层，已锁定原稿和制作要求，不能改派、补充或重画');
}

function revisionMode(checks:Job['checks']):RevisionMode|undefined {
  if (checks?.layerRevision || checks?.revisionMode === 'layers') return 'layers';
  if (checks?.revisionMode === 'artwork') return 'artwork';
}

const digest = (value:string) => createHash('sha256').update(value).digest('hex');
const layerConflict = () => new DispatchAutomationError(409,'分层原稿、工艺或要求已变化，请核对后再处理，未重新绘图');

// A lease may be renewed or reclaimed; the approved input pair and brief may not change.
export function layerBinding(order: Order, job:Job, note:string) {
  return digest(JSON.stringify([job.id,job.effectKey,job.psdKey,job.comparisonKey,job.productionArtistId,order.designerUserId,
    order.id,order.requirementsRevision,order.material,order.customMaterial,order.materialTemplate,order.hollow,
    order.hollowDetails,order.hollowAttachments,order.note,order.noteAttachments,order.sourceImageUrl,order.sourceImageUrls,
    revisionHollow(job.checks) ?? order.hollow,note]));
}

export async function layerBase(tx:Transaction, order:Order, job:Job, version:number) {
  if (!job.singleReview || job.mode !== 'automation' || isImageOnly(order.materialTemplate) || job.questionId || job.replyUntil ||
      !job.psdKey || !job.effectKey?.endsWith('.png') || !job.comparisonKey || job.checks?.templateChanged || !Number.isSafeInteger(version))
    throw layerConflict();
  const [draft] = await tx.select().from(drafts).where(and(eq(drafts.jobId,job.id),eq(drafts.version,version)));
  const hash = draft?.checks?.flatSha256;
  if (!draft || draft.source !== 'worker' || draft.checks?.singleReview !== true || draft.checks.supersededBeforeReview ||
      draft.effectKey !== job.effectKey || draft.psdKey !== job.psdKey || draft.comparisonKey !== job.comparisonKey ||
      typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || revisionHollow(draft.checks) !== revisionHollow(job.checks))
    throw layerConflict();
  verifyAssets(job.id,{effectKey:job.effectKey,psdKey:job.psdKey,comparisonKey:job.comparisonKey});
  return hash;
}

async function verifyLayerRevision(tx:Transaction, order:Order, job:Job) {
  const pin = job.checks?.layerRevision as {draftVersion:number; binding:string; flatSha256:string} | undefined;
  if (!pin || job.checks?.revisionMode !== 'layers' || job.checks.flatStage !== 'preview' || job.revisionAttachments?.length ||
      pin.binding !== layerBinding(order,job,job.revisionNote) || pin.draftVersion >= job.version ||
      await layerBase(tx,order,job,pin.draftVersion) !== pin.flatSha256) throw layerConflict();
  const [event] = await tx.select().from(messages).where(and(eq(messages.jobId,job.id),sql`${messages.version} >= ${pin.draftVersion}`))
    .orderBy(desc(messages.version)).limit(1);
  if (event?.kind !== 'revise_layers' || event.version !== pin.draftVersion || !event.note || event.attachments.length ||
      (job.revisionNote !== event.note && !job.revisionNote.endsWith('\n'+event.note))) throw layerConflict();
  return {note:event.note, flatSha256:pin.flatSha256};
}

async function roundRevision(tx: Transaction, job: Job) {
  if (!job.singleReview || !job.effectKey || !job.psdKey || !job.revisionNote || job.questionId ||
      !job.leaseRound || job.revisionAttachments?.length || job.checks?.templateChanged) return;
  // A failure advances the version once after the last lease. Only an unchanged
  // retry may carry the prior draft across a new queue entry and lease sequence.
  const queuedVersion = job.version - job.leaseRound - (job.status === 'failed' ? 1 : 0);
  const retry = job.checks?.retryRevision as {queuedVersion:number; draftVersion:number} | undefined;
  const returnedVersion = retry?.queuedVersion === queuedVersion ? retry.draftVersion : queuedVersion - 1;
  if (!Number.isSafeInteger(returnedVersion) || returnedVersion < 1 || returnedVersion >= queuedVersion) return;
  // A late ticket supplement retires the in-flight draft, not its delivered base.
  const base=job.checks?.repairBaseVersion;
  if (base!==undefined && (typeof base!=='number' || !Number.isSafeInteger(base) || base<1 || base>=returnedVersion)) return;
  const [revision] = await tx.select({note:messages.note, checks:drafts.checks}).from(messages)
    .innerJoin(drafts,and(eq(drafts.jobId,messages.jobId),eq(drafts.version,base ?? messages.version)))
    .where(and(eq(messages.jobId,job.id),eq(messages.version,returnedVersion),base===undefined ? eq(messages.kind,'revise') :
      and(eq(messages.kind,'buyer'),eq(messages.reviewerId,'system:dispatch-service')),
      eq(drafts.effectKey,job.effectKey),eq(drafts.psdKey,job.psdKey)));
  if (!revision?.note || revisionHollow(revision.checks) !== revisionHollow(job.checks)) return;
  if (job.revisionNote === revision.note || job.revisionNote.endsWith('\n'+revision.note))
    return {note:revision.note, draftVersion:returnedVersion};
}

export function productionQuestion(question: {text:string; attachments:unknown[]}, pending = false) {
  const context = question.attachments.length ? '\n提问附件仅在沟通中可见，无法定位时请标明待核，不要猜测位置。' : '';
  return pending
    ? `待确认：${question.text}${context}\n买家尚未回复，先按现有订单资料制作，未确定处交由审稿人核对。`
    : `接待人确认：${question.text}${context}`;
}

class DispatchAutomation {
  private async expireUnresponsiveJobs(tx?: Transaction) {
    // Resident tests never reclaim an expired lease. Polls and review reads must leave old jobs untouched.
    if (readResidentTest()) return;
    const db = tx ?? await getDb();
    await db.update(jobs).set({ status: "failed", error: "制作端连续三次失联，请检查连接后重试",
      version: sql`${jobs.version} + 1`, lease: null, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(jobs.status, "processing"), leaseExpired, sql`${jobs.leaseRound} >= 3`));
  }

  async claim(slots = 1, twoStage = false, singleReview = false, station?: 'windows', layerRevision = false, localRepair=false) {
    return (await this.claimEligible(slots, twoStage, singleReview, undefined, station, layerRevision,localRepair))?.job ?? null;
  }

  async claimTrial() {
    const trial = readDispatchTrial();
    if (!trial) throw trialUnavailable();
    return (await this.claimEligible(1, true, !trial.guided, { trial })) ?? { job: null };
  }

  async developmentPilotEnabled() {
    if (!readDevelopmentPilot()) return false;
    const db = await getDb();
    const [policy] = await db.select({enabled:automationSettings.enabled})
      .from(automationSettings).where(eq(automationSettings.id,1));
    return Boolean(policy?.enabled);
  }

  async claimDevelopmentPilot() {
    const pilot = readDevelopmentPilot();
    if (!pilot) return {pilot:false,job:null};
    const enabled = await this.developmentPilotEnabled();
    if (!enabled) return {pilot:false,job:null};
    // The isolated pilot coexists with the legacy production worker. It must
    // not take station ownership or refresh the ordinary worker heartbeat.
    const result = await this.claimEligible(1,true,true,{developmentPilot:pilot});
    return {pilot:true,job:result && 'job' in result ? result.job ?? null : null};
  }

  async claimDevelopmentPilotOrder(orderNumber: string, jobId: string) {
    const pilot = readDevelopmentPilot();
    if (!pilot) return {pilot:false,job:null};
    const enabled = await this.developmentPilotEnabled();
    if (!enabled) return {pilot:false,job:null};
    const result = await this.claimEligible(1,true,true,{developmentPilot:pilot,target:{orderNumber,jobId}});
    return {pilot:true,job:result && 'job' in result ? result.job ?? null : null};
  }

  async workerOrderIsDevelopmentPilot(jobId: string, lease: string) {
    const db = await getDb();
    const [row] = await db.select({id:jobs.id}).from(jobs).innerJoin(orders,eq(orders.id,jobs.orderId))
      .where(and(activeLease(jobId,lease),eq(orders.workerScope,'development_pilot')));
    return Boolean(row);
  }

  async claimOrder(orderNumber: string, approvedOnly?: true, jobId?: string, expectedFlatVersion?: number, singleReview = false, layerRevision = false,localRepair=false) {
    if (expectedFlatVersion !== undefined) {
      if (!approvedOnly || !jobId || !Number.isSafeInteger(expectedFlatVersion) || expectedFlatVersion < 1)
        throw new DispatchAutomationError(400, '请指定本单已提审的画面版本');
      // An idle wait should neither lock the queue nor start another paid drawing round.
      const db = await getDb();
      const [current] = await db.select({ id:jobs.id, number:orders.orderNumber, status:jobs.status,
        mode:jobs.mode, version:jobs.version, checks:jobs.checks }).from(jobs).innerJoin(orders,eq(orders.id,jobs.orderId))
        .where(and(eq(jobs.id,jobId),eq(orders.orderNumber,orderNumber)));
      if (!current || current.id !== jobId || current.number !== orderNumber || current.mode !== 'automation') throw conflict();
      if (current.status === 'review' && current.version === expectedFlatVersion && current.checks?.flatStage === 'preview') return null;
      if (current.status !== 'queued' || current.version !== expectedFlatVersion + 1 ||
          current.checks?.flatStage !== 'approved' || current.checks.flatVersion !== expectedFlatVersion) throw conflict();
    }
    return (await this.claimEligible(1, true, singleReview, { orderNumber, approvedOnly, jobId, expectedFlatVersion }, undefined, layerRevision,localRepair))?.job ?? null;
  }

  private async claimEligible(slots: number, twoStage: boolean, singleReview: boolean, scope?:
    { orderNumber: string; approvedOnly?: true; jobId?: string; expectedFlatVersion?:number } | { trial: DispatchTrial } |
    { developmentPilot: {buyerId:string}; target?:{orderNumber:string; approvedOnly?:true; jobId?:string; expectedFlatVersion?:number} },
    station?: 'windows', layerRevision = false,localRepair=false) {
    const target = scope && 'orderNumber' in scope ? scope : scope && 'target' in scope ? scope.target : undefined;
    const trial = scope && 'trial' in scope ? scope.trial : undefined;
    const developmentPilot = scope && 'developmentPilot' in scope ? scope.developmentPilot : undefined;
    if (singleReview && (!twoStage || target?.approvedOnly)) throw new DispatchAutomationError(400, '接单流程参数不一致');
    const enableSingleReview = process.env.DISPATCH_SINGLE_REVIEW === '1';
    const resident = readResidentTest();
    if (resident && (scope || slots !== 1 || station !== 'windows' || !singleReview || !twoStage))
      throw new DispatchAutomationError(403, '常驻验收只允许 Windows 单槽自动接单');
    if (!Number.isInteger(slots) || slots < 1 || slots > maxProductionSlots) throw new DispatchAutomationError(400, "制作并发数无效");
    const designerIds = automationArtistIds();
    const db = await getDb();
    return db.transaction(async tx => {
      // Serialize the owner change and lease grant on the same row. A standby
      // process must not refresh queue availability or expire another host's job.
      const [policy] = await tx.select({enabled:automationSettings.enabled, owner:automationSettings.stationOwner})
        .from(automationSettings).where(eq(automationSettings.id,1)).for('update');
      if (!policy) throw new DispatchAutomationError(503, '自动接单设置不可用');
      if (policy.owner !== (station ?? 'legacy')) return null;
      if (!scope) {
        await this.expireUnresponsiveJobs(tx);
        const [heartbeat] = await tx.update(automationSettings).set({lastPollAt:now}).where(eq(automationSettings.id,1));
        if (!heartbeat.affectedRows) throw new DispatchAutomationError(503, "制作队列尚未初始化");
      }
      const trialOrders = trial ? and(eq(orders.userId,trial.buyerId),
        trial.backlogId ? eq(orders.id,trial.backlogId) :
        sql`UNIX_TIMESTAMP(${orders.createdAt}) * 1000 >= ${trial.from} AND UNIX_TIMESTAMP(${orders.createdAt}) * 1000 < ${trial.until}`) : undefined;
      let guidedOrderId = trial?.backlogId;
      if (trial) {
        // The locked policy serializes claims. Count even closed and failed jobs, regardless of later order edits.
        const used = await tx.select({id:jobs.id}).from(orders).innerJoin(jobs,eq(jobs.orderId,orders.id))
          .where(trialOrders).limit(trial.limit);
        if (Date.now() >= trial.until) throw trialUnavailable();
        if (used.length >= trial.limit) return { job:null, exhausted:true };
        await tx.update(automationSettings).set({trialPollAt:now}).where(eq(automationSettings.id,1));
        if (!policy.enabled) return null;
        if (trial.guided && !trial.backlogId) {
          // Pin before eligibility, priority and SKIP LOCKED. A same-second batch has no knowable first order.
          const [first, second] = await tx.select({id:orders.id, createdAt:orders.createdAt}).from(orders)
            .where(trialOrders).orderBy(asc(orders.createdAt),asc(orders.id)).limit(2);
          if (!first || first.createdAt === second?.createdAt) return null;
          guidedOrderId = first.id;
        }
      }
      if (developmentPilot && !policy.enabled) return null;
      const residentOrders = resident ? residentOrder(resident) : undefined;
      let residentImageOnly = false;
      let recovery:Recovery | null = null;
      if (resident) {
        if (!policy.enabled) return null;
        // Count every issued lease, even if its order changed or disappeared. Only a completed
        // worker pair from this same acceptance window can unlock the image-only slot.
        const past = await tx.select({status:jobs.status, single:jobs.singleReview, effect:jobs.effectKey,
          psd:jobs.psdKey, comparison:jobs.comparisonKey, attempt:jobs.attempt, draft:drafts.jobId}).from(jobs)
          .leftJoin(orders,and(eq(orders.id,jobs.orderId),residentOrders,eq(orders.status,'in_progress')))
          .leftJoin(drafts,and(eq(orders.id,jobs.orderId),eq(jobs.mode,'automation'),eq(drafts.jobId,jobs.id),
            eq(drafts.version,jobs.version),eq(drafts.source,'worker'),eq(drafts.effectKey,jobs.effectKey),
            eq(drafts.psdKey,jobs.psdKey),eq(drafts.comparisonKey,jobs.comparisonKey))).limit(2);
        const first = past[0];
        if (past.length > 1) return null;
        if (process.env.DISPATCH_RESIDENT_RECOVERY !== undefined) {
          recovery = readResidentRecovery();
          if (!recovery || !first || (first.status !== 'queued' && first.status !== 'review') ||
              !await verifiedResidentRecovery(tx,resident,recovery,first.status)) return null;
        }
        residentImageOnly = first?.status === 'review';
        if (first && (!first.single || (!recovery && (!residentImageOnly || first.attempt !== 1)) ||
            (residentImageOnly && (!first.psd || !first.effect || !first.comparison || !first.draft)))) return null;
      }
      if (!designerIds.length) throw new DispatchAutomationError(503, "自动接单画师尚未配置");
      const artists = await tx.select({ id: users.id }).from(users)
        .where(and(inArray(users.id, designerIds), eq(users.isActive, true), eq(users.isDesigner, true)));
      const availableIds = artists.map(artist => artist.id).filter(id => designerIds.includes(id));
      if (!availableIds.length) throw new DispatchAutomationError(503, "自动接单画师账号不可用");
      const productionArtist = sql<string>`COALESCE(${jobs.productionArtistId}, ${orders.designerUserId})`;
      const busy = await tx.select({artist:productionArtist}).from(jobs).innerJoin(orders, eq(orders.id,jobs.orderId))
        .where(and(eq(jobs.mode,"automation"), eq(jobs.status,"processing"),
          sql`${jobs.leaseExpiresAt} > UTC_TIMESTAMP(3)`)).limit(slots);
      if (busy.length >= slots) return null;

      // A rollout switch chooses the protocol once. A late poll, retry, reassignment or
      // rollback cannot downgrade an order already pinned to a single review.
      const needsNewWorker = sql`JSON_EXTRACT(${jobs.checks}, '$.flatStage', '$.revisionHollow', '$.templateChanged') IS NOT NULL`;
      const layerLocked = sql`(JSON_EXTRACT(${jobs.checks}, '$.layerRevision') IS NOT NULL OR
        COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${jobs.checks}, '$.revisionMode')), '') = 'layers')`;
      const compatible = and(singleReview ? undefined : eq(jobs.singleReview,false), twoStage ? undefined : sql`NOT (${needsNewWorker})`,
        singleReview && layerRevision ? undefined : sql`NOT ${layerLocked}`);
      // Buyer edits mark an unclaimed task as preview too. Only work history, not
      // the preview marker alone, distinguishes an existing proof from first pickup.
      const firstAssignment = sql`(${jobs.status} IN ('queued','closed') AND ${jobs.attempt} = 0
        AND ${jobs.effectKey} IS NULL AND ${jobs.psdKey} IS NULL AND ${jobs.comparisonKey} IS NULL
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${jobs.checks}, '$.flatStage')), 'preview') = 'preview'
        AND NOT EXISTS (SELECT 1 FROM ${drafts} WHERE ${drafts.jobId} = ${jobs.id}))`;
      const reserveNew = enableSingleReview && !singleReview;
      const imageOnly = sql`${orders.materialTemplate} = JSON_OBJECT('imageOnly',TRUE)`;
      const pinnedJob = target?.jobId;
      const ready = target ? and(readyQueued, pinnedJob === undefined ? undefined : eq(jobs.id, pinnedJob)) : reclaimable;
      const assigned = and(inArray(orders.status, ["in_progress", "delivered", "completed"]),
        twoStage ? undefined : and(eq(orders.finishConfirmed,false),sql`JSON_EXTRACT(${orders.materialTemplate}, '$.imageOnly') IS NULL`),
        inArray(orders.id, tx.select({orderId:jobs.orderId}).from(jobs).where(and(eq(jobs.mode,"automation"),
          inArray(sql`CAST(${productionArtist} AS BINARY)`,availableIds),sql`${productionArtist} <> ${orders.userId}`,ready,compatible,
          reserveNew ? or(afterSale,imageOnly,sql`NOT ${firstAssignment}`) : undefined))));
      const unassigned = and(eq(orders.status,"pending_assignment"), inArray(orders.deliveryHours,[3,9,24]),
        sql`NOT EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.orderId} = ${orders.id} AND ${layerLocked})`,
        singleReview ? undefined : sql`NOT EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.orderId} = ${orders.id} AND ${jobs.singleReview} = TRUE)`,
        reserveNew ? or(imageOnly,sql`EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.orderId} = ${orders.id} AND NOT ${firstAssignment})`) : undefined,
        twoStage ? undefined : and(eq(orders.finishConfirmed,false),
          sql`NOT EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.orderId} = ${orders.id} AND ${needsNewWorker})`),
        notInArray(orders.userId,designerIds), isNull(orders.designerUserId), isNull(orders.designerName),
        or(validTemplateSelection, twoStage ? imageOnly : undefined,
          sql`JSON_UNQUOTE(JSON_EXTRACT(${orders.materialTemplate}, '$.key')) REGEXP
          CONCAT('^dispatch-templates/users/', ${orders.userId}, '/[a-f0-9-]{36}[.]psd$')`),
        sql`${orders.createdAt} <= CURRENT_TIMESTAMP - INTERVAL 3 MINUTE`,
        sql`UNIX_TIMESTAMP(${orders.createdAt}) + ${orders.deliveryHours} * 3600 >= UNIX_TIMESTAMP()`);
      const eligibleOrders = developmentPilot ? and(target ? assigned : unassigned,eq(orders.workerScope,'development_pilot'),
        eq(orders.userId,developmentPilot.buyerId),eq(orders.allowMarketListing,false),
        target ? undefined : sql`NOT EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.orderId} = ${orders.id})`)
        : trial ? and(unassigned, eq(orders.workerScope,'normal'), trialOrders,
        trial.backlogId ? inArray(orders.allowMarketListing,[false,true]) : eq(orders.allowMarketListing,false),
        guidedOrderId === undefined ? undefined : eq(orders.id,guidedOrderId),
        sql`NOT EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.orderId} = ${orders.id})`)
        : and(eq(orders.workerScope,'normal'),policy.enabled && !target?.approvedOnly && pinnedJob === undefined ? or(assigned,unassigned) : assigned);
      const residentLimit = recovery && !residentImageOnly ? and(residentOrders,eq(orders.status,'in_progress'),eq(orders.id,recovery.orderId)) : resident ? and(residentOrders,
        eq(orders.status,'pending_assignment'), residentImageOnly ? imageOnly : sql`NOT (${imageOnly})`,
        sql`NOT EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.orderId} = ${orders.id})`) : undefined;
      const [order] = await tx.select().from(orders).where(and(sql`NOT ${dispatchHeld}`,
        sql`NOT (JSON_EXTRACT(${orders.serviceState}, '$.pending.hold') <=> TRUE)`,
        singleReview && localRepair ? undefined : sql`JSON_EXTRACT(${orders.serviceState}, '$.freeRepair') IS NULL AND NOT (JSON_EXTRACT(${orders.serviceState}, '$.localOnly') <=> TRUE)`,
        sql`NOT (JSON_EXTRACT(${orders.serviceState}, '$.blockDelivery') <=> TRUE)`,
        target && eq(orders.orderNumber, target.orderNumber), eligibleOrders, residentLimit))
        .orderBy(...(target ? [] : generalQueuePriority),asc(orders.deliveryHours),asc(orders.createdAt),asc(orders.id))
        .limit(1).for("update",{skipLocked:true});
      // MySQL's default collation may also match a different case.
      if (!order || (target && order.orderNumber !== target.orderNumber)) return null;
      if (trial && (order.userId !== trial.buyerId || order.status !== 'pending_assignment')) return null;
      if (trial?.guided && (order.id !== guidedOrderId || isImageOnly(order.materialTemplate))) return null;
      if (resident || trial?.backlogId) {
        // Refunds take the same order lock. Include both historical reference forms and the preview request ID.
        const entries = await tx.select({kind:sql<string>`kind`,
          debit:sql<number>`ordinary_delta <= 0 AND vip_delta <= 0 AND (ordinary_delta < 0 OR vip_delta < 0)`})
          .from(sql`diamond_entries`).where(sql`CAST(user_id AS BINARY) = ${order.userId}
            AND CAST(reference_id AS BINARY) IN (${order.orderNumber}, ${order.orderNumber.slice(2)}, ${order.id})
            AND kind IN ('dispatch','dispatch-refund')`).limit(2).for('share');
        if (entries.length !== 1 || entries[0].kind !== 'dispatch' || !entries[0].debit) return null;
      }
      // The queue scan is only a snapshot. Lock the selected account after the order and job.
      const lockArtist = async (id: string | null) => {
        if (!id || id === order.userId || !availableIds.includes(id)) return null;
        const [artist] = await tx.select({id:users.id,name:users.username}).from(users)
          .where(and(eq(users.id,id),eq(users.isActive,true),eq(users.isDesigner,true))).for('share');
        return artist?.id === id ? artist : null;
      };
      const lease = randomUUID();
      let job: Job;
      let layer: Awaited<ReturnType<typeof verifyLayerRevision>> | undefined;
      if (order.status !== "pending_assignment") {
        const [locked] = await tx.select({job:jobs, firstAssignment:firstAssignment.mapWith(Boolean)})
          .from(jobs).where(and(eq(jobs.orderId, order.id), ready,compatible)).for("update");
        const eligible = locked?.job;
        if (!eligible || eligible.mode !== 'automation' || (pinnedJob !== undefined && eligible.id !== pinnedJob)) return null;
        if (enableSingleReview && locked.firstAssignment && order.status === 'in_progress' && !isImageOnly(order.materialTemplate)) {
          if (!singleReview) return null;
          eligible.singleReview = true;
        }
        if (!await lockArtist(eligible.productionArtistId ?? order.designerUserId)) return null;
        if (revisionMode(eligible.checks) === 'layers') {
          if (!layerRevision || !singleReview) return null;
          try {
            layer = await verifyLayerRevision(tx,order,eligible);
          } catch (error) {
            if (!(error instanceof DispatchAutomationError)) throw error;
            await tx.update(jobs).set({status:'failed',version:eligible.version+1,error:layerConflict().message,
              lease:null,leaseExpiresAt:null,updatedAt:now}).where(eq(jobs.id,eligible.id));
            return null;
          }
        }
        // Approval may have changed between the read-only wait above and obtaining the job lock.
        if (target?.expectedFlatVersion !== undefined && (eligible.version !== target.expectedFlatVersion + 1 ||
            eligible.checks?.flatVersion !== target.expectedFlatVersion)) throw conflict();
        // A pinned watcher can start at the PSD stage, not just resume there after review.
        const requireApproval = target?.approvedOnly || (pinnedJob !== undefined && eligible.checks?.flatStage === "approved");
        if (requireApproval && (isImageOnly(order.materialTemplate) || eligible.checks?.flatStage !== "approved" ||
          !eligible.checks.flatReviewer || !Number.isInteger(eligible.checks.flatVersion) || eligible.psdKey ||
          !eligible.effectKey || eligible.checks.flatEffect !== eligible.effectKey ||
          !eligible.comparisonKey || eligible.checks.flatComparison !== eligible.comparisonKey)) return null;
        job = { ...eligible, leaseRound: eligible.status === "processing" ? eligible.leaseRound + 1 : 1, status: "processing", attempt: eligible.attempt + 1, version: eligible.version + 1 };
        if (twoStage || job.checks?.flatStage) job.checks = {...(order.finishConfirmed && {revisionHollow:order.hollow}),
          ...job.checks, flatStage:job.checks?.flatStage === "approved" ? "approved" : "preview"};
        if (job.questionId && job.replyUntil) {
          const [question] = await tx.select({text:chat.text,attachments:chat.attachments}).from(chat)
            .where(and(eq(chat.id,job.questionId),eq(chat.orderId,order.id)));
          if (question) job.revisionNote = joinNotes(job.revisionNote,productionQuestion(question,true));
        }
        await tx.update(jobs).set({ status: job.status, singleReview:job.singleReview, lease, leaseExpiresAt: leaseExpiry,
          replyUntil:null, revisionNote:job.revisionNote,
          checks:job.checks, workerStage: null, workerProgressAt: null, attempt: job.attempt, leaseRound: job.leaseRound, version: job.version, updatedAt: now }).where(eq(jobs.id, job.id));
      } else {
        const [locked] = await tx.select({job:jobs,firstAssignment:firstAssignment.mapWith(Boolean)})
          .from(jobs).where(eq(jobs.orderId, order.id)).for("update");
        const previous = locked?.job;
        if (trial && previous) return null;
        const useSingleReview = previous?.singleReview || (enableSingleReview && (!previous || locked.firstAssignment) && !isImageOnly(order.materialTemplate));
        if (useSingleReview && !singleReview) return null;
        if (previous && previous.status !== "closed") {
          if (target) return null;
          throw conflict();
        }
        const idle = availableIds.filter(id => !busy.some(job => job.artist === id));
        const candidates = idle.length ? idle : availableIds;
        const artist = await lockArtist(candidates[randomInt(candidates.length)]);
        if (!artist) return null;
        const designerId = artist.id;
        const designerName = getDispatchDesignerName(artist.name);
        const id = previous?.id ?? randomUUID();
        const plate = previous && twoStage && !useSingleReview && !isImageOnly(order.materialTemplate)
          ? await archivedPlate(tx,previous,order.finishConfirmed ? order.hollow : undefined) : undefined;
        const initialChecks = twoStage ? {flatStage:'preview', ...(order.finishConfirmed && {revisionHollow:order.hollow}),
          ...revisionFinish(previous?.checks),
          ...(previous?.checks?.templateChanged === true && {templateChanged:true})} : null;
        await tx.update(orders).set({ status: "in_progress", designerUserId: designerId, designerName, updatedAt: now })
          .where(eq(orders.id, order.id));
        if (previous) {
          await tx.update(jobs).set({status:"processing", mode:"automation", singleReview:useSingleReview, productionArtistId:null, attempt:previous.attempt + 1,
            checks:initialChecks, ...plate, leaseRound:1, lease, leaseExpiresAt:leaseExpiry, version:previous.version + 1, error:null, issue:null, updatedAt:now})
            .where(eq(jobs.id,id));
        } else {
          await tx.insert(jobs).values({ id, orderId: order.id, status: "processing", version: 1, singleReview:useSingleReview,
            checks:initialChecks, round: 0, attempt: 1, leaseRound: 1, lease, leaseExpiresAt: leaseExpiry, revisionNote: "", updatedAt: now });
        }
        [job] = await tx.select().from(jobs).where(eq(jobs.id, id));
        Object.assign(order, { status: "in_progress", designerUserId: designerId, designerName });
      }
      const artistId = job.productionArtistId ?? order.designerUserId!;
      // Record the lease grant, never a later heartbeat or an idle poll.
      if (order.status === 'delivered' || order.status === 'completed') {
        await tx.insert(afterSaleStarts).values({jobId:job.id,version:job.version,artistId,
          plate:job.checks?.flatStage === 'approved',startedAt:now});
      }
      const marked = await tx.select({ key: messages.artistCheck }).from(messages).where(eq(messages.checkArtistId, artistId))
        .union(tx.select({ key: afterSaleWork.artistCheck }).from(afterSaleWork).where(eq(afterSaleWork.checkArtistId, artistId)));
      const artistChecks = artistCheckIds.filter(key => marked.some(row => row.key === key)).map(key => artistCheckInstructions[key]);
      let baseVersion: number | undefined;
      if (["delivered","completed"].includes(order.status) && !job.psdKey && !job.effectKey) {
        const [work] = await tx.select({version:afterSaleWork.deliveryVersion}).from(afterSaleWork)
          .where(eq(afterSaleWork.jobId, job.id)).orderBy(desc(afterSaleWork.jobVersion)).limit(1);
        baseVersion = work?.version;
      }
      const previous = await revisionBaseFiles(tx, order, job, baseVersion);
      const roundRevisionNote = layer?.note ?? (await roundRevision(tx,job))?.note;
      if (trial && Date.now() >= trial.until) throw trialUnavailable();
      if (recovery && Date.now() >= recovery.until) throw conflict();
      return { job: { jobId: job.id, order: {...order, ...productionFinish(order,job.checks)}, artistChecks, lease, version: job.version, attempt: job.attempt, revisionNote: job.revisionNote,
        ...(order.serviceState && {requirements:requirementSummary(order)}),...((order.serviceState?.freeRepair || order.serviceState?.localOnly) && {noPaidGeneration:true}),
        roundRevisionNote, revisionMode:revisionMode(job.checks),
        singleReview:job.singleReview || undefined,
        templateChanged:job.checks?.templateChanged === true && job.checks.flatStage === 'preview',
        flatStage:job.checks?.flatStage === "approved" ? "approved" as const : job.checks?.flatStage === "preview" ? "preview" as const : undefined,
        flatReferenceKey:job.checks?.flatStage === "approved" ? job.checks.flatEffect as string : null,
        flatComparisonKey:job.checks?.flatStage === "approved" ? job.checks.flatComparison as string : null,
        flatVersion:job.checks?.flatStage === "approved" ? job.checks.flatVersion as number : null,
        flatSha256:layer?.flatSha256 ?? (job.checks?.flatStage === "approved" ? job.checks.flatSha256 as string | undefined : undefined),
        revisionAttachments: job.revisionAttachments ?? [], ...previous } };
    }, { isolationLevel: "read committed" });
  }

  async renew(jobId: string, lease: string, stage?: WorkerStage, usage?: ArtistUsage) {
    const db = await getDb();
    const renewLease = async (tx: Pick<Transaction, 'update'>) => {
      const [result] = await tx.update(jobs).set({ leaseExpiresAt: leaseExpiry, updatedAt: now,
        ...(stage ? {workerStage: stage, workerProgressAt: now} : {}) }).where(activeLease(jobId, lease));
      if (!result.affectedRows) throw conflict();
    };
    if (usage) await db.transaction(async tx => {
      await renewLease(tx);
      await saveArtistUsage(tx, jobId, usage, false);
    });
    else await renewLease(db);
    return { status: "processing" as const };
  }

  // Keep the lease: a buyer question is not a failure or a new production authorization.
  async askBuyer(jobId:string,lease:string,version:number,noteHash:string,topics:('finish'|'copy')[]) {
    return (await getDb()).transaction(async tx=>{
      const [pointer]=await tx.select({id:jobs.orderId}).from(jobs).where(activeLease(jobId,lease));
      if (!pointer) throw conflict();
      const [order]=await tx.select().from(orders).where(eq(orders.id,pointer.id)).for('update');
      const [job]=await tx.select().from(jobs).where(activeLease(jobId,lease)).for('update');
      if (!job || !order || job.orderId!==order.id || !servicePilot(order.userId) || job.version!==version || digest(job.revisionNote)!==noteHash ||
          job.mode!=='automation' || !job.singleReview || job.checks?.layerRevision || job.checks?.flatStage!=='preview' || order.status!=='in_progress' ||
          order.deliveredAt || order.serviceState?.human || order.serviceState?.pending || order.serviceState?.blockDelivery) throw conflict();
      requireNoIntervention(order);
      const stored=await tx.select().from(chat).where(eq(chat.orderId,order.id)).orderBy(asc(chat.createdAt),asc(chat.id));
      const previous=stored.find(m=>m.clientId?.startsWith('service:ask:'));
      if (previous || job.questionId || (order.finishConfirmed && topics.includes('finish')) || !topics.length) throw conflict();
      const waitMinutes=order.deliveryHours===3?5:order.deliveryHours===9?10:15;
      const description=[topics.includes('finish') && '请确认一下镂空还是实底？',topics.includes('copy') && '原图里的小字看不清，请发一下准确原文。'].filter(Boolean).join('');
      const actor={id:'system:dispatch-service',username:'订单助手',isAdmin:false,isDesigner:false};
      const {added}=revisionConversation(order,actor,'admin',stored,[],{description,waitMinutes,clientId:'service:ask:'+job.id,attachments:[]});
      if (!added) throw conflict();
      await tx.insert(chat).values({...added,createdAt:added.createdAt.replace('T',' ').replace('Z','')});
      const note=joinNotes(job.revisionNote,`待确认：${description}\n先处理不受影响的部分，${waitMinutes} 分钟内未收到回复，按已有资料继续，标记未确认处供审稿核对。`);
      await tx.update(jobs).set({questionId:added.id,replyUntil:sql`UTC_TIMESTAMP(3)+INTERVAL ${waitMinutes} MINUTE`,revisionNote:note}).where(eq(jobs.id,job.id));
      await tx.update(orders).set({serviceState:{...order.serviceState,phase:'buyer',revision:randomUUID()}}).where(eq(orders.id,order.id));
      return {waitMinutes,note};
    });
  }

  async workerBrief(jobId:string, lease:string) {
    const db = await getDb();
    const [brief] = await db.select({order:orders,version:jobs.version, note:jobs.revisionNote, attachments:jobs.revisionAttachments,checks:jobs.checks,singleReview:jobs.singleReview})
      .from(jobs).innerJoin(orders,eq(orders.id,jobs.orderId)).where(activeLease(jobId,lease));
    if (!brief) throw conflict();
    const {order,...fields}=brief;
    return {...fields,...(order.serviceState && {requirements:requirementSummary(order)}),...((order.serviceState?.freeRepair || order.serviceState?.localOnly) && {noPaidGeneration:true}), revisionMode:revisionMode(brief.checks), singleReview:brief.singleReview || undefined, flatStage:brief.checks?.flatStage === "approved" ? "approved" : "preview"};
  }

  async submitFlat(jobId:string, lease:string, version:number, effectKey:string, comparisonKey:string, checks?:Record<string,unknown>, usage?:ArtistUsage) {
    // Flat PNG bytes are the immutable input for the next production stage.
    verifyAssetKey(jobId,"effect",effectKey);
    verifyAssetKey(jobId,"comparison",comparisonKey);
    if (!effectKey.endsWith(".png")) throw new DispatchAutomationError(400,"平面稿请上传无损 PNG 文件");
    const db = await getDb();
    return db.transaction(async tx => {
      const [job] = await tx.select().from(jobs).where(eq(jobs.id,jobId)).for("update");
      if (!job || job.mode !== "automation" || job.singleReview) throw conflict();
      const imageOnly = isImageOnly(await orderSelection(tx, job.orderId));
      if (job.status === "review" && job.lease === lease && job.version === version+1 &&
          (imageOnly || job.checks?.flatStage === "preview") && job.effectKey === effectKey && job.comparisonKey === comparisonKey)
        return {status:"review" as const,version:job.version};
      if (job.checks?.flatStage === "approved") throw conflict();
      const fresh = job.version === version;
      verifyFinish(job, checks);
      // The same lossless flat submission is final artwork for an image-only order.
      const assets = {effectKey,psdKey:null,comparisonKey,checks:{...workerChecks(checks),...revisionFinish(job.checks),
        ...(job.checks?.templateChanged === true && {templateChanged:true}),
        ...(imageOnly ? {flatPreview:false} : {flatStage:"preview",flatEffect:effectKey,flatComparison:comparisonKey}),
        ...(typeof checks?.flatSha256 === "string" && /^[a-f0-9]{64}$/.test(checks.flatSha256) ? {flatSha256:checks.flatSha256} : {})}};
      const [saved] = await tx.update(jobs).set({...assets,status:fresh ? "review" : "queued",version:job.version+1,
        lease:fresh ? lease : null,leaseExpiresAt:null,error:null,issue:null,updatedAt:now}).where(activeLease(jobId,lease));
      if (!saved.affectedRows) throw conflict();
      if (usage) await saveArtistUsage(tx, jobId, usage, true);
      // A late upload is retained for comparison, but never reached the review queue.
      await archiveDraft(tx,job,job.version+1,"worker",fresh ? assets : {
        ...assets, checks:{...assets.checks,supersededBeforeReview:true},
      }, await submittingArtist(tx,job));
      return {status:fresh ? "review" as const : "queued" as const,version:job.version+1};
    });
  }

  async submit(jobId: string, lease: string, input: DraftAssets, briefVersion?:number, briefNoteHash?:string, usage?:ArtistUsage) {
    let assets = verifyAssets(jobId, input);
    const db = await getDb();
    return db.transaction(async tx => {
      const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for("update");
      if (!job || job.mode !== 'automation') throw conflict();
      const [policy]=await tx.select({selection:orders.materialTemplate,state:orders.serviceState}).from(orders).where(eq(orders.id,job.orderId));
      if (!policy) throw conflict();
      const {selection}=policy;
      if ((policy.state?.freeRepair || policy.state?.localOnly) && (!Array.isArray(input.checks?.generation) || input.checks.generation.length))
        throw new DispatchAutomationError(409,'免生图派修缺少有效的无生图记录，请人工核对');
      if (isImageOnly(selection)) throw conflict();
      const flatSha256 = input.checks?.flatSha256;
      if (job.singleReview && requiresInitialPsdPair(selection) && input.checks?.templateApplied !== true)
        throw new DispatchAutomationError(400, '请按订单指定的 PSD 模板完成制版后再送审');
      if (job.singleReview && (!Number.isSafeInteger(briefVersion) || !briefNoteHash || !/^[a-f0-9]{64}$/.test(briefNoteHash) ||
          !assets.effectKey.endsWith('.png') || !assets.comparisonKey || typeof flatSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(flatSha256) ||
          input.checks?.flatPreview === true || input.checks?.requiresVisualAttention === true ||
          input.checks?.visualPassed !== true || input.checks?.photoshopReopened !== true))
        throw new DispatchAutomationError(400, '合并送审需要最新要求、平面 PNG、内部对比图和通过自检及重开核验的 PSD');
      const changedNote = job.singleReview && createHash('sha256').update(job.revisionNote).digest('hex') !== briefNoteHash;
      const layerUpload = input.checks?.layersOnlyRevision === true;
      const sameEffect = job.checks?.layersOnlyRevision === true
        ? layerUpload && job.checks.layerUploadDigest === digest(assets.effectKey) : job.effectKey === assets.effectKey;
      if (job.status === "review" && job.lease === lease && sameEffect &&
        job.psdKey === assets.psdKey && job.comparisonKey === assets.comparisonKey &&
        (!job.singleReview || (!changedNote && briefVersion === job.version - 1 && job.checks?.flatSha256 === flatSha256))) return {status:"review" as const};
      const layerOnly = revisionMode(job.checks) === 'layers';
      if (layerOnly !== layerUpload) throw layerConflict();
      if (layerOnly) {
        if (changedNote || briefVersion !== job.version || !Array.isArray(input.checks?.generation) || input.checks.generation.length ||
            !job.effectKey || assets.psdKey === job.psdKey) throw layerConflict();
        const [order] = await tx.select().from(orders).where(eq(orders.id,job.orderId));
        if (!order || (await verifyLayerRevision(tx,order,job)).flatSha256 !== flatSha256) throw layerConflict();
        // Approval must always serve the original effect, never a re-upload from the worker.
        assets.effectKey = job.effectKey;
      }
      // A message can arrive during export or upload. Keep the new files as inputs for the same round.
      const [unread] = briefVersion === undefined ? await tx.select({version:messages.version}).from(messages)
        .where(and(eq(messages.jobId,jobId),eq(messages.version,job.version-1),eq(messages.kind,"supplement"))) : [];
      if (changedNote || unread || (briefVersion !== undefined && briefVersion !== job.version)) {
        const [saved] = await tx.update(jobs).set({...assets,checks:resetFlatApproval(job.checks),status:"queued",version:job.version+1,
          lease:null,leaseExpiresAt:null,updatedAt:now}).where(activeLease(jobId,lease));
        if (!saved.affectedRows) throw conflict();
        if (usage) await saveArtistUsage(tx, jobId, usage, true);
        return {status:"queued" as const};
      }
      if (job.singleReview ? job.checks?.flatStage !== 'preview' : job.checks?.flatStage === 'preview') throw conflict();
      verifyFinish(job, input.checks);
      if (job.checks?.flatStage === "approved") {
        if (briefVersion === undefined || assets.effectKey !== job.checks.flatEffect || assets.comparisonKey !== job.checks.flatComparison) throw conflict();
        assets = {...assets,checks:{...job.checks,...workerChecks(input.checks),
          reviewPoints:job.checks.reviewPoints,psdChecks:workerChecks(input.checks)}};
      } else assets = {...assets,checks:{...workerChecks(input.checks),...revisionFinish(job.checks),
        ...(job.singleReview && {singleReview:true,flatSha256}),
        ...(layerOnly && {layersOnlyRevision:true,layerUploadDigest:digest(input.effectKey)})}};
      const version = job.version + 1;
      const [result] = await tx.update(jobs).set({ ...assets, status: "review", version,
        error: null, leaseExpiresAt: null, updatedAt: now }).where(activeLease(jobId, lease));
      if (!result.affectedRows) throw conflict();
      if (usage) await saveArtistUsage(tx, jobId, usage, true);
      await archiveDraft(tx, job, version, "worker", assets, await submittingArtist(tx,job));
      return {status:"review" as const};
    });
  }

  private async recordFailure(db: Pick<Transaction,'update'>, jobId: string, lease: string, reason: string,
    issue?: ArtworkIssue, briefVersion?: number, briefNoteHash?: string) {
    const [result] = await db.update(jobs).set({ status: "failed", version: sql`${jobs.version} + 1`, lease: null,
      leaseExpiresAt: null, issue: issue ?? null, error: reason.trim().slice(0, 1000) || "制作失败", updatedAt: now })
      .where(and(activeLease(jobId, lease), briefVersion === undefined ? undefined : eq(jobs.version, briefVersion),
        briefNoteHash === undefined ? undefined : sql`SHA2(${jobs.revisionNote}, 256) = ${briefNoteHash}`));
    return result.affectedRows;
  }

  async fail(jobId: string, lease: string, reason: string, issue?: ArtworkIssue, briefVersion?: number, briefNoteHash?: string, usage?: ArtistUsage) {
    const db = await getDb();
    const failLease = async (tx: Pick<Transaction, 'update'>) => {
      if (!await this.recordFailure(tx, jobId, lease, reason, issue, briefVersion, briefNoteHash)) throw conflict();
    };
    if (usage) await db.transaction(async tx => {
      await failLease(tx);
      await saveArtistUsage(tx, jobId, usage, true);
    });
    else await failLease(db);
    return { status: "failed" as const };
  }

  // Only the server knows a claim failed before responding. A worker-reported error never retracts a start.
  async failUnsentClaim({jobId,lease,version}:{jobId:string;lease:string;version:number}, reason:string) {
    const failed = await (await getDb()).transaction(async tx => {
      const affected = await this.recordFailure(tx, jobId, lease, reason);
      // Reassignment can invalidate the lease while files are being prepared. Only retract this grant.
      await tx.delete(afterSaleStarts).where(and(eq(afterSaleStarts.jobId,jobId),eq(afterSaleStarts.version,version)));
      return affected;
    });
    if (!failed) throw conflict();
  }

  private async rows(jobId?: string, archive = false) {
    const db = await getDb();
    if (!archive) await this.expireUnresponsiveJobs();
    // A reviewer may have delivered an older version: identify the selected file pair, not the latest version.
    const replaced = exists(db.select({id:drafts.jobId}).from(drafts).where(and(eq(drafts.jobId,jobs.id),
      eq(drafts.source,"replacement"),eq(drafts.psdKey,jobs.psdKey),eq(drafts.effectKey,jobs.effectKey),eq(drafts.comparisonKey,jobs.comparisonKey))));
    const rows = await db.select({ job: jobs, order: orders, replaced, artistName: users.username, artistAvatar: users.avatar, createdEpoch: sql<number>`UNIX_TIMESTAMP(${orders.createdAt})` }).from(jobs).innerJoin(orders, eq(orders.id, jobs.orderId))
      .leftJoin(users,sql`${users.id} = COALESCE(${jobs.productionArtistId}, ${orders.designerUserId})`)
      .where(jobId ? eq(jobs.id, jobId) : undefined)
      .orderBy(asc(sql`${jobs.status} = 'approved'`), desc(jobs.updatedAt), desc(jobs.id)).limit(jobId ? 1 : 500);
    const legacy = rows.filter(({replaced,job}) => replaced && legacyPsdReport(job.checks));
    if (legacy.length) {
      const flats = await db.select().from(drafts).where(or(...legacy.map(({job})=>
        and(eq(drafts.jobId,job.id),eq(drafts.version,Number(job.checks?.flatVersion) || -1)))));
      const versions = new Map(flats.map(flat=>[flat.jobId,flat]));
      for (const {job} of legacy) job.checks = replacedPsdChecks(job.checks,versions.get(job.id));
    }
    return rows.map(({ job, order, artistName, artistAvatar, createdEpoch }) => ({
      intervention:!!order.interventionMessageId || cancellationPending(order.cancellationHistory),
      artistId:job.productionArtistId || order.designerUserId, artistName: artistName || order.designerName || "画师", artistAvatar,
      reviewerId:order.reviewerId, reviewerClaimedAt:order.reviewerClaimedAt, jobId: job.id, orderId: order.id, orderStatus: order.status, orderNumber: order.orderNumber, title: order.title, material: order.material,
      customMaterial: order.customMaterial, materialTemplate: order.materialTemplate, sourceImageUrl: order.sourceImageUrl,
      sourceImageUrls: order.sourceImageUrls ?? [order.sourceImageUrl], note: order.note, originalHollow: order.hollow,
      ...productionFinish(order,job.checks), noteAttachments: order.noteAttachments,
      status: job.status, mode: job.mode, singleReview:job.singleReview, revisionMode:revisionMode(job.checks),
      canReviseLayers:job.mode==='automation' && job.status==='review' && job.singleReview && !isImageOnly(order.materialTemplate) &&
        !!job.effectKey?.endsWith('.png') && !!job.psdKey && !!job.comparisonKey && job.checks?.singleReview===true &&
        !job.checks.templateChanged && !job.questionId && !job.replyUntil && !job.revisionAttachments?.length &&
        typeof job.checks.flatSha256==='string' && /^[a-f0-9]{64}$/.test(job.checks.flatSha256),
      round: job.round, version: job.version, attempt: job.attempt, revisionNote: job.revisionNote, revisionAttachments: job.revisionAttachments ?? [],
      workerStage: job.workerStage, workerProgressAt: deliveryIsoTime(job.workerProgressAt),
      replyUntil: (job.status === 'queued' || job.status === 'review') && job.replyUntil &&
        Date.parse(deliveryIsoTime(job.replyUntil)!) > Date.now() ? deliveryIsoTime(job.replyUntil) : null,
      error: job.error, issue: job.status === "failed" ? job.issue : null, checks: job.checks, effectKey: job.effectKey, psdKey: job.psdKey, comparisonKey: job.comparisonKey,
      deadline: new Date((Number(createdEpoch) + order.deliveryHours * 3600) * 1000).toISOString(),
      updatedAt: deliveryIsoTime(job.updatedAt)!, createdAt: new Date(Number(createdEpoch) * 1000).toISOString(), deliveryHours: order.deliveryHours,
    }));
  }

  async get(jobId: string, archive = false) { return (await this.rows(jobId, archive))[0] ?? null; }
  async list() { return this.rows(); }

  async reviewHistory(jobIds: string[]) {
    const byJob = new Map<string, { kind:string; revisionMode?:RevisionMode; artistCheck?: string; version: number; note: string; attachments: ReviewScreenshot[]; reviewerName: string; reviewerId:string; createdAt: string }[]>();
    if (!jobIds.length) return byJob;
    const db = await getDb();
    // Older staff uploads also emitted a supplement at V before committing the draft at V+1.
    // A real supplement consumes V+1 itself, so a subsequent upload cannot match that pair.
    const uploadTicket = sql<number | null>`CASE WHEN ${messages.kind}='supplement'
      AND ${messages.note} LIKE '为售后工单 #% 上传手改稿并提交审核' THEN (
        SELECT w.ticket_no FROM dispatch_automation_drafts d
        JOIN dispatch_automation_jobs j ON j.id=d.job_id
        JOIN dispatch_after_sale_work w ON w.order_id=j.order_id AND w.job_id=j.id
        WHERE d.job_id=${messages.jobId} AND d.review_version=${messages.version}+1
          AND d.source='replacement' AND d.submitted_by_id=${messages.reviewerId}
          AND d.client_id IS NOT NULL AND d.fingerprint IS NOT NULL AND d.created_at<=${messages.createdAt}
          AND w.job_version<=${messages.version} ORDER BY w.job_version DESC LIMIT 1
      ) END`;
    const history = await db.select({ message: messages, username: users.username, uploadTicket }).from(messages)
      .leftJoin(users, eq(users.id, messages.reviewerId)).where(inArray(messages.jobId, jobIds)).orderBy(asc(messages.version));
    for (const { message, username, uploadTicket } of history) {
      if (uploadTicket != null && !message.artistCheck && !message.checkArtistId && !message.attachments.length &&
          message.note === `为售后工单 #${uploadTicket} 上传手改稿并提交审核`) continue;
      const entries = byJob.get(message.jobId) ?? [];
      entries.push({ ...(message.kind==='revise_layers' ? {kind:'revise',revisionMode:'layers' as const} : {kind:message.kind}),
        artistCheck: message.artistCheck ? artistCheckInstructions[message.artistCheck] : undefined, version: message.version, note: message.note, attachments: message.attachments,
        reviewerId:message.reviewerId, reviewerName: username || "审稿人", createdAt: deliveryIsoTime(message.createdAt)! });
      byJob.set(message.jobId, entries);
    }
    return byJob;
  }

  async draftHistory(jobIds: string[]) {
    const db = await getDb();
    if (!jobIds.length) return [];
    const rows = await db.select({ draft: drafts, returnedAt: messages.createdAt, returnNote: messages.note })
      .from(drafts).innerJoin(jobs, eq(jobs.id,drafts.jobId))
      .leftJoin(messages, and(eq(messages.jobId,drafts.jobId),eq(messages.version,drafts.version),inArray(messages.kind,['revise','revise_layers'])))
      .where(inArray(drafts.jobId, jobIds)).orderBy(asc(drafts.version));
    const versions = new Map(rows.map(({draft})=>[`${draft.jobId}:${draft.version}`,draft]));
    for (const {draft} of rows) {
      if (draft.source === "replacement" && draft.psdKey && legacyPsdReport(draft.checks))
        draft.checks = replacedPsdChecks(draft.checks,versions.get(`${draft.jobId}:${draft.checks?.flatVersion}`));
    }
    return rows;
  }

  async archivedDeliveries(jobIds: string[]) {
    const db = await getDb();
    return db.select({ jobId: jobs.id, deliveryVersion: approvals.deliveryVersion, psdKey: deliveries.sourceFileKey, effectKey: approvals.effectKey })
      .from(approvals).innerJoin(jobs, eq(jobs.orderId, approvals.orderId))
      .innerJoin(orders,eq(orders.id,jobs.orderId))
      .innerJoin(deliveries, and(eq(deliveries.orderId, approvals.orderId), eq(deliveries.version, approvals.deliveryVersion)))
      .where(and(inArray(jobs.id, jobIds),eq(orders.workerScope,'normal'))).orderBy(desc(approvals.deliveryVersion));
  }

  async approvedEffect(orderId: string, deliveryVersion: number) {
    const db = await getDb();
    const [row] = await db.select({ userId: orders.userId, status: orders.status, designerUserId: orders.designerUserId,
      designerName: orders.designerName, effectKey: approvals.effectKey }).from(approvals)
      .innerJoin(orders, eq(orders.id, approvals.orderId))
      .where(and(eq(approvals.orderId, orderId), eq(approvals.deliveryVersion, deliveryVersion),
        inArray(orders.status, ["delivered", "completed"])));
    return row ?? null;
  }

  // Older workers exported an opaque effect. Only the selected, delivered draft's sheet has the ink backings.
  async approvedBackings(orderId: string, deliveryVersion: number) {
    const db = await getDb();
    const [row] = await db.select({ jobId: drafts.jobId, key: drafts.comparisonKey,
      width: sql<number>`JSON_EXTRACT(${drafts.checks}, '$.width')`,
      height: sql<number>`JSON_EXTRACT(${drafts.checks}, '$.height')` })
      .from(approvals).innerJoin(orders, eq(orders.id, approvals.orderId))
      .innerJoin(jobs, eq(jobs.orderId, approvals.orderId))
      .innerJoin(drafts, and(eq(drafts.jobId, jobs.id), eq(drafts.effectKey, approvals.effectKey),
        eq(drafts.version, sql`COALESCE(${approvals.selectedVersion}, ${approvals.version})`)))
      .where(and(eq(orders.id, orderId), eq(approvals.deliveryVersion, deliveryVersion),
        sql`COALESCE(JSON_EXTRACT(${drafts.checks}, '$.revisionHollow') = TRUE, ${orders.hollow}) = TRUE`,
        inArray(orders.status, ["delivered", "completed"]), eq(drafts.source, 'worker'),
        sql`JSON_EXTRACT(${orders.materialTemplate}, '$.imageOnly') IS NULL`,
        sql`JSON_EXTRACT(${drafts.checks}, '$.flatStage') IS NULL`));
    return row ?? null;
  }

  async decide(jobId: string, version: number, action: "plate" | "approve" | "revise" | "retry" | "replace" | "supplement", note?: string, replacement?: Partial<DraftAssets>, reviewerId?: string, screenshots: ReviewScreenshot[] = [], selectedVersion = version, artistCheck?: ArtistCheckId | 'auto', buyerMessageId?: string, mode?:RevisionMode) {
    const db = await getDb();
    return db.transaction(async tx => {
      const [ref] = await tx.select({ orderId: jobs.orderId }).from(jobs).where(eq(jobs.id, jobId));
      if (!ref) throw new DispatchAutomationError(404, "审核任务不存在");
      const [order] = await tx.select().from(orders).where(eq(orders.id, ref.orderId)).for("update");
      const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for("update");
      if (!order || !job) throw new DispatchAutomationError(404, "审核任务不存在");
      await requireReviewOwner(tx,order,reviewerId);
      const imageOnly = isImageOnly(order.materialTemplate);
      if (mode !== undefined && (action !== 'revise' || !['artwork','layers'].includes(mode)))
        throw new DispatchAutomationError(400,'仅退回稿件时可指定修改方式');
      if (mode && (selectedVersion!==version || job.status!=='review' || !job.singleReview || job.mode!=='automation' ||
          imageOnly || !job.effectKey || !job.psdKey || !job.comparisonKey || job.checks?.singleReview!==true)) throw conflict();
      const layers = mode === 'layers';
      const layerRetry = revisionMode(job.checks)==='layers';
      if (layerRetry && (action!=='retry' || job.status!=='failed' || note?.trim() || screenshots.length || replacement || artistCheck))
        throw layerConflict();
      if (action === "approve") {
        const [prior] = await tx.select().from(approvals).where(and(eq(approvals.orderId, order.id), eq(approvals.version, version)));
        if (prior && (prior.selectedVersion ?? prior.version) !== selectedVersion) throw conflict();
        if (prior) return { status: "approved" as const, version, deliveryVersion: prior.deliveryVersion };
      }
      if (action === "plate") {
        if (imageOnly || job.singleReview) throw conflict();
        const [prior] = await tx.select().from(messages).where(and(eq(messages.jobId,jobId),eq(messages.version,version),eq(messages.kind,"plate")));
        if (prior) return {status:job.status,version:job.version,deliveryVersion:null};
      }
      if (job.version !== version || !["in_progress", "delivered", "completed"].includes(order.status)) throw conflict();
      requireNoIntervention(order);
      if (order.serviceState?.pending?.hold) throw new DispatchAutomationError(409,'买家刚补充了要求，请稍后核对');
      if (job.replyUntil && Date.parse(deliveryIsoTime(job.replyUntil)!) > Date.now())
        throw new DispatchAutomationError(409,'正在等待买家回复，请稍后再审稿');
      const confirming = action === 'plate' || action === 'approve' || layers;
      if (confirming && order.serviceState?.blockDelivery) throw new DispatchAutomationError(409,'客户要求还未核实，请先处理订单沟通');
      if (order.status === 'in_progress' && confirming &&
          (buyerMessageId ?? null) !== await latestOrderBuyerNote(tx, order.id))
        throw new DispatchAutomationError(409,'买家留言已更新，请重新核对后再确认');
      // Sends and both confirmation steps hold the order lock. Only this delivery's active brief applies.
      const [brief] = confirming && order.status !== 'in_progress' ? await tx.select({
        ticketNo:afterSaleWork.ticketNo,jobVersion:afterSaleWork.jobVersion,
      }).from(afterSaleWork).where(and(eq(afterSaleWork.orderId,order.id),
        eq(afterSaleWork.deliveryVersion,sql`COALESCE((SELECT MAX(v.version) FROM dispatch_delivery_versions v WHERE v.order_id=${order.id}),0)`)))
        .orderBy(desc(afterSaleWork.jobVersion)).limit(1) : [];
      // A staff upload can create the brief and the draft at the same version.
      if (brief && action === 'approve' && selectedVersion < brief.jobVersion)
        throw new DispatchAutomationError(409,'旧稿仅供对照，请选择本次修稿的文件');
      if (brief?.ticketNo && (!buyerMessageId || buyerMessageId !== await latestTicketBuyerMessage(tx, order.id, brief.ticketNo)))
        throw new DispatchAutomationError(409,`工单 #${brief.ticketNo} 的买家要求已更新，请重新核对后再确认`);

      if (action === "plate") {
        if (!reviewerId || job.mode !== "automation" || job.status !== "review" || job.checks?.flatStage !== "preview" ||
            !job.effectKey || !job.comparisonKey || job.psdKey || job.checks.flatEffect !== job.effectKey || job.checks.flatComparison !== job.comparisonKey) throw conflict();
        await tx.insert(messages).values({jobId,version,kind:"plate",reviewerId,note:"平面画面确认通过，继续制作 PSD",attachments:[],createdAt:now});
        await tx.update(jobs).set({status:"queued",version:version+1,lease:null,leaseExpiresAt:null,
          checks:{...job.checks,templateChanged:undefined,flatStage:"approved",flatReviewer:reviewerId,flatVersion:version,flatApprovedAt:new Date().toISOString()},updatedAt:now}).where(eq(jobs.id,jobId));
        return {status:"queued" as const,version:version+1,deliveryVersion:null};
      }
      if (!imageOnly && job.checks?.flatStage === "preview" && (action === "approve" || (action === "replace" && !job.singleReview))) throw conflict();

      if (artistCheck && (!order.designerUserId || job.mode !== "automation" || !["supplement","revise"].includes(action))) {
        throw new DispatchAutomationError(400, "只有自动接单画师的审核反馈可保存跨单提醒");
      }
      if (artistCheck==='auto' && (action!=='revise' || job.status!=='review')) throw new DispatchAutomationError(400,'仅退回稿件时可选采用后归纳');
      const check = artistCheck ? { artistCheck:artistCheck==='auto' ? null : artistCheck, checkArtistId: job.productionArtistId ?? order.designerUserId } : {};
      if (action === "supplement") {
        if (!["processing","queued"].includes(job.status) || !reviewerId) throw conflict();
        if (!note?.trim() && !screenshots.length) throw new DispatchAutomationError(400,"请填写补充要求或上传附件");
        await tx.insert(messages).values({...check,kind:"supplement",jobId,version,reviewerId,note:note?.trim() || "",attachments:screenshots,createdAt:now});
        const checks = resetFlatApproval(job.checks,note);
        // A running worker only refreshes notes. Reclaim the task to replace its
        // original print brief, attachments and any already-approved reference.
        const restart = job.status === "processing" && revisionHollow(checks) !== revisionHollow(job.checks);
        const status = restart ? "queued" : job.status;
        await tx.update(jobs).set({version:version+1,checks,
          ...(restart ? {status,lease:null,leaseExpiresAt:null,workerStage:null,workerProgressAt:null,updatedAt:now} : {}),
          revisionNote:joinNotes(job.revisionNote,note || "请查看补充标注图"),
          revisionAttachments:[...(job.revisionAttachments ?? []),...screenshots]}).where(eq(jobs.id,jobId));
        return {status,version:version+1,deliveryVersion:null};
      }
      // Keep the failure and its disposition in the same transaction that clears the live error.
      if (job.status === "failed" && action !== "approve") {
        let reason = job.error || '制作失败';
        const resident = readResidentTest();
        if (resident && (action === 'retry' || action === 'revise')) {
          const proof = readResidentRecovery();
          if (!proof || action !== 'retry' || proof.adminId !== reviewerId || proof.jobId !== jobId ||
              proof.orderId !== order.id || version !== 2 || selectedVersion !== version || note || screenshots.length ||
              replacement || artistCheck || buyerMessageId || !await verifiedResidentRecovery(tx,resident,proof,'failed'))
            throw new DispatchAutomationError(409,'常驻验收未匹配已核账的首次生图失败，请核对后再重试');
          reason += proof.audit;
        }
        await tx.insert(artworkFailures).values({jobId, version, round:job.round,
          reason, issue:job.issue, failedAt:job.updatedAt, action, handledAt:now});
      }
      await preserveLiveDraft(tx, job);

      if (action === "revise" || action === "retry") {
        if (job.status !== "failed" && !(action === "revise" && job.status === "review")) throw conflict();
        const revise = action === "revise";
        const revisionNote = joinNotes(job.revisionNote, note || (screenshots.length ? "请按本轮截图标注修改。" : ""));
        if (layerRetry) await verifyLayerRevision(tx,order,job);
        if (layers && (!note?.trim() || job.revisionAttachments?.length || screenshots.length || replacement ||
            artistCheck || requestedHollow(note)!==undefined))
          throw layerConflict();
        const layerHash = layers ? await layerBase(tx,order,job,version) : undefined;
        if (layers && job.checks?.flatSha256!==layerHash) throw layerConflict();
        if (revise) {
          if (!reviewerId) throw new DispatchAutomationError(403, "缺少审核人身份");
          if (!note?.trim() && !screenshots.length) throw new DispatchAutomationError(400, "请填写修改要求或添加截图");
          await tx.insert(messages).values({ ...check, kind:layers ? 'revise_layers' : 'revise', jobId, version, reviewerId, note: note?.trim() || "", attachments: screenshots, createdAt: now });
        }
        const changed = revise || note?.trim() || screenshots.length;
        const prior = changed || layerRetry ? undefined : await roundRevision(tx,job);
        const checks = layers ? {flatStage:'preview',...revisionFinish(job.checks),revisionMode:'layers',
          layerRevision:{draftVersion:version,flatSha256:layerHash,binding:layerBinding(order,job,revisionNote)}}
          : mode==='artwork' ? {...resetFlatApproval(job.checks,note),revisionMode:'artwork'}
          : changed ? resetFlatApproval(job.checks,note) : prior
          ? {...job.checks,retryRevision:{queuedVersion:version+1,draftVersion:prior.draftVersion}} : job.checks;
        await tx.update(jobs).set({ status: "queued", version: version + 1, lease: null, leaseExpiresAt: null, error: null, issue:null,
          checks,
          round: revise && job.status === "review" && job.round !== null ? job.round + 1 : job.round,
          revisionNote,
          // A failed attempt produced no new draft, so its outstanding annotations still apply.
          revisionAttachments: revise ? [...(job.revisionAttachments ?? []).filter(asset => job.status === "failed" || "url" in asset), ...screenshots] : job.revisionAttachments,
          updatedAt: now }).where(eq(jobs.id, jobId));
        return { status: "queued" as const, version: version + 1, deliveryVersion: null };
      }
      if (action === "replace") {
        if (job.status !== "review" && job.status !== "failed") throw conflict();
        if (!replacement?.effectKey && !replacement?.psdKey) throw new DispatchAutomationError(400, "请选择需要替换的文件");
        if (job.checks?.flatStage === "approved" && replacement.effectKey && replacement.effectKey !== job.checks.flatEffect)
          throw new DispatchAutomationError(409,"画面已确认，请退回修改后重新确认平面稿");
        const base = job.status === "review" ? job : null;
        const sameEffect = base && (!replacement.effectKey || replacement.effectKey === base.effectKey);
        const checks = replacement.psdKey
          ? await loadReplacementChecks(tx,jobId,sameEffect ? job.checks : revisionFinish(job.checks))
          : revisionFinish(job.checks);
        const assets = verifyAssets(jobId, { effectKey: replacement.effectKey ?? base?.effectKey ?? undefined,
          psdKey: replacement.psdKey ?? base?.psdKey ?? undefined, comparisonKey: sameEffect ? job.comparisonKey : replacement.comparisonKey,
          checks }, imageOnly);
        await tx.update(jobs).set({ ...assets, status: "review", version: version + 1, error: null, lease: null,
          leaseExpiresAt: null, updatedAt: now }).where(eq(jobs.id, jobId));
        await archiveDraft(tx, job, version + 1, "replacement", assets, reviewerId ?? null);
        return { status: "review" as const, version: version + 1, deliveryVersion: null };
      }
      const requiresPsd = !imageOnly;
      if (action !== "approve" || job.status !== "review" || !job.effectKey || Boolean(job.psdKey) !== requiresPsd || !order.designerUserId) throw conflict();
      if (!reviewerId) throw new DispatchAutomationError(403, "缺少审核人身份");
      const [chosen] = await tx.select().from(drafts).where(and(eq(drafts.jobId, jobId),eq(drafts.version,selectedVersion)));
      if (!chosen || Boolean(chosen.psdKey) !== requiresPsd || chosen.checks?.flatStage === "preview" || chosen.checks?.supersededBeforeReview === true || chosen.version > version) throw conflict();
      const [superseded] = await tx.select({version:messages.version}).from(messages).where(and(eq(messages.jobId,jobId),
        or(eq(messages.kind,'buyer'),and(eq(messages.kind,'revise_layers'),eq(messages.reviewerId,'system:dispatch-service'))),
        sql`${messages.version} >= ${selectedVersion}`)).limit(1);
      if (superseded) throw new DispatchAutomationError(409,'买家已更新要求，旧稿仅供对照，请选择新稿');
      const {effectKey,psdKey,comparisonKey} = chosen;
      const checks = chosen.source === "replacement" && psdKey && legacyPsdReport(chosen.checks)
        ? await loadReplacementChecks(tx,jobId,chosen.checks) : chosen.checks;
      const history = await tx.select().from(deliveries).where(eq(deliveries.orderId, order.id)).orderBy(asc(deliveries.version));
      const [counts] = await tx.select({ count: buyerMessages }).from(orders).where(eq(orders.id, order.id));
      const deliveryVersion = !history.length && order.status !== "in_progress" ? 1 : history.length;
      const effectUrl = `/api/dispatch/orders/${encodeURIComponent(order.id)}/approved-effect?version=${deliveryVersion}`;
      const added = nextDeliveryVersions(order, history, { id: order.designerUserId, username: order.designerName ?? "" },
        { comparisonImageUrl: effectUrl, sourceFileKey: psdKey, clientId: `${job.id}-${version}` }, Number(counts.count));
      if (!added.length || added.at(-1)?.version !== deliveryVersion) throw conflict();
      await tx.insert(deliveries).values(added.map(entry => ({ ...entry, orderId:order.id,
        deliveredAt: entry.version === deliveryVersion ? now : entry.deliveredAt?.replace("T"," ").replace("Z","") ?? null })));
      if (brief?.ticketNo) {
        await tx.update(chat).set({ticketState:"resolved",ticketDelivery:deliveryVersion})
          .where(and(eq(chat.orderId,order.id),eq(chat.ticketNo,brief.ticketNo),eq(chat.ticketState,"working")));
      }
      if (deliveryVersion > 0) {
        await tx.update(marketItems).set({ status: "rejected", rejectionReason: "买家已收到新版交付，请提交最新稿件", updatedAt: now })
          .where(and(eq(marketItems.dispatchOrderId, order.id), eq(marketItems.status, "pending")));
      }
      await tx.insert(approvals).values({ orderId: order.id, version, selectedVersion, deliveryVersion, effectKey, reviewerId, approvedAt: now });
      if (order.status==='in_progress' || brief) await learnFromRevision(tx,chosen,brief?.jobVersion ?? 0);
      await tx.update(orders).set({ status: order.status === "completed" ? "completed" : "delivered", sourceFileKey: psdKey, comparisonImageUrl: effectUrl,
        ...(order.serviceState && (order.serviceState.freeRepair || order.serviceState.localOnly || order.serviceState.phase==='artist') &&
          {serviceState:{...order.serviceState,freeRepair:undefined,localOnly:undefined,...(!order.serviceState.human && {phase:'resolved' as const})}}),
        deliveredAt: now, updatedAt: now }).where(eq(orders.id, order.id));
      if (order.status === "completed") {
        await queueReceivedDelivery(tx, { ...order, sourceFileKey: psdKey, comparisonImageUrl: effectUrl }, deliveryVersion, order.designerUserId);
      }
      await tx.update(jobs).set({ status: "approved", effectKey,psdKey,comparisonKey,checks, questionId:null,replyUntil:null, lease: null, leaseExpiresAt: null, updatedAt: now }).where(eq(jobs.id, jobId));
      return { status: "approved" as const, version, deliveryVersion };
    }, { isolationLevel: "read committed" });
  }
}

export const dispatchAutomation = new DispatchAutomation();
