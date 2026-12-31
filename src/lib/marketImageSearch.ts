import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { readLocalPreviewMarketItems, type LocalPreviewMarketItem } from './localPreviewMarket';
import {
  describePrintCenter, describeProductPhoto, distinctFirst, nearCopy, scoreMarketArtwork, scoreMarketGlobal,
  scorePrintDetail, scoreSmoothPrint, SPARSE_PRINT_POINTS,
} from './marketImageSimilarity';
import { describePrint, localPrintProbe, MAX_PRINT_ALTERNATIVES, MAX_PRINT_CANDIDATES, MIN_PRINT_SUPPORT, STRONG_PRINT_SUPPORT, verifyMarketPatterns } from './marketPatternMatch';
import { readMarketFeature, readMarketGlobal, type Feature } from './marketSearchFeatures';
import { marketListingView } from './marketListingView';
import { marketManager, type MarketSearchSource } from '@/storage/database/marketManager';

const READ_BATCH = 512;
const RERANK_LIMIT = 192;
const SCAN_BUDGET_MS = 1800;
const PAGE_SIZE = 36;
const sessions = new Map<string, Search>();
const TTL = 15 * 60_000;

type Match = { id: string; similarityScore: number; support: number; bought: boolean; own: boolean };
type Candidate = {
  match: Match; source: MarketSearchSource; copies: Match[]; global: Float32Array; fingerprint: string;
  editions: Match[]; localSupport: number;
};
type Scan = {
  query: Awaited<ReturnType<typeof describeProductPhoto>>; photo: Buffer; after: string;
  scanned: number; complete: boolean; shortlist: Map<string, Candidate>;
  refined: Candidate[];
  print?: Feature['print']; probe?: ReturnType<typeof localPrintProbe>;
};
type Search = {
  id: string; viewer: string | null; local: boolean; keyword: string; expires: number; startedAt: Date;
  ready: boolean; scan?: Scan; step?: Promise<void>; results: Match[]; preview?: LocalPreviewMarketItem[];
};

const appearanceOrder = (a: Match, b: Match) => b.similarityScore - a.similarityScore || a.id.localeCompare(b.id);
const candidateOrder = (a: { match: Match }, b: { match: Match }) => appearanceOrder(a.match, b.match);

async function candidates(search: Search, after: string, limit: number): Promise<MarketSearchSource[]> {
  if (!search.preview) {
    try { return await marketManager.imageSearchCandidates(search.keyword, after, limit, search.viewer); }
    catch (error) {
      const items = await readLocalPreviewMarketItems(search.local);
      if (!items) throw error;
      const keyword = search.keyword.toLowerCase();
      search.preview = items.filter(item => item.status === 'approved' && (!keyword ||
        [item.title, item.category, item.description, ...(Array.isArray(item.tags) ? item.tags : [])]
          .some(field => typeof field === 'string' && field.toLowerCase().includes(keyword))))
        .sort((a,b) => String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);
    }
  }
  return search.preview.filter(item => item.id && item.id > after).slice(0, limit).map(item => ({
    id: String(item.id), thumbnailUrl: item.thumbnailUrl as string, previewImageUrl: item.previewImageUrl as string,
    sourceImageUrl: item.sourceImageUrl as string, updatedAt: item.updatedAt, sellerId: item.sellerId,
    purchased: !!search.viewer && (item.buyerId === search.viewer || !!item.purchasedBy?.includes(search.viewer)),
  }));
}

async function shortlistCandidates(search: Search, scan: Scan, deadline: number) {
  while (!scan.complete) {
    const limit = READ_BATCH - scan.scanned % READ_BATCH;
    const rows = await candidates(search, scan.after, limit);
    // Keep the cursor contiguous even when a cold download in the pair finishes last.
    for (let i = 0; i < rows.length; i += 2) {
      const pair = rows.slice(i, i + 2);
      const reads = await Promise.all(pair.map(row => readMarketGlobal(row, search.local)));
      for (const [index, source] of pair.entries()) {
        scan.after = source.id;
        scan.scanned++;
        const { global, fingerprint } = reads[index];
        if (!global || !fingerprint) continue;
        const existing = scan.shortlist.get(fingerprint);
        const match = { id: source.id, similarityScore: existing?.match.similarityScore ?? scoreMarketGlobal(scan.query, global),
          support: 0, bought: Boolean(source.purchased), own: source.sellerId === search.viewer };
        search.results.push(match);
        // Identical descriptors share a slot, never the seller or purchase metadata.
        if (existing) existing.copies.push(match);
        else scan.shortlist.set(fingerprint, { match, source, copies: [], editions: [], global, fingerprint, localSupport: 0 });
      }
      if (performance.now() >= deadline) break;
    }
    // Prune on stable batch boundaries, even if a slow read split a batch across requests.
    scan.complete = rows.length < limit && (!rows.length || scan.after === rows.at(-1)?.id);
    if (scan.shortlist.size > RERANK_LIMIT && (scan.complete || scan.scanned % READ_BATCH === 0)) {
      const ordered = [...scan.shortlist.values()].sort(candidateOrder);
      // Reserve a quarter of the shortlist for high-scoring versions of related prints.
      const selected = distinctFirst(ordered, RERANK_LIMIT * 3 / 4, (representative, other) => {
        // Only retain listing references, so discarded vectors can leave the bounded cache.
        const editions = representative.editions;
        if (editions.includes(other.match)) return;
        editions.push(other.match);
        editions.sort(appearanceOrder);
        if (editions.length > 3) editions.pop();
      }).slice(0, RERANK_LIMIT);
      scan.shortlist = new Map(selected.map(row => [row.fingerprint, row]));
    }
    if (performance.now() >= deadline) return;
  }
}

