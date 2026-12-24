import path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';
import sharp from 'sharp';

const EDGE = 224;
const PATCH_SIZE = 14;
const PATCH_GRID = EDGE / PATCH_SIZE;
const REGION_SIZE = 4;
const DIMENSIONS = 384;
const CHANNEL_MEAN = [0.485, 0.456, 0.406];
const CHANNEL_STD = [0.229, 0.224, 0.225];
const MODEL = path.join(process.cwd(), 'models/market/dinov2-small-int8.onnx');

type Tone = [number, number, number];
type PatternView = { global: Float32Array; regions: Float32Array[]; tone?: Tone };
let session: Promise<InferenceSession> | undefined;

function loadModel() {
  session ??= InferenceSession.create(MODEL, {
    executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1,
  }).catch((error) => {
    session = undefined;
    throw error;
  });
  return session;
}

function normalize(vector: Float32Array) {
  const length = Math.hypot(...vector) || 1;
  return vector.map(value => value / length);
}

function summarizeRegions(tokens: Float32Array) {
  const regions: Float32Array[] = [];
  for (let top = 0; top < PATCH_GRID; top += REGION_SIZE) {
    for (let left = 0; left < PATCH_GRID; left += REGION_SIZE) {
      const pooled = new Float32Array(DIMENSIONS);
      for (let y = top; y < top + REGION_SIZE; y++) {
        for (let x = left; x < left + REGION_SIZE; x++) {
          // The first token represents the whole image.
          const offset = (1 + y * PATCH_GRID + x) * DIMENSIONS;
          for (let k = 0; k < DIMENSIONS; k++) pooled[k] += tokens[offset + k];
        }
      }
      regions.push(normalize(pooled));
    }
  }
  return regions;
}

function rgbPixels(view: sharp.Sharp) {
  return view.flatten({ background: '#fff' }).toColourspace('srgb')
    .removeAlpha().resize(EDGE, EDGE, { fit: 'fill' }).raw().toBuffer();
}

function averageTone(pixels: Buffer, firstRow: number): Tone {
  const sum: Tone = [0, 0, 0];
  const start = firstRow * EDGE * 3;
  for (let i = start; i < pixels.length; i += 3) {
    sum[0] += pixels[i]; sum[1] += pixels[i + 1]; sum[2] += pixels[i + 2];
  }
  const count = (pixels.length - start) / 3;
  return [sum[0] / count, sum[1] / count, sum[2] / count];
}

// Skip the camera band when comparing the colour of the printed area.
const PRINT_START = Math.floor(EDGE / 3);
export async function describeArtworkTone(input: Buffer) {
  return averageTone(await rgbPixels(sharp(input).rotate()), PRINT_START);
}

async function describe(view: sharp.Sharp, toneStart?: number): Promise<PatternView> {
  const pixels = await rgbPixels(view);
  const area = EDGE * EDGE;
  const channels = new Float32Array(3 * area);
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < area; i++) {
      channels[c * area + i] = (pixels[3 * i + c] / 255 - CHANNEL_MEAN[c]) / CHANNEL_STD[c];
    }
  }
  const model = await loadModel();
  const outputs = await model.run({ pixel_values: new Tensor('float32', channels, [1, 3, EDGE, EDGE]) }, ['last_hidden_state']);
  const tokens = outputs.last_hidden_state.data as Float32Array;
  const result: PatternView = { global: normalize(tokens.slice(0, DIMENSIONS)), regions: summarizeRegions(tokens) };
  if (toneStart !== undefined) result.tone = averageTone(pixels, toneStart);
  return result;
}

export function describeMarketArtwork(input: Buffer) {
  return describe(sharp(input).rotate(), PRINT_START);
}

function preparePhoto(input: Buffer) {
  return sharp(input).rotate().resize(640, 640, { fit: 'inside', withoutEnlargement: true })
    .png().toBuffer({ resolveWithObject: true });
}

function describeCrop(photo: Awaited<ReturnType<typeof preparePhoto>>, x: number, y: number, w: number, h: number) {
  const { data, info } = photo;
  return describe(sharp(data).extract({
    left: Math.floor(info.width * x), top: Math.floor(info.height * y),
    width: Math.max(1, Math.floor(info.width * w)), height: Math.max(1, Math.floor(info.height * h)),
  }));
}

export async function describePrintCenter(input: Buffer) {
  // Stay below the camera cutout and inside the case edges on typical product photos.
  return describeCrop(await preparePhoto(input), 0.34, 0.40, 0.32, 0.45);
}

