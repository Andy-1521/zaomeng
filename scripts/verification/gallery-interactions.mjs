// Local-only browser regression. HOME_BASELINE=1 collects the same metrics on the previous version.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));
const baseline = process.env.HOME_BASELINE === '1';
const out = process.env.SCREENSHOT_DIR || '.cache/gallery-interactions';
await mkdir(out, {recursive:true});
const user = { id: 'gallery-test', username: '测试买家', points: 0 };
const images = Array.from({ length: 20 }, (_, i) => ({
  id: `material-${i}`, pageTitle: `素材 ${i} & 样图`, createdAt: new Date(Date.now() - i * 1000).toISOString(),
  imageUrl: `/assets/market-hero/thumbs/dev-market-01.webp?ref=${i}&test=1`,
}));
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: {width, height:844}, serviceWorkers:'block' });
    const documents = [], errors = [], search = [];
    let profiles = 0;
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', request => {
      if (request.resourceType() === 'document') documents.push(new URL(request.url()).pathname);
    });
    await page.route('**/api/**', async route => {
      const request = route.request(), {pathname} = new URL(request.url());
      const reply = (data, extra) => route.fulfill({json:{success:true, data, ...extra}});
      if (pathname === '/api/user/profile') {
        profiles++;
        await new Promise(resolve => setTimeout(resolve, 120));
        return reply(user);
      }
      if (pathname === '/api/auth/refresh') return reply(user);
      if (pathname === '/api/notifications') return reply({items:[], userId:user.id});
      if (pathname === '/api/plugin/captured-images') return reply(images, {pagination:{total:20, nextOffset:20, hasMore:false}});
      if (pathname === '/api/market/image-search') search.push(request.postData());
      return reply([], {total:0, hasMore:false});
    });
    await page.goto(new URL('/home', origin).href);
    const first = page.locator('[data-selection-card]').first();
    const bar = page.locator('[data-role="selection-action-bar"]');
    const button = name => bar.getByRole('button', {name, exact:true});
    await first.click({timeout:15000});
    await expect(button('派单')).toBeVisible();
    if (!baseline && width < 640) {
      const uncategorized = page.getByRole('button', {name:'未分类', exact:true});
      for (const size of [320, 375, width]) {
        await page.setViewportSize({width:size, height:844});
        await expect(uncategorized).toBeInViewport({ratio:1});
        await page.getByTitle('新建文件夹').click();
        const input = page.getByPlaceholder('文件夹名称');
        await expect(input).toBeInViewport({ratio:1});
        await expect(uncategorized).toBeInViewport({ratio:1});
        await expect(page.getByRole('combobox', {name:'移动到文件夹'})).toBeInViewport({ratio:1});
        await page.screenshot({path:`${out}/folder-${size}.png`});
        await input.press('Escape');
        await expect(input).toBeHidden();
      }
    }
    const scrollReads = await first.evaluate(async node => {
      const original = node.getBoundingClientRect.bind(node);
      let reads = 0;
      node.getBoundingClientRect = () => { reads++; return original(); };
      for (let i = 0; i < 25; i++) {
        window.dispatchEvent(new Event('scroll'));
        await new Promise(requestAnimationFrame);
      }
      delete node.getBoundingClientRect;
      return reads;
    });
    const firstProfiles = profiles;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => profiles).toBe(firstProfiles + 1);
    const start = Date.now();
    await button('派单').click();
    await expect(page.getByRole('dialog', {name:'发布彩绘需求'})).toBeVisible({timeout:15000});
    const openMs = Date.now() - start;
    const params = new URL(page.url()).searchParams;
    assert.equal(params.get('image'), images[0].imageUrl);
    assert.equal(params.get('name'), images[0].pageTitle);
    await page.screenshot({path:`${out}/publish-${width}.png`});
    await page.goBack();
    await page.waitForURL(url => url.pathname === '/home');
    await expect(first).toBeVisible({timeout:10000});
    if (!await bar.isVisible()) await first.click();
    await button('更多工具').click();
    await expect(button('图市搜索')).toBeVisible();
    await page.screenshot({path:`${out}/tools-${width}.png`});
    await button('图市搜索').click();
    await expect.poll(() => search.length, {timeout:15000}).toBe(1);
    assert.ok(search[0]?.includes(images[0].imageUrl));
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({width, firstProfiles, scrollReads, openMs, documents}));
    if (!baseline) {
      assert.equal(firstProfiles, 1);
      assert.equal(scrollReads, 0);
      assert.deepEqual(documents, ['/home']);
    }
    await page.close();
  }
  const guest = await browser.newPage({serviceWorkers:'block'});
  const privateReads = [];
  await guest.route('**/api/**', route => {
    const {pathname} = new URL(route.request().url());
    if (pathname === '/api/user/profile') return route.fulfill({status:401, json:{success:false}});
    if (pathname === '/api/plugin/captured-images') privateReads.push(pathname);
    return route.fulfill({json:{success:true,data:[],total:0}});
  });
  const login = url => url.pathname === '/login' && url.searchParams.get('next') === '/home';
  await guest.goto(new URL('/market', origin).href);
  await expect(guest.getByRole('link', {name:'登录'}).first()).toBeVisible({timeout:10000});
  await guest.getByRole('button', {name:'图库', exact:true}).click();
  await guest.waitForURL(login, {timeout:10000});
  await guest.goto(new URL('/home', origin).href);
  await guest.waitForURL(login, {timeout:10000});
  assert.deepEqual(privateReads, []);
  await guest.close();
  console.log('Guest gallery redirects passed');
} finally { await browser.close(); }
