// Run against a local production build. All API data is synthetic. Playwright routing disables HTTP caching.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));
const latency = Number(process.env.NAV_LATENCY_MS ?? 120);
assert.ok(Number.isFinite(latency) && latency >= 0);
const user = {id:'fixture-navigation', username:'导航测试', points:0};
const rows = Array.from({length:36}, (_, i) => ({
  id:`fixture-${i}`, title:`图案 ${i + 1}`, createdAt:new Date(Date.now() - 1000 * i).toISOString(),
  thumbnailUrl:`/assets/market-hero/thumbs/dev-market-${String(i % 18 + 1).padStart(2,'0')}.webp?item=${i}`,
}));
const gallery = rows.slice(0,20).map(row => ({...row, pageTitle:row.title, imageUrl:row.thumbnailUrl}));
const orders = gallery.map(row => ({...row, userId:user.id, orderNumber:`DP-${row.id}`, status:'in_progress',
  sourceImageUrl:row.imageUrl, sourceThumbnailUrl:row.thumbnailUrl, deliveryHours:24, material:'透明壳'}));
const market = rows.map(row => ({...row, status:'approved', previewImageUrl:row.thumbnailUrl, priceCents:490, hasPsd:true}));
const selectors = {
  '/home':['[title="新建文件夹"]','[data-selection-card]'],
  '/dispatch':['main [aria-label="订单状态"]','main article'],
  '/market':['main header h1','main article'],
};
const lists = { '/home':'/api/plugin/captured-images', '/dispatch':'/api/dispatch/orders', '/market':'/api/market/listings' };
const listRequests = requests => requests.filter(r => Object.values(lists).includes(r.path)).map(r => r.path);

async function prepare(page, guest = false) {
  const requests = [], errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', request => {
    const url = new URL(request.url());
    const type = url.pathname.startsWith('/api/') ? 'api' : url.searchParams.has('_rsc') ? 'rsc' : request.resourceType();
    requests.push({type, path:url.pathname, item:url.searchParams.get('item')});
  });
  await page.route('**/*', async route => {
    const {origin:host, pathname} = new URL(route.request().url());
    if (host !== origin.origin) return route.abort();
    await delay(latency);
    if (!pathname.startsWith('/api/')) return route.continue();
    const reply = (data, extra) => route.fulfill({json:{success:true, data, ...extra}});
    if (pathname === '/api/user/profile' || pathname === '/api/auth/refresh') {
      return guest ? route.fulfill({status:401, json:{success:false}}) : reply(user);
    }
    if (pathname === '/api/notifications') return reply({items:[],userId:user.id});
    if (pathname === '/api/plugin/captured-images') return reply(gallery, {pagination:{total:20, nextOffset:20, hasMore:false}});
    if (pathname === '/api/dispatch/orders') return reply(orders, {hasMore:false,
      counts:{all:20, processing:20, review:0, aftersale:0, completed:0, cancelled:0}});
    if (pathname === '/api/market/listings') return reply(market, {total:36});
    return reply([], {total:0,hasMore:false});
  });
  return {requests, errors};
}