async function rankPrints(scan: Scan, local: boolean) {
  scan.refined.sort(candidateOrder);
  const diverse = scan.scanned > RERANK_LIMIT;
  const ranked = diverse ? distinctFirst(scan.refined, MAX_PRINT_CANDIDATES) : scan.refined;
  // Reserve up to four early verification slots for geometrically coherent motifs.
  const localHits = ranked.filter(row => row.localSupport >= MIN_PRINT_SUPPORT)
    .sort((a, b) => b.localSupport - a.localSupport).slice(0, MAX_PRINT_ALTERNATIVES);
  for (const hit of localHits.reverse()) {
    ranked.splice(ranked.indexOf(hit), 1);
    ranked.unshift(hit);
  }
  const top = ranked.splice(0, MAX_PRINT_CANDIDATES);
  const prints: { candidate: Candidate; feature: Feature }[] = [];
  for (const candidate of top) {
    const { feature } = await readMarketFeature(candidate.source, local);
    if (feature) prints.push({ candidate, feature });
  }
  async function alternatives(near: number[]) {
    const extra: Feature['print'][] = [];
    for (const candidate of ranked) {
      if (!near.some(i => nearCopy(prints[i].candidate.global, candidate.global))) continue;
      const { feature } = await readMarketFeature(candidate.source, local);
      if (!feature) continue;
      prints.push({ candidate, feature });
      extra.push(feature.print);
      if (extra.length === MAX_PRINT_ALTERNATIVES) break;
    }
    return extra;
  }
  let center: Awaited<ReturnType<typeof describePrintCenter>> | undefined;
  const scores = await verifyMarketPatterns(scan.photo, prints.map(candidate => candidate.feature.print), async i => {
    // A matching camera cutout can produce a few votes on an unrelated case photo.
    center ??= await describePrintCenter(scan.photo);
    const { candidate: { match }, feature } = prints[i];
    const detail = scoreMarketArtwork([center], feature.appearance);
    return detail >= 0.3 || match.similarityScore - detail <= 0.3;
  }, diverse ? alternatives : undefined, scan.print);
  prints.forEach(({ candidate }, i) => { candidate.match.support = scores[i]; });
  const best = Math.max(0, ...scores);
  if (prints.length > 1 && best < MIN_PRINT_SUPPORT) {
    // A tight view can recover pale line art, but is not geometric evidence of a match.
    center ??= await describePrintCenter(scan.photo);
    const smooth = scan.query.find(view => view.tone);
    for (const { candidate: { match }, feature } of prints) {
      match.similarityScore = (match.similarityScore + scoreMarketArtwork([center], feature.appearance)) / 2;
      if (smooth && feature.print.points.length < SPARSE_PRINT_POINTS) {
        match.similarityScore = Math.max(match.similarityScore, scoreSmoothPrint(smooth, feature.appearance));
      }
      // Weak geometric support only affects recommendations, never the match badge.
      if (match.support >= MIN_PRINT_SUPPORT - 2) {
        match.similarityScore = Math.min(1, match.similarityScore + (match.support === MIN_PRINT_SUPPORT - 1 ? .12 : .10));
      }
    }
  }
  // Only break close, strong ties. A shared motif alone need not be the same edition.
  const tied = prints.filter(({ candidate: { match } }) => match.support >= STRONG_PRINT_SUPPORT && match.support >= best * 0.9);
  const details = new Map<Match, number>();
  if (tied.length > 1) {
    for (const { candidate: { match }, feature } of tied) details.set(match, scorePrintDetail(scan.query, feature.appearance));
  }
  const patternScore = (match: Match) => match.support >= MIN_PRINT_SUPPORT ? match.support : 0;
  const promoted = ranked.filter(row => row.match.support >= MIN_PRINT_SUPPORT);
  top.push(...promoted);
  top.sort((a,b) => {
    const left = details.get(a.match), right = details.get(b.match);
    if (left !== undefined && right !== undefined && left !== right) return right - left;
    return patternScore(b.match) - patternScore(a.match) || candidateOrder(a,b);
  });
  // Scores across stages have different scales. Retain every listing for later pages.
  const unique = top.concat(ranked.filter(row => row.match.support < MIN_PRINT_SUPPORT));
  const duplicates = unique.flatMap(({ match, copies }) => {
    for (const copy of copies) {
      copy.similarityScore = match.similarityScore;
      copy.support = match.support;
    }
    return copies;
  });
  const matches = unique.map(row => row.match);
  const first = unique[0];
  if (!first) return [];
  const verified = matches.filter(row => row.support >= MIN_PRINT_SUPPORT);
  const leading = new Set(verified.length ? verified : [first.match]);
  // Keep distinct hits first, then a bounded number of alternative listings.
  for (const copy of duplicates) {
    if (copy.support >= MIN_PRINT_SUPPORT && leading.size < verified.length + 3) leading.add(copy);
  }
  if (scan.scanned > RERANK_LIMIT) {
    const limit = Math.max(1, verified.length) + 3;
    for (const row of unique) {
      if (leading.size >= limit) break;
      if (!nearCopy(first.global, row.global)) continue;
      leading.add(row.match);
      for (const edition of row.editions) {
        if (leading.size >= limit) break;
        leading.add(edition);
      }
    }
  }
  return [...leading, ...matches.filter(row => !leading.has(row)), ...duplicates.filter(row => !leading.has(row))];
}

