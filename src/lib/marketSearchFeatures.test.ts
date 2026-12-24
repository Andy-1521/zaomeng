import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { link, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import sharp from 'sharp';
import { describeArtworkTone, describeProductPhoto, distinctFirst, scoreSmoothPrint } from './marketImageSimilarity';
import {
  backfillMarketTone, buildMarketGlobalIndex, marketFeatureKey, readMarketFeature, readMarketGlobal,
  refreshMarketGlobalIndex, type Feature,
} from './marketSearchFeatures';
import { marketGlobalIndexName } from './marketFeatureDirectory';

test('near copies cannot crowd out other designs or drop listing IDs', () => {
  function vector(axis: number) {
    const v = new Float32Array(384);
    v[axis] = 1;
    return v;
  }
  const rows = Array.from({ length: 400 }, (_, i) => ({ id: i, global: vector(i <= 200 ? 0 : i - 200) }));
  rows[1].global[0] = 0.95;
  rows[1].global[1] = Math.sqrt(1 - 0.95 ** 2);
  const copies: number[] = [];
  const ordered = distinctFirst(rows, 192, (first, other) => {
    assert.equal(first.id, 0);
    copies.push(other.id);
  });
  assert.equal(copies.length, 200);
  assert.deepEqual(ordered.slice(0, 192), [rows[0], ...rows.slice(201, 392)]);
  assert.deepEqual(ordered.slice(192), [...rows.slice(1,201), ...rows.slice(392)]);
  assert.equal(new Set(ordered).size, rows.length);
});

const sample = '/assets/market-hero/thumbs/dev-market-01.webp';
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function cacheDir(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'market-features-'));
  const previous = process.env.MARKET_FEATURE_DIR;
  process.env.MARKET_FEATURE_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.MARKET_FEATURE_DIR;
    else process.env.MARKET_FEATURE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('keys match the existing ordered, deduplicated URLs and update timestamp', () => {
  const updatedAt = new Date('2026-01-01T00:00:00Z');
  const item = { id:'a', thumbnailUrl:sample, previewImageUrl:sample, sourceImageUrl:'/full.png', updatedAt };
  const key = createHash('sha256').update(JSON.stringify([[sample, '/full.png'], updatedAt])).digest('hex');
  assert.equal(marketFeatureKey(item), key);
  assert.equal(marketFeatureKey({ ...item, id:'b', purchased:true, thumbnailUrl:null }), key);
  assert.notEqual(marketFeatureKey({ ...item, updatedAt:null }), key);
});

test('sparse gradients keep their printed tone through quarter turns and ignore the camera band', async () => {
  const data = Buffer.alloc(320 * 320 * 3);
  for (let y = 0; y < 320; y++) {
    for (let x = 0; x < 320; x++) {
      const shade = Math.round(Math.sin(x / 9) * 18);
      const offset = (y * 320 + x) * 3;
      if (y < 106) data.set([20, 50, 60], offset);
      else data.set([210 + shade, 200 + shade, 230 + shade], offset);
    }
  }
  const photo = await sharp(data, {raw:{width:320,height:320,channels:3}}).png().toBuffer();
  const tone = await describeArtworkTone(photo);
  assert.ok(Math.abs(tone[2] - 230) < 3);
  for (const angle of [0, 90, 180, 270]) {
    const views = await describeProductPhoto(await sharp(photo).rotate(angle).png().toBuffer());
    const patch = views.find(view => view.tone);
    assert.ok(patch?.tone && patch.tone[2] - patch.tone[0] > 15);
    assert.ok(scoreSmoothPrint(patch, { ...patch, tone }) > scoreSmoothPrint(patch, { ...patch, tone: [245,180,205] }));
    assert.equal(scoreSmoothPrint(patch, { ...patch, tone: undefined }), 0);
    const blank = new Float32Array(384);
    assert.equal(scoreSmoothPrint(patch, { global:blank, regions:Array(16).fill(blank), tone }), 0);
  }
});

test('offline colour backfill preserves legacy descriptors and hard-linked rollback files', async t => {
  const dir = await cacheDir(t);
  const item = {id:'sparse', thumbnailUrl:sample};
  const file = path.join(dir, marketFeatureKey(item));
  const feature: Feature = {
    appearance: {global:new Float32Array(384),regions:Array.from({length:16},()=>new Float32Array(384))},
    print: {width:10,height:10,columns:64,descriptors:new Float32Array(64),points:[{x:2,y:3}]},
  };
  const original = serialize(feature);
  await writeFile(file, original);
  const backup = path.join(dir,'backup');
  await link(file,backup);
  assert.equal(await backfillMarketTone(item,feature),true);
  const updated = deserialize(await readFile(file));
  assert.deepEqual(updated.appearance.tone,await describeArtworkTone(await readFile('public'+sample)));
  assert.deepEqual(updated.print,feature.print);
  assert.deepEqual(await readFile(backup),original);
  assert.equal(await backfillMarketTone(item,updated),false);
});

