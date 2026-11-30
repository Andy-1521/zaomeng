import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { join } from "path";
import { randomUUID } from "crypto";
import type { NormalizedDispatchOrderInput } from "@/storage/database/dispatchOrderManager";
import { adjustmentDelta, dispatchPrice, quoteDiamonds, type DiamondAdjustment } from "./diamondWallet";
import { getDispatchClaimError } from "./dispatchClaim";
import { isDispatchTransitionAllowed } from "./dispatchTransitions";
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
type Entry = { userId: string; reference_id: string; kind: string; ordinary_delta: number; vip_delta: number; list_cents: number };
type State = { orders: PreviewDispatchOrder[]; entries: Entry[] };
const runtime = globalThis as typeof globalThis & { localDispatchQueue?: ReturnType<typeof createDispatchClaimQueue> };
export const previewDispatchQueue = runtime.localDispatchQueue ??= createDispatchClaimQueue();

async function readState(): Promise<State> {
  try {
    const data = JSON.parse(await readFile(cachePath(), "utf8"));
    if (!Array.isArray(data.orders)) throw new Error("本地派单数据无效");
    return { orders: data.orders, entries: data.entries ?? [] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { orders: [], entries: [] };
    throw error;
  }
}

function mutate<T>(operation: (state: State) => T) {
  if (!isAllowed(LOCAL_PREVIEW_DEFAULT)) throw new Error("仅支持本地预览");
  return previewDispatchQueue.run(async () => {
    const state = await readState();
    const result = operation(state);
    await mkdir(join(process.cwd(), ".cache"), { recursive: true });
    const temp = cachePath() + "." + randomUUID();
    await writeFile(temp, JSON.stringify(state), "utf8");
    await rename(temp, cachePath());
    return result;
  });
}

function wallet(state: State, userId: string) {
  const entries = state.entries.filter(entry => entry.userId === userId);
  return { balance: {
    ordinaryCents: entries.reduce((sum, entry) => sum + entry.ordinary_delta, 0),
    vipCents: entries.reduce((sum, entry) => sum + entry.vip_delta, 0),
  }, entries: entries.slice(-50).reverse() };
}

export async function previewWallet(userId: string) {
  if (!isAllowed(LOCAL_PREVIEW_DEFAULT)) throw new Error("仅支持本地预览");
  return wallet(await readState(), userId);
}

export function setPreviewBalance(userId: string, reference: string, change: DiamondAdjustment) {
  return mutate(state => {
    const { balance } = wallet(state, userId);
    if (state.entries.some(e => e.userId === userId && e.reference_id === reference && e.kind === "admin-adjust")) return balance;
    const { ordinary, vip } = adjustmentDelta(balance, change);
    state.entries.push({ userId, reference_id: reference, kind: "admin-adjust", ordinary_delta: ordinary, vip_delta: vip, list_cents: 0 });
    return { ...balance, [change.pocket]: change.target };
  });
}

export function isLocalDispatchPreviewRequest(url: { hostname: string }) {
  return ["localhost", "127.0.0.1", "::1"].includes(url.hostname)
    && process.cwd().startsWith("/Users/andy/Documents/zaomeng/");
}

export async function createPreviewDispatchOrder(userId: string, input: NormalizedDispatchOrderInput, expectedCents: number, requestId: string) {
  return mutate(state => {
    const existingCharge = state.entries.find(e => e.reference_id === requestId && e.kind === "dispatch" && e.userId === userId);
    if (existingCharge) return state.orders.find(order => order.orderNumber === "DP" + requestId && order.userId === userId)!;
    const { balance } = wallet(state, userId);
    const price = dispatchPrice(input.deliveryHours);
    const quote = quoteDiamonds(price, balance.ordinaryCents, balance.vipCents, true);
    if (expectedCents !== quote.payable) throw new Error("实付金额已变化，请刷新后确认");
    if (!quote.affordable) throw new Error("钻石余额不足，请前往充值中心");
    state.entries.push({ userId, reference_id: requestId, kind: "dispatch", ordinary_delta: -quote.ordinary, vip_delta: -quote.vip, list_cents: price });
    const now = new Date().toISOString();
    const order: PreviewDispatchOrder = {
      ...input,
      id: randomUUID(),
      orderNumber: "DP" + requestId,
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
    state.orders.unshift(order);
    return order;
  });
}

export async function listPreviewDispatchOrders(userId?: string, allow = LOCAL_PREVIEW_DEFAULT, designer?: { userId: string; username: string }) {
  if (!isAllowed(allow)) return null;
  const { orders } = await readState();
  return orders ? orders.filter((order) => (!userId || order.userId === userId) && (!designer || order.designerUserId === designer.userId || (!order.designerUserId && order.designerName === designer.username))) : null;
}

export async function updatePreviewDispatchOrder(
  id: string,
  patch: Partial<PreviewDispatchOrder>,
  allow = LOCAL_PREVIEW_DEFAULT,
  expected?: { status: PreviewDispatchOrder["status"]; userId?: string; designer?: { id: string; username: string } },
) {
  if (!isAllowed(allow)) return null;
  return mutate(state => {
    const order = state.orders.find(item => item.id === id);
    if (!order) return null;
    if (expected && !isDispatchTransitionAllowed(order, expected)) return null;
    Object.assign(order, patch, { updatedAt: new Date().toISOString() });
    return order;
  });
}

export async function claimPreviewDispatchOrder(id: string, actorId: string, designerName: string, allow = LOCAL_PREVIEW_DEFAULT) {
  if (!isAllowed(allow)) return null;
  return mutate(state => {
    const orders = state.orders;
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
    state.orders = orders.map((order) => order.id === id ? updated : order);
    return updated;
  });
}
