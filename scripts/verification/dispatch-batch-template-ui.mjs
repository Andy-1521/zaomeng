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
    const page = await browser.newPage({viewport:{width,height:844},serviceWorkers:'block',
      ...(width===390 && {userAgent:'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36'})});
    const buyer = {id:'buyer',username:'测试买家',ordinaryCents:2000,vipCents:0};
    const items = [1,2].map(i=>({id:String(i),imageUrl:'/assets/phone-case-demo.jpg?id='+i,createdAt:new Date(Date.now()-i*1000).toISOString()}));
    const uploads = [], orders = [], checks = [], errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/api/**', async route=>{
      const request=route.request(), path=new URL(request.url()).pathname;
      const send = json=>route.fulfill({json:{success:true,...json}});
      if (path==='/api/user/profile'||path==='/api/auth/refresh') return send({data:buyer});
      if (path==='/api/dispatch/templates/library') return send({data:{version:0,items:[],defaultKey:null}});
      if (path==='/api/notifications/push') return send({enabled:true,hasDevice:false,accountId:buyer.id,audience:'buyer',publicKey:'preview'});
      if (path==='/api/plugin/captured-images') return send({data:items,pagination:{total:2,hasMore:false,nextOffset:2}});
      if (path==='/api/dispatch/templates' && request.method()==='POST') {
        uploads.push(request.postDataBuffer().length);
        if (uploads.length===2) return route.fulfill({status:400,json:{message:'模板格式错误'}});
        return send({key:`dispatch-templates/users/buyer/${uploads.length}.psd`,name:uploads.length===1?'初版.psd':'四区定制.psd'});
      }
      if (path==='/api/dispatch/templates') return route.fulfill({path:'public/assets/phone-case-demo.jpg',headers:{'X-Canvas-Width':'1344','X-Canvas-Height':'2696'}});
      if (path==='/api/dispatch/orders/batch') {
        const data=request.postDataJSON();
        if (data.action==='check') {
          checks.push(data.items.map(item=>item.id));
          return send({duplicates:data.items.map(()=>-1),previous:data.items.map(()=>false)});
        }
        orders.push(data);
        if (orders.length%2===1) return route.fulfill({status:503,json:{success:false}});
        return send({count:data.items.length});
      }
      return send({data:[]});
    });
    const dispatch = new URL('/dispatch?view=mine',origin).href;
    const sidebar = page.getByRole('navigation',{name:'工作区'});
    await page.goto(dispatch);
    await expect(sidebar.getByRole('link',{name:'临摹画图'})).toBeVisible();
    await expect(sidebar.getByRole('link',{name:'批量下单'})).toHaveCount(0);
    await expect(page.getByRole('button',{name:'批量下单',exact:true})).toHaveCount(0);
    await page.goto(dispatch+'&batch=1');
    await expect(page.getByRole('button',{name:'下一步'})).toBeDisabled();
    await page.getByRole('button',{name:'选择原图 1'}).click();
    await page.getByRole('button',{name:'下一步'}).click();
    await expect(page.getByLabel('备注 1',{exact:true})).toBeVisible();
    await page.screenshot({path:`${out}/批量下单-${width}.png`});
    assert.deepEqual(checks.at(-1),['1']);
    const note=page.getByLabel('备注 1',{exact:true});
    const retry=page.getByRole('button',{name:/重试原批次/});
    const close=page.getByRole('button',{name:'关闭批量下单'});
    await note.fill('保留图案外围描边');
    await page.getByRole('checkbox',{name:'分层 PSD'}).uncheck();
    // Closing the editor is a normal pause: the selected images remain and the form is restored.
    await close.click();
    await page.getByRole('button',{name:'下一步'}).click();
    await expect(note).toHaveValue('保留图案外围描边');
    await page.getByRole('button',{name:/确认下单 1 单/}).click();
    await expect(retry).toBeVisible();
    await expect(page.getByRole('link',{name:'查看我的订单',exact:true})).toHaveAttribute('href','/dispatch?view=mine');
    await expect(page.getByRole('status').filter({hasText:'提交结果待核实'})).toHaveText(/^提交结果待核实，请重试原批次。\s*查看我的订单$/);
    await close.click();
    const checksBeforeRetry = checks.length;
    await page.getByRole('button',{name:'下一步'}).click();
    await expect(retry).toBeEnabled();
    await expect(note).toHaveValue('保留图案外围描边');
    await expect(page.getByRole('checkbox',{name:'分层 PSD'})).not.toBeChecked();
    assert.equal(checks.length,checksBeforeRetry);
    await retry.click();
    await expect(page.getByText(/已发布 1 笔订单/)).toBeVisible();
    await expect(page.getByRole('switch',{name:'手机通知'})).toHaveCount(width===390 ? 1 : 0);
    const hint = page.getByRole('button',{name:'扫码开启'});
    if (width===1280) await expect(hint).toBeVisible();
    await page.screenshot({path:`${out}/批量下单后手机通知-${width}.png`});
    if (width===1280) {
      await hint.click();
      await expect(page.getByRole('dialog',{name:'手机通知'})).toBeVisible();
      await page.keyboard.press('Escape');
      await page.getByRole('button',{name:'收起手机通知提示'}).click();
    }
    assert.deepEqual(orders[0],orders[1]);

    const home = new URL('/home',origin).href;
    await page.goto(home);
    const cards = page.locator('[data-selection-card]');
    for (const i of [1,0]) await cards.nth(i).click({timeout:12000});
    const bar=page.locator('[data-role="selection-action-bar"]');
    await bar.getByRole('button',{name:'批量下单'}).click();
    await expect(page.getByLabel('备注 1',{exact:true})).toBeVisible();
    assert.deepEqual(checks.at(-1),['2','1']);
    const notes=['首行签名和次行签名独立','眼白与瞳仁分开'];
    for (const i of [0,1]) await page.getByLabel('备注 '+(i+1),{exact:true}).fill(notes[i]);
    await page.getByLabel('统一备注',{exact:true}).fill(notes[0]);
    await page.getByLabel('统一镂空',{exact:true}).check();
    await page.getByLabel('第 1 张镂空',{exact:true}).uncheck();
    await page.getByRole('button',{name:'第 1 张恢复统一要求'}).click();
    await expect(page.getByLabel('备注 1',{exact:true})).toHaveValue('');
    await page.getByLabel('第 2 张镂空',{exact:true}).uncheck();
    const confirm=page.getByRole('button',{name:/^确认下单/});
    await expect(confirm).toBeEnabled();
    const psd=page.getByRole('checkbox',{name:'分层 PSD'});
    await psd.uncheck();await expect(page.getByLabel('上传 PSD 模板',{exact:true})).toHaveCount(0);
    await psd.check();await expect(page.getByRole('radio',{name:'非全屏图'})).toBeChecked();
    const upload=()=>page.getByLabel('上传 PSD 模板',{exact:true}).setInputFiles(process.env.PSD_SAMPLE || {name:'sample.psd',mimeType:'application/octet-stream',buffer:Buffer.from('sample')});
    await upload();
    await expect(page.getByText('初版.psd',{exact:true})).toBeVisible();
    await upload();
    await expect(page.getByText('模板格式错误')).toBeVisible();
    await expect(confirm).toBeDisabled();
    await upload();
    await expect(page.getByText('四区定制.psd',{exact:true})).toBeVisible();
    await expect(confirm).toBeEnabled();
    await page.getByRole('button',{name:'预览客户模板 · 四区定制.psd'}).click();
    await expect(page.getByText('1344 × 2696')).toBeVisible();
    await page.getByRole('button',{name:'关闭模板预览'}).click();
    assert.ok(await page.evaluate(()=>Array.from(document.querySelectorAll('dialog[open]')).every(d=>d.scrollWidth<=d.clientWidth+1)));
    await page.screenshot({path:`${out}/批量替换-${width}.png`});
    const submittedChecks=checks.length;
    await confirm.click();
    await expect(retry).toBeVisible();
    await page.keyboard.press('Escape');
    await bar.getByRole('button',{name:'批量下单'}).click();
    await expect(retry).toBeEnabled();
    await expect(note).toHaveValue('');
    await expect(page.getByLabel('备注 2',{exact:true})).toHaveValue(notes[1]);
    await expect(page.getByLabel('统一备注',{exact:true})).toHaveValue(notes[0]);
    await expect(page.getByLabel('统一镂空',{exact:true})).toBeChecked();
    await expect(page.getByLabel('第 2 张镂空',{exact:true})).not.toBeChecked();
    await expect(page.getByText('四区定制.psd',{exact:true})).toBeVisible();
    assert.equal(checks.length,submittedChecks);
    await retry.click();
    await expect(page.getByText(/已发布 2 笔订单/)).toBeVisible();
    await expect(hint).toHaveCount(0);
    await expect(page.getByRole('switch',{name:'手机通知'})).toHaveCount(width===390 ? 1 : 0);
    assert.equal(orders.length,4);
    const order=orders[2];
    assert.deepEqual(order,orders[3]);
    assert.equal(order.allowMarketListing,false);
    assert.deepEqual(order.items.map(i=>i.id),['2','1']);
    assert.equal(order.materialTemplate.key,'dispatch-templates/users/buyer/3.psd');
    assert.equal(order.material,'自定义');
    assert.deepEqual(order.items.map(i=>i.note),notes);
    assert.deepEqual(order.items.map(i=>i.hollow),[true,false]);
    await close.click();
    await cards.first().click();
    await cards.nth(1).click();
    await bar.getByRole('button',{name:'批量下单'}).click();
    await expect(retry).toHaveCount(0);
    await expect(note).toHaveValue('');
    await note.fill('仅第一位买家可见');
    await confirm.click();
    await expect(retry).toBeEnabled();
    buyer.id='another-buyer';
    buyer.username='另一位买家';
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole('button',{name:'打开个人菜单'})).toContainText(buyer.username);
    await page.goto(dispatch+'&batch=1');
    await page.getByRole('button',{name:'选择原图 1'}).click();
    await page.getByRole('button',{name:'下一步'}).click();
    await expect(note).toHaveValue('');
    await expect(retry).toHaveCount(0);
    await expect(confirm).toBeEnabled();
    assert.deepEqual(errors,[]);
    console.log(width,'PASS',uploads,order.materialTemplate.name);
    await page.close();
  }
} finally {await browser.close();}