// A pale gradient may have almost no keypoints. Look for a smooth patch inside
// the case in all four orientations, excluding hands, camera edges and flat white.
async function smoothPrint(photo: Buffer) {
  const side = 320, size = side / 4;
  const pixels = await sharp(photo).resize(side, side, { fit: 'fill' }).flatten({ background: '#fff' })
    .toColourspace('srgb').removeAlpha().raw().toBuffer();
  const light = (i: number) => (pixels[i] + 2 * pixels[i+1] + pixels[i+2]) / 4;
  let best: { left: number; top: number; angle: number; variation: number } | undefined;
  for (const angle of [0, 90, 180, 270]) {
    for (const offset of [-0.1, 0, 0.1]) {
      const x = angle === 90 ? 0.7 : angle === 270 ? 0.3 : 0.5 + offset;
      const y = angle === 0 ? 0.7 : angle === 180 ? 0.3 : 0.5 + offset;
      const left = Math.round(side * x) - size / 2, top = Math.round(side * y) - size / 2;
      let total = 0, variation = 0;
      for (let row = 1; row < size; row++) {
        for (let col = 1; col < size; col++) {
          const i = ((top + row) * side + left + col) * 3;
          const l = light(i);
          total += l;
          variation += Math.abs(l - light(i - 3)) + Math.abs(l - light(i - side * 3));
        }
      }
      const count = (size - 1) ** 2;
      if (total / count < 150 || variation / count > 5 || variation / count < 1) continue;
      if (!best || variation < best.variation) best = { left, top, angle, variation };
    }
  }
  if (!best) return;
  const { left, top, angle } = best;
  // Materialize the patch before rotation so the coordinates stay in photo space.
  const patch = await sharp(pixels, { raw: { width: side, height: side, channels: 3 } })
    .extract({ left, top, width: size, height: size }).raw().toBuffer();
  return describe(sharp(patch, { raw: { width: size, height: size, channels: 3 } }).rotate(angle), 0);
}

export async function describeProductPhoto(input: Buffer) {
  // Keep the full photo for off-centre cases. The tighter views reduce the
  // influence of the hand, camera cutout and product-page background.
  const photo = await preparePhoto(input);
  const views = [
    await describe(sharp(photo.data)),
    await describeCrop(photo, 0.18, 0.07, 0.64, 0.86),
    await describeCrop(photo, 0.20, 0.31, 0.60, 0.64),
  ];
  const smooth = await smoothPrint(photo.data);
  if (smooth) views.push(smooth);
  return views;
}

export const SPARSE_PRINT_POINTS = 64;

export function scoreSmoothPrint(view: PatternView, artwork: PatternView) {
  if (!view.tone || !artwork.tone) return 0;
  const [r, g, b] = view.tone, [ar, ag, ab] = artwork.tone;
  // Chroma differences discount small changes in lighting. Colour alone
  // cannot promote an unrelated design or award geometric match votes.
  const distance = Math.hypot((r - g) - (ar - ag), (b - g) - (ab - ag), (g - ag) / 2);
  const appearance = scoreMarketArtwork([view], artwork);
  return appearance < 0.45 ? 0 : 0.65 * appearance + 0.35 * Math.max(0, 1 - distance / 60);
}

function dot(a: Float32Array, b: Float32Array) {
  let similarity = 0;
  for (let i = 0; i < DIMENSIONS; i++) similarity += a[i] * b[i];
  return similarity;
}

export function scoreMarketGlobal(views: PatternView[], global: Float32Array) {
  return Math.max(0, ...views.map(view => dot(view.global, global)));
}

// Normalized vectors within squared distance 0.2 have cosine similarity >= 0.9.
// This only schedules comparisons. Near copies must never inherit another print's votes.
export function nearCopy(a: Float32Array, b: Float32Array) {
  let distance = 0;
  for (let i = 0; i < DIMENSIONS; i++) {
    distance += (a[i] - b[i]) ** 2;
    if (distance > 0.2) return false;
  }
  return true;
}

export function distinctFirst<T extends { global: Float32Array }>(
  ordered: T[], limit: number, onCopy?: (first: T, copy: T) => void,
) {
  const first: T[] = [], rest: T[] = [];
  for (const row of ordered) {
    if (first.length === limit) {
      rest.push(row);
      continue;
    }
    const representative = first.find(other => nearCopy(row.global, other.global));
    if (representative) {
      onCopy?.(representative, row);
      rest.push(row);
    } else first.push(row);
  }
  return first.concat(rest);
}

// Keep a tight crop from displacing the whole-photo matches. Use the last
// few places for distinct crop hits, without dropping rows from pagination.
export function reservePrintDetails<T extends { global: Float32Array; centerScore: number }>(ordered:T[], limit:number) {
  if (ordered.length <= limit) return ordered;
  const slots = Math.min(16, Math.floor(limit / 3));
  const byDetail = [...ordered].sort((a,b) => b.centerScore - a.centerScore);
  const strongest = new Set(distinctFirst(byDetail,slots).slice(0,slots));
  const rest = ordered.slice(limit - slots);
  return ordered.slice(0,limit - slots).concat(rest.filter(row => strongest.has(row)),rest.filter(row => !strongest.has(row)));
}

export function scorePrintDetail(views: PatternView[], artwork: PatternView) {
  // Compare the central four cells of the lower case view, away from the camera and hand.
  const lower = views[2];
  return [5, 6, 9, 10].reduce((sum, i) =>
    sum + Math.max(...artwork.regions.map(region => dot(lower.regions[i], region))), 0) / 4;
}

export function scoreMarketArtwork(views: PatternView[], artwork: PatternView) {
  let best = 0;
  for (const view of views) {
    // Occlusion can hide part of the print. Use the best-supported half
    // of the artwork regions, alongside the whole-view descriptor.
    const matches = artwork.regions.map(region => Math.max(...view.regions.map(other => dot(region, other))));
    matches.sort((a, b) => b - a);
    const count = matches.length / 2;
    const partial = matches.slice(0, count).reduce((sum, value) => sum + value, 0) / count;
    best = Math.max(best, 0.45 * dot(view.global, artwork.global) + 0.55 * partial);
  }
  return Math.min(1, best);
}
