// Local buyer fixtures. Check the rendered pixels, not just the presence of a backing color.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import sharp from 'sharp';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));
const out = process.env.SCREENSHOT_DIR || '.cache/dispatch-comparison-ui';
await mkdir(out, { recursive: true });
const buyer = { id: 'buyer', username: '测试买家' };
const now = new Date().toISOString();
const base = '/api/dispatch/orders/sample';
const versions = ['delivery-image?version=0', 'approved-effect?version=5', 'approved-effect?version=8'].map((path, version) => ({
  version, hasSourceFile: false, comparisonImageUrl: `${base}/${path}`, deliveredAt: now,
}));
const order = { id: 'sample', orderNumber: 'DPsample', title: '镂空彩绘', material: '通用', userId: buyer.id,
  createdAt: now, deliveredAt: now, status: 'delivered', sourceImageUrl: '/assets/phone-case-demo.jpg',
  comparisonImageUrl: versions[2].comparisonImageUrl, hollow: true, deliveryVersions: versions, revisionCount: 2,
  designerName: '测试画师', deliveryHours: 24, hasSourceFile: false, hasAfterSale: false, hasOpenTickets: false };
const transparent = await sharp({ create: { width: 480, height: 960, channels: 4, background: '#00000000' } })
  .composite([{ input: { create: { width: 200, height: 200, channels: 4, background: '#ffcc11' } } }]).png().toBuffer();
const opaque = await sharp(transparent).flatten({background:'#fff'}).png().toBuffer();
const form = new FormData();
for (const [name,background] of [['pink','#ed007d'],['green','#00be88'],['blue','#2443df']]) {
  const bytes = await sharp(transparent).flatten({background}).webp({lossless:true}).toBuffer();
  form.append(name,new Blob([bytes],{type:'image/webp'}),name+'.webp');
}
const multipart = new Response(form);
const sheetResponse = {body:Buffer.from(await multipart.arrayBuffer()), contentType:multipart.headers.get('content-type')};

