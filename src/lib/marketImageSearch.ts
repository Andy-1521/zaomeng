import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { serialize, deserialize } from 'node:v8';
import { readLocalPreviewMarketItems, type LocalPreviewMarketItem } from './localPreviewMarket';
import { describeMarketArtwork, describeProductPhoto, scoreMarketArtwork } from './marketImageSimilarity';
import { describePrint, describePrintRegions, MIN_PRINT_SUPPORT, printMatchSupport } from './marketPatternMatch';
import { readMarketPreviewSource } from './marketPreviewImage';
import { marketListingView } from './marketListingView';
import { marketManager, type MarketSearchSource } from '@/storage/database/marketManager';

const READ_BATCH = 64;
const COLD_BATCH = 2;
const PAGE_SIZE = 36;
// Scope derived data to this checkout and the descriptor/model version.
const CACHE_DIR = path.join(process.cwd(), '.cache', 'market-image-features-v1');
const sessions = new Map<string, Search>();
const TTL = 15 * 60_000;

type Print = Awaited<ReturnType<typeof describePrint>>;
type Feature = { appearance: Awaited<ReturnType<typeof describeMarketArtwork>>; print: Print };
type Match = { id: string; similarityScore: number; support: number; bought: boolean; own: boolean };
type Scan = {
  query: Awaited<ReturnType<typeof describeProductPhoto>>; photo: Buffer; after: string;
  top: { match: Match; print: Print }[];
};
type Search = {
  id: string; viewer: string | null; local: boolean; keyword: string; expires: number; startedAt: Date;
  ready: boolean; scan?: Scan; step?: Promise<void>; results: Match[]; preview?: LocalPreviewMarketItem[];
};

async function featureFor(item: MarketSearchSource, local: boolean) {
  const sources = [...new Set([item.thumbnailUrl, item.previewImageUrl, item.sourceImageUrl].filter((url): url is string => Boolean(url)))];
  const key = createHash('sha256').update(JSON.stringify([sources,item.updatedAt])).digest('hex');
  const file = path.join(CACHE_DIR, key);
  try {
    const feature = deserialize(await readFile(file)) as Feature;
    return { feature, cold: false };
  } catch { /* A missing or stale binary cache can be rebuilt from its source. */ }

  for (const source of sources) {
    let feature: Feature;
    try {
      const bytes = await readMarketPreviewSource(source, 360, local);
      const [appearance, print] = await Promise.all([describeMarketArtwork(bytes), describePrint(bytes, 'artwork')]);
      feature = { appearance, print };
    } catch { continue; }
    const temp = file + '.' + randomUUID();
    try {
      await mkdir(CACHE_DIR, { recursive: true });
      await writeFile(temp, serialize(feature));
      await rename(temp, file);
    } finally { await rm(temp, { force: true }); }
    return { feature, cold: true };
  }
  return { feature: null, cold: true };
}

const appearanceOrder = (a: Match, b: Match) => b.similarityScore - a.similarityScore || a.id.localeCompare(b.id);

async function candidates(search: Search, after: string): Promise<MarketSearchSource[]> {
  if (!search.preview) {
    try { return await marketManager.imageSearchCandidates(search.keyword, after, READ_BATCH, search.viewer); }
    catch (error) {
      const items = await readLocalPreviewMarketItems(search.local);
      if (!items) throw error;
      const keyword = search.keyword.toLowerCase();
      search.preview = items.filter(item => item.status === 'approved' &&
        [item.title, item.category, item.description, ...(Array.isArray(item.tags) ? item.tags : [])]
          .some(field => typeof field === 'string' && field.toLowerCase().includes(keyword)))
        .sort((a,b) => String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);
    }
  }
  return search.preview.filter(item => item.id && item.id > after).slice(0, READ_BATCH).map(item => ({
    id: String(item.id), thumbnailUrl: item.thumbnailUrl as string, previewImageUrl: item.previewImageUrl as string,
    sourceImageUrl: item.sourceImageUrl as string, updatedAt: item.updatedAt, sellerId: item.sellerId,
    purchased: !!search.viewer && (item.buyerId === search.viewer || !!item.purchasedBy?.includes(search.viewer)),
  }));
}

