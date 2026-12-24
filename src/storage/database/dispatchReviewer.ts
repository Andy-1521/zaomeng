import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from 'node:crypto';
import { DispatchAutomationError } from "@/lib/dispatchAutomationError";
import { mayReviewOrder, type ReviewerOrder } from "@/lib/dispatchReviewer";
import type { RowDataPacket } from "mysql2/promise";
import { accountProfiles } from "@/lib/dispatchAccountBadges";
import { getDb, getMysqlPool } from "./client";
import { dispatchOrders as orders, users } from "./shared/schema";

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0];
const now = sql`UTC_TIMESTAMP(3)`;
type Change = {action:"claim"|"release"} | {action:"assign"; expectedReviewerId:string|null; reviewerId:string|null};

async function currentStaff(tx:Transaction, actorId?:string) {
  const [actor] = actorId ? await tx.select({id:users.id,isAdmin:users.isAdmin,isReviewer:users.isReviewer}).from(users)
    .where(and(eq(users.id,actorId),eq(users.isActive,true))).for("share") : [];
  if (!actor || !(actor.isAdmin || actor.isReviewer)) throw new DispatchAutomationError(403,"需要审核员或管理员权限");
  return actor;
}

// Call with the parent order locked so reassignment and every write are serialized.
export async function requireReviewOwner(tx:Transaction, order:Pick<ReviewerOrder,"reviewerId">, actorId?:string) {
  const actor = await currentStaff(tx,actorId);
  if (!mayReviewOrder(order,actor)) throw new DispatchAutomationError(403,order.reviewerId ? "订单已由其他审核员接手，当前仅可查看" : "请先接手审核");
}

async function writeReviewer(tx:Transaction, orderId:string, previous:string|null, next:string|null, actorId:string, action:Change['action']) {
  if (previous === next) return;
  // A submitted ticket has already consumed autoRepair. Rotate its revision too,
  // so a delayed callback stays revoked even if the original reviewer returns.
  await tx.update(orders).set({reviewerId:next,reviewerClaimedAt:next ? now : null,
    afterSalePreference:sql`IF(JSON_CONTAINS_PATH(${orders.afterSalePreference},'one','$.artistId'),
      JSON_SET(JSON_REMOVE(${orders.afterSalePreference},'$.autoRepair'),'$.revision',${randomUUID()}),${orders.afterSalePreference})`
  }).where(eq(orders.id,orderId));
  await tx.execute(sql`INSERT INTO dispatch_reviewer_history(order_id,previous_reviewer_id,reviewer_id,actor_id,action,created_at)
    VALUES (${orderId},${previous},${next},${actorId},${action},UTC_TIMESTAMP(3))`);
}

// The caller holds the order lock. A failed assignment must roll back the claim too.
export async function claimLockedReview(tx:Transaction, orderId:string, previous:string|null, actorId:string) {
  const actor = await currentStaff(tx,actorId);
  if (!actor.isReviewer || (previous && previous !== actor.id)) throw new DispatchAutomationError(403,"当前无法接手此订单的审核");
  await writeReviewer(tx,orderId,previous,actor.id,actor.id,'claim');
}

export async function changeDispatchReviewer(orderId:string, actorId:string, change:Change) {
  const db = await getDb();
  await db.transaction(async tx => {
    const [order] = await tx.select({reviewerId:orders.reviewerId}).from(orders).where(eq(orders.id,orderId)).for("update");
    if (!order) throw new DispatchAutomationError(404,"订单不存在");
    if (change.action === 'claim') return claimLockedReview(tx,orderId,order.reviewerId,actorId);
    const actor = await currentStaff(tx,actorId);
    let next: string|null = null;
    if (change.action === "assign") {
      if (!actor.isAdmin) throw new DispatchAutomationError(403,"仅管理员可以改派审核员");
      if (change.expectedReviewerId !== order.reviewerId) throw new DispatchAutomationError(409,"审核员已变化，请刷新后重试");
      next = change.reviewerId;
      if (next) {
        const [valid] = await tx.select({id:users.id}).from(users).where(and(eq(users.id,next),eq(users.isReviewer,true),eq(users.isActive,true))).for("share");
        if (!valid) throw new DispatchAutomationError(400,"请选择有效的审核员");
      }
    } else {
      throw new DispatchAutomationError(403,"审核员接手后由管理员改派或清空");
    }
    await writeReviewer(tx,orderId,order.reviewerId,next,actor.id,change.action);
  },{isolationLevel:"read committed"});
}


export async function reviewerHistory(orderId:string) {
  const [entries] = await (await getMysqlPool()).execute<(RowDataPacket & {
    id:number; action:"assign"|"claim"|"release"; previous:string|null; next:string|null; actor:string; at:Date;
  })[]>(
    "SELECT id,action,previous_reviewer_id AS previous,reviewer_id AS next,actor_id AS actor,created_at AS at FROM dispatch_reviewer_history WHERE order_id=? ORDER BY id DESC",
    [orderId],
  );
  const ids = new Set(entries.flatMap(entry=>[entry.previous,entry.next,entry.actor].filter((id):id is string=>!!id)));
  const accounts = await accountProfiles([...ids]);
  const person = (id:string) => accounts.get(id) ?? {name:id};
  return entries.map(entry=>({
    id:entry.id,action:entry.action,at:entry.at.toISOString(),actor:person(entry.actor),
    previous:entry.previous ? person(entry.previous) : null, next:entry.next ? person(entry.next) : null,
  }));
}
