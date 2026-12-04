import { previewPublishedVersions } from "./localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";

export async function deliveredSourceKey(order: { id: string; sourceFileKey: string | null }, version: string | null, preview: boolean) {
  if (version === null) return order.sourceFileKey;
  const rows = preview ? await previewPublishedVersions(order.id) : await dispatchOrderManager.deliverySources(order.id);
  if (!rows.length && Number(version) === 0) return order.sourceFileKey;
  return rows.find(row => row.version === Number(version))?.sourceFileKey ?? null;
}
