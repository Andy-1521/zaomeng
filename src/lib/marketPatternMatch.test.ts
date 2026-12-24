import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { describePrint, describePrintRegions, printMatchSupport, verifyMarketPatterns } from './marketPatternMatch';

const photo = readFileSync('public/assets/market-hero/thumbs/dev-market-01.webp');
type Print = Awaited<ReturnType<typeof describePrint>>;

test('a single detector separates concurrent requests and restarts after an unexpected exit', async t => {
  const sent = t.mock.method(Worker.prototype, 'postMessage');
  const workers = () => new Set(sent.mock.calls.filter(({ arguments: [message] }) =>
    message?.data instanceof Uint8Array && message.limit).map(call => call.this as Worker));
  const [query, artwork] = await Promise.all([describePrint(photo, 'photo'), describePrint(photo, 'artwork')]);
  assert.equal(workers().size, 1);
  assert.equal(Math.max(query.width, query.height), 760);
  assert.equal(Math.max(artwork.width, artwork.height), 440);
  assert.ok(query.points.length > 640 && query.points.length <= 1800);
  assert.ok(artwork.points.length > 0 && artwork.points.length <= 640);
  const [worker] = workers();
  await worker.terminate();
  assert.deepEqual(await describePrint(photo, 'artwork'), artwork);
  assert.equal(workers().size, 2);
});

// Spread exact descriptors across the image to control the number of geometric votes.
function sample(print: Print, count: number): Print {
  const descriptors = new Float32Array(count * print.columns);
  const points = Array.from({ length: count }, (_, index) => {
    const source = Math.floor(index * print.points.length / count);
    descriptors.set(print.descriptors.subarray(source * print.columns, (source + 1) * print.columns), index * print.columns);
    return print.points[source];
  });
  return { ...print, points, descriptors };
}

test('dense descriptor filtering preserves the original point indices and the exact L2 ratio boundary', async () => {
  const points = Array.from({ length: 256 }, () => ({ x: 0, y: 0 }));
  const makePrint = (): Print => ({ width: 200, height: 200, columns: 64,
    points: points.slice(), descriptors: new Float32Array(256 * 64) });
  const query = makePrint(), artwork = makePrint();
  for (let i = 0; i < 256; i++) {
    query.descriptors[i * 64 + 63] = 1;
    artwork.descriptors[i * 64 + 63] = 1;
  }
  // All distractors are tied. Only every twentieth row has a distinct neighbor.
  for (let i = 0; i < 10; i++) {
    const source = i * 20 + 12;
    query.points[source] = artwork.points[i] = { x: i % 5 * 38, y: i < 5 ? 20 : 100 };
    query.descriptors[source * 64 + 63] = 0;
    query.descriptors[source * 64 + i] = 1;
    const ratio = i === 9 ? 0.78001 : 0.77999;
    const cosine = 1 - ratio ** 2;
    artwork.descriptors[i * 64 + 63] = 0;
    artwork.descriptors[i * 64 + i] = cosine;
    artwork.descriptors[i * 64 + 62] = Math.sqrt(1 - cosine ** 2);
  }
  const before = query.descriptors.slice();
  assert.equal(await printMatchSupport(query, artwork), 9);
  assert.deepEqual(query.descriptors, before);
  // Scaling both sets preserves the ratio and exercises the non-unit path.
  query.descriptors = query.descriptors.map(x => x * 2);
  artwork.descriptors = artwork.descriptors.map(x => x * 2);
  assert.equal(await printMatchSupport(query, artwork), 9);
});

test('empty and short candidate lists return exactly one score per available print', async () => {
  assert.deepEqual(await verifyMarketPatterns(Buffer.alloc(0), []), []);
  const query = await describePrint(photo, 'photo');
  assert.deepEqual(await verifyMarketPatterns(photo, [sample(query, 7), sample(query, 8)]), [0, 8]);
});

