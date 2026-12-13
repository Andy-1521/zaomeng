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
    reviewer: actor.isAdmin && order.reviewerId ? { id: order.reviewerId, ...(profile ?? {name:order.reviewerId}) } : null,
    claimedAt: deliveryIsoTime(order.reviewerClaimedAt),
    canWrite: mayReviewOrder(order,actor), canClaim: !!actor.isReviewer && !order.reviewerId,
    canReassign: actor.isAdmin,
  };
}
export type ReviewOwnership = ReturnType<typeof reviewOwnership>;

// Reviewer assignment is exposed only through the viewer-specific ownership projection.
export function dispatchOrderFields<T extends {
  sourceFileKey?: unknown; artistReleases?: unknown; reviewerId?: unknown; reviewerClaimedAt?: unknown; cancellationHistory?: unknown;
}>(order: T) {
  const { sourceFileKey, artistReleases, reviewerId, reviewerClaimedAt, cancellationHistory, ...fields } = order;
  return { ...fields, hasSourceFile: Boolean(sourceFileKey) };
}
