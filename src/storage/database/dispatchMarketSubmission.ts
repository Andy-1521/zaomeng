import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import type { DispatchActor } from '@/lib/dispatchActor';
import { defaultMarketPriceCents } from "@/lib/diamondWallet";
import { dispatchMarketComposite, dispatchMarketFile } from '@/lib/dispatchMarketFiles';
import { isImageOnly } from '@/lib/dispatchTemplates';
import { ReviewInputError } from '@/lib/dispatchReviewFiles';
import { getDb } from './client';
import { dispatchDeliveryVersions, dispatchOrders, marketItems, users } from './shared/schema';
import { automationApprovals } from './shared/dispatchAutomationSchema';

type MarketSubmission = { title: string; priceCents: number; deliveryVersion: number };

export async function dispatchMarketSubmission(orderId: string, actor: DispatchActor, submission?: MarketSubmission) {
  const db = await getDb();
  return db.transaction(async tx => {
    const [order] = await tx.select().from(dispatchOrders).where(eq(dispatchOrders.id, orderId)).for('update');
    if (!order || (order.designerUserId ? order.designerUserId !== actor.id : order.designerName !== actor.username))
      throw new ReviewInputError('只有接单画师可以将交付稿提交图市', 403);
    if (order.allowMarketListing === false) throw new ReviewInputError("此订单仅交付给买家", 403);
    if (!order.designerUserId) {
      const matches = await tx.select({ id: users.id }).from(users).where(eq(users.username, actor.username)).limit(2);
      if (matches.length !== 1 || matches[0].id !== actor.id) throw new ReviewInputError('此历史订单的接单画师身份需要核实', 409);
    }
    if (order.status !== 'delivered' && order.status !== 'completed') throw new ReviewInputError('请先完成交付', 409);
    const [latest] = await tx.select().from(dispatchDeliveryVersions)
      .where(eq(dispatchDeliveryVersions.orderId, orderId)).orderBy(desc(dispatchDeliveryVersions.version)).limit(1);
    const version = latest?.version ?? 0;
    if (latest?.designerId && latest.designerId !== actor.id) throw new ReviewInputError('请先交付当前画师的稿件', 409);
    if (submission && version !== submission.deliveryVersion) throw new ReviewInputError('交付稿已更新，请刷新后提交最新版本', 409);
    return saveSubmission(tx, order, actor.id, version, submission);
  }, { isolationLevel: 'read committed' });
}

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>["transaction"]>[0]>[0];
type Order = typeof dispatchOrders.$inferSelect;

// The caller holds the order lock for both the delivery transition and its market submission.
export async function queueReceivedDelivery(tx: Transaction, order: Order, version: number, deliveryArtistId?: string | null) {
  if (order.allowMarketListing === false) return null;
  let sellerId = deliveryArtistId || order.designerUserId;
  if (!sellerId && order.designerName) {
    const matches = await tx.select({ id: users.id }).from(users).where(eq(users.username, order.designerName)).limit(2);
    if (matches.length === 1) sellerId = matches[0].id;
  }
  if (!sellerId) throw new ReviewInputError('交付画师信息不完整，请联系客服核对后再收货', 409);
  return saveSubmission(tx, order, sellerId, version, { title: order.title, priceCents: defaultMarketPriceCents });
}

async function saveSubmission(tx: Transaction, order: Order, sellerId: string, version: number,
  submission?: Pick<MarketSubmission, 'title' | 'priceCents'>) {
  const orderId = order.id;
  const [existing] = await tx.select({ id: marketItems.id, status: marketItems.status, rejectionReason: marketItems.rejectionReason })
    .from(marketItems).where(and(eq(marketItems.dispatchOrderId, orderId), eq(marketItems.dispatchDeliveryVersion, version)));
  if (existing || !submission) return existing ?? null;

  const [approval] = await tx.select({ effectKey: automationApprovals.effectKey }).from(automationApprovals)
    .where(and(eq(automationApprovals.orderId, orderId), eq(automationApprovals.deliveryVersion, version)));
  const psdKey = isImageOnly(order.materialTemplate) ? null : order.sourceFileKey;
  const imageUrl = approval ? dispatchMarketFile(approval.effectKey) : order.comparisonImageUrl ??
    (psdKey ? dispatchMarketComposite(psdKey) : null);
  if (!imageUrl || (!approval && order.comparisonImageUrl && !order.comparisonImageUrl.startsWith('https://')))
    throw new ReviewInputError('此版本缺少可上架的交付文件', 409);
  const id = randomUUID();
  await tx.insert(marketItems).values({
    id, sellerId, dispatchOrderId: orderId, dispatchDeliveryVersion: version, sourceOrderNumber: order.orderNumber,
    title: submission.title, priceCents: submission.priceCents, pricePoints: 0, status: 'pending',
    sourceImageUrl: imageUrl, previewImageUrl: imageUrl, psdUrl: psdKey ? dispatchMarketFile(psdKey) : null,
    psdFileName: psdKey ? order.orderNumber + '.psd' : null,
  });
  return { id, status: 'pending', rejectionReason: null };
}
