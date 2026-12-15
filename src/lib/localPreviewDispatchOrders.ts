import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { join } from "path";
import { randomUUID } from "crypto";
import type { BatchOrder, NormalizedDispatchOrderInput } from "@/storage/database/dispatchOrderManager";
import { adjustmentDelta, dispatchPricing, quoteDiamonds, type DiamondAdjustment, type DiamondBalance } from "./diamondWallet";
import { canCancelPendingOrder, checkCancellationChange, DispatchCancellationError, type CancellationChange, type CancellationEntry } from "./dispatchCancellation";
import type { DispatchActor } from './dispatchActor';
import { isDispatchTransitionAllowed } from "./dispatchTransitions";
import { DeliveryConflict, deliverySummary, nextDeliveryVersions, type DeliverySubmission, type DeliveryVersion } from "./dispatchDeliveryHistory";
import { listPreviewRevisionMessages } from "./localPreviewRevisionMessages";
import { listLegacyDispatchPreviewTickets } from "./devPreviewSupportTickets";
import { createDispatchClaimQueue } from "./dispatchClaimQueue";

export type PreviewDispatchOrder = NormalizedDispatchOrderInput & {
  id: string;
  orderNumber: string;
  userId: string;
  status: "pending_assignment" | "in_progress" | "delivered" | "completed" | "cancelled";
  reviewerId?: string | null;
  cancellationHistory?: CancellationEntry[];
  reviewerClaimedAt?: string | null;
  designerName: string | null;
  designerUserId: string | null;
  comparisonImageUrl: string | null;
  sourceFileKey: string | null;
  deliveredAt: string | null;
  confirmedAt: string | null;
  artistReleases?: {requestId:string; artistId:string; artistName:string; reason:string; createdAt:string}[];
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
type Entry = { created_at?: string; userId: string; reference_id: string; kind: string; ordinary_delta: number; vip_delta: number; list_cents: number };
type State = { orders: PreviewDispatchOrder[]; entries: Entry[]; versions: (DeliveryVersion & { orderId: string })[] };
const runtime = globalThis as typeof globalThis & { localDispatchQueue?: ReturnType<typeof createDispatchClaimQueue> };
export const previewDispatchQueue = runtime.localDispatchQueue ??= createDispatchClaimQueue();

async function readState(): Promise<State> {
  try {
    const data = JSON.parse(await readFile(cachePath(), "utf8"));
    if (!Array.isArray(data.orders)) throw new Error("本地派单数据无效");
    return { orders: data.orders, entries: data.entries ?? [], versions: data.versions ?? [] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { orders: [], entries: [], versions: [] };
    throw error;
  }
}

function mutate<T>(operation: (state: State) => T | Promise<T>) {
  if (!isAllowed(LOCAL_PREVIEW_DEFAULT)) throw new Error("仅支持本地预览");
  return previewDispatchQueue.run(async () => {
    const state = await readState();
    const result = await operation(state);
    await mkdir(join(process.cwd(), ".cache"), { recursive: true });
    const temp = cachePath() + "." + randomUUID();
    await writeFile(temp, JSON.stringify(state), "utf8");
    await rename(temp, cachePath());
    return result;
  });
}

function wallet(state: State, userId: string, limit = 50) {
  const entries = state.entries.filter(entry => entry.userId === userId);
  return { balance: {
    ordinaryCents: entries.reduce((sum, entry) => sum + entry.ordinary_delta, 0),
    vipCents: entries.reduce((sum, entry) => sum + entry.vip_delta, 0),
  }, entries: entries.slice(-limit).reverse() };
}

export async function previewWallet(userId: string, limit = 50) {
  if (!isAllowed(LOCAL_PREVIEW_DEFAULT)) throw new Error("仅支持本地预览");
  return wallet(await readState(), userId, limit);
}

export async function previewAccountBalances(ids: string[]) {
  if (!isAllowed(LOCAL_PREVIEW_DEFAULT)) throw new Error("仅支持本地预览");
  const balances = new Map<string, DiamondBalance>(ids.map(id => [id, { ordinaryCents: 0, vipCents: 0 }]));
  for (const entry of (await readState()).entries) {
    const balance = balances.get(entry.userId);
    if (balance) {
      balance.ordinaryCents += entry.ordinary_delta;
      balance.vipCents += entry.vip_delta;
    }
  }
  return balances;
}

export async function previewVipAccounts(ids: string[]) {
  const balances = await previewAccountBalances(ids);
  return new Set(ids.filter(id => balances.get(id)!.vipCents > 0));
}

export function setPreviewBalance(userId: string, reference: string, change: DiamondAdjustment) {
  return mutate(state => {
    const { balance } = wallet(state, userId);
    if (state.entries.some(e => e.userId === userId && e.reference_id === reference && e.kind === "admin-adjust")) return balance;
    const { ordinary, vip } = adjustmentDelta(balance, change);
    state.entries.push({ created_at: new Date().toISOString(), userId, reference_id: reference, kind: "admin-adjust", ordinary_delta: ordinary, vip_delta: vip, list_cents: 0 });
    return { ...balance, [change.pocket]: change.target };
  });
}

export function isLocalDispatchPreviewRequest(url: { hostname: string }) {
  return ["localhost", "127.0.0.1", "::1"].includes(url.hostname)
    && process.cwd().startsWith("/Users/andy/Documents/zaomeng/");
}

export async function createPreviewDispatchOrder(userId: string, input: NormalizedDispatchOrderInput, expectedCents: number, requestId: string) {
  return mutate(state => addPreviewOrder(state, userId, {input, expectedCents, requestId}));
}

export function createPreviewBatch(userId: string, prefix: string, orders: BatchOrder[]) {
  return mutate(state => {
    const prior = state.orders.filter(row => row.userId === userId);
    const submitted = prior.filter(row => row.orderNumber.startsWith('DP'+prefix));
    if (submitted.length) {
      if (submitted.length !== orders.length || orders.some(row => !submitted.some(old => old.orderNumber === 'DP'+row.requestId)))
        throw new Error('请核对已发布的订单，本批次内容已变化');
      return;
    }
    if (orders.some(row => !row.repeat && prior.some(old => old.status !== 'cancelled' && old.sourceImageUrl.split('?')[0] === row.input.sourceImageUrl.split('?')[0])))
      throw new Error('请重新核对素材，已有同图订单');
    for (const row of orders) addPreviewOrder(state, userId, row);
  });
}

function addPreviewOrder(state: State, userId: string, {input, expectedCents, requestId}: BatchOrder) {
    const existingCharge = state.entries.find(e => e.reference_id === requestId && e.kind === "dispatch" && e.userId === userId);
    if (existingCharge) {
      const existing = state.orders.find(order => order.orderNumber === "DP" + requestId && order.userId === userId)!;
      if (existing.allowMarketListing != null && existing.allowMarketListing !== input.allowMarketListing)
        throw new Error("请查看已提交的订单，上架选项已按首次提交保存");
      return existing;
    }
    const { balance } = wallet(state, userId);
    const price = dispatchPricing(input.deliveryHours, input.allowMarketListing);
    const quote = quoteDiamonds(price.list, balance.ordinaryCents, balance.vipCents, true, price.vip);
    if (expectedCents !== quote.payable) throw new Error("实付金额已变化，请刷新后确认");
    if (!quote.affordable) throw new Error("钻石余额不足，请前往充值中心");
    state.entries.push({ created_at: new Date().toISOString(), userId, reference_id: requestId, kind: "dispatch", ordinary_delta: -quote.ordinary, vip_delta: -quote.vip, list_cents: price.list });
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
  expected?: { status: PreviewDispatchOrder["status"]; userId?: string; designer?: { id: string; username: string }; deliveryVersion?: number },
) {
  if (!isAllowed(allow)) return null;
  return mutate(async state => {
    const order = state.orders.find(item => item.id === id);
    if (!order) return null;
    if (expected && !isDispatchTransitionAllowed(order, expected)) return null;
    if (expected?.deliveryVersion !== undefined) {
      const latest = state.versions.reduce((version, row) => row.orderId === id ? Math.max(version, row.version) : version, 0);
      if (latest !== expected.deliveryVersion) return null;
    }
    if (patch.status === "completed" && (await listPreviewRevisionMessages()).some(m =>
      m.orderId === id && (m.ticketState === "open" || m.ticketState === "working"))) return null;
    Object.assign(order, patch, { updatedAt: new Date().toISOString() });
    return order;
  });
}

export function cancelPreviewDispatchOrder(id:string, actorId:string, review?:{actor:DispatchActor; change:CancellationChange}) {
  return mutate(state => {
    const order = state.orders.find(order => order.id === id && (review || order.userId === actorId));
    if (!order) throw new DispatchCancellationError('订单不存在',404);
    const userId = order.userId;
    if (review) {
      const {actor,change} = review;
      const history = order.cancellationHistory ??= [];
      checkCancellationChange(order,history,actor,change);
      order.updatedAt = new Date().toISOString();
      history.push({action:change.action,reason:change.reason,at:order.updatedAt,actorId});
      if (change.action === 'request' || change.action === 'reject') return 0;
    }
    const pending = review || canCancelPendingOrder(order);
    const charge = state.entries.find(entry => entry.userId === userId && entry.kind === "dispatch" &&
      (entry.reference_id === order!.orderNumber || "DP" + entry.reference_id === order!.orderNumber));
    const ordinary = -(charge?.ordinary_delta ?? 0);
    const vip = -(charge?.vip_delta ?? 0);
    if (ordinary < 0 || vip < 0) throw new Error("派单扣款记录异常");
    if (pending && order) {
      order.status = "cancelled";
      order.updatedAt = new Date().toISOString();
      if (charge && (ordinary || vip)) state.entries.push({created_at:order.updatedAt, userId, reference_id:order.orderNumber,
        kind:"dispatch-refund", ordinary_delta:ordinary, vip_delta:vip, list_cents:charge.list_cents});
    }
    return pending ? ordinary + vip : 0;
  });
}

export function releasePreviewArtistOrder(id:string, actor:{id:string; username:string}, reason:string, requestId:string) {
  return mutate(state => {
    const order = state.orders.find(item => item.id === id);
    if (!order) return 404;
    if (order.artistReleases?.some(entry => entry.requestId === requestId && entry.artistId === actor.id)) return 200;
    if (order.status !== "in_progress") return 409;
    if (!isDispatchTransitionAllowed(order,{status:"in_progress",designer:actor})) return 403;
    const now = new Date().toISOString();
    (order.artistReleases ??= []).push({requestId, artistId:actor.id, artistName:actor.username, reason, createdAt:now});
    Object.assign(order, {status:"pending_assignment",designerName:null,designerUserId:null,updatedAt:now});
    return 200;
  });
}

async function previewBuyerCounts(orders: PreviewDispatchOrder[]) {
  const [messages, tickets] = await Promise.all([listPreviewRevisionMessages(), listLegacyDispatchPreviewTickets()]);
  const byNumber = new Map(orders.map(order => [order.orderNumber, order.id]));
  const counts = new Map<string, number>();
  function add(id: string) { counts.set(id, (counts.get(id) ?? 0) + 1); }
  for (const message of messages) if (!message.beforeDelivery && message.role === "buyer") add(message.orderId);
  for (const ticket of tickets) {
    const id = byNumber.get(ticket.relatedOrderNumber || "");
    if (id) add(id);
  }
  return counts;
}

export async function previewPublishedVersions(orderId: string) {
  return (await readState()).versions.filter(version => version.orderId === orderId).sort((a, b) => a.version - b.version);
}

export async function previewDeliverySummaries(orders: PreviewDispatchOrder[]) {
  const [state, counts, messages] = await Promise.all([readState(), previewBuyerCounts(orders), listPreviewRevisionMessages()]);
  const histories = new Map<string, DeliveryVersion[]>();
  for (const version of state.versions) {
    const versions = histories.get(version.orderId) ?? [];
    versions.push(version);
    histories.set(version.orderId, versions);
  }
  return new Map(orders.map(order => {
    const tickets = messages.filter(m => m.orderId === order.id && m.ticketNo);
    const hasOpenTickets = tickets.some(m => m.ticketState === "open" || m.ticketState === "working");
    const summary = deliverySummary(order, histories.get(order.id) ?? [], counts.get(order.id) ?? 0);
    if (tickets.length && order.status === "delivered") summary.revisionAwaitingReview = summary.revisionCount > 0 && !hasOpenTickets;
    return [order.id, {...summary,hasOrderConversation:messages.some(m => m.orderId === order.id && m.beforeDelivery),hasOpenTickets:order.status === "completed" || tickets.length ? hasOpenTickets : undefined}];
  }));
}

export function deliverPreviewDispatchOrder(id: string, designer: { id: string; username: string }, submission: DeliverySubmission) {
  return mutate(async state => {
    const order = state.orders.find(row => row.id === id);
    if (!order) return null;
    const counts = await previewBuyerCounts([order]);
    const history = state.versions.filter(version => version.orderId === id);
    const added = nextDeliveryVersions(order, history, designer, submission, counts.get(id) ?? 0);
    const latest = added.at(-1);
    if (latest) {
      if (order.status !== "in_progress") throw new DeliveryConflict("售后修稿须由接待人提交内部工单，审核通过后交付");
      state.versions.push(...added.map(version => ({...version, orderId: id})));
      Object.assign(order, { comparisonImageUrl: latest.comparisonImageUrl, sourceFileKey: latest.sourceFileKey,
        status: "delivered", deliveredAt: latest.deliveredAt, updatedAt: latest.deliveredAt });
    }
    return order;
  });
}
