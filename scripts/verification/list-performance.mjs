// Exercise the built UI with a fixed-size window over a large synthetic catalogue.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['127.0.0.1','localhost'].includes(origin.hostname));
const out = process.env.SCREENSHOT_DIR || '.cache/list-performance';
const baseline = process.env.LIST_BASELINE === '1';
await mkdir(out,{recursive:true});
const browser = await chromium.launch();
try {
  for (const width of [390,1280]) for (const view of ['dispatch','market']) {
    const page = await browser.newPage({viewport:{width,height:844},serviceWorkers:'block'});
    const user = {id:'buyer',username:'本地测试'};
    const images = new Set(), errors = [], reads = [];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{
      const url = new URL(r.url());
      if (url.searchParams.has('thumb')) images.add(url.searchParams.get('thumb'));
      if (url.searchParams.has('full')) errors.push('original requested');
    });
    await page.route('**/api/**', async route=>{
      const {pathname,searchParams:q} = new URL(route.request().url());
      const reply = (data,extra) => route.fulfill({json:{success:true,data,...extra}});
      if (pathname==='/api/user/profile') return reply(user);
      if (pathname==='/api/notifications') return reply({items:[],userId:user.id});
      if (pathname==='/api/dispatch/orders' || pathname==='/api/market/listings') {
        const size = Number(q.get('pageSize') || 100), n = Number(q.get('page') || 1);
        reads.push([size,n]);
        const rows = Array.from({length:size},(_,i)=>{
          const id = (n-1)*size+i+1;
          const thumbnailUrl = `/assets/market-hero/thumbs/dev-market-${String(i%18+1).padStart(2,'0')}.webp?thumb=${id}`;
          const original = `/assets/phone-case-demo.jpg?full=${id}`;
          const row = {id:`item-${id}`,title:`图案 ${id}`,createdAt:new Date().toISOString()};
          return view==='dispatch' ? {...row,userId:user.id,status:'in_progress',orderNumber:`DP${id}`,sourceThumbnailUrl:thumbnailUrl,
            sourceImageUrl:original,material:'透明壳',deliveryHours:24} : {...row,previewImageUrl:original,thumbnailUrl,category:'彩绘',
            status:'approved',priceCents:490,pricePoints:0,hasPsd:true,psdLayerCount:3};
        });
        return reply(rows,{total:10000,hasMore:true});
      }
      return reply([]);
    });
    await page.goto(new URL('/'+view,origin).href);
    const cards = page.locator('main article').filter({hasText:/图案 \d+/});
    const size = view==='market' ? 36 : baseline ? 100 : 20;
    await expect(cards).toHaveCount(size,{timeout:10000});
    await expect.poll(()=>cards.first().locator('img').evaluateAll(img=>img[0]?.naturalWidth || 0)).toBeGreaterThan(0);
    await page.waitForTimeout(650);
    const initial = images.size;
    await page.screenshot({path:`${out}/${view}-${width}.png`});
    const nav = page.getByRole('navigation',{name:view==='market'?'素材分页':'订单分页'});
    await nav.getByText('下一页').click();
    await expect(cards.getByText(`图案 ${size+1}`,{exact:true})).toBeVisible();
    await page.waitForTimeout(450);
    const scroll = await page.evaluate(()=>window.scrollY);
    console.log({view,width,initial,reads,scroll});
    if (!baseline) {
      assert.ok(initial < size);
      await expect(cards.first()).toBeInViewport();
      await expect.poll(()=>images.has(String(size+1))).toBe(true);
    }
    await nav.getByText('上一页').click();
    await expect(cards.getByText('图案 1',{exact:true})).toBeVisible();
    assert.deepEqual(errors,[]);
    await page.close();
  }
} finally { await browser.close(); }
