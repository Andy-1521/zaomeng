import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deserialize, serialize } from 'node:v8';
import type { MarketSearchSource } from '@/storage/database/marketManager';
import { marketFeatureDirectory, marketGlobalIndexName } from './marketFeatureDirectory';
import { describeArtworkTone, describeMarketArtwork, SPARSE_PRINT_POINTS } from './marketImageSimilarity';
import { describePrint } from './marketPatternMatch';
import { readMarketPreviewSource } from './marketPreviewImage';

export type Feature = {
  appearance: Awaited<ReturnType<typeof describeMarketArtwork>>;
  print: Awaited<ReturnType<typeof describePrint>>;
};
type CachedFeature = { feature: Feature; fingerprint: string };
type FeatureRead = (CachedFeature | { feature: null; fingerprint: null }) & { cold: boolean };

export const MAX_GLOBALS = 16_384; // 24 MiB of 384-dimensional vectors.
const ADMIT_EVERY = 32;
const MAX_FEATURE_BYTES = 48 * 1024 * 1024;
type Vector = { global: Float32Array; fingerprint: string };
type GlobalIndex = Map<string, Vector & { stamp: string }>;
const globals = new Map<string, Vector>();
let snapshot: { dir: string; stamp: string | null; data: GlobalIndex | null } | undefined;
let refreshing: { dir: string; promise: Promise<void> } | undefined;
let generation = 0;
const features = new Map<string, CachedFeature & { bytes: number }>();
const pending = new Map<string, Promise<FeatureRead>>();
const waiting: Array<() => void> = [];
let active = 0;
let featureBytes = 0;
let overflowReads = 0;

function sources(item: MarketSearchSource) {
  return [...new Set([item.thumbnailUrl, item.previewImageUrl, item.sourceImageUrl].filter((url): url is string => Boolean(url)))];
}

export function marketFeatureKey(item: MarketSearchSource): string {
  return createHash('sha256').update(JSON.stringify([sources(item), item.updatedAt])).digest('hex');
}

function cacheFile(item: MarketSearchSource) {
  return path.join(marketFeatureDirectory(), marketFeatureKey(item));
}