test('24 votes in the first eight keeps other versions in that batch and skips later prints', async () => {
  const query = await describePrint(photo, 'photo');
  const candidates = Array<Print>(33).fill(sample(query, 0));
  candidates[0] = sample(query, 24);
  candidates[7] = sample(query, 8);
  candidates[8] = candidates[0];
  const expected = Array<number>(33).fill(0);
  expected[0] = 24;
  expected[7] = 8;
  assert.deepEqual(await verifyMarketPatterns(photo, candidates), expected);
});

test('a weaker match continues through candidate 32 and preserves candidate order', async () => {
  const query = await describePrint(photo, 'photo');
  const candidates = Array<Print>(48).fill(sample(query, 0));
  candidates[7] = sample(query, 23);
  candidates[31] = sample(query, 24);
  candidates[32] = candidates[31];
  const expected = Array<number>(48).fill(0);
  expected[7] = 23;
  expected[31] = 24;
  assert.deepEqual(await verifyMarketPatterns(photo, candidates), expected);
});

test('rejected camera matches do not stop later prints or recheck strong matches', async () => {
  const query = await describePrint(photo, 'photo');
  const candidates = Array<Print>(34).fill(sample(query, 0));
  candidates[0] = sample(query, 8);
  candidates[32] = sample(query, 8);
  candidates[33] = sample(query, 24);
  const checked: number[] = [];
  const scores = await verifyMarketPatterns(photo, candidates, async i => {
    checked.push(i);
    return i !== 0;
  });
  assert.deepEqual(checked, [0, 32]);
  assert.equal(scores[0], 0);
  assert.deepEqual(scores.slice(32), [8, 24]);
});

test('a six-vote near miss can trigger at most four independent checks at the normal threshold', async () => {
  const query = await describePrint(photo, 'photo');
  const partial = sample(query, 8);
  partial.points.splice(6, 2, { x: 0, y: 0 }, { x: 0, y: 0 });
  const scores = await verifyMarketPatterns(photo, [partial], async i => i !== 2, async near => {
    assert.deepEqual(near, [0]);
    return [partial, sample(query, 9), sample(query, 10), sample(query, 8), sample(query, 24)];
  });
  assert.deepEqual(scores, [6, 6, 0, 10, 8]);
});

test('no match in the first 32 extends verification through 48, with zeroes beyond the cap', async () => {
  const query = await describePrint(photo, 'photo');
  const candidates = Array<Print>(50).fill(sample(query, 0));
  candidates[32] = sample(query, 8);
  candidates[47] = sample(query, 24);
  candidates[48] = candidates[47];
  const expected = Array<number>(50).fill(0);
  expected[32] = 8;
  expected[47] = 24;
  assert.deepEqual(await verifyMarketPatterns(photo, candidates), expected);
});

test('four crops recover distinct prints only within the first 16 when the full photo misses', async () => {
  const query = await describePrint(photo, 'photo');
  const crops = (await describePrintRegions(photo)).map(region => sample(region, 8));
  const candidates = Array<Print>(17).fill(sample(query, 0));
  const expected = Array<number>(17).fill(0);
  for (const [i, crop] of crops.entries()) {
    assert.ok(await printMatchSupport(query, crop) < 8);
    candidates[i * 5] = crop;
    expected[i * 5] = 8;
  }
  candidates[16] = crops[0];
  expected[16] = await printMatchSupport(query, candidates[16]);
  assert.deepEqual(await verifyMarketPatterns(photo, candidates), expected);
});

test('the event loop can run between matches within both full photo and crop passes', async () => {
  const [top] = await describePrintRegions(photo);
  const samplePrint = sample(top, 8);
  let turns = 0;
  const observed: number[] = [];
  const tracked = {
    ...samplePrint,
    get descriptors() {
      observed.push(turns);
      setImmediate(() => { turns++; });
      return samplePrint.descriptors;
    },
  };
  const results = await verifyMarketPatterns(photo, Array<Print>(8).fill(tracked));
  assert.deepEqual(results, Array<number>(8).fill(8));
  assert.equal(observed.length, 16);
  assert.equal(new Set(observed).size, observed.length, 'each comparison should yield to the event loop');
});