// Sample in the browser from the trusted click. Do not count Playwright locator/actionability time.
function observeNavigation(selectors) {
  const visible = el => {
    if (!el?.checkVisibility({opacityProperty:true, visibilityProperty:true})) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
  };
  window.addEventListener('click', event => {
    if (!event.isTrusted || !window.nextTarget) return;
    const target = window.nextTarget;
    window.nextTarget = null;
    const timing = window.navigationTiming = {target};
    const start = performance.now();
    function frame() {
      if (timing !== window.navigationTiming || performance.now() - start > 15000) return;
      if (location.pathname === target) {
        const [main, card] = selectors[target];
        const elapsed = Math.round(performance.now() - start);
        if (visible(document.querySelector(main))) timing.mainMs ??= elapsed;
        const first = document.querySelector(card);
        if (visible(first)) {
          timing.cardMs ??= elapsed;
          const image = first.querySelector('img');
          if (image?.complete && image.naturalWidth > 0 && visible(image)) timing.imageMs ??= elapsed;
        }
        if (timing.mainMs != null && timing.imageMs != null) return;
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }, true);
}

function summarize(requests) {
  const count = type => requests.filter(request => request.type === type).length;
  return {requests:requests.length, documents:count('document'), rsc:count('rsc'), chunks:count('script'),
    images:count('image'), api:requests.filter(r => r.type === 'api').map(r => r.path)};
}

const entry = (page, name) => page.getByRole('button',{name,exact:true}).or(page.getByRole('link',{name,exact:true})).first();
const browser = await chromium.launch();
try {
  // A points event during navigation must not lose the first page request. A slow profile read
  // should cover both entries if the user returns to the library before it finishes.
  {
    const page = await browser.newPage({serviceWorkers:'block'});
    const {requests, errors} = await prepare(page);
    const start = Date.now();
    await page.clock.setFixedTime(start);
    await page.goto(new URL('/home',origin).href);
    await expect(page.locator('[data-selection-card] img').first()).toBeInViewport({timeout:15000});
    await page.clock.setFixedTime(start + 1200);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/user/profile', async route => { await held; await route.fallback(); });
    await page.evaluate(() => window.addEventListener('click', () => {
      window.dispatchEvent(new CustomEvent('userPointsChanged', {detail:{points:17}}));
    }, {capture:true, once:true}));
    const from = requests.length;
    await entry(page,'图市').click();
    await expect(page.locator('main article').first()).toBeVisible({timeout:15000});
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('user')).points)).toBe(17);
    await entry(page,'图库').click();
    await expect(page.locator('[data-selection-card] img').first()).toBeInViewport({timeout:15000});
    const reads = requests.slice(from).filter(r => r.path === '/api/user/profile');
    release();
    console.log('Balance update during navigation', listRequests(requests.slice(from)), 'pending profile reads', reads.length);
    assert.equal(reads.length, 1);
    assert.deepEqual(listRequests(requests.slice(from)), [lists['/market'], lists['/home']]);
    assert.deepEqual(errors, []);
    await page.close();
  }
  for (const width of [1280,390]) {
    const mobile = width < 600;
    const page = await browser.newPage({viewport:{width,height:844}, isMobile:mobile, hasTouch:mobile, serviceWorkers:'block'});
    const {requests, errors} = await prepare(page);
    const click = locator => mobile ? locator.tap() : locator.click();
    await page.addInitScript(observeNavigation, selectors);
    await page.goto(new URL('/home',origin).href);
    await expect(page.locator('[data-selection-card] img').first()).toBeInViewport({timeout:15000});
    await page.waitForTimeout(600);
    console.log(JSON.stringify({width, latency, step:'initial', ...summarize(requests)}));
    assert.deepEqual(requests.filter(r => r.type === 'rsc' && /^\/(profile|admin|plugin)/.test(r.path)), []);
    if (!mobile) {
      await entry(page,'临摹图需').hover();
      await entry(page,'图市').focus();
      await page.waitForTimeout(latency + 50);
    }
    assert.deepEqual(listRequests(requests), [lists['/home']]);
    async function navigate(link, target, step) {
      const start = requests.length;
      await page.evaluate(target => { window.navigationTiming = null; window.nextTarget = target; }, target);
      await click(link);
      await page.waitForURL(url => url.pathname === target, {timeout:15000});
      await page.waitForFunction(() => window.navigationTiming?.imageMs != null && window.navigationTiming.mainMs != null,
        null, {timeout:15000});
      const timing = await page.evaluate(() => window.navigationTiming);
      await page.waitForTimeout(350);
      assert.equal(new URL(page.url()).pathname, target);
      assert.equal(timing.target, target);
      await expect(page.locator(selectors[target][1]).first()).toBeInViewport();
      const summary = summarize(requests.slice(start));
      console.log(JSON.stringify({width, step, ...timing, ...summary}));
      assert.equal(summary.documents, 0);
      assert.deepEqual(listRequests(requests.slice(start)), [lists[target]], step);
      const images = requests.slice(start).filter(r => r.type === 'image' && r.item !== null).map(r => r.item);
      assert.equal(images.length, new Set(images).size, `Repeated thumbnail on ${step}`);
    }
    const logo = page.getByAltText('Logo').first();
    await navigate(entry(page,'临摹图需'), '/dispatch', 'gallery-dispatch');
    await navigate(logo, '/home', 'dispatch-logo');
    await navigate(entry(page,'图市'), '/market', 'gallery-market');
    await navigate(entry(page,'图库'), '/home', 'market-gallery');
    await navigate(entry(page,'图市'), '/market', 'gallery-market-repeat');
    await navigate(entry(page,'临摹图需'), '/dispatch', 'market-dispatch');
    await navigate(entry(page,'图库'), '/home', 'dispatch-gallery');
    await click(entry(page,'图市'));
    await click(entry(page,'临摹图需'));
    await page.waitForURL(url => url.pathname === '/dispatch');
    await page.waitForTimeout(3 * latency + 350);
    await expect(page.locator('main article').first()).toContainText(orders[0].title);
    assert.equal(new URL(page.url()).pathname, '/dispatch');
    console.log(JSON.stringify({width, step:'total', ...summarize(requests)}));
    await navigate(entry(page,'图市'), '/market', 'dispatch-market');
    const beforeSearch = requests.length;
    await page.getByLabel('搜索素材', {exact:true}).fill('图案');
    await page.getByLabel('搜索素材', {exact:true}).press('Enter');
    await page.waitForTimeout(latency + 300);
    assert.deepEqual(listRequests(requests.slice(beforeSearch)), [lists['/market']]);
    // The active tab is a scroll-to-top shortcut. Do not lose a user's filter on a second tap.
    await click(entry(page,'图市'));
    await expect(page.getByLabel('搜索素材', {exact:true})).toHaveValue('图案');
    const menu = page.getByRole('navigation', {name:'工作区'});
    const box = await menu.boundingBox();
    assert.ok(box && (mobile ? box.height <= 65 && box.y + box.height === 844 : box.x + box.width <= 100));
    assert.deepEqual(requests.filter(r => r.type === 'document').map(r => r.path), ['/home']);
    assert.deepEqual(errors, []);
    await page.close();
  }
  // Click before the initial profile check completes. Navigation must still follow the actual session.
  for (const guest of [false, true]) {
    const page = await browser.newPage({serviceWorkers:'block'});
    const {requests, errors} = await prepare(page, guest);
    let release;
    const holdProfile = new Promise(resolve => { release = resolve; });
    await page.route('**/api/user/profile', async route => { await holdProfile; await route.fallback(); });
    await page.goto(new URL('/market',origin).href, {waitUntil:'domcontentloaded'});
    await entry(page,'临摹图需').click();
    await page.waitForURL(url => url.pathname === '/dispatch', {timeout:10000});
    assert.deepEqual(listRequests(requests), []);
    release();
    if (guest) await page.waitForURL(url => url.pathname === '/login' && url.searchParams.get('next') === '/dispatch');
    else await expect(page.locator('main article').first()).toContainText(orders[0].title);
    assert.deepEqual(listRequests(requests), guest ? [] : [lists['/dispatch']]);
    assert.deepEqual(errors, []);
    await page.close();
  }
  for (const [name, target] of [['图库','/home'],['临摹图需','/dispatch']]) {
    const page = await browser.newPage({serviceWorkers:'block'});
    const {requests, errors} = await prepare(page, true);
    await page.goto(new URL('/market',origin).href);
    await expect(page.getByRole('link',{name:/登录/}).first()).toBeVisible();
    await entry(page,name).click();
    await page.waitForURL(url => url.pathname === '/login' && url.searchParams.get('next') === target);
    assert.deepEqual(requests.filter(r => ['/api/plugin/captured-images','/api/dispatch/orders'].includes(r.path)), []);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('Guest redirects and rapid navigation passed');
} finally { await browser.close(); }
