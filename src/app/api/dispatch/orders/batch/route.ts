import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2/promise';
import { assertAliyunOSSObjectExists, galleryObjectTag, getAliyunOSSKeyFromUrl } from '@/lib/aliyunOSS';
import { getDispatchActor } from '@/lib/dispatchActor';
import { duplicateIndices, maxBatchSize } from '@/lib/dispatchBatch';
import { canAccessDispatchView } from '@/lib/dispatchPermissions';
import { normalizeMaterialTemplate, orderFormats } from '@/lib/dispatchTemplates';
import { createPreviewBatch, listPreviewDispatchOrders } from '@/lib/localPreviewDispatchOrders';
import { getMysqlPool } from '@/storage/database/client';
import { dispatchOrderManager, normalizeDispatchOrderInput } from '@/storage/database/dispatchOrderManager';

type Photo = { id: string; imageUrl: string; originalUrl?: string };
const fail = (message: string, status = 400) => NextResponse.json({ message }, { status });

async function photosFor(userId: string, ids: string[], preview: boolean): Promise<Photo[]> {
  if (preview) {
    const { rows } = JSON.parse(await readFile('.cache/material-preview.json', 'utf8'));
    return rows.filter((row: Photo & { userId: string }) => row.userId === userId);
  }
  const [rows] = await (await getMysqlPool()).query<(RowDataPacket & Photo)[]>(
    'SELECT id, image_url imageUrl, original_url originalUrl FROM captured_images WHERE user_id=? AND id IN (?)', [userId, ids]);
  return rows;
}

async function previousSources(userId: string, preview: boolean) {
  if (preview) return new Set((await listPreviewDispatchOrders(userId) ?? []).filter(o => o.status !== 'cancelled').map(o => o.sourceImageUrl.split('?')[0]));
  const [rows] = await (await getMysqlPool()).query<RowDataPacket[]>(
    `SELECT SUBSTRING_INDEX(source_image_url,'?',1) url FROM dispatch_orders WHERE user_id=? AND status<>'cancelled' ORDER BY created_at DESC`, [userId]);
  return new Set<string>(rows.map(row => row.url));
}

// Only compare this buyer's active orders. Bound cold OSS lookups on large histories.
const recentTags = new Map<string, {tag: string; until: number}>();
async function checkHistory(prior: Set<string>, urls: string[], tags: string[], previewPhotos?: Photo[]) {
  const byUrl = new Map(urls.map((url,i) => [url.split('?')[0], tags[i]]));
  for (const photo of previewPhotos ?? []) byUrl.set(photo.imageUrl.split('?')[0], photo.originalUrl || photo.imageUrl);
  const matches = new Set<string>();
  const pending: string[] = [];
  let partial = false;
  for (const url of prior) {
    const direct = byUrl.get(url);
    if (direct) { matches.add(direct); continue; }
    if (previewPhotos) continue;
    const key = getAliyunOSSKeyFromUrl(url);
    if (!key) { partial = true; continue; }
    const cached = recentTags.get(key);
    if (cached && cached.until > Date.now()) matches.add(cached.tag);
    else pending.push(key);
  }
  const deadline = Date.now() + 4000;
  let next = 0;
  async function compare() {
    while (next < Math.min(pending.length, 100) && Date.now() < deadline && !tags.every(tag => matches.has(tag))) {
      const key = pending[next++];
      try {
        const tag = await galleryObjectTag(key, 1500);
        matches.add(tag);
        if (recentTags.size >= 2048) recentTags.delete(recentTags.keys().next().value!);
        recentTags.set(key, {tag, until: Date.now()+300000});
      } catch { partial = true; }
    }
  }
  await Promise.all(Array.from({length:6}, compare));
  const previous = tags.map(tag => matches.has(tag));
  return {previous, ...((partial || next < pending.length) && previous.includes(false) ? {historyIncomplete:true} : {})};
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
      return NextResponse.json({ duplicates: duplicateIndices(tags), ...await checkHistory(prior, urls, tags, preview ? photos : undefined) });
    }
    if (body.action !== 'publish' || typeof body.requestId !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(body.requestId)
      || !(orderFormats.includes(body.material) || body.material === '自定义') || !Number.isSafeInteger(body.total)
      || items.some(item => typeof item.repeat !== 'boolean' || typeof item.hollow !== 'boolean' || !Number.isSafeInteger(item.expectedCents))
      || items.reduce((sum, item) => sum + item.expectedCents, 0) !== body.total) return fail('请核对本批次的订单和实付金额');
    const custom = body.material === '自定义';
    const template = normalizeMaterialTemplate(body.material,body.materialTemplate,actor.id);
    const uploaded = template && 'key' in template ? template : undefined;
    if (custom && !uploaded) return fail('请为本批次上传自定义 PSD');
    if (!template || 'none' in template || (!custom && uploaded)) return fail('请重新核对本批次的模板选择');
    if (uploaded && !preview) {
      try { await assertAliyunOSSObjectExists(uploaded.key); }
      catch { return fail('请重新上传可读取的 PSD 模板'); }
    }
    const inputs = items.map((item, i) => {
      const local = preview && /^\/[^/]/.test(urls[i]);
      const input = normalizeDispatchOrderInput({
        title: item.title, note: item.note, hollow: item.hollow, sourceImageUrl: local ? 'https://localhost'+urls[i] : urls[i],
        material: body.material, materialTemplate:template, customMaterial:uploaded?.name.slice(0,60),
        deliveryHours: body.deliveryHours, allowMarketListing: body.allowMarketListing,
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
