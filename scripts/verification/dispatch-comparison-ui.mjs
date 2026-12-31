// Local buyer and reviewer fixtures. Check the rendered pixels, not just the presence of a backing color.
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
const squarePhoto = await sharp(opaque).resize(960,960,{fit:'contain'}).png().toBuffer();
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

async function checkReviewTools(browser, width) {
  const page = await browser.newPage({viewport:{width,height:width === 390 ? 844 : 748},serviceWorkers:'block'});
  const reviewer = {id:'reviewer', username:'测试审核', isAdmin:true};
  const source = '/fixture/source.png', effect = '/fixture/current.png', previous = '/fixture/old.png';
  const item = {jobId:'sample', orderId:order.id, orderNumber:order.orderNumber, title:order.title, status:'review', orderStatus:'in_progress',
    deliveryHours:24, material:'通用', imageOnly:true, hollow:true, sourceImageUrl:source, version:2, currentDraftVersion:2,
    artist:{name:'测试画师'}, reviewOwnership:{canWrite:false}, reviewHistory:[],
    drafts:[previous,effect].map((effectUrl,i)=>({effectUrl,version:i+1,source:'worker',label:`稿件 ${i+1}`,createdAt:now,
      status:i?'review':'returned',checks:{hollow:!!i}}))};
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/api/**',route=>{
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'GET') errors.push(path);
    if (path === '/api/admin/dispatch-reviews') return route.fulfill({json:{items:[item]}});
    const data = path === '/api/user/profile' || path === '/api/auth/refresh' ? reviewer :
      path === '/api/dispatch/orders' ? [{...order,status:'in_progress',artworkReview:{id:item.jobId,status:item.status}}] : [];
    return route.fulfill({json:{success:true,data}});
  });
  let failed = false;
  await page.route('**/fixture/*.png',route=>{
    const url = new URL(route.request().url()).pathname;
    if (url === previous && !failed) { failed=true; return route.fulfill({status:404}); }
    return route.fulfill({body:url===effect ? transparent : url===source ? squarePhoto : opaque, contentType:'image/png'});
  });
  await page.goto(new URL('/dispatch?view=hall&panel=reviews&job=sample',origin).href);
  const compare = page.getByRole('region',{name:'原图与成稿对比'});
  const byName = name=>compare.getByRole('button',{name,exact:true});
  const result = compare.getByRole('img',{name:'独立效果图',exact:true});
  const left = compare.locator('figure').first().locator('div > img');
  await expect(result).toBeVisible();
  await expect(left).toBeVisible();
  await expect(byName('并排')).toHaveAttribute('aria-pressed','true');
  if (width<=610) {
    await expect(compare.getByRole('group',{name:'看图方式'}).getByRole('button')).toHaveText(['并排','滑动','单图']);
    await expect(left).toBeInViewport({ratio:.99});
    await expect(result).toBeInViewport({ratio:.99});
    await expect.poll(async()=> (await result.boundingBox()).x-(await left.boundingBox()).x).toBeGreaterThan(width*.45);
  }
  const originalCanvas = await left.locator('..').evaluate(el=>getComputedStyle(el).backgroundColor);
  await byName('翠绿底').click();
  const fitted = await result.boundingBox();
  const {data,info} = await sharp(await result.screenshot()).removeAlpha().raw().toBuffer({resolveWithObject:true});
  const pixel = (x,y)=>[...data.subarray((y*info.width+x)*3,(y*info.width+x)*3+3)];
  assert.deepEqual(pixel(5,5),[0,190,136]);
  assert.deepEqual(pixel(Math.floor(info.width/2),Math.floor(info.height/2)),[255,204,17]);
  const y = fitted.y+fitted.height*0.35;
  await expect(result.locator('..')).toHaveCSS('cursor','default');
  await expect(left.locator('..')).toHaveCSS('cursor','default');
  await page.mouse.click(fitted.x+fitted.width/2,y);
  assert.equal((await result.boundingBox()).height,fitted.height);
  await byName('成稿原始像素').click();
  await expect.poll(async()=> (await result.boundingBox()).height).toBeGreaterThan(fitted.height*1.5);
  // A square reference can still fit vertically when a tall draft is at 1:1.
  if (width<=610) await byName('同步放大').click();
  const enlarged = await result.boundingBox();
  await expect(left.locator('..')).toHaveCSS('cursor','grab');
  await expect(result.locator('..')).toHaveCSS('cursor','grab');
  const drag = async (image,dy,dx=0) => {
    const box=await image.locator('..').boundingBox();
    const x=box.x+box.width/2, y=box.y+box.height/2;
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x+dx,y+dy,{steps:4});
    await page.mouse.up();
  };
  const before=await left.boundingBox();
  await drag(left,-36);
  await expect.poll(async()=> (await left.boundingBox()).y-before.y).toBeCloseTo(-36,0);
  assert.equal((await result.boundingBox()).y,enlarged.y,'对齐原照时，成稿应留在原处');
  await drag(result,-18);
  // Each translate3d is snapped to whole pixels; opposite half-pixel ties can differ by one.
  await expect.poll(async()=> Math.abs((await result.boundingBox()).y-enlarged.y+18)).toBeLessThanOrEqual(1);
  assert.ok(Math.abs((await left.boundingBox()).y-before.y+54)<2,'成稿带动已对齐的原照');
  await byName('同步放大').click();
  const photoStart = await left.boundingBox(), draftStart = await result.boundingBox();
  await drag(left,0,42);
  await expect.poll(async()=> (await left.boundingBox()).x-photoStart.x).toBeCloseTo(42,0);
  assert.equal((await result.boundingBox()).x,draftStart.x);
  await drag(result,0,28);
  await expect.poll(async()=> (await result.boundingBox()).x-draftStart.x).toBeCloseTo(28,0);
  assert.ok(Math.abs((await left.boundingBox()).x-photoStart.x-70)<2,'方形商品照与竖版成稿应横移相同距离');
  await byName('适应画面').click();
  await byName('成稿原始像素').click();
  const photoReset = await left.boundingBox(), port = await left.locator('..').boundingBox();
  assert.ok(Math.abs(photoReset.x+photoReset.width/2-port.x-port.width/2)<1,'适应画面后不残留原照偏移');
  await byName('适应画面').click();
  await byName('滑动').click();
  const slider=compare.getByRole('slider');
  await slider.press('End');
  await expect(slider).toHaveAttribute('aria-valuenow','95');
  await compare.getByLabel('对照来源').selectOption('1');
  const retry=byName('加载失败，点击重试');
  await expect(retry).toBeVisible();
  await expect(slider).toHaveCount(0);
  await retry.click();
  await expect(left).toHaveAttribute('src',previous);
  await expect(result).toHaveAttribute('src',effect);
  await expect(byName('滑动')).toBeEnabled();
  await expect(left.locator('..')).not.toHaveCSS('background-color',originalCanvas);
  await page.screenshot({path:`${out}/审稿底色与历史稿-${width}.png`});
  await byName('并排').click();
  await byName('成稿原始像素').click();
  const old=await result.boundingBox();
  await drag(left,-26);
  await expect.poll(async()=> (await result.boundingBox()).y-old.y).toBeCloseTo(-26,0);
  await byName(width<=610?'单图':'成稿').click();
  await expect(left).toBeHidden();
  await byName('成稿原始像素').click();
  await expect.poll(async()=> (await result.boundingBox()).width).toBeCloseTo(480,0);
  await byName('同步缩小').click();
  await expect.poll(async()=> (await result.boundingBox()).width).toBeLessThan(480);
  await byName('并排').click();
  await compare.getByLabel('对照来源').selectOption('0');
  await expect(left).toHaveAttribute('src',source);
  await expect(left.locator('..')).toHaveCSS('background-color',originalCanvas);
  Object.assign(item,{status:'intervention',drafts:[],currentDraftVersion:null,reason:'制作中断'});
  await page.reload();
  await expect(compare.getByText('尚未交稿')).toBeVisible();
  await expect(compare.getByRole('group',{name:'检查底色'})).toHaveCount(0);
  await expect(byName('成稿原始像素')).toBeDisabled();
  assert.deepEqual(errors,[]);
  await page.close();
  console.log(width,'PASS review color pixels, cursor, toolbar zoom, failed reference retry, history, layouts and no draft');
}
const browser = await chromium.launch();
try {
  for (const width of [1110,390]) await checkReviewTools(browser,width);
  for (const width of [1280,1061,390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 746 }, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let failOld = true, sheetStatus = 502, visibleOrder = order;
    const sheetRequests = [];
    await page.route('**/api/**', route => {
      const { pathname, searchParams } = new URL(route.request().url());
      const reply = data => route.fulfill({ json: { success: true, data } });
      if (pathname === '/api/user/profile' || pathname === '/api/auth/refresh') return reply(buyer);
      if (pathname === '/api/dispatch/orders') return reply([visibleOrder]);
      if (pathname === base+'/delivery-image' || pathname === base+'/approved-effect') {
        if (searchParams.get('preview') !== '1' || searchParams.has('download')) errors.push('unexpected original');
        if (searchParams.has('backings')) {
          sheetRequests.push(searchParams.get('version'));
          if (pathname !== base+'/approved-effect' || searchParams.get('backings') !== '1') errors.push('invalid sheet URL');
          return route.fulfill(sheetStatus === 200 ? sheetResponse : { status: sheetStatus });
        }
        if (pathname === base+'/delivery-image' && failOld) return route.fulfill({ status: 404 });
        return route.fulfill({ body: searchParams.get('version') === '8' && visibleOrder.deliveryVersions[2].hollow !== false ? transparent : opaque, contentType: 'image/png' });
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
    const sheet = page.getByRole('dialog', { name: '镂空对比图 · 第 2 次返稿' });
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
    const old = page.getByRole('dialog', { name: '镂空对比图 · 首次交付' });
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
    const legacy = page.getByRole('dialog', { name: '镂空对比图 · 第 1 次返稿' });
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
    for (const hollow of [false, true]) {
      visibleOrder = { ...order, hollow: !hollow, deliveryVersions: [versions[0], {...versions[1],hollow:false}, {...versions[2],hollow}] };
      await page.reload();
      const rows = history.getByRole('listitem');
      await expect(rows).toHaveCount(3);
      await expect(button(rows.first(),hollow ? '镂空对比图' : '效果对比图')).toBeVisible();
      await expect(button(rows.nth(1),'效果对比图')).toBeVisible();
      await expect(button(rows.last(),hollow ? '效果对比图' : '镂空对比图')).toBeVisible();
      await expect(button(detail,'镂空对比图')).toHaveCount(hollow ? 2 : 1);
      await detail.getByText('需求与订单信息',{exact:true}).click();
      await expect(detail.getByText(hollow ? '镂空（下单时为实底）' : '实底（下单时为镂空）',{exact:true})).toBeVisible();
      await rows.first().scrollIntoViewIfNeeded();
      await page.screenshot({path:`${out}/交付工艺-${hollow ? '镂空' : '实底'}-${width}.png`});
    }
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(width, 'PASS buyer comparison pixels, zoom, version selection, retry, permissions, legacy panels, 204, URL release, abort');
  }
} finally { await browser.close(); }
