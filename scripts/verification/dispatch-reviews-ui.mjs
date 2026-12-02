// Run against a loopback preview. All requests under /api are intercepted in the browser.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { access, mkdir } from 'node:fs/promises';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname));
const output = '.cache/dispatch-reviews-ui';
await mkdir(output, { recursive: true });
const browser = await chromium.launch();
try {
  for (const width of [1360, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const admin = { id: 'review-fixture-admin', username: '测试管理员', isAdmin: true };
    await context.addInitScript(user => localStorage.setItem('user', JSON.stringify(user)), admin);
    const sampleDir = '.cache/color-extraction-batch-ab-test';
    const sampleExists = await access(sampleDir + '/download-04-fixed.png').then(() => true, () => false);
    for (const [url, file] of [['source.jpg', 'download-04-source.jpg'], ['effect.png', 'download-04-fixed.png']]) {
      await context.route('**/fixture/' + url, route => route.fulfill({path: sampleExists ? sampleDir + '/' + file : 'public/assets/phone-case-demo.jpg'}));
    }
    const item = { jobId: 'a', title: '足球小新手机壳', orderId: 'order-a', orderNumber: 'K2801', sourceImageUrl: '/fixture/source.jpg',
      effectUrl: '/fixture/effect.png', psdUrl: '/fixture/design.psd', material: '透明壳', notes: '保留漫画分格和底部英文字样。',
      deadline: new Date(Date.now() + 3600000).toISOString(), checks: {width: 1200,height: 2400,ppi: 300,layers: ['彩绘','底色'],photoshopReopened:true, visualReview:{summary:'边缘清晰',findings:['文字保真','轮廓完整']}, extra:{comment:'已核对印花'}}, version: 1, status: 'review' };
    const intervention = {...item, jobId:'b', orderId:'order-b', orderNumber:'K2802', title:'银色彩绘',
      status:'intervention', reason:'图层文件读取失败', effectUrl:null, psdUrl:null};
    const page = await context.newPage();
    const errors = [];
    const sent = [];
    let settings = {enabled:false,startHour:0,endHour:0,capacity:1,urgent9:false,urgent3:false};
    let failSave = true;
    page.on('pageerror', error => errors.push(error.message));
    await context.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/admin/dispatch-reviews/settings') {
        if (route.request().method() === 'POST') {
          if (failSave) { failSave = false; return route.fulfill({status:503,json:{message:'接单设置暂时无法保存'}}); }
          settings = route.request().postDataJSON();
        }
        return route.fulfill({json:{settings}});
      }
      if (path === '/api/admin/dispatch-reviews') {
        if (route.request().method() === 'GET') return route.fulfill({json:{items:[item, intervention]}});
        if (route.request().headers()['content-type'].includes('multipart/form-data')) {
          const body = route.request().postDataBuffer().toString();
          for (const part of ['replace','effect','psd','jobId','version']) assert.ok(body.includes(part));
          sent.push({action:'replace'}); Object.assign(intervention,{status:'review',version:2,effectUrl:item.effectUrl,psdUrl:item.psdUrl});
        } else {
          const body = route.request().postDataJSON();
          sent.push(body);
          const row = body.jobId === 'a' ? item : intervention;
          if (body.action === 'approve' && row.version === 1) {
            row.version = 2;
            return route.fulfill({status:409,json:{message:'版本已更新，请重新审稿'}});
          }
          row.status = body.action === 'approve' ? 'delivered' : 'queued';
        }
        return route.fulfill({json:{success:true}});
      }
      if (path === '/api/notifications') return route.fulfill({json:{success:true,data:{userId:admin.id,items:[]}}});
      return route.fulfill({json:{success:true,data:['/api/user/profile','/api/auth/refresh'].includes(path) ? admin : []}});
    });
    await page.goto(new URL('/admin/generations?tab=dispatch-reviews&job=a',origin).href);
    const panel = page.getByRole('region',{name:'彩绘审稿'});
    await expect(panel).toBeVisible();
    await expect(panel.getByText(item.notes)).toBeVisible();
    await expect(panel.getByRole('link',{name:'下载完整 PSD'})).toHaveAttribute('href',item.psdUrl);
    await expect.poll(() => panel.locator('figure img').evaluateAll(imgs=>imgs.length===2 && imgs.every(img=>img.complete && img.naturalWidth>0))).toBeTruthy();
    assert.ok(await panel.evaluate(el=>el.scrollWidth <= el.clientWidth+1));
    const clipped = await panel.locator('button, figcaption, h2, h3, dt, dd').evaluateAll(els=>els
      .filter(el=>el.clientWidth && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1))
      .map(el=>el.textContent));
    assert.deepEqual(clipped,[]);
    await page.screenshot({path:output+'/review-'+width+'.png',fullPage:true});
    const toggle = panel.getByRole('button',{name:'接单设置'});
    await toggle.click();
    const form = panel.getByRole('form',{name:'接单设置'});
    await expect(form.getByLabel('接 9 小时单')).not.toBeChecked();
    await expect(form.getByLabel('接 3 小时单')).not.toBeChecked();
    await form.getByLabel('启用自动接单').check();
    await form.getByLabel('接 9 小时单').check();
    await form.getByLabel('开始时间').selectOption('21');
    await form.getByLabel('结束时间').selectOption('8');
    await form.getByLabel('未完成订单上限').selectOption('4');
    await form.getByRole('button',{name:'保存设置'}).click();
    await expect(form.getByRole('alert')).toHaveText('接单设置暂时无法保存');
    await form.getByRole('button',{name:'保存设置'}).click();
    await expect(form.getByRole('status')).toContainText('已保存');
    assert.deepEqual(settings,{enabled:true,startHour:21,endHour:8,capacity:4,urgent9:true,urgent3:false});
    await page.screenshot({path:output+'/settings-'+width+'.png',fullPage:true});
    await toggle.click();
    await expect(panel.getByText(/边缘清晰/)).toBeVisible();
    await expect(panel.getByText(/已核对印花/)).toBeVisible();
    await expect(panel.getByText('[object Object]',{exact:false})).toHaveCount(0);
    const approve = panel.getByRole('button',{name:'通过并交付 V1'});
    await approve.focus(); await expect(approve).toBeFocused(); await approve.click();
    await expect(panel.getByRole('alert')).toContainText('版本');
    assert.equal(sent[0].version,1);
    await panel.getByRole('button',{name:'刷新队列'}).click();
    await expect(panel.getByRole('button',{name:'通过并交付 V2'})).toBeEnabled();
    await panel.getByRole('button',{name:'退回修改'}).click();
    await panel.getByLabel('修改要求').fill('恢复足球轮廓');
    await panel.getByRole('button',{name:'提交修改要求'}).click();
    assert.deepEqual(sent.at(-1),{jobId:'a',version:2,action:'revise',note:'恢复足球轮廓'});
    await panel.getByRole('button',{name:/银色彩绘/}).click();
    await expect(panel.getByText('图层文件读取失败')).toBeVisible();
    await panel.getByRole('button',{name:'手工替换文件'}).click();
    await panel.getByLabel('效果图文件').setInputFiles({name:'effect.png',mimeType:'image/png',buffer:Buffer.from('test')});
    await panel.getByLabel('PSD 文件').setInputFiles({name:'source.psd',mimeType:'application/octet-stream',buffer:Buffer.from('8BPS')});
    await panel.getByRole('button',{name:'保存为新版本'}).click();
    await expect(panel.getByRole('button',{name:'通过并交付 V2'})).toBeEnabled();
    assert.equal(sent.at(-1).action,'replace');
    await panel.getByRole('button',{name:'通过并交付 V2'}).click();
    await expect(panel.getByRole('button',{name:/通过并交付/})).toHaveCount(0);
    assert.deepEqual(sent.at(-1),{jobId:'b',version:2,action:'approve'});
    intervention.status='intervention'; intervention.reason='图片加载失败';
    await panel.getByRole('button',{name:'刷新队列'}).click();
    await panel.getByRole('button',{name:'重新制作'}).click();
    assert.deepEqual(sent.at(-1),{jobId:'b',version:2,action:'retry'});
    await page.goto(new URL('/admin/generations?tab=dispatch-reviews&job=expired',origin).href);
    await expect(panel.getByText('该稿件已不在审稿队列中。')).toBeVisible();
    await expect(panel.getByRole('article',{name:'审稿详情'})).toHaveCount(0);
    await panel.getByRole('button',{name:/足球小新手机壳/}).click();
    await expect(panel.getByRole('article',{name:'审稿详情'})).toBeVisible();
    assert.deepEqual(errors,[]);
    await context.close();
  }
  console.log('PASS desktop and mobile admin artwork review, PSD link, stale approval, revision, replacement, independent approval and intervention retry');
} finally { await browser.close(); }
