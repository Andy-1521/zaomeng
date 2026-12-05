import { beijingOffsetMs, trendDayMs, type MarketTrendRange, type MarketPurchaseTrendData } from '@/lib/marketTrendRange';
import { marketDiamondPrice } from '@/lib/diamondWallet';
import { payDiamonds, postDiamonds } from './diamondWallet';
import { randomUUID } from 'crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { getDb, getMysqlPool } from './client';
import { marketItems, marketPurchases, users } from './shared/schema';
import type { InsertMarketItem, MarketItem } from './shared/schema';

export class MarketApprovalConflict extends Error {}

export type MarketItemStatus = 'pending' | 'approved' | 'rejected' | 'delisted';

type CreateMarketItemInput = Omit<InsertMarketItem, 'sellerId' | 'status'> & {
  sellerId: string;
  status?: MarketItemStatus;
};

export type MarketAdminStats = {
  totalItems: number;
  pendingItems: number;
  approvedItems: number;
  rejectedItems: number;
  delistedItems: number;
  psdItems: number;
  paidCents?: number;
  sellerCents?: number;
  subsidyCents?: number;
  totalPurchases: number;
  totalSalesPoints: number;
  totalSellerPoints: number;
  totalPlatformFeePoints: number;
  todayPurchases: number;
  todaySalesPoints: number;
  dailyPurchases: { date: string; purchases: number }[];
};

const MARKET_ITEM_SELECT = `
  mi.id,
  mi.seller_id AS sellerId,
  mi.source_order_number AS sourceOrderNumber,
  mi.source_image_url AS sourceImageUrl,
  mi.preview_image_url AS previewImageUrl,
  mi.thumbnail_url AS thumbnailUrl,
  mi.title,
  mi.description,
  mi.category,
  mi.tags,
  mi.price_points AS pricePoints,
  mi.price_cents AS priceCents,
  mi.platform_fee_rate AS platformFeeRate,
  mi.status,
  mi.license_type AS licenseType,
  mi.allow_commercial_use AS allowCommercialUse,
  mi.psd_url AS psdUrl,
  mi.psd_file_name AS psdFileName,
  mi.psd_file_size AS psdFileSize,
  mi.psd_layer_count AS psdLayerCount,
  mi.psd_layers AS psdLayers,
  mi.rejection_reason AS rejectionReason,
  mi.approved_at AS approvedAt,
  mi.created_at AS createdAt,
  mi.updated_at AS updatedAt
`;

function normalizeTags(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, 12);
}

