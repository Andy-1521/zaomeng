// Run against a local build only. Use HOME_BASELINE=1 to measure an older build.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));
const baseline = process.env.HOME_BASELINE === '1';
const out = process.env.SCREENSHOT_DIR || '.cache/home-library-performance';
await mkdir(out, { recursive: true });
const user = { id: 'local-gallery', username: '本地图库', points: 0 };
const image = (group, i) => `/assets/market-hero/thumbs/dev-market-01.webp?${group}=${i}`;
const createdAt = i => new Date(Date.now() - (i + 4000) * 60000).toISOString();
const browser = await chromium.launch();
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' });
    const errors = [], gallery = [], orders = [], history = [], thumbnails = new Set();
    const notifications = [];
    let pending = true;
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const search = new URL(request.url()).searchParams;
      if (search.has('order')) thumbnails.add(search.get('order'));
    });
    await page.route('**/api/**', async route => {
      const { pathname, searchParams } = new URL(route.request().url());
      const respond = (data, extra) => route.fulfill({ json: { success: true, data, ...extra } });
      if (pathname === '/api/user/profile' || pathname === '/api/auth/refresh') return respond(user);
      if (pathname === '/api/notifications') {
        notifications.push(route.request().headers()['if-none-match']);
        if (notifications.at(-1) === '"empty"') return route.fulfill({status:304});
        return route.fulfill({headers:{etag:'"empty"'},json:{success:true,data:{items:[],userId:user.id}}});
      }
      if (pathname === '/api/plugin/captured-images') {
        const scope = searchParams.get('scope');
        const limit = Number(searchParams.get('limit')), offset = Number(searchParams.get('offset'));
        const total = scope === 'favorite' ? 29 : 10000;
        const data = Array.from({ length: Math.min(limit, total - offset) }, (_, index) => {
          const n = offset + index + (scope === 'favorite' ? 300 : 0);
          return { id: `material-${n}`, imageUrl: image('original', n), thumbnailUrl: image('thumb', n),
            isFavorite: n >= 300 && n < 329, createdAt: createdAt(n) };
        });
        gallery.push([scope, offset, data.length]);
        const nextOffset = offset + data.length;
        return respond(data, { pagination: { offset, limit, total, nextOffset, hasMore: nextOffset < total } });
      }
      if (pathname === '/api/task/orders' || pathname === '/api/user/transactions') {
        const isOrders = pathname === '/api/task/orders';
        (isOrders ? orders : history).push(searchParams.get('limit'));
        const data = Array.from({ length: isOrders ? 160 : 1 }, (_, i) => ({
          id: `test-${i}`, orderNumber: `ORDER-${i}`, toolPage: 'AI生图', description: '测试图',
          status: i === 0 && pending ? '处理中' : '成功', createdAt: createdAt(i),
          resultData: image('result', i), thumbnailUrls: [image('order', i)],
        }));
        return respond(data);
      }
      return respond([]);
    });
    await page.goto(new URL('/home', origin).href, { waitUntil: 'domcontentloaded' });
    const cards = page.locator('[data-selection-card]');
    const click = name => page.getByRole('button', { name, exact: typeof name === 'string' }).first().click();
    const shot = name => page.screenshot({ path: `${out}/${name}-${width}.png` });
    await expect(cards.first()).toBeVisible({ timeout: 20000 });
    await expect.poll(() => cards.first().locator('img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    await page.waitForTimeout(1650);
    const initialRows = await cards.count(), initialRequests = gallery.length;
    if (!baseline) assert.deepEqual([initialRows, initialRequests], [20, 1]);
    await shot('gallery');
    await click(/^加载更多/);
    await expect.poll(() => gallery.some(([s, n]) => s === 'all' && n === 20)).toBe(true);
    if (!baseline) await expect(cards).toHaveCount(80);
    await click(/^收藏/);
    await expect(cards).toHaveCount(20);
    await click(/^加载更多/);
    await expect(cards).toHaveCount(29);
    await click(/^全部/);
    await expect(cards).toHaveCount(109);
    await click('订单');
    await expect(cards).toHaveCount(159);
    await expect.poll(() => thumbnails.size).toBeGreaterThan(0);
    await page.waitForTimeout(450);
    const loadedOrders = thumbnails.size;
    await shot('orders');
    await page.evaluate(() => {
      for (let i = 0; i < 5; i++) window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }));
    });
    await page.waitForTimeout(300);
    const unrelatedLoads = history.length;
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('taskHistoryUpdated', { detail: { highlight: false } })));
    await expect.poll(() => history.length).toBeGreaterThan(unrelatedLoads);
    const visibility = hidden => page.evaluate(value => {
      Object.defineProperty(document, 'hidden', { configurable: true, value });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'hidden' : 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    await visibility(true);
    const beforeHide = [orders.length, history.length];
    await page.waitForTimeout(6500);
    const hiddenReads = [orders.length - beforeHide[0], history.length - beforeHide[1]];
    pending = false;
    await visibility(false);
    if (!baseline) {
      await expect(cards).toHaveCount(160);
      await expect.poll(() => history.length).toBeGreaterThan(beforeHide[1]);
      assert.deepEqual(hiddenReads, [0, 0]);
      assert.equal(unrelatedLoads, 0);
      assert.ok(loadedOrders < 24);
      assert.deepEqual(gallery, [['all', 0, 20], ['all', 20, 60], ['favorite', 0, 20], ['favorite', 20, 9]]);
      await expect.poll(() => notifications.at(-1)).toBe('"empty"');
      assert.equal(notifications.length,2);
      await expect.poll(() => cards.evaluateAll(nodes => {
        const last = nodes.at(-1);
        last?.scrollIntoView({block:'center',behavior:'instant'});
        return last?.querySelector('img')?.naturalWidth || 0;
      })).toBeGreaterThan(0);
      assert.ok(thumbnails.size > loadedOrders);
      await page.reload();
      await expect(cards).toHaveCount(20);
      let release;
      const delayed = new Promise(resolve => {release=resolve;});
      await page.route('**/api/plugin/captured-images?*scope=favorite*', async route => {
        await delayed;
        await route.fallback();
      }, {times:1});
      const requested = page.waitForRequest(r=>r.url().includes('scope=favorite'));
      await click(/^收藏/);
      await requested;
      await click(/^全部/);
      release();
      await page.waitForTimeout(300);
      await click(/^加载更多/);
      await expect(cards).toHaveCount(80);
      await click(/^收藏/);
      await expect(cards).toHaveCount(20);
      const shortcut = page.getByRole('link', {name:'临摹图需', exact:true});
      const library = page.getByRole('link', {name:'图库', exact:true});
      await expect(library).toHaveAttribute('aria-current', 'page');
      const a = await library.boundingBox(), b = await shortcut.boundingBox();
      assert.ok(a && b && (width < 640 ? b.x >= a.x + a.width : b.y >= a.y + a.height));
      await shortcut.click();
      await page.waitForURL(url => url.pathname === '/dispatch');
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ width, initialRows, initialRequests, loadedOrders, unrelatedLoads, hiddenReads, gallery:gallery.slice(0,4) }));
    await page.close();
  }
} finally {
  await browser.close();
}
