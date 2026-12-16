import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { marketManager } from '@/storage/database/marketManager';
import { beginMarketSearch, marketSearchPage } from './marketImageSearch';

test('full search pool protects polling scans and reclaims completed pages before abandoned scans', async t => {
  const photo = await readFile('public/assets/market-hero/thumbs/dev-market-01.webp');
  const start = () => beginMarketSearch(photo, null, true, '');
  const page = (id: string) => marketSearchPage(id, null, 1, null);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => now);
  let scanTime = 31_000;
  t.mock.method(marketManager, 'imageSearchCandidates', async () => {
    // Exhaust the scan budget. The polling grace period starts at the response.
    now += scanTime;
    return [];
  });
  const oldest = await start();
  assert.ok(oldest);
  assert.equal((await page(oldest))?.processing, true);

  scanTime = 2_000;
  const active = await start();
  assert.ok(active);
  assert.equal((await page(active))?.processing, true);
  scanTime = 0;
  const completed = await start();
  assert.ok(completed);
  for (let i = 0; i < 13; i++) assert.ok(await start());
  assert.equal(await start(), null);

  now += 28_000;
  assert.equal(await start(), null, 'the oldest response is exactly 30 seconds old');
  now++;
  assert.equal((await page(completed))?.processing, false);
  assert.ok(await start());
  assert.equal(await page(completed), null, 'a completed page takes priority over an older idle scan');
  assert.ok(await start());
  assert.equal(await page(oldest), null, 'the idle scan is now over 30 seconds old');
  assert.equal((await page(active))?.processing, false);
});
