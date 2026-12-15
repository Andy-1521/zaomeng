// Local only. The context intercepts API requests and new tabs, including all shop URLs.
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:5001');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));
const profiles = [
  ['个人信息', '/profile', '个人资料'], ['安全中心', '/profile/security', '安全中心'],
  ['账户明细', '/profile/transactions', '账户明细'], ['充值中心', '/profile/recharge', '充值中心'],
];
const tabs = [['dispatch', '临摹图需'], ['users', '用户管理'], ['recharge-codes', '兑换码'],
  ['support-tickets', '客服会话'], ['generations', '生图记录'], ['market-stats', '图市统计']];
const createdAt = '2026-12-04T08:00:00Z';
const ticket = {id:'ticket-1', title:'测试咨询', type:'other', status:'pending', priority:'normal', createdAt};
const order = {id:'order-1', orderNumber:'DP-1234', userId:'member', title:'测试订单', sourceImageUrl:'/assets/phone-case-demo.jpg',
  material:'透明壳', status:'in_progress', deliveryHours:24, createdAt};
const orderHref = '/dispatch?view=mine&order=' + order.id;
const attachment = {name:'订单截图.jpg', url:order.sourceImageUrl, size:2048};
const shop = ['oqn9ll','lle9ks','qbra8v','6svny8','uqgii1','y6k3l9'].map(id => 'https://wzyp.cn/item/' + id).concat('https://wzyp.cn/order');