async function checkPanels(sheet, src) {
  await expect(sheet.getByRole('img')).toHaveCount(4);
  for (const [name, rgb] of [['品红底',[237,0,125]], ['翠绿底',[0,190,136]], ['亮蓝底',[36,67,223]]]) {
    const img = sheet.getByRole('img', { name, exact: true });
    await expect(img).toHaveAttribute('src', src);
    const { data, info } = await sharp(await img.screenshot()).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const pixel = (x,y) => [...data.subarray((y*info.width+x)*3,(y*info.width+x)*3+3)];
    assert.deepEqual(pixel(6,6),rgb);
    assert.deepEqual(pixel(Math.floor(info.width/2),Math.floor(info.height/2)),[255,204,17]);
  }
}
const browser = await chromium.launch();
try {
  for (const width of [1280,1061,390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 746 }, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let failOld = true, sheetStatus = 502;
    const sheetRequests = [];
    await page.route('**/api/**', route => {
      const { pathname, searchParams } = new URL(route.request().url());
      const reply = data => route.fulfill({ json: { success: true, data } });
      if (pathname === '/api/user/profile' || pathname === '/api/auth/refresh') return reply(buyer);
      if (pathname === '/api/dispatch/orders') return reply([order]);
      if (pathname === base+'/delivery-image' || pathname === base+'/approved-effect') {
        if (searchParams.get('preview') !== '1' || searchParams.has('download')) errors.push('unexpected original');
        if (searchParams.has('backings')) {
          sheetRequests.push(searchParams.get('version'));
          if (pathname !== base+'/approved-effect' || searchParams.get('backings') !== '1') errors.push('invalid sheet URL');
          return route.fulfill(sheetStatus === 200 ? sheetResponse : { status: sheetStatus });
        }
        if (pathname === base+'/delivery-image' && failOld) return route.fulfill({ status: 404 });
        return route.fulfill({ body: searchParams.get('version') === '8' ? transparent : opaque, contentType: 'image/png' });
      }
      if (pathname.startsWith('/api/admin/') || route.request().method() !== 'GET') errors.push(pathname);
      return reply([]);
    });
    await page.goto(new URL('/dispatch?view=mine&order=sample&files=1', origin).href);
    const button = (scope, name) => scope.getByRole('button', { name, exact: true });
    const detail = page.getByRole('dialog', { name: order.title, exact: true });
    const history = detail.getByRole('region', { name: '交付版本记录' });
    const current = button(detail,'镂空对比图').first();
    await current.click();
    const sheet = page.getByRole('dialog', { name: '镂空对比图 · V3' });
    await checkPanels(sheet,versions[2].comparisonImageUrl + '&preview=1');
    assert.ok(await sheet.evaluate(node=>node.scrollWidth<=node.clientWidth+1 && node.scrollHeight<=node.clientHeight+1));
    await page.screenshot({ path: `${out}/镂空对比-${width}.png` });
    const green = sheet.getByRole('img',{name:'翠绿底'});
    const before = await green.boundingBox();
    await button(sheet,'放大翠绿底').click();
    await expect(sheet.getByRole('img')).toHaveCount(1);
    const enlarged = await green.boundingBox();
    assert.ok(enlarged.width >= before.width * 1.9, `Expected 2x zoom: ${before.width} -> ${enlarged.width}`);
    assert.ok(enlarged.height >= before.height * 1.9);
    assert.ok(await sheet.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1));
    await page.screenshot({ path: `${out}/镂空放大-${width}.png` });
    await button(sheet,'缩小翠绿底').click();
    await expect(sheet.getByRole('img')).toHaveCount(4);
    assert.equal((await green.boundingBox()).width, before.width);
    await button(sheet,'关闭对比图').click();
    await expect(current).toBeFocused();
    await button(history,'镂空对比图').last().click();
    const old = page.getByRole('dialog', { name: '镂空对比图 · V1' });
    await expect(old.getByRole('alert')).toBeVisible();
    failOld = false;
    await button(old,'重新加载').click();
    await expect(old.getByRole('status')).toHaveText('本版效果图未检测到透明区域');
    await expect(old.getByRole('img')).toHaveCount(2);
    await expect(old.getByRole('img', { name:'交付效果图' })).toHaveAttribute('src', versions[0].comparisonImageUrl + '&preview=1&retry=1');
    await page.screenshot({ path: `${out}/不透明-${width}.png` });
    await page.keyboard.press('Escape');
    await expect(old).not.toBeVisible();
    await expect(detail).toBeVisible();
    assert.deepEqual(sheetRequests,[]);

    const showLegacy = button(history,'镂空对比图').nth(1);
    const legacy = page.getByRole('dialog', { name: '镂空对比图 · V2' });
    await showLegacy.click();
    await expect(legacy.getByRole('alert')).toBeVisible();
    sheetStatus = 200;
    await button(legacy,'重新加载').click();
    await checkPanels(legacy,/^blob:/);
    const blobs = await legacy.locator('img[src^="blob:"]').evaluateAll(images => images.map(image => image.src));
    await button(legacy,'放大亮蓝底').click();
    await expect(legacy.getByRole('img')).toHaveCount(1);
    await button(legacy,'缩小亮蓝底').click();
    await page.screenshot({path:`${out}/历史审稿彩底-${width}.png`});
    await button(legacy,'关闭对比图').click();
    await expect.poll(() => page.evaluate(urls => Promise.all(urls.map(url=>fetch(url).then(()=>true,()=>false))),blobs))
      .toEqual([false,false,false]);
    assert.deepEqual(sheetRequests,['5','5']);
    sheetStatus = 204;
    await showLegacy.click();
    await expect(legacy.getByRole('status')).toHaveText('本版效果图未检测到透明区域');
    await button(legacy,'关闭对比图').click();
    await page.evaluate(() => {
      CanvasRenderingContext2D.prototype.getImageData = () => { throw new DOMException('cross-origin', 'SecurityError'); };
    });
    await showLegacy.click();
    await expect(legacy.getByRole('img')).toHaveCount(4);
    await expect(legacy.getByRole('status')).toHaveCount(0);
    await button(legacy,'关闭对比图').click();
    assert.deepEqual(sheetRequests,['5','5','5','5']);
    await page.evaluate(() => {
      const send = window.fetch;
      window.fetch = (url, options) => {
        if (!String(url).includes('backings=1')) return send(url, options);
        window.pendingBackings = options.signal;
        return new Promise((_,reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
      };
    });
    await showLegacy.click();
    await page.waitForFunction(() => window.pendingBackings?.aborted === false);
    await button(legacy,'关闭对比图').click();
    await page.waitForFunction(() => window.pendingBackings.aborted);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(width, 'PASS buyer comparison pixels, zoom, version selection, retry, permissions, legacy panels, 204, URL release, abort');
  }
} finally { await browser.close(); }
