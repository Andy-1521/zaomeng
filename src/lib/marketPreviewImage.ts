import { dispatchMarketCompositeKey, dispatchMarketFileKey } from './dispatchMarketFiles';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { getAliyunOSSKeyFromUrl, getAliyunOSSProcessedUrl, getAliyunOSSUrl, getAliyunOSSThumbnailUrlFromUrl } from '@/lib/aliyunOSS';
import { localUploadRoots } from '@/lib/localUploadStorage';
import { marketWatermarkVersion, type MarketPreviewKind } from '@/lib/marketPreviewImageUrl';
import { assertSafeRemoteImageUrl, downloadSafeRemoteImage, readLimitedResponseBuffer } from '@/lib/safeRemoteImage';

const historicalBuckets = new Set([
  'zaomengai-hk-20260527.oss-cn-hongkong.aliyuncs.com',
  'oss-pai-ka782xl0c1sqwpwipw-cn-shanghai.oss-cn-shanghai.aliyuncs.com',
]);
const MAX_EDGE = { image: 960, thumb: 256, layer: 360 };
const MAX_SOURCE_BYTES = 24 * 1024 * 1024;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const CACHE_TTL = 10 * 60_000;
const cached = new Map<string, { bytes: Buffer; expires: number }>();
let cacheBytes = 0;
const pending = new Map<string, Promise<Buffer>>();
const waiting: (() => void)[] = [];
const details: (() => void)[] = [];
let priorityRuns = 0;
let active = 0;

export class MarketPreviewBusyError extends Error {}

async function withRenderSlot(render: () => Promise<Buffer>, detail: boolean) {
  if (active < 4) active++;
  else await new Promise<void>((resolve) => (detail ? details : waiting).push(resolve));

  try {
    return await render();
  } finally {
    // Let opened previews overtake the grid without starving thumbnails.
    const prioritize = details.length > 0 && (!waiting.length || priorityRuns < 2);
    priorityRuns = prioritize ? priorityRuns + 1 : 0;
    const next = (prioritize ? details : waiting).shift();
    if (next) next();
    else active--;
  }
}

