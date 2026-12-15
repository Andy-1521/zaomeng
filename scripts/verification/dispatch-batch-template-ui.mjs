// Exercise the local gallery dialog with isolated upload and order responses.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost','127.0.0.1'].includes(origin.hostname));
const out = process.env.SCREENSHOT_DIR || '.cache/batch-template';
await mkdir(out,{recursive:true});
const browser = await chromium.launch();
try {
  for (const width of [1280,390]) {
    const page = await browser.newPage({viewport:{width,height:844},serviceWorkers:'block'});
    const buyer = {id:'buyer',username:'测试买家',ordinaryCents:2000,vipCents:0};
    const items = [1,2].map(i=>({id:String(i),imageUrl:'/assets/phone-case-demo.jpg?id='+i,createdAt:new Date().toISOString()}));
    const uploads = [], orders = [], errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/api/**', async route=>{
      const request=route.request(), path=new URL(request.url()).pathname;
      const send = json=>route.fulfill({json:{success:true,...json}});
      if (path==='/api/user/profile'||path==='/api/auth/refresh') return send({data:buyer});
      if (path==='/api/plugin/captured-images') return send({data:items,pagination:{total:2,hasMore:false,nextOffset:2}});
      if (path==='/api/dispatch/templates' && request.method()==='POST') {
        uploads.push(request.postDataBuffer().length);
        if (uploads.length===2) return route.fulfill({status:400,json:{message:'模板格式错误'}});
        return send({key:`dispatch-templates/users/buyer/${uploads.length}.psd`,name:uploads.length===1?'初版.psd':'四区定制.psd'});
      }
      if (path==='/api/dispatch/templates') return route.fulfill({path:'public/assets/phone-case-demo.jpg',headers:{'X-Canvas-Width':'1344','X-Canvas-Height':'2696'}});
      if (path==='/api/dispatch/orders/batch') {
        const data=request.postDataJSON();
        if (data.action==='check') return send({duplicates:[-1,-1],previous:[false,false]});
        orders.push(data);
        return send({count:2});
      }
      return send({data:[]});
    });
    await page.goto(new URL('/home',origin).href);
    const cards = page.locator('[data-selection-card]');
    for (const i of [0,1]) await cards.nth(i).click({timeout:12000});
    await page.getByText('批量下单',{exact:true}).first().click({timeout:5000});
    const notes=['首行签名和次行签名独立','眼白与瞳仁分开'];
    for (const i of [0,1]) await page.getByLabel('备注 '+(i+1),{exact:true}).fill(notes[i]);
    await page.getByRole('combobox',{name:'PSD 模板'}).selectOption('自定义');
    const confirm=page.getByRole('button',{name:/确认发布 2 单/});
    await expect(confirm).toBeDisabled();
    const upload=()=>page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles(process.env.PSD_SAMPLE || {name:'sample.psd',mimeType:'application/octet-stream',buffer:Buffer.from('sample')});
    await upload();
    await expect(page.getByText('初版.psd',{exact:true})).toBeVisible();
    await upload();
    await expect(page.getByText('模板格式错误')).toBeVisible();
    await expect(confirm).toBeDisabled();
    await upload();
    await expect(page.getByText('四区定制.psd',{exact:true})).toBeVisible();
    await expect(confirm).toBeEnabled();
    await expect(page.getByText(/原文件预览/)).toBeVisible();
    assert.ok(await page.evaluate(()=>Array.from(document.querySelectorAll('dialog[open]')).every(d=>d.scrollWidth<=d.clientWidth+1)));
    await page.screenshot({path:`${out}/批量替换-${width}.png`});
    await confirm.click();
    await expect(page.getByText(/已发布 2 笔订单/)).toBeVisible();
    assert.equal(orders.length,1);
    assert.equal(orders[0].materialTemplate.key,'dispatch-templates/users/buyer/3.psd');
    assert.equal(orders[0].material,'自定义');
    assert.deepEqual(orders[0].items.map(i=>i.note),notes);
    assert.deepEqual(errors,[]);
    console.log(width,'PASS',uploads,orders[0].materialTemplate.name);
    await page.close();
  }
} finally {await browser.close();}
