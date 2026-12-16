import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { link, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { distinctFirst } from './marketImageSimilarity';
import { marketFeatureKey, readMarketFeature, readMarketGlobal, type Feature } from './marketSearchFeatures';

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
