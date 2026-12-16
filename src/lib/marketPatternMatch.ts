import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import sharp from 'sharp';
import type { CV, Feature2D } from '@techstark/opencv-js';

// The Node build exposes KAZE after its WebAssembly runtime has initialized.
type Runtime = CV & { KAZE: new (extended: boolean, upright: boolean, threshold: number) => Feature2D };
type Point = { x: number; y: number };
type Pair = { photo: Point; artwork: Point; ratio: number };
type Landmarks = { points: Point[]; descriptors: Float32Array; columns: number; width: number; height: number };
let runtime: Promise<Runtime> | undefined;

function loadRuntime() {
  // Webpack unwraps the external package's Promise and drops the dynamic import's default.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  runtime ??= Promise.resolve(require('@techstark/opencv-js') as Promise<Runtime>);
  return runtime;
}

export async function describePrint(input: Buffer, kind: 'photo' | 'artwork'): Promise<Landmarks> {
  const cv = await loadRuntime();
  const edge = kind === 'photo' ? 760 : 440;
  const { data, info } = await sharp(input).rotate().flatten({ background: '#fff' })
    .resize(edge, edge, { fit: 'inside' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const image = cv.matFromArray(info.height, info.width, cv.CV_8UC1, data);
  const mask = new cv.Mat();
  const keys = new cv.KeyPointVector();
  const matrix = new cv.Mat();
  const detector = new cv.KAZE(false, false, 0.0005);
  try {
    detector.detectAndCompute(image, mask, keys, matrix);
    const indices = Array.from({ length: keys.size() }, (_, i) => ({ i, key: keys.get(i) }));
    const limit = kind === 'photo' ? 1800 : 640;
    if (indices.length > limit) {
      indices.sort((a, b) => b.key.response - a.key.response);
      indices.length = limit;
    }
    const descriptors = new Float32Array(indices.length * matrix.cols);
    const points = indices.map(({ i, key }, j) => {
      descriptors.set(matrix.data32F.subarray(i * matrix.cols, (i + 1) * matrix.cols), j * matrix.cols);
      return key.pt as Point;
    });
    return { points, descriptors, columns: matrix.cols, width: info.width, height: info.height };
  } finally {
    detector.delete(); matrix.delete(); keys.delete(); mask.delete(); image.delete();
  }
}

// An e-commerce photo may show two small cases side by side or stacked.
async function* printRegions(input: Buffer) {
  const { data, info } = await sharp(input).rotate().resize(1100, 1100, { fit: 'inside', withoutEnlargement: true })
    .png().toBuffer({ resolveWithObject: true });
  const width = Math.ceil(info.width * 0.6);
  const height = Math.ceil(info.height * 0.6);
  const regions = [
    { left: 0, top: 0, width: info.width, height },
    { left: 0, top: info.height - height, width: info.width, height },
    { left: 0, top: 0, width, height: info.height },
    { left: info.width - width, top: 0, width, height: info.height },
  ];
  for (const region of regions) {
    const crop = await sharp(data).extract(region).png().toBuffer();
    yield await describePrint(crop, 'photo');
  }
}

export async function describePrintRegions(input: Buffer) {
  const prints = [];
  for await (const print of printRegions(input)) prints.push(print);
  return prints;
}

// Look for several distinct print details that move together under rotation,
// translation and scale. A single camera cutout or a shared colour is insufficient.
function consistentPoints(pairs: Pair[], artwork: Landmarks) {
  let best = 0;
  for (let i = 0; i < pairs.length; i++) {
    const a = pairs[i];
    for (const b of pairs.slice(i + 1)) {
      const dx = b.photo.x - a.photo.x;
      const dy = b.photo.y - a.photo.y;
      const distance = dx * dx + dy * dy;
      if (distance < 25 ** 2) continue;
      const ex = b.artwork.x - a.artwork.x;
      const ey = b.artwork.y - a.artwork.y;
      const u = (dx * ex + dy * ey) / distance;
      const v = (dx * ey - dy * ex) / distance;
      if (u * u + v * v < 0.01 || u * u + v * v > 100) continue;
      let votes = 0;
      let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
      for (const pair of pairs) {
        const x = pair.photo.x - a.photo.x;
        const y = pair.photo.y - a.photo.y;
        const errX = u * x - v * y + a.artwork.x - pair.artwork.x;
        const errY = v * x + u * y + a.artwork.y - pair.artwork.y;
        if (errX * errX + errY * errY > 36) continue;
        votes++;
        left = Math.min(left, pair.artwork.x); right = Math.max(right, pair.artwork.x);
        top = Math.min(top, pair.artwork.y); bottom = Math.max(bottom, pair.artwork.y);
      }
      if (right - left >= artwork.width * 0.12 && bottom - top >= artwork.height * 0.12) best = Math.max(best, votes);
    }
  }
  return best;
}

export async function printMatchSupport(photo: Landmarks, artwork: Landmarks) {
  if (photo.points.length < 8 || artwork.points.length < 8) return 0;
  const cv = await loadRuntime();
  const q = cv.matFromArray(photo.points.length, photo.columns, cv.CV_32F, photo.descriptors);
  const a = cv.matFromArray(artwork.points.length, artwork.columns, cv.CV_32F, artwork.descriptors);
  const matcher = new cv.BFMatcher(cv.NORM_L2, false);
  const matches = new cv.DMatchVectorVector();
  try {
    matcher.knnMatch(q, a, matches, 2);
    const unique = new Map<number, Pair>();
    for (let i = 0; i < matches.size(); i++) {
      const neighbors = matches.get(i);
      try {
        if (neighbors.size() < 2) continue;
        const first = neighbors.get(0);
        const second = neighbors.get(1);
        if (first.distance >= second.distance * 0.78) continue;
        const ratio = first.distance / second.distance;
        const previous = unique.get(first.trainIdx);
        if (!previous || ratio < previous.ratio) {
          unique.set(first.trainIdx, { photo: photo.points[first.queryIdx], artwork: artwork.points[first.trainIdx], ratio });
        }
      } finally {
        neighbors.delete();
      }
    }
    const pairs = [...unique.values()].sort((a, b) => a.ratio - b.ratio).slice(0, 64);
    return pairs.length >= 8 ? consistentPoints(pairs, artwork) : 0;
  } finally {
    matches.delete(); matcher.delete(); a.delete(); q.delete();
  }
}

export const MIN_PRINT_SUPPORT = 8;
export const STRONG_PRINT_SUPPORT = 24;
export const MAX_PRINT_CANDIDATES = 48;
export const MAX_PRINT_ALTERNATIVES = 4;

export async function verifyMarketPatterns(
  photo: Buffer, candidates: Landmarks[], acceptWeak?: (index: number) => Promise<boolean>,
  alternatives?: (nearMisses: number[]) => Promise<Landmarks[]>,
): Promise<number[]> {
  const scores = Array<number>(candidates.length).fill(0);
  const limit = Math.min(candidates.length, MAX_PRINT_CANDIDATES);
  if (!candidates.slice(0, limit).some(print => print.points.length >= MIN_PRINT_SUPPORT)) return scores;

  // The OpenCV matcher runs synchronously. Give other requests a turn between pairs.
  let comparisons = 0;
  async function compare(view: Landmarks, index: number, print = candidates[index]) {
    if (comparisons && comparisons % 2 === 0) await yieldToEventLoop();
    comparisons++;
    const votes = await printMatchSupport(view, print);
    if (votes >= MIN_PRINT_SUPPORT && votes < STRONG_PRINT_SUPPORT && acceptWeak && !await acceptWeak(index)) return 0;
    return votes;
  }

  // Finish each batch before stopping so different editions can match together.
  const query = await describePrint(photo, 'photo');
  let best = 0;
  for (let i = 0; i < limit; i++) {
    scores[i] = await compare(query, i);
    best = Math.max(best, scores[i]);
    if (i + 1 === 8 && best >= STRONG_PRINT_SUPPORT) return scores;
    if (i + 1 === 32 && best >= MIN_PRINT_SUPPORT) return scores;
  }
  if (best >= MIN_PRINT_SUPPORT) return scores;

  // Re-encoding can erase fine print details. Check a few alternate editions of
  // near misses with the same query and threshold before trying expensive crops.
  if (alternatives && best >= MIN_PRINT_SUPPORT - 2) {
    const near = scores.flatMap((votes, i) => votes >= MIN_PRINT_SUPPORT - 2 ? [i] : []);
    const extra = await alternatives(near);
    for (const print of extra.slice(0, MAX_PRINT_ALTERNATIVES)) {
      const votes = await compare(query, scores.length, print);
      scores.push(votes);
      best = Math.max(best, votes);
    }
    if (best >= MIN_PRINT_SUPPORT) return scores;
  }

  // Compute each crop once, only while some eligible prints still need it.
  const remaining = new Set<number>();
  for (let i = 0; i < Math.min(limit, 16); i++) {
    if (candidates[i].points.length >= MIN_PRINT_SUPPORT) remaining.add(i);
  }
  if (!remaining.size) return scores;
  for await (const region of printRegions(photo)) {
    for (const i of remaining) {
      const support = await compare(region, i);
      if (support >= MIN_PRINT_SUPPORT) {
        scores[i] = support;
        remaining.delete(i);
      }
    }
    if (!remaining.size) break;
  }
  return scores;
}
