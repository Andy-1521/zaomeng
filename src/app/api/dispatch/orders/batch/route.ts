import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2/promise';
import { galleryObjectTag, getAliyunOSSKeyFromUrl } from '@/lib/aliyunOSS';
import { getDispatchActor } from '@/lib/dispatchActor';
import { duplicateIndices, maxBatchSize } from '@/lib/dispatchBatch';
import { canAccessDispatchView } from '@/lib/dispatchPermissions';
import { orderFormats } from '@/lib/dispatchTemplates';
import { createPreviewBatch, listPreviewDispatchOrders } from '@/lib/localPreviewDispatchOrders';
import { getMysqlPool } from '@/storage/database/client';
import { dispatchOrderManager, normalizeDispatchOrderInput } from '@/storage/database/dispatchOrderManager';

type Photo = { id: string; imageUrl: string; originalUrl?: string };
const fail = (message: string, status = 400) => NextResponse.json({ message }, { status });

async function photosFor(userId: string, ids: string[], preview: boolean): Promise<Photo[]> {
  if (preview) {
    const { rows } = JSON.parse(await readFile('.cache/material-preview.json', 'utf8'));
    return rows.filter((row: Photo & { userId: string }) => row.userId === userId && ids.includes(row.id));
  }
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & Photo)[]>(
    'SELECT id, image_url imageUrl, original_url originalUrl FROM captured_images WHERE user_id=? AND id IN (?)', [userId, ids]);
  return rows;
}

async function previousSources(userId: string, preview: boolean) {
  if (preview) return new Set((await listPreviewDispatchOrders(userId) ?? []).filter(o => o.status !== 'cancelled').map(o => o.sourceImageUrl.split('?')[0]));
  const [rows] = await (await getMysqlPool()).query<RowDataPacket[]>(
    `SELECT SUBSTRING_INDEX(source_image_url,'?',1) url FROM dispatch_orders WHERE user_id=? AND status<>'cancelled'`, [userId]);
  return new Set<string>(rows.map(row => row.url));
}

export async function POST(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor) return fail('请先登录', 401);
    if (!canAccessDispatchView(actor, 'mine')) return fail('画师账号不能发布派单需求', 403);
    const body = await request.json().catch(() => null);
    const items = body?.items;
    if (!Array.isArray(items) || !items.length || items.length > maxBatchSize) return fail(`每批可提交 1 至 ${maxBatchSize} 张素材`);
    const ids = items.map(item => item?.id);
    if (new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !id || id.length > 100)) return fail('请重新选择图库素材');
    const preview = !!actor.preview;
    const photos = await photosFor(actor.id, ids, preview);
    const ordered = ids.map(id => photos.find(row => row.id === id));
    const urls = ordered.map(photo => photo?.imageUrl ?? '');
    if (urls.some(url => !url || url.length > 2000 || (!preview && !getAliyunOSSKeyFromUrl(url)))) return fail('部分素材不存在或已失效，请重新选择');
    if (body.action === 'check') {
      const prior = await previousSources(actor.id, preview);
      const tags = await Promise.all(urls.map((url,i) => preview ? ordered[i]?.originalUrl || url : galleryObjectTag(getAliyunOSSKeyFromUrl(url)!)));
      return NextResponse.json({ duplicates: duplicateIndices(tags), previous: urls.map(url => prior.has(url.split('?')[0])) });
    }
    if (body.action !== 'publish' || typeof body.requestId !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(body.requestId)
      || !orderFormats.includes(body.material) || !Number.isSafeInteger(body.total)
      || items.some(item => typeof item.repeat !== 'boolean' || typeof item.hollow !== 'boolean' || !Number.isSafeInteger(item.expectedCents))
      || items.reduce((sum, item) => sum + item.expectedCents, 0) !== body.total) return fail('请核对本批次的订单和实付金额');
    const inputs = items.map((item, i) => {
      const local = preview && /^\/[^/]/.test(urls[i]);
      const input = normalizeDispatchOrderInput({
        title: item.title, note: item.note, hollow: item.hollow, sourceImageUrl: local ? 'https://localhost'+urls[i] : urls[i],
        material: body.material, deliveryHours: body.deliveryHours, allowMarketListing: body.allowMarketListing,
      }, actor.id);
      return local ? {...input, sourceImageUrl:urls[i], sourceImageUrls:[urls[i]]} : input;
    });
    // Keep the batch ID and a fingerprint in the existing 50-character order number.
    const prefix = 'B'+body.requestId.replaceAll('-', '').toLowerCase()+'-';
    const digest = createHash('sha256').update(JSON.stringify([inputs, items.map(item => item.expectedCents)])).digest('hex').slice(0, 12);
    const orders = inputs.map((input, i) => ({input, repeat:items[i].repeat, expectedCents: items[i].expectedCents, requestId: prefix+String(i+1).padStart(2,'0')+digest}));
    if (preview) await createPreviewBatch(actor.id, prefix, orders);
    else await dispatchOrderManager.createBatch(actor.id, prefix, orders);
    return NextResponse.json({ success: true, count: orders.length, total: body.total });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/^(请|实付金额|钻石余额|交付时效|图片地址)/.test(message)) return fail(message);
    return fail('批量下单暂不可用，请稍后重试', 503);
  }
}
