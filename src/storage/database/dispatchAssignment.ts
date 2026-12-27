import type { AccountProfile } from "@/lib/accountIdentity";
import { accountProfiles } from "@/lib/dispatchAccountBadges";
import { requireReviewOwner } from "./dispatchReviewer";
import { requireNoIntervention } from '@/lib/dispatchAutomationError';
import { dispatchHeld } from './dispatchHolds';
import { deliveryIsoTime, previousDelivery } from "@/lib/dispatchDeliveryHistory";
import { inAfterSale } from "./dispatchOrderManager";
import { randomUUID } from "node:crypto";
import { automationArtistIds } from "@/lib/dispatchAutomationArtists";
import { buyerTicketMessages } from '@/lib/dispatchTicketMessages';
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { getDb } from "./client";
import { dispatchDeliveryVersions, dispatchOrders, dispatchRevisionMessages as chat, users } from "./shared/schema";
import { automationJobs, automationReviewMessages, artworkFailures } from "./shared/dispatchAutomationSchema";
import { DispatchAutomationError, preserveLiveDraft, requireUnlockedArtwork, restartApprovedPlate } from "./dispatchAutomation";
import { requireRevisionBase } from './dispatchAfterSaleWork';

type Assignment = {
  orderId:string; designerId:string; expectedDesignerId:string|null; expectedStatus:string; expectedVersion:number|null; claimReview?:boolean;
  afterSaleRevision?:string|null; buyerMessageId?:string; autoRepair?:boolean;
};

function awaitingBuyer(until:string|null) {
  return !!until && Date.parse(deliveryIsoTime(until)!) > Date.now();
}

// A follow-up changes the ticket without changing the production version. Use
// the same ticket scoping for the list snapshot and the order-locked write.
async function assignmentMessages(db:Pick<Awaited<ReturnType<typeof getDb>>,'select'>, ids:string[]) {
  const latest = new Map<string,string>();
  if (!ids.length) return latest;
  const messages = await db.select({orderId:chat.orderId,id:chat.id,role:chat.role,ticketNo:chat.ticketNo,
    quotedTicket:chat.quotedTicket,ticketState:chat.ticketState}).from(chat)
    .where(and(inArray(chat.orderId,ids),eq(chat.beforeDelivery,false),eq(chat.role,'buyer')))
    .orderBy(asc(chat.createdAt),asc(chat.id));
  for (const [id,rows] of Map.groupBy(messages,row=>row.orderId)) {
    const current = rows.findLast(row=>row.ticketState==='working')?.ticketNo;
    const message = current && buyerTicketMessages(rows,current).at(-1);
    if (message) latest.set(id,message.id);
  }
  return latest;
}

export async function assignmentStates(ids: string[]) {
  const result = new Map<string, {
    reviewJobId: string | null; canAssign: boolean; assignmentVersion: number | null; productionArtistId: string | null;
    assignmentArtist: AccountProfile | null; assignmentBuyerMessageId?:string; assignmentPendingReview?:boolean;
    afterSaleOnly: boolean;
    canPlanRepair?:boolean;
    afterSaleAssignment?: { artist:AccountProfile|null; artistId:string; revision:string; autoRepair?:boolean };
  }>();
  if (!ids.length) return result;
  const db = await getDb();
  const automatic=automationArtistIds();
  const rows = await db.select({ id: dispatchOrders.id, status: dispatchOrders.status,
    designerId:dispatchOrders.designerUserId,confirmedAt:dispatchOrders.confirmedAt,
    hold:dispatchHeld.mapWith(Number), replyUntil:automationJobs.replyUntil,
    layerLock:sql`JSON_EXTRACT(${automationJobs.checks}, '$.layerRevision') IS NOT NULL`.mapWith(Boolean),
    jobId: automationJobs.id, jobStatus: automationJobs.status, version: automationJobs.version, artist: automationJobs.productionArtistId, tickets: inAfterSale, preference: dispatchOrders.afterSalePreference,
    name: users.username, avatar: users.avatar, isDesigner: users.isDesigner, isReviewer: users.isReviewer, isAdmin: users.isAdmin, vip: sql<number>`users.vip_cents > 0` })
    .from(dispatchOrders).leftJoin(automationJobs, eq(automationJobs.orderId, dispatchOrders.id))
    .leftJoin(users, eq(users.id, automationJobs.productionArtistId)).where(inArray(dispatchOrders.id, ids));
  const [profiles,messages] = await Promise.all([
    accountProfiles([...new Set(rows.flatMap(row => row.preference ? [row.preference.artistId] : []))]),
    assignmentMessages(db,rows.filter(row=>Number(row.tickets) && row.jobStatus && !['approved','closed'].includes(row.jobStatus)).map(row=>row.id)),
  ]);
  for (const row of rows) {
    const open = Boolean(Number(row.tickets));
    const afterSaleOnly = canPlanAfterSale(row.status,row.jobStatus,open);
    const waitingReview = row.jobStatus === 'review' && awaitingBuyer(row.replyUntil);
    result.set(row.id, { reviewJobId: row.jobId, canAssign: !row.hold && !waitingReview && !row.layerLock && (afterSaleOnly || canAssign(row.status,row.jobStatus,open)), afterSaleOnly,
    assignmentVersion: row.version, productionArtistId: row.artist, assignmentBuyerMessageId:messages.get(row.id),
    ...(row.jobStatus === 'review' && {assignmentPendingReview:true}),
    assignmentArtist: row.name ? {name: row.name, avatar: row.avatar, isDesigner: !!row.isDesigner, isReviewer: !!row.isReviewer, isAdmin: !!row.isAdmin, isVip: Boolean(Number(row.vip))} : null,
    ...(afterSaleOnly && !open && row.status==='completed' && row.confirmedAt && process.env.DISPATCH_OPT_IN_REPAIRS==='1' &&
      automatic.includes(row.preference?.artistId ?? row.artist ?? row.designerId ?? '') && {canPlanRepair:true}),
    ...(afterSaleOnly && row.preference && {afterSaleAssignment:{artistId:row.preference.artistId,revision:row.preference.revision,
      ...(row.preference.autoRepair && {autoRepair:true}),artist:profiles.get(row.preference.artistId) ?? null}}) });
  }
  return result;
}