async function advance(search: Search) {
  const scan = search.scan;
  if (!scan) return;
  const deadline = performance.now() + SCAN_BUDGET_MS;
  await shortlistCandidates(search, scan, deadline);
  if (!scan.complete || performance.now() >= deadline) return;
  if (!scan.print && scan.shortlist.size > MAX_PRINT_CANDIDATES) {
    scan.print = await describePrint(scan.photo, 'photo');
    scan.probe = localPrintProbe(scan.print);
  }
  // Only the shortlist needs the 16 region vectors and full print descriptors.
  for (const [key, candidate] of scan.shortlist) {
    const { match, source } = candidate;
    const { feature } = await readMarketFeature(source, search.local);
    scan.shortlist.delete(key);
    if (feature) {
      match.similarityScore = scoreMarketArtwork(scan.query, feature.appearance);
      if (scan.probe) {
        // Hot feature reads resolve immediately, so explicitly let other requests run.
        if (scan.refined.length && scan.refined.length % 8 === 0) await yieldToEventLoop();
        candidate.localSupport = scan.probe(feature.print);
      }
      scan.refined.push(candidate);
    }
    if (performance.now() >= deadline) return;
  }
  const ranked = await rankPrints(scan, search.local);
  const refined = new Set(ranked);
  search.results = ranked.concat(search.results.filter(row => !refined.has(row)).sort(appearanceOrder));
  search.scan = undefined;
  search.preview = undefined;
}

export async function beginMarketSearch(photo: Buffer, viewer: string | null, local: boolean, keyword: string) {
  const now = Date.now();
  for (const [id, search] of sessions) if (!search.step && search.expires < now) sessions.delete(id);
  if (sessions.size >= 16) {
    // A scan awaiting its next GET still owns work. Prefer completed pages, and
    // only reclaim an unfinished scan after the client has stopped polling.
    const oldest = [...sessions.values()]
      .filter(search => search.ready && !search.step && (!search.scan || search.expires - TTL < now - 30_000))
      .sort((a,b) => Number(!!a.scan) - Number(!!b.scan) || a.expires - b.expires)[0];
    if (!oldest) return null;
    sessions.delete(oldest.id);
  }
  const search: Search = { id: randomUUID(), viewer, local, keyword, ready: false, startedAt: new Date(Math.floor(now / 1000) * 1000), expires: now + TTL, results: [] };
  sessions.set(search.id, search);
  try {
    search.scan = { photo, query: await describeProductPhoto(photo), after: '', scanned: 0,
      complete: false, shortlist: new Map(), refined: [] };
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
    search.step ??= advance(search).catch(error => {
      sessions.delete(id);
      throw error;
    }).finally(() => { search.step = undefined; });
    await search.step;
  }
  if (search.scan) {
    search.expires = Date.now() + TTL;
    return { success: true, searchId: id, processing: true, scanned: search.scan.scanned };
  }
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
