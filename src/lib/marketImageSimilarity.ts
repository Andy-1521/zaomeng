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

type PatternView = { global: Float32Array; regions: Float32Array[] };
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

async function describe(view: sharp.Sharp): Promise<PatternView> {
  const pixels = await view.flatten({ background: '#fff' }).toColourspace('srgb')
    .removeAlpha().resize(EDGE, EDGE, { fit: 'fill' }).raw().toBuffer();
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
  return { global: normalize(tokens.slice(0, DIMENSIONS)), regions: summarizeRegions(tokens) };
}

export function describeMarketArtwork(input: Buffer) {
  return describe(sharp(input).rotate());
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

export async function describeProductPhoto(input: Buffer) {
  // Keep the full photo for off-centre cases. The tighter views reduce the
  // influence of the hand, camera cutout and product-page background.
  const photo = await preparePhoto(input);
  return [
    await describe(sharp(photo.data)),
    await describeCrop(photo, 0.18, 0.07, 0.64, 0.86),
    await describeCrop(photo, 0.20, 0.31, 0.60, 0.64),
  ];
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
