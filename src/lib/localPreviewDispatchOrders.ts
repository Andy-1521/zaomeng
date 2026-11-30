import { mkdir, readFile, writeFile } from "fs/promises";
import { join } from "path";
import { randomUUID } from "crypto";
import type { NormalizedDispatchOrderInput } from "@/storage/database/dispatchOrderManager";
import { getDispatchClaimError } from "./dispatchClaim";
import { createDispatchClaimQueue } from "./dispatchClaimQueue";

export type PreviewDispatchOrder = NormalizedDispatchOrderInput & {
  id: string;
  orderNumber: string;
  userId: string;
  status: "pending_assignment" | "in_progress" | "delivered" | "completed";
  designerName: string | null;
  designerUserId: string | null;
  comparisonImageUrl: string | null;
  sourceFileKey: string | null;
  deliveredAt: string | null;
  confirmedAt: string | null;
  createdAt: string;
  updatedAt: string | null;
};

function isAllowed(allow: boolean) {
  return allow && process.cwd().startsWith("/Users/andy/Documents/zaomeng/");
}

function cachePath() {
  return join(process.cwd(), ".cache", "dispatch-orders-preview.json");
}

const LOCAL_PREVIEW_DEFAULT = process.env.NODE_ENV !== "production" || process.cwd().startsWith("/Users/andy/Documents/zaomeng/");
const previewClaimQueue = createDispatchClaimQueue();

async function readAll(allow = LOCAL_PREVIEW_DEFAULT): Promise<PreviewDispatchOrder[] | null> {
  if (!isAllowed(allow)) return null;
  try {
    const parsed = JSON.parse(await readFile(cachePath(), "utf8")) as { orders?: PreviewDispatchOrder[] };
    return Array.isArray(parsed.orders) ? parsed.orders : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return null;
  }
}

async function writeAll(orders: PreviewDispatchOrder[]) {
  await mkdir(join(process.cwd(), ".cache"), { recursive: true });
  await writeFile(cachePath(), JSON.stringify({ orders }, null, 2), "utf8");
}

export function isLocalDispatchPreviewRequest(url: { hostname: string }) {
  return ["localhost", "127.0.0.1", "::1"].includes(url.hostname)
    && process.cwd().startsWith("/Users/andy/Documents/zaomeng/");
}

export async function createPreviewDispatchOrder(userId: string, input: NormalizedDispatchOrderInput, allow = LOCAL_PREVIEW_DEFAULT) {
  const orders = await readAll(allow);
  if (!orders) return null;
  const now = new Date().toISOString();
  const order: PreviewDispatchOrder = {
    ...input,
    id: randomUUID(),
    orderNumber: `DP${Date.now()}${randomUUID().slice(0, 6).toUpperCase()}`,
    userId,
    status: "pending_assignment",
    designerName: null,
    designerUserId: null,
    comparisonImageUrl: null,
    sourceFileKey: null,
    deliveredAt: null,
    confirmedAt: null,
    createdAt: now,
    updatedAt: null,
  };
  await writeAll([order, ...orders].slice(0, 300));
  return order;
}

export async function listPreviewDispatchOrders(userId?: string, allow = LOCAL_PREVIEW_DEFAULT, designer?: { userId: string; username: string }) {
  const orders = await readAll(allow);
  return orders ? orders.filter((order) => (!userId || order.userId === userId) && (!designer || order.designerUserId === designer.userId || (!order.designerUserId && order.designerName === designer.username))) : null;
}

export async function updatePreviewDispatchOrder(id: string, patch: Partial<PreviewDispatchOrder>, allow = LOCAL_PREVIEW_DEFAULT) {
  const orders = await readAll(allow);
  if (!orders) return null;
  const existing = orders.find((order) => order.id === id);
  if (!existing) return null;
  const updated: PreviewDispatchOrder = { ...existing, ...patch, updatedAt: new Date().toISOString() };
  const next = orders.map((order) => order.id === id ? updated : order);
  await writeAll(next);
  return updated;
}

export async function claimPreviewDispatchOrder(id: string, actorId: string, designerName: string, allow = LOCAL_PREVIEW_DEFAULT) {
  return previewClaimQueue.run(async () => {
    const orders = await readAll(allow);
    if (!orders) return null;
    const existing = orders.find((order) => order.id === id);
    if (!existing) return null;
    const claimError = getDispatchClaimError(existing, actorId);
    if (claimError) throw new Error(claimError);
    const updated: PreviewDispatchOrder = {
      ...existing,
      status: "in_progress",
      designerName: designerName.trim().slice(0, 80),
      designerUserId: actorId,
      updatedAt: new Date().toISOString(),
    };
    await writeAll(orders.map((order) => order.id === id ? updated : order));
    return updated;
  });
}
