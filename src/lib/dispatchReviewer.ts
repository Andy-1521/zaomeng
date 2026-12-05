import type { AccountProfile } from "./accountIdentity";
import type { DispatchActor } from "./dispatchActor";
import { deliveryIsoTime } from "./dispatchDeliveryHistory";

export type ReviewerOrder = { reviewerId: string | null; reviewerClaimedAt: string | null };
type Actor = Pick<DispatchActor,"id"|"isAdmin"|"isReviewer">;

export function mayReviewOrder(order: Pick<ReviewerOrder,"reviewerId">, actor: Actor) {
  return actor.isAdmin || (!!actor.isReviewer && order.reviewerId === actor.id);
}

export function reviewOwnership(order: ReviewerOrder, actor: Actor, profile?: AccountProfile) {
  return {
    reviewer: order.reviewerId ? { id: order.reviewerId, ...(profile ?? {name:order.reviewerId}) } : null,
    claimedAt: deliveryIsoTime(order.reviewerClaimedAt),
    canWrite: mayReviewOrder(order,actor), canClaim: !!actor.isReviewer && !order.reviewerId,
    canReassign: actor.isAdmin,
  };
}
export type ReviewOwnership = ReturnType<typeof reviewOwnership>;
