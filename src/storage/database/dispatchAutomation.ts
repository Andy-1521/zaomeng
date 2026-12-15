import { DispatchAutomationError } from "@/lib/dispatchAutomationError";
import { queueReceivedDelivery } from "./dispatchMarketSubmission";
import { requireReviewOwner } from "./dispatchReviewer";
import type { WorkerStage } from "@/lib/dispatchWorkerStage";
import { randomInt, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { artistCheckIds, artistCheckInstructions, type ArtistCheckId } from "@/lib/dispatchArtistChecks";
import { automationArtistIds, maxProductionSlots } from "@/lib/dispatchAutomationArtists";
import { caseTemplates } from "@/lib/dispatchTemplates";
import { getDispatchDesignerName } from "@/lib/dispatchDesignerAccount";
import { deliveryIsoTime, nextDeliveryVersions } from "@/lib/dispatchDeliveryHistory";
import { getDb } from "./client";
import { marketItems, dispatchRevisionMessages as chat, dispatchOrders as orders, dispatchDeliveryVersions as deliveries, users } from "./shared/schema";
import { artworkFailures, afterSaleWork, automationSettings, automationJobs as jobs, automationApprovals as approvals, automationReviewMessages as messages, automationDrafts as drafts, type ArtworkIssue, type ReviewScreenshot } from "./shared/dispatchAutomationSchema";
import { buyerMessages } from "./dispatchOrderManager";

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0];
type Job = typeof jobs.$inferSelect;
export type DraftAssets = { effectKey: string; psdKey: string; comparisonKey?: string | null; checks?: Record<string, unknown> | null };
type ArchivedAssets = Omit<DraftAssets, "psdKey"> & { psdKey: string | null };
// These fields describe a server-owned review decision, never worker assertions.
const flatFields = ["flatStage", "flatEffect", "flatComparison", "flatReviewer", "flatVersion", "flatApprovedAt", "flatSha256"] as const;
function workerChecks(checks?: Record<string, unknown> | null) {
  return Object.fromEntries(Object.entries(checks ?? {}).filter(([key]) => !flatFields.some(field => field === key)));
}
export function resetFlatApproval(checks: Record<string, unknown> | null) {
  return checks?.flatStage ? {...workerChecks(checks), flatStage:"preview"} : checks;
}
export { DispatchAutomationError } from "@/lib/dispatchAutomationError";

const now = sql`UTC_TIMESTAMP(3)`;
const leaseExpiry = sql`DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 10 MINUTE)`;
const leaseExpired = sql`${jobs.leaseExpiresAt} <= UTC_TIMESTAMP(3)`;
const reclaimable = or(eq(jobs.status, "queued"), and(eq(jobs.status, "processing"), leaseExpired,
  sql`${jobs.leaseRound} < 3`));
const conflict = () => new DispatchAutomationError(409, "任务状态或版本已更新，请刷新后重试");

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

function verifyAssets(jobId: string, assets: Partial<DraftAssets>) {
  for (const [kind, key] of [["effect", assets.effectKey], ["psd", assets.psdKey], ["comparison", assets.comparisonKey]] as const) {
    if (kind === "comparison" && key == null) continue;
    verifyAssetKey(jobId,kind,key);
  }
  if (!assets.effectKey || !assets.psdKey) throw new DispatchAutomationError(400, "请提供效果图和 PSD 文件");
  return { effectKey: assets.effectKey, psdKey: assets.psdKey, comparisonKey: assets.comparisonKey ?? null, checks: assets.checks ?? null };
}