function parseJsonArray<T>(value: unknown): T[] {
  if (!value) return [];
  if (Array.isArray(value)) return value as T[];
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

function sanitizeItem(item: MarketItem & { sellerName?: string | null; purchased?: boolean }) {
  return {
    ...item,
    tags: parseJsonArray<string>(item.tags),
    psdLayers: parseJsonArray(item.psdLayers),
    pricePoints: Number(item.pricePoints || 0),
    psdLayerCount: Number(item.psdLayerCount || 0),
    platformFeeRate: Number(item.platformFeeRate || 0),
    purchased: item.purchased === true,
  };
}

export class MarketManager {
  async createItem(data: CreateMarketItemInput): Promise<ReturnType<typeof sanitizeItem>> {
    const db = await getDb();
    const id = randomUUID();
    const tags = normalizeTags(data.tags);

    await db.insert(marketItems).values({
      id,
      sellerId: data.sellerId,
      sourceOrderNumber: data.sourceOrderNumber ?? null,
      sourceImageUrl: data.sourceImageUrl,
      previewImageUrl: data.previewImageUrl,
      thumbnailUrl: data.thumbnailUrl ?? null,
      title: data.title,
      description: data.description ?? null,
      category: data.category || '手机壳图案',
      tags,
      pricePoints: data.pricePoints,
      priceCents: data.priceCents ?? null,
      platformFeeRate: data.platformFeeRate ?? '20.00',
      status: data.status || 'pending',
      licenseType: data.licenseType || 'standard',
      allowCommercialUse: data.allowCommercialUse ?? true,
      psdUrl: data.psdUrl ?? null,
      psdFileName: data.psdFileName ?? null,
      psdFileSize: data.psdFileSize ?? null,
      psdLayerCount: data.psdLayerCount ?? 0,
      psdLayers: Array.isArray(data.psdLayers) ? data.psdLayers : [],
      rejectionReason: data.rejectionReason ?? null,
    });

    const item = await this.getItemById(id);
    if (!item) throw new Error('市场商品创建后读取失败');
    return item;
  }

  async getItemById(id: string, viewerId?: string | null) {
    const pool = await getMysqlPool();
    const [rows] = await pool.query<(RowDataPacket & MarketItem & { sellerName?: string | null; purchased?: number })[]>(
      `SELECT ${MARKET_ITEM_SELECT}, u.username AS sellerName,
        CASE WHEN mp.id IS NULL THEN 0 ELSE 1 END AS purchased
       FROM market_items mi
       LEFT JOIN users u ON u.id = mi.seller_id
       LEFT JOIN market_purchases mp ON mp.item_id = mi.id AND mp.buyer_id = ?
       WHERE mi.id = ?
       LIMIT 1`,
      [viewerId || '', id]
    );

    const item = rows[0];
    return item ? sanitizeItem({ ...item, purchased: Boolean(item.purchased) }) : null;
  }

  async listApproved(viewerId?: string | null, options?: { keyword?: string; limit?: number; purchase?: "bought" | "unbought" }) {
    const pool = await getMysqlPool();
    const keyword = options?.keyword?.trim();
    const limit = Math.max(1, Math.min(options?.limit ?? 80, 120));
    const params: unknown[] = [viewerId || ''];
    let keywordSql = '';

    if (keyword) {
      keywordSql = ` AND (mi.title LIKE ? OR mi.category LIKE ? OR mi.description LIKE ?)`;
      params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`);
    }
    let purchaseSql = '';
    if (viewerId && options?.purchase === 'bought') purchaseSql = ' AND mp.id IS NOT NULL';
    if (viewerId && options?.purchase === 'unbought') {
      purchaseSql = ' AND mp.id IS NULL AND mi.seller_id <> ?';
      params.push(viewerId);
    }
    params.push(limit);

    const [rows] = await pool.query<(RowDataPacket & MarketItem & { sellerName?: string | null; purchased?: number })[]>(
      `SELECT ${MARKET_ITEM_SELECT}, u.username AS sellerName,
        CASE WHEN mp.id IS NULL THEN 0 ELSE 1 END AS purchased
       FROM market_items mi
       LEFT JOIN users u ON u.id = mi.seller_id
       LEFT JOIN market_purchases mp ON mp.item_id = mi.id AND mp.buyer_id = ?
       WHERE mi.status = 'approved'${keywordSql}${purchaseSql}
       ORDER BY mi.created_at DESC
       LIMIT ?`,
      params
    );

    return rows.map((row) => sanitizeItem({ ...row, purchased: Boolean(row.purchased) }));
  }

  async listRecentReviews(sellerId: string) {
    const pool = await getMysqlPool();
    const [rows] = await pool.query<(RowDataPacket & { id: string; status: string })[]>(
      `SELECT id,title,status,rejection_reason AS rejectionReason,created_at AS createdAt,updated_at AS updatedAt
       FROM market_items WHERE seller_id=? AND status NOT IN ('pending', 'archived')
       ORDER BY COALESCE(updated_at,created_at) DESC LIMIT 24`, [sellerId]);
    return rows;
  }

  async listUserItems(sellerId: string) {
    const db = await getDb();
    const items = await db
      .select({
        item: marketItems,
        purchaseCount: db.$count(marketPurchases, eq(marketPurchases.itemId, marketItems.id)),
      })
      .from(marketItems)
      .where(and(eq(marketItems.sellerId, sellerId), ne(marketItems.status, 'archived')))
      .orderBy(desc(marketItems.createdAt));
    return items.map(({ item, purchaseCount }) => ({ ...sanitizeItem(item), purchaseCount }));
  }

  async listByStatus(status: MarketItemStatus, viewerId?: string | null) {
    const pool = await getMysqlPool();
    const [rows] = await pool.query<(RowDataPacket & MarketItem & { sellerName?: string | null; purchased?: number })[]>(
      `SELECT ${MARKET_ITEM_SELECT}, u.username AS sellerName,
        CASE WHEN mp.id IS NULL THEN 0 ELSE 1 END AS purchased
       FROM market_items mi
       LEFT JOIN users u ON u.id = mi.seller_id
       LEFT JOIN market_purchases mp ON mp.item_id = mi.id AND mp.buyer_id = ?
       WHERE mi.status = ?
       ORDER BY mi.created_at DESC`,
      [viewerId || '', status]
    );

    return rows.map((row) => sanitizeItem({ ...row, purchased: Boolean(row.purchased) }));
  }

  async countByStatus(status: MarketItemStatus) {
    const pool = await getMysqlPool();
    const [rows] = await pool.query<(RowDataPacket & { count: number })[]>(
      `SELECT COUNT(*) AS count FROM market_items WHERE status = ?`,
      [status]
    );
    return Number(rows[0]?.count || 0);
  }

  async getAdminPurchaseTrend(range: MarketTrendRange): Promise<MarketPurchaseTrendData> {
    const first = new Date(range.startDate);
    const last = new Date(range.endDate);
    const interval = (last.getTime() - first.getTime()) / trendDayMs + 1 > 90 ? 'month' : 'day';
    const pool = await getMysqlPool();
    // TIMESTAMP values have an epoch independent of the SQL session time zone.
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT DATE_FORMAT(TIMESTAMPADD(DAY, FLOOR((UNIX_TIMESTAMP(created_at) + 28800) / 86400), '1970-01-01'), ?) AS period,
              COUNT(*) AS purchases
       FROM market_purchases WHERE created_at >= FROM_UNIXTIME(?) AND created_at < FROM_UNIXTIME(?)
       GROUP BY period`,
      [interval === 'month' ? '%Y-%m-01' : '%Y-%m-%d', Math.max(0, (first.getTime() - beijingOffsetMs) / 1000),
        Math.max(0, (last.getTime() + trendDayMs - beijingOffsetMs) / 1000)]
    );
    const counts = new Map(rows.map(row => [String(row.period), Number(row.purchases)]));
    const periods = [];
    const cursor = new Date(first);
    if (interval === 'month') cursor.setUTCDate(1);
    while (cursor <= last) {
      const date = cursor.toISOString().slice(0, 10);
      periods.push({ date, purchases: counts.get(date) ?? 0 });
      if (interval === 'month') cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      else cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return { ...range, interval, periods };
  }

  async getAdminStats(now = new Date()): Promise<MarketAdminStats> {
    const daySeconds = 86400;
    const beijingOffset = 8 * 3600;
    const today = Math.floor((now.getTime() / 1000 + beijingOffset) / daySeconds);
    const firstDay = today - 6;
    const start = firstDay * daySeconds - beijingOffset;
    const end = (today + 1) * daySeconds - beijingOffset;
    const pool = await getMysqlPool();
    const [itemRows] = await pool.query<(RowDataPacket & {
      totalItems: number;
      pendingItems: number;
      approvedItems: number;
      rejectedItems: number;
      delistedItems: number;
      psdItems: number;
    })[]>(
      `SELECT
         COUNT(*) AS totalItems,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pendingItems,
         SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approvedItems,
         SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejectedItems,
         SUM(CASE WHEN status = 'delisted' THEN 1 ELSE 0 END) AS delistedItems,
         SUM(CASE WHEN psd_url IS NOT NULL AND psd_url <> '' THEN 1 ELSE 0 END) AS psdItems
       FROM market_items WHERE status <> 'archived'`
    );
    // Keep older purchases in a single group. The rollup and daily counts share a snapshot.
    const [purchaseRows] = await pool.query<RowDataPacket[]>(
      `SELECT CASE WHEN created_at >= FROM_UNIXTIME(?) AND created_at < FROM_UNIXTIME(?)
                   THEN FLOOR((UNIX_TIMESTAMP(created_at) - ?) / 86400) ELSE -1 END AS dayIndex,
              COUNT(*) AS purchases, SUM(price_points) AS salesPoints,
              SUM(seller_points) AS sellerPoints, SUM(platform_fee_points) AS platformFeePoints
       FROM market_purchases GROUP BY dayIndex WITH ROLLUP`,
      [start, end, start]
    );
    const periodRows = new Map(purchaseRows.map(row => [row.dayIndex === null ? null : Number(row.dayIndex), row]));
    const total = periodRows.get(null);
    const todayRow = periodRows.get(6);
    const dailyPurchases = Array.from({ length: 7 }, (_, index) => ({
      date: new Date((firstDay + index) * daySeconds * 1000).toISOString().slice(0, 10),
      purchases: Number(periodRows.get(index)?.purchases ?? 0),
    }));

    const itemStats = itemRows[0] || {};
    const [[diamondStats]] = await pool.query<RowDataPacket[]>(
      `SELECT SUM(IF(kind='market-buy', -ordinary_delta-vip_delta, 0)) AS paid,
              SUM(IF(kind='market-sale', ordinary_delta, 0)) AS seller,
              SUM(IF(kind='market-buy', list_cents+ordinary_delta+vip_delta, 0)) AS subsidy
       FROM diamond_entries WHERE kind IN ('market-buy','market-sale')`);

    return {
      totalItems: Number(itemStats.totalItems || 0),
      pendingItems: Number(itemStats.pendingItems || 0),
      approvedItems: Number(itemStats.approvedItems || 0),
      rejectedItems: Number(itemStats.rejectedItems || 0),
      delistedItems: Number(itemStats.delistedItems || 0),
      psdItems: Number(itemStats.psdItems || 0),
      paidCents: Number(diamondStats.paid || 0), sellerCents: Number(diamondStats.seller || 0), subsidyCents: Number(diamondStats.subsidy || 0),
      totalPurchases: Number(total?.purchases || 0),
      totalSalesPoints: Number(total?.salesPoints || 0),
      totalSellerPoints: Number(total?.sellerPoints || 0),
      totalPlatformFeePoints: Number(total?.platformFeePoints || 0),
      todayPurchases: Number(todayRow?.purchases || 0),
      todaySalesPoints: Number(todayRow?.salesPoints || 0),
      dailyPurchases,
    };
  }

  async updatePsdPreview(id: string, data: { psdLayerCount: number; psdLayers: unknown[] }, viewerId?: string | null) {
    const db = await getDb();
    await db
      .update(marketItems)
      .set({
        psdLayerCount: data.psdLayerCount,
        psdLayers: Array.isArray(data.psdLayers) ? data.psdLayers : [],
        updatedAt: sql`UTC_TIMESTAMP()`,
      })
      .where(eq(marketItems.id, id));

    return this.getItemById(id, viewerId);
  }

  async listPurchased(buyerId: string) {
    const pool = await getMysqlPool();
    const [rows] = await pool.query<(RowDataPacket & MarketItem & { sellerName?: string | null; orderNumber?: string | null; purchasedAt?: string | null; purchased?: number })[]>(
      `SELECT ${MARKET_ITEM_SELECT}, u.username AS sellerName, mp.order_number AS orderNumber, mp.created_at AS purchasedAt, 1 AS purchased
       FROM market_purchases mp
       JOIN market_items mi ON mi.id = mp.item_id
       LEFT JOIN users u ON u.id = mi.seller_id
       WHERE mp.buyer_id = ?
       ORDER BY mp.created_at DESC`,
      [buyerId]
    );

    return rows.map((row) => sanitizeItem({ ...row, purchased: true }));
  }

  async reviewItem(id: string, status: MarketItemStatus, rejectionReason?: string) {
    const db = await getDb();
    const updateData: Record<string, unknown> = {
      status,
      updatedAt: sql`UTC_TIMESTAMP()`,
      rejectionReason: status === 'rejected' ? rejectionReason || '未通过审核' : null,
      approvedAt: status === 'approved' ? sql`UTC_TIMESTAMP()` : null,
    };

    const receipt = status === 'approved' ? sql`(
      dispatch_order_id IS NULL OR EXISTS (
        SELECT 1 FROM dispatch_orders o WHERE o.id = market_items.dispatch_order_id
          AND o.status = 'completed'
          AND (o.designer_user_id = market_items.seller_id OR o.designer_user_id IS NULL)
          AND market_items.dispatch_delivery_version = COALESCE(
            (SELECT MAX(v.version) FROM dispatch_delivery_versions v WHERE v.order_id = o.id), 0)
      )
    )` : undefined;
    const [result] = await db.update(marketItems).set(updateData)
      .where(and(eq(marketItems.id, id), ne(marketItems.status, 'archived'), receipt));
    if (!result.affectedRows) {
      const item = await this.getItemById(id);
      if (status === 'approved' && item && item.status !== 'archived')
        throw new MarketApprovalConflict('仅可上架买家已确认收货的最终交付稿');
      return null;
    }
    return this.getItemById(id);
  }

  async archiveDelistedItem(id: string, sellerId: string) {
    const db = await getDb();
    const [result] = await db.update(marketItems)
      .set({ status: 'archived', updatedAt: sql`UTC_TIMESTAMP()` })
      .where(and(eq(marketItems.id, id), eq(marketItems.sellerId, sellerId), eq(marketItems.status, 'delisted')));
    return result.affectedRows > 0;
  }

  async purchaseItem(itemId: string, buyerId: string, expectedCents: number) {
    const pool = await getMysqlPool();
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();
      const [itemRows] = await connection.query<(RowDataPacket & {
        id: string;
        seller_id: string;
        title: string;
        price_points: number;
        platform_fee_rate: string | number;
        status: string;
        preview_image_url: string;
        psd_url: string | null;
      })[]>(
        `SELECT id, seller_id, title, price_points, price_cents, platform_fee_rate, status, preview_image_url, psd_url
         FROM market_items
         WHERE id = ?
         FOR UPDATE`,
        [itemId]
      );
      const item = itemRows[0];
      if (!item || item.status !== 'approved') {
        throw new Error('该素材暂不可购买');
      }
      if (item.seller_id === buyerId) {
        throw new Error('不能购买自己上架的素材');
      }

      const [existingRows] = await connection.query<(RowDataPacket & { id: string })[]>(
        `SELECT id FROM market_purchases WHERE item_id = ? AND buyer_id = ? LIMIT 1`,
        [itemId, buyerId]
      );
      if (existingRows[0]) {
        throw new Error('你已购买过该素材');
      }

      const [accounts] = await connection.query<RowDataPacket[]>(
        'SELECT id, points FROM users WHERE id IN (?, ?) AND is_active = TRUE ORDER BY id FOR UPDATE', [buyerId, item.seller_id]
      );
      if (accounts.length !== 2) throw new Error('买家或卖家账号不可用');
      const list = item.price_cents == null ? marketDiamondPrice(Number(item.price_points)) : Number(item.price_cents);
      if (!Number.isSafeInteger(list) || list <= 0) throw new Error('素材价格异常');
      const feeRate = Number(item.platform_fee_rate);
      if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate > 100) throw new Error('素材分成异常');
      const sellerCents = list - Math.round(list * feeRate / 100);
      const purchaseId = randomUUID();
      const orderNumber = 'MKT' + purchaseId;
      const quote = await payDiamonds(connection, buyerId, orderNumber, 'market-buy', list, expectedCents);
      await postDiamonds(connection, item.seller_id, orderNumber, 'market-sale', sellerCents, 0, list);
      await connection.execute(
        `INSERT INTO market_purchases
         (id,item_id,buyer_id,seller_id,order_number,price_points,seller_points,platform_fee_points,buyer_remaining_points,seller_remaining_points)
         VALUES (?,?,?,?,?,0,0,0,?,?)`,
        [purchaseId,itemId,buyerId,item.seller_id,orderNumber,accounts.find(row => row.id === buyerId)!.points,
          accounts.find(row => row.id === item.seller_id)!.points]
      );
      await connection.commit();
      return { orderNumber, paidCents: quote.payable, sellerCents, subsidyCents: list - quote.payable };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async userCanDownload(itemId: string, userId: string) {
    const db = await getDb();
    const [ownedItem] = await db
      .select({ id: marketItems.id })
      .from(marketItems)
      .where(and(eq(marketItems.id, itemId), eq(marketItems.sellerId, userId)))
      .limit(1);
    if (ownedItem) return true;

    const pool = await getMysqlPool();
    const [rows] = await pool.query<(RowDataPacket & { id: string })[]>(
      `SELECT id FROM market_purchases WHERE item_id = ? AND buyer_id = ? LIMIT 1`,
      [itemId, userId]
    );
    return Boolean(rows[0]);
  }
}

export const marketManager = new MarketManager();