async function readLocalPreviewImage(pathname: string) {
  const parts = decodeURIComponent(pathname).replace(/^\/(?:api\/material-file\/)?/, '').split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\\\x00]/.test(part))) {
    throw new Error('预览路径无效');
  }
  const root = parts[0];
  if (root !== 'assets' && !localUploadRoots.has(root)) throw new Error('预览路径无效');
  const publicRoot = await realpath(path.join(process.cwd(), 'public'));
  const resolved = await realpath(path.join(publicRoot, ...parts));
  if (!resolved.startsWith(path.join(publicRoot, root) + path.sep)) throw new Error('预览路径无效');
  const file = await open(resolved, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > MAX_SOURCE_BYTES) throw new Error('预览文件无效');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function readMarketPreviewSource(source: string, edge: number | null, localPreview: boolean) {
  const compositeKey = dispatchMarketCompositeKey(source);
  if (compositeKey) {
    const { readReviewPsd } = await import('./dispatchReviewPsd');
    const image = await readReviewPsd(compositeKey, edge === null ? 'original' : 0);
    if (!Buffer.isBuffer(image)) throw new Error('交付图像读取失败');
    return image;
  }
  const deliveredKey = dispatchMarketFileKey(source);
  if (deliveredKey) {
    const limits = { maxBytes: MAX_SOURCE_BYTES, maxRedirects: 0, timeoutMs: 12_000 };
    if (edge !== null) {
      try {
        const url = await getAliyunOSSProcessedUrl(deliveredKey,
          `image/resize,m_lfit,w_${edge},h_${edge}/quality,q_78/format,webp`, 90);
        return (await downloadSafeRemoteImage(url, limits)).buffer;
      } catch { /* Some historical formats cannot be resized by OSS. */ }
    }
    return (await downloadSafeRemoteImage(await getAliyunOSSUrl(deliveredKey, 90), limits)).buffer;
  }
  if (source.startsWith('/') && !source.startsWith('//')) {
    return readLocalPreviewImage(source.split(/[?#]/, 1)[0]);
  }
  const url = new URL(source);
  if (url.username || url.password) throw new Error('预览来源无效');
  const appOrigin = process.env.NEXT_PUBLIC_SITE_URL;
  if ((appOrigin && url.origin === new URL(appOrigin).origin) ||
    (localPreview && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && /^https?:$/.test(url.protocol))) {
    return readLocalPreviewImage(url.pathname);
  }
  if (url.protocol !== 'https:' || url.port) throw new Error('预览来源无效');

  // Existing orders span the project's Shanghai and Hong Kong buckets.
  const key = getAliyunOSSKeyFromUrl(source);
  const signed = edge !== null
    ? await getAliyunOSSThumbnailUrlFromUrl(source, edge, 90)
    : key && await getAliyunOSSUrl(key, 90);
  if (!signed && !historicalBuckets.has(url.hostname)) throw new Error('预览来源无效');

  const image = await downloadSafeRemoteImage(signed || source, {
    maxBytes: MAX_SOURCE_BYTES,
    maxRedirects: 0,
    timeoutMs: 12_000,
  });
  return image.buffer;
}

const fileInfoCache = new Map<string, { width: number; height: number; ppi: number | null; color: string }>();
const readingInfo = new Map<string, ReturnType<typeof readInfo>>();

export async function getMarketFileInfo(source: string, version: string, local: boolean) {
  const key = JSON.stringify([source, version, local]);
  const cachedInfo = fileInfoCache.get(key);
  if (cachedInfo) return cachedInfo;
  const existing = readingInfo.get(key);
  if (existing) return existing;
  const request = readInfo(source,local,key).finally(()=>readingInfo.delete(key));
  readingInfo.set(key,request);
  return request;
}

// Some exported PNGs carry ~86 KB of text metadata before the first IDAT.
const HEADER_BYTES = 128 * 1024;

// The preview is resized, so its dimensions cannot describe the original. Only
// request the beginning of managed PNG/JPEG objects, not a second full image.
async function readOriginalMetadata(source: string, local: boolean) {
  const key = dispatchMarketFileKey(source) || (source.startsWith('https://') && getAliyunOSSKeyFromUrl(source));
  if (key && /\.(png|jpe?g)$/i.test(key)) {
    const url = await getAliyunOSSUrl(key, 90);
    await assertSafeRemoteImageUrl(url);
    const response = await fetch(url, {
      headers: { Range: `bytes=0-${HEADER_BYTES - 1}` }, cache: 'no-store',
      signal: AbortSignal.timeout(12_000), redirect: 'error',
    });
    if (response.status === 206 || response.status === 200) {
      return metadataFromRange(response, () => readMarketPreviewSource(source, null, local));
    }
    await response.body?.cancel();
    if (response.status !== 416) throw new Error('原图信息读取失败');
  }
  return sharp(await readMarketPreviewSource(source, null, local)).metadata();
}

export async function metadataFromRange(response: Response, original: () => Promise<Buffer>) {
  const partial = response.status === 206;
  const range = partial && /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
  const total = range ? Number(range[2]) : Number(response.headers.get('content-length'));
  if (!response.headers.get('content-type')?.toLowerCase().startsWith('image/') || total > MAX_SOURCE_BYTES) {
    await response.body?.cancel();
    throw new Error('原图格式或大小无效');
  }
  if (partial && (!range || Number(range[1]) >= total)) {
    await response.body?.cancel();
    return sharp(await original()).metadata();
  }
  const bytes = await readLimitedResponseBuffer(response, partial ? HEADER_BYTES : MAX_SOURCE_BYTES);
  if (range && bytes.length !== Number(range[1]) + 1) return sharp(await original()).metadata();
  if (!partial || bytes.length === total) return sharp(bytes).metadata();
  const info = await sharp(bytes).metadata().catch(() => null);
  if (info && (info.format === 'png' || info.format === 'jpeg')) return info;
  // Large ICC or EXIF blocks can push the image header past the first range.
  return sharp(await original()).metadata();
}

async function readInfo(source:string,local:boolean,key:string) {
  const info = await readOriginalMetadata(source,local);
  const space = info.space.toLowerCase();
  const color = ['srgb', 'rgb', 'rgb16', 'scrgb'].includes(space) ? 'RGB'
    : ['b-w', 'grey16'].includes(space) ? '灰度' : space.toUpperCase();
  const { width, height } = info.autoOrient;
  const result = { width, height, ppi: info.density || null, color };
  if (fileInfoCache.size >= 256) fileInfoCache.delete(fileInfoCache.keys().next().value!);
  fileInfoCache.set(key, result);
  return result;
}

type WatermarkStyle = 'market' | 'dispatch';

function watermark(width: number, height: number, style: WatermarkStyle) {
  const strokeOpacity = style === 'market' ? .12 : .17;
  const fillOpacity = style === 'market' ? .18 : .25;
  const size = Math.max(1, Math.min(26, width / 15, height / 5));
  const stepX = Math.ceil(size * 8.6);
  const stepY = Math.ceil(size * 4.8);
  const x = width / 2 - stepX / 2;
  const y = height / 2 - stepY / 2;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <defs><pattern id="mark" patternUnits="userSpaceOnUse" x="${x}" y="${y}" width="${stepX}" height="${stepY}">
      <g transform="translate(${stepX / 2} ${stepY / 2}) rotate(-22)" text-anchor="middle" font-family="DejaVu Sans,Arial,sans-serif" font-size="${size}" font-weight="bold">
        <text y="${size * .34}" stroke="#111" stroke-opacity="${strokeOpacity}" stroke-width="${size * .1}" stroke-linejoin="round" fill="none">ZAOMENG AI</text>
        <text y="${size * .34}" fill="white" fill-opacity="${fillOpacity}">ZAOMENG AI</text>
      </g>
    </pattern></defs>
    <rect width="100%" height="100%" fill="url(#mark)"/>
  </svg>`);
}

export async function renderMarketPreviewImage(source: Buffer, kind: MarketPreviewKind, mark: WatermarkStyle | false = kind === 'image' ? 'market' : false) {
  const pipeline = sharp(source, { limitInputPixels: 64 * 1024 * 1024 });
  const { format } = await pipeline.metadata();
  if (!format || !['jpeg', 'png', 'webp', 'gif', 'heif', 'tiff'].includes(format)) throw new Error('预览文件无效');
  const edge = MAX_EDGE[kind];
  const resized = pipeline.rotate()
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb');
  if (!mark) return resized.webp({ quality: 78, effort: 3 }).toBuffer();
  const { data, info } = await resized.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
    .composite([{ input: watermark(info.width, info.height, mark) }])
    .webp({ quality: 80, effort: 3 }).toBuffer();
}

export function getMarketPreviewImage(source: string, kind: MarketPreviewKind, version: string, localPreview: boolean, original?: string, mark: WatermarkStyle | false = kind === 'image' ? 'market' : false) {
  const key = JSON.stringify([source, kind, version, localPreview, original, mark, mark === 'market' ? marketWatermarkVersion : null]);
  return cachedPreviewImage(key, async () => {
    async function render(url: string) {
      return renderMarketPreviewImage(await readMarketPreviewSource(url, MAX_EDGE[kind], localPreview), kind, mark);
    }
    return render(source).catch((error) => {
      if (!original || original === source || kind === 'layer') throw error;
      return render(original);
    });
  }, kind === 'image');
}

export function cachedPreviewImage(key: string, render: () => Promise<Buffer>, detail = false) {
  const entry = cached.get(key);
  if (entry) {
    cached.delete(key);
    if (entry.expires > Date.now()) {
      cached.set(key, entry);
      return Promise.resolve(entry.bytes);
    }
    cacheBytes -= entry.bytes.byteLength;
  }
  const rendering = pending.get(key);
  if (rendering) return rendering;
  if (pending.size >= (detail ? 50 : 48)) throw new MarketPreviewBusyError();

  const result = withRenderSlot(render, detail).then(bytes => {
    cached.set(key, { bytes, expires: Date.now() + CACHE_TTL });
    cacheBytes += bytes.byteLength;
    while (cacheBytes > MAX_CACHE_BYTES || cached.size > 256) {
      const oldest = cached.entries().next().value;
      if (!oldest) break;
      cached.delete(oldest[0]);
      cacheBytes -= oldest[1].bytes.byteLength;
    }
    return bytes;
  }).finally(() => pending.delete(key));
  pending.set(key, result);
  return result;
}