export async function archiveDraft(tx: Transaction, job: Pick<Job, "id" | "round">, version: number, source: "worker" | "replacement" | "artist", assets: ArchivedAssets, request?:{clientId:string; fingerprint:string}) {
  const [previous] = job.round === null ? [] : await tx.select({ fileVersion: drafts.fileVersion }).from(drafts)
    .where(and(eq(drafts.jobId, job.id), eq(drafts.round, job.round))).orderBy(desc(drafts.fileVersion)).limit(1);
  await tx.insert(drafts).values({ ...assets, ...request, jobId: job.id, version, round: job.round,
    fileVersion: job.round === null ? null : (previous?.fileVersion ?? 0) + 1, source, createdAt: now });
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

class DispatchAutomation {
  async queueContact() {
    const db = await getDb();
    const [policy] = await db.select({lastPoll:automationSettings.lastPollAt}).from(automationSettings).where(eq(automationSettings.id,1));
    const [active] = await db.select({contact:jobs.updatedAt})
      .from(jobs).where(and(eq(jobs.status,"processing"),eq(jobs.mode,"automation"))).orderBy(desc(jobs.updatedAt)).limit(1);
    const contactAt = [deliveryIsoTime(policy?.lastPoll ?? null), deliveryIsoTime(active?.contact ?? null)].filter(Boolean).sort().at(-1) ?? null;
    return {contactAt, stale: !!contactAt && Date.now() - Date.parse(contactAt) >= 90000};
  }

  private async expireUnresponsiveJobs() {
    const db = await getDb();
    await db.update(jobs).set({ status: "failed", error: "制作端连续三次失联，请检查连接后重试",
      version: sql`${jobs.version} + 1`, lease: null, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(jobs.status, "processing"), leaseExpired, sql`${jobs.leaseRound} >= 3`));
  }

  async claim(slots = 1, twoStage = false) {
    if (!Number.isInteger(slots) || slots < 1 || slots > maxProductionSlots) throw new DispatchAutomationError(400, "制作并发数无效");
    const designerIds = automationArtistIds();
    const db = await getDb();
    await this.expireUnresponsiveJobs();
    return db.transaction(async tx => {
      // The heartbeat row serializes claims across concurrent worker polls.
      const [heartbeat] = await tx.update(automationSettings).set({lastPollAt:now}).where(eq(automationSettings.id,1));
      if (!heartbeat.affectedRows) throw new DispatchAutomationError(503, "制作队列尚未初始化");
      const [policy] = await tx.select().from(automationSettings).where(eq(automationSettings.id,1)).for("update");
      if (!policy) throw new DispatchAutomationError(503, "自动接单设置不可用");
      if (!designerIds.length) throw new DispatchAutomationError(503, "自动接单画师尚未配置");
      const artists = await tx.select({ id: users.id, name: users.username }).from(users)
        .where(and(inArray(users.id, designerIds), eq(users.isActive, true), eq(users.isDesigner, true)));
      if (!artists.length) throw new DispatchAutomationError(503, "自动接单画师账号不可用");
      const availableIds = artists.map(artist => artist.id);
      const productionArtist = sql<string>`COALESCE(${jobs.productionArtistId}, ${orders.designerUserId})`;
      const busy = await tx.select({artist:productionArtist}).from(jobs).innerJoin(orders, eq(orders.id,jobs.orderId))
        .where(and(eq(jobs.mode,"automation"), eq(jobs.status,"processing"),
          sql`${jobs.leaseExpiresAt} > UTC_TIMESTAMP(3)`)).limit(slots);
      if (busy.length >= slots) return null;

      // During a rolling upgrade, an older worker may still poll. It cannot resume
      // jobs that have entered the flat-review protocol.
      const compatible = twoStage ? undefined : sql`JSON_EXTRACT(${jobs.checks}, '$.flatStage') IS NULL`;
      const assigned = and(inArray(orders.status, ["in_progress", "delivered", "completed"]),
        inArray(orders.id, tx.select({orderId:jobs.orderId}).from(jobs).where(and(eq(jobs.mode,"automation"),inArray(productionArtist,availableIds),reclaimable,compatible))));
      const unassigned = and(eq(orders.status,"pending_assignment"), inArray(orders.deliveryHours,[3,9,24]),
        notInArray(orders.userId,designerIds), isNull(orders.designerUserId), isNull(orders.designerName),
        or(validTemplateSelection, sql`JSON_UNQUOTE(JSON_EXTRACT(${orders.materialTemplate}, '$.key')) REGEXP
          CONCAT('^dispatch-templates/users/', ${orders.userId}, '/[a-f0-9-]{36}[.]psd$')`),
        sql`${orders.createdAt} <= CURRENT_TIMESTAMP - INTERVAL 3 MINUTE`,
        sql`UNIX_TIMESTAMP(${orders.createdAt}) + ${orders.deliveryHours} * 3600 >= UNIX_TIMESTAMP()`);
      const [order] = await tx.select().from(orders).where(policy.enabled ? or(assigned,unassigned) : assigned)
        .orderBy(asc(orders.deliveryHours),asc(orders.createdAt),asc(orders.id)).limit(1).for("update",{skipLocked:true});
      if (!order) return null;
      const lease = randomUUID();
      let job: Job;
      if (order.status !== "pending_assignment") {
        const [eligible] = await tx.select().from(jobs).where(and(eq(jobs.orderId, order.id), reclaimable,compatible)).for("update");
        if (!eligible) return null;
        job = { ...eligible, leaseRound: eligible.status === "processing" ? eligible.leaseRound + 1 : 1, status: "processing", attempt: eligible.attempt + 1, version: eligible.version + 1 };
        if (twoStage || job.checks?.flatStage) job.checks = {...job.checks, flatStage:job.checks?.flatStage === "approved" ? "approved" : "preview"};
        await tx.update(jobs).set({ status: job.status, lease, leaseExpiresAt: leaseExpiry,
          checks:job.checks, workerStage: null, workerProgressAt: null, attempt: job.attempt, leaseRound: job.leaseRound, version: job.version, updatedAt: now }).where(eq(jobs.id, job.id));
      } else {
        const idle = artists.filter(artist => !busy.some(job => job.artist === artist.id));
        const candidates = idle.length ? idle : artists;
        const artist = candidates[randomInt(candidates.length)];
        const designerId = artist.id;
        const designerName = getDispatchDesignerName(artist.name);
        const [previous] = await tx.select().from(jobs).where(eq(jobs.orderId, order.id)).for("update");
        if (previous && previous.status !== "closed") throw conflict();
        const id = previous?.id ?? randomUUID();
        await tx.update(orders).set({ status: "in_progress", designerUserId: designerId, designerName, updatedAt: now })
          .where(eq(orders.id, order.id));
        if (previous) {
          await tx.update(jobs).set({status:"processing", mode:"automation", productionArtistId:null, attempt:previous.attempt + 1,
            checks:twoStage ? {flatStage:"preview"} : null, leaseRound:1, lease, leaseExpiresAt:leaseExpiry, version:previous.version + 1, error:null, issue:null, updatedAt:now})
            .where(eq(jobs.id,id));
        } else {
          await tx.insert(jobs).values({ id, orderId: order.id, status: "processing", version: 1,
            checks:twoStage ? {flatStage:"preview"} : null, round: 0, attempt: 1, leaseRound: 1, lease, leaseExpiresAt: leaseExpiry, revisionNote: "", updatedAt: now });
        }
        [job] = await tx.select().from(jobs).where(eq(jobs.id, id));
        Object.assign(order, { status: "in_progress", designerUserId: designerId, designerName });
      }
      const artistId = job.productionArtistId ?? order.designerUserId!;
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
      return { jobId: job.id, order, artistChecks, lease, version: job.version, attempt: job.attempt, revisionNote: job.revisionNote,
        flatStage:job.checks?.flatStage === "approved" ? "approved" as const : job.checks?.flatStage === "preview" ? "preview" as const : undefined,
        flatReferenceKey:job.checks?.flatStage === "approved" ? job.checks.flatEffect as string : null,
        flatComparisonKey:job.checks?.flatStage === "approved" ? job.checks.flatComparison as string : null,
        flatVersion:job.checks?.flatStage === "approved" ? job.checks.flatVersion as number : null,
        flatSha256:job.checks?.flatStage === "approved" ? job.checks.flatSha256 as string | undefined : undefined,
        revisionAttachments: job.revisionAttachments ?? [], ...previous };
    }, { isolationLevel: "read committed" });
  }

  async renew(jobId: string, lease: string, stage?: WorkerStage) {
    const db = await getDb();
    const [result] = await db.update(jobs).set({ leaseExpiresAt: leaseExpiry, updatedAt: now,
      ...(stage ? {workerStage: stage, workerProgressAt: now} : {}) }).where(activeLease(jobId, lease));
    if (!result.affectedRows) throw conflict();
    return { status: "processing" as const };
  }

  async workerBrief(jobId:string, lease:string) {
    const db = await getDb();
    const [brief] = await db.select({version:jobs.version, note:jobs.revisionNote, attachments:jobs.revisionAttachments,checks:jobs.checks})
      .from(jobs).where(activeLease(jobId,lease));
    if (!brief) throw conflict();
    return {...brief, flatStage:brief.checks?.flatStage === "approved" ? "approved" : "preview"};
  }

  async submitFlat(jobId:string, lease:string, version:number, effectKey:string, comparisonKey:string, checks?:Record<string,unknown>) {
    // Flat PNG bytes are the immutable input for the next production stage.
    verifyAssetKey(jobId,"effect",effectKey);
    verifyAssetKey(jobId,"comparison",comparisonKey);
    if (!effectKey.endsWith(".png")) throw new DispatchAutomationError(400,"平面稿请上传无损 PNG 文件");
    const db = await getDb();
    return db.transaction(async tx => {
      const [job] = await tx.select().from(jobs).where(eq(jobs.id,jobId)).for("update");
      if (!job || job.mode !== "automation") throw conflict();
      if (job.status === "review" && job.lease === lease && job.version === version+1 &&
          job.checks?.flatStage === "preview" && job.effectKey === effectKey && job.comparisonKey === comparisonKey)
        return {status:"review" as const,version:job.version};
      if (job.checks?.flatStage === "approved") throw conflict();
      const fresh = job.version === version;
      const assets = {effectKey,psdKey:null,comparisonKey,checks:{...workerChecks(checks),flatStage:"preview",flatEffect:effectKey,
        flatComparison:comparisonKey,...(typeof checks?.flatSha256 === "string" && /^[a-f0-9]{64}$/.test(checks.flatSha256) ? {flatSha256:checks.flatSha256} : {})}};
      const [saved] = await tx.update(jobs).set({...assets,status:fresh ? "review" : "queued",version:job.version+1,
        lease:fresh ? lease : null,leaseExpiresAt:null,error:null,issue:null,updatedAt:now}).where(activeLease(jobId,lease));
      if (!saved.affectedRows) throw conflict();
      await archiveDraft(tx,job,job.version+1,"worker",assets);
      return {status:fresh ? "review" as const : "queued" as const,version:job.version+1};
    });
  }

  async submit(jobId: string, lease: string, input: DraftAssets, briefVersion?:number) {
    let assets = verifyAssets(jobId, input);
    const db = await getDb();
    return db.transaction(async tx => {
      const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for("update");
      if (!job) throw conflict();
      if (job.status === "review" && job.lease === lease && job.effectKey === assets.effectKey &&
        job.psdKey === assets.psdKey && job.comparisonKey === assets.comparisonKey) return {status:"review" as const};
      // A message can arrive during export or upload. Keep the new files as inputs for the same round.
      const [unread] = briefVersion === undefined ? await tx.select({version:messages.version}).from(messages)
        .where(and(eq(messages.jobId,jobId),eq(messages.version,job.version-1),eq(messages.kind,"supplement"))) : [];
      if (unread || (briefVersion !== undefined && briefVersion !== job.version)) {
        const [saved] = await tx.update(jobs).set({...assets,checks:resetFlatApproval(job.checks),status:"queued",version:job.version+1,
          lease:null,leaseExpiresAt:null,updatedAt:now}).where(activeLease(jobId,lease));
        if (!saved.affectedRows) throw conflict();
        return {status:"queued" as const};
      }
      if (job.checks?.flatStage === "preview") throw conflict();
      if (job.checks?.flatStage === "approved") {
        if (briefVersion === undefined || assets.effectKey !== job.checks.flatEffect || assets.comparisonKey !== job.checks.flatComparison) throw conflict();
        assets = {...assets,checks:{...job.checks,...workerChecks(input.checks),
          reviewPoints:job.checks.reviewPoints,psdChecks:workerChecks(input.checks)}};
      } else assets = {...assets,checks:workerChecks(input.checks)};
      const version = job.version + 1;
      const [result] = await tx.update(jobs).set({ ...assets, status: "review", version,
        error: null, leaseExpiresAt: null, updatedAt: now }).where(activeLease(jobId, lease));
      if (!result.affectedRows) throw conflict();
      await archiveDraft(tx, job, version, "worker", assets);
      return {status:"review" as const};
    });
  }

  async fail(jobId: string, lease: string, reason: string, issue?: ArtworkIssue) {
    const db = await getDb();
    const [result] = await db.update(jobs).set({ status: "failed", version: sql`${jobs.version} + 1`, lease: null,
      leaseExpiresAt: null, issue: issue ?? null, error: reason.trim().slice(0, 1000) || "制作失败", updatedAt: now }).where(activeLease(jobId, lease));
    if (!result.affectedRows) throw conflict();
    return { status: "failed" as const };
  }

  private async rows(jobId?: string, archive = false) {
    const db = await getDb();
    if (!archive) await this.expireUnresponsiveJobs();
    const rows = await db.select({ job: jobs, order: orders, artistName: users.username, artistAvatar: users.avatar, createdEpoch: sql<number>`UNIX_TIMESTAMP(${orders.createdAt})` }).from(jobs).innerJoin(orders, eq(orders.id, jobs.orderId))
      .leftJoin(users,sql`${users.id} = COALESCE(${jobs.productionArtistId}, ${orders.designerUserId})`)
      .where(jobId ? eq(jobs.id, jobId) : undefined)
      .orderBy(asc(sql`${jobs.status} = 'approved'`), desc(jobs.updatedAt), desc(jobs.id)).limit(jobId ? 1 : 500);
    return rows.map(({ job, order, artistName, artistAvatar, createdEpoch }) => ({
      artistId:job.productionArtistId || order.designerUserId, artistName: artistName || order.designerName || "画师", artistAvatar,
      reviewerId:order.reviewerId, reviewerClaimedAt:order.reviewerClaimedAt, jobId: job.id, orderId: order.id, orderStatus: order.status, orderNumber: order.orderNumber, title: order.title, material: order.material,
      customMaterial: order.customMaterial, materialTemplate: order.materialTemplate, sourceImageUrl: order.sourceImageUrl,
      sourceImageUrls: order.sourceImageUrls ?? [order.sourceImageUrl], note: order.note, hollow: order.hollow,
      hollowDetails: order.hollowDetails, hollowAttachments: order.hollowAttachments, noteAttachments: order.noteAttachments,
      status: job.status, mode: job.mode, round: job.round, version: job.version, attempt: job.attempt, revisionNote: job.revisionNote, revisionAttachments: job.revisionAttachments ?? [],
      workerStage: job.workerStage, workerProgressAt: deliveryIsoTime(job.workerProgressAt),
      error: job.error, issue: job.status === "failed" ? job.issue : null, checks: job.checks, effectKey: job.effectKey, psdKey: job.psdKey, comparisonKey: job.comparisonKey,
      deadline: new Date((Number(createdEpoch) + order.deliveryHours * 3600) * 1000).toISOString(),
      updatedAt: deliveryIsoTime(job.updatedAt)!, createdAt: new Date(Number(createdEpoch) * 1000).toISOString(), deliveryHours: order.deliveryHours,
    }));
  }

  async get(jobId: string, archive = false) { return (await this.rows(jobId, archive))[0] ?? null; }
  async list() { return this.rows(); }

  async reviewHistory(jobIds: string[]) {
    const byJob = new Map<string, { kind:string; artistCheck?: string; version: number; note: string; attachments: ReviewScreenshot[]; reviewerName: string; reviewerId:string; createdAt: string }[]>();
    if (!jobIds.length) return byJob;
    const db = await getDb();
    const history = await db.select({ message: messages, username: users.username }).from(messages)
      .leftJoin(users, eq(users.id, messages.reviewerId)).where(inArray(messages.jobId, jobIds)).orderBy(asc(messages.version));
    for (const { message, username } of history) {
      const entries = byJob.get(message.jobId) ?? [];
      entries.push({ kind:message.kind, artistCheck: message.artistCheck ? artistCheckInstructions[message.artistCheck] : undefined, version: message.version, note: message.note, attachments: message.attachments,
        reviewerId:message.reviewerId, reviewerName: username || "审稿人", createdAt: deliveryIsoTime(message.createdAt)! });
      byJob.set(message.jobId, entries);
    }
    return byJob;
  }

  async draftHistory(jobIds: string[]) {
    const db = await getDb();
    if (!jobIds.length) return [];
    return db.select({ draft: drafts, returnedAt: messages.createdAt, returnNote: messages.note })
      .from(drafts).innerJoin(jobs, eq(jobs.id,drafts.jobId))
      .leftJoin(messages, and(eq(messages.jobId,drafts.jobId),eq(messages.version,drafts.version),eq(messages.kind,"revise")))
      .where(inArray(drafts.jobId, jobIds)).orderBy(asc(drafts.version));
  }

  async archivedDeliveries(jobIds: string[]) {
    const db = await getDb();
    return db.select({ jobId: jobs.id, deliveryVersion: approvals.deliveryVersion, psdKey: deliveries.sourceFileKey, effectKey: approvals.effectKey })
      .from(approvals).innerJoin(jobs, eq(jobs.orderId, approvals.orderId))
      .innerJoin(deliveries, and(eq(deliveries.orderId, approvals.orderId), eq(deliveries.version, approvals.deliveryVersion)))
      .where(inArray(jobs.id, jobIds)).orderBy(desc(approvals.deliveryVersion));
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
      .where(and(eq(orders.id, orderId), eq(approvals.deliveryVersion, deliveryVersion), eq(orders.hollow, true),
        inArray(orders.status, ["delivered", "completed"]), eq(drafts.source, 'worker'),
        sql`JSON_EXTRACT(${drafts.checks}, '$.flatStage') IS NULL`));
    return row ?? null;
  }

  async decide(jobId: string, version: number, action: "plate" | "approve" | "revise" | "retry" | "replace" | "supplement", note?: string, replacement?: Partial<DraftAssets>, reviewerId?: string, screenshots: ReviewScreenshot[] = [], selectedVersion = version, artistCheck?: ArtistCheckId) {
    const db = await getDb();
    return db.transaction(async tx => {
      const [ref] = await tx.select({ orderId: jobs.orderId }).from(jobs).where(eq(jobs.id, jobId));
      if (!ref) throw new DispatchAutomationError(404, "审核任务不存在");
      const [order] = await tx.select().from(orders).where(eq(orders.id, ref.orderId)).for("update");
      const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for("update");
      if (!order || !job) throw new DispatchAutomationError(404, "审核任务不存在");
      await requireReviewOwner(tx,order,reviewerId);
      if (action === "approve") {
        const [prior] = await tx.select().from(approvals).where(and(eq(approvals.orderId, order.id), eq(approvals.version, version)));
        if (prior && (prior.selectedVersion ?? prior.version) !== selectedVersion) throw conflict();
        if (prior) return { status: "approved" as const, version, deliveryVersion: prior.deliveryVersion };
      }
      if (action === "plate") {
        const [prior] = await tx.select().from(messages).where(and(eq(messages.jobId,jobId),eq(messages.version,version),eq(messages.kind,"plate")));
        if (prior) return {status:job.status,version:job.version,deliveryVersion:null};
      }
      if (job.version !== version || !["in_progress", "delivered", "completed"].includes(order.status)) throw conflict();

      if (action === "plate") {
        if (!reviewerId || job.mode !== "automation" || job.status !== "review" || job.checks?.flatStage !== "preview" ||
            !job.effectKey || !job.comparisonKey || job.psdKey || job.checks.flatEffect !== job.effectKey || job.checks.flatComparison !== job.comparisonKey) throw conflict();
        await tx.insert(messages).values({jobId,version,kind:"plate",reviewerId,note:"平面画面确认通过，继续制作 PSD",attachments:[],createdAt:now});
        await tx.update(jobs).set({status:"queued",version:version+1,lease:null,leaseExpiresAt:null,
          checks:{...job.checks,flatStage:"approved",flatReviewer:reviewerId,flatVersion:version,flatApprovedAt:new Date().toISOString()},updatedAt:now}).where(eq(jobs.id,jobId));
        return {status:"queued" as const,version:version+1,deliveryVersion:null};
      }
      if (job.checks?.flatStage === "preview" && (action === "approve" || action === "replace")) throw conflict();

      if (artistCheck && (!order.designerUserId || job.mode !== "automation" || !["supplement","revise"].includes(action))) {
        throw new DispatchAutomationError(400, "只有自动接单画师的审核反馈可保存跨单提醒");
      }
      const check = artistCheck ? { artistCheck, checkArtistId: job.productionArtistId ?? order.designerUserId } : {};
      if (action === "supplement") {
        if (!["processing","queued"].includes(job.status) || !reviewerId) throw conflict();
        if (!note?.trim() && !screenshots.length) throw new DispatchAutomationError(400,"请填写补充要求或上传附件");
        await tx.insert(messages).values({...check,kind:"supplement",jobId,version,reviewerId,note:note?.trim() || "",attachments:screenshots,createdAt:now});
        await tx.update(jobs).set({version:version+1,checks:resetFlatApproval(job.checks),revisionNote:joinNotes(job.revisionNote,note || "请查看补充标注图"),
          revisionAttachments:[...(job.revisionAttachments ?? []),...screenshots]}).where(eq(jobs.id,jobId));
        return {status:job.status,version:version+1,deliveryVersion:null};
      }
      // Keep the failure and its disposition in the same transaction that clears the live error.
      if (job.status === "failed" && action !== "approve") {
        await tx.insert(artworkFailures).values({jobId, version, round:job.round,
          reason:job.error || "制作失败", issue:job.issue, failedAt:job.updatedAt, action, handledAt:now});
      }
      await preserveLiveDraft(tx, job);

      if (action === "revise" || action === "retry") {
        if (job.status !== "failed" && !(action === "revise" && job.status === "review")) throw conflict();
        const revise = action === "revise";
        if (revise) {
          if (!reviewerId) throw new DispatchAutomationError(403, "缺少审核人身份");
          if (!note?.trim() && !screenshots.length) throw new DispatchAutomationError(400, "请填写修改要求或添加截图");
          await tx.insert(messages).values({ ...check, jobId, version, reviewerId, note: note?.trim() || "", attachments: screenshots, createdAt: now });
        }
        await tx.update(jobs).set({ status: "queued", version: version + 1, lease: null, leaseExpiresAt: null, error: null, issue:null,
          checks:revise || note?.trim() || screenshots.length ? resetFlatApproval(job.checks) : job.checks,
          round: revise && job.status === "review" && job.round !== null ? job.round + 1 : job.round,
          revisionNote: joinNotes(job.revisionNote, note || (screenshots.length ? "请按本轮截图标注修改。" : "")),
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
        const assets = verifyAssets(jobId, { effectKey: replacement.effectKey ?? base?.effectKey ?? undefined,
          psdKey: replacement.psdKey ?? base?.psdKey ?? undefined, comparisonKey: job.checks?.flatStage === "approved" ? job.comparisonKey : replacement.comparisonKey,
          checks: job.checks?.flatStage === "approved" ? job.checks : workerChecks(replacement.checks) });
        await tx.update(jobs).set({ ...assets, status: "review", version: version + 1, error: null, lease: null,
          leaseExpiresAt: null, updatedAt: now }).where(eq(jobs.id, jobId));
        await archiveDraft(tx, job, version + 1, "replacement", assets);
        return { status: "review" as const, version: version + 1, deliveryVersion: null };
      }
      if (action !== "approve" || job.status !== "review" || !job.effectKey || !job.psdKey || !order.designerUserId) throw conflict();
      if (!reviewerId) throw new DispatchAutomationError(403, "缺少审核人身份");
      const [chosen] = await tx.select().from(drafts).where(and(eq(drafts.jobId, jobId),eq(drafts.version,selectedVersion)));
      if (!chosen || !chosen.psdKey || chosen.checks?.flatStage === "preview" || chosen.version > version) throw conflict();
      const {effectKey,psdKey,comparisonKey,checks} = chosen;
      const history = await tx.select().from(deliveries).where(eq(deliveries.orderId, order.id)).orderBy(asc(deliveries.version));
      const [counts] = await tx.select({ count: buyerMessages }).from(orders).where(eq(orders.id, order.id));
      const deliveryVersion = !history.length && order.status !== "in_progress" ? 1 : history.length;
      const effectUrl = `/api/dispatch/orders/${encodeURIComponent(order.id)}/approved-effect?version=${deliveryVersion}`;
      const added = nextDeliveryVersions(order, history, { id: order.designerUserId, username: order.designerName ?? "" },
        { comparisonImageUrl: effectUrl, sourceFileKey: psdKey, clientId: `${job.id}-${version}` }, Number(counts.count));
      if (!added.length || added.at(-1)?.version !== deliveryVersion) throw conflict();
      await tx.insert(deliveries).values(added.map(entry => ({ ...entry, orderId:order.id,
        deliveredAt: entry.version === deliveryVersion ? now : entry.deliveredAt?.replace("T"," ").replace("Z","") ?? null })));
      const [brief] = await tx.select({ticketNo:afterSaleWork.ticketNo}).from(afterSaleWork)
        .where(and(eq(afterSaleWork.orderId,order.id),eq(afterSaleWork.deliveryVersion,deliveryVersion - 1))).orderBy(desc(afterSaleWork.jobVersion)).limit(1);
      if (brief?.ticketNo) {
        await tx.update(chat).set({ticketState:"resolved",ticketDelivery:deliveryVersion})
          .where(and(eq(chat.orderId,order.id),eq(chat.ticketNo,brief.ticketNo),eq(chat.ticketState,"working")));
      }
      if (deliveryVersion > 0) {
        await tx.update(marketItems).set({ status: "rejected", rejectionReason: "买家已收到新版交付，请提交最新稿件", updatedAt: now })
          .where(and(eq(marketItems.dispatchOrderId, order.id), eq(marketItems.status, "pending")));
      }
      await tx.insert(approvals).values({ orderId: order.id, version, selectedVersion, deliveryVersion, effectKey, reviewerId, approvedAt: now });
      await tx.update(orders).set({ status: order.status === "completed" ? "completed" : "delivered", sourceFileKey: psdKey, comparisonImageUrl: effectUrl,
        deliveredAt: now, updatedAt: now }).where(eq(orders.id, order.id));
      if (order.status === "completed") {
        await queueReceivedDelivery(tx, { ...order, sourceFileKey: psdKey, comparisonImageUrl: effectUrl }, deliveryVersion, order.designerUserId);
      }
      await tx.update(jobs).set({ status: "approved", effectKey,psdKey,comparisonKey,checks, lease: null, leaseExpiresAt: null, updatedAt: now }).where(eq(jobs.id, jobId));
      return { status: "approved" as const, version, deliveryVersion };
    }, { isolationLevel: "read committed" });
  }
}

export const dispatchAutomation = new DispatchAutomation();