async function run(browser, width, role) {
  const mobile = width < 600;
  const context = await browser.newContext({viewport:{width,height:844}, hasTouch:mobile, isMobile:mobile, serviceWorkers:'block'});
  const errors = [];
  let pendingItems = 1, logouts = 0, failLogout = false, clicks = 0;
  const account = {id:role, username:'测试账号', points:0, isAdmin:role === 'admin', isDesigner:role === 'artist', isReviewer:role === 'reviewer'};
  let user = account;
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin.origin) return shop.includes(url.href) && request.isNavigationRequest()
      ? route.fulfill({contentType:'text/plain', body:'shop fixture'}) : route.abort();
    const path = url.pathname;
    if (!path.startsWith('/api/')) return request.method() === 'GET' ? route.continue() : route.abort();
    const ok = (data, extra) => route.fulfill({json:{success:true, data, ...extra}});
    if (path === '/api/auth/logout') {
      logouts++;
      if (failLogout) return route.fulfill({status:500,json:{success:false}});
      user = null;
      return ok(null);
    }
    if (path === '/api/user/profile' || path === '/api/auth/refresh') return user ? ok(user) : route.fulfill({status:401, json:{success:false}});
    if (request.method() !== 'GET') { errors.push('Unexpected write: ' + path); return route.abort(); }
    if (path === '/api/notifications') return ok({userId:user?.id,items:[]});
    if (path === '/api/market/stats') return ok({pendingItems, pendingCount:pendingItems, totalItems:1, psdItems:1, approvedItems:1-pendingItems, rejectedItems:0, delistedItems:0});
    if (path === '/api/admin/generations') return ok({records:[], total:0});
    if (path === '/api/admin/recharge-codes') return ok([], {groups:[], total:0, page:1, pageSize:20, counts:{all:0,unused:0,redeemed:0,voided:0}});
    if (path === '/api/support/tickets' || path === '/api/admin/support-tickets') return ok([ticket], {page:1, pageSize:20, total:1,
      counts:{all:1,pending:1,processing:0,resolved:0,closed:0,urgent:0}});
    if (path === '/api/support/chat') return ok(null, {messages:[{id:'reply', body:'回复 ' + url.searchParams.get('ticket'), role:'staff', attachments:[attachment], createdAt}], cursor:1});
    if (path === '/api/dispatch/orders') return ok(url.searchParams.get('order') === order.id ? [order] : [], {hasMore:false});
    if (path === '/api/user/ledger' && url.searchParams.get('wallet') === 'diamonds') return ok([{id:'entry', wallet:'diamonds',
      reference:order.orderNumber, orderHref, description:'派单支付', delta:-490}], {nextCursor:null});
    return ok([], {pageSize:20, total:0, hasMore:false});
  });
  const click = async locator => { await (mobile ? locator.tap() : locator.click()); clicks++; };
  const button = (name, scope = page) => scope.getByRole('button', {name,exact:true});
  const link = (name, scope = page) => scope.getByRole('link', {name});
  const newTab = async (control, href) => {
    const [tab] = await Promise.all([context.waitForEvent('page',{timeout:5000}),click(control)]);
    await expect(tab).toHaveURL(href);
    if (shop.includes(href)) await expect(tab.locator('body')).toHaveText('shop fixture');
    else await expect.poll(() => tab.locator('img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    await tab.close();
  };
  const dialog = page.getByRole('dialog', {name:'在线客服'});
  const visit = path => page.goto(new URL(path,origin).href);
  const landed = async (path, heading) => {
    await expect(page).toHaveURL(new URL(path,origin).href);
    if (heading) {
      await expect(page.locator('main h1')).toHaveText(heading);
      await expect(page.locator('main h1')).toBeVisible();
    }
  };
  const menu = async name => {
    const trigger = page.getByRole('button',{name:/打开个人菜单/});
    await expect(trigger).toBeVisible();
    if (await trigger.getAttribute('aria-expanded') !== 'true') await click(trigger);
    await expect(page.getByRole('menuitem',{name:'管理员后台'})).toHaveCount(role === 'admin' ? 1 : 0);
    await click(page.getByRole('menuitem',{name,exact:true}));
  };
  const logout = async () => {
    const before = logouts;
    await menu('退出登录');
    await landed('/market','图市');
    await expect(link('登录/注册')).toBeVisible();
    assert.equal(logouts,before + 1);
  };
  try {
    await visit('/market');
    // One circuit covers every directed pair of profile screens for an ordinary member.
    for (const index of role === 'member' ? [0,1,0,2,0,3,1,2,1,3,2,3,0] : [0,1,2,3]) {
      const [label,path,title] = profiles[index];
      await menu(label); await landed(path,title);
    }
    if (role === 'member') for (const [label,path] of [['用户服务协议','/terms'],['隐私政策','/privacy']]) {
      await click(link(label)); await landed(path,label);
      await page.goBack(); await landed('/profile','个人资料');
    }
    await menu('临摹图需');
    await landed('/dispatch', role === 'member' ? '手机壳彩绘派单' : '接单大厅');
    await menu('在线客服');
    await click(button('会话记录',dialog));
    await click(dialog.getByRole('button',{name:/测试咨询/}));
    await expect(dialog.getByRole('log')).toContainText('回复 ' + ticket.id);
    if (role === 'member') {
      await click(button('查看 ' + attachment.name));
      await newTab(link('打开原图'),new URL(attachment.url,origin).href);
      await click(button('关闭截图预览'));
    }
    await click(button('会话记录',dialog));
    await click(button('新咨询',dialog));
    await expect(dialog.getByRole('log')).toContainText('有什么可以帮你');
    await click(button('关闭在线客服',dialog));
    if (role === 'member') {
      await menu('账户明细');
      for (const label of ['积分明细','查看兑换/充值记录','返回账户明细','钻石明细']) await click(button(label));
      await click(link(order.orderNumber));
      await landed(orderHref);
      await expect(page.getByRole('dialog',{name:order.title})).toBeVisible();
      await page.goBack();
      await landed('/profile/transactions','账户明细');
      await click(link(/前往充值中心/));
      await landed('/profile/recharge','充值中心');
      await click(button('积分账户')); await expect(page.getByText('用钻石购买积分')).toBeVisible();
      await click(button('钻石账户'));
      const outgoing = page.locator('main a[target="_blank"]');
      await expect(outgoing).toHaveCount(shop.length);
      for (const [i,href] of shop.entries()) await newTab(outgoing.nth(i),href);
      await click(link('联系在线客服'));
      await landed('/support');
      await click(button('关闭在线客服',dialog));
      await click(button('打开客服会话'));
      await expect(dialog.getByRole('log')).toBeVisible();
      await click(button('关闭在线客服',dialog));
    }
    if (role === 'admin') {
      const admin = '/admin/generations';
      await menu('管理员后台'); await landed(admin,'生图记录');
      for (const [key,label] of tabs) {
        const control = button(label,page.getByRole('navigation',{name:'后台栏目'}));
        await click(control);
        await landed(admin + '?tab=' + key,label);
        await expect(control).toHaveAttribute('aria-current','page');
        if (key === 'support-tickets') {
          await click(page.getByRole('region',{name:'会话列表'}).getByRole('button',{name:/测试咨询/}));
          await expect(page.getByRole('log')).toContainText('回复 ' + ticket.id);
          if (mobile) await click(button('返回列表'));
        }
      }
      const pending = page.waitForRequest(request => {
        const url = new URL(request.url());
        return url.pathname === '/api/market/listings' && url.searchParams.get('mode') === 'pending';
      });
      await click(button('处理待审核'));
      await landed('/market?tab=pending');
      await expect(page.locator('main button[aria-pressed=true]').filter({hasText:/待审核/})).toBeVisible();
      await pending;
      pendingItems = 0;
      await page.goBack(); await landed(admin + '?tab=market-stats','图市统计');
      await click(button('查看图市')); await landed('/market','图市');
    }
    await logout();
    if (role === 'member') {
      await click(button('在线客服'));
      await click(link('登录/注册',dialog));
      await landed('/login?next=%2Fmarket');
      await visit('/support?ticket=' + ticket.id);
      await click(dialog.locator('summary'));
      await expect(dialog.getByText('收起客服')).toBeVisible();
      await click(link('登录/注册',dialog));
      await landed('/login?next=' + encodeURIComponent('/support?ticket=' + ticket.id));
      await expect(page.locator('input[name=email]')).toBeVisible();
      // A protected page may redirect to login while the logout action redirects to the market.
      for (const path of ['/home','/dispatch',...profiles.map(([,path]) => path)]) {
        user = account;
        await visit(path);
        await logout();
      }
      user = account;
      await visit('/profile');
      failLogout = true;
      await menu('退出登录');
      await expect(page.locator('[data-toast-type=error]')).toContainText(/退出|稍后重试/);
      await landed('/profile','个人资料');
      await expect(page.getByRole('button',{name:/打开个人菜单/})).toBeVisible();
      await expect(page.getByText(/已退出登录/)).toHaveCount(0);
      failLogout = false;
      await logout();
    }
    assert.deepEqual(errors,[]);
    console.log('PASS', {width,role,clicks});
  } catch (error) {
    console.error({width,role,clicks,url:page.url(),errors});
    throw error;
  } finally { await context.close(); }
}

const browser = await chromium.launch();
try {
  for (const width of [1280,390]) for (const role of ['member','admin','artist','reviewer']) await run(browser,width,role);
} finally { await browser.close(); }