function recent<T>(cache: Map<string, T>, key: string) {
  const value = cache.get(key);
  if (value !== undefined) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function rememberGlobal(file: string, entry: CachedFeature | Vector) {
  // A deserialized typed array can be a view into the entire V8 file, including KAZE data.
  const vector = 'feature' in entry ? { global: entry.feature.appearance.global.slice(), fingerprint: entry.fingerprint } : entry;
  // Full scans always arrive in ID order. Admitting every miss would evict the
  // next hit, repeatedly flushing the entire cache as soon as the catalog outgrows it.
  if (globals.size >= MAX_GLOBALS) {
    overflowReads = (overflowReads + 1) % ADMIT_EVERY;
    if (overflowReads) return vector;
    globals.delete(globals.keys().next().value!);
  }
  globals.set(file, vector);
  return vector;
}

function remember(file: string, entry: CachedFeature) {
  const { feature, fingerprint } = entry;
  const { appearance, print } = feature;
  const buffers = new Set([appearance.global.buffer, print.descriptors.buffer, ...appearance.regions.map(v => v.buffer)]);
  // Count shared backing buffers once, plus an allowance for points and typed array wrappers.
  let bytes = 4096 + print.points.length * 64;
  for (const buffer of buffers) bytes += buffer.byteLength;
  features.set(file, { feature, fingerprint, bytes });
  featureBytes += bytes;
  while (featureBytes > MAX_FEATURE_BYTES) {
    const [oldest, entry] = features.entries().next().value!;
    features.delete(oldest);
    featureBytes -= entry.bytes;
  }
}

function validFeature({ appearance, print }: Feature) {
  const vector = (v: Float32Array) => v instanceof Float32Array && v.length === 384;
  return vector(appearance?.global) && (!appearance.tone || (Array.isArray(appearance.tone) &&
    appearance.tone.length === 3 && appearance.tone.every(v => Number.isFinite(v) && v >= 0 && v <= 255))) &&
    Array.isArray(appearance.regions) && appearance.regions.length === 16 &&
    appearance.regions.every(vector) && Array.isArray(print?.points) && print.descriptors instanceof Float32Array &&
    print.descriptors.length === print.points.length * print.columns;
}

async function persist(file: string, raw: Buffer) {
  const temp = file + '.' + randomUUID();
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(temp, raw);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

// Full descriptors are immutable and replaced by rename. A hard-linked release
// retains the same inode; a corrected descriptor with the same URL does not.
async function descriptorStamp(file: string, maxBytes?: number) {
  const s = await stat(file, { bigint: true });
  if (!s.isFile() || (maxBytes !== undefined && s.size > maxBytes)) return null;
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}`;
}

// The offline warmer builds a single bounded snapshot, never on a user request.
export async function buildMarketGlobalIndex(keys: Iterable<string>) {
  const dir = marketFeatureDirectory();
  const vectors: GlobalIndex = new Map();
  for (const key of keys) {
    if (vectors.size === MAX_GLOBALS) break;
    if (!/^[a-f0-9]{64}$/.test(key)) return 0;
    if (vectors.has(key)) continue;
    const file = path.join(dir, key);
    try {
      const stamp = await descriptorStamp(file);
      if (!stamp) return 0;
      const raw = await readFile(file);
      const feature = deserialize(raw) as Feature;
      if (!validFeature(feature) || stamp !== await descriptorStamp(file)) return 0;
      vectors.set(key, { stamp, global: feature.appearance.global.slice(), fingerprint: createHash('sha256').update(raw).digest('hex') });
    } catch { return 0; } // Never replace a complete snapshot with a partial build.
  }
  if (!vectors.size) return 0;
  const payload = serialize(vectors);
  await persist(path.join(dir, marketGlobalIndexName), Buffer.concat([createHash('sha256').update(payload).digest(), payload]));
  if (snapshot?.dir === dir) await refreshMarketGlobalIndex();
  return vectors.size;
}

async function loadGlobalIndex(file: string): Promise<GlobalIndex | null> {
  try {
    const raw = await readFile(file);
    const payload = raw.subarray(32);
    if (!createHash('sha256').update(payload).digest().equals(raw.subarray(0,32))) return null;
    const data = deserialize(payload);
    return data instanceof Map && data.size <= MAX_GLOBALS ? data : null;
  } catch { return null; }
}

async function checkGlobalIndex(dir: string) {
  const file = path.join(dir, marketGlobalIndexName);
  const stampOf = () => descriptorStamp(file, MAX_GLOBALS * 2048).catch(() => null);
  const stamp = await stampOf();
  if (snapshot?.dir === dir && snapshot.stamp === stamp) return;
  const data = stamp ? await loadGlobalIndex(file) : null;
  // A simultaneous atomic replacement will be picked up on the next search.
  if ((stamp && stamp !== await stampOf()) || refreshing?.dir !== dir) return;
  if (data || (snapshot?.dir === dir && snapshot.data)) {
    // A replacement may use the same listing URLs. In-flight reads from the
    // previous generation must not repopulate either cache or delete newer work.
    generation++;
    globals.clear();
    features.clear();
    pending.clear();
    featureBytes = overflowReads = 0;
  }
  snapshot = { dir, stamp, data };
}

// One metadata check per new search, not per listing or continuation request.
export function refreshMarketGlobalIndex(): Promise<void> {
  const dir = marketFeatureDirectory();
  if (refreshing?.dir === dir) return refreshing.promise;
  const promise = checkGlobalIndex(dir).finally(() => {
    if (refreshing?.promise === promise) refreshing = undefined;
  });
  refreshing = { dir, promise };
  return promise;
}

async function indexedVector(file: string): Promise<Vector | null> {
  const row = snapshot?.data?.get(path.basename(file));
  if (!(row?.global instanceof Float32Array) || row.global.length !== 384 || !/^[a-f0-9]{64}$/.test(row.fingerprint)) return null;
  if (!row.stamp || row.stamp !== await descriptorStamp(file).catch(() => null)) return null;
  return { global: row.global, fingerprint: row.fingerprint };
}

// Run only from the offline warmer. Ordinary searches can use legacy descriptors
// without fetching images. Atomic replacement leaves the rollback copy intact.
export async function backfillMarketTone(item: MarketSearchSource, feature: Feature) {
  if (feature.appearance.tone || feature.print.points.length >= SPARSE_PRINT_POINTS) return false;
  for (const source of sources(item)) {
    const tone = await readMarketPreviewSource(source, 360, false).then(describeArtworkTone).catch(() => null);
    if (!tone) continue;
    const raw = serialize({ appearance: { ...feature.appearance, tone }, print: feature.print });
    await persist(cacheFile(item), raw);
    return true;
  }
  throw new Error('无法补齐图市配色特征');
}

async function load(file: string, item: MarketSearchSource, local: boolean, version: number): Promise<FeatureRead> {
  try {
    const raw = await readFile(file);
    const feature = deserialize(raw) as Feature;
    if (validFeature(feature)) {
      // V8 can keep the entire file alive for one aligned vector and copy the rest.
      const compact = (v: Float32Array) => v.buffer === raw.buffer ? v.slice() : v;
      feature.appearance.global = compact(feature.appearance.global);
      feature.appearance.regions = feature.appearance.regions.map(compact);
      feature.print.descriptors = compact(feature.print.descriptors);
      return { feature, fingerprint: createHash('sha256').update(raw).digest('hex'), cold: false };
    }
  } catch { /* Missing or outdated derived data can be recomputed. */ }

  for (const source of sources(item)) {
    let feature: Feature;
    try {
      const bytes = await readMarketPreviewSource(source, 360, local);
      const [appearance, print] = await Promise.all([describeMarketArtwork(bytes), describePrint(bytes, 'artwork')]);
      feature = { appearance, print };
    } catch { continue; }
    const raw = serialize(feature);
    // A read-only or full cache must not discard a valid result.
    if (generation === version) await persist(file, raw).catch(() => undefined);
    return { feature, fingerprint: createHash('sha256').update(raw).digest('hex'), cold: true };
  }
  return { feature: null, fingerprint: null, cold: true };
}

async function loadLimited(file: string, item: MarketSearchSource, local: boolean) {
  const version = generation;
  if (active < 2) active++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    const result = await load(file, item, local, version);
    if (generation === version && result.feature) remember(file, result);
    return result;
  } finally {
    if (generation === version) pending.delete(file);
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

function readFeature(file: string, item: MarketSearchSource, local: boolean): Promise<FeatureRead> {
  const cached = recent(features, file);
  if (cached) return Promise.resolve({ feature: cached.feature, fingerprint: cached.fingerprint, cold: false });
  const read = pending.get(file);
  if (read) return read;
  const started = loadLimited(file, item, local);
  pending.set(file, started);
  return started;
}

export async function readMarketFeature(item: MarketSearchSource, local: boolean): Promise<{ feature: Feature | null; cold: boolean }> {
  const file = cacheFile(item);
  const version = generation;
  const result = await readFeature(file, item, local);
  if (generation !== version) return readMarketFeature(item, local);
  if (result.feature && !globals.has(file)) rememberGlobal(file, result);
  return { feature: result.feature, cold: result.cold };
}

export async function readMarketGlobal(item: MarketSearchSource, local: boolean): Promise<{
  global: Float32Array | null; fingerprint: string | null; cold: boolean;
}> {
  const file = cacheFile(item);
  if (snapshot?.dir !== marketFeatureDirectory() && !pending.has(file)) await refreshMarketGlobalIndex();
  const version = generation;
  const cached = recent(globals, file);
  if (cached) return { ...cached, cold: false };
  if (!pending.has(file) && !features.has(file)) {
    const indexed = await indexedVector(file);
    if (generation !== version) return readMarketGlobal(item, local);
    if (indexed) return { ...(globals.get(file) ?? rememberGlobal(file, indexed)), cold: false };
  }
  const result = await readFeature(file, item, local);
  if (generation !== version) return readMarketGlobal(item, local);
  if (!result.feature) return { global: null, fingerprint: null, cold: result.cold };
  const vector = globals.get(file) ?? rememberGlobal(file, result);
  return { ...vector, cold: result.cold };
}