test('compact index skips full reads and rejects replaced or removed descriptors', async t => {
  const dir = await cacheDir(t);
  const rows = ['stable','changed','removed'].map(updatedAt => ({ id:updatedAt, updatedAt }));
  const keys = rows.map(marketFeatureKey);
  const feature: Feature = {
    appearance: { global:new Float32Array(384).fill(0.125), regions:Array.from({length:16},()=>new Float32Array(384)) },
    print: { width:10, height:10, columns:64, descriptors:new Float32Array(64), points:[{x:1,y:2}] },
  };
  const raw = serialize(feature);
  for (const key of keys) await writeFile(path.join(dir,key), raw);
  assert.equal(await buildMarketGlobalIndex(keys), 3);
  feature.print.descriptors[0] = 1;
  const updated = serialize(feature);
  await writeFile(path.join(dir,'tmp'), updated);
  await rename(path.join(dir,'tmp'),path.join(dir,keys[1]));
  await rm(path.join(dir,keys[2]));
  const original = fs.readFile;
  const reads: string[] = [];
  const mock = t.mock.method(fs,'readFile', async (file:string) => {
    reads.push(path.basename(file));
    return original(file);
  });
  syncBuiltinESMExports();
  try {
    const [a,b] = await Promise.all([readMarketGlobal(rows[0],true),readMarketGlobal(rows[0],true)]);
    assert.deepEqual(a,{global:feature.appearance.global,fingerprint:sha256(raw),cold:false});
    assert.deepEqual(a,b);
    assert.deepEqual(reads,[marketGlobalIndexName]);
    assert.equal((await readMarketGlobal(rows[1],true)).fingerprint,sha256(updated));
    assert.equal((await readMarketGlobal(rows[2],true)).global,null);
    assert.deepEqual((await readMarketFeature(rows[0],true)).feature, deserialize(raw));
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a damaged index cannot alter ranking or prevent reading a legacy descriptor', async t => {
  const dir = await cacheDir(t);
  const row = { id:'valid', updatedAt:'valid' };
  const key = marketFeatureKey(row);
  const raw = serialize({
    appearance: { global:new Float32Array(384), regions:Array.from({length:16},()=>new Float32Array(384)) },
    print: { width:10, height:10, columns:64, descriptors:new Float32Array(0), points:[] },
  });
  await writeFile(path.join(dir,key),raw);
  assert.equal(await buildMarketGlobalIndex([key]),1);
  const index = path.join(dir,marketGlobalIndexName);
  const bytes = await readFile(index);
  bytes[bytes.length - 10] ^= 1;
  await writeFile(index,bytes);
  assert.equal((await readMarketGlobal(row,true)).fingerprint,sha256(raw));
});

function descriptor(value: number) {
  return serialize({
    appearance: { global: new Float32Array(384).fill(value), regions: Array.from({ length: 16 }, () => new Float32Array(384)) },
    print: { width: 10, height: 10, columns: 64, descriptors: new Float32Array(0), points: [] },
  } satisfies Feature);
}

test('an incomplete build keeps the previous complete index intact', async t => {
  const dir = await cacheDir(t);
  const [a, b] = ['a', 'b'].map(id => marketFeatureKey({ id, updatedAt: id }));
  const index = path.join(dir, marketGlobalIndexName);
  await writeFile(path.join(dir, a), descriptor(0));
  assert.equal(await buildMarketGlobalIndex([a]), 1);
  const original = await readFile(index);
  await writeFile(path.join(dir, a), descriptor(1));
  assert.equal(await buildMarketGlobalIndex([a, b]), 0);
  await writeFile(path.join(dir, b), serialize({ appearance: {} }));
  assert.equal(await buildMarketGlobalIndex([a, b]), 0);
  assert.equal(await buildMarketGlobalIndex([]), 0);
  assert.deepEqual(await readFile(index), original);
});

test('new searches pick up a late, damaged then repaired index without repeated hot reads', async t => {
  const dir = await cacheDir(t);
  const row = { id: 'late', updatedAt: 'late' };
  const key = marketFeatureKey(row), file = path.join(dir, key), index = path.join(dir, marketGlobalIndexName);
  const updated = descriptor(1);
  await writeFile(file, updated);
  await buildMarketGlobalIndex([key]);
  await rename(file, file + '.ready');
  await rename(index, index + '.ready');
  await writeFile(file, descriptor(0));
  await refreshMarketGlobalIndex();
  assert.equal((await readMarketGlobal(row, true)).global?.[0], 0);
  await rename(file + '.ready', file);
  await rename(index + '.ready', index);
  const reads: string[] = [];
  const original = fs.readFile;
  const mock = t.mock.method(fs, 'readFile', async (name: string) => {
    reads.push(path.basename(name));
    return original(name);
  });
  syncBuiltinESMExports();
  try {
    await Promise.all([refreshMarketGlobalIndex(), refreshMarketGlobalIndex()]);
    assert.equal((await readMarketGlobal(row, true)).fingerprint, sha256(updated));
    await refreshMarketGlobalIndex();
    assert.equal((await readMarketGlobal(row, true)).global?.[0], 1);
    assert.deepEqual(reads, [marketGlobalIndexName]);
    assert.equal((await readMarketFeature(row, true)).feature?.appearance.global[0], 1);
    await rename(index, index + '.backup');
    await writeFile(index, 'broken');
    await refreshMarketGlobalIndex();
    assert.equal((await readMarketGlobal(row, true)).global?.[0], 1);
    await rename(index + '.backup', index);
    await refreshMarketGlobalIndex();
    assert.equal((await readMarketGlobal(row, true)).global?.[0], 1);
    assert.deepEqual(reads, [marketGlobalIndexName, key, marketGlobalIndexName, key, marketGlobalIndexName]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('an in-flight descriptor read cannot overwrite a newer snapshot or its full feature', async t => {
  const dir = await cacheDir(t);
  const row = { id: 'changed', updatedAt: 'same' };
  const key = marketFeatureKey(row), file = path.join(dir, key);
  await writeFile(file, descriptor(0));
  await buildMarketGlobalIndex([key]);
  await refreshMarketGlobalIndex();
  assert.equal((await readMarketGlobal(row, true)).global?.[0], 0);
  let started!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = fs.readFile;
  let delayed = false;
  const mock = t.mock.method(fs, 'readFile', async (name: string) => {
    const raw = await original(name);
    if (name === file && !delayed) {
      delayed = true;
      started();
      await gate;
    }
    return raw;
  });
  syncBuiltinESMExports();
  try {
    const pending = readMarketFeature(row, true);
    await reading;
    await writeFile(file + '.new', descriptor(1));
    await rename(file + '.new', file);
    assert.equal(await buildMarketGlobalIndex([key]), 1);
    await refreshMarketGlobalIndex();
    const current = await readMarketFeature(row, true);
    assert.equal(current.feature?.appearance.global[0], 1);
    release();
    assert.equal((await pending).feature, current.feature);
    assert.equal((await readMarketFeature(row, true)).feature, current.feature);
    assert.equal((await readMarketGlobal(row, true)).global?.[0], 1);
  } finally {
    release();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('legacy disk entries populate both caches, and small vectors outlive full-feature eviction', async t => {
  const dir = await cacheDir(t);
  const fixture: Feature = {
    appearance: { global:new Float32Array(384).fill(0.5), regions:Array.from({length:16},()=>new Float32Array(384)) },
    print: { width:440, height:220, columns:64, descriptors:new Float32Array(640*64),
      points:Array.from({length:640},(_,i)=>({x:i%440,y:i%220})) },
  };
  const item = { id:'cached', thumbnailUrl:'/assets/missing-artwork.webp' };
  const file = path.join(dir, marketFeatureKey(item));
  await writeFile(file, serialize(fixture));
  const [a,b,small] = await Promise.all([readMarketFeature(item,true),readMarketFeature(item,true),readMarketGlobal(item,true)]);
  assert.equal(a.cold, false);
  assert.ok(a.feature && small.global);
  assert.equal(a.feature, b.feature);
  assert.deepEqual(small.global, fixture.appearance.global);
  assert.equal(small.fingerprint,sha256(await readFile(file)));
  assert.equal(small.global.buffer.byteLength, small.global.byteLength);
  assert.notEqual(small.global.buffer, a.feature.appearance.global.buffer);
  assert.ok(a.feature.appearance.global.buffer.byteLength < 16 * 1024);
  // Hard links put the cache under pressure without writing hundreds of copies.
  for (let i=0; i<280; i++) {
    const row = { ...item, updatedAt:String(i) };
    await link(file, path.join(dir,marketFeatureKey(row)));
    assert.equal((await readMarketFeature(row,true)).cold,false);
  }
  await rm(file);
  assert.deepEqual(await readMarketGlobal(item,true),small);
  assert.deepEqual(await readMarketFeature(item,true),{feature:null,cold:true});
});

test('only byte-identical features share a fingerprint, including regional and print data', async t => {
  const dir = await cacheDir(t);
  const fixture: Feature = {
    appearance: { global:new Float32Array(384).fill(0.5), regions:Array.from({length:16},()=>new Float32Array(384)) },
    print: { width:10, height:10, columns:64, descriptors:new Float32Array(64), points:[{x:1,y:2}] },
  };
  const original = serialize(fixture);
  fixture.print.descriptors[0] = 1;
  const differentPrint = serialize(fixture);
  fixture.print.descriptors[0] = 0;
  fixture.appearance.regions[3][0] = 1;
  const differentRegion = serialize(fixture);
  const cached = await Promise.all([original,original,differentPrint,differentRegion].map(async (bytes,i)=>{
    const row = {id:String(i),updatedAt:String(i)};
    await writeFile(path.join(dir,marketFeatureKey(row)),bytes);
    const result = await readMarketGlobal(row,true);
    assert.deepEqual(result.global,fixture.appearance.global);
    assert.equal(result.fingerprint,sha256(bytes));
    return result.fingerprint;
  }));
  assert.equal(cached[0],cached[1]);
  assert.equal(new Set(cached).size,3);
  assert.deepEqual(await readMarketGlobal({id:'missing'},true),{global:null,fingerprint:null,cold:true});
});

test('coalesces cold reads, replaces malformed V8 data and leaves only a complete cache file', async t => {
  const dir = await cacheDir(t);
  const item = { id:'cold', thumbnailUrl:'/assets/missing-thumb.webp', previewImageUrl:sample };
  const key = marketFeatureKey(item);
  await writeFile(path.join(dir,key),serialize({appearance:{}}));
  const [small,a,b] = await Promise.all([readMarketGlobal(item,true),readMarketFeature(item,true),readMarketFeature(item,true)]);
  assert.ok(a.cold && b.cold && small.cold && a.feature);
  assert.equal(a.feature,b.feature);
  assert.deepEqual(small.global,a.feature.appearance.global);
  assert.deepEqual(await readdir(dir),[key]);
  const persisted = await readFile(path.join(dir,key));
  assert.deepEqual(deserialize(persisted),a.feature);
  assert.equal(small.fingerprint,sha256(persisted));
  assert.deepEqual(await readMarketGlobal(item,true),{...small,cold:false});
  assert.equal((await readMarketFeature(item,true)).cold,false);
});

test('an unwritable cache path does not block extraction or hot reuse', async t => {
  const dir = await cacheDir(t);
  const blocked = path.join(dir,'blocked');
  await writeFile(blocked,'file');
  process.env.MARKET_FEATURE_DIR = blocked;
  const item = { id:'no-dir', sourceImageUrl:sample };
  const first = await readMarketFeature(item,true);
  assert.ok(first.feature && first.cold);
  assert.deepEqual(await readMarketGlobal(item,true),{
    global:first.feature.appearance.global,fingerprint:sha256(serialize(first.feature)),cold:false,
  });
  assert.equal((await readMarketFeature(item,true)).feature,first.feature);
});

test('limits parallel misses, coalesces queued reads and retries failures', async t => {
  const dir = await cacheDir(t);
  let active = 0, peak = 0, calls = 0;
  const originalRead = fs.readFile;
  const mock = t.mock.method(fs, 'readFile', async (file: string) => {
    calls++;
    peak = Math.max(peak, ++active);
    try { return await originalRead(file); }
    finally { active--; }
  });
  syncBuiltinESMExports();
  try {
    const rows = Array.from({length:10},(_,i)=>({id:String(i),updatedAt:String(i)}));
    const results = await Promise.all(rows.flatMap(row=>[readMarketFeature(row,true),readMarketGlobal(row,true)]));
    assert.equal(peak,2);
    assert.equal(calls,rows.length);
    assert.ok(results.every(result=>result.cold));
    assert.deepEqual(await readMarketFeature(rows[0],true),{feature:null,cold:true});
    assert.equal(calls,rows.length+1);
    assert.deepEqual(await readdir(dir),[]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('scanning past global cache capacity does not evict every subsequent hit', async t => {
  const dir = await cacheDir(t);
  const fixture: Feature = {
    appearance: { global:new Float32Array(384), regions:Array.from({length:16},()=>new Float32Array(384)) },
    print: { width:10, height:10, columns:64, descriptors:new Float32Array(0), points:[] },
  };
  const bytes = serialize(fixture);
  const original = fs.readFile;
  let reads = 0;
  const mock = t.mock.method(fs, 'readFile', async (file: string) => {
    if (path.dirname(file) !== dir) return original(file);
    reads++;
    return bytes;
  });
  syncBuiltinESMExports();
  try {
    const count = 16_385;
    const scan = async () => {
      for (let i = 0; i < count; i++) await readMarketGlobal({ id: String(i), updatedAt: String(i) }, true);
    };
    await scan();
    assert.equal(reads, count);
    reads = 0;
    await scan();
    assert.ok(reads < count / 10, `second scan reread ${reads} complete features`);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