async function advance(search: Search) {
  const scan = search.scan;
  if (!scan) return;
  const rows = await candidates(search, scan.after);
  let cold = 0;
  for (const row of rows) {
    if (cold >= COLD_BATCH) return;
    const read = await featureFor(row, search.local);
    scan.after = row.id;
    if (read.cold) cold++;
    if (!read.feature) continue;
    const match = { id: row.id, similarityScore: scoreMarketArtwork(scan.query, read.feature.appearance),
      support: 0, bought: Boolean(row.purchased), own: row.sellerId === search.viewer };
    search.results.push(match);
    scan.top.push({ match, print: read.feature.print });
    scan.top.sort((a,b) => appearanceOrder(a.match,b.match));
    if (scan.top.length > 32) scan.top.pop();
  }
  if (rows.length === READ_BATCH) return;
  if (scan.top.length) {
    const print = await describePrint(scan.photo, 'photo');
    for (const candidate of scan.top) candidate.match.support = await printMatchSupport(print,candidate.print);
    if (!scan.top.some(candidate => candidate.match.support >= MIN_PRINT_SUPPORT)) {
      const regions = await describePrintRegions(scan.photo);
      for (const candidate of scan.top.slice(0,16)) {
        for (const region of regions) {
          const support = await printMatchSupport(region,candidate.print);
          if (support >= MIN_PRINT_SUPPORT) { candidate.match.support = support; break; }
        }
      }
    }
  }
  const patternScore = (match: Match) => match.support >= MIN_PRINT_SUPPORT ? match.support : 0;
  search.results.sort((a,b) => patternScore(b) - patternScore(a) || appearanceOrder(a,b));
  search.scan = undefined;
  search.preview = undefined;
}

export async function beginMarketSearch(photo: Buffer, viewer: string | null, local: boolean, keyword: string) {
  const now = Date.now();
  for (const [id, search] of sessions) if (!search.step && search.expires < now) sessions.delete(id);
  if (sessions.size >= 16) {
    const oldest = [...sessions.values()].filter(search => search.ready && !search.scan).sort((a,b) => a.expires - b.expires)[0];
    if (!oldest) return null;
    sessions.delete(oldest.id);
  }
  const search: Search = { id: randomUUID(), viewer, local, keyword, ready: false, startedAt: new Date(Math.floor(now / 1000) * 1000), expires: now + TTL, results: [] };
  sessions.set(search.id, search);
  try {
    search.scan = { photo, query: await describeProductPhoto(photo), after: '', top: [] };
    search.ready = true;
    return search.id;
  } catch (error) {
    sessions.delete(search.id);
    throw error;
  }
}

export async function marketSearchPage(id: string, viewer: string | null, page: number, purchase: string | null) {
  const search = sessions.get(id);
  if (!search || search.viewer !== viewer || search.expires < Date.now()) return null;
  search.expires = Date.now() + TTL;
  if (search.scan) {
    search.step ??= advance(search).finally(() => { search.step = undefined; });
    await search.step;
  }
  if (search.scan) return { success: true, searchId: id, processing: true, scanned: search.results.length };
  if (viewer && (purchase === 'bought' || purchase === 'unbought')) {
    let recent: Set<string>;
    try { recent = await marketManager.purchasedIdsSince(viewer, search.startedAt); }
    catch (error) {
      const preview = await readLocalPreviewMarketItems(search.local);
      if (!preview) throw error;
      recent = new Set(preview.filter(item => item.buyerId === viewer || item.purchasedBy?.includes(viewer)).map(item => String(item.id)));
    }
    for (const match of search.results) if (recent.has(match.id)) match.bought = true;
  }
  const ranked = search.results.filter(row => purchase === 'bought' ? row.bought : purchase === 'unbought' ? !row.bought && !row.own : true);
  const slice = ranked.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const ids = slice.map(row => row.id);
  let items: Record<string,unknown>[] = [];
  if (ids.length) {
    try {
      items = (await marketManager.listingPage(viewer, { mode:'approved', keyword: '', page: 1, pageSize: PAGE_SIZE, ids })).items;
    } catch (error) {
      const preview = await readLocalPreviewMarketItems(search.local);
      if (!preview) throw error;
      items = preview.filter(item => item.status === 'approved' && ids.includes(String(item.id))).map(item => ({
        ...item, purchased: !!viewer && (item.buyerId === viewer || item.purchasedBy?.includes(viewer)),
      }));
    }
  }
  const byId = new Map(items.map(item => [String(item.id),item]));
  const data = slice.flatMap(match => {
    const item = byId.get(match.id);
    return item ? [marketListingView({ ...item, similarityScore: match.similarityScore, patternMatch: match.support >= MIN_PRINT_SUPPORT },viewer)] : [];
  });
  return { success: true, processing: false, searchId: id, page, pageSize: PAGE_SIZE, total: ranked.length, data };
}
