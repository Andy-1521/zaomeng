import { and, desc, eq, sql } from "drizzle-orm";
import { deliveryIsoTime } from "@/lib/dispatchDeliveryHistory";
import { accountProfiles } from "@/lib/dispatchAccountBadges";
import { requireNoIntervention } from '@/lib/dispatchAutomationError';
import type { DispatchActor } from "@/lib/dispatchActor";
import { isDispatchTransitionAllowed } from "@/lib/dispatchTransitions";
import { getDb } from "./client";
import { dispatchOrders } from "./shared/schema";
import { artistReleases, automationJobs } from "./shared/dispatchAutomationSchema";
import { DispatchAutomationError, preserveLiveDraft, requireUnlockedArtwork } from "./dispatchAutomation";

export async function releaseArtistOrder(orderId: string, actor: DispatchActor, reason: string, requestId: string) {
  if (!actor.isDesigner && !actor.isAdmin) throw new DispatchAutomationError(403, "仅接单画师可放弃此单");
  return (await getDb()).transaction(async tx => {
    const [order] = await tx.select().from(dispatchOrders).where(eq(dispatchOrders.id, orderId)).for("update");
    if (!order) throw new DispatchAutomationError(404, "订单不存在");
    const [previous] = await tx.select({ id: artistReleases.id }).from(artistReleases)
      .where(and(eq(artistReleases.id, requestId), eq(artistReleases.orderId, orderId), eq(artistReleases.artistId, actor.id)));
    if (previous) return;
    if (order.status !== "in_progress") throw new DispatchAutomationError(409, "仅制作中且未交付的订单可放弃");
    if (!isDispatchTransitionAllowed(order, { status: "in_progress", designer: actor }))
      throw new DispatchAutomationError(403, "仅接单画师可放弃此单");
    requireNoIntervention(order);
    const [job] = await tx.select().from(automationJobs).where(eq(automationJobs.orderId, orderId)).for("update");
    if (job) {
      requireUnlockedArtwork(job.checks);
      await preserveLiveDraft(tx, job);
      await tx.update(automationJobs).set({ status: "closed", version: job.version + 1, productionArtistId: null, questionId:null, replyUntil:null,
        lease: null, leaseExpiresAt: null, workerStage: null, workerProgressAt: null, updatedAt: sql`UTC_TIMESTAMP(3)` })
        .where(eq(automationJobs.id, job.id));
    }
    await tx.insert(artistReleases).values({ id: requestId, orderId, artistId: actor.id, artistName: actor.username, reason, createdAt: sql`UTC_TIMESTAMP(3)` });
    await tx.update(dispatchOrders).set({ status: "pending_assignment", designerUserId: null, designerName: null, updatedAt: sql`UTC_TIMESTAMP()` })
      .where(eq(dispatchOrders.id, orderId));
  }, { isolationLevel: "read committed" });
}

export async function artistReleaseHistory(orderId: string) {
  const rows = await (await getDb()).select().from(artistReleases)
    .where(eq(artistReleases.orderId, orderId))
    .orderBy(desc(artistReleases.createdAt), desc(artistReleases.id));
  const accounts = await accountProfiles([...new Set(rows.map(row => row.artistId))]);
  return rows.map(row => ({
    id: row.id, reason: row.reason, at: deliveryIsoTime(row.createdAt),
    artist: accounts.get(row.artistId) ?? { name: row.artistName },
  }));
}
