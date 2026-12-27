import { and, eq } from "drizzle-orm";
import { DispatchAutomationError } from "@/lib/dispatchAutomationError";
import { mayReviewOrder, type ReviewerOrder } from "@/lib/dispatchReviewer";
import type { RowDataPacket } from "mysql2/promise";
import { accountProfiles } from "@/lib/dispatchAccountBadges";
import { getDb, getMysqlPool } from "./client";
import { users } from "./shared/schema";

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0];
type Change = {action:"claim"|"release"} | {action:"assign"; expectedReviewerId:string|null; reviewerId:string|null};

// Check the live role under lock; historical assignments never grant or block access.
export async function requireReviewOwner(tx:Transaction, order:Pick<ReviewerOrder,"reviewerId">, actorId?:string) {
  const [actor] = actorId ? await tx.select({id:users.id,isAdmin:users.isAdmin}).from(users)
    .where(and(eq(users.id,actorId),eq(users.isActive,true))).for("share") : [];
  if (!actor || !mayReviewOrder(order,actor)) throw new DispatchAutomationError(403,"需要管理员权限");
}

export const changeDispatchReviewer: (orderId:string, actorId:string, change:Change) => Promise<never> = async () => {
  throw new DispatchAutomationError(403,"审核员分配已暂停");
};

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
