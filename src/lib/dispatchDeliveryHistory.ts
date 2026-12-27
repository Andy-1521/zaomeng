import { createHash } from "node:crypto";
import type { AccountProfile } from './accountIdentity';
import { isDispatchTransitionAllowed } from "./dispatchTransitions";
import { isImageOnly, requiresInitialPsdPair, type MaterialTemplate } from "./dispatchTemplates";

export type DeliveryOrder = {
  materialTemplate?: MaterialTemplate | null;
  hollow?: boolean;
  status: string; designerUserId: string | null; designerName: string | null;
  comparisonImageUrl: string | null; sourceFileKey: string | null; deliveredAt: string | null;
};
type Designer = { id: string; username: string };
export type DeliverySubmission = { comparisonImageUrl: string | null; sourceFileKey: string | null; clientId?: string; requirementsRevision?: string };
export type DeliveryCredit = { submittedBy?: AccountProfile; handEdited?: boolean };
export type DeliveryVersion = DeliveryCredit & {
  ticketNo?: number | null;
  revisionHollow?: boolean | null;
  version: number; comparisonImageUrl: string | null; sourceFileKey: string | null; deliveredAt: string | null;
  designerId: string | null; designerName: string | null; buyerMessages: number; clientId: string | null; fingerprint: string | null;
};
export class DeliveryConflict extends Error {}

export function previousDelivery(order: DeliveryOrder): DeliveryVersion {
  return { version: 0, comparisonImageUrl: order.comparisonImageUrl, sourceFileKey: order.sourceFileKey, deliveredAt: order.deliveredAt,
    designerId: order.designerUserId, designerName: order.designerName, buyerMessages: 0, clientId: null, fingerprint: null };
}

export function nextDeliveryVersions(order: DeliveryOrder, history: DeliveryVersion[], designer: Designer, submission: DeliverySubmission, buyerMessages: number): DeliveryVersion[] {
  if (!isDispatchTransitionAllowed(order, { status: order.status, designer })) throw new DeliveryConflict("只有接单画师可以交付");
  const imageOnly = isImageOnly(order.materialTemplate);
  if (imageOnly && (!submission.comparisonImageUrl || submission.sourceFileKey)) throw new DeliveryConflict("本单只交付成稿，请仅上传效果图");
  if (order.status === 'in_progress' && requiresInitialPsdPair(order.materialTemplate) && (!submission.comparisonImageUrl || !submission.sourceFileKey)) {
    throw new DeliveryConflict("本单首次交付请同时上传效果图和分层 PSD");
  }
  const fingerprint = createHash("sha256").update(JSON.stringify([submission.comparisonImageUrl, submission.sourceFileKey])).digest("hex");
  const clientId = submission.clientId ?? fingerprint;
  const existing = history.find(v => v.clientId === clientId && v.designerId === designer.id);
  if (existing) {
    if (existing.fingerprint !== fingerprint) throw new DeliveryConflict("本次提交内容已更改，请重新打开交付窗口");
    return [];
  }
  const delivered = order.status === "delivered" || order.status === "completed";
  if (order.status !== "in_progress" && !(delivered && buyerMessages > 0)) {
    throw new DeliveryConflict("订单状态已更新，请刷新后重试");
  }
  const baseline = !history.length && delivered ? [previousDelivery(order)] : [];
  const version = {
    version: history.length + baseline.length,
    comparisonImageUrl: submission.comparisonImageUrl ?? order.comparisonImageUrl,
    sourceFileKey: imageOnly ? null : submission.sourceFileKey ?? order.sourceFileKey,
    deliveredAt: new Date().toISOString(), designerId: designer.id, designerName: designer.username, buyerMessages, clientId, fingerprint,
  };
  return [...baseline, version];
}

export function deliveryIsoTime(value: string | null) {
  if (!value) return null;
  return /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
    ? new Date(value.replace(" ", "T") + "Z").toISOString() : new Date(value).toISOString();
}

export function deliverySummary(order: DeliveryOrder, history: DeliveryVersion[], buyerMessages: number) {
  const delivered = order.status === "delivered" || order.status === "completed";
  const versions = history.length ? history : delivered ? [previousDelivery(order)] : [];
  const latest = versions.at(-1);
  return {
    revisionCount: latest?.version ?? 0,
    revisionAwaitingReview: !!latest && latest.version > 0 && order.status === "delivered" && latest.buyerMessages === buyerMessages,
    deliveryVersions: versions.map(({ version, ticketNo, comparisonImageUrl, deliveredAt, sourceFileKey, revisionHollow, submittedBy, handEdited }) => ({
      ...(submittedBy && {submittedBy}), ...(handEdited && {handEdited}),
      version, ...(ticketNo && {ticketNo}), hollow: revisionHollow ?? order.hollow, hasSourceFile: Boolean(sourceFileKey),
      comparisonImageUrl: comparisonImageUrl ?? null, deliveredAt: deliveryIsoTime(deliveredAt),
    })),
  };
}
