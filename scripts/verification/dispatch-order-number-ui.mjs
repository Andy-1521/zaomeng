// Isolated list, clipboard and full-number search checks. All API responses are fixtures.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));
const out = '.cache/dispatch-order-number-ui';
await mkdir(out, {recursive:true});
const orders = ['01', '02'].map(id => ({id, userId:'buyer', title:'彩绘测试 ' + id,
  orderNumber:`DPB0123456789abcdef0123456789abcdef-${id}abcdef012345`, status:'pending_assignment',
  material:'通用', sourceImageUrl:'/assets/phone-case-demo.jpg', createdAt:new Date().toISOString(), deliveryHours:24}));
const browser = await chromium.launch();
try {
  for (const view of ['mine', 'hall']) {
    const user = view === 'mine' ? {id:'buyer', username:'测试买家'} : {id:'staff', username:'测试管理员', isAdmin:true};
    const context = await browser.newContext({serviceWorkers:'block', permissions:['clipboard-read','clipboard-write']});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await context.route('**/api/**', route => {
      const url = new URL(route.request().url());
      const data = ['/api/user/profile','/api/auth/refresh'].includes(url.pathname) ? user :
        url.pathname === '/api/dispatch/orders' ? orders.filter(order => order.orderNumber.includes(url.searchParams.get('q') ?? '')) :
        url.pathname === '/api/notifications' ? {items:[], userId:user.id} : [];
      return route.fulfill({json:{success:true, data}});
    });
    for (const width of [320,390,1240]) {
      await page.setViewportSize({width, height:844});
      await page.goto(new URL('/dispatch?view=' + view, origin).href);
      for (const order of orders) {
        const number = page.locator(`article [title="${order.orderNumber}"]`);
        await expect(number.getByText('-' + order.id, {exact:true})).toBeInViewport({ratio:0.99});
        await expect(number).toHaveText(order.orderNumber);
      }
      await page.screenshot({path:`${out}/${view}-${width}.png`});
      const order = orders[1];
      await page.getByRole('button',{name:'复制订单号 ' + order.orderNumber}).click();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(copied, order.orderNumber);
      await page.getByRole('searchbox',{name:'搜索订单'}).fill(copied);
      await expect(page.locator('main article')).toHaveCount(1);
      await page.getByRole('button',{name:order.title, exact:true}).click();
      const details = page.getByRole('dialog',{name:order.title});
      const information = details.getByText('需求与订单信息',{exact:true});
      await information.click();
      const full = details.getByText(order.orderNumber,{exact:true});
      await expect(full).toBeVisible();
      await expect(information).toHaveCount(1);
      await information.click();
      await expect(full).toBeHidden();
      await information.click();
      await expect(full).toBeVisible();
      await details.screenshot({path:`${out}/${view}-${width}-detail.png`});
      assert.ok(await full.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
      console.log('PASS', view, width, 'batch index, copy, search and full detail');
    }
    assert.deepEqual(errors, []);
    await context.close();
  }
} finally { await browser.close(); }
