import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001').origin;
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(origin).hostname));
const output = process.env.QA_OUTPUT || '.cache/dispatch-assignment-ui';
const admin = {id:'self-admin', username:'管理小林', isAdmin:true, isDesigner:false, points:0, ordinaryCents:0, vipCents:0};
const candidates = [{id:admin.id,name:admin.username,isSelf:true,isAdmin:true,avatar:'/assets/32.png'},{id:'artist',name:'画师小白',isSelf:false,isDesigner:true,avatar:'/images/avatar.png'}];
async function capture(browser, width) {
  const height = width < 600 ? 844 : 900;
  const context = await browser.newContext({viewport:{width,height},deviceScaleFactor:1,serviceWorkers:'block'});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if(message.type()==='error') errors.push(message.text());});
  const order = {id:'self-qa-1',orderNumber:'DP1204QA052',title:'花间彩绘手机壳',status:'pending_assignment',
    userId:'buyer',buyerName:'彩绘买家',designerName:null,designerUserId:null,canAssign:true,assignmentVersion:null,
    sourceImageUrl:'/assets/phone-case-demo.jpg',sourceImageUrls:['/assets/phone-case-demo.jpg'],material:'菲林壳',deliveryHours:24,
    payment:{paidCents:490,savedCents:0},createdAt:new Date().toISOString(),requirements:'提取背面花卉图案，保持原图布局与颜色。'};
  const counts = {all:1, processing:1,pending_assignment:1,in_progress:0,delivered:0,aftersale:0,completed:0,cancelled:0,review:0};
  let writes = 0;
  await context.addInitScript(u => localStorage.setItem('user',JSON.stringify(u)),admin);
  await context.route('**/*',async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname, method = req.method();
    const json = value => route.fulfill({json:value});
    if (url.origin !== origin) return route.abort();
    if (!p.startsWith('/api/')) return method === 'GET' ? route.continue() : route.abort();
    if (p === '/api/user/profile' || p === '/api/auth/refresh') return json({success:true,data:admin});
    if (p === '/api/notifications') return json({success:true,data:{userId:admin.id,items:[]}});
    if (p === '/api/admin/dispatch-orders' && method === 'PATCH') {
      assert.deepEqual(req.postDataJSON(),{orderId:order.id,designerId:admin.id,expectedDesignerId:null,expectedVersion:null,expectedStatus:'pending_assignment'});
      writes++;
      Object.assign(order,{status:'in_progress',designerName:admin.username,designerUserId:admin.id,assignmentVersion:1,
        designerAccount:candidates[0],managedProduction:true,manualRevision:'queued'});
      counts.pending_assignment=0;
      counts.in_progress=1;
      return json({success:true});
    }
    if (p === '/api/admin/dispatch-orders' && url.searchParams.get('view') === 'artists') return json({artists:candidates});
    if ((p === '/api/admin/dispatch-orders' || p === '/api/dispatch/orders') && method === 'GET') {
      return json({success:true,data:[order],counts,hasMore:false,serverTime:new Date().toISOString()});
    }
    if (p.endsWith('/after-sale-work')) return json({success:true,data:{manualTask:{jobId:'job-self',version:1,canSubmit:true,note:'',attachments:[]}}});
    if (method !== 'GET') throw new Error('unexpected test write ' + method + ' ' + p);
    return json({success:true,data:[]});
  });
  const screenshot = label => page.screenshot({path:path.join(output,width+'-'+label+'.png'),animations:'disabled'});
  try {
    await page.goto(origin+'/admin/generations?tab=dispatch');
    const picker = page.getByRole('button',{name:'指派画师 · '+order.title});
    await picker.click({timeout:25000});
    const menu = page.getByRole('menu',{name:'选择接单画师'});
    const self = menu.getByRole('menuitem',{name:/管理小林/});
    await expect(self).toBeVisible();
    assert.equal(await menu.getByText('指派给我').count(),0);
    await expect(self.getByText('管理员')).toBeVisible();
    await expect(self.locator('img')).toHaveAttribute('src','/assets/32.png');
    await expect(menu.getByRole('menuitem',{name:/画师小白/}).getByRole('img',{name:'画师'})).toBeVisible();
    const geometry = await menu.evaluate(e => {
      const box = e.getBoundingClientRect();
      const labels = [...e.querySelectorAll('button span')].filter(s=>s.childElementCount===0 && s.textContent.trim());
      return {onScreen:box.left>=0&&box.right<=innerWidth&&box.top>=0&&box.bottom<=innerHeight,
        clipped:labels.filter(s=>s.clientWidth && s.scrollWidth>s.clientWidth+1).map(s=>s.textContent)};
    });
    assert.deepEqual(geometry,{onScreen:true,clipped:[]});
    await screenshot('管理员与画师候选');
    await self.click();
    const mine = page.getByRole('button',{name:/更换画师.*管理小林/});
    await expect(mine).toBeVisible();
    assert.equal(writes,1);
    await screenshot('指派后的账号');
    await mine.click();
    await expect(menu.getByRole('menuitem',{name:/画师小白/})).toBeVisible();
    await expect(menu.getByRole('menuitem',{name:/管理小林/})).toHaveCount(0);
    await page.goto(origin+'/dispatch?view=accepted');
    await page.getByRole('button',{name:'查看制作任务',exact:true}).click({timeout:25000});
    await expect(page.getByRole('form',{name:'提交稿件审核'})).toBeVisible();
    await page.getByRole('form',{name:'提交稿件审核'}).scrollIntoViewIfNeeded();
    await screenshot('我接的单手工制作');
    assert.deepEqual(errors,[]);
    console.log(width+'x'+height+' passed: self picker, isolated PATCH, assigned identity, accepted manual draft, screenshots.');
  } finally { await context.close(); }
}
(async()=>{
  fs.mkdirSync(output,{recursive:true});
  const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL || undefined});
  try { for(const width of [1280,390]) await capture(browser,width); }
  finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1});
