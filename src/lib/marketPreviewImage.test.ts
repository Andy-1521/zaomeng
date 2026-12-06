import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { GET } from '@/app/api/market/preview/route';
import { renderMarketPreviewImage } from '@/lib/marketPreviewImage';
import { marketPreviewImageUrl } from '@/lib/marketPreviewImageUrl';
import { createAuthCookieValue } from '@/lib/serverAuth';
import { marketManager, userManager } from '@/storage/database';

test('only whole-image previews carry visible marks; thumbnails and layer previews are bounded and clean', async () => {
  const source = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#353535' } }).png().toBuffer();
  for (const kind of ['thumb', 'image', 'layer'] as const) {
    const out = await renderMarketPreviewImage(source, kind);
    assert.equal((await sharp(out).metadata()).format, 'webp');
    const { data, info } = await sharp(out).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.width, kind === 'image' ? 960 : kind === 'thumb' ? 256 : 360);
    assert.equal(info.height, info.width * .75);
    const markedPixels = [0, 0, 0, 0];
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        if (data[(y * info.width + x) * info.channels] > 90) {
          markedPixels[(y >= info.height / 2 ? 2 : 0) + (x >= info.width / 2 ? 1 : 0)]++;
        }
      }
    }
    assert.ok(markedPixels.every((count) => kind === 'image' ? count > 100 : count === 0));
  }
});

test('public market marks remain visible but lighter than dispatch protection on light and dark artwork', async () => {
  for (const background of ['#353535', '#eeeeee']) {
    const source = await sharp({ create: { width: 400, height: 600, channels: 3, background } }).png().toBuffer();
    const [clean, market, dispatch] = await Promise.all(([false, 'market', 'dispatch'] as const).map(async (mark) =>
      sharp(await renderMarketPreviewImage(source, 'image', mark)).removeAlpha().raw().toBuffer()));
    function averageDifference(data: Buffer) {
      return data.reduce((sum, channel, i) => sum + Math.abs(channel - clean[i]), 0) / data.length;
    }
    const ratio = averageDifference(market) / averageDifference(dispatch);
    assert.ok(ratio > .45 && ratio < .8, `market/dispatch pixel difference: ${ratio}`);
  }
});

test('the preview route rechecks listing and PSD access even when a derivative is cached', async (t) => {
  let status = 'approved';
  const sample = '/assets/market-hero/thumbs/dev-market-01.webp';
  t.mock.method(marketManager, 'getItemById', async (id: string, userId: string | null) => ({
    id, status, sellerId: 'owner', purchased: userId === 'buyer', previewImageUrl: sample,
    sourceImageUrl: sample, thumbnailUrl: '/assets/market-hero/missing-thumb.webp',
    psdUrl: 'fixture.psd', psdLayers: [{ previewUrl: sample }], updatedAt: 'fixture',
  }));
  t.mock.method(userManager, 'getUserById', async (id: string) => ({ isAdmin: id === 'admin' }));
  function request(kind: 'thumb' | 'image' | 'layer', user?: string, index = 0, etag?: string) {
    const req = new NextRequest(new URL(marketPreviewImageUrl('fixture', kind, index), 'http://localhost'));
    if (etag) req.headers.set('If-None-Match', etag);
    if (user) req.cookies.set('user', createAuthCookieValue({ id: user }));
    return GET(req);
  }

  const approved = await request('image');
  assert.equal(approved.status, 200);
  assert.equal(approved.headers.get('Content-Type'), 'image/webp');
  const source = await sharp('public' + sample).metadata();
  const publicBytes = Buffer.from(await approved.arrayBuffer());
  const sourceBytes = await readFile('public' + sample);
  assert.deepEqual(publicBytes, await renderMarketPreviewImage(sourceBytes, 'image', 'market'));
  for (const role of ['owner', 'buyer']) {
    const entitled = await request('image', role);
    assert.deepEqual(Buffer.from(await entitled.arrayBuffer()), await renderMarketPreviewImage(sourceBytes, 'image', false));
  }
  assert.deepEqual(Buffer.from(await (await request('image')).arrayBuffer()), publicBytes);
  const output = await sharp(publicBytes).metadata();
  assert.equal(output.height, source.height);
  assert.ok(output.height! <= 960);
  const thumbnail = await request('thumb');
  assert.equal(thumbnail.status, 200);
  const etag = thumbnail.headers.get('etag');
  assert.ok(etag);
  assert.equal((await request('thumb', undefined, 0, etag)).status, 304);
  assert.equal((await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata()).height, 256);
  assert.equal((await request('layer')).status, 401);
  assert.equal((await request('layer', 'member')).status, 200);
  assert.equal((await request('layer', 'member', 1)).status, 404);
  status = 'delisted';
  assert.equal((await request('thumb', undefined, 0, etag)).status, 404);
  assert.equal((await request('image')).status, 404);
  assert.equal((await request('image', 'member')).status, 404);
  for (const role of ['owner', 'buyer', 'admin']) {
    const response = await request('layer', role);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Cache-Control') || '', /no-store/);
  }
});
