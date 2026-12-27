import { deliveryIsoTime, type DeliveryCredit, type DeliveryVersion } from "./dispatchDeliveryHistory";
import type { RevisionMessage } from "./dispatchRevisionConversation";

type PublishedVersion = DeliveryCredit & Pick<DeliveryVersion, "version" | "comparisonImageUrl" | "deliveredAt" | "designerName" | "buyerMessages">;
export type AfterSaleEvent =
  | { kind: "message"; id: string; version: number | null }
  | (DeliveryCredit & { kind: "delivery"; version: number; image: string | null; at: string | null; designer: string | null })
  | { kind: "receipt"; at: string | null; buyer: string | null };

export function afterSaleTimeline(order: {
  status: string; comparisonImageUrl: string | null; deliveredAt: string | null; designerName: string | null; confirmedAt: string | null;
}, versions: PublishedVersion[], messages: RevisionMessage[], buyerName: string | null): AfterSaleEvent[] {
  const published = order.status === "delivered" || order.status === "completed";
  const deliveries = !published ? [] : versions.length ? versions : [{
    version: 0, comparisonImageUrl: order.comparisonImageUrl, deliveredAt: order.deliveredAt, designerName: order.designerName, buyerMessages: 0,
  }];
  const timeline: AfterSaleEvent[] = [];
  let index = 0;
  let activeVersion: number | null = null;
  let buyerCount = 0;
  let receipt = order.status === "completed";
  function appendReceipt() {
    timeline.push({kind:"receipt", at:deliveryIsoTime(order.confirmedAt), buyer:buyerName});
    receipt = false;
  }
  function appendDelivery(version: PublishedVersion) {
    activeVersion = version.version;
    timeline.push({ kind: "delivery", version: version.version, image: version.comparisonImageUrl || null,
      ...(version.submittedBy && {submittedBy:version.submittedBy}), ...(version.handEdited && {handEdited:true}),
      at: deliveryIsoTime(version.deliveredAt), designer: version.designerName || null });
  }
  for (const message of messages) {
    if (message.beforeDelivery) {
      timeline.push({kind:"message", id:message.id, version:null});
      continue;
    }
    // buyerMessages was captured under the order lock at delivery. Use it even when timestamps tie.
    while (index < deliveries.length) {
      const next = deliveries[index];
      if (next.buyerMessages > buyerCount) break;
      const time = deliveryIsoTime(next.deliveredAt);
      if (activeVersion !== null && message.role !== "buyer" && time && time > message.createdAt) break;
      appendDelivery(next);
      index++;
    }
    if (receipt && message.afterReceipt) appendReceipt();
    timeline.push({ kind: "message", id: message.id, version: activeVersion });
    if (message.role === "buyer") buyerCount++;
  }
  while (index < deliveries.length) appendDelivery(deliveries[index++]);
  if (receipt) appendReceipt();
  return timeline;
}
