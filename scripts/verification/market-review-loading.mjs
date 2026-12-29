import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

const browser = await chromium.launch();
try {
  for (const width of [1280,390]) {
    const page = await browser.newPage({viewport:{width,height:844}});
    const user = {id:'admin', username:'验收', isAdmin:true};
    let reads=0;
    await page.route('**/api/**', async route=>{
      const {pathname, searchParams} = new URL(route.request().url());
      const reply = data=>route.fulfill({json:{success:true,data}});
      if (pathname==='/api/user/profile') return reply(user);
      if (pathname==='/api/notifications') return reply({items:[],userId:user.id});
      if (pathname==='/api/market/listings') return reply([{id:'sample',title:'测试预览',priceCents:490,category:'彩绘',
        status:'pending',createdAt:new Date().toISOString(),thumbnailUrl:'/assets/market-hero/thumbs/dev-market-01.webp',
        previewImageUrl:'/api/market/preview?id=sample&kind=image'}]);
      if (pathname==='/api/market/preview' && searchParams.get('kind')==='image') {
        reads++;
        await new Promise(resolve=>setTimeout(resolve,850));
        if (reads===2) return route.fulfill({status:503});
        return route.fulfill({path:'public/assets/market-hero/thumbs/dev-market-01.webp',contentType:'image/webp'});
      }
      return reply([]);
    });
    await page.goto('http://localhost:5001/market');
    const button=page.getByRole('button',{name:/查看测试预览/});
    await expect.poll(()=>button.locator('img').evaluate(img=>img.naturalWidth)).toBeGreaterThan(0);
    assert.equal(reads,0);
    const dialog=page.getByRole('dialog');
    await button.evaluate(btn=>btn.addEventListener('click',()=>window.start=performance.now(),{once:true}));
    await button.click();
    await dialog.waitFor();
    const visible=await dialog.evaluate(async node=>{
      while (![...node.querySelectorAll('figure img')].some(img=>img.naturalWidth && img.getBoundingClientRect().width)) {
        if (performance.now()-window.start>4000) throw Error('preview timeout');
        await new Promise(requestAnimationFrame);
      }
      return Math.round(performance.now()-window.start);
    });
    const full = dialog.getByRole('img',{name:'整图预览'});
    if (!process.env.BASELINE) {
      assert.ok(visible<600);
      await expect(dialog.getByRole('button',{name:'通过审核'})).toBeDisabled();
    }
    await expect.poll(()=>full.evaluate(img=>img.naturalWidth)).toBeGreaterThan(0);
    console.log({width,firstVisibleMs:visible,reads});
    assert.equal(reads,1);
    if (!process.env.BASELINE) {
      await expect(dialog.locator('figure img')).toHaveCount(1);
      await expect(dialog.getByRole('button',{name:'通过审核'})).toBeEnabled();
      await dialog.getByRole('button',{name:'关闭详情'}).click();
      await button.click();
      await dialog.getByRole('button',{name:'重新加载整图'}).click({timeout:5000});
      await expect(dialog.getByRole('button',{name:'通过审核'})).toBeEnabled();
      assert.equal(reads,3);
    }
    await page.close();
  }
} finally { await browser.close(); }