function canPlanAfterSale(status:string, job:string|null, open:boolean) {
  return (status === 'completed' || (status === 'delivered' && open)) && (!job || ['approved','closed'].includes(job));
}

function canAssign(status: string, job: string | null, open: boolean) {
  return ["pending_assignment", "in_progress"].includes(status) ||
    (["delivered", "completed"].includes(status) && (open || (!!job && !["approved", "closed"].includes(job))));
}

export async function assignDispatchArtist(actorId:string, input:Assignment) {
  const db = await getDb();
  const now = sql`UTC_TIMESTAMP(3)`;
  return db.transaction(async tx => {
    const [order] = await tx.select().from(dispatchOrders).where(eq(dispatchOrders.id,input.orderId)).for("update");
    if (!order) throw new DispatchAutomationError(404,"订单不存在");
    if (input.claimReview) throw new DispatchAutomationError(403,"审核员分配已暂停");
    await requireReviewOwner(tx,order,actorId);
    requireNoIntervention(order);
    const [job] = await tx.select().from(automationJobs).where(eq(automationJobs.orderId,order.id)).for("update");
    requireUnlockedArtwork(job?.checks ?? null);
    if (order.designerUserId !== input.expectedDesignerId || order.status !== input.expectedStatus || (job?.version ?? null) !== input.expectedVersion)
      throw new DispatchAutomationError(409,"接单信息已变化，请刷新后重新选择");
    const afterDelivery = ["delivered", "completed"].includes(order.status);
    const [ticket] = afterDelivery ? await tx.select({ open: inAfterSale }).from(dispatchOrders).where(eq(dispatchOrders.id, order.id)) : [];
    const open = Boolean(Number(ticket?.open));
    const waitingForBrief = afterDelivery && (!job || ["approved", "closed"].includes(job.status));
    const plan = input.afterSaleRevision !== undefined;
    if (input.autoRepair && (!plan || process.env.DISPATCH_OPT_IN_REPAIRS!=='1' || order.status!=='completed' || open ||
        !order.confirmedAt || actorId===order.userId || input.designerId===actorId || !automationArtistIds().includes(input.designerId)))
      throw new DispatchAutomationError(409,'仅已收货且没有待处理工单的订单可预约自动派修，请重新选择');
    if (plan && (order.afterSalePreference?.revision ?? null) !== input.afterSaleRevision)
      throw new DispatchAutomationError(409,"售后画师已变化，请刷新后重新选择");
    // A staff upload can start a revision without using the planned artist. Once active,
    // the job version guards reassignment; the hidden preference must not block it.
    const canMove = plan ? canPlanAfterSale(order.status,job?.status ?? null,open)
      : !(waitingForBrief && order.afterSalePreference) && canAssign(order.status,job?.status ?? null,open);
    if (!canMove)
      throw new DispatchAutomationError(409,"当前订单没有可改派的制作任务");
    const latest = afterDelivery && !waitingForBrief ? (await assignmentMessages(tx,[order.id])).get(order.id) : undefined;
    if (input.buyerMessageId !== latest)
      throw new DispatchAutomationError(409,'买家留言或工单已更新，请核对后再改派','BUYER_MESSAGE_CHANGED');
    // Revocation only needs the matching saved choice, not an artist still eligible for new work.
    if (plan && input.autoRepair === false && order.afterSalePreference?.autoRepair) {
      const {artistId} = order.afterSalePreference;
      if (input.designerId !== artistId) throw new DispatchAutomationError(409,'售后画师已变化，请刷新后重新选择');
      await tx.update(dispatchOrders).set({afterSalePreference:{artistId,revision:randomUUID()}}).where(eq(dispatchOrders.id,order.id));
      return;
    }
    const [artist] = await tx.select({id:users.id, name:users.username, isDesigner:users.isDesigner}).from(users)
      .where(and(eq(users.id,input.designerId), eq(users.isActive,true),
        or(eq(users.isDesigner,true), and(eq(users.id,actorId), eq(users.isAdmin,true))))).for("share");
    if (!artist || artist.id === order.userId || (input.autoRepair && (!artist.isDesigner || artist.id!==input.designerId)))
      throw new DispatchAutomationError(400,"请选择有效的画师，买家不能接自己的订单");
    if (plan) {
      const preference:NonNullable<typeof order.afterSalePreference>={artistId:artist.id,revision:randomUUID()};
      if (input.autoRepair) {
        const [last]=await tx.select({version:dispatchDeliveryVersions.version}).from(dispatchDeliveryVersions)
          .where(eq(dispatchDeliveryVersions.orderId,order.id)).orderBy(desc(dispatchDeliveryVersions.version)).limit(1);
        const deliveryVersion=last?.version ?? 0;
        await requireRevisionBase(tx,{order,job,deliveryVersion});
        preference.autoRepair={actorId,reviewerId:order.reviewerId,
          jobVersion:job?.version ?? null,deliveryVersion};
      }
      await tx.update(dispatchOrders).set({afterSalePreference:preference}).where(eq(dispatchOrders.id,order.id));
      return;
    }
    if (artist.id === (job?.productionArtistId ?? order.designerUserId)) return;
    const jobId = job?.id ?? randomUUID();
    const version = job?.version ?? 0;
    const mode = artist.id !== actorId && automationArtistIds().includes(artist.id) ? "automation" : "manual";
    // Asking during review leaves the draft version unchanged. A picker opened
    // earlier must not discard that draft, or hand a paused job to a manual artist.
    if (job && awaitingBuyer(job.replyUntil) && (job.status === 'review' || mode === 'manual'))
      throw new DispatchAutomationError(409,'正在等待买家回复，请稍后再改派');
    let lastDelivery = 0;
    if (afterDelivery) {
      const [last] = await tx.select({ version: dispatchDeliveryVersions.version }).from(dispatchDeliveryVersions)
        .where(eq(dispatchDeliveryVersions.orderId, order.id)).orderBy(desc(dispatchDeliveryVersions.version)).limit(1);
      lastDelivery = last?.version ?? 0;
      if (!last) await tx.insert(dispatchDeliveryVersions).values({ ...previousDelivery(order), orderId: order.id });
    }
    if (waitingForBrief && job) {
      await preserveLiveDraft(tx, job);
      await tx.update(automationJobs).set({ mode, productionArtistId: null, version: version + 1 })
        .where(eq(automationJobs.id, jobId));
    } else if (job) {
      if (afterDelivery && mode==='automation') await requireRevisionBase(tx,{order,job,deliveryVersion:lastDelivery});
      await preserveLiveDraft(tx,job);
      if (job.status === "failed") await tx.insert(artworkFailures).values({
        jobId,version,round:job.round,reason:job.error || "制作中断",issue:job.issue,failedAt:job.updatedAt,action:"reassign",handledAt:now,
      });
      const plate = mode==='automation' ? await restartApprovedPlate(tx,job) : undefined;
      // Once production starts on timeout, questionId still links late replies.
      const keepQuestion = order.status === 'in_progress' && job.mode === 'automation' && mode === 'automation' &&
        job.questionId && !['approved','closed'].includes(job.status);
      await tx.update(automationJobs).set({...plate,mode,productionArtistId:null,status:"queued",version:version+1,lease:null,leaseExpiresAt:null,
        ...(!keepQuestion && {questionId:null,replyUntil:null}),
        leaseRound:0,workerStage:null,workerProgressAt:null,error:null,issue:null,updatedAt:now}).where(eq(automationJobs.id,jobId));
    } else {
      await tx.insert(automationJobs).values({id:jobId,orderId:order.id,status:waitingForBrief ? "closed" : "queued",mode,version:1,round:lastDelivery,attempt:0,leaseRound:0,revisionNote:"",updatedAt:now});
    }
    const [previousArtist] = job?.productionArtistId ? await tx.select({name: users.username}).from(users)
      .where(eq(users.id, job.productionArtistId)) : [];
    const previousName = previousArtist?.name ?? order.designerName;
    const note = previousName ? `从「${previousName}」改派给「${artist.name}」` : `指派给「${artist.name}」`;
    await tx.insert(automationReviewMessages).values({jobId,version,kind:"reassign",reviewerId:actorId,note,attachments:[],createdAt:now});
    await tx.update(dispatchOrders).set({designerName:artist.name,designerUserId:artist.id,status:afterDelivery ? order.status : "in_progress",
      ...(afterDelivery && order.afterSalePreference && {afterSalePreference:null}),updatedAt:now})
      .where(eq(dispatchOrders.id,order.id));
  }, {isolationLevel:"read committed"});
}
